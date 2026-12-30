//! Jarvis pro PC (MRK-156) – ikona v oznamovací oblasti, okno nastavení a agent na pozadí.
//!
//! Vlákna: `agent` (heartbeat + long-poll příkazů z Hubu, backoff po chybě) a `power` (každou sekundu časovač
//! napájení, popisek ikony a postavička na ploše – MRK-17) a `update` (automatické aktualizace – MRK-174).
//! Token zařízení je jen ve Správci pověření Windows, nastavení v %APPDATA%.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod chat_window;
mod dragon_menu;
mod perf_monitor;
mod roaming;
mod system;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use agent_core::agent::{
    backoff, note, run_due_power, Agent, AgentState, PowerTimer, TickOutcome, POLL_WAIT_SECONDS,
};
use agent_core::client::{self, HttpHub};
use agent_core::config::{clean_apps, slugify, AgentConfig, AppEntry};
use agent_core::events::{EventTracker, Notice, Tone};
use agent_core::greeting::GreetingTracker;
use agent_core::history::{HistorySummary, Interaction, Spot};
use agent_core::life::{Presence, Step};
use agent_core::look;
use agent_core::mascot::{self, MascotView};
use agent_core::personality::{self, PersonalityTracker};
use agent_core::protocol::PairRequest;
use agent_core::replays::{self, ReplayState, ReplayWatcher, ScanOutcome};
use agent_core::roam::Roamer;
use agent_core::shortcuts;
use agent_core::update::{self, CheckOutcome, InstallGate, UpdateSchedule};
use agent_core::wardrobe;
use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, PhysicalPosition, State, WebviewWindow, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_updater::UpdaterExt;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const KEYRING_SERVICE: &str = "StandaHub Jarvis";
const KEYRING_USER: &str = "device-token";
const TRAY_ID: &str = "main";
const REPLAY_SCAN_EVERY: Duration = Duration::from_secs(20);
const MASCOT: &str = "mascot";
/// MRK-191: krok historie draka (minuty odpočinku, milníky, uložení)
const DRAGON_EVERY: Duration = Duration::from_secs(60);

struct Shared {
    config: Mutex<AgentConfig>,
    state: Mutex<AgentState>,
    timer: Arc<Mutex<PowerTimer>>,
    config_path: PathBuf,
    /// MRK-158: nahrávání replayů – trvalý stav (co je hotové) a poslední chyba pro okno
    replays: Mutex<ReplayState>,
    replays_path: PathBuf,
    replays_error: Mutex<Option<String>>,
    /// Generace relace (review #139): párování, odpárování a pauza ji zvýší. Agent provádí každý příkaz pod tímhle
    /// zámkem a jen pro generaci, se kterou poll začal – odpověď staré relace tak nic nespustí ani nenastaví.
    session: Mutex<u64>,
    /// MRK-174: výsledek poslední kontroly aktualizací pro okno a „zkontrolovat hned“ z okna
    update_status: Mutex<Option<String>>,
    update_now: AtomicBool,
    /// MRK-180: uživatel se vrátil k PC – agent se hned zeptá na ranní pozdrav (spojí se s přivítáním)
    greet_now: AtomicBool,
    /// MRK-191: historie draka se mění v paměti (kliky, animace) a ukládá se nejvýš jednou za minutu
    history_dirty: AtomicBool,
    /// MRK-188: pohyb draka po ploše, omezený pohyb z Windows (hlásí postavička), zaregistrované zkratky a chyba
    /// jejich registrace pro okno
    roam: Mutex<Roamer>,
    reduced_motion: AtomicBool,
    /// MRK-198: kde je v okně postavičky drak (a bublina) – jinde kliky propadnou do okna pod ním
    hit_mask: Mutex<Option<agent_core::hitmask::HitMask>>,
    shortcuts: Mutex<roaming::Shortcuts>,
    shortcut_error: Mutex<Option<String>>,
    /// postavička je právě vidět (`sync_mascot`; nouzové skrytí ho volá hned, ne až za sekundu)
    shown: Mutex<Option<bool>>,
    /// MRK-205: průběžné měření výkonu draka
    perf: Mutex<perf_monitor::PerfState>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------- token (Správce pověření Windows) ----------

fn token_entry() -> Option<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).ok()
}

fn load_token() -> Option<String> {
    token_entry()?.get_password().ok().filter(|t| !t.is_empty())
}

fn save_token(token: &str) -> Result<(), String> {
    token_entry()
        .ok_or("Správce pověření není dostupný.")?
        .set_password(token)
        .map_err(|e| format!("Token se nepodařilo uložit: {e}"))
}

fn delete_token() {
    if let Some(e) = token_entry() {
        let _ = e.delete_credential();
    }
}

impl Shared {
    fn save_config(&self, cfg: &AgentConfig) -> Result<(), String> {
        cfg.save(&self.config_path)
            .map_err(|e| format!("Nastavení se nepodařilo uložit: {e}"))
    }

    /// Nová relace: zvýší generaci a vrátí její zámek, ať volající dokončí změnu dřív, než agent cokoli provede.
    fn new_session(&self) -> MutexGuard<'_, u64> {
        let mut g = lock(&self.session);
        *g += 1;
        g
    }

    fn set_paused(&self, paused: Option<bool>) -> Result<(), String> {
        let _session = self.new_session();
        self.update_config(|c| c.paused = paused.unwrap_or(!c.paused))
            .map(|_| ())
    }

    /// MRK-191: změna historie draka jen v paměti; uloží ji `dragon_tick` (nejvýš jednou za minutu).
    fn with_history(&self, f: impl FnOnce(&mut agent_core::history::DragonHistory)) {
        f(&mut lock(&self.config).dragon_history);
        self.history_dirty.store(true, Ordering::SeqCst);
    }

    fn mascot_shown(&self) -> bool {
        *lock(&self.shown) == Some(true)
    }

    fn flush_history(&self) {
        if self.history_dirty.swap(false, Ordering::SeqCst) {
            // zápis pod zámkem: starší kopie nesmí přepsat současnou změnu nastavení
            let cfg = lock(&self.config);
            if self.save_config(&cfg).is_err() {
                self.history_dirty.store(true, Ordering::SeqCst); // zkusí příště
            }
        }
    }

    fn update_config(&self, f: impl FnOnce(&mut AgentConfig)) -> Result<AgentConfig, String> {
        let mut cfg = lock(&self.config);
        f(&mut cfg);
        self.save_config(&cfg)?;
        Ok(cfg.clone())
    }
}

// ---------- vlákna ----------

