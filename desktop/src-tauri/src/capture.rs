//! MRK-209 (Vision 3): jeden snímek okna přes Windows.Graphics.Capture (docs/vision-spike.md kap. 1, varianta A).
//! Jen obsah zvoleného okna (ne okna přes něj, ne drak), bez kurzoru, bez žlutého rámečku, kde to Windows dovolí.
//! Chráněný obsah (`WDA_EXCLUDEFROMCAPTURE`, DRM) Windows vrátí černě. Snímek zůstává jen v paměti.

use agent_core::vision::Frame;

/// Vyfotí okno `id` (HWND z `system::foreground_window`). Chyba česky pro okno náhledu.
pub fn capture_window(id: u64) -> Result<Frame, String> {
    platform::capture_window(id)
}

#[cfg(windows)]
mod platform {
    use std::time::{Duration, Instant};

    use agent_core::vision::Frame;
    use windows::core::{factory, Interface};
    use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem};
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Win32::Foundation::{HMODULE, HWND};
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
        D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
        D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindow};

    /// Jak dlouho čekat na první snímek (okno na pozadí může chvíli nic nekreslit).
    const FRAME_TIMEOUT: Duration = Duration::from_secs(2);

    fn err(what: &str) -> impl Fn(windows::core::Error) -> String + '_ {
        move |_| format!("Okno nejde vyfotit ({what}).")
    }

    pub fn capture_window(id: u64) -> Result<Frame, String> {
        let hwnd = HWND(id as usize as *mut core::ffi::c_void);
        // SAFETY: dotazy na stav okna bez ukazatelů
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err("Okno už neexistuje.".into());
        }
        if unsafe { IsIconic(hwnd) }.as_bool() {
            return Err("Okno je minimalizované – obnov ho a zkus to znovu.".into());
        }

        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(err("snímání není dostupné"))?;
        // SAFETY: platné HWND ověřené výše
        let item: GraphicsCaptureItem =
            unsafe { interop.CreateForWindow(hwnd) }.map_err(err("okno"))?;
        let size = item.Size().map_err(err("velikost"))?;

        let mut device: Option<ID3D11Device> = None;
        // SAFETY: výstupní ukazatel na lokální Option
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                None,
            )
        }
        .map_err(err("grafika"))?;
        let device = device.ok_or("Okno nejde vyfotit (grafika).")?;
        let dxgi: IDXGIDevice = device.cast().map_err(err("grafika"))?;
        // SAFETY: platné DXGI zařízení
        let winrt_device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .and_then(|i| i.cast())
            .map_err(err("grafika"))?;

        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            1,
            size,
        )
        .map_err(err("zásobník"))?;
        let session = pool.CreateCaptureSession(&item).map_err(err("relace"))?;
        let _ = session.SetIsCursorCaptureEnabled(false);
        // Win11: bez žlutého rámečku; starší Windows to neumí a rámeček na okamžik ukážou
        let _ = session.SetIsBorderRequired(false);
        session.StartCapture().map_err(err("start"))?;

        let started = Instant::now();
        let frame = loop {
            if let Ok(f) = pool.TryGetNextFrame() {
                break Ok(f);
            }
            if started.elapsed() > FRAME_TIMEOUT {
                break Err("Okno za 2 s nic neukázalo – zkus to znovu.".to_string());
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        let result = frame.and_then(|f| read_frame(&device, &f));
        let _ = session.Close();
        let _ = pool.Close();
        result
    }

    fn read_frame(
        device: &ID3D11Device,
        frame: &windows::Graphics::Capture::Direct3D11CaptureFrame,
    ) -> Result<Frame, String> {
        let surface = frame.Surface().map_err(err("snímek"))?;
        let access: IDirect3DDxgiInterfaceAccess = surface.cast().map_err(err("snímek"))?;
        // SAFETY: povrch snímku je textura D3D11
        let texture: ID3D11Texture2D = unsafe { access.GetInterface() }.map_err(err("snímek"))?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: zapisuje do lokální struktury
        unsafe { texture.GetDesc(&mut desc) };
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.MiscFlags = 0;
        let mut staging: Option<ID3D11Texture2D> = None;
        // SAFETY: popis je platný, výstup do lokální Option
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut staging)) }.map_err(err("kopie"))?;
        let staging = staging.ok_or("Okno nejde vyfotit (kopie).")?;
        // SAFETY: kontext patří zařízení; kopie mezi texturami stejné velikosti a formátu
        let ctx: ID3D11DeviceContext =
            unsafe { device.GetImmediateContext() }.map_err(err("kopie"))?;
        unsafe { ctx.CopyResource(&staging, &texture) };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: staging textura má CPU čtení; Unmap níže v každém případě
        unsafe { ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)) }
            .map_err(err("čtení"))?;
        let stride = mapped.RowPitch as usize;
        let len = stride * (desc.Height as usize).saturating_sub(1) + desc.Width as usize * 4;
        // SAFETY: Map vrátil ukazatel na `Height` řádků po `RowPitch` bajtech, platný do Unmap
        let bytes = unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, len) };
        let out = Frame::from_bgra(desc.Width, desc.Height, stride, bytes);
        unsafe { ctx.Unmap(&staging, 0) };
        out
    }
}

#[cfg(not(windows))]
mod platform {
    use agent_core::vision::Frame;

    pub fn capture_window(_id: u64) -> Result<Frame, String> {
        Err("snímek okna umí jen Windows".into())
    }
}
