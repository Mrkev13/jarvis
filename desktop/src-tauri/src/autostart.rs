//! MRK-230: spouštění s Windows. Drak má po restartu PC naskočit sám, proto ho spárování zapne – ale jen dokud
//! o něm uživatel nerozhodl (ruční přepínač v nastavení platí navždy, i po novém spárování).

use std::sync::Arc;

use tauri::{AppHandle, State};
use tauri_plugin_autostart::ManagerExt;

use crate::{lock, Shared};

/// Po úspěšném spárování: zapne spouštění s Windows (jen poprvé) a vrátí větu, která se připojí ke zprávě.
pub fn after_pair(app: &AppHandle, shared: &Shared) -> &'static str {
    if !lock(&shared.config).autostart_after_pair() {
        return "";
    }
    match app.autolaunch().enable() {
        Ok(()) => {
            let _ = shared.update_config(|c| c.autostart_decided = true);
            " Spouštění s Windows je zapnuté (vypnout jde v nastavení)."
        }
        Err(_) => " Spouštění s Windows se nepodařilo zapnout – zapni ho v nastavení.",
    }
}

/// Po startu: zapnutý záznam znovu zapsat, aby vždy ukazoval na aktuální .exe (po přeinstalaci do jiné složky by
/// jinak Windows spouštěly neexistující cestu).
pub fn refresh(app: &AppHandle) {
    let launcher = app.autolaunch();
    if launcher.is_enabled().unwrap_or(false) {
        let _ = launcher.enable();
    }
}

/// Ruční přepínač v nastavení – zapamatuje si, že o spouštění rozhodl uživatel.
#[tauri::command]
pub fn set_autostart(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    enabled: bool,
) -> Result<(), String> {
    let launcher = app.autolaunch();
    let res = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    res.map_err(|e| e.to_string())?;
    shared
        .update_config(|c| c.autostart_decided = true)
        .map(|_| ())
}
