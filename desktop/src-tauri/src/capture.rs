//! MRK-209 (Vision 3): jeden snímek okna přes Windows.Graphics.Capture (docs/vision-spike.md kap. 1, varianta A).
//! Jen obsah zvoleného okna (ne okna přes něj, ne drak), bez kurzoru, bez žlutého rámečku, kde to Windows dovolí.
//! Chráněný obsah (`WDA_EXCLUDEFROMCAPTURE`, DRM) Windows vrátí černě. Snímek zůstává jen v paměti.
//! MRK-210: identita okna (proces, třída, titulek) pro seznam zakázaných oken a místní OCR (`Windows.Media.Ocr`,
//! bez sítě) pro automatické zakrytí. Nic z toho se neposílá ani neloguje.

use agent_core::vision::guard::{OcrLine, WindowInfo};
use agent_core::vision::Frame;

/// Vyfotí okno `id` (HWND z `system::foreground_window`). Chyba česky pro okno náhledu.
pub fn capture_window(id: u64) -> Result<Frame, String> {
    platform::capture_window(id)
}

/// Co je to za okno (jen lokálně). `None` = nejde zjistit → snímek se neudělá (fail closed).
pub fn window_info(id: u64) -> Option<WindowInfo> {
    platform::window_info(id)
}

/// Text ve snímku s polohou slov (pixely snímku). Chyba = OCR chybí nebo selhalo → snímek nejde odeslat.
pub fn ocr(frame: &Frame) -> Result<Vec<OcrLine>, String> {
    platform::ocr(frame)
}

#[cfg(windows)]
mod platform {
    use std::time::{Duration, Instant};

    use agent_core::vision::guard::{OcrLine, WindowInfo};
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

    pub fn window_info(id: u64) -> Option<WindowInfo> {
        use windows::core::PWSTR;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetClassNameW, GetWindowTextW, GetWindowThreadProcessId,
        };
        let hwnd = HWND(id as usize as *mut core::ffi::c_void);
        let mut title = [0u16; 512];
        let mut class = [0u16; 256];
        let mut pid = 0u32;
        // SAFETY: zápis do lokálních bufferů s jejich délkou
        let (tn, cn) = unsafe {
            (
                GetWindowTextW(hwnd, &mut title),
                GetClassNameW(hwnd, &mut class),
            )
        };
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 {
            return None;
        }
        // SAFETY: handle se zavře hned po dotazu
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut path = [0u16; 1024];
        let mut len = path.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut len,
            )
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        ok.ok()?;
        let path = String::from_utf16_lossy(&path[..len as usize]);
        let text = |buf: &[u16], n: i32| String::from_utf16_lossy(&buf[..n.max(0) as usize]);
        Some(WindowInfo {
            process: path
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or_default()
                .to_string(),
            class: text(&class, cn),
            title: text(&title, tn),
        })
    }

    pub fn ocr(frame: &Frame) -> Result<Vec<OcrLine>, String> {
        use agent_core::vision::guard::OcrWord;
        use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
        use windows::Media::Ocr::OcrEngine;
        use windows::Storage::Streams::DataWriter;

        let engine = OcrEngine::TryCreateFromUserProfileLanguages().map_err(|_| {
            "ve Windows chybí jazyk s rozpoznáváním textu (Nastavení → Čas a jazyk → Jazyk)."
                .to_string()
        })?;
        let fail = |_| "rozpoznání textu selhalo.".to_string();
        // OCR má strop rozměru (obvykle 2600 px) – větší snímek se pro OCR zmenší a obdélníky přepočítají
        let max = OcrEngine::MaxImageDimension().unwrap_or(2600).max(256);
        let img = agent_core::vision::downscale(frame.clone(), max);
        let scale = frame.width as f32 / img.width as f32;
        let mut bgra = Vec::with_capacity(img.rgba.len());
        for px in img.rgba.as_chunks::<4>().0 {
            bgra.extend_from_slice(&[px[2], px[1], px[0], 255]);
        }
        let writer = DataWriter::new().map_err(fail)?;
        writer.WriteBytes(&bgra).map_err(fail)?;
        let buffer = writer.DetachBuffer().map_err(fail)?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            img.width as i32,
            img.height as i32,
        )
        .map_err(fail)?;
        let result = engine
            .RecognizeAsync(&bitmap)
            .and_then(|op| op.join())
            .map_err(fail)?;
        let mut lines = Vec::new();
        for line in result.Lines().map_err(fail)? {
            let mut words = Vec::new();
            for word in line.Words().map_err(fail)? {
                let r = word.BoundingRect().map_err(fail)?;
                words.push(OcrWord {
                    text: word.Text().map_err(fail)?.to_string_lossy(),
                    x: r.X * scale,
                    y: r.Y * scale,
                    w: r.Width * scale,
                    h: r.Height * scale,
                });
            }
            lines.push(OcrLine { words });
        }
        Ok(lines)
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
    use agent_core::vision::guard::{OcrLine, WindowInfo};
    use agent_core::vision::Frame;

    pub fn capture_window(_id: u64) -> Result<Frame, String> {
        Err("snímek okna umí jen Windows".into())
    }

    pub fn window_info(_id: u64) -> Option<WindowInfo> {
        None
    }

    pub fn ocr(_frame: &Frame) -> Result<Vec<OcrLine>, String> {
        Err("rozpoznávání textu umí jen Windows.".into())
    }
}
