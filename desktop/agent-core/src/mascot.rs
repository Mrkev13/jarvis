//! MRK-17: postavička Jarvise na ploše – co ukazuje (výraz, bublina, popisek). Čistá logika nad stavem agenta,
//! okno a vykreslení jsou v src-tauri a ui/mascot.*.

use serde::Serialize;

use crate::agent::{AgentState, PowerAction};
use crate::events::Tone;
use crate::life::Life;
use crate::personality::Personality;

/// Jak dlouho po události (příkaz, replay) se ukazuje bublina.
pub const BUBBLE_SECONDS: u64 = 8;
const BUBBLE_MAX: usize = 90;
/// MRK-163: ranní pozdrav je delší a čte se déle než potvrzení příkazu.
pub const GREETING_SECONDS: u64 = 40;
const GREETING_MAX: usize = 150;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mood {
    Idle,
    Thinking,
    Success,
    Warning,
    Error,
    /// pozastaveno – postavička spí (MRK-178)
    Sleep,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MascotView {
    pub mood: Mood,
    /// krátká zpráva nad hlavou (nová událost, časovač napájení)
    pub bubble: Option<String>,
    /// popisek pro najetí myší a čtečku
    pub title: String,
    /// MRK-185: osobnost (jen řeč těla – výraz výše má vždy přednost) a počítadlo změn profilu pro náhled
    pub personality: Personality,
    pub personality_rev: u32,
    /// MRK-191: změna = milník (výročí, počet interakcí) → vzácná reakce draka
    pub milestone_rev: u32,
    /// MRK-180: denní doba, únava, nepřítomnost a počítadlo návratů – jen řeč těla, výraz výše má přednost
    pub life: Life,
    /// MRK-199: klidová barva reaktoru z nastavení (doplňuje agent z configu; tady výchozí)
    pub reactor: String,
    /// MRK-205: režim výkonu z nastavení (doplňuje agent; tady výchozí)
    pub power: String,
    /// MRK-189: zvuky (doplňuje agent z configu a stavu Windows; tady vypnuto)
    pub sound: crate::look::Sound,
    /// MRK-203: tlačítka bubliny („Hotovo“, volby odložení) – jen když bublina právě ukazuje termín z Hubu
    pub actions: Option<crate::events::NoticeActions>,
    /// MRK-215: odznaky za úspěšný minulý týden (agent je vyprázdní, když jsou v nastavení vypnuté)
    pub rewards: Vec<String>,
    /// MRK-214: sezónní doplňky zapnuté (doplňuje agent z configu; tady zapnuto) – který kdy, rozhoduje okno podle data
    pub season: bool,
    /// MRK-243: zvolený doplněk (`auto` / `none` / předmět) a bidýlko (doplňuje agent z configu; tady výchozí)
    pub accessory: String,
    pub perch: String,
}

fn short(text: &str) -> String {
    cut(text, BUBBLE_MAX)
}

fn cut(text: &str, max: usize) -> String {
    let t: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        format!("{t}…")
    } else {
        t
    }
}

/// MRK-181: časovač vypnutí/uspání v posledních sekundách – drak zívne a lehne si.
pub const YAWN_BEFORE: u64 = 30;

/// MRK-181: je bublina volná pro další událost z Hubu? (žádný čerstvý příkaz, časovač, aktualizace, pozdrav ani
/// jiná událost). Ve hře / na celé obrazovce rozhoduje volající – drak je tam schovaný.
pub fn bubble_free(state: &AgentState, now_unix: u64) -> bool {
    let recent = state
        .recent
        .front()
        .is_some_and(|r| now_unix.saturating_sub(r.at_unix) <= BUBBLE_SECONDS);
    let greeting = state
        .greeting
        .as_ref()
        .is_some_and(|(_, at)| now_unix.saturating_sub(*at) <= GREETING_SECONDS);
    let notice = state.notice.as_ref().is_some_and(|n| n.fresh(now_unix));
    // MRK-216: při soustředění bublina volná není – události, milníky i výlety počkají
    !recent
        && state.pending_power.is_none()
        && state.updating.is_none()
        && !greeting
        && !notice
        && !crate::focus::active(state, now_unix)
}

