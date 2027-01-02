//! MRK-242: profily akcí – skupina kroků pro studium, práci, hraní a večer, spouštěná jen na výslovný pokyn
//! (menu draka / okno nastavení, vždy přes náhled). Oddělené od režimu Nerušit i od MRK-35.
//!
//! Kroky jsou jen z výčtu již povolených akcí:
//! - spustit aplikaci ze seznamu aplikací agenta (`launch_app`, stejný seznam jako příkazy z Hubu);
//! - otevřít stránku Hubu (pevný výčet cest);
//! - otevřít odkaz (jen `https://`, např. Moodle);
//! - zapnout soustředění (MRK-216) na nabízenou dobu.
//!
//! Žádné libovolné příkazy, žádné vypnutí PC (citlivé příkazy zůstávají jen s potvrzením v Hubu), žádné
//! automatické spuštění podle domněnky a žádné LLM. Selhání kroku nezastaví ostatní – výsledek je vidět
//! u každého kroku.

use serde::{Deserialize, Serialize};

use crate::agent::AgentState;
use crate::config::AppEntry;

pub const MAX_PROFILES: usize = 8;
pub const MAX_STEPS: usize = 8;
pub const MAX_NAME: usize = 40;
pub const MAX_URL: usize = 300;

/// Stránky Hubu, které smí profil otevřít (cesta, název).
pub const HUB_PAGES: [(&str, &str); 8] = [
    ("/today", "Dnes"),
    ("/tasks", "Úkoly"),
    ("/school", "Škola"),
    ("/school/materials", "Studijní materiály"),
    ("/work", "Práce"),
    ("/games", "Hry"),
    ("/review", "Týdenní přehled"),
    ("/ai", "Chat s Jarvisem"),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Step {
    LaunchApp { app_id: String },
    OpenHub { page: String },
    OpenLink { url: String },
    Focus { minutes: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub steps: Vec<Step>,
}

fn profile(id: &str, name: &str, steps: Vec<Step>) -> Profile {
    Profile {
        id: id.into(),
        name: name.into(),
        steps,
    }
}

fn hub(page: &str) -> Step {
    Step::OpenHub { page: page.into() }
}

/// Výchozí profily (bez aplikací – ty si uživatel doplní ze svého seznamu).
pub fn defaults() -> Vec<Profile> {
    vec![
        profile(
            "studium",
            "Studium",
            vec![hub("/school"), Step::Focus { minutes: 50 }],
        ),
        profile(
            "prace",
            "Práce",
            vec![hub("/work"), Step::Focus { minutes: 50 }],
        ),
        profile("hrani", "Hraní", vec![hub("/games")]),
        profile("vecer", "Večer", vec![hub("/today")]),
    ]
}

fn page_label(page: &str) -> Option<&'static str> {
    HUB_PAGES.iter().find(|(p, _)| *p == page).map(|(_, l)| *l)
}

fn valid_link(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    url.len() <= MAX_URL
        && !host.is_empty()
        && !host.contains('@')
        && url.chars().all(|c| c.is_ascii_graphic())
}

/// Kontrola jednoho kroku proti seznamu aplikací.
pub fn check_step(step: &Step, apps: &[AppEntry]) -> Result<(), String> {
    match step {
        Step::LaunchApp { app_id } => apps
            .iter()
            .any(|a| &a.id == app_id)
            .then_some(())
            .ok_or_else(|| format!("Aplikace „{app_id}“ není v seznamu aplikací.")),
        Step::OpenHub { page } => page_label(page)
            .map(|_| ())
            .ok_or_else(|| "Neznámá stránka Hubu.".into()),
        Step::OpenLink { url } => valid_link(url)
            .then_some(())
            .ok_or_else(|| "Odkaz musí začínat https:// a být bez mezer.".into()),
        Step::Focus { minutes } => crate::focus::DURATIONS
            .contains(minutes)
            .then_some(())
            .ok_or_else(|| "Nepodporovaná délka soustředění.".into()),
    }
}

/// Celá sada z okna nastavení: limity, jména, jedinečná id, kroky. Chyba = nic se neuloží.
pub fn validate(profiles: Vec<Profile>, apps: &[AppEntry]) -> Result<Vec<Profile>, String> {
    if profiles.len() > MAX_PROFILES {
        return Err(format!("Nejvýš {MAX_PROFILES} profilů."));
    }
    let mut out: Vec<Profile> = Vec::new();
    for p in profiles {
        let name = p.name.trim().to_string();
        if name.is_empty() || name.chars().count() > MAX_NAME {
            return Err(format!("Název profilu musí mít 1–{MAX_NAME} znaků."));
        }
        let id = crate::config::slugify(&name);
        if id.is_empty() || out.iter().any(|o| o.id == id) {
            return Err(format!("Profil „{name}“ je tu dvakrát."));
        }
        if p.steps.is_empty() || p.steps.len() > MAX_STEPS {
            return Err(format!("Profil „{name}“ musí mít 1–{MAX_STEPS} kroků."));
        }
        if p.steps
            .iter()
            .filter(|s| matches!(s, Step::Focus { .. }))
            .count()
            > 1
        {
            return Err(format!(
                "Profil „{name}“ může zapnout soustředění jen jednou."
            ));
        }
        for s in &p.steps {
            check_step(s, apps).map_err(|e| format!("{name}: {e}"))?;
        }
        out.push(Profile {
            id,
            name,
            steps: p.steps,
        });
    }
    Ok(out)
}

/// Popis kroku pro náhled a výsledek.
pub fn step_label(step: &Step, apps: &[AppEntry]) -> String {
    match step {
        Step::LaunchApp { app_id } => {
            let name = apps
                .iter()
                .find(|a| &a.id == app_id)
                .map_or(app_id.as_str(), |a| a.name.as_str());
            format!("Spustit {name}")
        }
        Step::OpenHub { page } => format!("Otevřít v Hubu: {}", page_label(page).unwrap_or(page)),
        Step::OpenLink { url } => {
            let host = url
                .trim_start_matches("https://")
                .split(['/', '?', '#'])
                .next()
                .unwrap_or(url);
            format!("Otevřít odkaz: {host}")
        }
        Step::Focus { minutes } => format!("Soustředění na {minutes} min"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StepResult {
    pub label: String,
    pub ok: bool,
    pub error: Option<String>,
}

/// Poslední spuštěný profil (jen v paměti agenta).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProfileRun {
    pub id: String,
    pub name: String,
    pub started_unix: u64,
    pub results: Vec<StepResult>,
    /// běží (lze ukončit); po ukončení zůstane výsledek vidět
    pub active: bool,
    /// profil zapnul soustředění – ukončení ho zase vypne
    pub started_focus: bool,
    /// přesně to soustředění, které profil zapnul: ruční nové (nebo přenastavené) soustředění se nezruší
    #[serde(skip)]
    pub focus: Option<crate::focus::Focus>,
}

/// Co profil potřebuje od systému (Windows / testy).
pub trait Runner {
    fn launch(&self, app: &AppEntry) -> Result<(), String>;
    fn open_url(&self, url: &str) -> Result<(), String>;
}

/// Spustí kroky po řadě. Neúspěch kroku se zapíše a pokračuje se dál. Soustředění se zapne ve stavu agenta.
pub fn run(
    profile: &Profile,
    apps: &[AppEntry],
    web_url: Option<&str>,
    runner: &dyn Runner,
    state: &mut AgentState,
    now_unix: u64,
) -> ProfileRun {
    let mut started_focus = false;
    let mut focus = None;
    let results = profile
        .steps
        .iter()
        .map(|step| {
            let outcome = check_step(step, apps).and_then(|()| match step {
                Step::LaunchApp { app_id } => {
                    let app = apps.iter().find(|a| &a.id == app_id).expect("ověřeno");
                    runner.launch(app)
                }
                Step::OpenHub { page } => match web_url {
                    Some(base) => runner.open_url(&format!("{}{page}", base.trim_end_matches('/'))),
                    None => Err("Adresa Hubu není nastavená.".into()),
                },
                Step::OpenLink { url } => runner.open_url(url),
                Step::Focus { minutes } => {
                    crate::focus::begin(state, *minutes, now_unix);
                    started_focus = true;
                    focus = state.focus;
                    Ok(())
                }
            });
            StepResult {
                label: step_label(step, apps),
                ok: outcome.is_ok(),
                error: outcome.err(),
            }
        })
        .collect();
    ProfileRun {
        id: profile.id.clone(),
        name: profile.name.clone(),
        started_unix: now_unix,
        results,
        active: true,
        started_focus,
        focus,
    }
}

/// Ukončí běžící profil: vypne soustředění, které zapnul, a nechá výsledek vidět. Aplikace nezavírá.
pub fn end(run: &mut Option<ProfileRun>, state: &mut AgentState) -> bool {
    let Some(run) = run.as_mut().filter(|r| r.active) else {
        return false;
    };
    run.active = false;
    // Codex review #301: jen pokud ve stavu pořád běží soustředění, které zapnul tento běh
    if run.started_focus && run.focus.is_some() && state.focus == run.focus {
        crate::focus::cancel(state);
    }
    true
}

/// Shrnutí pro poznámku v „Poslední příkazy“.
pub fn summary(run: &ProfileRun) -> (bool, String) {
    let failed = run.results.iter().filter(|r| !r.ok).count();
    if failed == 0 {
        (true, format!("{} kroků hotovo", run.results.len()))
    } else {
        (
            false,
            format!("{failed} z {} kroků selhalo", run.results.len()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn app(id: &str) -> AppEntry {
        serde_json::from_value(
            serde_json::json!({"id": id, "name": format!("App {id}"), "target": "C:/x.exe"}),
        )
        .unwrap()
    }

    #[derive(Default)]
    struct Fake {
        calls: RefCell<Vec<String>>,
        fail_launch: bool,
    }

    impl Runner for Fake {
        fn launch(&self, app: &AppEntry) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("launch:{}", app.id));
            if self.fail_launch {
                Err("nejde spustit".into())
            } else {
                Ok(())
            }
        }
        fn open_url(&self, url: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("open:{url}"));
            Ok(())
        }
    }

    #[test]
    fn defaults_are_valid_without_apps() {
        let d = defaults();
        assert_eq!(validate(d.clone(), &[]).unwrap(), d);
        let names: Vec<_> = d.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["Studium", "Práce", "Hraní", "Večer"]);
    }

    #[test]
    fn only_allowed_steps_pass() {
        let apps = [app("wot")];
        assert!(check_step(
            &Step::LaunchApp {
                app_id: "wot".into()
            },
            &apps
        )
        .is_ok());
        assert!(check_step(
            &Step::LaunchApp {
                app_id: "cmd".into()
            },
            &apps
        )
        .is_err());
        assert!(check_step(&hub("/school"), &apps).is_ok());
        assert!(check_step(&hub("/admin"), &apps).is_err());
        assert!(check_step(&Step::Focus { minutes: 25 }, &apps).is_ok());
        assert!(check_step(&Step::Focus { minutes: 600 }, &apps).is_err());
        for ok in ["https://moodle.example.cz/my/", "https://x.cz"] {
            assert!(
                check_step(&Step::OpenLink { url: ok.into() }, &apps).is_ok(),
                "{ok}"
            );
        }
        for bad in [
            "http://moodle.cz",
            "file:///C:/Windows/system32/cmd.exe",
            "javascript:alert(1)",
            "https://",
            "https://a b.cz",
            "https://user@evil.cz",
            "ms-settings:",
        ] {
            assert!(
                check_step(&Step::OpenLink { url: bad.into() }, &apps).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn unknown_step_kind_is_rejected_by_serde() {
        let r: Result<Step, _> = serde_json::from_str(r#"{"kind":"shell","cmd":"del *"}"#);
        assert!(r.is_err());
        let r: Result<Step, _> = serde_json::from_str(r#"{"kind":"power","action":"shutdown"}"#);
        assert!(r.is_err());
    }

    #[test]
    fn validate_limits_and_ids() {
        let p = |name: &str, steps: Vec<Step>| Profile {
            id: String::new(),
            name: name.into(),
            steps,
        };
        let ok = validate(vec![p("  Moje učení ", vec![hub("/today")])], &[]).unwrap();
        assert_eq!(ok[0].name, "Moje učení");
        assert!(!ok[0].id.is_empty());
        assert!(validate(vec![p("", vec![hub("/today")])], &[]).is_err());
        assert!(validate(vec![p("A", vec![])], &[]).is_err());
        assert!(
            validate(
                vec![p("A", vec![hub("/today")]), p("a", vec![hub("/today")])],
                &[]
            )
            .is_err(),
            "duplicita"
        );
        let two_focus = vec![Step::Focus { minutes: 25 }, Step::Focus { minutes: 50 }];
        assert!(validate(vec![p("A", two_focus)], &[]).is_err());
        assert!(validate(vec![p("A", vec![hub("/today"); MAX_STEPS + 1])], &[]).is_err());
        let many = (0..=MAX_PROFILES)
            .map(|i| p(&format!("P{i}"), vec![hub("/today")]))
            .collect();
        assert!(validate(many, &[]).is_err());
        let err = validate(
            vec![p(
                "Hry",
                vec![Step::LaunchApp {
                    app_id: "wot".into(),
                }],
            )],
            &[],
        )
        .unwrap_err();
        assert!(err.contains("Hry"), "{err}");
    }

    #[test]
    fn run_continues_after_failure_and_reports_each_step() {
        let apps = [app("wot")];
        let prof = profile(
            "hrani",
            "Hraní",
            vec![
                Step::LaunchApp {
                    app_id: "wot".into(),
                },
                hub("/games"),
                Step::OpenLink {
                    url: "https://moodle.example.cz".into(),
                },
                Step::Focus { minutes: 25 },
            ],
        );
        let fake = Fake {
            fail_launch: true,
            ..Default::default()
        };
        let mut st = AgentState::default();
        let run = run(
            &prof,
            &apps,
            Some("https://hub.local/"),
            &fake,
            &mut st,
            1000,
        );
        assert_eq!(
            *fake.calls.borrow(),
            [
                "launch:wot",
                "open:https://hub.local/games",
                "open:https://moodle.example.cz"
            ]
        );
        let ok: Vec<bool> = run.results.iter().map(|r| r.ok).collect();
        assert_eq!(ok, [false, true, true, true]);
        assert_eq!(run.results[0].error.as_deref(), Some("nejde spustit"));
        assert_eq!(run.results[0].label, "Spustit App wot");
        assert!(run.started_focus && crate::focus::active(&st, 1000));
        assert_eq!(summary(&run), (false, "1 z 4 kroků selhalo".into()));
    }

    #[test]
    fn missing_hub_url_and_removed_app_are_step_errors() {
        let prof = profile(
            "x",
            "X",
            vec![
                hub("/today"),
                Step::LaunchApp {
                    app_id: "gone".into(),
                },
            ],
        );
        let fake = Fake::default();
        let run = run(&prof, &[], None, &fake, &mut AgentState::default(), 0);
        assert!(fake.calls.borrow().is_empty(), "nic se nespustilo");
        assert!(run.results.iter().all(|r| !r.ok));
    }

    #[test]
    fn end_cancels_only_focus_started_by_profile() {
        let mut st = AgentState::default();
        let prof = profile("s", "S", vec![Step::Focus { minutes: 25 }]);
        let mut slot = Some(run(&prof, &[], None, &Fake::default(), &mut st, 10));
        assert!(end(&mut slot, &mut st));
        assert!(st.focus.is_none());
        assert!(!slot.as_ref().unwrap().active, "výsledek zůstane vidět");
        assert!(!end(&mut slot, &mut st), "podruhé už nic");

        let mut st = AgentState::default();
        crate::focus::begin(&mut st, 50, 10); // soustředění zapnuté ručně
        let prof = profile("v", "V", vec![hub("/today")]);
        let mut slot = Some(run(
            &prof,
            &[],
            Some("https://h"),
            &Fake::default(),
            &mut st,
            10,
        ));
        assert!(end(&mut slot, &mut st));
        assert!(st.focus.is_some(), "ruční soustředění zůstane");
    }

    #[test]
    fn end_keeps_focus_started_manually_after_profile_focus() {
        // Codex review #301: profil zapne 25 min, uživatel ho ukončí a ručně zapne 50 min → konec profilu ho nechá
        let mut st = AgentState::default();
        let prof = profile("s", "S", vec![Step::Focus { minutes: 25 }]);
        let mut slot = Some(run(&prof, &[], None, &Fake::default(), &mut st, 100));
        crate::focus::cancel(&mut st);
        crate::focus::begin(&mut st, 50, 200);
        assert!(end(&mut slot, &mut st));
        assert!(crate::focus::active(&st, 201), "ruční soustředění zůstane");

        // přenastavení na jinou délku = nové soustředění, taky zůstane
        let mut slot = Some(run(&prof, &[], None, &Fake::default(), &mut st, 300));
        crate::focus::begin(&mut st, 90, 400);
        assert!(end(&mut slot, &mut st));
        assert!(crate::focus::active(&st, 401));
    }

    #[test]
    fn old_config_gets_default_profiles() {
        let cfg: crate::config::AgentConfig =
            serde_json::from_str("{\"hub_url\":\"http://x\"}").unwrap();
        assert_eq!(cfg.profiles, defaults());
    }
}
