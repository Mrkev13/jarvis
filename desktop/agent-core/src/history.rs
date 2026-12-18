//! MRK-191: historie draka – kontinuita chování i po restartu. Jen malé souhrnné údaje v nastavení agenta:
//! den prvního spuštění, počty interakcí (klik, hlazení), kde drak nejčastěji odpočívá (oblast obrazovky)
//! a jak často předvedl které animace. Žádný obsah obrazovky, klávesy, citlivá data ani finance; žádné krmení,
//! tresty ani vynucování pozornosti. Milníky (počet interakcí, výročí) jednou ukážou bublinu a vzácnou reakci.
//! Poškozená data se nahradí prázdnou historií (nastavení agenta se kvůli nim nikdy nerozbije).

use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

pub const VERSION: u32 = 1;
/// Kolik různých animací si pamatuje (víc názvů nemá model; další se ignorují).
pub const MAX_ANIMATIONS: usize = 24;
pub const MAX_NAME: usize = 40;
/// Ukázané milníky – omezený seznam (výročí přibývá jen jednou za rok).
pub const MAX_MILESTONES: usize = 64;
/// Hranice počtu interakcí, na kterých drak poděkuje.
pub const INTERACTION_MILESTONES: [u64; 5] = [100, 500, 1_000, 5_000, 10_000];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Interaction {
    Click,
    Pet,
}

/// Oblast obrazovky (3 × 3), kde drak odpočívá.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Spot {
    TopLeft,
    Top,
    TopRight,
    Left,
    Center,
    Right,
    BottomLeft,
    Bottom,
    BottomRight,
}

impl Spot {
    const ALL: [Spot; 9] = [
        Spot::TopLeft,
        Spot::Top,
        Spot::TopRight,
        Spot::Left,
        Spot::Center,
        Spot::Right,
        Spot::BottomLeft,
        Spot::Bottom,
        Spot::BottomRight,
    ];

    pub fn key(self) -> &'static str {
        match self {
            Spot::TopLeft => "top-left",
            Spot::Top => "top",
            Spot::TopRight => "top-right",
            Spot::Left => "left",
            Spot::Center => "center",
            Spot::Right => "right",
            Spot::BottomLeft => "bottom-left",
            Spot::Bottom => "bottom",
            Spot::BottomRight => "bottom-right",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Spot::TopLeft => "vlevo nahoře",
            Spot::Top => "nahoře uprostřed",
            Spot::TopRight => "vpravo nahoře",
            Spot::Left => "vlevo",
            Spot::Center => "uprostřed",
            Spot::Right => "vpravo",
            Spot::BottomLeft => "vlevo dole",
            Spot::Bottom => "dole uprostřed",
            Spot::BottomRight => "vpravo dole",
        }
    }

    fn from_key(key: &str) -> Option<Spot> {
        Spot::ALL.into_iter().find(|s| s.key() == key)
    }

    /// Oblast podle středu okna draka na monitoru (`area` = x, y, šířka, výška monitoru).
    pub fn of(center: (i32, i32), area: (i32, i32, u32, u32)) -> Spot {
        let third = |v: i32, start: i32, len: u32| -> usize {
            let len = i64::from(len.max(1));
            let rel = (i64::from(v) - i64::from(start)).clamp(0, len - 1);
            (rel * 3 / len) as usize
        };
        let col = third(center.0, area.0, area.2);
        let row = third(center.1, area.1, area.3);
        Spot::ALL[row * 3 + col]
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DragonHistory {
    pub version: u32,
    /// den prvního spuštění (místní datum `YYYY-MM-DD`)
    pub first_seen: Option<String>,
    pub clicks: u64,
    pub pets: u64,
    /// minuty odpočinku podle oblasti obrazovky (klíč = `Spot::key`)
    pub rest_minutes: BTreeMap<String, u64>,
    /// kolikrát drak předvedl kterou animaci (jen názvy klipů modelu)
    pub animations: BTreeMap<String, u64>,
    /// id už ukázaných milníků (`interactions:100`, `anniversary:1`)
    pub milestones: Vec<String>,
}

impl Default for DragonHistory {
    fn default() -> Self {
        Self {
            version: VERSION,
            first_seen: None,
            clicks: 0,
            pets: 0,
            rest_minutes: BTreeMap::new(),
            animations: BTreeMap::new(),
            milestones: Vec::new(),
        }
    }
}

/// Milník k oslavě: bublina + vzácná reakce (jen jednou).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Milestone {
    pub id: String,
    pub text: String,
}

