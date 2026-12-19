//! MRK-205: průběžné měření výkonu draka. Jednou za `INTERVAL` sečte procesorový čas a paměť agenta a jeho
//! potomků (WebView2), přidá snímky za sekundu, které hlásí postavička, a zapíše vzorek podle toho, co drak dělá.
//! Souhrn ukazuje okno nastavení (tabulka + text do PR / README). Nic se neukládá ani neodesílá.

use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use agent_core::mascot;
use agent_core::perf::{self, Activity, Row, Sample, Stats};
use serde::Serialize;
use tauri::State;

use crate::{lock, system, Shared};

pub const INTERVAL: Duration = Duration::from_secs(5);
/// hlášení snímků z postavičky platí nejdéle tolik (pak se počítá jako „nehlásí“)
const FPS_FRESH: Duration = Duration::from_secs(12);

#[derive(Default)]
pub struct PerfState {
    pub stats: Stats,
    /// poslední hlášení postavičky: snímků za s a kdy přišlo
    pub fps: Option<(f64, Instant)>,
    pub started: Option<SystemTime>,
}

fn activity(shared: &Shared, now_unix: u64) -> Activity {
    if !shared.mascot_shown() {
        Activity::Hidden
    } else if lock(&shared.roam).busy() {
        Activity::Move
    } else if !mascot::bubble_free(&lock(&shared.state), now_unix) {
        Activity::Bubble
    } else {
        Activity::Rest
    }
}

pub fn perf_loop(shared: Arc<Shared>) {
    let cores = thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1);
    lock(&shared.perf).started = Some(SystemTime::now());
    let mut last: Option<(system::ProcUsage, Instant)> = None;
    loop {
        thread::sleep(INTERVAL);
        let Some(now_usage) = system::process_tree_usage() else {
            continue;
        };
        let at = Instant::now();
        let prev = last.replace((now_usage, at));
        let Some((before, t0)) = prev else {
            continue;
        };
        // proces skončil nebo vznikl → rozdíl času nedává smysl, vzorek přeskočit
        if before.processes != now_usage.processes || now_usage.cpu_100ns < before.cpu_100ns {
            continue;
        }
        let now_unix = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let sample = Sample {
            activity: activity(&shared, now_unix),
            cpu: perf::cpu_percent(
                now_usage.cpu_100ns - before.cpu_100ns,
                at.duration_since(t0).as_secs_f64(),
                cores,
            ),
            ram_mb: now_usage.ram_bytes as f64 / (1024.0 * 1024.0),
            fps: None,
        };
        let mut p = lock(&shared.perf);
        let fps = p
            .fps
            .filter(|(_, when)| when.elapsed() <= FPS_FRESH)
            .map(|(f, _)| f);
        p.stats.record(Sample { fps, ..sample });
    }
}

#[derive(Serialize)]
pub struct PerfRow {
    activity: Activity,
    label: &'static str,
    #[serde(flatten)]
    row: Row,
}

#[derive(Serialize)]
pub struct PerfReport {
    rows: Vec<PerfRow>,
    markdown: String,
    /// měří se jen na Windows
    supported: bool,
    /// od kdy se měří (unix s)
    since: Option<u64>,
}

/// Postavička hlásí, kolik snímků za poslední úsek opravdu vykreslila (každých ~5 s).
#[tauri::command]
pub fn mascot_perf(shared: State<'_, Arc<Shared>>, fps: f64) {
    if fps.is_finite() && (0.0..=240.0).contains(&fps) {
        lock(&shared.perf).fps = Some((fps, Instant::now()));
    }
}

#[tauri::command]
pub fn perf_report(shared: State<'_, Arc<Shared>>) -> PerfReport {
    let p = lock(&shared.perf);
    let version = env!("CARGO_PKG_VERSION");
    PerfReport {
        rows: Activity::ALL
            .into_iter()
            .map(|a| PerfRow {
                activity: a,
                label: a.label(),
                row: p.stats.row(a),
            })
            .collect(),
        markdown: p.stats.markdown(version, INTERVAL.as_secs()),
        supported: cfg!(windows),
        since: p
            .started
            .and_then(|s| s.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_secs()),
    }
}

#[tauri::command]
pub fn perf_reset(shared: State<'_, Arc<Shared>>) {
    let mut p = lock(&shared.perf);
    p.stats.reset();
    p.started = Some(SystemTime::now());
}
