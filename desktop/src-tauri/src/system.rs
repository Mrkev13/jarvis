//! Systémové akce na Windows: spuštění aplikace z místního seznamu, napájení, stav PC a hledání aplikací.
//! Na jiných OS se aplikace jen přeloží (vývoj) – akce vrací chybu, stav se počítá přes sysinfo.

use std::sync::Mutex;

use agent_core::agent::{Executor, PowerAction};
use agent_core::config::AppEntry;
use agent_core::protocol::{wired_mac, Disk, NetIface, Status};
use sysinfo::{Disks, Networks, ProcessesToUpdate, System};

pub struct SystemExecutor {
    sys: Mutex<System>,
}

impl SystemExecutor {
    pub fn new() -> Self {
        Self {
            sys: Mutex::new(System::new()),
        }
    }
}

const GB: f64 = 1024.0 * 1024.0 * 1024.0;

impl Executor for SystemExecutor {
    fn launch(&self, app: &AppEntry) -> Result<(), String> {
        platform::launch(app)
    }

    fn power(&self, action: PowerAction) -> Result<(), String> {
        platform::power(action)
    }

    fn status(&self, apps: &[AppEntry]) -> Status {
        let mut sys = self.sys.lock().unwrap_or_else(|e| e.into_inner());
        sys.refresh_cpu_usage(); // první měření je 0 – další heartbeat (za 30 s) už ukáže skutečnou hodnotu
        sys.refresh_memory();
        sys.refresh_processes(ProcessesToUpdate::All, true);
        let ram = if sys.total_memory() > 0 {
            Some((sys.used_memory() as f64 / sys.total_memory() as f64 * 100.0) as f32)
        } else {
            None
        };
        let names: Vec<String> = sys
            .processes()
            .values()
            .map(|p| p.name().to_string_lossy().to_lowercase())
            .collect();
        let running = apps
            .iter()
            .filter(|a| {
                a.process
                    .as_deref()
                    .is_some_and(|p| names.iter().any(|n| n == &p.to_lowercase()))
            })
            .map(|a| a.id.clone())
            .collect();
        let disks = Disks::new_with_refreshed_list()
            .list()
            .iter()
            .filter(|d| d.total_space() > 0)
            .take(12)
            .map(|d| Disk {
                name: d
                    .mount_point()
                    .to_string_lossy()
                    .trim_end_matches(['\\', '/'])
                    .chars()
                    .take(10)
                    .collect::<String>(),
                free_gb: (d.available_space() as f64 / GB * 10.0).round() / 10.0,
                total_gb: (d.total_space() as f64 / GB * 10.0).round() / 10.0,
            })
            .filter(|d| !d.name.is_empty())
            .collect();
        Status {
            cpu_percent: Some(sys.global_cpu_usage()),
            ram_percent: ram,
            disks,
            running,
            uptime_minutes: Some(System::uptime() / 60),
            wol_mac: wired_mac(&net_ifaces()), // MRK-161: Wake-on-LAN
            ..Default::default()               // stav replayů doplní smyčka agenta (Agent::replays)
        }
    }
}

/// MRK-161: síťová rozhraní pro výběr kabelové síťovky (Wake-on-LAN).
fn net_ifaces() -> Vec<NetIface> {
    Networks::new_with_refreshed_list()
        .iter()
        .map(|(name, data)| NetIface {
            name: name.clone(),
            mac: data.mac_address().to_string(),
            received: data.total_received(),
        })
        .collect()
}

pub fn detect_apps() -> Vec<AppEntry> {
    platform::detect_apps()
}

/// MRK-17: běží hra / aplikace přes celou obrazovku / prezentace → postavička se schová.
pub fn fullscreen_busy() -> bool {
    platform::fullscreen_busy()
}

/// MRK-196: kde běží celá obrazovka – hra / video / aplikace přes celou obrazovku zakrývá jen monitor, na kterém
/// je okno v popředí; prezentační režim platí všude. Postavička se schová jen na tom monitoru.
pub fn fullscreen() -> agent_core::desk::Fullscreen {
    platform::fullscreen()
}

/// MRK-189: Windows teď nechce rušit (celá obrazovka, prezentace, tichý čas / Nerušit, zamčeno) – zvuky draka
/// s volbou „potichu“ mlčí.
pub fn do_not_disturb() -> bool {
    platform::do_not_disturb()
}

/// MRK-205: procesorový čas (100 ns) a pracovní paměť (bajty) agenta a všech jeho potomků (WebView2 okna
/// postavičky a okna nastavení). `None` mimo Windows nebo když nejde zjistit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcUsage {
    pub cpu_100ns: u64,
    pub ram_bytes: u64,
    /// kolik procesů se sečetlo (změna = proces skončil / vznikl, rozdíl času pak neplatí)
    pub processes: usize,
}