/// Přehled pro nastavení Jarvise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HistorySummary {
    pub first_seen: Option<String>,
    pub days_together: Option<u32>,
    pub interactions: u64,
    pub clicks: u64,
    pub pets: u64,
    pub favourite_spot: Option<&'static str>,
    /// nejčastější animace (název klipu, počet), nejvýš 3
    pub top_animations: Vec<(String, u64)>,
    pub milestones: usize,
}

/// Název klipu modelu (`Idle_TailWag`, `React_Click`): písmena, číslice a `_`, nejvýš 40 znaků.
pub fn valid_animation(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME
        && name.as_bytes()[0].is_ascii_alphabetic()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

impl DragonHistory {
    /// Platná data (ořezaná na limity); nepoužitelné části se zahodí.
    pub fn sanitized(mut self) -> Self {
        self.version = VERSION;
        if self.first_seen.as_deref().and_then(parse_date).is_none() {
            self.first_seen = None;
        }
        self.rest_minutes.retain(|k, _| Spot::from_key(k).is_some());
        self.animations.retain(|k, _| valid_animation(k));
        while self.animations.len() > MAX_ANIMATIONS {
            let last = self.animations.keys().next_back().cloned();
            if let Some(k) = last {
                self.animations.remove(&k);
            }
        }
        self.milestones.retain(|m| m.len() <= 40);
        self.milestones.truncate(MAX_MILESTONES);
        self
    }

    /// První spuštění: zapamatuje si dnešek (jen jednou).
    pub fn start(&mut self, today: &str) -> bool {
        if self.first_seen.is_some() || parse_date(today).is_none() {
            return false;
        }
        self.first_seen = Some(today.to_string());
        true
    }

    pub fn interactions(&self) -> u64 {
        self.clicks.saturating_add(self.pets)
    }

    pub fn record(&mut self, what: Interaction) {
        match what {
            Interaction::Click => self.clicks = self.clicks.saturating_add(1),
            Interaction::Pet => self.pets = self.pets.saturating_add(1),
        }
    }

    /// Započítá předvedenou animaci; neplatný název nebo nový název nad limit se ignoruje (false).
    pub fn record_animation(&mut self, name: &str) -> bool {
        if !valid_animation(name) {
            return false;
        }
        if let Some(n) = self.animations.get_mut(name) {
            *n = n.saturating_add(1);
            return true;
        }
        if self.animations.len() >= MAX_ANIMATIONS {
            return false;
        }
        self.animations.insert(name.to_string(), 1);
        true
    }

    pub fn record_rest(&mut self, spot: Spot, minutes: u64) {
        let n = self.rest_minutes.entry(spot.key().to_string()).or_insert(0);
        *n = n.saturating_add(minutes);
    }

    pub fn favourite_spot(&self) -> Option<Spot> {
        self.rest_minutes
            .iter()
            .filter(|(_, m)| **m > 0)
            .max_by_key(|(k, m)| (**m, std::cmp::Reverse((*k).clone())))
            .and_then(|(k, _)| Spot::from_key(k))
    }

    /// Další milník, který se ještě neukázal (a hned ho označí jako ukázaný). Při víc najednou jen nejvyšší –
    /// po resetu nebo dlouhé pauze drak neoslavuje pětkrát za sebou.
    pub fn take_milestone(&mut self, today: &str) -> Option<Milestone> {
        let mut due: Vec<Milestone> = Vec::new();
        let total = self.interactions();
        for n in INTERACTION_MILESTONES.iter().filter(|n| total >= **n) {
            due.push(Milestone {
                id: format!("interactions:{n}"),
                text: format!(
                    "Už {} společných chvilek – ťuknutí a hlazení. Díky!",
                    group(*n)
                ),
            });
        }
        if let (Some(first), Some(now)) = (
            self.first_seen.as_deref().and_then(parse_date),
            parse_date(today),
        ) {
            let years = i32::from(now.0) - i32::from(first.0);
            if years >= 1 && (now.1, now.2) == (first.1, first.2) {
                let text = if years == 1 {
                    "Dneska jsme spolu přesně rok!".to_string()
                } else {
                    format!("Dneska jsme spolu přesně {years} {}!", plural_years(years))
                };
                due.push(Milestone {
                    id: format!("anniversary:{years}"),
                    text,
                });
            }
        }
        let fresh: Vec<Milestone> = due
            .into_iter()
            .filter(|m| !self.milestones.contains(&m.id))
            .collect();
        let pick = fresh.last().cloned()?;
        // všechny dosažené se označí (nižší by se jinak ukázaly později jako „nové“)
        for m in fresh {
            if self.milestones.len() < MAX_MILESTONES {
                self.milestones.push(m.id);
            }
        }
        Some(pick)
    }

    pub fn summary(&self, today: &str) -> HistorySummary {
        let days = match (
            self.first_seen.as_deref().and_then(parse_date),
            parse_date(today),
        ) {
            (Some(a), Some(b)) => Some((days_from_civil(b) - days_from_civil(a)).max(0) as u32 + 1),
            _ => None,
        };
        let mut top: Vec<(String, u64)> = self
            .animations
            .iter()
            .map(|(k, v)| (k.clone(), *v))
            .collect();
        top.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        top.truncate(3);
        HistorySummary {
            first_seen: self.first_seen.clone(),
            days_together: days,
            interactions: self.interactions(),
            clicks: self.clicks,
            pets: self.pets,
            favourite_spot: self.favourite_spot().map(Spot::label),
            top_animations: top,
            milestones: self.milestones.len(),
        }
    }
}

/// Pro `#[serde(deserialize_with)]` v nastavení: poškozená historie = prázdná (zbytek nastavení se načte).
pub fn lenient<'de, D: Deserializer<'de>>(d: D) -> Result<DragonHistory, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value::<DragonHistory>(value)
        .map(DragonHistory::sanitized)
        .unwrap_or_default())
}

