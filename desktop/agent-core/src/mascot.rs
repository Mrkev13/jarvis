//! MRK-17: postavička Jarvise na ploše – co ukazuje (výraz, bublina, popisek). Čistá logika nad stavem agenta,
//! okno a vykreslení jsou v src-tauri a ui/mascot.*.

use serde::Serialize;

use crate::agent::AgentState;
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
    /// MRK-180: denní doba, únava, nepřítomnost a počítadlo návratů – jen řeč těla, výraz výše má přednost
    pub life: Life,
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

/// Stav postavičky: nejdřív problémy spojení, pak čerstvá událost, pak časovač napájení, pak ranní pozdrav, jinak klid.
pub fn view(state: &AgentState, paired: bool, paused: bool, now_unix: u64) -> MascotView {
    let (mood, bubble, title) = mood_view(state, paired, paused, now_unix);
    MascotView {
        mood,
        bubble,
        title,
        personality: state.personality,
        personality_rev: state.personality_rev,
        life: state.life,
    }
}

fn mood_view(
    state: &AgentState,
    paired: bool,
    paused: bool,
    now_unix: u64,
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
        let when = if secs >= 60 {
            format!("{} min", secs.div_ceil(60))
        } else {
            format!("{secs} s")
        };
        return (
            Mood::Thinking,
            Some(format!("{} za {when}", action.label())),
            "Jarvis – běží časovač napájení".into(),
        );
    }
    if let Some(version) = &state.updating {
        return (
            Mood::Thinking,
            Some(crate::update::installing_label(version)),
            "Jarvis – aktualizace".into(),
        );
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
}