pub fn process_tree_usage() -> Option<ProcUsage> {
    platform::process_tree_usage()
}

/// MRK-195: okna na ploše odshora podle z-order (jen geometrie, žádný obsah ani titulky); bez oken Jarvise.
pub fn top_windows() -> Vec<agent_core::roam::WinInfo> {
    platform::top_windows()
}

/// MRK-201: okno v popředí (jen jeho identita, žádný obsah ani titulek); `None` = žádné, vlastní okno Jarvise nebo
/// neviditelné. Drak podle změny pozná, že se uživatel přepnul jinam (zvědavost).
pub fn foreground_window() -> Option<u64> {
    platform::foreground_window()
}

/// MRK-195: poloha jednoho okna; `None` = zavřené, minimalizované nebo skryté.
pub fn window_rect(id: u64) -> Option<agent_core::roam::Rect> {
    platform::window_rect(id)
}

/// MRK-191: dnešní místní datum `YYYY-MM-DD` (první spuštění a výročí draka).
pub fn local_date() -> String {
    platform::local_date()
}

/// MRK-180: kolik sekund nepřišel vstup z klávesnice ani myši.
pub fn idle_seconds() -> u64 {
    platform::idle_seconds()
}

/// MRK-180: relace je zamčená (Win+L) – vstupní plocha není dostupná.
pub fn session_locked() -> bool {
    platform::session_locked()
}

/// MRK-180: místní hodina PC (0–23) pro denní dobu draka.
pub fn local_hour() -> Option<u8> {
    platform::local_hour()
}

/// MRK-242: spustí aplikaci z místního seznamu (stejně jako příkaz `launch_app` z Hubu).
pub fn launch(app: &AppEntry) -> Result<(), String> {
    platform::launch(app)
}

/// MRK-17: otevře adresu Hubu ve výchozím prohlížeči. Jen http(s) – adresa je z místního nastavení, ne z Hubu.
pub fn open_url(url: &str) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://"))
        || url.contains(char::is_whitespace)
    {
        return Err("Neplatná adresa Hubu.".into());
    }
    platform::open_url(url)
}

#[cfg(windows)]
mod platform {
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use agent_core::agent::PowerAction;
    use agent_core::config::AppEntry;

    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Spustí aplikaci z místního seznamu: .exe přímo (s pevnými argumenty z nastavení), cokoli jiného
    /// (zástupce .lnk, steam://…) přes Průzkumníka. Hub nikdy neposílá cestu ani argumenty.
    pub fn launch(app: &AppEntry) -> Result<(), String> {
        let target = app.target.trim();
        let spawned = if target.to_ascii_lowercase().ends_with(".exe") {
            let path = Path::new(target);
            if !path.is_file() {
                return Err(format!("soubor {target} neexistuje"));
            }
            let mut cmd = Command::new(path);
            cmd.args(&app.args).creation_flags(DETACHED_PROCESS);
            if let Some(dir) = path.parent() {
                cmd.current_dir(dir);
            }
            cmd.spawn()
        } else {
            Command::new("explorer.exe").arg(target).spawn()
        };
        spawned.map(|_| ()).map_err(|e| e.to_string())
    }

