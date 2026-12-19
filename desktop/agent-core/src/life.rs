//! MRK-180: drak žije s PC – návrat k PC, denní doba a únava. Čistá logika nad tím, co agent ví sám (nečinnost
//! vstupu, zamčení, místní hodina PC); okno a Windows API jsou v src-tauri. Drak dostane jen výsledek v
//! `mascot_state` (`MascotView::life`), žádná nová data z Hubu.

use serde::Serialize;

/// Bez vstupu tak dlouho (nebo zamčeno) = uživatel je pryč.
pub const AWAY_AFTER: u64 = 10 * 60;
/// Pauza aspoň takhle dlouhá drakovi „odpočine“ – únava se počítá znovu od nuly.
pub const REST_RESETS: u64 = 15 * 60;
/// Jak dlouho po návratu je drak ve stavu „vítá tě“ (UI si reakci přehraje jednou podle `return_rev`).
pub const WELCOME_SECONDS: u64 = 20;
/// Únava: první hodinu žádná, pak roste až do 100 po 5 hodinách bez pauzy.
pub const FRESH_FOR: u64 = 60 * 60;
pub const TIRED_AFTER: u64 = 5 * 60 * 60;

/// Denní doba podle místního času PC (uživatel je v Europe/Prague a PC má stejné hodiny).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Daypart {
    /// 5:00–10:00 – protahuje se
    Morning,
    /// 10:00–18:00
    Day,
    /// 18:00–23:00 – víc zívá
    Evening,
    /// 23:00–5:00 – ospalý, reaktor svítí méně
    Night,
}

impl Daypart {
    pub fn from_hour(hour: u8) -> Self {
        match hour {
            5..=9 => Daypart::Morning,
            10..=17 => Daypart::Day,
            18..=22 => Daypart::Evening,
            _ => Daypart::Night,
        }
    }
}

/// Co drak ví o životě kolem PC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Life {
    pub daypart: Daypart,
    /// 0–100: jak dlouho uživatel pracuje bez pauzy
    pub fatigue: u8,
    /// uživatel je pryč (zamčeno nebo dlouho bez vstupu)
    pub away: bool,
    /// počítadlo návratů – UI po změně jednou přivítá (zvedne hlavu, zamává křídlem)
    pub return_rev: u32,
}

impl Default for Life {
    fn default() -> Self {
        Life {
            daypart: Daypart::Day,
            fatigue: 0,
            away: false,
            return_rev: 0,
        }
    }
}

/// Sleduje přítomnost u PC. `tick` se volá pravidelně (každou sekundu) s aktuální nečinností a zamčením.
#[derive(Debug, Default)]
pub struct Presence {
    /// od kdy je uživatel pryč (unix s)
    away_since: Option<u64>,
    /// začátek současného úseku práce bez pauzy (unix s); None = ještě nezačal
    active_since: Option<u64>,
    return_rev: u32,
}

/// Výsledek jednoho kroku: vrátil se po nepřítomnosti právě teď?
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Same,
    WentAway,
    Returned,
}

impl Presence {
    /// `idle_secs` = jak dlouho není vstup z klávesnice/myši, `locked` = zamčená relace.
    pub fn tick(&mut self, now: u64, idle_secs: u64, locked: bool) -> Step {
        let away = locked || idle_secs >= AWAY_AFTER;
        match (away, self.away_since) {
            (true, None) => {
                // pryč už od posledního vstupu (u zamčení od teď – nečinnost tam nemusí odpovídat)
                let since = if locked {
                    now.saturating_sub(idle_secs.min(AWAY_AFTER))
                } else {
                    now.saturating_sub(idle_secs)
                };
                self.away_since = Some(since);
                Step::WentAway
            }
            (false, Some(since)) => {
                self.away_since = None;
                if now.saturating_sub(since) >= REST_RESETS || self.active_since.is_none() {
                    self.active_since = Some(now);
                }
                self.return_rev = self.return_rev.wrapping_add(1);
                Step::Returned
            }
            (false, None) => {
                if self.active_since.is_none() {
                    self.active_since = Some(now.saturating_sub(idle_secs));
                }
                Step::Same
            }
            (true, Some(_)) => Step::Same,
        }
    }

