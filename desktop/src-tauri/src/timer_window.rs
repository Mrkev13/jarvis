//! MRK-244: malé okno s časovačem u draka – stopky, odpočet a časovač směny z Hubu (MRK-240).
//! Stopky a odpočet drží agent (`agent_core::minitimer`), okno je jen zobrazí; konec odpočtu ohlásí drak bublinou
//! (`announce` v hlavní smyčce). Časovač směny je stav Hubu – zápis i audit dělá Hub, agent nic nepočítá.

use std::sync::Arc;
use std::time::SystemTime;

use agent_core::client::{ApiError, HttpHub};
use agent_core::minitimer::{self, TimersView, WorkTimerApi};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

use agent_core::mascot;

use crate::{chat_window, load_token, lock, roaming, system, Shared};

pub const TIMER: &str = "timer";
const WIDTH: f64 = 300.0;
const HEIGHT: f64 = 580.0;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Otevře (nebo vytáhne) okno časovače vedle draka.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(TIMER) {
        w.show()?;
        w.unminimize()?;
        return w.set_focus();
    }
    let mut builder = WebviewWindowBuilder::new(app, TIMER, WebviewUrl::App("timer.html".into()))
        .title("Jarvis – časovač")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(260.0, 420.0)
        .always_on_top(true)
        .visible(true);
    if let Some((x, y)) = chat_window::place_window_near_dragon(app, WIDTH, HEIGHT) {
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    builder.build()?.set_focus()
}

#[tauri::command]
pub fn timers_state(shared: State<'_, Arc<Shared>>) -> TimersView {
    lock(&shared.mini).view(now_ms())
}

#[tauri::command]
pub fn timers_action(
    shared: State<'_, Arc<Shared>>,
    kind: String,
    action: String,
    seconds: Option<u64>,
) -> Result<TimersView, String> {
    let now = now_ms();
    let mut t = lock(&shared.mini);
    t.apply(&kind, &action, seconds, now)?;
    Ok(t.view(now))
}

fn hub(shared: &Shared) -> Result<HttpHub, String> {
    let url = lock(&shared.config).hub_url.clone();
    match load_token() {
        Some(token) if !url.is_empty() => Ok(HttpHub::new(&url, &token)),
        _ => Err("PC není spárované s Hubem – časovač směny je jen v Hubu.".into()),
    }
}

async fn call<F>(shared: &Shared, f: F) -> Result<serde_json::Value, String>
where
    F: FnOnce(&HttpHub) -> Result<serde_json::Value, ApiError> + Send + 'static,
{
    let hub = hub(shared)?;
    tauri::async_runtime::spawn_blocking(move || f(&hub))
        .await
        .unwrap_or_else(|e| Err(ApiError::Network(e.to_string())))
        .map_err(|e| minitimer::work_timer_error(&e))
}

/// Stav časovače směny z Hubu (běží / pauza / nic, naměřená doba).
#[tauri::command]
pub async fn work_timer_state(shared: State<'_, Arc<Shared>>) -> Result<serde_json::Value, String> {
    call(&shared, |h| h.work_timer()).await
}

/// Start / pauza / pokračování směny. Ukončení (projekt, sazba, popis) a zahození zůstávají v Hubu.
#[tauri::command]
pub async fn work_timer_action(
    shared: State<'_, Arc<Shared>>,
    action: String,
) -> Result<serde_json::Value, String> {
    if !minitimer::work_action_allowed(&action) {
        return Err("Směnu ukonči v Hubu – tam je náhled a formulář.".into());
    }
    call(&shared, move |h| h.work_timer_command(&action)).await
}

/// MRK-244: odpočet běží v agentovi; když doběhne, drak to řekne bublinou – jednou, až je bublina volná, drak je
/// vidět a Windows nechce ticho (Nerušit, celá obrazovka). Stav Windows se ptá jen u doběhlého odpočtu.
pub fn tick(shared: &Shared, app: &AppHandle) {
    let now_ms = now_ms();
    let due = {
        let mut t = lock(&shared.mini);
        t.countdown.tick(now_ms);
        t.countdown.due()
    };
    if !due {
        return;
    }
    let now = now_ms / 1000;
    let free = lock(&shared.config).mascot_enabled
        && !roaming::covered_by_fullscreen(app)
        && mascot::bubble_free(&lock(&shared.state), now);
    let quiet = free && system::do_not_disturb();
    let notice = lock(&shared.mini).countdown.announce(free, quiet, now);
    if let Some(n) = notice {
        lock(&shared.state).notice = Some(n);
    }
}
