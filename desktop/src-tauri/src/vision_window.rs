//! MRK-209 (Vision 3): „Ukázat Jarvisovi…“ z rychlého menu draka. Agent vyfotí naposledy aktivní okno (nikdy okno
//! Jarvise), ukáže náhled v okně `vision`, uživatel zakryje citlivá místa, napíše otázku a klikne Odeslat. Teprve
//! pak jde snímek do Hubu (`POST /device/agent/vision`); odpověď přijde do chatu u draka (MRK-204).
//!
//! Snímek drží jen paměť agenta (`agent_core::vision::Slot`); náhled jde do okna jako bajty (v okně `blob:` URL).
//! Zrušit i zavření okna snímek zahodí. Logika a testy „bez Odeslat nic neodchází“ jsou v `agent_core::vision`.

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use agent_core::chat::ChatError;
use agent_core::vision::{self, guard, Cover, Shot, Slot, VisionApi, VisionReply, VisionSettings};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::{capture, chat_window, load_token, lock, system, Shared};

pub const VISION: &str = "vision";
const WIDTH: f64 = 760.0;
const HEIGHT: f64 = 640.0;
/// Jak často se ptát Hubu, jestli je funkce zapnutá (jen když je místní ochrana hotová).
const SETTINGS_EVERY: Duration = Duration::from_secs(300);

/// Stav „Ukázat Jarvisovi“ mimo `Shared` (spravuje ho Tauri: `app.manage`).
#[derive(Default)]
pub struct VisionShared {
    slot: Mutex<Slot>,
    /// proč se snímek nepovedl (okno náhledu to ukáže místo obrázku)
    error: Mutex<Option<String>>,
    /// naposledy aktivní okno, které není Jarvisovo (jen identita, žádný obsah ani titulek)
    last_window: Mutex<Option<u64>>,
    /// nastavení z Hubu (`GET /device/agent/vision`); None = zatím nezjištěno
    settings: Mutex<Option<VisionSettings>>,
}

impl VisionShared {
    /// Nabídnout položku v menu? Jen se zapnutím v Hubu (výchozí vypnuto).
    pub fn offered(&self) -> bool {
        vision::offered(lock(&self.settings).as_ref())
    }
}

/// Každou sekundu z `power_loop`: zapamatuje si okno v popředí, pokud není Jarvisovo. Kliknutí na draka pak
/// nevyfotí draka, ale okno, ve kterém uživatel naposledy pracoval.
pub fn track_foreground(app: &AppHandle) {
    if let Some(id) = system::foreground_window() {
        *lock(&app.state::<VisionShared>().last_window) = Some(id);
    }
}

/// Vlákno: čas od času zjistí, jestli je funkce v Hubu zapnutá (výchozí vypnuto – pak položka v menu není).
pub fn settings_loop(shared: Arc<Shared>, app: AppHandle) {
    loop {
        let url = lock(&shared.config).hub_url.clone();
        let fresh = match load_token() {
            Some(token) if !url.is_empty() => agent_core::client::HttpHub::new(&url, &token)
                .vision_settings()
                .ok(),
            _ => None,
        };
        *lock(&app.state::<VisionShared>().settings) = fresh;
        std::thread::sleep(SETTINGS_EVERY);
    }
}

/// Akce uživatele z menu: vyfotit a otevřít náhled. Jediný vstup snímání – žádný časovač ani příkaz z Hubu.
/// MRK-210: zakázané nebo neznámé okno se nevyfotí; snímek projde místním OCR a citlivá místa se zakryjí dřív,
/// než je uvidí i okno náhledu. Když OCR nejde, náhled se ukáže, ale odeslat nepůjde.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let vs = app.state::<VisionShared>();
        let target = *lock(&vs.last_window);
        let user = lock(&app.state::<Arc<Shared>>().config)
            .vision_blocked
            .clone();
        let result = match target {
            Some(id) => guard::guarded_shot(
                capture::window_info(id).as_ref(),
                &user,
                || capture::capture_window(id),
                capture::ocr,
            ),
            None => Err(
                "Nevím, které okno ukázat. Klikni do okna, které chceš ukázat, a zkus to znovu."
                    .into(),
            ),
        };
        show_result(&app, result);
    });
}