fn agent_loop(shared: Arc<Shared>) {
    let exec = system::SystemExecutor::new();
    let mut agent = Agent::new(VERSION);
    agent.timer = shared.timer.clone();
    let mut failures = 0u32;
    let mut current_session = u64::MAX;
    let mut watcher = ReplayWatcher::default();
    let mut next_replay_scan = Instant::now();
    let mut greeting = GreetingTracker::default();
    let mut personality = PersonalityTracker::default();
    let mut events = EventTracker::new(&lock(&shared.config).seen_events);
    loop {
        let session = *lock(&shared.session);
        if session != current_session {
            agent.reset(); // dávka i výsledky staré relace (jiný token / pauza) se zahodí
            greeting.reset();
            personality.reset();
            events.reset();
            current_session = session;
            failures = 0;
        }
        let cfg = lock(&shared.config).clone();
        let token = load_token();
        let blocked = lock(&shared.state).unauthorized;
        let (Some(token), false, false) = (token, cfg.paused || cfg.hub_url.is_empty(), blocked)
        else {
            lock(&shared.state).connected = false;
            thread::sleep(Duration::from_secs(1));
            continue;
        };
        let hub = HttpHub::new(&cfg.hub_url, &token);
        if Instant::now() >= next_replay_scan {
            next_replay_scan = Instant::now() + REPLAY_SCAN_EVERY;
            scan_replays(&shared, &cfg, &hub, &mut watcher, &mut agent, session);
        }
        if shared.greet_now.swap(false, Ordering::SeqCst) {
            greeting.reset(); // návrat k PC: ranní pozdrav hned, ne až za 30 min
        }
        if cfg.mascot_enabled {
            // MRK-216: ranní pozdrav počká na konec soustředění (jinak by se den označil jako odbytý)
            // konec hlídá i tahle smyčka: skrytý drak se na stav neptá a události by jinak čekaly napořád
            let now = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let focusing = {
                let mut st = lock(&shared.state);
                agent_core::focus::finish_if_due(&mut st, now);
                agent_core::focus::active(&st, now)
            };
            if !focusing {
                greet(&shared, &cfg, &hub, &mut greeting);
            }
            refresh_personality(&shared, &cfg, &hub, &mut personality);
            show_events(&shared, &hub, &mut events);
        }
        match agent.tick(
            &hub,
            &exec,
            &cfg,
            &shared.state,
            &Instant::now,
            POLL_WAIT_SECONDS,
            &shared.session,
            session,
        ) {
            TickOutcome::Ok | TickOutcome::Stale => failures = 0,
            // odvoláno v Hubu: agent stojí, dokud se znovu nespáruje (okno to ukáže)
            TickOutcome::Unauthorized => failures = 0,
            TickOutcome::Retry => {
                thread::sleep(backoff(failures));
                failures = failures.saturating_add(1);
            }
        }
    }
}

/// MRK-163: ranní pozdrav – jednou denně bublina s přehledem dne z Hubu. Chyba se jen přeskočí (zkusí se za 5 min),
/// spojení hlídá hlavní smyčka.
fn greet(shared: &Shared, cfg: &AgentConfig, hub: &HttpHub, tracker: &mut GreetingTracker) {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let Ok(Some(due)) = tracker.poll(hub, cfg.last_greeting_date.as_deref(), now) else {
        return;
    };
    lock(&shared.state).greeting = Some((due.text, now));
    let _ = shared.update_config(|c| c.last_greeting_date = Some(due.date));
}

/// MRK-181: události z Hubu (termíny, návyky, M-ko, čas ve hrách, provoz) – jednou za minutu se zeptá, ukazuje
/// po jedné, jen když je bublina volná a PC není ve hře / na celé obrazovce (drak je tam schovaný). Ukázaná id se
/// uloží do nastavení, takže se nic neopakuje ani po restartu.
fn show_events(shared: &Shared, hub: &HttpHub, tracker: &mut EventTracker) {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if tracker.poll(hub, now).is_ok() {
        // MRK-203: vyřízeno jinde (telefon, Hub) → bublina s tlačítky u draka zmizí
        let rewards = {
            let mut st = lock(&shared.state);
            // MRK-215: odznaky za minulý týden (platnost hlídá datum, ne bublina)
            st.rewards = tracker.rewards(&system::local_date());
            if st
                .notice
                .as_ref()
                .is_some_and(|n| n.fresh(now) && tracker.resolved_elsewhere(n))
            {
                st.notice = None;
            }
            st.rewards.clone()
        };
        // MRK-243: odznak odemyká předmět v inventáři natrvalo (config se uloží jen při novém odemčení;
        // zámek stavu už je uvolněný)
        let fresh = wardrobe::newly_unlocked(&lock(&shared.config).mascot_unlocked, &rewards);
        if !fresh.is_empty() {
            let _ = shared.update_config(|c| c.mascot_unlocked.extend(fresh));
        }
    }
    let free = !system::fullscreen_busy() && mascot::bubble_free(&lock(&shared.state), now);
    let Some(notice) = tracker.next(free, now) else {
        return;
    };
    lock(&shared.state).notice = Some(notice);
    let seen = tracker.seen();
    let _ = shared.update_config(|c| c.seen_events = seen);
}

/// MRK-185: profil osobnosti z Hubu (jednou za minutu). Změna se uloží do nastavení (cache) a zvýší počítadlo –
/// postavička pak předvede ukázkovou reakci. Chyba nic nemaže: drak dál žije podle cache.
fn refresh_personality(
    shared: &Shared,
    cfg: &AgentConfig,
    hub: &HttpHub,
    tracker: &mut PersonalityTracker,
) {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let Ok(Some(fresh)) = tracker.poll(hub, cfg.personality.as_ref(), now) else {
        return;
    };
    {
        let mut st = lock(&shared.state);
        // náhled jen při skutečné změně rysů (ne při prvním stažení výchozího profilu)
        if st.personality != fresh.traits {
            st.personality = fresh.traits;
            st.personality_rev = st.personality_rev.wrapping_add(1);
        }
    }
    let _ = shared.update_config(|c| c.personality = Some(fresh));
}