fn parse_date(s: &str) -> Option<(u16, u8, u8)> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: u16 = s[0..4].parse().ok()?;
    let m: u8 = s[5..7].parse().ok()?;
    let d: u8 = s[8..10].parse().ok()?;
    ((1..=12).contains(&m) && (1..=31).contains(&d) && y >= 2000).then_some((y, m, d))
}

/// Dny od 1970-01-01 (Howard Hinnant, civil → days).
fn days_from_civil((y, m, d): (u16, u8, u8)) -> i64 {
    let (m, d) = (i64::from(m), i64::from(d));
    let y = i64::from(y) - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Místní datum z unixového času a posunu proti UTC (mimo Windows při vývoji).
pub fn date_from_unix(secs: i64) -> String {
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

fn group(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push('\u{a0}');
        }
        out.push(c);
    }
    out
}

fn plural_years(n: i32) -> &'static str {
    if (2..=4).contains(&n) {
        "roky"
    } else {
        "let"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_and_summary() {
        let mut h = DragonHistory::default();
        assert!(h.start("2026-12-18"));
        assert!(!h.start("2026-12-19"), "první spuštění jen jednou");
        h.record(Interaction::Click);
        h.record(Interaction::Pet);
        h.record(Interaction::Pet);
        for name in [
            "Idle_TailWag",
            "Idle_TailWag",
            "Idle_Look",
            "React_Click",
            "Idle_Yawn",
        ] {
            assert!(h.record_animation(name));
        }
        h.record_rest(Spot::BottomRight, 30);
        h.record_rest(Spot::Left, 5);
        let s = h.summary("2026-12-20");
        assert_eq!(s.days_together, Some(3));
        assert_eq!((s.interactions, s.clicks, s.pets), (3, 1, 2));
        assert_eq!(s.favourite_spot, Some("vpravo dole"));
        assert_eq!(s.top_animations[0], ("Idle_TailWag".to_string(), 2));
        assert_eq!(s.top_animations.len(), 3);
    }

    #[test]
    fn animation_names_are_bounded() {
        let mut h = DragonHistory::default();
        assert!(!h.record_animation(""));
        assert!(!h.record_animation("<script>"));
        assert!(!h.record_animation(&"A".repeat(41)));
        for i in 0..MAX_ANIMATIONS {
            assert!(h.record_animation(&format!("Idle_{i}")));
        }
        assert!(!h.record_animation("Idle_New"), "nad limit nové názvy ne");
        assert!(h.record_animation("Idle_0"), "známé dál počítá");
        assert_eq!(h.animations.len(), MAX_ANIMATIONS);
    }

    #[test]
    fn spot_of_center() {
        let area = (0, 0, 1920, 1080);
        assert_eq!(Spot::of((1800, 1000), area), Spot::BottomRight);
        assert_eq!(Spot::of((960, 540), area), Spot::Center);
        assert_eq!(Spot::of((10, 10), area), Spot::TopLeft);
        assert_eq!(
            Spot::of((-50, 5000), area),
            Spot::BottomLeft,
            "mimo monitor se ořízne"
        );
        assert_eq!(
            Spot::of((2000, 100), (1920, 0, 1280, 1024)),
            Spot::TopLeft,
            "druhý monitor"
        );
    }

    #[test]
    fn milestones_once_and_only_the_highest() {
        let mut h = DragonHistory::default();
        h.start("2025-12-18");
        h.clicks = 99;
        assert_eq!(h.take_milestone("2026-01-01"), None);
        h.record(Interaction::Pet);
        let m = h.take_milestone("2026-01-01").unwrap();
        assert_eq!(m.id, "interactions:100");
        assert_eq!(h.take_milestone("2026-01-01"), None, "neopakuje se");
        h.clicks = 1_200;
        let m = h.take_milestone("2026-01-02").unwrap();
        assert_eq!(m.id, "interactions:1000", "500 a 1000 naráz → jen vyšší");
        assert!(m.text.contains("1\u{a0}000"));
        assert_eq!(
            h.take_milestone("2026-01-03"),
            None,
            "500 se už neukáže dodatečně"
        );
        let m = h.take_milestone("2026-12-18").unwrap();
        assert_eq!(
            (m.id.as_str(), m.text.as_str()),
            ("anniversary:1", "Dneska jsme spolu přesně rok!")
        );
        assert_eq!(h.take_milestone("2026-12-18"), None);
        assert_eq!(
            h.take_milestone("2028-12-18").unwrap().text,
            "Dneska jsme spolu přesně 3 roky!"
        );
    }

    #[test]
    fn corrupt_or_foreign_data_falls_back() {
        #[derive(Deserialize)]
        struct Wrap {
            #[serde(default, deserialize_with = "lenient")]
            h: DragonHistory,
        }
        let w: Wrap = serde_json::from_str(r#"{"h": "garbage"}"#).unwrap();
        assert_eq!(w.h, DragonHistory::default());
        let w: Wrap = serde_json::from_str(r#"{"h": {"clicks": -5}}"#).unwrap();
        assert_eq!(w.h, DragonHistory::default());
        let w: Wrap = serde_json::from_str(
            r#"{"h": {"version": 9, "first_seen": "zítra", "clicks": 7, "rest_minutes": {"bottom": 3, "moon": 9},
                       "animations": {"Idle_Look": 2, "bad name": 1}, "future": true}}"#,
        )
        .unwrap();
        assert_eq!(
            (w.h.version, w.h.first_seen, w.h.clicks),
            (VERSION, None, 7)
        );
        assert_eq!(w.h.rest_minutes.keys().collect::<Vec<_>>(), ["bottom"]);
        assert_eq!(w.h.animations.keys().collect::<Vec<_>>(), ["Idle_Look"]);
        let w: Wrap = serde_json::from_str("{}").unwrap();
        assert_eq!(w.h, DragonHistory::default());
    }

    #[test]
    fn dates() {
        assert_eq!(date_from_unix(0), "1970-01-01");
        assert_eq!(date_from_unix(1_797_552_000), "2026-12-18");
        assert_eq!(days_from_civil((2026, 12, 18)), 20_805);
        assert!(
            parse_date("2026-02-30").is_some(),
            "kalendářní přesnost není potřeba"
        );
        assert!(parse_date("26-1-1").is_none());
    }
}