/// Uloží výsledek snímku (nebo důvod, proč není) a otevře náhled. Sdílí snímek okna i výřez (MRK-211).
pub(crate) fn show_result(
    app: &AppHandle,
    result: Result<(vision::Frame, guard::Protection), String>,
) {
    let vs = app.state::<VisionShared>();
    match result {
        Ok((frame, protection)) => {
            lock(&vs.slot).put(frame, protection);
            *lock(&vs.error) = None;
        }
        Err(e) => {
            lock(&vs.slot).clear();
            *lock(&vs.error) = Some(e);
        }
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = open(&handle);
    });
}

fn open(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(VISION) {
        // okno už je otevřené se starším snímkem (ten je nahrazený) – načte nový
        w.emit("vision-shot", ())?;
        w.show()?;
        w.unminimize()?;
        return w.set_focus();
    }
    WebviewWindowBuilder::new(app, VISION, WebviewUrl::App("vision.html".into()))
        .title("Ukázat Jarvisovi")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(480.0, 420.0)
        .always_on_top(true)
        .center()
        .visible(true)
        .build()?
        .set_focus()
}

/// Zavření okna náhledu = Zrušit (volá `on_window_event` v `main`). Okno se opravdu zavře, ne jen schová.
pub fn closed(app: &AppHandle) {
    lock(&app.state::<VisionShared>().slot).clear();
    *lock(&app.state::<VisionShared>().error) = None;
}

#[derive(Serialize)]
pub struct VisionView {
    shot: Option<Shot>,
    error: Option<String>,
    quick: [&'static str; 3],
    max_question: usize,
}

#[tauri::command]
pub fn vision_current(vs: State<'_, VisionShared>) -> VisionView {
    VisionView {
        shot: lock(&vs.slot).shot(),
        error: lock(&vs.error).clone(),
        quick: vision::QUICK_QUESTIONS,
        max_question: agent_core::chat::MAX_MESSAGE,
    }
}

/// Náhled (JPEG) jako bajty – okno z nich udělá `blob:` URL; nic se nezapisuje na disk.
#[tauri::command]
pub fn vision_preview(
    vs: State<'_, VisionShared>,
    id: u64,
) -> Result<tauri::ipc::Response, String> {
    lock(&vs.slot)
        .preview(id)
        .map(tauri::ipc::Response::new)
        .ok_or_else(|| "Snímek už není k dispozici.".into())
}

#[tauri::command]
pub fn vision_cancel(app: AppHandle, vs: State<'_, VisionShared>, id: u64) {
    lock(&vs.slot).cancel(id);
    if let Some(w) = app.get_webview_window(VISION) {
        let _ = w.close();
    }
}

/// Odeslat: jediné místo, odkud snímek odchází. Drak mezitím přemýšlí; po odpovědi se zaraduje, okno náhledu se
/// zavře a otevře se chat u draka s konverzací, do které Hub odpověď zapsal.
#[tauri::command]
pub async fn vision_send(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    id: u64,
    question: String,
    covers: Vec<Cover>,
) -> Result<VisionReply, ChatError> {
    let hub = chat_window::hub(&shared)?;
    lock(&shared.state).chat_waiting += 1;
    let worker = app.clone();
    let reply = tauri::async_runtime::spawn_blocking(move || {
        let vs = worker.state::<VisionShared>();
        vision::submit(&vs.slot, id, &hub, &question, &covers, None)
    })
    .await
    .unwrap_or_else(|_| Err(ChatError::refused("Odeslání selhalo – nic se neodeslalo.")));
    {
        let mut st = lock(&shared.state);
        st.chat_waiting = st.chat_waiting.saturating_sub(1);
        if reply.as_ref().is_ok_and(|r| r.ok) {
            st.chat_replied_at = Some(now_unix());
        }
    }
    if let Ok(r) = &reply {
        if let Some(w) = app.get_webview_window(VISION) {
            let _ = w.close();
        }
        let _ = chat_window::open(&app);
        if let (Some(conv), Some(w)) =
            (r.conversation_id, app.get_webview_window(chat_window::CHAT))
        {
            // MRK-212: s odpovědí jde i případný návrh připomínky – chat ho jen nabídne
            let payload = serde_json::json!({
                "conversation_id": conv,
                "suggestion": r.suggestion,
            });
            let _ = w.emit("chat-conversation", payload);
        }
    }
    reply
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