    fn run_hidden(program: &str, args: &[&str]) -> Result<(), String> {
        let status = Command::new(program)
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("{program} skončil s kódem {:?}", status.code()))
        }
    }

    pub fn power(action: PowerAction) -> Result<(), String> {
        match action {
            PowerAction::Shutdown => run_hidden("shutdown.exe", &["/s", "/t", "0"]),
            // pozn.: se zapnutou hibernací Windows místo uspání hibernuje (docs/computer.md)
            PowerAction::Sleep => {
                run_hidden("rundll32.exe", &["powrprof.dll,SetSuspendState", "0,1,0"])
            }
            PowerAction::Lock => run_hidden("rundll32.exe", &["user32.dll,LockWorkStation"]),
        }
    }

    fn env_path(var: &str) -> Option<PathBuf> {
        std::env::var_os(var).map(PathBuf::from)
    }

    fn entry(id: &str, name: &str, target: &Path, args: &[&str], process: &str) -> AppEntry {
        AppEntry {
            id: id.into(),
            name: name.into(),
            target: target.to_string_lossy().into_owned(),
            args: args.iter().map(|a| a.to_string()).collect(),
            process: Some(process.into()),
            detected: true,
        }
    }

    fn steam_exe() -> Option<PathBuf> {
        let out = Command::new("reg.exe")
            .args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamExe"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().find(|l| l.contains("SteamExe"))?;
        let path = line.split("REG_SZ").nth(1)?.trim();
        let path = PathBuf::from(path.replace('/', "\\"));
        path.is_file().then_some(path)
    }

    pub fn idle_seconds() -> u64 {
        use windows_sys::Win32::System::SystemInformation::GetTickCount;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: funkce jen vyplní předanou strukturu se správně nastaveným cbSize
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return 0;
        }
        // obě hodnoty jsou ms od startu (u32, přetéká po 49 dnech – wrapping rozdíl to zvládne)
        let now = unsafe { GetTickCount() };
        u64::from(now.wrapping_sub(info.dwTime)) / 1000
    }

    pub fn session_locked() -> bool {
        use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop};
        const DESKTOP_SWITCHDESKTOP: u32 = 0x0100;
        // SAFETY: zamčená relace (zabezpečená plocha) vstupní plochu neotevře; otevřenou hned zavřeme
        let desk = unsafe { OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP) };
        if desk.is_null() {
            return true;
        }
        unsafe { CloseDesktop(desk) };
        false
    }

    pub fn local_date() -> String {
        use windows_sys::Win32::Foundation::SYSTEMTIME;
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        // SAFETY: funkce jen vyplní předanou strukturu
        let mut t: SYSTEMTIME = unsafe { std::mem::zeroed() };
        unsafe { GetLocalTime(&mut t) };
        format!("{:04}-{:02}-{:02}", t.wYear, t.wMonth, t.wDay)
    }

    pub fn local_hour() -> Option<u8> {
        use windows_sys::Win32::Foundation::SYSTEMTIME;
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        // SAFETY: funkce jen vyplní předanou strukturu
        let mut t: SYSTEMTIME = unsafe { std::mem::zeroed() };
        unsafe { GetLocalTime(&mut t) };
        u8::try_from(t.wHour).ok().filter(|h| *h < 24)
    }

    pub fn do_not_disturb() -> bool {
        use windows_sys::Win32::UI::Shell::{
            SHQueryUserNotificationState, QUNS_ACCEPTS_NOTIFICATIONS,
        };
        let mut state = 0;
        // SAFETY: funkce jen zapíše stav do předané proměnné
        let hr = unsafe { SHQueryUserNotificationState(&mut state) };
        hr == 0 && state != QUNS_ACCEPTS_NOTIFICATIONS
    }

    pub fn fullscreen_busy() -> bool {
        use windows_sys::Win32::UI::Shell::{
            SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE,
            QUNS_RUNNING_D3D_FULL_SCREEN,
        };
        let mut state = 0;
        // SAFETY: funkce jen zapíše stav do předané proměnné
        let hr = unsafe { SHQueryUserNotificationState(&mut state) };
        hr == 0
            && matches!(
                state,
                QUNS_BUSY | QUNS_RUNNING_D3D_FULL_SCREEN | QUNS_PRESENTATION_MODE
            )
    }

    pub fn fullscreen() -> agent_core::desk::Fullscreen {
        use agent_core::desk::Fullscreen;
        use windows_sys::Win32::Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONULL,
        };
        use windows_sys::Win32::UI::Shell::{
            SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE,
            QUNS_RUNNING_D3D_FULL_SCREEN,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let mut state = 0;
        // SAFETY: funkce jen zapíše stav do předané proměnné
        if unsafe { SHQueryUserNotificationState(&mut state) } != 0 {
            return Fullscreen::None;
        }
        match state {
            QUNS_PRESENTATION_MODE => Fullscreen::Everywhere,
            QUNS_BUSY | QUNS_RUNNING_D3D_FULL_SCREEN => {
                // celá obrazovka patří oknu v popředí; když nejde zjistit jeho monitor, schovat všude
                // SAFETY: dotazy bez vstupních ukazatelů; GetMonitorInfoW vyplní strukturu s nastaveným cbSize
                let hwnd = unsafe { GetForegroundWindow() };
                if hwnd.is_null() {
                    return Fullscreen::Everywhere;
                }
                let mon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL) };
                if mon.is_null() {
                    return Fullscreen::Everywhere;
                }
                let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
                info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                if unsafe { GetMonitorInfoW(mon, &mut info) } == 0 {
                    return Fullscreen::Everywhere;
                }
                let r = info.rcMonitor;
                Fullscreen::On(Rect {
                    x: r.left,
                    y: r.top,
                    w: r.right - r.left,
                    h: r.bottom - r.top,
                })
            }
            _ => Fullscreen::None,
        }
    }

    pub fn process_tree_usage() -> Option<super::ProcUsage> {
        use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::ProcessStatus::{
            K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
        };
        use windows_sys::Win32::System::Threading::{
            GetCurrentProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // seznam (pid, rodič) všech procesů
        // SAFETY: snímek procesů; struktura má nastavené dwSize, handle se zavře
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return None;
        }
        let mut procs = Vec::new();
        let mut e: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = unsafe { Process32FirstW(snap, &mut e) } != 0;
        while ok {
            procs.push((e.th32ProcessID, e.th32ParentProcessID));
            ok = unsafe { Process32NextW(snap, &mut e) } != 0;
        }
        unsafe { CloseHandle(snap) };
        let me = unsafe { GetCurrentProcessId() };
        let tree = agent_core::perf::descendants(me, &procs);
        let ft = |f: FILETIME| (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime);
        let mut usage = super::ProcUsage {
            cpu_100ns: 0,
            ram_bytes: 0,
            processes: 0,
        };
        for pid in tree {
            // SAFETY: jen dotazy na čas a paměť procesu; handle se vždy zavře
            let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if h.is_null() {
                continue;
            }
            let zero = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let (mut c, mut x, mut k, mut u) = (zero, zero, zero, zero);
            if unsafe { GetProcessTimes(h, &mut c, &mut x, &mut k, &mut u) } != 0 {
                usage.cpu_100ns += ft(k) + ft(u);
                usage.processes += 1;
                let mut m: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
                m.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                if unsafe { K32GetProcessMemoryInfo(h, &mut m, m.cb) } != 0 {
                    usage.ram_bytes += m.WorkingSetSize as u64;
                }
            }
            unsafe { CloseHandle(h) };
        }
        (usage.processes > 0).then_some(usage)
    }

    // ---------- MRK-195: geometrie oken pro sezení draka ----------

    use agent_core::roam::{Rect, WinInfo};
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};

    fn hwnd_of(id: u64) -> HWND {
        id as usize as HWND
    }

    /// Okno schované přes DWM (jiná virtuální plocha, uspaná UWP aplikace) – není vidět, i když je „visible“.
    fn cloaked(hwnd: HWND) -> bool {
        use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
        let mut c: u32 = 0;
        // SAFETY: atribut je u32, předáváme jeho velikost
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED as u32,
                &mut c as *mut u32 as *mut core::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            )
        };
        hr == 0 && c != 0
    }

    /// Viditelný obdélník okna (bez neviditelného okraje pro změnu velikosti), fyzické pixely.
    fn bounds(hwnd: HWND) -> Option<Rect> {
        use windows_sys::Win32::Graphics::Dwm::{
            DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
        // SAFETY: obě funkce jen vyplní předanou strukturu RECT
        let mut r: RECT = unsafe { std::mem::zeroed() };
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                &mut r as *mut RECT as *mut core::ffi::c_void,
                std::mem::size_of::<RECT>() as u32,
            )
        };
        if hr != 0 && unsafe { GetWindowRect(hwnd, &mut r) } == 0 {
            return None;
        }
        let (w, h) = (r.right - r.left, r.bottom - r.top);
        (w > 0 && h > 0).then_some(Rect {
            x: r.left,
            y: r.top,
            w,
            h,
        })
    }

    /// Okno je vidět: viditelné, ne minimalizované, ne schované přes DWM.
    fn shown(hwnd: HWND) -> bool {
        use windows_sys::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindow, IsWindowVisible};
        // SAFETY: dotazy na stav okna; neplatný HWND vrátí 0
        let visible =
            unsafe { IsWindow(hwnd) != 0 && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 };
        visible && !cloaked(hwnd)
    }

    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindow, GetWindowLongW, GetWindowTextLengthW, GetWindowThreadProcessId, GWL_EXSTYLE,
            GW_OWNER, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
        };
        // SAFETY: lparam je &mut Vec<WinInfo> z top_windows, platný po celou dobu EnumWindows
        let out = unsafe { &mut *(lparam as *mut Vec<WinInfo>) };
        if !shown(hwnd) {
            return 1;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == unsafe { GetCurrentProcessId() } {
            return 1; // vlastní okna (postavička, nastavení) – ani sedátko, ani překážka
        }
        let ex = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if ex & WS_EX_TRANSPARENT != 0 {
            return 1; // průhledné překryvy (overlaye) nic nezakrývají
        }
        let Some(rect) = bounds(hwnd) else {
            return 1;
        };
        // titulek se nečte, jen se zjistí, že nějaký má (běžné okno aplikace)
        let seatable = ex & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) == 0
            && unsafe { GetWindow(hwnd, GW_OWNER) }.is_null()
            && unsafe { GetWindowTextLengthW(hwnd) } > 0;
        out.push(WinInfo {
            id: hwnd as usize as u64,
            rect,
            seatable,
        });
        // stovky oken nejsou potřeba – sedátko se hledá jen mezi horními
        if out.len() >= 64 {
            0
        } else {
            1
        }
    }

    pub fn top_windows() -> Vec<WinInfo> {
        use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;
        let mut out: Vec<WinInfo> = Vec::new();
        // SAFETY: callback dostane ukazatel na `out`, který žije déle než volání EnumWindows
        unsafe { EnumWindows(Some(collect), &mut out as *mut Vec<WinInfo> as LPARAM) };
        out
    }

    pub fn foreground_window() -> Option<u64> {
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        // SAFETY: dotazy bez vstupních ukazatelů; GetWindowThreadProcessId jen zapíše PID do proměnné
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() || !shown(hwnd) {
            return None;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == unsafe { GetCurrentProcessId() } {
            return None;
        }
        Some(hwnd as usize as u64)
    }

    pub fn window_rect(id: u64) -> Option<Rect> {
        let hwnd = hwnd_of(id);
        if !shown(hwnd) {
            return None;
        }
        bounds(hwnd)
    }

    pub fn open_url(url: &str) -> Result<(), String> {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn detect_apps() -> Vec<AppEntry> {
        let mut apps = Vec::new();
        // World of Tanks – běžná umístění klienta; jinak Wargaming Game Center
        let mut wot_dirs: Vec<PathBuf> = Vec::new();
        for drive in ["C:", "D:", "E:"] {
            for dir in [
                "Games\\World_of_Tanks_EU",
                "Games\\World_of_Tanks",
                "Wargaming.net\\Games\\World_of_Tanks_EU",
            ] {
                wot_dirs.push(PathBuf::from(format!("{drive}\\{dir}")));
            }
        }
        if let Some(exe) = wot_dirs
            .iter()
            .map(|d| d.join("WorldOfTanks.exe"))
            .find(|p| p.is_file())
        {
            apps.push(entry(
                "wot",
                "World of Tanks",
                &exe,
                &[],
                "WorldOfTanks.exe",
            ));
        }
        if let Some(wgc) = env_path("ProgramData")
            .map(|p| p.join("Wargaming.net\\GameCenter\\wgc.exe"))
            .filter(|p| p.is_file())
        {
            apps.push(entry("wgc", "Wargaming Game Center", &wgc, &[], "wgc.exe"));
        }
        if let Some(steam) = steam_exe() {
            apps.push(entry("steam", "Steam", &steam, &[], "steam.exe"));
        }
        if let Some(update) = env_path("LOCALAPPDATA")
            .map(|p| p.join("Discord\\Update.exe"))
            .filter(|p| p.is_file())
        {
            apps.push(entry(
                "discord",
                "Discord",
                &update,
                &["--processStart", "Discord.exe"],
                "Discord.exe",
            ));
        }
        apps
    }
}

#[cfg(not(windows))]
mod platform {
    use agent_core::agent::PowerAction;
    use agent_core::config::AppEntry;

    pub fn launch(_app: &AppEntry) -> Result<(), String> {
        Err("spouštění aplikací umí jen Windows".into())
    }

    pub fn power(_action: PowerAction) -> Result<(), String> {
        Err("napájení umí jen Windows".into())
    }

    pub fn detect_apps() -> Vec<AppEntry> {
        Vec::new()
    }

    pub fn fullscreen_busy() -> bool {
        false
    }

    pub fn do_not_disturb() -> bool {
        false
    }

    pub fn fullscreen() -> agent_core::desk::Fullscreen {
        agent_core::desk::Fullscreen::None
    }

    pub fn process_tree_usage() -> Option<super::ProcUsage> {
        None
    }

    pub fn idle_seconds() -> u64 {
        0
    }

    pub fn session_locked() -> bool {
        false
    }

    pub fn local_hour() -> Option<u8> {
        None
    }

    /// mimo Windows jen pro vývoj: datum v UTC
    pub fn local_date() -> String {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        agent_core::history::date_from_unix(now)
    }

    pub fn open_url(_url: &str) -> Result<(), String> {
        Err("otevření prohlížeče umí jen Windows".into())
    }

    pub fn top_windows() -> Vec<agent_core::roam::WinInfo> {
        Vec::new()
    }

    pub fn window_rect(_id: u64) -> Option<agent_core::roam::Rect> {
        None
    }

    pub fn foreground_window() -> Option<u64> {
        None
    }
}
