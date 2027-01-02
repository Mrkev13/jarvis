//! MRK-204: malé okno chatu u draka. Žádná AI v agentovi: příkazy jen předávají zprávy chatu Hubu
//! (`agent_core::chat::ChatApi`) mimo hlavní vlákno. Drak mezitím přemýšlí (`AgentState::chat_waiting`) a po
//! odpovědi se krátce zaraduje; práci na PC nic neblokuje.

use std::sync::Arc;
use std::time::SystemTime;

use agent_core::chat::{self, ActionResult, ChatApi, ChatError, ChatReply, ChatView, Op};
use agent_core::client::{ApiError, HttpHub};
use tauri::{AppHandle, LogicalPosition, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::{load_token, lock, Shared, MASCOT};

pub const CHAT: &str = "chat";
const WIDTH: f64 = 360.0;
const HEIGHT: f64 = 520.0;
const GAP: f64 = 12.0;

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Spojení s Hubem jako hlavní smyčka agenta (adresa z nastavení, token ze Správce pověření).
pub(crate) fn hub(shared: &Shared) -> Result<HttpHub, ChatError> {
    let url = lock(&shared.config).hub_url.clone();
    match load_token() {
        Some(token) if !url.is_empty() => Ok(HttpHub::new(&url, &token)),
        _ => Err(ChatError::refused(
            "PC není spárované s Hubem – nic se neodeslalo.",
        )),
    }
}

/// Blokující volání Hubu mimo hlavní vlákno; chyba česky pro okno chatu podle operace (`chat::chat_error`).
async fn call<T, F>(shared: &Shared, op: Op, f: F) -> Result<T, ChatError>
where
    T: Send + 'static,
    F: FnOnce(&HttpHub) -> Result<T, ApiError> + Send + 'static,
{
    let hub = hub(shared)?;
    tauri::async_runtime::spawn_blocking(move || f(&hub))
        .await
        .unwrap_or_else(|e| Err(ApiError::Network(e.to_string())))
        .map_err(|e| chat::chat_error(op, &e))
}

/// Otevře (nebo vytáhne) okno chatu vedle draka – vlevo, když je vpravo málo místa.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(CHAT) {
        w.show()?;
        w.unminimize()?;
        return w.set_focus();
    }
    let mut builder = WebviewWindowBuilder::new(app, CHAT, WebviewUrl::App("chat.html".into()))
        .title("Jarvis – chat")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(300.0, 360.0)
        .always_on_top(true)
        .visible(true);
    if let Some((x, y)) = place_near_dragon(app) {
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    builder.build()?.set_focus()
}

fn place_near_dragon(app: &AppHandle) -> Option<(f64, f64)> {
    place_window_near_dragon(app, WIDTH, HEIGHT)
}

/// Místo pro okno o velikosti `width` × `height` vedle draka (MRK-244: sdílí ho i okno časovače).
pub fn place_window_near_dragon(app: &AppHandle, width: f64, height: f64) -> Option<(f64, f64)> {
    let w = app.get_webview_window(MASCOT)?;
    let scale = w.scale_factor().ok()?;
    let pos: LogicalPosition<f64> = w.outer_position().ok()?.to_logical(scale);
    let size = w.outer_size().ok()?.to_logical::<f64>(scale);
    let monitor = w.current_monitor().ok().flatten()?;
    let area = monitor.work_area();
    let left = f64::from(area.position.x) / scale;
    let top = f64::from(area.position.y) / scale;
    let right = left + f64::from(area.size.width) / scale;
    let bottom = top + f64::from(area.size.height) / scale;
    Some(place_sized(
        (pos.x, pos.y, size.width, size.height),
        (left, top, right, bottom),
        (width, height),
    ))
}

/// Kam dát okno chatu: vedle draka (vpravo, jinak vlevo), svisle zarovnané se spodkem draka, celé na ploše.
#[cfg(test)]
pub fn place(dragon: (f64, f64, f64, f64), area: (f64, f64, f64, f64)) -> (f64, f64) {
    place_sized(dragon, area, (WIDTH, HEIGHT))
}

fn place_sized(
    dragon: (f64, f64, f64, f64),
    area: (f64, f64, f64, f64),
    (width, height): (f64, f64),
) -> (f64, f64) {
    let (dx, dy, dw, dh) = dragon;
    let (left, top, right, bottom) = area;
    let x = if dx + dw + GAP + width <= right {
        dx + dw + GAP
    } else {
        dx - GAP - width
    };
    let y = dy + dh - height;
    (
        x.clamp(left, (right - width).max(left)),
        y.clamp(top, (bottom - height).max(top)),
    )
}

#[tauri::command]
pub async fn chat_load(
    shared: State<'_, Arc<Shared>>,
    conversation_id: Option<i64>,
) -> Result<ChatView, ChatError> {
    call(&shared, Op::Load, move |h| h.chat_view(conversation_id)).await
}

#[tauri::command]
pub async fn chat_new(shared: State<'_, Arc<Shared>>) -> Result<ChatView, ChatError> {
    call(&shared, Op::New, |h| h.chat_new()).await
}

/// Zpráva Jarvisovi. Během čekání drak přemýšlí, po odpovědi se zaraduje.
#[tauri::command]
pub async fn chat_send(
    shared: State<'_, Arc<Shared>>,
    conversation_id: Option<i64>,
    message: String,
) -> Result<ChatReply, ChatError> {
    let text = chat::clean_message(&message).map_err(ChatError::refused)?;
    lock(&shared.state).chat_waiting += 1;
    let reply = call(&shared, Op::Send, move |h| {
        h.chat_send(conversation_id, &text)
    })
    .await;
    let mut st = lock(&shared.state);
    st.chat_waiting = st.chat_waiting.saturating_sub(1);
    if reply.as_ref().is_ok_and(|r| r.ok) {
        st.chat_replied_at = Some(now_unix());
    }
    reply
}

/// Kouč soustředění: předvyplněná věta o bloku (jednou). Okno ji jen vloží do políčka – odešle uživatel.
#[tauri::command]
pub fn chat_draft() -> Option<String> {
    crate::focus_coach::take_chat_draft()
}

/// Potvrzení návrhu změny – zapíše až Hub (stale check, audit).
#[tauri::command]
pub async fn chat_confirm(
    shared: State<'_, Arc<Shared>>,
    action_id: String,
) -> Result<ActionResult, ChatError> {
    call(&shared, Op::Confirm, move |h| h.chat_confirm(&action_id)).await
}

#[tauri::command]
pub async fn chat_reject(
    shared: State<'_, Arc<Shared>>,
    action_id: String,
) -> Result<ActionResult, ChatError> {
    call(&shared, Op::Reject, move |h| h.chat_reject(&action_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_sits_beside_dragon_and_stays_on_screen() {
        let area = (0.0, 0.0, 1920.0, 1032.0);
        // drak vlevo dole → okno vpravo od něj, spodek zarovnaný
        assert_eq!(place((100.0, 782.0, 170.0, 250.0), area), (282.0, 512.0));
        // drak u pravého okraje → okno vlevo
        let (x, _) = place((1750.0, 782.0, 170.0, 250.0), area);
        assert_eq!(x, 1750.0 - GAP - WIDTH);
        // drak nahoře → okno nevyleze nad plochu
        assert_eq!(place((100.0, 0.0, 170.0, 250.0), area).1, 0.0);
        // druhý monitor se zápornými souřadnicemi
        let (x, y) = place((-300.0, 700.0, 170.0, 250.0), (-1920.0, 0.0, 0.0, 1032.0));
        assert!((-1920.0..=-WIDTH).contains(&x) && y >= 0.0);
    }
}
