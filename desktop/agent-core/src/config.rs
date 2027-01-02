//! Konfigurace agenta (JSON v %APPDATA%). Token zařízení sem NIKDY nepatří – je ve Správci pověření Windows.

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::history::DragonHistory;
use crate::personality::CachedPersonality;
use crate::protocol::AppRef;

pub const MAX_APPS: usize = 50;

/// Aplikace, kterou agent smí spustit. Hub posílá jen `id`; cíl a argumenty jsou jen tady na PC.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AppEntry {
    pub id: String,
    pub name: String,
    /// cesta k .exe / zástupci nebo URI (steam://…)
    pub target: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// název procesu pro „běží“ (např. WorldOfTanks.exe)
    #[serde(default)]
    pub process: Option<String>,
    /// nalezeno automaticky (při novém hledání se obnoví), jinak přidal uživatel
    #[serde(default)]
    pub detected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentConfig {
    #[serde(default)]
    pub hub_url: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub device_id: Option<i64>,
    #[serde(default)]
    pub apps: Vec<AppEntry>,
    #[serde(default)]
    pub paused: bool,
    /// MRK-158: nahrávat nové WoT replaye do Hubu (výchozí zapnuto)
    #[serde(default = "default_true")]
    pub replays_enabled: bool,
    /// vlastní složka replayů (jinak `replays` vedle WorldOfTanks.exe)
    #[serde(default)]
    pub replays_dir: Option<String>,
    /// MRK-17: postavička Jarvise na ploše (výchozí zapnuto), uložená pozice a adresa Hubu pro prohlížeč
    #[serde(default = "default_true")]
    pub mascot_enabled: bool,
    #[serde(default)]
    pub mascot_pos: Option<(i32, i32)>,
    /// prázdné = adresa API bez portu (`https://server:8443` → `https://server`)
    #[serde(default)]
    pub hub_web_url: Option<String>,
    /// MRK-163: den (pražské datum z Hubu), kdy postavička naposledy pozdravila – jednou denně
    #[serde(default)]
    pub last_greeting_date: Option<String>,
    /// MRK-174: automatické aktualizace (výchozí zapnuto; jen podepsané verze z GitHub Releases)
    #[serde(default = "default_true")]
    pub auto_update: bool,
    /// MRK-174: aplikaci restartovala aktualizace → po startu zůstat na pozadí (jednorázové, po startu se smaže)
    #[serde(default)]
    pub resume_hidden: bool,
    /// MRK-230: spouštění s Windows už bylo nastavené (po spárování samo, nebo ručně přepínačem). Dokud ne,
    /// spárování ho zapne – drak pak po restartu PC naskočí sám. Ruční vypnutí se už nikdy nepřepíše.
    #[serde(default)]
    pub autostart_decided: bool,
    /// MRK-185: poslední známý profil osobnosti z Hubu – drak podle něj žije i bez spojení
    #[serde(default)]
    pub personality: Option<CachedPersonality>,
    /// MRK-181: id událostí z Hubu, které drak už ukázal (každou jen jednou, i přes restart)
    #[serde(default)]
    pub seen_events: Vec<String>,
    /// MRK-242: profily akcí (studium, práce, hraní, večer…) – kroky jen z povoleného výčtu
    #[serde(default = "crate::profiles::defaults")]
    pub profiles: Vec<crate::profiles::Profile>,
    /// MRK-191: historie draka (první spuštění, počty interakcí, místo odpočinku, animace, milníky).
    /// Poškozená data se načtou jako prázdná historie – zbytek nastavení zůstane.
    #[serde(default, deserialize_with = "crate::history::lenient")]
    pub dragon_history: DragonHistory,
    /// MRK-188: drak se sám prochází / přeletí z bidýlka (výchozí zapnuto; četnost podle osobnosti)
    #[serde(default = "default_true")]
    pub mascot_roam: bool,
    /// MRK-195: při procházce si drak občas sedne na horní okraj okna jiné aplikace (výchozí zapnuto)
    #[serde(default = "default_true")]
    pub mascot_windows: bool,
    /// MRK-197: drak uhne, když delší dobu zakrývá okno, se kterým pracuješ (výchozí vypnuto)
    #[serde(default)]
    pub mascot_dodge: bool,
    /// MRK-205: velikost draka v % (75–150, výchozí 120) a režim výkonu (`smooth` / `saver`)
    #[serde(default = "crate::look::default_size")]
    pub mascot_size: u16,
    #[serde(default = "crate::look::default_power")]
    pub mascot_power: String,
    /// MRK-189: zvuky draka (výchozí vypnuto), hlasitost 0–100 a ticho v noci / při celé obrazovce a Nerušit
    #[serde(default)]
    pub mascot_sound: bool,
    #[serde(default = "crate::look::default_volume")]
    pub mascot_volume: u8,
    #[serde(default = "crate::look::default_true")]
    pub mascot_sound_quiet: bool,
    /// MRK-215: odznaky za úspěšný týden (návyky, hry) – výchozí zapnuto
    #[serde(default = "crate::look::default_true")]
    pub mascot_rewards: bool,
    /// MRK-214: sezónní doplňky (čepice, dýně, ohňostroj) – výchozí zapnuto
    #[serde(default = "crate::look::default_true")]
    pub mascot_season: bool,
    /// MRK-210: vlastní zakázaná okna pro „Ukázat Jarvisovi“ (část názvu procesu nebo titulku). Jen v tomto PC.
    #[serde(default)]
    pub vision_blocked: Vec<String>,
    /// MRK-243: doplněk na hlavě (`auto` = sezónní, `none`, předmět z inventáře) a vzhled bidýlka
    #[serde(default = "crate::wardrobe::default_accessory")]
    pub mascot_accessory: String,
    #[serde(default = "crate::wardrobe::default_perch")]
    pub mascot_perch: String,
    /// MRK-243: odznaky, které už někdy přišly – odemykají předměty i po restartu
    #[serde(default)]
    pub mascot_unlocked: Vec<String>,
    /// MRK-188: ukotveno na bidýlku – dočasně žádné spontánní přesuny (z menu v liště)
    #[serde(default)]
    pub mascot_anchored: bool,
    /// MRK-188: plně průchozí režim – postavička nezachytává myš (nejde kliknout ani přetáhnout)
    #[serde(default)]
    pub mascot_click_through: bool,
    /// MRK-188: globální zkratky (prázdné = vypnuto). Chybějící klíč = výchozí zkratka.
    #[serde(default = "default_shortcut_home")]
    pub shortcut_home: String,
    #[serde(default = "default_shortcut_hide")]
    pub shortcut_hide: String,
    /// MRK-199: klidová barva reaktoru a očí (název z `look::REACTOR_COLORS`; neznámá = výchozí tyrkysová)
    #[serde(default = "crate::look::default_reactor", deserialize_with = "reactor")]
    pub mascot_reactor: String,
}

