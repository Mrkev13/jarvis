//! Drak jako kouč soustředění (navazuje na MRK-216). Během soustředění se agent každou sekundu podívá, která
//! aplikace je v popředí (jen název procesu, nikam se neposílá). Když rušivá aplikace (hra, launcher, Discord…)
//! drží popředí déle než [`SETTLE_SECONDS`], drak jednou nenápadně připomene, že soustředění běží – nejvýš
//! [`MAX_NUDGES`]× za blok a ne častěji než po [`NUDGE_GAP_SECONDS`]. Bez zvuku, bez výčitek.
//!
//! Po konci bloku (uplynul, nebo ho uživatel ukončil po aspoň [`MIN_BLOCK_MINUTES`] min) si agent pamatuje
//! jeho čas. Rychlé menu pak nabídne **Zapsat blok do Hubu…**: otevře chat u draka s předvyplněnou větou
//! (nic se neodešle samo). Po odeslání z ní Jarvis udělá běžný návrh akce a zápis proběhne až po **Potvrdit**
//! (pending action, audit, undo) – agent sám do Hubu nic nezapisuje.

use serde::Serialize;

use crate::agent::AgentState;
use crate::events::{Notice, Tone};

/// Jak dlouho musí rušivá aplikace držet popředí, než drak něco řekne (krátké přepnutí nevadí).
pub const SETTLE_SECONDS: u64 = 45;
/// Nejvýš tolik připomenutí za jeden blok.
pub const MAX_NUDGES: u32 = 3;
/// Mezi připomenutími aspoň tolik.
pub const NUDGE_GAP_SECONDS: u64 = 10 * 60;
/// Bublina připomenutí drží krátce.
pub const NUDGE_SHOW_SECONDS: u64 = 10;
/// Ručně ukončený blok kratší než tohle se nenabízí k zápisu.
pub const MIN_BLOCK_MINUTES: u32 = 10;
/// Zápis bloku se nabízí ještě tak dlouho po jeho konci.
pub const OFFER_SECONDS: u64 = 3 * 60 * 60;
/// Prefix id bublin kouče – jen ty projdou během soustředění.
pub const NOTICE_PREFIX: &str = "coach:";

/// Rušivé aplikace podle názvu procesu (bez `.exe`, malými písmeny) → jméno do bubliny.
const DISTRACTIONS: &[(&str, &str)] = &[
    ("steam", "Steam"),
    ("steamwebhelper", "Steam"),
    ("epicgameslauncher", "Epic Games"),
    ("battle.net", "Battle.net"),
    ("wgc", "Wargaming Game Center"),
    ("worldoftanks", "World of Tanks"),
    ("wotlauncher", "World of Tanks"),
    ("wow", "World of Warcraft"),
    ("wowclassic", "World of Warcraft"),
    ("leagueclient", "League of Legends"),
    ("league of legends", "League of Legends"),
    ("riotclientux", "Riot Client"),
    ("valorant", "Valorant"),
    ("minecraft", "Minecraft"),
    ("minecraftlauncher", "Minecraft"),
    ("robloxplayerbeta", "Roblox"),
    ("discord", "Discord"),
    ("tiktok", "TikTok"),
    ("netflix", "Netflix"),
];

/// Uplynulý blok soustředění, který jde zapsat do Hubu.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Block {
    /// začátek a konec (unix s)
    pub start: u64,
    pub end: u64,
    pub minutes: u32,
    /// kolik minut běžela v popředí rušivá aplikace (odhad)
    pub distracted_minutes: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Coach {
    /// rušivá aplikace v popředí a od kdy (unix s)
    away: Option<(&'static str, u64)>,
    nudges: u32,
    last_nudge: Option<u64>,
    distracted_seconds: u64,
    last_seen: Option<u64>,
    /// poslední dokončený blok – nabídka zápisu v menu
    pub block: Option<Block>,
    /// věta pro chat u draka (vezme si ji okno chatu jednou)
    pub draft: Option<String>,
}

/// Název procesu nebo cesta k exe → jméno rušivé aplikace, nebo nic.
pub fn distraction(process: &str) -> Option<&'static str> {
    let file = process.rsplit(['\\', '/']).next().unwrap_or(process);
    let lower = file.to_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower).trim();
    DISTRACTIONS
        .iter()
        .find(|(p, _)| *p == stem)
        .map(|(_, label)| *label)
}

/// Zapnout soustředění (`focus::begin`); nový blok začíná s čistým štítem (nabídka předchozího zmizí).
pub fn begin(state: &mut AgentState, coach: &mut Coach, minutes: u32, now_unix: u64) {
    crate::focus::begin(state, minutes, now_unix);
    *coach = Coach::default();
}

