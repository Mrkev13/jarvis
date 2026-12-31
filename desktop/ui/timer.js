// MRK-244: malé okno časovače u draka. Stopky a odpočet drží agent (běží i se zavřeným oknem, konec ohlásí drak);
// okno jen zobrazuje a mezi dotazy dopočítá čas. Směna je stav Hubu (MRK-240): start / pauza / pokračování,
// ukončení a uložení zůstává v Hubu. Text jen přes textContent.

/** 65 000 ms → „1:05“, 3 725 000 ms → „1:02:05“. */
export function clock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Vstup odpočtu → sekundy: „10“ = 10 min, „1:30“ = 1 h 30 min, „90s“ = 90 s. Nesmysl, 0 nebo víc než 24 h = null. */
export function parseCountdown(text) {
  const t = String(text || "").trim().toLowerCase().replace(",", ".");
  let seconds = null;
  let m;
  if ((m = /^(\d{1,2}):([0-5]\d)$/.exec(t))) seconds = Number(m[1]) * 3600 + Number(m[2]) * 60;
  else if ((m = /^(\d+(?:\.\d+)?)\s*(s|sec)$/.exec(t))) seconds = Math.round(Number(m[1]));
  else if ((m = /^(\d+(?:\.\d+)?)\s*(h)$/.exec(t))) seconds = Math.round(Number(m[1]) * 3600);
  else if ((m = /^(\d+(?:\.\d+)?)\s*(m|min)?$/.exec(t))) seconds = Math.round(Number(m[1]) * 60);
  if (!seconds || seconds > 24 * 3600) return null;
  return seconds;
}

/** Zbývá / naměřeno teď: běžící čas se dopočítá od posledního stavu agenta (`at` = kdy okno stav dostalo). */
export function liveMs(baseMs, running, at, now, direction) {
  if (!running) return baseMs;
  const d = Math.max(0, now - at);
  return direction < 0 ? Math.max(0, baseMs - d) : baseMs + d;
}

/**
 * Stav směny z Hubu (`work_timer.view`) → co ukázat: text stavu, naměřený čas a jedno tlačítko
 * (start / pauza / pokračovat). `at` / `now` dopočítají běžící čas bez dalšího dotazu.
 */
export function workView(view, at = 0, now = 0) {
  if (!view || view.status === "idle" || !view.timer) {
    return { status: "Neběží.", ms: null, action: "start", label: "Začít směnu" };
  }
  const base = (Number(view.timer.elapsed_seconds) || 0) * 1000;
  if (view.status === "running") {
    return { status: "Běží.", ms: liveMs(base, true, at, now, 1), action: "pause", label: "Pauza" };
  }
  return { status: "Pauza.", ms: base, action: "resume", label: "Pokračovat" };
}

/** Chyba z agenta (řetězec) → text pro okno. */
export const errorText = (e) => (typeof e === "string" ? e : e?.text || String(e));

function mount() {
  const tauri = window.__TAURI__;
  if (!tauri) return;
  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
  const $ = (id) => document.getElementById(id);
  const error = $("error");
  const showError = (text) => {
    error.hidden = !text;
    error.textContent = text || "";
  };

  let timers = null;
  let timersAt = 0;
  let work = null;
  let workAt = 0;
  let workBusy = false;

  const paint = () => {
    const now = Date.now();
    if (timers) {
      $("sw-time").textContent = clock(liveMs(timers.stopwatch_ms, timers.stopwatch_running, timersAt, now, 1));
      $("sw-toggle").textContent = timers.stopwatch_running ? "Pauza" : timers.stopwatch_ms ? "Pokračovat" : "Spustit";
      const left = liveMs(timers.countdown_left_ms, timers.countdown_running, timersAt, now, -1);
      $("cd-time").textContent = clock(left);
      $("cd-done").hidden = !timers.countdown_done;
      $("cd-toggle").textContent = timers.countdown_running ? "Pauza" : "Spustit";
      $("cd-toggle").disabled = !timers.countdown_running && !timers.countdown_left_ms;
      $("cd-reset").disabled = !timers.countdown_total_ms;
    }
    const w = workView(work, workAt, now);
    $("work-status").textContent = work ? w.status : $("work-status").textContent;
    $("work-time").textContent = w.ms == null ? "–" : clock(w.ms);
    const btn = $("work-toggle");
    btn.hidden = !work;
    btn.textContent = w.label;
    btn.dataset.action = w.action;
    btn.disabled = workBusy;
  };

  const setTimers = (v) => {
    timers = v;
    timersAt = Date.now();
    paint();
  };
  const loadTimers = async () => setTimers(await invoke("timers_state"));
  const act = async (kind, action, seconds) => {
    try {
      setTimers(await invoke("timers_action", { kind, action, seconds: seconds ?? null }));
      showError("");
    } catch (e) {
      showError(errorText(e));
    }
  };

  const loadWork = async () => {
    try {
      work = await invoke("work_timer_state");
      workAt = Date.now();
    } catch (e) {
      work = null;
      $("work-status").textContent = errorText(e);
    }
    paint();
  };

  $("sw-toggle").addEventListener("click", () => act("stopwatch", timers?.stopwatch_running ? "pause" : "start"));
  $("sw-reset").addEventListener("click", () => act("stopwatch", "reset"));
  $("cd-toggle").addEventListener("click", () => act("countdown", timers?.countdown_running ? "pause" : "start"));
  $("cd-reset").addEventListener("click", () => act("countdown", "reset"));
  for (const b of document.querySelectorAll(".presets button")) {
    b.addEventListener("click", async () => {
      await act("countdown", "set", Number(b.dataset.min) * 60);
      await act("countdown", "start");
    });
  }
  $("cd-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const seconds = parseCountdown($("cd-input").value);
    if (!seconds) {
      showError("Zadej minuty (např. 10), h:mm (1:30) nebo sekundy (90s) – nejvýš 24 h.");
      return;
    }
    $("cd-input").value = "";
    await act("countdown", "set", seconds);
  });
  $("work-toggle").addEventListener("click", async () => {
    const action = $("work-toggle").dataset.action;
    workBusy = true;
    paint();
    try {
      work = await invoke("work_timer_action", { action });
      workAt = Date.now();
      showError("");
    } catch (e) {
      // Hub mohl zápis provést i při ztracené odpovědi – jen obnovit stav, nic neopakovat
      showError(errorText(e));
      await loadWork();
    }
    workBusy = false;
    paint();
  });

  // okno se při zavření jen schová; po návratu načíst čerstvý stav (směnu mohl někdo změnit v Hubu nebo telefonu)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      loadTimers();
      loadWork();
    }
  });
  setInterval(paint, 250);
  setInterval(() => !document.hidden && loadTimers(), 5000);
  setInterval(() => !document.hidden && loadWork(), 30000);
  loadTimers();
  loadWork();
}

if (typeof document !== "undefined") mount();
