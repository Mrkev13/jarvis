//! MRK-188 (část 1): volný pohyb draka po ploše a ruční ovládání – zpět na bidýlko, nouzové skrytí, ukotvení,
//! průchozí režim a globální zkratky. Logika pohybu je v `agent_core::roam` (testy na Linuxu); tady jen okno.
//!
//! Vlákno `roam` běží 30× za sekundu jen během výletu, jinak jednou za sekundu (žádné průběžné dotazy na okna
//! ani kurzor). Okno postavičky se posouvá přes `set_position`; nikdy nebere fokus.

use std::str::FromStr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use agent_core::desk::{Fullscreen, Monitor};
use agent_core::hitmask;
use agent_core::life::Daypart;
use agent_core::mascot::{self, Mood};
use agent_core::roam::{Drives, Frame, Geometry, Phase, Reason, Rect, RoamInput, RoamStep};
use agent_core::shortcuts;
use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::{load_token, lock, sync_mascot, system, Shared, MASCOT};

const FRAME: Duration = Duration::from_millis(33);
const IDLE_TICK: Duration = Duration::from_secs(1);
/// Událost pro postavičku (mascot.js → mascot3d.js): fáze pohybu a směr.
const ROAM_EVENT: &str = "jarvis-roam";
/// MRK-197: uživatel pracuje = vstup z klávesnice / myši za posledních tolik s
const DODGE_ACTIVE_SECS: u64 = 15;

/// Zkratky, které jsou právě zaregistrované (handler podle nich pozná akci).
#[derive(Default)]
pub struct Shortcuts {
    home: Option<Shortcut>,
    hide: Option<Shortcut>,
}

#[derive(Clone, Serialize)]
struct RoamPayload {
    phase: Phase,
    dir: i8,
    /// MRK-201: proč drak letí / jde (`None` v klidu)
    reason: Option<Reason>,
}

/// Pracovní plocha monitoru, na kterém postavička je (jinak hlavní monitor), velikost okna a měřítko DPI.
pub fn geometry(w: &WebviewWindow) -> Option<Geometry> {
    let monitor = w
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| w.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    let size = w.outer_size().ok()?;
    Some(Geometry {
        area: Rect {
            x: area.position.x,
            y: area.position.y,
            w: area.size.width as i32,
            h: area.size.height as i32,
        },
        size: (size.width as i32, size.height as i32),
        scale: monitor.scale_factor(),
    })
}

/// Obdélník okna postavičky (fyzické px).
pub fn mascot_rect(w: &WebviewWindow) -> Option<Rect> {
    let (pos, size) = (w.outer_position().ok()?, w.outer_size().ok()?);
    Some(Rect {
        x: pos.x,
        y: pos.y,
        w: size.width as i32,
        h: size.height as i32,
    })
}

/// MRK-196: schová postavičku celá obrazovka? Jen když běží na monitoru, kde postavička je (nebo prezentace);
/// video / hra přes celou obrazovku na jiném monitoru draka nechá být.
pub fn covered_by_fullscreen(app: &AppHandle) -> bool {
    let fs = system::fullscreen();
    match app.get_webview_window(MASCOT).and_then(|w| mascot_rect(&w)) {
        Some(r) => fs.hides(r),
        None => fs != Fullscreen::None,
    }
}

/// MRK-197: kurzor na postavičce nebo kousek od ní (`HOVER_MARGIN`).
fn cursor_near(app: &AppHandle, w: &WebviewWindow) -> bool {
    let (Ok(c), Some(r)) = (app.cursor_position(), mascot_rect(w)) else {
        return true; // nejasné → raději neuhýbat
    };
    c.x >= f64::from(r.x) - HOVER_MARGIN
        && c.y >= f64::from(r.y) - HOVER_MARGIN
        && c.x <= f64::from(r.x + r.w) + HOVER_MARGIN
        && c.y <= f64::from(r.y + r.h) + HOVER_MARGIN
}

/// MRK-196: všechny připojené monitory – pracovní plochy a DPI (jeden levný dotaz na systém).
pub fn monitors(w: &WebviewWindow) -> Vec<Monitor> {
    w.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let a = m.work_area();
            Monitor {
                area: Rect {
                    x: a.position.x,
                    y: a.position.y,
                    w: a.size.width as i32,
                    h: a.size.height as i32,
                },
                scale: m.scale_factor(),
            }
        })
        .collect()
}

fn emit(app: &AppHandle, frame: &Frame, reason: Option<Reason>) {
    let _ = app.emit_to(
        MASCOT,
        ROAM_EVENT,
        RoamPayload {
            phase: frame.phase,
            dir: frame.dir,
            reason,
        },
    );
}