/// MRK-158: jedno prohledání složky replayů (každých 20 s mezi obrátkami agenta). Nahrává jen pro aktuální relaci.
fn scan_replays(
    shared: &Shared,
    cfg: &AgentConfig,
    hub: &HttpHub,
    watcher: &mut ReplayWatcher,
    agent: &mut Agent,
    session: u64,
) {
    let dir = replays::replays_dir(cfg);
    let (enabled, error) = match (&dir, cfg.replays_enabled) {
        (_, false) => (false, None),
        (None, true) => (
            false,
            Some(
                "Složka replayů není známá – přidej World of Tanks do aplikací nebo nastav složku."
                    .to_string(),
            ),
        ),
        (Some(dir), true) => {
            let mut state = lock(&shared.replays).clone();
            let before = state.clone();
            let still_valid = || *lock(&shared.session) == session;
            let uploaded_before = state.uploaded;
            let outcome = watcher.scan(dir, &mut state, hub, SystemTime::now(), &still_valid);
            if state != before && still_valid() {
                let _ = state.save(&shared.replays_path);
                if state.uploaded > uploaded_before {
                    // MRK-17: bublina postavičky a „Poslední příkazy“ v okně
                    let last = state.last_uploaded.clone().unwrap_or_default();
                    note(
                        &shared.state,
                        "Replay",
                        &format!("Nahrán do Hubu: {last}"),
                        true,
                    );
                }
                *lock(&shared.replays) = state;
            }
            match outcome {
                ScanOutcome::Ok(_) => (true, None),
                ScanOutcome::NoDir => {
                    (false, Some(format!("Složka {} neexistuje.", dir.display())))
                }
                ScanOutcome::Retry(msg) => (true, Some(msg)),
                ScanOutcome::Unauthorized => (true, None), // vyřeší obrátka agenta (zastaví se a ukáže odvolání)
            }
        }
    };
    *lock(&shared.replays_error) = error;
    agent.replays = (enabled, lock(&shared.replays).uploaded);
}

fn tray_tooltip(shared: &Shared, paired: bool) -> String {
    let cfg = lock(&shared.config);
    let st = lock(&shared.state);
    let status = if !paired || st.unauthorized {
        "nespárováno"
    } else if cfg.paused {
        "pozastaveno"
    } else if st.connected {
        "připojeno"
    } else {
        "nepřipojeno"
    };
    match st.pending_power {
        Some((action, secs)) => format!(
            "Jarvis pro PC – {status} · {} za {} min",
            action.label(),
            secs.div_ceil(60)
        ),
        None => format!("Jarvis pro PC – {status}"),
    }
}

/// MRK-17: postavička je vidět, když je zapnutá a neběží hra ani nic přes celou obrazovku. Pozici po přetažení
/// uloží do nastavení (čte se jednou za sekundu – během tažení se nic neukládá opakovaně). MRK-188: během výletu
/// se pozice neukládá – bidýlko mění jen ruční přesun.
fn sync_mascot(shared: &Shared, app: &AppHandle) {
    let Some(w) = app.get_webview_window(MASCOT) else {
        return;
    };
    let (enabled, saved) = {
        let cfg = lock(&shared.config);
        (cfg.mascot_enabled, cfg.mascot_pos)
    };
    // MRK-196: celá obrazovka schová draka jen na svém monitoru
    let visible = enabled && !roaming::covered_by_fullscreen(app);
    {
        let mut shown = lock(&shared.shown);
        if *shown != Some(visible) {
            let _ = if visible { w.show() } else { w.hide() };
            *shown = Some(visible);
        }
    }
    if visible && !lock(&shared.roam).busy() {
        if let Ok(pos) = w.outer_position() {
            if saved != Some((pos.x, pos.y)) {
                let _ = shared.update_config(|c| c.mascot_pos = Some((pos.x, pos.y)));
            }
        }
    }
}

/// Výchozí místo postavičky: vpravo dole nad hlavním panelem (nebo uložená pozice, pokud je na některém monitoru).
fn place_mascot(w: &WebviewWindow, saved: Option<(i32, i32)>) {
    let monitors = w.available_monitors().unwrap_or_default();
    if let Some((x, y)) = saved {
        let on_screen = monitors.iter().any(|m| {
            let (p, s) = (m.position(), m.size());
            x >= p.x && y >= p.y && x < p.x + s.width as i32 && y < p.y + s.height as i32
        });
        if on_screen {
            let _ = w.set_position(PhysicalPosition::new(x, y));
            return;
        }
    }
    if let (Ok(Some(m)), Ok(size)) = (w.primary_monitor(), w.outer_size()) {
        let (p, s, scale) = (m.position(), m.size(), m.scale_factor());
        let margin = (24.0 * scale) as i32;
        let taskbar = (56.0 * scale) as i32;
        let x = p.x + s.width as i32 - size.width as i32 - margin;
        let y = p.y + s.height as i32 - size.height as i32 - taskbar;
        let _ = w.set_position(PhysicalPosition::new(x, y));
    }
}

fn power_loop(shared: Arc<Shared>, app: AppHandle) {
    let exec = system::SystemExecutor::new();
    let mut last_tip = String::new();
    let mut presence = Presence::default();
    let mut next_dragon = Instant::now() + DRAGON_EVERY;
    loop {
        run_due_power(&shared.timer, &exec, &shared.state, Instant::now());
        track_presence(&shared, &mut presence);
        sync_mascot(&shared, &app);
        if Instant::now() >= next_dragon {
            next_dragon = Instant::now() + DRAGON_EVERY;
            dragon_tick(&shared, &app, shared.mascot_shown());
        }
        let tip = tray_tooltip(&shared, load_token().is_some());
        if tip != last_tip {
            if let Some(tray) = app.tray_by_id(TRAY_ID) {
                let _ = tray.set_tooltip(Some(&tip));
            }
            last_tip = tip;
        }
        thread::sleep(Duration::from_secs(1));
    }
}

/// MRK-191: jednou za minutu – minuta odpočinku v oblasti obrazovky, kde drak je, milník (jen když je bublina
/// volná a nic neběží přes celou obrazovku) a uložení historie, pokud se změnila.
fn dragon_tick(shared: &Shared, app: &AppHandle, visible: bool) {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if visible {
        if let Some(spot) = app.get_webview_window(MASCOT).and_then(|w| mascot_spot(&w)) {
            shared.with_history(|h| h.record_rest(spot, 1));
        }
    }
    let enabled = lock(&shared.config).mascot_enabled;
    if enabled
        && visible
        && !roaming::covered_by_fullscreen(app)
        && mascot::bubble_free(&lock(&shared.state), now)
    {
        let today = system::local_date();
        let mut due = None;
        shared.with_history(|h| due = h.take_milestone(&today));
        if let Some(m) = due {
            let mut st = lock(&shared.state);
            st.notice = Some(Notice::plain(
                m.id,
                m.text,
                Tone::Joy,
                now,
                agent_core::events::SHOW_SECONDS,
            ));
            st.milestone_rev = st.milestone_rev.wrapping_add(1);
        }
    }
    shared.flush_history();
}

