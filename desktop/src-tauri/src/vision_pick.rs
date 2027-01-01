//! MRK-211 (Vision 5): výběr výřezu obrazovky. Průhledné okno přes monitor pod kurzorem, tažením obdélník,
//! Esc = zrušit. Po výběru se okno zavře, agent zkontroluje všechna okna, která výřez protíná (zakázaná, neznámá
//! a okna Jarvise výřez zablokují), vyfotí monitor, ořízne ho a pustí stejnou místní ochranu (OCR) a náhled jako
//! u snímku okna. Logika a testy: `agent_core::vision::region`.

use std::sync::Arc;
use std::time::Duration;

use agent_core::vision::region::{self, Area};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl};

use crate::vision_window;
use crate::{capture, lock, Shared, MASCOT};

pub const PICK: &str = "vision-pick";
/// Jak dlouho počkat po zavření okna výběru, než se monitor vyfotí (ať na snímku není).
const SETTLE: Duration = Duration::from_millis(250);

/// Monitor, přes který je okno výběru (fyzické px) a jeho DPI měřítko.
#[derive(Default)]
pub struct PickState {
    monitor: std::sync::Mutex<Option<(Area, f64)>>,
}

/// Akce uživatele z menu draka: otevřít výběr na monitoru pod kurzorem.
pub fn start(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(PICK) {
        let _ = w.set_focus();
        return;
    }
    let cursor = app.cursor_position().ok();
    let monitor = cursor
        .and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = monitor else {
        vision_window::show_result(app, Err("Monitor nejde zjistit.".into()));
        return;
    };
    let (pos, size) = (*m.position(), *m.size());
    let area = Area {
        x: pos.x,
        y: pos.y,
        w: size.width as i32,
        h: size.height as i32,
    };
    *lock(&app.state::<PickState>().monitor) = Some((area, m.scale_factor()));
    let built = tauri::WebviewWindowBuilder::new(app, PICK, WebviewUrl::App("pick.html".into()))
        .title("Vyber výřez")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .build();
    if let Ok(w) = built {
        let _ = w.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = w.set_size(PhysicalSize::new(size.width, size.height));
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Esc / pravé tlačítko / zavření: výběr se zruší, nic se nefotí.
pub fn cancel(app: &AppHandle) {
    *lock(&app.state::<PickState>().monitor) = None;
    if let Some(w) = app.get_webview_window(PICK) {
        let _ = w.close();
    }
}

#[tauri::command]
pub fn vision_pick_cancel(app: AppHandle) {
    cancel(&app);
}

/// Výběr hotový: body tažení v CSS px okna výběru. Chyba = moc malý výřez (okno zůstane otevřené).
#[tauri::command]
pub fn vision_pick_done(
    app: AppHandle,
    pick: State<'_, PickState>,
    a: (f64, f64),
    b: (f64, f64),
) -> Result<(), String> {
    let Some((monitor, scale)) = *lock(&pick.monitor) else {
        return Err("Výběr už skončil.".into());
    };
    let area = region::from_drag(a, b, scale, monitor)
        .ok_or_else(|| "Výřez je moc malý – táhni větší obdélník.".to_string())?;
    cancel(&app);
    let mascot = mascot_id(&app);
    std::thread::spawn(move || {
        std::thread::sleep(SETTLE);
        let user = lock(&app.state::<Arc<Shared>>().config)
            .vision_blocked
            .clone();
        let skip: Vec<u64> = mascot.into_iter().collect();
        let windows = capture::windows_in(area, &skip);
        let mut shot_monitor = monitor;
        let result = region::guarded_region_shot(
            area,
            monitor,
            &windows,
            &user,
            || {
                let (frame, m) = capture::capture_monitor(area)?;
                shot_monitor = m;
                Ok(frame)
            },
            capture::ocr,
        );
        // Windows může monitor vrátit s jinou plochou (změna rozlišení mezitím) – pak raději znovu
        let result = match result {
            Ok(_) if shot_monitor != monitor => {
                Err("Monitor se mezitím změnil – vyber výřez znovu.".to_string())
            }
            other => other,
        };
        vision_window::show_result(&app, result);
    });
    Ok(())
}

/// Drak se do kontroly oken ve výřezu nepočítá (je to jen obrázek draka, ne obsah Jarvise).
#[cfg(windows)]
fn mascot_id(app: &AppHandle) -> Option<u64> {
    let w = app.get_webview_window(MASCOT)?;
    w.hwnd().ok().map(|h| h.0 as usize as u64)
}

#[cfg(not(windows))]
fn mascot_id(app: &AppHandle) -> Option<u64> {
    app.get_webview_window(MASCOT).map(|_| 0)
}