/// `focus::finish_if_due` + zapamatovat blok; koncová bublina pak připomene zápis z menu.
pub fn finish_if_due(state: &mut AgentState, coach: &mut Coach, now_unix: u64) -> bool {
    let Some(f) = state.focus else {
        return false;
    };
    if !crate::focus::finish_if_due(state, now_unix) {
        return false;
    }
    let start = f.until.saturating_sub(u64::from(f.minutes) * 60);
    if record(coach, start, f.until) {
        if let Some(n) = state.notice.as_mut() {
            n.text.push_str(" Blok můžeš zapsat do Hubu z menu draka.");
        }
    }
    true
}

/// Ručně ukončit (`focus::cancel`, bez bubliny); aspoň 10min blok menu nabídne k zápisu.
pub fn cancel(state: &mut AgentState, coach: &mut Coach, now_unix: u64) {
    if let Some(f) = state.focus {
        let start = f.until.saturating_sub(u64::from(f.minutes) * 60);
        record(coach, start, now_unix.min(f.until));
    }
    crate::focus::cancel(state);
}

/// Volá se zhruba každou sekundu, jen když běží soustředění. `foreground` = proces okna v popředí.
pub fn observe(state: &mut AgentState, c: &mut Coach, foreground: Option<&str>, now_unix: u64) {
    let Some(focus) = state.focus.filter(|f| f.active(now_unix)) else {
        return;
    };
    let label = foreground.and_then(distraction);
    let step = c
        .last_seen
        .map(|t| now_unix.saturating_sub(t).min(5))
        .unwrap_or(0);
    c.last_seen = Some(now_unix);
    let Some(label) = label else {
        c.away = None;
        return;
    };
    c.distracted_seconds += step;
    let since = match c.away {
        Some((l, since)) if l == label => since,
        _ => {
            c.away = Some((label, now_unix));
            now_unix
        }
    };
    let settled = now_unix.saturating_sub(since) >= SETTLE_SECONDS;
    let gap_ok = c
        .last_nudge
        .is_none_or(|t| now_unix.saturating_sub(t) >= NUDGE_GAP_SECONDS);
    if !settled || !gap_ok || c.nudges >= MAX_NUDGES {
        return;
    }
    c.nudges += 1;
    c.last_nudge = Some(now_unix);
    let left = focus.remaining_minutes(now_unix);
    state.notice = Some(Notice::plain(
        format!("{NOTICE_PREFIX}{now_unix}"),
        nudge_text(label, left),
        Tone::Calm,
        now_unix,
        NUDGE_SHOW_SECONDS,
    ));
}

pub fn nudge_text(label: &str, remaining_minutes: u64) -> String {
    format!("Soustředění ještě {remaining_minutes} min – {label} počká.")
}

/// Bublina kouče, kterou je teď vidět i při soustředění.
pub fn visible_notice(state: &AgentState, now_unix: u64) -> Option<&Notice> {
    state
        .notice
        .as_ref()
        .filter(|n| n.id.starts_with(NOTICE_PREFIX) && n.fresh(now_unix))
}

/// Blok skončil (uplynul nebo ho uživatel ukončil). Krátký ruční blok se nezapisuje. Vrací, jestli se zapamatoval.
pub fn record(c: &mut Coach, start: u64, end: u64) -> bool {
    let minutes = u32::try_from(end.saturating_sub(start) / 60).unwrap_or(u32::MAX);
    c.away = None;
    c.last_seen = None;
    if minutes < MIN_BLOCK_MINUTES {
        c.block = None;
        return false;
    }
    let distracted = u32::try_from(c.distracted_seconds.div_ceil(60))
        .unwrap_or(u32::MAX)
        .min(minutes);
    c.block = Some(Block {
        start,
        end,
        minutes,
        distracted_minutes: distracted,
    });
    true
}

/// Blok, který menu nabízí k zápisu (jen chvíli po konci a ne během dalšího soustředění).
pub fn offer(state: &AgentState, coach: &Coach, now_unix: u64) -> Option<Block> {
    if crate::focus::active(state, now_unix) {
        return None;
    }
    coach
        .block
        .filter(|b| now_unix.saturating_sub(b.end) <= OFFER_SECONDS)
}