    pub fn life(&self, now: u64, local_hour: Option<u8>) -> Life {
        let worked = match (self.away_since, self.active_since) {
            (None, Some(start)) => now.saturating_sub(start),
            (Some(away), Some(start)) => away.saturating_sub(start),
            _ => 0,
        };
        let fatigue = if worked <= FRESH_FOR {
            0
        } else {
            (((worked - FRESH_FOR).min(TIRED_AFTER - FRESH_FOR) * 100) / (TIRED_AFTER - FRESH_FOR))
                as u8
        };
        Life {
            daypart: local_hour.map(Daypart::from_hour).unwrap_or(Daypart::Day),
            fatigue,
            away: self.away_since.is_some(),
            return_rev: self.return_rev,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dayparts_by_local_hour() {
        let parts: Vec<Daypart> = [0u8, 4, 5, 9, 10, 17, 18, 22, 23]
            .iter()
            .map(|h| Daypart::from_hour(*h))
            .collect();
        use Daypart::*;
        assert_eq!(
            parts,
            [Night, Night, Morning, Morning, Day, Day, Evening, Evening, Night]
        );
        let p = Presence::default();
        assert_eq!(
            p.life(0, None).daypart,
            Day,
            "bez hodin den (žádná ospalost)"
        );
    }

    #[test]
    fn short_idle_is_not_away() {
        let mut p = Presence::default();
        assert_eq!(p.tick(1000, 0, false), Step::Same);
        assert_eq!(p.tick(1000 + 300, AWAY_AFTER - 1, false), Step::Same);
        assert!(!p.life(1300, None).away);
        assert_eq!(p.life(1300, None).return_rev, 0);
    }

    #[test]
    fn idle_or_lock_then_return_counts_once() {
        let mut p = Presence::default();
        p.tick(0, 0, false);
        assert_eq!(p.tick(2000, AWAY_AFTER, false), Step::WentAway);
        assert!(p.life(2000, None).away);
        assert_eq!(p.tick(2100, AWAY_AFTER + 100, false), Step::Same);
        assert_eq!(p.tick(2200, 0, false), Step::Returned);
        let l = p.life(2200, None);
        assert!(!l.away);
        assert_eq!(l.return_rev, 1);
        assert_eq!(p.tick(2201, 1, false), Step::Same, "návrat jen jednou");

        // zamčení se počítá hned, i bez dlouhé nečinnosti
        assert_eq!(p.tick(3000, 5, true), Step::WentAway);
        assert_eq!(p.tick(3060, 0, false), Step::Returned);
        assert_eq!(p.life(3060, None).return_rev, 2);
    }

    #[test]
    fn fatigue_grows_with_work_and_resets_after_a_break() {
        let mut p = Presence::default();
        p.tick(0, 0, false);
        assert_eq!(p.life(FRESH_FOR, None).fatigue, 0, "první hodina svěží");
        let mid = FRESH_FOR + (TIRED_AFTER - FRESH_FOR) / 2;
        p.tick(mid, 0, false);
        assert_eq!(p.life(mid, None).fatigue, 50);
        p.tick(TIRED_AFTER * 2, 0, false);
        assert_eq!(p.life(TIRED_AFTER * 2, None).fatigue, 100, "strop");

        // krátká pauza (zamčení na 5 min) únavu nesmaže
        let t = TIRED_AFTER * 2;
        p.tick(t + 1, 0, true);
        p.tick(t + 300, 0, false);
        assert_eq!(p.life(t + 300, None).fatigue, 100);
        // pauza 15+ min ano
        p.tick(t + 400, 0, true);
        p.tick(t + 400 + REST_RESETS, 0, false);
        assert_eq!(p.life(t + 400 + REST_RESETS, None).fatigue, 0);
    }

    #[test]
    fn fatigue_freezes_while_away() {
        let mut p = Presence::default();
        p.tick(0, 0, false);
        let t = TIRED_AFTER;
        p.tick(t, AWAY_AFTER, false); // odešel před 10 min
        let while_away = p.life(t + 3600, None).fatigue;
        assert_eq!(
            while_away,
            p.life(t, None).fatigue,
            "nepřítomnost únavu nezvyšuje"
        );
        assert!(while_away < 100);
    }

    #[test]
    fn serializes_for_the_ui() {
        let mut p = Presence::default();
        p.tick(0, 0, false);
        let json = serde_json::to_value(p.life(0, Some(23))).unwrap();
        assert_eq!(json["daypart"], "night");
        assert_eq!(json["fatigue"], 0);
        assert_eq!(json["away"], false);
        assert_eq!(json["return_rev"], 0);
    }
}
