//! Testy modulu `agent` (vyčleněno z `agent.rs`, aby soubor s logikou nerostl nad strop P16).

use super::*;
use serde_json::json;
use std::cell::RefCell;

#[derive(Default)]
struct FakeExec {
    launched: RefCell<Vec<String>>,
    power: RefCell<Vec<PowerAction>>,
    fail_launch: bool,
}

impl Executor for FakeExec {
    fn launch(&self, app: &AppEntry) -> Result<(), String> {
        if self.fail_launch {
            return Err("soubor nenalezen".into());
        }
        self.launched.borrow_mut().push(app.id.clone());
        Ok(())
    }
    fn power(&self, action: PowerAction) -> Result<(), String> {
        self.power.borrow_mut().push(action);
        Ok(())
    }
    fn status(&self, _apps: &[AppEntry]) -> Status {
        Status {
            cpu_percent: Some(10.0),
            ..Default::default()
        }
    }
}

static SESSION: Mutex<u64> = Mutex::new(0);

#[derive(Default)]
struct FakeHub {
    heartbeats: RefCell<usize>,
    polls: RefCell<usize>,
    queue: RefCell<Vec<Command>>,
    reports: RefCell<Vec<(i64, bool, String)>>,
    events: RefCell<Vec<String>>,
    unauthorized: bool,
    offline: bool,
    /// kolik dalších reportů selže síťovou chybou
    failing_reports: RefCell<u32>,
    /// odpověď Hubu na report (např. 409 = příkaz už propadl)
    report_status: Option<u16>,
    /// spustí se během long-pollu (simulace odpárování / pauzy v okně)
    during_poll: Option<Box<dyn Fn()>>,
}

impl HubApi for FakeHub {
    fn heartbeat(&self, _b: &Heartbeat) -> Result<(), ApiError> {
        if self.unauthorized {
            return Err(ApiError::Unauthorized("Neplatný token".into()));
        }
        if self.offline {
            return Err(ApiError::Network("connection refused".into()));
        }
        *self.heartbeats.borrow_mut() += 1;
        Ok(())
    }
    fn poll(&self, _w: u32) -> Result<Vec<Command>, ApiError> {
        if self.offline {
            return Err(ApiError::Network("connection refused".into()));
        }
        *self.polls.borrow_mut() += 1;
        if let Some(f) = &self.during_poll {
            f();
        }
        Ok(std::mem::take(&mut *self.queue.borrow_mut()))
    }
    fn report(&self, id: i64, r: &CommandResult) -> Result<(), ApiError> {
        self.events.borrow_mut().push(format!("report {id}"));
        if *self.failing_reports.borrow() > 0 {
            *self.failing_reports.borrow_mut() -= 1;
            return Err(ApiError::Network("connection reset".into()));
        }
        if let Some(code) = self.report_status {
            return Err(ApiError::Http(code, "Příkaz už je uzavřený.".into()));
        }
        self.reports
            .borrow_mut()
            .push((id, r.ok, r.message.clone().unwrap_or_default()));
        Ok(())
    }
}

fn cfg() -> AgentConfig {
    AgentConfig {
        apps: vec![AppEntry {
            id: "wot".into(),
            name: "World of Tanks".into(),
            target: "C:\\WoT.exe".into(),
            args: vec![],
            process: None,
            detected: true,
        }],
        ..Default::default()
    }
}

fn cmd(id: i64, kind: &str, payload: serde_json::Value) -> Command {
    Command {
        id,
        kind: kind.into(),
        payload,
    }
}

#[test]
fn launch_only_apps_from_local_list() {
    let (exec, mut timer, now) = (FakeExec::default(), PowerTimer::default(), Instant::now());
    assert_eq!(
        handle_command(
            &cmd(1, "launch_app", json!({"app_id": "wot"})),
            &cfg(),
            &exec,
            &mut timer,
            now
        ),
        (true, "Spuštěno: World of Tanks".into())
    );
    let (ok, _) = handle_command(
        &cmd(
            2,
            "launch_app",
            json!({"app_id": "cmd", "target": "C:\\evil.exe"}),
        ),
        &cfg(),
        &exec,
        &mut timer,
        now,
    );
    assert!(!ok);
    assert_eq!(*exec.launched.borrow(), vec!["wot".to_string()]);
    let failing = FakeExec {
        fail_launch: true,
        ..Default::default()
    };
    let (ok, msg) = handle_command(
        &cmd(3, "launch_app", json!({"app_id": "wot"})),
        &cfg(),
        &failing,
        &mut timer,
        now,
    );
    assert!(!ok && msg.contains("soubor nenalezen"));
}