/// Stav postavičky: nejdřív problémy spojení, pak čerstvá událost, pak časovač napájení, pak událost z Hubu,
/// pak ranní pozdrav, jinak klid.
pub fn view(state: &AgentState, paired: bool, paused: bool, now_unix: u64) -> MascotView {
    let mut actions = None;
    let (mood, bubble, title) = mood_view(state, paired, paused, now_unix, &mut actions);
    MascotView {
        actions,
        rewards: state.rewards.clone(),
        season: true,
        accessory: crate::wardrobe::default_accessory(),
        perch: crate::wardrobe::default_perch(),
        sound: crate::look::Sound::default(),
        mood,
        bubble,
        title,
        personality: state.personality,
        personality_rev: state.personality_rev,
        milestone_rev: state.milestone_rev,
        life: state.life,
        reactor: crate::look::default_reactor(),
        power: crate::look::default_power(),
    }
}

fn mood_view(
    state: &AgentState,
    paired: bool,
    paused: bool,
    now_unix: u64,
    actions: &mut Option<crate::events::NoticeActions>,
) -> (Mood, Option<String>, String) {
    if !paired {
        return (
            Mood::Warning,
            None,
            "Jarvis – PC není spárované s Hubem".into(),
        );
    }
    if state.unauthorized {
        return (
            Mood::Warning,
            Some("Hub tohle PC odmítl – spáruj ho znovu.".into()),
            "Jarvis – odvoláno v Hubu".into(),
        );
    }
    // MRK-216: soustředění – jen časovač napájení a „přemýšlí“ nad vlastní zprávou z chatu, jinak klid bez bubliny
    if let Some(f) = state.focus.filter(|f| f.active(now_unix)) {
        if let Some((action, secs)) = state.pending_power {
            return power_view(action, secs);
        }
        let mood = if state.chat_waiting > 0 {
            Mood::Thinking
        } else {
            Mood::Idle
        };
        // kouč: jediná bublina, která při soustředění projde – tiché připomenutí rušivé aplikace
        let nudge = crate::coach::visible_notice(state, now_unix).map(|n| n.text.clone());
        return (
            mood,
            nudge,
            crate::focus::title(f.remaining_minutes(now_unix)),
        );
    }
    let fresh = state
        .recent
        .front()
        .filter(|r| now_unix.saturating_sub(r.at_unix) <= BUBBLE_SECONDS);
    if let Some(r) = fresh {
        let mood = if r.ok { Mood::Success } else { Mood::Error };
        // zpráva je sama o sobě popisná („Spuštěno: World of Tanks“, „Vypnutí za 60 min“); bez zprávy název akce
        let text = if r.message.trim().is_empty() {
            &r.label
        } else {
            &r.message
        };
        return (mood, Some(short(text)), format!("Jarvis – {}", r.label));
    }
    if let Some((action, secs)) = state.pending_power {
        return power_view(action, secs);
    }
    if let Some(version) = &state.updating {
        return (
            Mood::Thinking,
            Some(crate::update::installing_label(version)),
            "Jarvis – aktualizace".into(),
        );
    }
    // MRK-204: zpráva z chatu u draka čeká na odpověď → drak přemýšlí (práci neblokuje, okno chatu je zvlášť)
    if state.chat_waiting > 0 {
        return (
            Mood::Thinking,
            None,
            "Jarvis – přemýšlí nad odpovědí".into(),
        );
    }
    if let Some(n) = state.notice.as_ref().filter(|n| n.fresh(now_unix)) {
        let mood = match n.tone {
            Tone::Joy => Mood::Success,
            Tone::Alert => Mood::Warning,
            Tone::Calm => Mood::Idle,
        };
        actions.clone_from(&n.actions);
        return (mood, Some(short(&n.text)), "Jarvis – z Hubu".into());
    }
    // MRK-204: odpověď v chatu je hotová → krátká radost (bez bubliny, text je v okně chatu)
    if state
        .chat_replied_at
        .is_some_and(|at| now_unix.saturating_sub(at) < crate::chat::REPLY_JOY_SECONDS)
    {
        return (Mood::Success, None, "Jarvis – odpověděl v chatu".into());
    }
    let greeting = state
        .greeting
        .as_ref()
        .filter(|(_, at)| now_unix.saturating_sub(*at) <= GREETING_SECONDS);
    if let Some((text, _)) = greeting {
        return (
            Mood::Success,
            Some(cut(text, GREETING_MAX)),
            "Jarvis – přehled dne".into(),
        );
    }
    if paused {
        return (Mood::Sleep, None, "Jarvis – pozastaveno".into());
    }
    if !state.connected {
        return (Mood::Warning, None, "Jarvis – Hub není dostupný".into());
    }
    (Mood::Idle, None, "Jarvis – připojeno k Hubu".into())
}

