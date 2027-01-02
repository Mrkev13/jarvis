//! MRK-202: rychlé menu draka (pravé tlačítko na postavičce, klávesa Menu / Shift+F10). Akce sdílí s menu
//! v liště – jedna implementace, dvě místa. V plně průchozím režimu drak pravé tlačítko nedostane, menu je pak
//! jen v liště.

use std::sync::Arc;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::{
    chat_window, focus_coach, lock, open_hub_now, roaming, show_window, timer_window, Shared,
};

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
    /// MRK-244: okno časovače (stopky, odpočet, směna)
    Timer,
    /// MRK-216: soustředění na tolik minut / ukončit
    Focus(u32),
    FocusEnd,
    /// kouč soustředění: otevřít chat s předvyplněným zápisem bloku (odešle až uživatel)
    FocusLog,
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
        "dragon_timer" => Action::Timer,
        "dragon_focus_end" => Action::FocusEnd,
        "dragon_focus_log" => Action::FocusLog,
        other => {
            let minutes: u32 = other.strip_prefix("dragon_focus_")?.parse().ok()?;
            if !agent_core::focus::DURATIONS.contains(&minutes) {
                return None;
            }
            Action::Focus(minutes)
        }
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
        Action::Timer => {
            let _ = timer_window::open(app);
        }
        // MRK-216: drak si sedne na bidýlko (stranou) a ztichne; výlety a uhýbání hlídá `bubble_free`
        Action::Focus(minutes) => {
            focus_coach::begin(&shared, minutes);
            roaming::go_home(&shared, app);
        }
        Action::FocusEnd => focus_coach::cancel(&shared),
        Action::FocusLog => focus_coach::log_block(app, &shared),
    }
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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
    let focus = lock(&shared.state)
        .focus
        .filter(|f| f.active(now_unix()))
        .map(|f| f.remaining_minutes(now_unix()));
    let block = focus_coach::offer(shared);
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
    let timer = MenuItem::with_id(app, id("dragon_timer"), "Časovač…", true, None::<&str>)?;
    let hub = MenuItem::with_id(app, id("dragon_hub"), "Otevřít Hub", true, None::<&str>)?;
    let settings = MenuItem::with_id(
        app,
        id("dragon_settings"),
        "Nastavení draka…",
        true,
        None::<&str>,
    )?;
    // MRK-216: soustředění – při běhu jen ukončení se zbývajícím časem
    let mut focus_items: Vec<MenuItem<tauri::Wry>> = match focus {
        Some(left) => vec![MenuItem::with_id(
            app,
            id("dragon_focus_end"),
            format!("Ukončit soustředění (zbývá {left} min)"),
            true,
            None::<&str>,
        )?],
        None => agent_core::focus::DURATIONS
            .iter()
            .map(|m| {
                MenuItem::with_id(
                    app,
                    id(&format!("dragon_focus_{m}")),
                    agent_core::focus::menu_label(*m),
                    true,
                    None::<&str>,
                )
            })
            .collect::<tauri::Result<_>>()?,
    };
    if let Some(b) = block {
        focus_items.push(MenuItem::with_id(
            app,
            id("dragon_focus_log"),
            agent_core::coach::menu_label(&b),
            true,
            None::<&str>,
        )?);
    }
    let sep = PredefinedMenuItem::separator(app)?;
    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = vec![&chat, &timer, &sep];
    items.extend(
        focus_items
            .iter()
            .map(|i| i as &dyn tauri::menu::IsMenuItem<tauri::Wry>),
    );
    items.extend([
        &sep as &dyn tauri::menu::IsMenuItem<tauri::Wry>,
        &home,
        &anchor,
        &through,
        &hide,
        &sep,
        &hub,
        &settings,
    ]);
    let menu = Menu::with_items(app, &items)?;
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
            ("dragon_timer", Action::Timer),
        ] {
            assert_eq!(parse(id), Some(action));
            assert_eq!(parse(&format!("{POPUP}{id}")), Some(action));
        }
        assert_eq!(parse("quit"), None, "ukončení jen z lišty");
        assert_eq!(parse("pop_quit"), None);
        assert_eq!(parse("open"), None);
        // MRK-216: jen nabízené délky
        assert_eq!(parse("pop_dragon_focus_25"), Some(Action::Focus(25)));
        assert_eq!(parse("dragon_focus_90"), Some(Action::Focus(90)));
        assert_eq!(parse("pop_dragon_focus_end"), Some(Action::FocusEnd));
        assert_eq!(parse("pop_dragon_focus_log"), Some(Action::FocusLog));
        assert_eq!(parse("pop_dragon_focus_7"), None);
        assert_eq!(parse("pop_dragon_focus_x"), None);
    }
}