#[test]
fn unknown_kinds_are_rejected() {
    let (exec, mut timer) = (FakeExec::default(), PowerTimer::default());
    let (ok, _) = handle_command(
        &cmd(1, "shell", json!({"cmd": "format c:"})),
        &cfg(),
        &exec,
        &mut timer,
        Instant::now(),
    );
    assert!(!ok);
    assert!(exec.launched.borrow().is_empty() && exec.power.borrow().is_empty());
}

#[test]
fn power_uses_timer_and_can_be_cancelled() {
    let (exec, mut timer, now) = (FakeExec::default(), PowerTimer::default(), Instant::now());
    let (ok, msg) = handle_command(
        &cmd(
            1,
            "power",
            json!({"action": "shutdown", "delay_seconds": 3600}),
        ),
        &cfg(),
        &exec,
        &mut timer,
        now,
    );
    assert!(ok);
    assert_eq!(msg, "Vypnutí za 60 min");
    assert!(exec.power.borrow().is_empty(), "nic se neprovede hned");
    assert_eq!(timer.take_due(now + Duration::from_secs(3599)), None);
    assert_eq!(
        handle_command(
            &cmd(2, "power_cancel", json!({})),
            &cfg(),
            &exec,
            &mut timer,
            now
        )
        .1,
        "Časovač zrušen."
    );
    assert_eq!(timer.take_due(now + Duration::from_secs(4000)), None);
    // neplatné
    for bad in [
        json!({"action": "format"}),
        json!({"action": "sleep", "delay_seconds": 99999}),
        json!({"action": "sleep", "delay_seconds": "x"}),
    ] {
        assert!(!handle_command(&cmd(3, "power", bad), &cfg(), &exec, &mut timer, now).0);
    }
    assert!(timer.pending().is_none());
}

#[test]
fn immediate_power_is_reported_before_it_runs() {
    let (hub, exec, state) = (
        FakeHub::default(),
        FakeExec::default(),
        Mutex::new(AgentState::default()),
    );
    hub.queue.borrow_mut().push(cmd(
        7,
        "power",
        json!({"action": "shutdown", "delay_seconds": 0}),
    ));
    let mut agent = Agent::new("0.1.0");
    let now = Instant::now();
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &|| now, 0, &SESSION, 0),
        TickOutcome::Ok
    );
    assert_eq!(
        *hub.reports.borrow(),
        vec![(7, true, "Vypnutí hned".to_string())]
    );
    run_due_power(&agent.timer, &exec, &state, now);
    assert!(
        exec.power.borrow().is_empty(),
        "ještě běží lhůta na nahlášení"
    );
    assert_eq!(
        state.lock().unwrap().pending_power,
        Some((PowerAction::Shutdown, 3))
    );
    run_due_power(&agent.timer, &exec, &state, now + IMMEDIATE_GRACE);
    assert_eq!(*exec.power.borrow(), vec![PowerAction::Shutdown]);
    assert_eq!(state.lock().unwrap().recent[0].label, "Vypnutí");
    assert_eq!(state.lock().unwrap().pending_power, None);
    run_due_power(&agent.timer, &exec, &state, now + IMMEDIATE_GRACE * 2);
    assert_eq!(exec.power.borrow().len(), 1, "jen jednou");
}