fn power_view(action: PowerAction, secs: u64) -> (Mood, Option<String>, String) {
    let when = if secs >= 60 {
        format!("{} min", secs.div_ceil(60))
    } else {
        format!("{secs} s")
    };
    // MRK-181: těsně před vypnutím / uspáním zívne a lehne si (klip usínání), bublina dál odpočítává
    let yawn = secs <= YAWN_BEFORE && matches!(action, PowerAction::Shutdown | PowerAction::Sleep);
    (
        if yawn { Mood::Sleep } else { Mood::Thinking },
        Some(format!("{} za {when}", action.label())),
        "Jarvis – běží časovač napájení".into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{PowerAction, RecentCommand};

    fn connected() -> AgentState {
        AgentState {
            connected: true,
            ..Default::default()
        }
    }

    fn event(ok: bool, at: u64) -> RecentCommand {
        RecentCommand {
            label: "Spustit World of Tanks".into(),
            ok,
            message: "Spuštěno".into(),
            at_unix: at,
        }
    }

    #[test]
    fn calm_when_connected() {
        let v = view(&connected(), true, false, 1000);
        assert_eq!((v.mood, v.bubble), (Mood::Idle, None));
        assert_eq!(v.title, "Jarvis – připojeno k Hubu");
    }

    #[test]
    fn connection_problems_warn() {
        assert_eq!(view(&connected(), false, false, 0).mood, Mood::Warning);
        let revoked = AgentState {
            unauthorized: true,
            ..Default::default()
        };
        assert!(view(&revoked, true, false, 0)
            .bubble
            .unwrap()
            .contains("odmítl"));
        assert_eq!(
            view(&AgentState::default(), true, false, 0).mood,
            Mood::Warning,
            "Hub nedostupný"
        );
        assert_eq!(
            view(&AgentState::default(), true, true, 0).mood,
            Mood::Sleep,
            "pauza není chyba – postavička spí"
        );
    }

    #[test]
    fn fresh_event_shows_bubble_then_fades() {
        let mut st = connected();
        st.recent.push_front(event(true, 1000));
        let v = view(&st, true, false, 1003);
        assert_eq!(v.mood, Mood::Success);
        assert_eq!(v.bubble.as_deref(), Some("Spuštěno"));
        assert_eq!(v.title, "Jarvis – Spustit World of Tanks");
        assert_eq!(
            view(&st, true, false, 1000 + BUBBLE_SECONDS + 1).bubble,
            None
        );
        st.recent.push_front(event(false, 2000));
        assert_eq!(view(&st, true, false, 2001).mood, Mood::Error);
    }

    #[test]
    fn power_timer_and_long_text() {
        let mut st = connected();
        st.pending_power = Some((PowerAction::Shutdown, 3540));
        let v = view(&st, true, false, 0);
        assert_eq!(
            (v.mood, v.bubble.as_deref()),
            (Mood::Thinking, Some("Vypnutí za 59 min"))
        );
        st.pending_power = Some((PowerAction::Lock, 3));
        assert_eq!(
            view(&st, true, false, 0).bubble.as_deref(),
            Some("Zamknutí za 3 s")
        );
        let mut long = connected();
        long.recent.push_front(RecentCommand {
            label: "x".into(),
            ok: true,
            message: "y".repeat(200),
            at_unix: 5,
        });
        assert!(view(&long, true, false, 5).bubble.unwrap().ends_with('…'));
    }

    #[test]
    fn greeting_shows_after_events_and_fades() {
        let mut st = connected();
        st.greeting = Some(("Dobré ráno. Dnes: 08:00 Matika.".into(), 1000));
        let v = view(&st, true, false, 1010);
        assert_eq!(v.mood, Mood::Success);
        assert_eq!(v.bubble.as_deref(), Some("Dobré ráno. Dnes: 08:00 Matika."));
        assert_eq!(
            view(&st, true, false, 1000 + GREETING_SECONDS + 1).bubble,
            None
        );
        // čerstvý příkaz a časovač napájení mají přednost
        st.recent.push_front(event(true, 1005));
        assert_eq!(
            view(&st, true, false, 1006).bubble.as_deref(),
            Some("Spuštěno")
        );
        st.pending_power = Some((PowerAction::Lock, 30));
        assert_eq!(
            view(&st, true, false, 1020).bubble.as_deref(),
            Some("Zamknutí za 30 s")
        );
        // dlouhý pozdrav se zkrátí víc než na 90 znaků
        let mut long = connected();
        long.greeting = Some(("a".repeat(300), 0));
        let b = view(&long, true, false, 0).bubble.unwrap();
        assert!(b.ends_with('…') && b.chars().count() == GREETING_MAX + 1);
    }

    #[test]
    fn personality_rides_along_and_never_changes_the_mood() {
        let mut st = connected();
        st.personality = Personality {
            playfulness: 100,
            sarcasm: 100,
            ..Default::default()
        };
        st.personality_rev = 3;
        let v = view(&st, true, false, 0);
        assert_eq!((v.mood, v.bubble.as_deref()), (Mood::Idle, None));
        assert_eq!((v.personality.playfulness, v.personality_rev), (100, 3));
        // nálada a systémové stavy mají přednost: hravý profil chybu nezlehčí
        st.recent.push_front(event(false, 0));
        assert_eq!(view(&st, true, false, 1).mood, Mood::Error);
        st.connected = false;
        st.recent.clear();
        assert_eq!(view(&st, true, false, 100).mood, Mood::Warning);
        let json = serde_json::to_value(view(&st, true, false, 100)).unwrap();
        assert_eq!(json["personality"]["autonomy"], 85);
        assert_eq!(json["personality_rev"], 3);
    }

    #[test]
    fn update_in_progress_beats_greeting() {
        let mut st = connected();
        st.greeting = Some(("Dobré ráno.".into(), 1000));
        st.updating = Some("0.2.7".into());
        let v = view(&st, true, false, 1001);
        assert_eq!(v.mood, Mood::Thinking);
        assert_eq!(v.bubble.as_deref(), Some("Aktualizuji se na verzi 0.2.7…"));
        assert_eq!(v.title, "Jarvis – aktualizace");
    }

    fn notice(tone: Tone, at: u64) -> crate::events::Notice {
        crate::events::Notice::plain(
            "x".into(),
            "Za 5 min: Schůzka".into(),
            tone,
            at,
            crate::events::SHOW_SECONDS,
        )
    }

    #[test]
    fn chat_makes_dragon_think_then_smile() {
        // MRK-204: během čekání na odpověď přemýšlí, po odpovědi se krátce raduje, pak klid
        let mut st = connected();
        st.chat_waiting = 1;
        let v = view(&st, true, false, 100);
        assert_eq!((v.mood, v.bubble), (Mood::Thinking, None));
        st.chat_waiting = 0;
        st.chat_replied_at = Some(100);
        assert_eq!(view(&st, true, false, 101).mood, Mood::Success);
        let later = 100 + crate::chat::REPLY_JOY_SECONDS;
        assert_eq!(view(&st, true, false, later).mood, Mood::Idle);
        // čerstvý příkaz z Hubu má přednost
        st.chat_waiting = 1;
        st.recent.push_front(event(false, 100));
        assert_eq!(view(&st, true, false, 101).mood, Mood::Error);
    }

    #[test]
    fn buttons_only_while_the_hub_notice_is_on_screen() {
        // MRK-203: tlačítka patří k bublině termínu; čerstvý příkaz nebo časovač ji překryje i s tlačítky
        let mut st = connected();
        let mut n = notice(Tone::Calm, 100);
        n.actions = Some(crate::events::NoticeActions {
            reference: "reminder:5".into(),
            notice: "n".into(),
            done: true,
            snooze: vec![],
        });
        n.hold = crate::events::ACTION_SHOW_SECONDS;
        st.notice = Some(n);
        assert!(view(&st, true, false, 130).actions.is_some_and(|a| a.done));
        assert!(
            view(&st, true, false, 100 + crate::events::ACTION_SHOW_SECONDS)
                .actions
                .is_none()
        );
        st.recent.push_front(event(true, 129));
        assert!(view(&st, true, false, 130).actions.is_none());
        assert!(view(&connected(), true, false, 130).actions.is_none());
    }

    #[test]
    fn hub_notice_shows_with_tone_then_fades() {
        let mut st = connected();
        st.notice = Some(notice(Tone::Alert, 100));
        let v = view(&st, true, false, 105);
        assert_eq!(
            (v.mood, v.bubble.as_deref()),
            (Mood::Warning, Some("Za 5 min: Schůzka"))
        );
        assert!(!bubble_free(&st, 105), "bublina je obsazená");
        st.notice = Some(notice(Tone::Joy, 100));
        assert_eq!(view(&st, true, false, 101).mood, Mood::Success);
        st.notice = Some(notice(Tone::Calm, 100));
        assert_eq!(view(&st, true, false, 101).mood, Mood::Idle);
        let later = 100 + crate::events::SHOW_SECONDS;
        assert_eq!(view(&st, true, false, later).bubble, None);
        assert!(bubble_free(&st, later));
        // čerstvý příkaz má přednost a zároveň blokuje další událost
        st.notice = Some(notice(Tone::Calm, 100));
        st.recent.push_front(event(true, 100));
        assert_eq!(
            view(&st, true, false, 101).bubble.as_deref(),
            Some("Spuštěno")
        );
        assert!(!bubble_free(&st, 101));
    }

    #[test]
    fn bubble_busy_with_timer_update_or_greeting() {
        let mut st = connected();
        assert!(bubble_free(&st, 0));
        st.greeting = Some(("Dobré ráno".into(), 0));
        assert!(!bubble_free(&st, GREETING_SECONDS));
        assert!(bubble_free(&st, GREETING_SECONDS + 1));
        st.pending_power = Some((PowerAction::Lock, 60));
        assert!(!bubble_free(&st, 1000));
        st.pending_power = None;
        st.updating = Some("0.2.0".into());
        assert!(!bubble_free(&st, 1000));
    }

    #[test]
    fn yawns_right_before_shutdown_or_sleep() {
        let mut st = connected();
        st.pending_power = Some((PowerAction::Shutdown, YAWN_BEFORE + 1));
        assert_eq!(view(&st, true, false, 0).mood, Mood::Thinking);
        st.pending_power = Some((PowerAction::Shutdown, YAWN_BEFORE));
        let v = view(&st, true, false, 0);
        assert_eq!(
            (v.mood, v.bubble.as_deref()),
            (Mood::Sleep, Some("Vypnutí za 30 s"))
        );
        st.pending_power = Some((PowerAction::Sleep, 5));
        assert_eq!(view(&st, true, false, 0).mood, Mood::Sleep);
        st.pending_power = Some((PowerAction::Lock, 5));
        assert_eq!(
            view(&st, true, false, 0).mood,
            Mood::Thinking,
            "zamknutí není spánek"
        );
    }

    #[test]
    fn focus_keeps_quiet_but_shows_power_timer() {
        let mut st = connected();
        st.recent.push_front(event(true, 100));
        crate::focus::begin(&mut st, 25, 100);
        let v = view(&st, true, false, 100);
        assert_eq!(
            (v.mood, v.bubble),
            (Mood::Idle, None),
            "čerstvý příkaz bez bubliny"
        );
        assert_eq!(v.title, "Jarvis – soustředění, zbývá 25 min");
        assert!(!bubble_free(&st, 1000), "události a výlety počkají");
        st.chat_waiting = 1;
        assert_eq!(view(&st, true, false, 1000).mood, Mood::Thinking);
        st.pending_power = Some((PowerAction::Shutdown, 120));
        assert_eq!(
            view(&st, true, false, 1000).bubble.as_deref(),
            Some("Vypnutí za 2 min"),
            "časovač vypnutí musí být vidět"
        );
        st.pending_power = None;
        st.chat_waiting = 0;
        assert!(crate::focus::finish_if_due(&mut st, 100 + 25 * 60));
        let v = view(&st, true, false, 100 + 25 * 60);
        assert!(v.bubble.unwrap().starts_with("Soustředění skončilo"));
    }
}
