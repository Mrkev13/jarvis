//! Drak jako kouč soustředění – napojení `agent_core::coach` na Windows a okna agenta. Stav kouče je jen
//! v paměti (jako soustředění samo). Pořadí zámků: nejdřív `Shared::state`, pak kouč.

use std::sync::{Mutex, MutexGuard};

use agent_core::agent::AgentState;
use agent_core::coach::{self, Block, Coach};
use tauri::{AppHandle, Emitter, Manager};

use crate::{chat_window, lock, Shared};

static COACH: Mutex<Option<Coach>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut Coach) -> T) -> T {
    let mut guard: MutexGuard<'_, Option<Coach>> = lock(&COACH);
    f(guard.get_or_insert_with(Coach::default))
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Místo `focus::finish_if_due` – navíc si zapamatuje blok k zápisu. Volající drží zámek stavu.
pub fn finish(state: &mut AgentState, now: u64) -> bool {
    with(|c| coach::finish_if_due(state, c, now))
}

pub fn begin(shared: &Shared, minutes: u32) {
    let mut st = lock(&shared.state);
    with(|c| coach::begin(&mut st, c, minutes, now_unix()));
}

pub fn cancel(shared: &Shared) {
    let mut st = lock(&shared.state);
    with(|c| coach::cancel(&mut st, c, now_unix()));
}

/// Blok, který rychlé menu nabízí k zápisu.
pub fn offer(shared: &Shared) -> Option<Block> {
    let st = lock(&shared.state);
    with(|c| coach::offer(&st, c, now_unix()))
}

/// Jednou za sekundu (power smyčka): jen při soustředění se podívá na proces v popředí.
pub fn tick(shared: &Shared) {
    let now = now_unix();
    if !agent_core::focus::active(&lock(&shared.state), now) {
        return;
    }
    let process = platform::foreground_process();
    let mut st = lock(&shared.state);
    with(|c| coach::observe(&mut st, c, process.as_deref(), now));
}

/// Menu „Zapsat blok do Hubu…“: chat s předvyplněnou větou. Odešle až uživatel; zápis jen přes potvrzení v chatu.
pub fn log_block(app: &AppHandle, shared: &Shared) {
    let offset = platform::local_offset_minutes();
    let drafted = {
        let st = lock(&shared.state);
        with(|c| coach::take_draft(&st, c, offset, now_unix()))
    };
    if drafted.is_some() {
        let _ = chat_window::open(app);
        if let Some(w) = app.get_webview_window(chat_window::CHAT) {
            let _ = w.emit("chat-draft", ());
        }
    }
}

/// Věta pro chat (jednou).
pub fn take_chat_draft() -> Option<String> {
    with(|c| c.draft.take())
}

#[cfg(windows)]
mod platform {
    /// Název exe okna v popředí (bez titulku a obsahu; nikam se neposílá).
    pub fn foreground_process() -> Option<String> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        // SAFETY: GetWindowThreadProcessId jen zapíše PID; handle procesu se po dotazu hned zavře
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return None;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == 0 {
            return None;
        }
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        // SAFETY: buffer a jeho délka patří k sobě; funkce zapíše nejvýš `len` znaků
        let ok = unsafe {
            QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
        };
        unsafe { CloseHandle(process) };
        if ok == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit('\\').next().map(str::to_string)
    }

    /// Posun místního času proti UTC v minutách.
    pub fn local_offset_minutes() -> i32 {
        use windows_sys::Win32::Foundation::SYSTEMTIME;
        use windows_sys::Win32::System::SystemInformation::{GetLocalTime, GetSystemTime};
        // SAFETY: funkce jen vyplní předané struktury
        let mut local: SYSTEMTIME = unsafe { std::mem::zeroed() };
        let mut utc: SYSTEMTIME = unsafe { std::mem::zeroed() };
        unsafe {
            GetLocalTime(&mut local);
            GetSystemTime(&mut utc);
        }
        let minutes = |t: &SYSTEMTIME| i32::from(t.wHour) * 60 + i32::from(t.wMinute);
        agent_core::coach::offset_between(
            (local.wYear, local.wMonth, local.wDay),
            (utc.wYear, utc.wMonth, utc.wDay),
            minutes(&local) - minutes(&utc),
        )
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn foreground_process() -> Option<String> {
        None
    }

    /// mimo Windows jen pro vývoj: UTC
    pub fn local_offset_minutes() -> i32 {
        0
    }
}