fn reactor<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let v = <serde_json::Value as serde::Deserialize>::deserialize(d)?;
    Ok(crate::look::normalize_reactor(
        v.as_str().unwrap_or_default(),
    ))
}

fn default_shortcut_home() -> String {
    crate::shortcuts::DEFAULT_HOME.into()
}

fn default_shortcut_hide() -> String {
    crate::shortcuts::DEFAULT_HIDE.into()
}

fn default_true() -> bool {
    true
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            hub_url: String::new(),
            device_name: String::new(),
            device_id: None,
            apps: Vec::new(),
            paused: false,
            replays_enabled: true,
            replays_dir: None,
            mascot_enabled: true,
            mascot_pos: None,
            hub_web_url: None,
            last_greeting_date: None,
            auto_update: true,
            resume_hidden: false,
            autostart_decided: false,
            personality: None,
            seen_events: Vec::new(),
            profiles: crate::profiles::defaults(),
            dragon_history: DragonHistory::default(),
            mascot_roam: true,
            mascot_windows: true,
            mascot_dodge: false,
            mascot_size: crate::look::default_size(),
            mascot_power: crate::look::default_power(),
            mascot_sound: false,
            mascot_volume: crate::look::default_volume(),
            mascot_sound_quiet: true,
            mascot_rewards: true,
            mascot_season: true,
            vision_blocked: Vec::new(),
            mascot_accessory: crate::wardrobe::default_accessory(),
            mascot_perch: crate::wardrobe::default_perch(),
            mascot_unlocked: Vec::new(),
            mascot_anchored: false,
            mascot_click_through: false,
            shortcut_home: default_shortcut_home(),
            shortcut_hide: default_shortcut_hide(),
            mascot_reactor: crate::look::default_reactor(),
        }
    }
}