/// Uživatel v menu zvolil zápis: blok se spotřebuje a vznikne věta pro chat. `offset_minutes` = místní čas − UTC.
pub fn take_draft(
    state: &AgentState,
    coach: &mut Coach,
    offset_minutes: i32,
    now_unix: u64,
) -> Option<String> {
    let block = offer(state, coach, now_unix)?;
    coach.block = None;
    let text = draft(&block, offset_minutes);
    coach.draft = Some(text.clone());
    Some(text)
}

/// Věta do chatu. Konec schválně otevřený („Šlo o: “) – co se dělalo, doplní uživatel.
pub fn draft(block: &Block, offset_minutes: i32) -> String {
    let distracted = if block.distracted_minutes > 0 {
        format!(", z toho asi {} min rušení", block.distracted_minutes)
    } else {
        String::new()
    };
    format!(
        "Zapiš do Hubu můj blok soustředění: dnes {}–{}, {} min{distracted}. Šlo o: ",
        clock(block.start, offset_minutes),
        clock(block.end, offset_minutes),
        block.minutes,
    )
}

/// Místní „HH:MM“ z unix času a posunu pásma.
pub fn clock(unix: u64, offset_minutes: i32) -> String {
    let local = i64::try_from(unix).unwrap_or(0) + i64::from(offset_minutes) * 60;
    let minutes_of_day = local.div_euclid(60).rem_euclid(24 * 60);
    format!("{:02}:{:02}", minutes_of_day / 60, minutes_of_day % 60)
}

/// Posun pásma z místního a UTC času téhož okamžiku: data (rok, měsíc, den) a rozdíl minut dne.
/// Přes půlnoc se datum liší nejvýš o den, takže stačí porovnat pořadí dat.
pub fn offset_between(local: (u16, u16, u16), utc: (u16, u16, u16), minute_diff: i32) -> i32 {
    let day = match local.cmp(&utc) {
        std::cmp::Ordering::Greater => 24 * 60,
        std::cmp::Ordering::Less => -24 * 60,
        std::cmp::Ordering::Equal => 0,
    };
    (minute_diff + day).clamp(-14 * 60, 14 * 60)
}

