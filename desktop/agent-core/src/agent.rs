//! Smyčka agenta: heartbeat, vyzvednutí příkazů, provedení přes `Executor`, hlášení výsledku, časovač napájení.
//!
//! Bezpečnost: Hub posílá jen id aplikace a akci napájení; co přesně se spustí, určuje výhradně místní seznam
//! aplikací (`AgentConfig.apps`). Neznámý druh příkazu se odmítne a nahlásí jako chyba.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::client::{ApiError, HubApi};
use crate::config::{AgentConfig, AppEntry};
use crate::protocol::{Command, CommandResult, Heartbeat, Status};

pub const HEARTBEAT_EVERY: Duration = Duration::from_secs(30);
pub const POLL_WAIT_SECONDS: u32 = 15;
pub const MAX_DELAY_SECONDS: u64 = 4 * 3600;
/// Okamžitá akce napájení počká chvilku, aby agent stihl Hubu nahlásit výsledek (po vypnutí už nic nepošle).
pub const IMMEDIATE_GRACE: Duration = Duration::from_secs(3);
const RECENT_MAX: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PowerAction {
    Shutdown,
    Sleep,
    Lock,
}

impl PowerAction {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "shutdown" => Some(Self::Shutdown),
            "sleep" => Some(Self::Sleep),
            "lock" => Some(Self::Lock),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Shutdown => "Vypnutí",
            Self::Sleep => "Uspání",
            Self::Lock => "Zamknutí",
        }
    }
}

/// Systémové akce – na Windows skutečné (src-tauri), v testech falešné.
pub trait Executor {
    fn launch(&self, app: &AppEntry) -> Result<(), String>;
    fn power(&self, action: PowerAction) -> Result<(), String>;
    fn status(&self, apps: &[AppEntry]) -> Status;
}

#[derive(Debug, Default)]
pub struct PowerTimer {
    pending: Option<(PowerAction, Instant)>,
}

impl PowerTimer {
    pub fn set(&mut self, action: PowerAction, at: Instant) {
        self.pending = Some((action, at));
    }

    pub fn cancel(&mut self) -> bool {
        self.pending.take().is_some()
    }

    pub fn pending(&self) -> Option<(PowerAction, Instant)> {
        self.pending
    }

    /// Akce, jejíž čas nastal (a zároveň ji zruší, ať se neprovede dvakrát).
    pub fn take_due(&mut self, now: Instant) -> Option<PowerAction> {
        match self.pending {
            Some((action, at)) if now >= at => {
                self.pending = None;
                Some(action)
            }
            _ => None,
        }
    }
}