/// Stejné pravidlo jako backend (`APP_ID_RE`): `[a-z0-9][a-z0-9_-]{0,39}`.
pub fn valid_app_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 40
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// Id z názvu („Counter-Strike 2“ → „counter-strike-2“), bez diakritiky; prázdné → „app“.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        let c = match ch {
            'á' | 'Á' | 'ä' | 'Ä' => 'a',
            'č' | 'Č' => 'c',
            'ď' | 'Ď' => 'd',
            'é' | 'É' | 'ě' | 'Ě' => 'e',
            'í' | 'Í' => 'i',
            'ň' | 'Ň' => 'n',
            'ó' | 'Ó' | 'ö' | 'Ö' => 'o',
            'ř' | 'Ř' => 'r',
            'š' | 'Š' => 's',
            'ť' | 'Ť' => 't',
            'ú' | 'Ú' | 'ů' | 'Ů' | 'ü' | 'Ü' => 'u',
            'ý' | 'Ý' => 'y',
            'ž' | 'Ž' => 'z',
            c => c.to_ascii_lowercase(),
        };
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out: String = out.trim_matches('-').chars().take(40).collect();
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() {
        "app".into()
    } else {
        out
    }
}

impl AgentConfig {
    pub fn load(path: &Path) -> AgentConfig {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<AgentConfig>(&s).ok())
            .map(|mut c| {
                c.apps = clean_apps(c.apps);
                c
            })
            .unwrap_or_default()
    }

    /// Atomický zápis (dočasný soubor + přejmenování) – po pádu nezůstane rozbitý JSON.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(
            &tmp,
            serde_json::to_vec_pretty(self).expect("config serializes"),
        )?;
        std::fs::rename(tmp, path)
    }

    /// MRK-17: adresa Hubu v prohlížeči (klik na postavičku). Z nastavení, jinak adresa API bez portu.
    pub fn web_url(&self) -> Option<String> {
        if let Some(url) = self
            .hub_web_url
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
        {
            return Some(url.trim_end_matches('/').to_string());
        }
        let api = self.hub_url.trim().trim_end_matches('/');
        let (scheme, rest) = api.split_once("://")?;
        let host = rest.split('/').next()?;
        let host = match host.rsplit_once(':') {
            Some((h, port)) if !h.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => h,
            _ => host,
        };
        (!host.is_empty()).then(|| format!("{scheme}://{host}"))
    }

    pub fn app(&self, id: &str) -> Option<&AppEntry> {
        self.apps.iter().find(|a| a.id == id)
    }

    pub fn app_refs(&self) -> Vec<AppRef> {
        self.apps
            .iter()
            .map(|a| AppRef {
                id: a.id.clone(),
                name: a.name.clone(),
            })
            .collect()
    }

    /// MRK-230: po úspěšném spárování zapnout spouštění s Windows? Jen dokud o něm nebylo rozhodnuto
    /// (ručně vypnuté zůstane vypnuté i po novém spárování).
    pub fn autostart_after_pair(&self) -> bool {
        !self.autostart_decided
    }

    /// Sloučí nově nalezené aplikace: ručně přidané zůstávají, automaticky nalezené se nahradí aktuálními.
    pub fn merge_detected(&mut self, detected: Vec<AppEntry>) {
        let mut apps: Vec<AppEntry> = self.apps.iter().filter(|a| !a.detected).cloned().collect();
        for mut d in detected {
            d.detected = true;
            if !apps.iter().any(|a| a.id == d.id) {
                apps.push(d);
            }
        }
        self.apps = clean_apps(apps);
    }
}