/// Text položky rychlého menu.
pub fn menu_label(block: &Block) -> String {
    format!("Zapsat blok do Hubu ({} min)…", block.minutes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn focusing(minutes: u32, at: u64) -> (AgentState, Coach) {
        let mut st = AgentState::default();
        let mut c = Coach::default();
        begin(&mut st, &mut c, minutes, at);
        (st, c)
    }

    fn run(st: &mut AgentState, c: &mut Coach, process: Option<&str>, from: u64, to: u64) {
        for t in from..=to {
            observe(st, c, process, t);
        }
    }

    #[test]
    fn recognises_distractions_by_process_name() {
        assert_eq!(
            distraction(r"C:\Games\World_of_Tanks\WorldOfTanks.exe"),
            Some("World of Tanks")
        );
        assert_eq!(distraction("Discord.exe"), Some("Discord"));
        assert_eq!(distraction("/usr/bin/steam"), Some("Steam"));
        assert_eq!(distraction("Code.exe"), None);
        assert_eq!(distraction("chrome.exe"), None, "prohlížeč nesoudíme");
        assert_eq!(distraction("steamy-notes.exe"), None);
    }

    #[test]
    fn short_switch_is_fine_then_one_calm_nudge() {
        let (mut st, mut c) = focusing(50, 0);
        run(
            &mut st,
            &mut c,
            Some("Discord.exe"),
            10,
            10 + SETTLE_SECONDS - 1,
        );
        assert!(st.notice.is_none(), "krátké přepnutí nevadí");
        run(&mut st, &mut c, Some("Code.exe"), 60, 70);
        run(
            &mut st,
            &mut c,
            Some("Discord.exe"),
            71,
            71 + SETTLE_SECONDS,
        );
        let n = visible_notice(&st, 71 + SETTLE_SECONDS).expect("připomenutí");
        assert_eq!(n.tone, Tone::Calm);
        assert!(n.text.contains("Discord počká"), "{}", n.text);
    }

    #[test]
    fn nudges_are_rare_and_limited() {
        let (mut st, mut c) = focusing(90, 0);
        let mut count = 0;
        let mut last = String::new();
        for t in 0..90 * 60 {
            observe(&mut st, &mut c, Some("WorldOfTanks.exe"), t);
            if let Some(n) = &st.notice {
                if n.id != last {
                    last = n.id.clone();
                    count += 1;
                }
            }
        }
        assert_eq!(count, MAX_NUDGES);
    }

    #[test]
    fn nothing_without_focus() {
        let mut st = AgentState::default();
        let mut c = Coach::default();
        run(&mut st, &mut c, Some("Discord.exe"), 0, 600);
        assert!(st.notice.is_none());
        assert_eq!(c, Coach::default());
    }

    #[test]
    fn finished_block_is_offered_once_as_a_chat_draft() {
        let (mut st, mut c) = focusing(25, 1_000);
        run(&mut st, &mut c, Some("Discord.exe"), 1_100, 1_100 + 120);
        let end = 1_000 + 25 * 60;
        assert!(!finish_if_due(&mut st, &mut c, end - 1));
        assert!(finish_if_due(&mut st, &mut c, end));
        let b = offer(&st, &c, end + 5).expect("nabídka");
        assert_eq!(b.minutes, 25);
        assert_eq!(b.distracted_minutes, 2);
        let n = st.notice.as_ref().unwrap();
        assert!(n.text.starts_with("Soustředění skončilo (25 min)."));
        assert!(n.text.ends_with("z menu draka."));
        let text = take_draft(&st, &mut c, 60, end + 5).expect("věta");
        assert!(text.starts_with("Zapiš do Hubu můj blok soustředění: dnes "));
        assert!(text.contains("25 min, z toho asi 2 min rušení"), "{text}");
        assert!(text.ends_with("Šlo o: "));
        assert_eq!(c.draft.as_deref(), Some(text.as_str()));
        assert!(offer(&st, &c, end + 6).is_none(), "jen jednou");
        assert!(take_draft(&st, &mut c, 60, end + 6).is_none());
    }

    #[test]
    fn offer_expires_and_hides_during_next_focus() {
        let (mut st, mut c) = focusing(25, 0);
        finish_if_due(&mut st, &mut c, 25 * 60);
        assert!(offer(&st, &c, 25 * 60 + OFFER_SECONDS).is_some());
        assert!(offer(&st, &c, 25 * 60 + OFFER_SECONDS + 1).is_none());
        begin(&mut st, &mut c, 50, 26 * 60);
        assert!(offer(&st, &c, 26 * 60 + 1).is_none());
        assert!(c.block.is_none(), "nový blok začíná načisto");
    }

    #[test]
    fn short_manual_block_is_not_offered() {
        let (mut st, mut c) = focusing(50, 0);
        cancel(&mut st, &mut c, 9 * 60);
        assert!(!crate::focus::active(&st, 9 * 60));
        assert!(offer(&st, &c, 9 * 60 + 1).is_none());
        let (mut st, mut c) = focusing(50, 0);
        cancel(&mut st, &mut c, 20 * 60 + 30);
        assert_eq!(offer(&st, &c, 20 * 60 + 31).map(|b| b.minutes), Some(20));
        assert!(st.notice.is_none(), "ruční konec bez bubliny");
    }

    #[test]
    fn only_coach_bubble_passes_during_focus() {
        let (mut st, mut c) = focusing(50, 0);
        st.notice = Some(Notice::plain(
            "ev:1".into(),
            "termín".into(),
            Tone::Alert,
            5,
            60,
        ));
        assert!(crate::mascot::view(&st, true, false, 6).bubble.is_none());
        run(&mut st, &mut c, Some("steam.exe"), 10, 10 + SETTLE_SECONDS);
        let v = crate::mascot::view(&st, true, false, 10 + SETTLE_SECONDS);
        assert_eq!(
            v.bubble.as_deref(),
            Some("Soustředění ještě 50 min – Steam počká.")
        );
        let later = 10 + SETTLE_SECONDS + NUDGE_SHOW_SECONDS;
        assert!(crate::mascot::view(&st, true, false, later)
            .bubble
            .is_none());
    }

    #[test]
    fn offset_across_midnight() {
        assert_eq!(offset_between((2027, 1, 1), (2027, 1, 1), 60), 60);
        // 00:30 místně = 23:30 UTC předchozího dne
        assert_eq!(
            offset_between((2027, 1, 1), (2026, 12, 31), 30 - 23 * 60 - 30),
            60
        );
        // 23:00 místně (UTC−5) = 04:00 UTC dalšího dne
        assert_eq!(
            offset_between((2027, 3, 1), (2027, 3, 2), 23 * 60 - 4 * 60),
            -5 * 60
        );
    }

    #[test]
    fn clock_uses_local_offset() {
        // 2027-01-01 12:00 UTC
        let noon = 1_798_804_800;
        assert_eq!(clock(noon, 0), "12:00");
        assert_eq!(clock(noon, 60), "13:00");
        assert_eq!(clock(noon + 23 * 3600 + 59 * 60, 60), "12:59");
        assert_eq!(clock(noon, -13 * 60), "23:00");
    }
}