fn emit_rest(app: &AppHandle) {
    let _ = app.emit_to(
        MASCOT,
        ROAM_EVENT,
        RoamPayload {
            phase: Phase::Rest,
            dir: 0,
            reason: None,
        },
    );
}

/// Smí drak teď sám vyrazit? Pohyb zapnutý, neukotveno, bez omezeného pohybu, klidný výraz bez bubliny,
/// uživatel je u PC a nic neběží přes celou obrazovku.
fn may_start(shared: &Shared, app: &AppHandle, now_unix: u64) -> bool {
    let (roam, anchored, paused) = {
        let cfg = lock(&shared.config);
        (cfg.mascot_roam, cfg.mascot_anchored, cfg.paused)
    };
    if !roam || anchored || shared.reduced_motion.load(Ordering::Relaxed) {
        return false;
    }
    let st = lock(&shared.state);
    let calm = mascot::view(&st, load_token().is_some(), paused, now_unix).mood == Mood::Idle;
    calm && mascot::bubble_free(&st, now_unix) && !st.life.away && !covered_by_fullscreen(app)
}

pub fn roam_loop(shared: Arc<Shared>, app: AppHandle) {
    let started = Instant::now();
    let mut last_phase: Option<(Phase, i8, Option<Reason>)> = None;
    // MRK-196: monitor s celou obrazovkou – během výletu stačí jednou za sekundu
    let mut avoid: Option<Rect> = None;
    let mut avoid_at: Option<Instant> = None;
    loop {
        let busy = lock(&shared.roam).busy();
        thread::sleep(if busy { FRAME } else { IDLE_TICK });
        let Some(w) = app.get_webview_window(MASCOT) else {
            continue;
        };
        let (Some(g), Ok(pos)) = (geometry(&w), w.outer_position()) else {
            continue;
        };
        let now_unix = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        // skrytí kvůli hře / celé obrazovce hlídá power smyčka jednou za sekundu (sync_mascot)
        let visible = shared.mascot_shown();
        // dražší kontroly (výraz, celá obrazovka) jen mezi výlety, kdy se rozhoduje o dalším
        let may = !busy && visible && may_start(&shared, &app, now_unix);
        let now = started.elapsed().as_secs_f64();
        // MRK-195: okna se procházejí jen těsně před výletem (ne průběžně); během sezení jen poloha jednoho okna
        let (windows, seat) = {
            let r = lock(&shared.roam);
            (r.wants_windows(now), r.seat_window())
        };
        // MRK-197: seznam oken chodí bez ohledu na volbu „sedat na okna“ (ta jen povoluje sezení, `seats`) – řadič
        // ho potřebuje i k uhnutí, aby nezakryl ovládání jiného okna
        let seats = lock(&shared.config).mascot_windows;
        let windows = if may && windows {
            system::top_windows()
        } else {
            Vec::new()
        };
        // MRK-201: podklad pro důvod výletu – únava a denní doba (agent je už zná), událost z Hubu (identita = čas
        // objevení) a okno v popředí jen mezi výlety (levný dotaz na identitu okna, žádný obsah)
        let drives = {
            let st = lock(&shared.state);
            Drives {
                fatigue: st.life.fatigue,
                night: st.life.daypart == Daypart::Night,
                foreground: if busy {
                    None
                } else {
                    system::foreground_window()
                },
                event: st.notice.as_ref().map(|n| n.at),
            }
        };
        // MRK-197: okno, se kterým uživatel pracuje – jen se zapnutým uhýbáním, když je aktivní a myš není u draka
        // (přiblížení kurzoru ani pohlazení nesmí vyvolat útěk)
        let obstacle = if may
            && lock(&shared.config).mascot_dodge
            && system::idle_seconds() < DODGE_ACTIVE_SECS
            && !cursor_near(&app, &w)
        {
            drives.foreground.and_then(system::window_rect)
        } else {
            None
        };
        let monitors = monitors(&w);
        // MRK-196: na monitor s celou obrazovkou drak neletí (zjišťuje se jen mezi výlety a když tam letí)
        if may || (busy && avoid_at.is_none_or(|t| t.elapsed() >= IDLE_TICK)) {
            avoid = system::fullscreen().avoid();
            avoid_at = Some(Instant::now());
        } else if !busy {
            avoid = None;
        }
        let input = RoamInput {
            now,
            pos: (pos.x, pos.y),
            perch: lock(&shared.config).mascot_pos,
            geometry: g,
            visible,
            may_start: may,
            personality: lock(&shared.state).personality,
            windows,
            seat_rect: seat.and_then(system::window_rect),
            drives,
            monitors,
            avoid,
            obstacle,
            seats,
        };
        let (step, reason) = {
            let mut r = lock(&shared.roam);
            let step = r.step(&input);
            (step, r.reason(now))
        };
        match step {
            RoamStep::Still => {}
            RoamStep::Move(frame) => {
                if frame.pos != input.pos {
                    let _ = w.set_position(PhysicalPosition::new(frame.pos.0, frame.pos.1));
                }
                if last_phase != Some((frame.phase, frame.dir, reason)) {
                    emit(&app, &frame, reason);
                    last_phase = Some((frame.phase, frame.dir, reason));
                }
            }
            RoamStep::Stop { pos, grabbed } => {
                if !grabbed && pos != input.pos {
                    let _ = w.set_position(PhysicalPosition::new(pos.0, pos.1));
                }
                emit_rest(&app);
                last_phase = None;
            }
        }
    }
}