#[test]
fn heartbeat_every_30s_and_after_failure() {
    let (hub, exec, state) = (
        FakeHub::default(),
        FakeExec::default(),
        Mutex::new(AgentState::default()),
    );
    let mut agent = Agent::new("0.1.0");
    let now = Instant::now();
    agent.tick(&hub, &exec, &cfg(), &state, &|| now, 0, &SESSION, 0);
    agent.tick(
        &hub,
        &exec,
        &cfg(),
        &state,
        &|| now + Duration::from_secs(10),
        0,
        &SESSION,
        0,
    );
    assert_eq!(*hub.heartbeats.borrow(), 1);
    agent.tick(
        &hub,
        &exec,
        &cfg(),
        &state,
        &|| now + HEARTBEAT_EVERY,
        0,
        &SESSION,
        0,
    );
    assert_eq!(*hub.heartbeats.borrow(), 2);
    assert!(state.lock().unwrap().connected);
    let offline = FakeHub {
        offline: true,
        ..Default::default()
    };
    assert_eq!(
        agent.tick(
            &offline,
            &exec,
            &cfg(),
            &state,
            &|| now + Duration::from_secs(31),
            0,
            &SESSION,
            0
        ),
        TickOutcome::Retry
    );
    {
        let st = state.lock().unwrap();
        assert!(!st.connected && st.last_error.as_deref().unwrap().contains("není dostupný"));
    }
    agent.tick(
        &hub,
        &exec,
        &cfg(),
        &state,
        &|| now + Duration::from_secs(32),
        0,
        &SESSION,
        0,
    );
    assert_eq!(
        *hub.heartbeats.borrow(),
        3,
        "po výpadku se stav ohlásí hned"
    );
}

fn launch(id: i64) -> Command {
    cmd(id, "launch_app", json!({"app_id": "wot"}))
}

#[test]
fn failed_report_keeps_rest_of_batch_and_never_reruns() {
    // review #139: Hub už označil [A, B] delivered – výpadek při hlášení A nesmí ztratit B ani zopakovat A
    let (hub, exec, state) = (
        FakeHub::default(),
        FakeExec::default(),
        Mutex::new(AgentState::default()),
    );
    hub.queue.borrow_mut().extend([
        launch(1),
        cmd(2, "power", json!({"action": "lock", "delay_seconds": 600})),
    ]);
    *hub.failing_reports.borrow_mut() = 1;
    let mut agent = Agent::new("0.1.0");
    let now = Instant::now();
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &|| now, 0, &SESSION, 0),
        TickOutcome::Retry
    );
    assert_eq!(exec.launched.borrow().len(), 1, "A provedeno");
    assert!(lock(&agent.timer).pending().is_none(), "B ještě ne");
    assert_eq!(
        agent.backlog(),
        (1, 1),
        "B čeká, výsledek A čeká na odeslání"
    );
    let later = now + Duration::from_secs(5);
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &|| later, 0, &SESSION, 0),
        TickOutcome::Ok
    );
    assert_eq!(exec.launched.borrow().len(), 1, "A se neopakuje");
    assert!(lock(&agent.timer).pending().is_some(), "B provedeno");
    let reported: Vec<i64> = hub.reports.borrow().iter().map(|r| r.0).collect();
    assert_eq!(reported, vec![1, 2]);
    assert_eq!(
        *hub.polls.borrow(),
        1,
        "dokud dávka nedoběhla, nový poll se nedělá"
    );
    assert_eq!(agent.backlog(), (0, 0));
}

#[test]
fn report_for_already_closed_command_is_dropped() {
    let hub = FakeHub {
        report_status: Some(409),
        ..Default::default()
    };
    let (exec, state) = (FakeExec::default(), Mutex::new(AgentState::default()));
    hub.queue.borrow_mut().extend([launch(1), launch(2)]);
    let mut agent = Agent::new("0.1.0");
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &Instant::now, 0, &SESSION, 0),
        TickOutcome::Ok
    );
    assert_eq!(
        agent.backlog(),
        (0, 0),
        "409 = Hub příkaz uzavřel, výsledek se zahodí"
    );
    assert_eq!(exec.launched.borrow().len(), 2);
}

#[test]
fn stale_batch_is_not_executed() {
    let (exec, state) = (FakeExec::default(), Mutex::new(AgentState::default()));
    let mut agent = Agent::new("0.1.0");
    let now = Instant::now();
    // odložený příkaz po dlouhém výpadku se neprovede
    let hub = FakeHub::default();
    hub.queue.borrow_mut().extend([launch(1), launch(2)]);
    *hub.failing_reports.borrow_mut() = 1;
    agent.tick(&hub, &exec, &cfg(), &state, &|| now, 0, &SESSION, 0);
    let late = now + LOCAL_COMMAND_TTL + Duration::from_secs(1);
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &|| late, 0, &SESSION, 0),
        TickOutcome::Ok
    );
    assert_eq!(exec.launched.borrow().len(), 1, "druhé spuštění propadlo");
    assert!(
        !hub.reports.borrow().last().unwrap().1,
        "nahlášeno jako chyba"
    );
}

