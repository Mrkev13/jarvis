//! MRK-244: malé okno s časovačem u draka. Stopky a odpočet běží v agentovi (ne v okně), takže jdou dál i se
//! schovaným drakem nebo zavřeným oknem. Časovač směny je jen pohled na stav Hubu (`/device/agent/work-timer`,
//! MRK-240): agent nic nepočítá ani neukládá sám, jen předá start / pauzu / pokračování.
//!
//! Konec odpočtu drak ohlásí bublinou jednou, a to až když je bublina volná a Windows nechce ticho (Nerušit,
//! celá obrazovka). Do té doby hlášení počká; okno časovače ukazuje „doběhl“ hned.

use serde::Serialize;

use crate::client::ApiError;
use crate::events::{Notice, Tone};

/// Nejdelší odpočet (24 h) – delší hodnotu okno nepošle a agent ji odmítne.
pub const MAX_COUNTDOWN_SECONDS: u64 = 24 * 3600;
/// Jak dlouho drží bublina „odpočet doběhl“ (s).
pub const DONE_HOLD_SECONDS: u64 = 30;

/// Stopky: naměřený čas = uložené `acc_ms` + běžící úsek od `since_ms`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Stopwatch {
    since_ms: Option<u64>,
    acc_ms: u64,
}

impl Stopwatch {
    pub fn running(&self) -> bool {
        self.since_ms.is_some()
    }
    pub fn elapsed_ms(&self, now_ms: u64) -> u64 {
        self.acc_ms + self.since_ms.map_or(0, |s| now_ms.saturating_sub(s))
    }
    pub fn start(&mut self, now_ms: u64) {
        if self.since_ms.is_none() {
            self.since_ms = Some(now_ms);
        }
    }
    pub fn pause(&mut self, now_ms: u64) {
        if let Some(s) = self.since_ms.take() {
            self.acc_ms += now_ms.saturating_sub(s);
        }
    }
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// Odpočet: běží do `ends_ms`, v pauze drží zbývající `left_ms`. `due` = doběhl a ještě se neohlásil.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Countdown {
    total_ms: u64,
    left_ms: u64,
    ends_ms: Option<u64>,
    due: bool,
    done: bool,
}

impl Countdown {
    pub fn running(&self) -> bool {
        self.ends_ms.is_some()
    }
    pub fn left_ms(&self, now_ms: u64) -> u64 {
        self.ends_ms
            .map_or(self.left_ms, |e| e.saturating_sub(now_ms))
    }
    /// Nový odpočet (zastavený); 0 nebo víc než 24 h = chyba.
    pub fn set(&mut self, seconds: u64) -> Result<(), String> {
        if seconds == 0 || seconds > MAX_COUNTDOWN_SECONDS {
            return Err("Odpočet může být 1 s až 24 h.".into());
        }
        *self = Countdown {
            total_ms: seconds * 1000,
            left_ms: seconds * 1000,
            ..Default::default()
        };
        Ok(())
    }
    pub fn start(&mut self, now_ms: u64) -> Result<(), String> {
        if self.ends_ms.is_some() {
            return Ok(());
        }
        if self.left_ms == 0 {
            return Err("Nejdřív nastav, kolik odpočítat.".into());
        }
        self.ends_ms = Some(now_ms + self.left_ms);
        self.done = false;
        self.due = false;
        Ok(())
    }
    pub fn pause(&mut self, now_ms: u64) {
        if let Some(e) = self.ends_ms.take() {
            self.left_ms = e.saturating_sub(now_ms);
        }
    }
    /// Zpět na nastavenou délku (zastavený); zruší i neohlášený konec.
    pub fn reset(&mut self) {
        let total = self.total_ms;
        *self = Countdown {
            total_ms: total,
            left_ms: total,
            ..Default::default()
        };
    }
    /// Každou sekundu: doběhl-li právě teď, zastaví se a čeká na ohlášení. Vrací true jen v tu jednu chvíli.
    pub fn tick(&mut self, now_ms: u64) -> bool {
        match self.ends_ms {
            Some(e) if now_ms >= e => {
                self.ends_ms = None;
                self.left_ms = 0;
                self.done = true;
                self.due = true;
                true
            }
            _ => false,
        }
    }
    /// Doběhl a ještě se neohlásil.
    pub fn due(&self) -> bool {
        self.due
    }
    /// Ohlášení konce právě jednou: jen když drak smí mluvit (`free`) a Windows nechce ticho (`quiet`).
    pub fn announce(&mut self, free: bool, quiet: bool, now_unix: u64) -> Option<Notice> {
        if !self.due || !free || quiet {
            return None;
        }
        self.due = false;
        Some(Notice::plain(
            format!("minitimer:{now_unix}"),
            format!("Odpočet {} doběhl.", duration_text(self.total_ms / 1000)),
            Tone::Joy,
            now_unix,
            DONE_HOLD_SECONDS,
        ))
    }
}