/// MRK-205: velikost okna postavičky podle nastavené velikosti draka. `keep_feet`: drak zůstane stát na stejném
/// místě (střed spodní hrany se nehne, výsledek se posune dovnitř plochy a uloží jako bidýlko); při startu
/// (`false`) jen změní velikost – umístění pak udělá `place_mascot` z uloženého bidýlka.
pub fn resize_mascot(shared: &Shared, app: &AppHandle, keep_feet: bool) {
    let Some(w) = app.get_webview_window(MASCOT) else {
        return;
    };
    if keep_feet && lock(&shared.roam).busy() {
        go_home(shared, app); // rozběhnutý výlet má plán pro starou velikost
    }
    let (lw, lh) = agent_core::look::window_size(lock(&shared.config).mascot_size);
    let before = (w.outer_position(), w.outer_size());
    if w.set_size(LogicalSize::new(lw, lh)).is_err() || !keep_feet {
        return;
    }
    let (Ok(pos), Ok(old)) = before else {
        return;
    };
    let (Ok(new), Some(g)) = (w.outer_size(), geometry(&w)) else {
        return;
    };
    let x = pos.x + (old.width as i32 - new.width as i32) / 2;
    let y = pos.y + old.height as i32 - new.height as i32;
    let home = g.clamp((x, y));
    let _ = w.set_position(PhysicalPosition::new(home.0, home.1));
    let _ = shared.update_config(|c| c.mascot_pos = Some(home));
}

/// MRK-205: po startu celé okno na pracovní plochu – uložené bidýlko může být z doby, kdy byl drak menší (jinak
/// by přečníval pod hlavní panel). Posunutou polohu uloží jako bidýlko.
pub fn keep_on_screen(shared: &Shared, app: &AppHandle) {
    let Some(w) = app.get_webview_window(MASCOT) else {
        return;
    };
    let (Ok(pos), Some(g)) = (w.outer_position(), geometry(&w)) else {
        return;
    };
    let home = g.clamp((pos.x, pos.y));
    if home != (pos.x, pos.y) {
        let _ = w.set_position(PhysicalPosition::new(home.0, home.1));
        let _ = shared.update_config(|c| c.mascot_pos = Some(home));
    }
}

/// „Zpět na bidýlko“: okamžitě, i uprostřed přeletu (výlet se zruší bez dohrání animace).
pub fn go_home(shared: &Shared, app: &AppHandle) {
    let Some(w) = app.get_webview_window(MASCOT) else {
        return;
    };
    let Some(g) = geometry(&w) else {
        return;
    };
    let perch = lock(&shared.config).mascot_pos;
    let home = lock(&shared.roam).go_home(perch, &g, &monitors(&w));
    let _ = w.set_position(PhysicalPosition::new(home.0, home.1));
    emit_rest(app);
    // bidýlko mimo dostupné monitory (odpojený monitor) → nové bezpečné místo se uloží
    if perch != Some(home) {
        let _ = shared.update_config(|c| c.mascot_pos = Some(home));
    }
}

/// Nouzové skrytí / obnovení (menu v liště, zkratka): hned, nezávisle na animaci. Skrytý drak se vrátí na
/// bidýlko, takže po obnovení sedí na svém místě.
pub fn toggle_hidden(shared: &Shared, app: &AppHandle) {
    let enabled = lock(&shared.config).mascot_enabled;
    if enabled {
        go_home(shared, app);
    }
    let _ = shared.update_config(|c| c.mascot_enabled = !enabled);
    sync_mascot(shared, app);
}

/// Ukotvení: dočasně žádné spontánní výlety; rozběhnutý výlet skončí hned na bidýlku.
pub fn toggle_anchor(shared: &Shared, app: &AppHandle) {
    let anchored = !lock(&shared.config).mascot_anchored;
    let _ = shared.update_config(|c| c.mascot_anchored = anchored);
    if anchored {
        go_home(shared, app);
    }
}

