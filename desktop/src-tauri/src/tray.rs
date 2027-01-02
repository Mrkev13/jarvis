//! Ikona v liště (vyčleněno z main.rs, MRK-244 – P16): položky agenta a ovládání draka sdílené s rychlým menu.

use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::{dragon_menu, lock, show_window, Shared, TRAY_ID};

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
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
    // MRK-244: stopky, odpočet a časovač směny u draka
    let timer = MenuItem::with_id(app, "dragon_timer", "Časovač…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Ukončit", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &open, &chat, &timer, &pause, &cancel, &sep2, &mascot, &home, &anchor, &through, &sep,
            &quit,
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