#[test]
fn unpair_or_pause_during_poll_cancels_the_batch() {
    // review #139: okno během long-pollu změní relaci (odpárování / pauza) → odpověď staré relace nic neprovede
    let session = std::rc::Rc::new(Mutex::new(5u64));
    let (exec, state) = (FakeExec::default(), Mutex::new(AgentState::default()));
    let s2 = session.clone();
    let hub = FakeHub {
        during_poll: Some(Box::new(move || *s2.lock().unwrap() += 1)),
        ..Default::default()
    };
    hub.queue.borrow_mut().extend([
        launch(1),
        cmd(
            2,
            "power",
            json!({"action": "shutdown", "delay_seconds": 60}),
        ),
    ]);
    let mut agent = Agent::new("0.1.0");
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &Instant::now, 0, &session, 5),
        TickOutcome::Stale
    );
    assert!(exec.launched.borrow().is_empty(), "nic nespuštěno");
    assert!(
        lock(&agent.timer).pending().is_none(),
        "časovač se znovu nenastavil"
    );
    assert!(hub.reports.borrow().is_empty());
    assert_eq!(agent.backlog(), (0, 0));
}

/// Hub, jehož poll během čekání „spáruje novou relaci“ a pak vrátí chybu starého tokenu.
struct RepairDuringPoll<'a> {
    session: &'a Mutex<u64>,
    state: &'a Mutex<AgentState>,
    fail_in: &'static str,
    err: ApiError,
}

impl RepairDuringPoll<'_> {
    fn new_session_then(&self, step: &str) -> Result<(), ApiError> {
        if step != self.fail_in {
            return Ok(());
        }
        let mut g = self.session.lock().unwrap();
        *g += 1;
        let mut st = self.state.lock().unwrap();
        st.unauthorized = false;
        st.connected = true;
        st.last_error = None;
        Err(self.err.clone())
    }
}

impl HubApi for RepairDuringPoll<'_> {
    fn heartbeat(&self, _b: &Heartbeat) -> Result<(), ApiError> {
        self.new_session_then("heartbeat")
    }
    fn poll(&self, _w: u32) -> Result<Vec<Command>, ApiError> {
        self.new_session_then("poll")?;
        Ok(vec![launch(1)])
    }
    fn report(&self, _id: i64, _r: &CommandResult) -> Result<(), ApiError> {
        self.new_session_then("report")
    }
}

#[test]
fn old_session_errors_do_not_overwrite_new_pairing() {
    // review #139: 401/síťová chyba starého tokenu po novém spárování nesmí novou relaci zastavit
    for step in ["heartbeat", "poll", "report"] {
        for err in [
            ApiError::Unauthorized("odvoláno".into()),
            ApiError::Network("reset".into()),
        ] {
            let (session, state, exec) = (
                Mutex::new(1u64),
                Mutex::new(AgentState::default()),
                FakeExec::default(),
            );
            let hub = RepairDuringPoll {
                session: &session,
                state: &state,
                fail_in: step,
                err: err.clone(),
            };
            let mut agent = Agent::new("0.1.0");
            let out = agent.tick(&hub, &exec, &cfg(), &state, &Instant::now, 0, &session, 1);
            assert_eq!(out, TickOutcome::Stale, "{step} {err:?}");
            let st = state.lock().unwrap();
            assert!(
                !st.unauthorized && st.connected && st.last_error.is_none(),
                "{step} {err:?}: stav nové relace zůstal"
            );
        }
    }
}

#[test]
fn revoked_token_stops_agent() {
    let (hub, exec, state) = (
        FakeHub {
            unauthorized: true,
            ..Default::default()
        },
        FakeExec::default(),
        Mutex::new(AgentState::default()),
    );
    let mut agent = Agent::new("0.1.0");
    assert_eq!(
        agent.tick(&hub, &exec, &cfg(), &state, &Instant::now, 0, &SESSION, 0),
        TickOutcome::Unauthorized
    );
    assert!(state.lock().unwrap().unauthorized);
}

#[test]
fn backoff_grows_and_caps() {
    assert_eq!(backoff(0), Duration::from_secs(5));
    assert_eq!(backoff(2), Duration::from_secs(20));
    assert_eq!(backoff(9), Duration::from_secs(60));
}