/// Oblast obrazovky podle středu okna postavičky na jejím monitoru.
fn mascot_spot(w: &WebviewWindow) -> Option<Spot> {
    let (pos, size, m) = (
        w.outer_position().ok()?,
        w.outer_size().ok()?,
        w.current_monitor().ok()??,
    );
    let center = (
        pos.x + size.width as i32 / 2,
        pos.y + size.height as i32 / 2,
    );
    let (mp, ms) = (m.position(), m.size());
    Some(Spot::of(center, (mp.x, mp.y, ms.width, ms.height)))
}

/// MRK-180: přítomnost u PC (nečinnost vstupu, zamčení) → denní doba, únava a návrat pro draka.
fn track_presence(shared: &Shared, presence: &mut Presence) {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let step = presence.tick(now, system::idle_seconds(), system::session_locked());
    if step == Step::Returned {
        shared.greet_now.store(true, Ordering::SeqCst);
    }
    lock(&shared.state).life = presence.life(now, system::local_hour());
}

/// MRK-174: automatické aktualizace. Plugin stáhne `latest.json` z GitHub Releases (kanál `desktop-latest`),
/// ověří podpis instalátoru zabudovaným veřejným klíčem a nainstaluje ho (NSIS, bez dotazů). Rozhodnutí kdy:
/// `agent_core::update` – nikdy během hry ani časovače napájení.
fn update_loop(shared: Arc<Shared>, app: AppHandle) {
    let mut schedule = UpdateSchedule::new(Instant::now());
    loop {
        thread::sleep(Duration::from_secs(5));
        let forced = shared.update_now.swap(false, Ordering::SeqCst);
        if !forced && (!lock(&shared.config).auto_update || !schedule.due(Instant::now())) {
            continue;
        }
        let outcome = tauri::async_runtime::block_on(try_update(&shared, &app));
        schedule.done(Instant::now(), outcome);
    }
}

async fn try_update(shared: &Shared, app: &AppHandle) -> CheckOutcome {
    let status = |text: String| *lock(&shared.update_status) = Some(text);
    let found = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(e) => Err(e),
    };
    let update = match found {
        Ok(Some(update)) => update,
        Ok(None) => {
            status("Máš nejnovější verzi.".into());
            return CheckOutcome::UpToDate;
        }
        Err(e) => {
            status(format!("Kontrola se nepovedla: {e}"));
            return CheckOutcome::Failed;
        }
    };
    let power = lock(&shared.state).pending_power.is_some();
    if update::busy(system::fullscreen_busy(), power).is_some() {
        status(format!("Verze {} čeká, až dohraješ", update.version));
        return CheckOutcome::Deferred;
    }
    lock(&shared.state).updating = Some(update.version.clone());
    let failed = |e: String| {
        lock(&shared.state).updating = None;
        let _ = shared.update_config(|c| c.resume_hidden = false);
        status(format!(
            "Aktualizace na {} se nepovedla: {e}",
            update.version
        ));
        CheckOutcome::Failed
    };
    let bytes = match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => bytes,
        Err(e) => return failed(e.to_string()),
    };
    // stahování trvá – stav se mohl změnit, takže znovu ověřit těsně před instalací (a držet zámek časovače)
    let gate: InstallGate<tauri_plugin_updater::Error> =
        update::install_when_idle(&shared.timer, system::fullscreen_busy, || {
            // po instalaci se aplikace spustí znovu – na pozadí, ne s otevřeným oknem
            let _ = shared.update_config(|c| c.resume_hidden = true);
            update.install(&bytes)?;
            app.restart()
        });
    match gate {
        InstallGate::Busy(_) => {
            lock(&shared.state).updating = None;
            status(format!("Verze {} čeká, až dohraješ", update.version));
            CheckOutcome::Deferred
        }
        InstallGate::Ran(Ok(())) => CheckOutcome::UpToDate,
        InstallGate::Ran(Err(e)) => failed(e.to_string()),
    }
}

// ---------- příkazy okna ----------

#[derive(Serialize)]
struct View {
    hub_url: String,
    device_name: String,
    device_id: Option<i64>,
    paused: bool,
    paired: bool,
    autostart: bool,
    apps: Vec<AppEntry>,
    state: AgentState,
    version: &'static str,
    replays_enabled: bool,
    /// složka z nastavení (prázdné = automaticky) a skutečně použitá
    replays_dir_setting: String,
    replays_dir: Option<String>,
    replays_uploaded: u64,
    replays_last: Option<String>,
    replays_error: Option<String>,
    mascot_enabled: bool,
    /// adresa Hubu pro prohlížeč z nastavení (prázdné = automaticky) a skutečně použitá
    hub_web_url_setting: String,
    hub_web_url: Option<String>,
    /// MRK-174
    auto_update: bool,
    update_status: Option<String>,
    /// MRK-191: přehled historie draka
    dragon: HistorySummary,
    /// MRK-188: pohyb draka a ruční ovládání
    mascot_roam: bool,
    mascot_windows: bool,
    mascot_dodge: bool,
    mascot_anchored: bool,
    mascot_click_through: bool,
    shortcut_home: String,
    shortcut_hide: String,
    shortcut_error: Option<String>,
    /// MRK-199
    mascot_reactor: String,
    /// MRK-205
    mascot_size: u16,
    mascot_power: String,
    mascot_sound: bool,
    mascot_volume: u8,
    mascot_sound_quiet: bool,
    /// MRK-215
    mascot_rewards: bool,
    /// MRK-214
    mascot_season: bool,
    /// MRK-243
    mascot_accessory: String,
    mascot_perch: String,
    mascot_inventory: Vec<wardrobe::InventoryEntry>,
}

