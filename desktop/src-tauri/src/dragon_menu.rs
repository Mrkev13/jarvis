//! MRK-202: rychlé menu draka (pravé tlačítko na postavičce, klávesa Menu / Shift+F10). Akce sdílí s menu
//! v liště – jedna implementace, dvě místa. V plně průchozím režimu drak pravé tlačítko nedostane, menu je pak
//! jen v liště.

use std::sync::Arc;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::{chat_window, lock, open_hub_now, roaming, show_window, Shared};

/// Položky rychlého menu mají předponu, aby je nezpracoval i handler menu v liště.
const POPUP: &str = "pop_";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Home,
    Anchor,
    ClickThrough,
    Hide,
    Hub,
    Settings,
    /// MRK-204: okno chatu u draka
    Chat,
}

/// Id položky (z lišty nebo z rychlého menu) → akce draka.
pub fn parse(id: &str) -> Option<Action> {
    Some(match id.strip_prefix(POPUP).unwrap_or(id) {
        "dragon_home" => Action::Home,
        "dragon_anchor" => Action::Anchor,
        "dragon_through" => Action::ClickThrough,
        "mascot" => Action::Hide,
        "dragon_hub" => Action::Hub,
        "dragon_settings" => Action::Settings,
        "dragon_chat" => Action::Chat,
        _ => return None,
    })
}

pub fn run(app: &AppHandle, action: Action) {
    let shared = app.state::<Arc<Shared>>();
    match action {
        Action::Home => roaming::go_home(&shared, app),
        Action::Anchor => roaming::toggle_anchor(&shared, app),
        Action::ClickThrough => roaming::toggle_click_through(&shared, app),
        // nouzové skrytí / obnovení: hned, i uprostřed přeletu
        Action::Hide => roaming::toggle_hidden(&shared, app),
        Action::Hub => {
            let _ = open_hub_now(app, &shared);
        }
        Action::Settings => show_window(app),
        Action::Chat => {
            let _ = chat_window::open(app);
        }
    }
}

/// Handler rychlého menu (registruje se na okno postavičky).
pub fn on_popup_event(app: &AppHandle, id: &str) {
    if !id.starts_with(POPUP) {
        return;
    }
    if let Some(action) = parse(id) {
        run(app, action);
    }
}

/// Ukáže rychlé menu u kurzoru. Zaškrtnutí podle aktuálního nastavení.
pub fn popup(app: &AppHandle, shared: &Shared, w: &WebviewWindow) -> tauri::Result<()> {
    let (anchored, through) = {
        let cfg = lock(&shared.config);
        (cfg.mascot_anchored, cfg.mascot_click_through)
    };
    let id = |s: &str| format!("{POPUP}{s}");
    let home = MenuItem::with_id(
        app,
        id("dragon_home"),
        "Zpět na bidýlko",
        true,
        None::<&str>,
    )?;
    let anchor = CheckMenuItem::with_id(
        app,
        id("dragon_anchor"),
        "Ukotvit na bidýlku",
        true,
        anchored,
        None::<&str>,
    )?;
    let through = CheckMenuItem::with_id(
        app,
        id("dragon_through"),
        "Průchozí pro myš (zpět jen z lišty)",
        true,
        through,
        None::<&str>,
    )?;
    let hide = MenuItem::with_id(app, id("mascot"), "Skrýt draka", true, None::<&str>)?;
    let chat = MenuItem::with_id(
        app,
        id("dragon_chat"),
        "Napsat Jarvisovi…",
        true,
        None::<&str>,
    )?;
    let hub = MenuItem::with_id(app, id("dragon_hub"), "Otevřít Hub", true, None::<&str>)?;
    let settings = MenuItem::with_id(
        app,
        id("dragon_settings"),
        "Nastavení draka…",
        true,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &chat, &sep, &home, &anchor, &through, &hide, &sep, &hub, &settings,
        ],
    )?;
    w.popup_menu(&menu)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_and_popup_ids_share_actions() {
        for (id, action) in [
            ("dragon_home", Action::Home),
            ("dragon_anchor", Action::Anchor),
            ("dragon_through", Action::ClickThrough),
            ("mascot", Action::Hide),
            ("dragon_hub", Action::Hub),
            ("dragon_settings", Action::Settings),
            ("dragon_chat", Action::Chat),
        ] {
            assert_eq!(parse(id), Some(action));
            assert_eq!(parse(&format!("{POPUP}{id}")), Some(action));
        }
        assert_eq!(parse("quit"), None, "ukončení jen z lišty");
        assert_eq!(parse("pop_quit"), None);
        assert_eq!(parse("open"), None);
    }
}