/// „25 min“, „1 h 30 min“, „45 s“ – krátce do bubliny.
pub fn duration_text(seconds: u64) -> String {
    let (h, m, s) = (seconds / 3600, seconds % 3600 / 60, seconds % 60);
    match (h, m, s) {
        (0, 0, s) => format!("{s} s"),
        (0, m, 0) => format!("{m} min"),
        (0, m, s) => format!("{m} min {s} s"),
        (h, 0, _) => format!("{h} h"),
        (h, m, _) => format!("{h} h {m} min"),
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MiniTimers {
    pub stopwatch: Stopwatch,
    pub countdown: Countdown,
}

/// Stav pro okno časovače (časy v ms, okno si je jen zobrazí a mezi dotazy dopočítá).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TimersView {
    pub stopwatch_ms: u64,
    pub stopwatch_running: bool,
    pub countdown_total_ms: u64,
    pub countdown_left_ms: u64,
    pub countdown_running: bool,
    pub countdown_done: bool,
}

impl MiniTimers {
    pub fn view(&self, now_ms: u64) -> TimersView {
        TimersView {
            stopwatch_ms: self.stopwatch.elapsed_ms(now_ms),
            stopwatch_running: self.stopwatch.running(),
            countdown_total_ms: self.countdown.total_ms,
            countdown_left_ms: self.countdown.left_ms(now_ms),
            countdown_running: self.countdown.running(),
            countdown_done: self.countdown.done,
        }
    }

    /// Akce z okna: `kind` = stopwatch | countdown, `action` = start | pause | reset | set (jen odpočet, `seconds`).
    pub fn apply(
        &mut self,
        kind: &str,
        action: &str,
        seconds: Option<u64>,
        now_ms: u64,
    ) -> Result<(), String> {
        match (kind, action) {
            ("stopwatch", "start") => self.stopwatch.start(now_ms),
            ("stopwatch", "pause") => self.stopwatch.pause(now_ms),
            ("stopwatch", "reset") => self.stopwatch.reset(),
            ("countdown", "set") => return self.countdown.set(seconds.unwrap_or(0)),
            ("countdown", "start") => return self.countdown.start(now_ms),
            ("countdown", "pause") => self.countdown.pause(now_ms),
            ("countdown", "reset") => self.countdown.reset(),
            _ => return Err("Neznámá akce časovače.".into()),
        }
        Ok(())
    }
}

/// Časovač směny v Hubu (MRK-240) – jen čtení stavu a start / pauza / pokračování. Ukončení směny (projekt, sazba,
/// popis) a zahození zůstávají v Hubu, kde je formulář s náhledem.
pub trait WorkTimerApi {
    fn work_timer(&self) -> Result<serde_json::Value, ApiError>;
    fn work_timer_command(&self, action: &str) -> Result<serde_json::Value, ApiError>;
}

pub const WORK_ACTIONS: [&str; 3] = ["start", "pause", "resume"];

pub fn work_action_allowed(action: &str) -> bool {
    WORK_ACTIONS.contains(&action)
}

/// Chyba časovače směny česky pro okno. Český důvod z Hubu (404 vypnutý modul, 409 už běží / neběží) se ukáže;
/// síť a 5xx jsou neurčité – zápis mohl proběhnout, okno proto jen obnoví stav a nic neopakuje samo.
pub fn work_timer_error(err: &ApiError) -> String {
    match err {
        ApiError::Unauthorized(_) => "Hub mě odmítl – PC je potřeba znovu spárovat.".into(),
        ApiError::Http(code, detail)
            if (400..500).contains(code) && !detail.is_empty() && !detail.starts_with('{') =>
        {
            detail.clone()
        }
        ApiError::Http(code, _) if (400..500).contains(code) => "Hub to odmítl.".into(),
        ApiError::Network(_) | ApiError::Http(..) => {
            "Hub teď neodpověděl – stav časovače se obnoví sám, nic neopakuj.".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopwatch_counts_only_running_time() {
        let mut s = Stopwatch::default();
        s.start(1_000);
        s.start(2_000); // druhý start nic nemění
        assert_eq!(s.elapsed_ms(4_000), 3_000);
        s.pause(4_000);
        assert_eq!(s.elapsed_ms(60_000), 3_000, "v pauze stojí");
        s.start(10_000);
        assert_eq!(s.elapsed_ms(11_500), 4_500);
        s.reset();
        assert_eq!((s.elapsed_ms(20_000), s.running()), (0, false));
    }

    #[test]
    fn countdown_runs_pauses_and_finishes_once() {
        let mut c = Countdown::default();
        assert!(c.start(0).is_err(), "bez nastavení nejde spustit");
        assert!(c.set(0).is_err() && c.set(MAX_COUNTDOWN_SECONDS + 1).is_err());
        c.set(90).unwrap();
        c.start(1_000).unwrap();
        assert_eq!(c.left_ms(31_000), 60_000);
        c.pause(31_000);
        assert_eq!(c.left_ms(500_000), 60_000, "pauza drží zbytek");
        c.start(100_000).unwrap();
        assert!(!c.tick(159_999));
        assert!(c.tick(160_000), "doběhne přesně po zbytku");
        assert!(!c.tick(161_000), "konec se hlásí jen jednou");
        assert_eq!((c.left_ms(200_000), c.running(), c.done), (0, false, true));
    }

    #[test]
    fn countdown_keeps_running_without_window_and_announces_once_when_free() {
        // okno ani drak nic nevolají: rozhoduje jen čas agenta
        let mut c = Countdown::default();
        c.set(60).unwrap();
        c.start(0).unwrap();
        assert!(c.tick(3_600_000), "i po hodině bez okna je doběhlý");
        assert!(c.due());
        assert!(
            c.announce(false, false, 10).is_none(),
            "bublina obsazená → počká"
        );
        assert!(
            c.announce(true, true, 11).is_none(),
            "Nerušit / celá obrazovka → počká"
        );
        let n = c.announce(true, false, 12).expect("volno → ohlásí");
        assert_eq!(n.text, "Odpočet 1 min doběhl.");
        assert_eq!((n.tone, n.hold), (Tone::Joy, DONE_HOLD_SECONDS));
        assert!(
            c.announce(true, false, 13).is_none(),
            "ohlásí se právě jednou"
        );
        assert!(!c.due());
    }

    #[test]
    fn reset_cancels_pending_announcement() {
        let mut c = Countdown::default();
        c.set(5).unwrap();
        c.start(0).unwrap();
        c.tick(5_000);
        c.reset();
        assert!(c.announce(true, false, 1).is_none());
        assert_eq!((c.left_ms(9_999), c.done), (5_000, false));
    }

    #[test]
    fn apply_actions_and_view() {
        let mut t = MiniTimers::default();
        t.apply("countdown", "set", Some(1500), 0).unwrap();
        t.apply("countdown", "start", None, 0).unwrap();
        t.apply("stopwatch", "start", None, 0).unwrap();
        let v = t.view(60_000);
        assert_eq!(
            (v.stopwatch_ms, v.countdown_left_ms, v.countdown_total_ms),
            (60_000, 1_440_000, 1_500_000)
        );
        assert!(v.stopwatch_running && v.countdown_running && !v.countdown_done);
        assert!(t.apply("countdown", "set", None, 0).is_err());
        assert!(t.apply("alarm", "start", None, 0).is_err());
    }

    #[test]
    fn duration_texts() {
        assert_eq!(duration_text(45), "45 s");
        assert_eq!(duration_text(25 * 60), "25 min");
        assert_eq!(duration_text(90), "1 min 30 s");
        assert_eq!(duration_text(3600), "1 h");
        assert_eq!(duration_text(5400), "1 h 30 min");
    }

    #[test]
    fn work_actions_and_errors() {
        assert!(work_action_allowed("start") && work_action_allowed("resume"));
        assert!(!work_action_allowed("finish") && !work_action_allowed("discard"));
        assert_eq!(
            work_timer_error(&ApiError::Http(404, "Modul Práce je vypnutý.".into())),
            "Modul Práce je vypnutý."
        );
        assert_eq!(
            work_timer_error(&ApiError::Http(422, "{\"detail\":[]}".into())),
            "Hub to odmítl."
        );
        assert!(work_timer_error(&ApiError::Network("timeout".into())).contains("nic neopakuj"));
        assert!(
            work_timer_error(&ApiError::Http(502, "Bad gateway".into())).contains("nic neopakuj")
        );
    }
}