#[tauri::command]
fn get_state(app: AppHandle, shared: State<'_, Arc<Shared>>) -> View {
    let cfg = lock(&shared.config).clone();
    let replay_state = lock(&shared.replays).clone();
    let replays_dir = replays::replays_dir(&cfg).map(|d| d.to_string_lossy().into_owned());
    View {
        replays_enabled: cfg.replays_enabled,
        replays_dir_setting: cfg.replays_dir.clone().unwrap_or_default(),
        replays_dir,
        replays_uploaded: replay_state.uploaded,
        replays_last: replay_state.last_uploaded,
        replays_error: lock(&shared.replays_error).clone(),
        mascot_enabled: cfg.mascot_enabled,
        hub_web_url_setting: cfg.hub_web_url.clone().unwrap_or_default(),
        hub_web_url: cfg.web_url(),
        auto_update: cfg.auto_update,
        update_status: lock(&shared.update_status).clone(),
        dragon: cfg.dragon_history.summary(&system::local_date()),
        mascot_roam: cfg.mascot_roam,
        mascot_windows: cfg.mascot_windows,
        mascot_dodge: cfg.mascot_dodge,
        mascot_anchored: cfg.mascot_anchored,
        mascot_click_through: cfg.mascot_click_through,
        shortcut_home: cfg.shortcut_home.clone(),
        shortcut_hide: cfg.shortcut_hide.clone(),
        shortcut_error: lock(&shared.shortcut_error).clone(),
        mascot_reactor: cfg.mascot_reactor.clone(),
        mascot_size: cfg.mascot_size,
        mascot_power: cfg.mascot_power.clone(),
        mascot_sound: cfg.mascot_sound,
        mascot_volume: cfg.mascot_volume,
        mascot_sound_quiet: cfg.mascot_sound_quiet,
        mascot_rewards: cfg.mascot_rewards,
        mascot_season: cfg.mascot_season,
        mascot_accessory: wardrobe::effective_accessory(
            &cfg.mascot_accessory,
            &cfg.mascot_unlocked,
        ),
        mascot_perch: wardrobe::effective_perch(&cfg.mascot_perch),
        mascot_inventory: wardrobe::inventory(&cfg.mascot_unlocked),
        hub_url: cfg.hub_url,
        device_name: cfg.device_name,
        device_id: cfg.device_id,
        paused: cfg.paused,
        paired: load_token().is_some(),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        apps: cfg.apps,
        state: lock(&shared.state).clone(),
        version: VERSION,
    }
}

#[tauri::command]
async fn pair(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    hub_url: String,
    code: String,
    name: String,
) -> Result<String, String> {
    let url = client::normalize_hub_url(&hub_url)?;
    let name = name.trim().chars().take(80).collect::<String>();
    let body = PairRequest {
        code,
        name: name.clone(),
        platform: "windows".into(),
        agent_version: VERSION.into(),
    };
    let request_url = url.clone();
    let resp = tauri::async_runtime::spawn_blocking(move || client::pair(&request_url, &body))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let _session = shared.new_session();
    save_token(&resp.token)?;
    shared.update_config(|c| {
        c.hub_url = url;
        c.device_name = resp.name.clone();
        c.device_id = Some(resp.device_id);
        c.paused = false;
    })?;
    let autostart_note = autostart::after_pair(&app, &shared);
    let mut st = lock(&shared.state);
    st.unauthorized = false;
    st.last_error = None;
    Ok(format!("Spárováno jako „{}“.{autostart_note}", resp.name))
}

#[tauri::command]
fn unpair(shared: State<'_, Arc<Shared>>) -> Result<(), String> {
    let _session = shared.new_session();
    delete_token();
    lock(&shared.timer).cancel();
    shared.update_config(|c| c.device_id = None)?;
    let mut st = lock(&shared.state);
    st.connected = false;
    st.unauthorized = false;
    Ok(())
}

#[tauri::command]
fn set_paused(shared: State<'_, Arc<Shared>>, paused: bool) -> Result<(), String> {
    shared.set_paused(Some(paused))
}

/// MRK-158: zapnutí nahrávání replayů a vlastní složka (prázdná = `replays` vedle WorldOfTanks.exe).
#[tauri::command]
fn set_replays(shared: State<'_, Arc<Shared>>, enabled: bool, dir: String) -> Result<(), String> {
    let dir = dir.trim().trim_matches('"').to_string();
    if !dir.is_empty() && !std::path::Path::new(&dir).is_dir() {
        return Err("Tahle složka neexistuje.".into());
    }
    shared
        .update_config(|c| {
            c.replays_enabled = enabled;
            c.replays_dir = if dir.is_empty() { None } else { Some(dir) };
        })
        .map(|_| ())
}

/// MRK-17: co má postavička ukázat (výraz, bublina, popisek).
#[tauri::command]
fn mascot_state(shared: State<'_, Arc<Shared>>) -> MascotView {
    let (paused, reactor, power, sound, rewards_on, season, wear) = {
        let c = lock(&shared.config);
        (
            c.paused,
            c.mascot_reactor.clone(),
            c.mascot_power.clone(),
            (c.mascot_sound, c.mascot_volume, c.mascot_sound_quiet),
            c.mascot_rewards,
            c.mascot_season,
            (
                wardrobe::effective_accessory(&c.mascot_accessory, &c.mascot_unlocked),
                wardrobe::effective_perch(&c.mascot_perch),
            ),
        )
    };
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // MRK-216: doba soustředění uplynula → konec a jedna klidná bublina (okno se ptá několikrát za sekundu)
    let focus = {
        let mut st = lock(&shared.state);
        agent_core::focus::finish_if_due(&mut st, now);
        agent_core::focus::active(&st, now)
    };
    let mut view = mascot::view(&lock(&shared.state), load_token().is_some(), paused, now);
    view.reactor = reactor;
    if !rewards_on {
        view.rewards.clear();
    }
    view.season = season;
    (view.accessory, view.perch) = wear;
    view.power = power;
    // MRK-189: zvuky – stav Windows (Nerušit, celá obrazovka) se ptá jen se zapnutými zvuky
    let (on, volume, quiet) = sound;
    let night = view.life.daypart == agent_core::life::Daypart::Night;
    let on = on && !focus; // při soustředění drak mlčí
    view.sound = look::sound(
        on,
        volume,
        quiet,
        night,
        on && quiet && system::do_not_disturb(),
    );
    view
}

/// MRK-203: „Hotovo“ / „Odložit“ z bubliny draka. Okno pošle identitu ukázané bubliny, akci a id volby; položku
/// (`ref`) bere agent z bubliny jen tehdy, když je to pořád ta samá (`events::claim_action`), takže okno nemůže
/// vyřídit nic jiného ani novější bublinu. Zápis dělá Hub (audit); výsledek – i chybu nebo offline – drak řekne.
#[tauri::command]
async fn notice_action(
    shared: State<'_, Arc<Shared>>,
    notice: String,
    action: String,
    option: Option<String>,
) -> Result<(), String> {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let reference = agent_core::events::claim_action(
        &mut lock(&shared.state).notice,
        &notice,
        &action,
        option.as_deref(),
        now,
    )?;
    let hub_url = lock(&shared.config).hub_url.clone();
    let token = load_token().filter(|_| !hub_url.is_empty());
    let reply = match token {
        Some(token) => {
            let result = tauri::async_runtime::spawn_blocking(move || {
                use agent_core::events::ActApi;
                HttpHub::new(&hub_url, &token).act(&reference, &action, option.as_deref())
            })
            .await
            .unwrap_or_else(|e| Err(agent_core::client::ApiError::Network(e.to_string())));
            let done = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(now);
            agent_core::events::action_reply(result, done)
        }
        // nespárováno: nic se neodeslalo – to jde říct jistě
        None => Notice::plain(
            format!("reply:{now}"),
            "Nejsem spárovaný s Hubem, nic se neuložilo.".into(),
            Tone::Alert,
            now,
            agent_core::events::REPLY_SECONDS,
        ),
    };
    lock(&shared.state).notice = Some(reply);
    Ok(())
}

