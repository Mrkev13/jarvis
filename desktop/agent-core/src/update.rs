//! MRK-174: automatické aktualizace aplikace – kdy se ptát a kdy instalovat (čistá logika, bez sítě a Tauri).
//!
//! Stahování a ověření podpisu dělá `tauri-plugin-updater` (veřejný klíč je zabudovaný v aplikaci, instalátor
//! bez platného podpisu se nenainstaluje). Tady je jen rozhodnutí: první kontrola chvíli po startu, pak každých
//! 6 hodin, po chybě za hodinu. Instaluje se jen, když nikdo nehraje (celá obrazovka) a neběží časovač napájení –
//! instalace aplikaci na pár sekund zavře a znovu spustí.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::agent::PowerTimer;

pub const FIRST_CHECK_AFTER: Duration = Duration::from_secs(2 * 60);
pub const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
pub const RETRY_AFTER: Duration = Duration::from_secs(60 * 60);
/// když je PC zrovna „zaneprázdněné“, zkusí instalaci znovu za chvíli (nová verze už je známá)
pub const BUSY_RETRY: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Busy {
    /// hra nebo cokoli přes celou obrazovku
    Fullscreen,
    /// běží časovač vypnutí / uspání – restart aplikace by ho zrušil
    PowerTimer,
}

/// Co bránilo instalaci (nic = jde instalovat).
pub fn busy(fullscreen: bool, power_timer: bool) -> Option<Busy> {
    if fullscreen {
        Some(Busy::Fullscreen)
    } else if power_timer {
        Some(Busy::PowerTimer)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckOutcome {
    /// žádná novější verze
    UpToDate,
    /// novější verze je, ale PC je zaneprázdněné – zkusit brzy znovu
    Deferred,
    /// síť, podpis, chybějící soubor…
    Failed,
}

/// Plán kontrol. `next` = kdy se příště zeptat; mezitím se nic neděje.
#[derive(Debug, Clone)]
pub struct UpdateSchedule {
    next: Instant,
}

impl UpdateSchedule {
    pub fn new(started: Instant) -> Self {
        Self {
            next: started + FIRST_CHECK_AFTER,
        }
    }

    pub fn due(&self, now: Instant) -> bool {
        now >= self.next
    }

    pub fn done(&mut self, now: Instant, outcome: CheckOutcome) {
        self.next = now
            + match outcome {
                CheckOutcome::UpToDate => CHECK_EVERY,
                CheckOutcome::Deferred => BUSY_RETRY,
                CheckOutcome::Failed => RETRY_AFTER,
            };
    }
}

/// Výsledek pokusu o instalaci už stažené verze.
#[derive(Debug, PartialEq, Eq)]
pub enum InstallGate<E> {
    /// PC je mezitím zaneprázdněné (během stahování se spustila hra nebo časovač) – neinstalovat
    Busy(Busy),
    /// instalace proběhla (úspěch = aplikace se restartuje, sem se už nevrátí) nebo selhala
    Ran(Result<(), E>),
}

/// Poslední kontrola těsně před instalací – stahování trvá a mezitím se stav může změnit. Zámek skutečného
/// časovače napájení drží po celou dobu `install`, takže mezi kontrolou a restartem nový časovač nevznikne:
/// příkaz napájení počká na zámku (po restartu ho Hub vidí jako nevyzvednutý a propadne, nikdy se neztratí potichu
/// naplánovaný). `install` nesmí sám zamykat časovač.
pub fn install_when_idle<E>(
    timer: &Mutex<PowerTimer>,
    fullscreen: impl FnOnce() -> bool,
    install: impl FnOnce() -> Result<(), E>,
) -> InstallGate<E> {
    let guard = timer.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(b) = busy(fullscreen(), guard.pending().is_some()) {
        return InstallGate::Busy(b);
    }
    let res = install();
    drop(guard);
    InstallGate::Ran(res)
}

/// Text bubliny postavičky během instalace.
pub fn installing_label(version: &str) -> String {
    format!("Aktualizuji se na verzi {version}…")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::PowerAction;

    #[test]
    fn install_refused_when_timer_appeared_during_download() {
        let timer = Mutex::new(PowerTimer::default());
        // „stahování“: mezitím uživatel zadá vypnutí za 30 min
        timer.lock().unwrap().set(
            PowerAction::Shutdown,
            Instant::now() + Duration::from_secs(1800),
        );
        let mut installed = false;
        let gate = install_when_idle(
            &timer,
            || false,
            || -> Result<(), ()> {
                installed = true;
                Ok(())
            },
        );
        assert_eq!(gate, InstallGate::Busy(Busy::PowerTimer));
        assert!(!installed);
        assert!(timer.lock().unwrap().pending().is_some(), "časovač zůstal");
    }

    #[test]
    fn install_refused_when_game_started_during_download() {
        let timer = Mutex::new(PowerTimer::default());
        let gate = install_when_idle(
            &timer,
            || true,
            || -> Result<(), ()> { panic!("nesmí instalovat") },
        );
        assert_eq!(gate, InstallGate::Busy(Busy::Fullscreen));
    }

    #[test]
    fn timer_cannot_be_set_while_installing() {
        let timer = Mutex::new(PowerTimer::default());
        let gate = install_when_idle(
            &timer,
            || false,
            || -> Result<(), &str> {
                assert!(
                    timer.try_lock().is_err(),
                    "časovač je během instalace zamčený"
                );
                Err("síť")
            },
        );
        assert_eq!(gate, InstallGate::Ran(Err("síť")));
        assert!(timer.try_lock().is_ok(), "po neúspěchu se zámek uvolní");
    }

    #[test]
    fn first_check_waits_a_bit_after_start() {
        let t0 = Instant::now();
        let s = UpdateSchedule::new(t0);
        assert!(!s.due(t0));
        assert!(!s.due(t0 + FIRST_CHECK_AFTER - Duration::from_secs(1)));
        assert!(s.due(t0 + FIRST_CHECK_AFTER));
    }

    #[test]
    fn next_check_depends_on_outcome() {
        let t0 = Instant::now();
        for (outcome, wait) in [
            (CheckOutcome::UpToDate, CHECK_EVERY),
            (CheckOutcome::Deferred, BUSY_RETRY),
            (CheckOutcome::Failed, RETRY_AFTER),
        ] {
            let mut s = UpdateSchedule::new(t0);
            s.done(t0, outcome);
            assert!(!s.due(t0 + wait - Duration::from_secs(1)), "{outcome:?}");
            assert!(s.due(t0 + wait), "{outcome:?}");
        }
    }

    #[test]
    fn never_installs_during_a_game_or_power_timer() {
        assert_eq!(busy(true, false), Some(Busy::Fullscreen));
        assert_eq!(busy(false, true), Some(Busy::PowerTimer));
        assert_eq!(busy(true, true), Some(Busy::Fullscreen));
        assert_eq!(busy(false, false), None);
    }

    #[test]
    fn label_names_the_version() {
        assert_eq!(installing_label("0.2.7"), "Aktualizuji se na verzi 0.2.7…");
    }
}
