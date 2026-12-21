//! MRK-216: režim soustředění. Uživatel ho zapne z menu draka na zvolenou dobu. Drak se vrátí na bidýlko,
//! sám nevyráží, nedává bubliny ani zvuky a jen hlídá čas. Po skončení řekne jednou nenápadnou bublinou, že je
//! konec. Stav drží jen paměť agenta: restart režim ukončí (bez bubliny).
//!
//! Co dál pustí přes bublinu: běžící časovač vypnutí/uspání (PC se za chvíli vypne – to musí být vidět)
//! a „přemýšlí“ nad zprávou, kterou uživatel sám poslal z chatu u draka. Události z Hubu, milníky a ranní pozdrav
//! počkají a ukážou se po skončení (Hub je posílá, dokud platí).

use serde::Serialize;

use crate::agent::AgentState;
use crate::events::{Notice, Tone};

/// Nabízené délky (min) v menu draka.
pub const DURATIONS: [u32; 3] = [25, 50, 90];
/// Bublina na konci drží krátce – nenápadně.
pub const END_SHOW_SECONDS: u64 = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Focus {
    /// konec (unix s)
    pub until: u64,
    pub minutes: u32,
}

impl Focus {
    pub fn start(minutes: u32, now_unix: u64) -> Self {
        Focus {
            until: now_unix + u64::from(minutes) * 60,
            minutes,
        }
    }

    pub fn active(&self, now_unix: u64) -> bool {
        now_unix < self.until
    }

    /// Zbývající celé minuty (zaokrouhleno nahoru, ať poslední minuta neukazuje „0 min“).
    pub fn remaining_minutes(&self, now_unix: u64) -> u64 {
        self.until.saturating_sub(now_unix).div_ceil(60)
    }
}

/// Běží teď soustředění?
pub fn active(state: &AgentState, now_unix: u64) -> bool {
    state.focus.is_some_and(|f| f.active(now_unix))
}

/// Zapnout (nebo přenastavit) soustředění. Bublina, která právě visí, zmizí – soustředění začíná v klidu.
pub fn begin(state: &mut AgentState, minutes: u32, now_unix: u64) {
    state.focus = Some(Focus::start(minutes, now_unix));
    state.notice = None;
    state.greeting = None;
}

/// Ručně ukončit. Bez bubliny – uživatel to ví.
pub fn cancel(state: &mut AgentState) {
    state.focus = None;
}

/// Volá se pravidelně: když doba uplynula, režim skončí a drak to jednou řekne. Vrací `true`, když právě skončil.
pub fn finish_if_due(state: &mut AgentState, now_unix: u64) -> bool {
    let Some(f) = state.focus.filter(|f| !f.active(now_unix)) else {
        return false;
    };
    state.focus = None;
    state.notice = Some(Notice::plain(
        format!("focus-end:{}", f.until),
        end_text(f.minutes),
        Tone::Calm,
        now_unix,
        END_SHOW_SECONDS,
    ));
    true
}

pub fn end_text(minutes: u32) -> String {
    format!("Soustředění skončilo ({minutes} min). Dej si chvilku pauzu.")
}

/// Popisek postavičky (najetí myší, čtečka) během soustředění.
pub fn title(remaining_minutes: u64) -> String {
    format!("Jarvis – soustředění, zbývá {remaining_minutes} min")
}

/// Text položky menu.
pub fn menu_label(minutes: u32) -> String {
    format!("Soustředit se {minutes} min")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_for_the_chosen_time_and_counts_down() {
        let f = Focus::start(25, 1_000);
        assert!(f.active(1_000));
        assert!(f.active(1_000 + 25 * 60 - 1));
        assert!(!f.active(1_000 + 25 * 60));
        assert_eq!(f.remaining_minutes(1_000), 25);
        assert_eq!(f.remaining_minutes(1_000 + 60), 24);
        assert_eq!(
            f.remaining_minutes(1_000 + 25 * 60 - 1),
            1,
            "poslední minuta není 0"
        );
    }

    #[test]
    fn begin_clears_the_current_bubble() {
        let mut st = AgentState {
            notice: Some(Notice::plain(
                "x".into(),
                "termín".into(),
                Tone::Alert,
                10,
                20,
            )),
            greeting: Some(("dobré ráno".into(), 10)),
            ..Default::default()
        };
        begin(&mut st, 50, 12);
        assert!(active(&st, 12));
        assert!(st.notice.is_none() && st.greeting.is_none());
    }

    #[test]
    fn ends_once_with_a_calm_bubble() {
        let mut st = AgentState::default();
        begin(&mut st, 25, 0);
        assert!(!finish_if_due(&mut st, 25 * 60 - 1));
        assert!(st.notice.is_none());
        assert!(finish_if_due(&mut st, 25 * 60));
        let n = st.notice.clone().expect("bublina na konci");
        assert_eq!(n.tone, Tone::Calm);
        assert!(n.text.contains("25 min"));
        assert!(!active(&st, 25 * 60));
        assert!(!finish_if_due(&mut st, 25 * 60 + 5), "jen jednou");
    }

    #[test]
    fn manual_cancel_has_no_bubble() {
        let mut st = AgentState::default();
        begin(&mut st, 90, 0);
        cancel(&mut st);
        assert!(!active(&st, 1));
        assert!(!finish_if_due(&mut st, 90 * 60));
        assert!(st.notice.is_none());
    }
}