/// MRK-191: postavička hlásí interakci (klik, hlazení) nebo předvedenou animaci. Jen pevné druhy a názvy klipů –
/// nic jiného se neukládá.
#[tauri::command]
fn dragon_record(
    shared: State<'_, Arc<Shared>>,
    kind: String,
    name: Option<String>,
) -> Result<(), String> {
    match kind.as_str() {
        "click" => shared.with_history(|h| h.record(Interaction::Click)),
        "pet" => shared.with_history(|h| h.record(Interaction::Pet)),
        "anim" => {
            let name = name.unwrap_or_default();
            let mut ok = false;
            shared.with_history(|h| ok = h.record_animation(&name));
            if !ok {
                return Err("Neznámá animace.".into());
            }
        }
        _ => return Err("Neznámý druh záznamu.".into()),
    }
    Ok(())
}

/// MRK-191: smazat historii draka (počty, místa, animace, milníky); dnešek se stane novým prvním dnem.
#[tauri::command]
fn reset_dragon_history(shared: State<'_, Arc<Shared>>) -> Result<(), String> {
    let today = system::local_date();
    shared.history_dirty.store(false, Ordering::SeqCst);
    shared
        .update_config(|c| {
            c.dragon_history = Default::default();
            c.dragon_history.start(&today);
        })
        .map(|_| ())
}

/// MRK-17: klik na postavičku – chat s Jarvisem v Hubu ve výchozím prohlížeči; bez adresy otevře nastavení.
#[tauri::command]
fn open_hub(app: AppHandle, shared: State<'_, Arc<Shared>>) -> Result<(), String> {
    open_hub_now(&app, &shared)
}

/// Chat Hubu v prohlížeči; bez nastavené adresy Hubu okno aplikace (MRK-202: i z rychlého menu draka).
fn open_hub_now(app: &AppHandle, shared: &Shared) -> Result<(), String> {
    match lock(&shared.config).web_url() {
        Some(url) => system::open_url(&format!("{url}/ai")),
        None => {
            show_window(app);
            Ok(())
        }
    }
}

/// MRK-17: zapnutí postavičky a adresa Hubu pro prohlížeč (prázdná = adresa API bez portu).
#[tauri::command]
fn set_mascot(
    shared: State<'_, Arc<Shared>>,
    enabled: bool,
    web_url: String,
) -> Result<(), String> {
    let web_url = web_url.trim().to_string();
    let web_url = if web_url.is_empty() {
        None
    } else {
        Some(client::normalize_hub_url(&web_url)?)
    };
    shared
        .update_config(|c| {
            c.mascot_enabled = enabled;
            c.hub_web_url = web_url;
        })
        .map(|_| ())
}

/// MRK-199: vzhled draka z okna nastavení (barva reaktoru); postavička si ho přečte v příštím `mascot_state`.
#[tauri::command]
fn set_dragon_look(shared: State<'_, Arc<Shared>>, reactor: String) -> Result<(), String> {
    let reactor = look::validate_reactor(&reactor)?;
    shared
        .update_config(|c| c.mascot_reactor = reactor)
        .map(|_| ())
}

/// MRK-205: velikost draka a režim výkonu z okna nastavení. Velikost se projeví hned (okno postavičky se zvětší
/// nebo zmenší a zůstane stát na stejném místě).
#[tauri::command]
fn set_dragon_display(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    size: u16,
    power: String,
) -> Result<(), String> {
    let size = look::validate_size(size)?;
    let power = look::validate_power(&power)?;
    let old = lock(&shared.config).mascot_size;
    shared.update_config(|c| {
        c.mascot_size = size;
        c.mascot_power = power;
    })?;
    if size != old {
        roaming::resize_mascot(&shared, &app, true);
    }
    Ok(())
}

/// MRK-189: zvuky draka – zapnutí, hlasitost (0–100) a ticho v noci / při Nerušit.
#[tauri::command]
fn set_dragon_sound(
    shared: State<'_, Arc<Shared>>,
    on: bool,
    volume: u8,
    quiet: bool,
) -> Result<(), String> {
    let volume = look::validate_volume(volume)?;
    shared.update_config(|c| {
        c.mascot_sound = on;
        c.mascot_volume = volume;
        c.mascot_sound_quiet = quiet;
    })?;
    Ok(())
}

/// MRK-215: odznaky za úspěšný týden zapnout / vypnout.
#[tauri::command]
fn set_dragon_rewards(shared: State<'_, Arc<Shared>>, on: bool) -> Result<(), String> {
    shared.update_config(|c| c.mascot_rewards = on)?;
    Ok(())
}

/// MRK-214: sezónní doplňky draka zapnout / vypnout.
#[tauri::command]
fn set_dragon_season(shared: State<'_, Arc<Shared>>, on: bool) -> Result<(), String> {
    shared.update_config(|c| c.mascot_season = on)?;
    Ok(())
}

/// MRK-243: doplněk z inventáře a vzhled bidýlka. Neznámý nebo zamčený předmět je chyba (nic se neuloží).
#[tauri::command]
fn set_dragon_wardrobe(
    shared: State<'_, Arc<Shared>>,
    accessory: String,
    perch: String,
) -> Result<(), String> {
    let unlocked = lock(&shared.config).mascot_unlocked.clone();
    let accessory = wardrobe::validate_accessory(&accessory, &unlocked)?;
    let perch = wardrobe::validate_perch(&perch)?;
    shared
        .update_config(|c| {
            c.mascot_accessory = accessory;
            c.mascot_perch = perch;
        })
        .map(|_| ())
}

