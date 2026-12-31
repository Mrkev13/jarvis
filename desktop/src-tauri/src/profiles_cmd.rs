//! MRK-242: profily akcí v aplikaci – uložení z okna nastavení, spuštění po náhledu a ukončení. Logika
//! a kontrola kroků jsou v `agent_core::profiles`; tady jen spojení se systémem (spuštění aplikace, prohlížeč),
//! s oknem nastavení a s menu draka.

use std::sync::Arc;

use agent_core::agent::note;
use agent_core::config::AppEntry;
use agent_core::profiles::{self, Profile, Runner};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{lock, roaming, show_window, system, Shared};

/// Okno nastavení dostane id profilu a ukáže náhled (spouští až tlačítko v náhledu).
pub const PREVIEW_EVENT: &str = "jarvis-profile-preview";

struct SystemRunner;

impl Runner for SystemRunner {
    fn launch(&self, app: &AppEntry) -> Result<(), String> {
        system::launch(app)
    }
    fn open_url(&self, url: &str) -> Result<(), String> {
        system::open_url(url)
    }
}

/// Výčty pro editor profilů v okně nastavení.
#[derive(Serialize)]
pub struct ProfileOptions {
    hub_pages: Vec<(&'static str, &'static str)>,
    focus_minutes: Vec<u32>,
}

pub fn options() -> ProfileOptions {
    ProfileOptions {
        hub_pages: profiles::HUB_PAGES.to_vec(),
        focus_minutes: agent_core::focus::DURATIONS.to_vec(),
    }
}

#[tauri::command]
pub fn set_profiles(shared: State<'_, Arc<Shared>>, profiles: Vec<Profile>) -> Result<(), String> {
    let apps = lock(&shared.config).apps.clone();
    let profiles = profiles::validate(profiles, &apps)?;
    shared.update_config(|c| c.profiles = profiles).map(|_| ())
}

#[tauri::command]
pub fn reset_profiles(shared: State<'_, Arc<Shared>>) -> Result<(), String> {
    shared
        .update_config(|c| c.profiles = profiles::defaults())
        .map(|_| ())
}

/// Spustí uložený profil (z náhledu v okně nastavení). Vrací výsledek po krocích.
#[tauri::command]
pub fn run_profile(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    id: String,
) -> Result<profiles::ProfileRun, String> {
    let (profile, apps, web_url) = {
        let cfg = lock(&shared.config);
        let profile = cfg
            .profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or("Profil neexistuje.")?;
        (profile, cfg.apps.clone(), cfg.web_url())
    };
    let run = {
        let mut st = lock(&shared.state);
        profiles::end(&mut st); // předchozí profil skončí
        let run = profiles::run(
            &profile,
            &apps,
            web_url.as_deref(),
            &SystemRunner,
            &mut st,
            now_unix(),
        );
        st.profile = Some(run.clone());
        run
    };
    if run.started_focus {
        roaming::go_home(&shared, &app); // jako soustředění z menu: drak si sedne na bidýlko
    }
    let (ok, message) = profiles::summary(&run);
    note(&shared.state, &format!("Profil {}", run.name), &message, ok);
    Ok(run)
}

#[tauri::command]
pub fn end_profile(shared: State<'_, Arc<Shared>>) -> bool {
    profiles::end(&mut lock(&shared.state))
}

/// Z menu draka: otevřít okno nastavení s náhledem profilu (nic se nespustí bez potvrzení).
pub fn preview(app: &AppHandle, index: usize) {
    let shared = app.state::<Arc<Shared>>();
    let Some(id) = lock(&shared.config)
        .profiles
        .get(index)
        .map(|p| p.id.clone())
    else {
        return;
    };
    show_window(app);
    let _ = app.emit_to("main", PREVIEW_EVENT, id);
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