/// MRK-198: hlídání kurzoru pro průchozí kliknutí přes průhledné části okna. Blízko okna 25× za s, daleko
/// od něj 5× za s; okno se přepne jen při změně (kurzor přejede na draka / z něj).
const HOVER_NEAR: Duration = Duration::from_millis(40);
const HOVER_FAR: Duration = Duration::from_millis(200);
/// „Blízko okna“ = do tolika px od jeho okraje.
const HOVER_MARGIN: f64 = 64.0;

pub fn hover_loop(shared: Arc<Shared>, app: AppHandle) {
    let mut ignoring: Option<bool> = None;
    let mut tick = HOVER_FAR;
    loop {
        thread::sleep(tick);
        tick = HOVER_FAR;
        // plně průchozí režim řeší apply_click_through; skrytá postavička nic nepotřebuje
        if lock(&shared.config).mascot_click_through || !shared.mascot_shown() {
            ignoring = None;
            continue;
        }
        let Some(w) = app.get_webview_window(MASCOT) else {
            continue;
        };
        let (Ok(cursor), Ok(pos), Ok(size), Ok(scale)) = (
            app.cursor_position(),
            w.inner_position(),
            w.inner_size(),
            w.scale_factor(),
        ) else {
            continue;
        };
        let (x0, y0) = (f64::from(pos.x), f64::from(pos.y));
        let near = cursor.x >= x0 - HOVER_MARGIN
            && cursor.y >= y0 - HOVER_MARGIN
            && cursor.x <= x0 + f64::from(size.width) + HOVER_MARGIN
            && cursor.y <= y0 + f64::from(size.height) + HOVER_MARGIN;
        if near {
            tick = HOVER_NEAR;
        }
        let capture = hitmask::captures(
            lock(&shared.hit_mask).as_ref(),
            (cursor.x, cursor.y),
            (pos.x, pos.y),
            scale,
        );
        // mezitím mohl uživatel zapnout plně průchozí režim – ten má přednost
        if ignoring != Some(!capture) && !lock(&shared.config).mascot_click_through {
            let _ = w.set_ignore_cursor_events(!capture);
            ignoring = Some(!capture);
        }
    }
}

/// Plně průchozí režim: postavička nezachytává myš (kliky jdou do okna pod ní).
pub fn apply_click_through(shared: &Shared, app: &AppHandle) {
    let on = lock(&shared.config).mascot_click_through;
    if let Some(w) = app.get_webview_window(MASCOT) {
        let _ = w.set_ignore_cursor_events(on);
    }
}

pub fn toggle_click_through(shared: &Shared, app: &AppHandle) {
    let _ = shared.update_config(|c| c.mascot_click_through = !c.mascot_click_through);
    apply_click_through(shared, app);
}

/// Handler pluginu: při stisku porovná zkratku s nastavenými.
pub fn on_shortcut(app: &AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    if state != ShortcutState::Pressed {
        return;
    }
    let shared = app.state::<Arc<Shared>>();
    let (home, hide) = {
        let s = lock(&shared.shortcuts);
        (s.home == Some(*shortcut), s.hide == Some(*shortcut))
    };
    if home {
        go_home(&shared, app);
    } else if hide {
        toggle_hidden(&shared, app);
    }
}

/// Zaregistruje zkratky z nastavení. Neplatná zkratka nebo konflikt s jinou aplikací → česká chyba (okno ji
/// ukáže); co jde zaregistrovat, zaregistruje se.
pub fn register_shortcuts(shared: &Shared, app: &AppHandle) -> Result<(), String> {
    let (home_raw, hide_raw) = {
        let cfg = lock(&shared.config);
        (cfg.shortcut_home.clone(), cfg.shortcut_hide.clone())
    };
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    *lock(&shared.shortcuts) = Shortcuts::default();
    let (home, hide) = shortcuts::validate_pair(&home_raw, &hide_raw)?;
    let mut errors = Vec::new();
    let mut register = |text: Option<String>, what: &str| -> Option<Shortcut> {
        let text = text?;
        let parsed = match Shortcut::from_str(&text) {
            Ok(s) => s,
            Err(_) => {
                errors.push(format!("Zkratku {text} ({what}) nejde použít."));
                return None;
            }
        };
        match gs.register(parsed) {
            Ok(()) => Some(parsed),
            Err(_) => {
                errors.push(format!(
                    "Zkratku {text} ({what}) už používá jiná aplikace – nastav jinou."
                ));
                None
            }
        }
    };
    let home = register(home, "zpět na bidýlko");
    let hide = register(hide, "skrýt draka");
    *lock(&shared.shortcuts) = Shortcuts { home, hide };
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join(" "))
    }
}