/// MRK-188: pohyb draka, ukotvení, průchozí režim a globální zkratky z okna nastavení. Zkratky se uloží
/// v jednotném zápisu; neplatné nebo kolizní vrátí chybu a uložené nastavení se nezmění.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DragonSettings {
    roam: bool,
    /// MRK-195: sezení na oknech
    windows: bool,
    /// MRK-197: uhýbání (starší okno nastavení ho neposílá → vypnuto)
    #[serde(default)]
    dodge: bool,
    anchored: bool,
    click_through: bool,
    shortcut_home: String,
    shortcut_hide: String,
}

#[tauri::command]
fn set_dragon(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    settings: DragonSettings,
) -> Result<(), String> {
    let DragonSettings {
        roam,
        windows,
        dodge,
        anchored,
        click_through,
        shortcut_home,
        shortcut_hide,
    } = settings;
    let (home, hide) = shortcuts::validate_pair(&shortcut_home, &shortcut_hide)?;
    let was_anchored = lock(&shared.config).mascot_anchored;
    shared.update_config(|c| {
        c.mascot_roam = roam;
        c.mascot_windows = windows;
        c.mascot_dodge = dodge;
        c.mascot_anchored = anchored;
        c.mascot_click_through = click_through;
        c.shortcut_home = home.unwrap_or_default();
        c.shortcut_hide = hide.unwrap_or_default();
    })?;
    if (anchored && !was_anchored) || !roam {
        roaming::go_home(&shared, &app);
    }
    roaming::apply_click_through(&shared, &app);
    let res = roaming::register_shortcuts(&shared, &app);
    *lock(&shared.shortcut_error) = res.clone().err();
    res
}

/// MRK-202: rychlé menu draka u kurzoru (pravé tlačítko na postavičce).
#[tauri::command]
fn dragon_menu(app: AppHandle, shared: State<'_, Arc<Shared>>) -> Result<(), String> {
    let w = app
        .get_webview_window(MASCOT)
        .ok_or_else(|| "postavička není".to_string())?;
    dragon_menu::popup(&app, &shared, &w).map_err(|e| e.to_string())
}

/// MRK-188: „Zpět na bidýlko“ z okna nastavení.
#[tauri::command]
fn dragon_home(app: AppHandle, shared: State<'_, Arc<Shared>>) {
    roaming::go_home(&shared, &app);
}

/// MRK-198: postavička posílá masku „kde je drak“ (při změně, nejvýš 2× za s). Neplatná maska = celé okno
/// klikatelné jako dřív.
#[tauri::command]
fn set_hit_mask(shared: State<'_, Arc<Shared>>, mask: agent_core::hitmask::HitMaskIn) {
    *lock(&shared.hit_mask) = agent_core::hitmask::HitMask::parse(&mask).ok();
}

/// MRK-188: postavička hlásí omezený pohyb z Windows (prefers-reduced-motion) – pak drak sám nikam nechodí.
#[tauri::command]
fn set_reduced_motion(shared: State<'_, Arc<Shared>>, reduced: bool) {
    shared.reduced_motion.store(reduced, Ordering::Relaxed);
}

/// MRK-174: zapnout / vypnout automatické aktualizace
#[tauri::command]
fn set_auto_update(shared: State<'_, Arc<Shared>>, enabled: bool) -> Result<(), String> {
    shared
        .update_config(|c| c.auto_update = enabled)
        .map(|_| ())
}