/// Jen platné a unikátní položky s neprázdným cílem, nejvýš `MAX_APPS`.
pub fn clean_apps(apps: Vec<AppEntry>) -> Vec<AppEntry> {
    let mut out: Vec<AppEntry> = Vec::new();
    for mut a in apps {
        a.name = a.name.trim().chars().take(80).collect();
        a.target = a.target.trim().to_string();
        if valid_app_id(&a.id)
            && !a.name.is_empty()
            && !a.target.is_empty()
            && !out.iter().any(|x| x.id == a.id)
        {
            out.push(a);
        }
        if out.len() >= MAX_APPS {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(id: &str, detected: bool) -> AppEntry {
        AppEntry {
            id: id.into(),
            name: id.to_uppercase(),
            target: format!("C:\\{id}.exe"),
            args: vec![],
            process: None,
            detected,
        }
    }

    #[test]
    fn app_ids_match_backend_rule() {
        assert!(valid_app_id("wot"));
        assert!(valid_app_id("counter-strike_2"));
        assert!(!valid_app_id(""));
        assert!(!valid_app_id("-x"));
        assert!(!valid_app_id("Wot"));
        assert!(!valid_app_id(&"a".repeat(41)));
        assert_eq!(slugify("Counter-Strike 2"), "counter-strike-2");
        assert_eq!(slugify("Žluťoučký kůň"), "zlutoucky-kun");
        assert_eq!(slugify("!!!"), "app");
        assert!(valid_app_id(&slugify(&"Dlouhý název ".repeat(10))));
    }

    #[test]
    fn merge_keeps_manual_apps_and_refreshes_detected() {
        let mut cfg = AgentConfig {
            apps: vec![app("wot", true), app("moje", false), app("steam", true)],
            ..Default::default()
        };
        cfg.merge_detected(vec![
            app("wot", false),
            app("discord", false),
            app("moje", false),
        ]);
        let ids: Vec<_> = cfg
            .apps
            .iter()
            .map(|a| (a.id.as_str(), a.detected))
            .collect();
        assert_eq!(ids, vec![("moje", false), ("wot", true), ("discord", true)]);
    }

    #[test]
    fn clean_drops_invalid_and_duplicates() {
        let mut bad = app("x", false);
        bad.target = " ".into();
        let apps = clean_apps(vec![
            app("a", false),
            app("a", false),
            app("Bad Id", false),
            bad,
        ]);
        assert_eq!(apps.len(), 1);
    }

    #[test]
    fn web_url_from_api_or_setting() {
        let mut cfg = AgentConfig {
            hub_url: "https://server.example.ts.net:8443".into(),
            ..Default::default()
        };
        assert_eq!(
            cfg.web_url().as_deref(),
            Some("https://server.example.ts.net")
        );
        cfg.hub_url = "http://localhost:8000/".into();
        assert_eq!(cfg.web_url().as_deref(), Some("http://localhost"));
        cfg.hub_web_url = Some(" https://hub.example/ ".into());
        assert_eq!(cfg.web_url().as_deref(), Some("https://hub.example"));
        assert_eq!(AgentConfig::default().web_url(), None);
        assert!(
            AgentConfig::default().mascot_enabled,
            "postavička je ve výchozím stavu zapnutá"
        );
    }

    #[test]
    fn pairing_turns_autostart_on_only_until_decided() {
        let fresh = AgentConfig::default();
        assert!(
            fresh.autostart_after_pair(),
            "nová instalace: po spárování se zapne"
        );
        let old: AgentConfig = serde_json::from_str(r#"{"hub_url": "https://hub"}"#).unwrap();
        assert!(old.autostart_after_pair(), "nastavení z verze před MRK-230");
        let decided = AgentConfig {
            autostart_decided: true,
            ..Default::default()
        };
        assert!(
            !decided.autostart_after_pair(),
            "ruční volbu spárování nepřepíše"
        );
    }

    #[test]
    fn auto_update_is_on_also_for_old_config_files() {
        assert!(AgentConfig::default().auto_update);
        let old: AgentConfig = serde_json::from_str(r#"{"hub_url": "https://hub"}"#).unwrap();
        assert!(old.auto_update, "nastavení z verze před MRK-174");
    }

    #[test]
    fn corrupt_dragon_history_keeps_the_rest_of_the_config() {
        let cfg: AgentConfig = serde_json::from_str(
            r#"{"hub_url":"https://hub","device_name":"PC","dragon_history":{"clicks":"many"}}"#,
        )
        .unwrap();
        assert_eq!(cfg.hub_url, "https://hub");
        assert_eq!(cfg.dragon_history, DragonHistory::default());
        let old: AgentConfig = serde_json::from_str(r#"{"hub_url":"https://hub"}"#).unwrap();
        assert_eq!(
            old.dragon_history,
            DragonHistory::default(),
            "starší nastavení bez historie"
        );
    }

    #[test]
    fn save_and_load_roundtrip() {
        let dir = std::env::temp_dir().join(format!("jarvis-agent-test-{}", std::process::id()));
        let path = dir.join("config.json");
        let cfg = AgentConfig {
            hub_url: "https://hub".into(),
            device_name: "PC".into(),
            device_id: Some(3),
            apps: vec![app("wot", true)],
            paused: true,
            ..Default::default()
        };
        cfg.save(&path).unwrap();
        assert_eq!(AgentConfig::load(&path), cfg);
        std::fs::write(&path, "{broken").unwrap();
        assert_eq!(
            AgentConfig::load(&path),
            AgentConfig::default(),
            "rozbitý soubor = výchozí nastavení"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
