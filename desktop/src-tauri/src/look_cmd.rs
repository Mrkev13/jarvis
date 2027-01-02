//! Vzhled draka z okna nastavení: barva reaktoru (MRK-199), odznaky (MRK-215), sezónní doplňky (MRK-214)
//! a inventář doplňků s bidýlkem (MRK-243). Kontroly hodnot jsou v `agent_core::look` a `agent_core::wardrobe`;
//! tady jen příkazy, odemykání odznaky a doplnění pohledu pro okno draka (přesunuto z main.rs, P16).

use std::sync::{Arc, Mutex};

use agent_core::config::AgentConfig;
use agent_core::look;
use agent_core::mascot::MascotView;
use agent_core::wardrobe::{self, InventoryEntry};
use serde::Serialize;
use tauri::State;

use crate::{lock, Shared};

/// MRK-199: vzhled draka z okna nastavení (barva reaktoru); postavička si ho přečte v příštím `mascot_state`.
#[tauri::command]
pub fn set_dragon_look(shared: State<'_, Arc<Shared>>, reactor: String) -> Result<(), String> {
    let reactor = look::validate_reactor(&reactor)?;
    shared
        .update_config(|c| c.mascot_reactor = reactor)
        .map(|_| ())
}

/// MRK-215: odznaky za úspěšný týden zapnout / vypnout.
#[tauri::command]
pub fn set_dragon_rewards(shared: State<'_, Arc<Shared>>, on: bool) -> Result<(), String> {
    shared.update_config(|c| c.mascot_rewards = on)?;
    Ok(())
}

/// MRK-214: sezónní doplňky draka zapnout / vypnout.
#[tauri::command]
pub fn set_dragon_season(shared: State<'_, Arc<Shared>>, on: bool) -> Result<(), String> {
    shared.update_config(|c| c.mascot_season = on)?;
    Ok(())
}

/// MRK-243: doplněk z inventáře a vzhled bidýlka. Neznámý nebo zamčený předmět je chyba (nic se neuloží).
#[tauri::command]
pub fn set_dragon_wardrobe(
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

/// MRK-243: pole pro okno nastavení (v `View` přes `#[serde(flatten)]`).
#[derive(Serialize)]
pub struct WardrobeView {
    mascot_accessory: String,
    mascot_perch: String,
    mascot_inventory: Vec<InventoryEntry>,
}

pub fn wardrobe_view(cfg: &AgentConfig) -> WardrobeView {
    WardrobeView {
        mascot_accessory: wardrobe::effective_accessory(
            &cfg.mascot_accessory,
            &cfg.mascot_unlocked,
        ),
        mascot_perch: wardrobe::effective_perch(&cfg.mascot_perch),
        mascot_inventory: wardrobe::inventory(&cfg.mascot_unlocked),
    }
}

/// MRK-243: doplněk a bidýlko pro okno draka – neznámá nebo zamčená volba (ruční úprava configu) = výchozí.
pub fn dress(view: &mut MascotView, config: &Mutex<AgentConfig>) {
    let c = lock(config);
    view.accessory = wardrobe::effective_accessory(&c.mascot_accessory, &c.mascot_unlocked);
    view.perch = wardrobe::effective_perch(&c.mascot_perch);
}

/// MRK-243: odznak z Hubu odemkne předmět natrvalo; config se uloží jen při novém odemčení.
/// Volat bez drženého zámku stavu.
pub fn unlock(shared: &Shared, rewards: &[String]) {
    let fresh = wardrobe::newly_unlocked(&lock(&shared.config).mascot_unlocked, rewards);
    if !fresh.is_empty() {
        let _ = shared.update_config(|c| c.mascot_unlocked.extend(fresh));
    }
}