/// MRK-174: „Zkontrolovat aktualizace“ – vlákno aktualizací se zeptá do pár sekund (i když jsou vypnuté)
#[tauri::command]
fn check_update_now(shared: State<'_, Arc<Shared>>) {
    *lock(&shared.update_status) = Some("Kontroluji…".into());
    shared.update_now.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn cancel_power(shared: State<'_, Arc<Shared>>) -> bool {
    let cancelled = lock(&shared.timer).cancel();
    lock(&shared.state).pending_power = None;
    cancelled
}

#[tauri::command]
fn detect_apps(shared: State<'_, Arc<Shared>>) -> Result<usize, String> {
    let found = system::detect_apps();
    let n = found.len();
    shared.update_config(|c| c.merge_detected(found))?;
    Ok(n)
}

#[tauri::command]
fn add_app(
    shared: State<'_, Arc<Shared>>,
    name: String,
    target: String,
    args: String,
    process: String,
) -> Result<(), String> {
    let name = name.trim().to_string();
    let target = target.trim().trim_matches('"').to_string();
    if name.is_empty() || target.is_empty() {
        return Err("Vyplň název i cestu (nebo odkaz).".into());
    }
    let mut cfg = lock(&shared.config);
    let base = slugify(&name);
    let mut id = base.clone();
    let mut n = 2;
    while cfg.app(&id).is_some() {
        let suffix = format!("-{n}");
        id = format!("{}{suffix}", &base[..base.len().min(40 - suffix.len())]);
        n += 1;
    }
    let process = process.trim();
    let process = if process.is_empty() {
        std::path::Path::new(&target)
            .file_name()
            .map(|f| f.to_string_lossy().into_owned())
            .filter(|f| f.to_ascii_lowercase().ends_with(".exe"))
    } else {
        Some(process.to_string())
    };
    let mut apps = cfg.apps.clone();
    apps.push(AppEntry {
        id,
        name,
        target,
        args: args.split_whitespace().map(str::to_string).collect(),
        process,
        detected: false,
    });
    let before = apps.len();
    cfg.apps = clean_apps(apps);
    if cfg.apps.len() < before {
        return Err("Aplikaci se nepodařilo přidat (neplatná položka nebo plný seznam).".into());
    }
    shared.save_config(&cfg)
}

#[tauri::command]
fn remove_app(shared: State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    shared
        .update_config(|c| c.apps.retain(|a| a.id != id))
        .map(|_| ())
}

// ---------- okno a ikona ----------

fn show_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Otevřít Jarvise", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "Pozastavit / obnovit", true, None::<&str>)?;
    let cancel = MenuItem::with_id(app, "cancel", "Zrušit časovač napájení", true, None::<&str>)?;
    let mascot = MenuItem::with_id(
        app,
        "mascot",
        "Jarvis na ploše: zobrazit / skrýt",
        true,
        None::<&str>,
    )?;
    // MRK-188: ruční ovládání draka – má přednost před osobností i rozběhnutým výletem
    let home = MenuItem::with_id(
        app,
        "dragon_home",
        "Drak: zpět na bidýlko",
        true,
        None::<&str>,
    )?;
    let anchor = MenuItem::with_id(
        app,
        "dragon_anchor",
        "Drak: ukotvit / pustit na procházky",
        true,
        None::<&str>,
    )?;
    let through = MenuItem::with_id(
        app,
        "dragon_through",
        "Drak: průchozí pro myš (zapnout / vypnout)",
        true,
        None::<&str>,
    )?;
    // MRK-204: chat s Jarvisem u draka
    let chat = MenuItem::with_id(app, "dragon_chat", "Napsat Jarvisovi…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Ukončit", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &open, &chat, &pause, &cancel, &sep2, &mascot, &home, &anchor, &through, &sep, &quit,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Jarvis pro PC")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let shared = app.state::<Arc<Shared>>();
            match event.id().as_ref() {
                "open" => show_window(app),
                "pause" => {
                    let _ = shared.set_paused(None);
                }
                "cancel" => {
                    lock(&shared.timer).cancel();
                    lock(&shared.state).pending_power = None;
                }
                "quit" => app.exit(0),
                // ovládání draka sdílí s rychlým menu (MRK-202); položky rychlého menu mají vlastní handler
                id if !id.starts_with("pop_") => {
                    if let Some(action) = dragon_menu::parse(id) {
                        dragon_menu::run(app, action);
                    }
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn config_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("StandaHub")
}

fn config_path() -> PathBuf {
    config_dir().join("jarvis-agent.json")
}

fn main() {
    let path = config_path();
    let mut cfg = AgentConfig::load(&path);
    if cfg.dragon_history.start(&system::local_date()) {
        let _ = cfg.save(&path); // MRK-191: den prvního spuštění draka
    }
    if cfg.apps.iter().all(|a| !a.detected) {
        cfg.merge_detected(system::detect_apps()); // první spuštění: najít WoT, Steam, Discord…
        let _ = cfg.save(&path);
    }
    let shared = Arc::new(Shared {
        config: Mutex::new(cfg.clone()),
        // MRK-185: drak žije od startu podle posledního známého profilu (bez něj výchozí), i když Hub ještě neodpověděl
        state: Mutex::new(AgentState {
            personality: personality::effective(cfg.personality.as_ref()),
            ..Default::default()
        }),
        timer: Arc::new(Mutex::new(PowerTimer::default())),
        config_path: path,
        replays: Mutex::new(ReplayState::load(
            &config_dir().join("jarvis-agent-replays.json"),
        )),
        replays_path: config_dir().join("jarvis-agent-replays.json"),
        replays_error: Mutex::new(None),
        session: Mutex::new(0),
        update_status: Mutex::new(None),
        update_now: AtomicBool::new(false),
        greet_now: AtomicBool::new(false),
        history_dirty: AtomicBool::new(false),
        roam: Mutex::new(Roamer::new(
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(1),
        )),
        reduced_motion: AtomicBool::new(false),
        hit_mask: Mutex::new(None),
        shortcuts: Mutex::new(roaming::Shortcuts::default()),
        shortcut_error: Mutex::new(None),
        shown: Mutex::new(None),
        perf: Mutex::new(perf_monitor::PerfState::default()),
    });

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app)
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    roaming::on_shortcut(app, shortcut, event.state())
                })
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![
            get_state,
            pair,
            unpair,
            set_paused,
            autostart::set_autostart,
            cancel_power,
            detect_apps,
            add_app,
            remove_app,
            set_replays,
            mascot_state,
            open_hub,
            set_mascot,
            set_auto_update,
            check_update_now,
            dragon_record,
            notice_action,
            set_dragon_sound,
            set_dragon_rewards,
            set_dragon_season,
            set_dragon_wardrobe,
            chat_window::chat_load,
            chat_window::chat_new,
            chat_window::chat_send,
            chat_window::chat_confirm,
            chat_window::chat_reject,
            reset_dragon_history,
            set_dragon,
            set_dragon_look,
            set_dragon_display,
            dragon_home,
            set_reduced_motion,
            set_hit_mask,
            dragon_menu,
            perf_monitor::mascot_perf,
            perf_monitor::perf_report,
            perf_monitor::perf_reset
        ])
        .setup(move |app| {
            build_tray(app.handle())?;
            // MRK-205: velikost draka z nastavení ještě před umístěním (uložené bidýlko je pro tuhle velikost)
            roaming::resize_mascot(&shared, app.handle(), false);
            if let Some(w) = app.get_webview_window(MASCOT) {
                place_mascot(&w, lock(&shared.config).mascot_pos);
                roaming::keep_on_screen(&shared, app.handle());
                // MRK-202: položky rychlého menu draka
                w.on_menu_event(|window, event| {
                    dragon_menu::on_popup_event(window.app_handle(), event.id().as_ref())
                });
            }
            // MRK-188: průchozí režim a globální zkratky (konflikt s jinou aplikací ukáže okno nastavení)
            roaming::apply_click_through(&shared, app.handle());
            let shortcut_res = roaming::register_shortcuts(&shared, app.handle());
            *lock(&shared.shortcut_error) = shortcut_res.err();
            // restart po automatické aktualizaci (MRK-174) zůstane na pozadí jako start s Windows
            let after_update = lock(&shared.config).resume_hidden;
            if after_update {
                let _ = shared.update_config(|c| c.resume_hidden = false);
            }
            autostart::refresh(app.handle());
            let hidden = after_update || std::env::args().any(|a| a == "--hidden");
            if !hidden || load_token().is_none() {
                show_window(app.handle());
            }
            let s1 = shared.clone();
            thread::Builder::new()
                .name("agent".into())
                .spawn(move || agent_loop(s1))?;
            let (s2, handle) = (shared.clone(), app.handle().clone());
            thread::Builder::new()
                .name("power".into())
                .spawn(move || power_loop(s2, handle))?;
            let (s3, handle) = (shared.clone(), app.handle().clone());
            thread::Builder::new()
                .name("update".into())
                .spawn(move || update_loop(s3, handle))?;
            let (s4, handle) = (shared.clone(), app.handle().clone());
            thread::Builder::new()
                .name("roam".into())
                .spawn(move || roaming::roam_loop(s4, handle))?;
            let (s5, handle) = (shared.clone(), app.handle().clone());
            thread::Builder::new()
                .name("hover".into())
                .spawn(move || roaming::hover_loop(s5, handle))?;
            let s6 = shared.clone();
            thread::Builder::new()
                .name("perf".into())
                .spawn(move || perf_monitor::perf_loop(s6))?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // zavření okna jen skryje – agent běží dál v oznamovací oblasti
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                if window.label() == MASCOT {
                    // Alt+F4 na postavičce = vypnout ji (zapnout jde v okně nebo z ikony v liště)
                    let shared = window.app_handle().state::<Arc<Shared>>();
                    let _ = shared.update_config(|c| c.mascot_enabled = false);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("Jarvis pro PC se nepodařilo spustit");
}
