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
#[path = "system/windows.rs"]
mod platform;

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
