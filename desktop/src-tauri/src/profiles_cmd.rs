//! MRK-242: profily akcí v aplikaci – uložení z okna nastavení, spuštění po náhledu a ukončení. Logika
//! a kontrola kroků jsou v `agent_core::profiles`; tady jen spojení se systémem (spuštění aplikace, prohlížeč),
//! s oknem nastavení (jeden příkaz `profile_command`) a s menu draka. Výsledek běhu drží jen paměť aplikace.

use std::sync::{Arc, Mutex};

use agent_core::agent::{note, Executor};
use agent_core::config::AppEntry;
use agent_core::profiles::{self, Profile, ProfileRun, Runner};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{lock, roaming, show_window, system, Shared};

/// Okno nastavení dostane id profilu a ukáže náhled (spouští až tlačítko v náhledu).
pub const PREVIEW_EVENT: &str = "jarvis-profile-preview";

/// Naposledy spuštěný profil (restart aplikace ho zapomene, stejně jako soustředění).
static RUN: Mutex<Option<ProfileRun>> = Mutex::new(None);

struct SystemRunner;

impl Runner for SystemRunner {
    fn launch(&self, app: &AppEntry) -> Result<(), String> {
        system::SystemExecutor::new().launch(app) // stejná cesta jako příkaz launch_app z Hubu
    }
    fn open_url(&self, url: &str) -> Result<(), String> {
        system::open_url(url)
    }
}

/// Co okno nastavení chce udělat.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ProfileAction {
    State,
    Save { profiles: Vec<Profile> },
    Reset,
    Run { id: String },
    End,
}

/// Stav pro okno nastavení: uložené profily, výčty pro editor a poslední běh.
#[derive(Serialize)]
pub struct ProfileState {
    profiles: Vec<Profile>,
    apps: Vec<AppEntry>,
    hub_pages: Vec<(&'static str, &'static str)>,
    focus_minutes: Vec<u32>,
    run: Option<ProfileRun>,
}

#[tauri::command]
pub fn profile_command(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    command: ProfileAction,
) -> Result<ProfileState, String> {
    match command {
        ProfileAction::State => {}
        ProfileAction::Save { profiles } => {
            let apps = lock(&shared.config).apps.clone();
            let profiles = profiles::validate(profiles, &apps)?;
            shared.update_config(|c| c.profiles = profiles)?;
        }
        ProfileAction::Reset => {
            shared.update_config(|c| c.profiles = profiles::defaults())?;
        }
        ProfileAction::Run { id } => run(&app, &shared, &id)?,
        ProfileAction::End => {
            end(&shared);
        }
    }
    let cfg = lock(&shared.config);
    Ok(ProfileState {
        profiles: cfg.profiles.clone(),
        apps: cfg.apps.clone(),
        hub_pages: profiles::HUB_PAGES.to_vec(),
        focus_minutes: agent_core::focus::DURATIONS.to_vec(),
        run: lock(&RUN).clone(),
    })
}

fn run(app: &AppHandle, shared: &Shared, id: &str) -> Result<(), String> {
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
    end(shared); // předchozí profil skončí
    let run = {
        let mut st = lock(&shared.state);
        profiles::run(
            &profile,
            &apps,
            web_url.as_deref(),
            &SystemRunner,
            &mut st,
            now_unix(),
        )
    };
    if run.started_focus {
        roaming::go_home(shared, app); // jako soustředění z menu: drak si sedne na bidýlko
    }
    let (ok, message) = profiles::summary(&run);
    note(&shared.state, &format!("Profil {}", run.name), &message, ok);
    *lock(&RUN) = Some(run);
    Ok(())
}

/// Ukončí běžící profil (z okna i z menu draka).
pub fn end(shared: &Shared) -> bool {
    profiles::end(&mut lock(&RUN), &mut lock(&shared.state))
}

/// Název běžícího profilu pro menu draka.
pub fn running_name() -> Option<String> {
    lock(&RUN)
        .as_ref()
        .filter(|r| r.active)
        .map(|r| r.name.clone())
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