/// Provede jeden příkaz z Hubu. Vrací (ok, zpráva pro Hub a historii).
pub fn handle_command(
    cmd: &Command,
    cfg: &AgentConfig,
    exec: &dyn Executor,
    timer: &mut PowerTimer,
    now: Instant,
) -> (bool, String) {
    match cmd.kind.as_str() {
        "launch_app" => {
            let id = cmd
                .payload
                .get("app_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match cfg.app(id) {
                None => (false, "Aplikace není v seznamu tohoto PC.".into()),
                Some(app) => match exec.launch(app) {
                    Ok(()) => (true, format!("Spuštěno: {}", app.name)),
                    Err(e) => (false, format!("Nepodařilo se spustit {}: {e}", app.name)),
                },
            }
        }
        "power" => {
            let action = cmd
                .payload
                .get("action")
                .and_then(|v| v.as_str())
                .and_then(PowerAction::parse);
            let delay = cmd.payload.get("delay_seconds").map(|v| v.as_u64());
            match (action, delay) {
                (None, _) => (false, "Neznámá akce napájení.".into()),
                (Some(_), Some(None)) => (false, "Neplatný časovač.".into()),
                (Some(_), Some(Some(d))) if d > MAX_DELAY_SECONDS => {
                    (false, "Časovač může být nejvýš 4 hodiny.".into())
                }
                (Some(action), delay) => {
                    let secs = delay.flatten().unwrap_or(0);
                    let wait = if secs == 0 {
                        IMMEDIATE_GRACE
                    } else {
                        Duration::from_secs(secs)
                    };
                    let replaced = timer.pending().is_some();
                    timer.set(action, now + wait);
                    let when = if secs == 0 {
                        "hned".to_string()
                    } else if secs >= 60 {
                        format!("za {} min", secs / 60)
                    } else {
                        format!("za {secs} s")
                    };
                    let note = if replaced {
                        " (nahradilo předchozí časovač)"
                    } else {
                        ""
                    };
                    (true, format!("{} {when}{note}", action.label()))
                }
            }
        }
        "power_cancel" => {
            if timer.cancel() {
                (true, "Časovač zrušen.".into())
            } else {
                (true, "Žádný časovač nečekal.".into())
            }
        }
        _ => (false, "Neznámý příkaz – agent ho neumí.".into()),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RecentCommand {
    pub label: String,
    pub ok: bool,
    pub message: String,
    pub at_unix: u64,
}

/// Stav pro okno nastavení a tray.
#[derive(Debug, Clone, Default, Serialize)]
pub struct AgentState {
    pub connected: bool,
    pub last_error: Option<String>,
    /// token odmítnut (zařízení odvoláno v Hubu) → je potřeba znovu spárovat
    pub unauthorized: bool,
    pub recent: VecDeque<RecentCommand>,
    pub pending_power: Option<(PowerAction, u64)>,
    /// MRK-163: ranní pozdrav (text, kdy se ukázal – unix s); bublina vydrží `mascot::GREETING_SECONDS`
    pub greeting: Option<(String, u64)>,
    /// MRK-181: událost z Hubu, kterou drak právě ukazuje (bublina vydrží `events::SHOW_SECONDS`)
    pub notice: Option<crate::events::Notice>,
    /// MRK-174: právě se instaluje nová verze (číslo verze) – postavička to ukáže v bublině
    pub updating: Option<String>,
    /// MRK-185: osobnost pro řeč těla draka (z Hubu / cache) a počítadlo změn – postavička po změně předvede náhled
    pub personality: crate::personality::Personality,
    pub personality_rev: u32,
    /// MRK-191: počítadlo milníků – postavička při změně předvede vzácnou reakci
    pub milestone_rev: u32,
    /// MRK-180: denní doba, únava a návrat k PC (počítá `life::Presence` v power smyčce)
    pub life: crate::life::Life,
    /// MRK-204: kolik zpráv z chatu u draka právě čeká na odpověď Jarvise (drak přemýšlí)
    pub chat_waiting: u32,
    /// MRK-204: kdy přišla poslední odpověď (unix s) – drak se krátce raduje
    pub chat_replied_at: Option<u64>,
    /// MRK-215: platné odznaky za úspěšný minulý týden (`habits`, `games`) z kanálu událostí Hubu
    pub rewards: Vec<String>,
    /// MRK-216: běžící režim soustředění (jen v paměti – restart ho ukončí)
    pub focus: Option<crate::focus::Focus>,
}

pub fn command_label(cmd: &Command, cfg: &AgentConfig) -> String {
    match cmd.kind.as_str() {
        "launch_app" => {
            let id = cmd
                .payload
                .get("app_id")
                .and_then(|v| v.as_str())
                .unwrap_or("?");
            format!(
                "Spustit {}",
                cfg.app(id).map(|a| a.name.as_str()).unwrap_or(id)
            )
        }
        "power" => {
            let a = cmd
                .payload
                .get("action")
                .and_then(|v| v.as_str())
                .and_then(PowerAction::parse);
            a.map(|a| a.label().to_string())
                .unwrap_or_else(|| "Napájení".into())
        }
        "power_cancel" => "Zrušit časovač".into(),
        other => other.to_string(),
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Vyzvednutý příkaz čekající na provedení (Hub ho už označil `delivered` – nesmí se ztratit).
struct Pending {
    cmd: Command,
    received: Instant,
}

/// Jedna obrátka smyčky agenta. Čas dalšího heartbeatu drží sám; časovač napájení a stav jsou sdílené (zámky se
/// drží jen krátce – nikdy přes long-poll), ať okno může časovač zrušit hned. Síť a systém jsou vstřiknuté.
///
/// Review #139:
/// - vyzvednutá dávka (`inbox`) a neodeslané výsledky (`outbox`) přežijí chybu sítě – další obrátka nejdřív
///   dohlásí výsledky, pak dokončí dávku a teprve potom znovu vyzvedává; provedený příkaz se nikdy neopakuje;
/// - `session` = generace párování/pauzy (mění ji okno). Každý příkaz se provádí pod jejím zámkem a jen když
///   generace sedí – rozpracovaný poll staré relace po odpárování / pozastavení nic nespustí ani nenastaví.
pub struct Agent {
    pub timer: Arc<Mutex<PowerTimer>>,
    next_heartbeat: Option<Instant>,
    pub version: String,
    inbox: VecDeque<Pending>,
    outbox: VecDeque<(i64, CommandResult)>,
    /// MRK-158: stav nahrávání replayů pro heartbeat (zapnuto, počet nahraných)
    pub replays: (bool, u64),
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Provede časovač napájení, pokud nastal (volá se každou sekundu ze samostatného vlákna, nezávisle na long-pollu),
/// a obnoví `pending_power` pro okno.
pub fn run_due_power(
    timer: &Mutex<PowerTimer>,
    exec: &dyn Executor,
    state: &Mutex<AgentState>,
    now: Instant,
) {
    let (due, pending) = {
        let mut t = lock(timer);
        (t.take_due(now), t.pending())
    };
    if let Some(action) = due {
        let res = exec.power(action);
        push_recent(
            &mut lock(state),
            RecentCommand {
                label: action.label().into(),
                ok: res.is_ok(),
                message: res.err().unwrap_or_else(|| "Provedeno.".into()),
                at_unix: unix_now(),
            },
        );
    }
    lock(state).pending_power =
        pending.map(|(a, at)| (a, at.saturating_duration_since(now).as_secs()));
}

/// Příkaz, který agent nestihl provést do té doby (např. dlouhý výpadek po vyzvednutí), se už neprovede –
/// Hub ho tou dobou stejně bere jako propadlý (platnost 2 min).
pub const LOCAL_COMMAND_TTL: Duration = Duration::from_secs(120);

#[derive(Debug, PartialEq)]
pub enum TickOutcome {
    /// vše v pořádku
    Ok,
    /// Hub nedostupný / chyba – volající počká (backoff)
    Retry,
    /// token neplatí – agent se zastaví, dokud se znovu nespáruje
    Unauthorized,
    /// relace se mezitím změnila (odpárování / pauza / nové párování) – zbytek dávky se zahodil bez provedení
    Stale,
}

impl Agent {
    pub fn new(version: &str) -> Self {
        Self {
            timer: Arc::new(Mutex::new(PowerTimer::default())),
            next_heartbeat: None,
            version: version.into(),
            inbox: VecDeque::new(),
            outbox: VecDeque::new(),
            replays: (false, 0),
        }
    }

    /// Nová relace (jiný token / pauza): rozpracovaná dávka i neodeslané výsledky staré relace se zahodí.
    pub fn reset(&mut self) {
        self.inbox.clear();
        self.outbox.clear();
        self.next_heartbeat = None;
    }

    /// Kolik vyzvednutých příkazů a výsledků ještě čeká (pro testy a diagnostiku).
    pub fn backlog(&self) -> (usize, usize) {
        (self.inbox.len(), self.outbox.len())
    }

    /// `clock` = aktuální čas (po long-pollu se čte znovu, ať časovač napájení neběží o dobu čekání kratší).
    /// `session` / `expected` = generace relace, pro kterou tahle obrátka běží (viz typ `Agent`).
    #[allow(clippy::too_many_arguments)]
    pub fn tick(
        &mut self,
        hub: &dyn HubApi,
        exec: &dyn Executor,
        cfg: &AgentConfig,
        state: &Mutex<AgentState>,
        clock: &dyn Fn() -> Instant,
        poll_wait: u32,
        session: &Mutex<u64>,
        expected: u64,
    ) -> TickOutcome {
        let now = clock();
        if self.next_heartbeat.is_none_or(|t| now >= t) {
            let mut status = exec.status(&cfg.apps);
            (status.replays_enabled, status.replays_uploaded) = self.replays;
            let hb = Heartbeat {
                status,
                apps: cfg.app_refs(),
                agent_version: self.version.clone(),
            };
            match hub.heartbeat(&hb) {
                Ok(()) => self.next_heartbeat = Some(now + HEARTBEAT_EVERY),
                Err(e) => return self.fail(state, e, session, expected),
            }
        }
        // 1) nejdřív dohlásit výsledky, které minule neprošly (příkazy se znovu neprovádí)
        if let Err(outcome) = self.flush(hub, state, session, expected) {
            return outcome;
        }
        // 2) nové příkazy jen tehdy, když z minulé dávky nic nezbylo
        if self.inbox.is_empty() {
            match hub.poll(poll_wait) {
                Ok(commands) => {
                    let received = clock();
                    self.inbox
                        .extend(commands.into_iter().map(|cmd| Pending { cmd, received }));
                }
                Err(e) => return self.fail(state, e, session, expected),
            }
        }
        {
            // stav se zapisuje jen pro aktuální relaci (pod zámkem generace, pořadí zámků session → state)
            let current = lock(session);
            if *current != expected {
                self.inbox.clear();
                return TickOutcome::Stale;
            }
            let mut st = lock(state);
            st.connected = true;
            st.last_error = None;
            st.unauthorized = false;
        }
        // 3) provést dávku; každý výsledek hned hlásit (před okamžitým vypnutím – IMMEDIATE_GRACE)
        while let Some(p) = self.inbox.pop_front() {
            let (ok, message) = {
                let current = lock(session);
                if *current != expected {
                    self.inbox.clear();
                    return TickOutcome::Stale;
                }
                let now = clock();
                if now.saturating_duration_since(p.received) > LOCAL_COMMAND_TTL {
                    (
                        false,
                        "Příkaz propadl – agent ho nestihl provést včas.".to_string(),
                    )
                } else {
                    handle_command(&p.cmd, cfg, exec, &mut lock(&self.timer), now)
                }
            };
            push_recent(
                &mut lock(state),
                RecentCommand {
                    label: command_label(&p.cmd, cfg),
                    ok,
                    message: message.clone(),
                    at_unix: unix_now(),
                },
            );
            self.outbox.push_back((
                p.cmd.id,
                CommandResult {
                    ok,
                    message: Some(message),
                },
            ));
            if let Err(outcome) = self.flush(hub, state, session, expected) {
                return outcome;
            }
        }
        TickOutcome::Ok
    }

    /// Odešle čekající výsledky popořadě. 404/409 = Hub příkaz už uzavřel (propadl) → výsledek se zahodí.
    fn flush(
        &mut self,
        hub: &dyn HubApi,
        state: &Mutex<AgentState>,
        session: &Mutex<u64>,
        expected: u64,
    ) -> Result<(), TickOutcome> {
        while let Some((id, result)) = self.outbox.front() {
            match hub.report(*id, result) {
                Ok(()) | Err(ApiError::Http(404 | 409, _)) => {
                    self.outbox.pop_front();
                }
                Err(e) => return Err(self.fail(state, e, session, expected)),
            }
        }
        Ok(())
    }

    /// Chyba sítě / Hubu. Zapíše se jen pro aktuální relaci – odpověď staré relace (např. 401 starého tokenu po
    /// novém spárování) stav nové relace nepřepíše a vrátí `Stale` (review #139).
    fn fail(
        &mut self,
        state: &Mutex<AgentState>,
        err: ApiError,
        session: &Mutex<u64>,
        expected: u64,
    ) -> TickOutcome {
        let current = lock(session);
        if *current != expected {
            self.inbox.clear();
            return TickOutcome::Stale;
        }
        let mut state = lock(state);
        state.connected = false;
        state.last_error = Some(err.to_string());
        self.next_heartbeat = None; // po výpadku hned znovu ohlásit stav
        if matches!(err, ApiError::Unauthorized(_)) {
            state.unauthorized = true;
            TickOutcome::Unauthorized
        } else {
            TickOutcome::Retry
        }
    }
}

/// Událost mimo příkazy z Hubu do „Posledních příkazů“ a bubliny postavičky (např. nahraný replay, MRK-17).
pub fn note(state: &Mutex<AgentState>, label: &str, message: &str, ok: bool) {
    push_recent(
        &mut lock(state),
        RecentCommand {
            label: label.into(),
            ok,
            message: message.into(),
            at_unix: unix_now(),
        },
    );
}

fn push_recent(state: &mut AgentState, item: RecentCommand) {
    state.recent.push_front(item);
    state.recent.truncate(RECENT_MAX);
}

/// Prodleva po chybě: 5, 10, 20, 40, 60, 60 … s.
pub fn backoff(failures: u32) -> Duration {
    Duration::from_secs((5u64 << failures.min(4)).min(60))
}

#[cfg(test)]
mod tests;
