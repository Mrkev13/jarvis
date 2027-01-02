// MRK-156: okno nastavení Jarvise pro PC. Jen vlastní příkazy aplikace přes window.__TAURI__.core.invoke;
// texty se vkládají přes textContent (žádné innerHTML s daty).
"use strict";

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const $ = (id) => document.getElementById(id);
let busy = false;

function show(el, on) { el.hidden = !on; }

function flash(text, ok = true) {
  const el = ok ? $("notice") : $("error");
  el.textContent = text;
  show(el, true);
  if (ok) setTimeout(() => show(el, false), 4000);
}

function statusOf(v) {
  if (!v.paired) return ["Nespárováno", "idle"];
  if (v.state.unauthorized) return ["Odvoláno v Hubu", "bad"];
  if (v.paused) return ["Pozastaveno", "idle"];
  if (v.state.connected) return ["Připojeno", "ok"];
  return ["Nepřipojeno", "bad"];
}

function powerLabel(p) {
  if (!p) return "";
  const [action, secs] = p;
  const label = { shutdown: "Vypnutí", sleep: "Uspání", lock: "Zamknutí" }[action] || action;
  return secs >= 60 ? `${label} za ${Math.ceil(secs / 60)} min` : `${label} za ${secs} s`;
}

function timeLabel(unix) {
  return new Date(unix * 1000).toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" });
}

function renderApps(apps) {
  const ul = $("apps");
  ul.replaceChildren();
  if (!apps.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "Zatím žádné – klikni na Najít znovu nebo přidej ručně.";
    ul.append(li);
    return;
  }
  for (const a of apps) {
    const li = document.createElement("li");
    const meta = document.createElement("div");
    meta.className = "meta";
    const name = document.createElement("span");
    name.textContent = `${a.name}${a.detected ? " · nalezeno" : ""}`;
    const target = document.createElement("span");
    target.className = "muted";
    target.textContent = a.target;
    target.title = a.target;
    meta.append(name, target);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost";
    remove.textContent = "Odebrat";
    remove.setAttribute("aria-label", `Odebrat ${a.name}`);
    remove.addEventListener("click", () => act(() => invoke("remove_app", { id: a.id })));
    li.append(meta, remove);
    ul.append(li);
  }
}

function renderRecent(recent) {
  const ul = $("recent");
  ul.replaceChildren();
  if (!recent.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "Zatím nic.";
    ul.append(li);
    return;
  }
  for (const r of recent) {
    const li = document.createElement("li");
    const meta = document.createElement("div");
    meta.className = "meta";
    const head = document.createElement("span");
    head.textContent = `${timeLabel(r.at_unix)} · ${r.label}`;
    const msg = document.createElement("span");
    msg.className = r.ok ? "ok-text" : "bad-text";
    msg.textContent = r.message;
    meta.append(head, msg);
    li.append(meta);
    ul.append(li);
  }
}

// MRK-158: stav automatického nahrávání replayů
let replaysDirTouched = false;
let visionTouched = false; // MRK-210
function renderReplays(v) {
  if (!visionTouched) $("vision-blocked").value = (v.vision_blocked || []).join("\n"); // MRK-210
  $("replays-enabled").checked = v.replays_enabled;
  if (!replaysDirTouched) $("replays-dir").value = v.replays_dir_setting || "";
  const parts = [];
  if (!v.replays_enabled) parts.push("Vypnuto.");
  else if (v.replays_dir) parts.push(`Hlídám ${v.replays_dir}.`);
  if (v.replays_uploaded) parts.push(`Nahráno: ${v.replays_uploaded}${v.replays_last ? ` (poslední ${v.replays_last})` : ""}.`);
  if (v.replays_enabled && v.replays_error) parts.push(v.replays_error);
  $("replays-info").textContent = parts.join(" ") || "Nahrají se jen replaye z nových bitev, starší ne.";
}

// MRK-17: postavička na ploše
let webUrlTouched = false;
let volumeTouched = false; // MRK-189: rozpohybovaný posuvník hlasitosti nepřepisovat obnovou
function renderMascot(v) {
  $("mascot-enabled").checked = v.mascot_enabled;
  if (!webUrlTouched) $("web-url").value = v.hub_web_url_setting || "";
  $("web-url-info").textContent = v.hub_web_url ? `Klik na Jarvise otevře ${v.hub_web_url}/ai` : "Adresa se doplní po spárování.";
  // MRK-188: pohyb po ploše a zkratky
  $("dragon-roam").checked = v.mascot_roam;
  $("dragon-windows").checked = v.mascot_windows;
  $("dragon-windows").disabled = !v.mascot_roam;
  $("dragon-dodge").checked = v.mascot_dodge; // MRK-197
  $("dragon-dodge").disabled = !v.mascot_roam;
  $("dragon-anchored").checked = v.mascot_anchored;
  $("dragon-through").checked = v.mascot_click_through;
  $("dragon-reactor").value = v.mascot_reactor || "cyan"; // MRK-199
  $("dragon-rewards").checked = v.mascot_rewards !== false; // MRK-215
  $("dragon-season").checked = v.mascot_season !== false; // MRK-214
  renderWardrobe(v); // MRK-243
  $("dragon-size").value = String(v.mascot_size || 120); // MRK-205
  $("dragon-power").value = v.mascot_power || "smooth";
  $("dragon-sound").checked = !!v.mascot_sound; // MRK-189
  if (!volumeTouched) $("dragon-volume").value = String(v.mascot_volume ?? 60);
  $("dragon-volume-value").textContent = `${$("dragon-volume").value} %`;
  $("dragon-sound-quiet").checked = v.mascot_sound_quiet !== false;
  $("dragon-volume").disabled = $("dragon-sound-quiet").disabled = !v.mascot_sound;
  if (!keysTouched) {
    $("shortcut-home").value = v.shortcut_home || "";
    $("shortcut-hide").value = v.shortcut_hide || "";
  }
  const info = $("shortcut-info");
  info.textContent = v.shortcut_error || "Zkratky fungují kdekoli ve Windows, i bez otevřeného okna. Potřebují Ctrl, Alt nebo Win.";
  info.classList.toggle("bad-text", !!v.shortcut_error);
}

// MRK-188: uloží pohyb, ukotvení, průchozí režim a zkratky najednou (agent je zkontroluje a zaregistruje)
let keysTouched = false;
const saveDragon = (msg) =>
  act(() => invoke("set_dragon", {
    settings: {
      roam: $("dragon-roam").checked,
      windows: $("dragon-windows").checked,
      dodge: $("dragon-dodge").checked,
      anchored: $("dragon-anchored").checked,
      clickThrough: $("dragon-through").checked,
      shortcutHome: $("shortcut-home").value,
      shortcutHide: $("shortcut-hide").value,
    },
  }), msg);

// MRK-191: přehled historie draka (počty z agenta, nic dalšího)
const ANIMATION_LABELS = {
  Idle_Look: "rozhlížení",
  Idle_WingCheck: "kontrola křídel",
  Idle_TailWag: "vrtění ocasem",
  Idle_Stretch: "protahování",
  Idle_Yawn: "zívání",
  Idle_Shake: "oklepání",
};
const czDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  return m ? `${Number(m[3])}. ${Number(m[2])}. ${m[1]}` : "";
};
function renderDragon(d) {
  const ul = $("dragon-stats");
  ul.replaceChildren();
  if (!d) return;
  const rows = [];
  if (d.first_seen) {
    const days = d.days_together ?? 0;
    rows.push(["Spolu od", `${czDate(d.first_seen)}${days ? ` (${days} ${days === 1 ? "den" : days < 5 ? "dny" : "dní"})` : " (dnes)"}`]);
  }
  rows.push(["Interakce", `${d.interactions} (kliknutí ${d.clicks}, pohlazení ${d.pets})`]);
  if (d.favourite_spot) rows.push(["Oblíbené místo", d.favourite_spot]);
  if (d.top_animations?.length)
    rows.push(["Nejčastěji", d.top_animations.map(([n, c]) => `${ANIMATION_LABELS[n] || n} ${c}×`).join(", ")]);
  if (d.milestones) rows.push(["Milníky", String(d.milestones)]);
  for (const [k, v] of rows) {
    const li = document.createElement("li");
    const b = document.createElement("strong");
    b.textContent = `${k}: `;
    li.append(b, v);
    ul.append(li);
  }
}

async function refresh() {
  let v;
  try {
    v = await invoke("get_state");
  } catch (e) {
    flash(String(e), false);
    return;
  }
  const [text, cls] = statusOf(v);
  const pill = $("status");
  pill.textContent = text;
  pill.className = `pill ${cls}`;
  show($("pair-card"), !v.paired || v.state.unauthorized);
  show($("device-card"), v.paired && !v.state.unauthorized);
  if (v.paired) {
    $("device-name").textContent = v.device_name || "Počítač";
    $("device-hub").textContent = v.hub_url;
    $("pause").textContent = v.paused ? "Obnovit" : "Pozastavit";
    $("pause").dataset.paused = v.paused ? "1" : "";
  }
  if (!$("hub-url").value && v.hub_url) $("hub-url").value = v.hub_url;
  const err = v.paired && !v.paused ? v.state.last_error : null;
  if (v.state.unauthorized) {
    $("error").textContent = "Hub tohle zařízení odmítl (odvoláno?). Spáruj ho znovu novým kódem.";
    show($("error"), true);
  } else if (err) {
    $("error").textContent = err;
    show($("error"), true);
  } else {
    show($("error"), false);
  }
  show($("power"), !!v.state.pending_power);
  $("power-label").textContent = powerLabel(v.state.pending_power);
  $("autostart").checked = v.autostart;
  $("auto-update").checked = v.auto_update;
  $("update-status").textContent = v.update_status || "";
  show($("update-status"), !!v.update_status);
  renderReplays(v);
  renderMascot(v);
  renderDragon(v.dragon);
  renderApps(v.apps);
  window.jarvisProfiles?.refresh(); // MRK-242: profily akcí (profiles.js)
  renderRecent(v.state.recent);
  $("version").textContent = `Verze ${v.version}`;
}

async function act(fn, ok) {
  if (busy) return;
  busy = true;
  try {
    const res = await fn();
    if (ok) flash(typeof ok === "function" ? ok(res) : ok);
  } catch (e) {
    flash(String(e), false);
  } finally {
    busy = false;
    refresh();
  }
}

$("pair-form").addEventListener("submit", (e) => {
  e.preventDefault();
  $("pair-submit").disabled = true;
  act(() => invoke("pair", { hubUrl: $("hub-url").value, code: $("code").value, name: $("name").value }), (msg) => msg)
    .finally(() => { $("pair-submit").disabled = false; $("code").value = ""; });
});

$("pause").addEventListener("click", () => act(() => invoke("set_paused", { paused: !$("pause").dataset.paused })));
$("unpair").addEventListener("click", () => {
  if (confirm("Odpárovat tenhle počítač? V Hubu ho pak ještě odvolej.")) act(() => invoke("unpair"), "Odpárováno.");
});
$("power-cancel").addEventListener("click", () => act(() => invoke("cancel_power"), "Časovač zrušen."));
$("detect").addEventListener("click", () => act(() => invoke("detect_apps"), (n) => `Nalezeno aplikací: ${n}`));
$("replays-enabled").addEventListener("change", (e) =>
  act(() => invoke("set_replays", { enabled: e.target.checked, dir: $("replays-dir").value })));
$("replays-dir").addEventListener("input", () => { replaysDirTouched = true; });
// MRK-210: vlastní zakázaná okna pro „Ukázat Jarvisovi“
$("vision-blocked").addEventListener("input", () => { visionTouched = true; });
$("vision-form").addEventListener("submit", (e) => {
  e.preventDefault();
  act(async () => {
    const n = await invoke("set_vision_blocked", { text: $("vision-blocked").value });
    visionTouched = false;
    return n;
  }, (n) => (n ? `Seznam uložen (${n}).` : "Seznam vyprázdněn – platí jen vestavěná pravidla."));
});
$("replays-form").addEventListener("submit", (e) => {
  e.preventDefault();
  act(() => invoke("set_replays", { enabled: $("replays-enabled").checked, dir: $("replays-dir").value }), "Složka uložena.")
    .then(() => { replaysDirTouched = false; });
});
$("dragon-reset").addEventListener("click", () => {
  if (confirm("Smazat historii draka? Počty, oblíbené místo i milníky začnou od nuly."))
    act(() => invoke("reset_dragon_history"), "Historie draka smazána.");
});
$("mascot-enabled").addEventListener("change", (e) =>
  act(() => invoke("set_mascot", { enabled: e.target.checked, webUrl: $("web-url").value })));
$("web-url").addEventListener("input", () => { webUrlTouched = true; });
$("mascot-form").addEventListener("submit", (e) => {
  e.preventDefault();
  act(() => invoke("set_mascot", { enabled: $("mascot-enabled").checked, webUrl: $("web-url").value }), "Adresa uložena.")
    .then(() => { webUrlTouched = false; });
});
for (const id of ["dragon-roam", "dragon-windows", "dragon-dodge", "dragon-anchored", "dragon-through"]) $(id).addEventListener("change", () => saveDragon());
$("dragon-reactor").addEventListener("change", (e) =>
  act(() => invoke("set_dragon_look", { reactor: e.target.value }), "Barva reaktoru uložena."));
$("dragon-rewards").addEventListener("change", (e) =>
  act(() => invoke("set_dragon_rewards", { on: e.target.checked }), e.target.checked ? "Odznaky zapnuté." : "Odznaky vypnuté."));
// MRK-243: inventář – předměty z agenta (zamčené jsou vidět, ale nejdou vybrat); výběr se uloží v configu agenta
function renderWardrobe(v) {
  const sel = $("dragon-accessory");
  const items = Array.isArray(v.mascot_inventory) ? v.mascot_inventory : [];
  const key = JSON.stringify(items);
  if (sel.dataset.items !== key) {
    sel.dataset.items = key;
    for (const o of [...sel.options]) if (o.value !== "auto" && o.value !== "none") o.remove();
    for (const it of items) {
      const o = document.createElement("option");
      o.value = it.id;
      o.textContent = it.available ? it.label : `${it.label} – zamčeno`;
      o.disabled = !it.available;
      sel.append(o);
    }
  }
  sel.value = v.mascot_accessory || "auto";
  $("dragon-perch").value = v.mascot_perch || "none";
}
const saveWardrobe = (msg) =>
  act(() => invoke("set_dragon_wardrobe", { accessory: $("dragon-accessory").value, perch: $("dragon-perch").value }), msg);
$("dragon-accessory").addEventListener("change", () => saveWardrobe("Doplněk uložen."));
$("dragon-perch").addEventListener("change", () => saveWardrobe("Bidýlko uloženo."));
$("dragon-season").addEventListener("change", (e) =>
  act(() => invoke("set_dragon_season", { on: e.target.checked }), e.target.checked ? "Sezónní doplňky zapnuté." : "Sezónní doplňky vypnuté."));
// MRK-205: velikost a režim výkonu draka
const saveDisplay = (msg) =>
  act(() => invoke("set_dragon_display", { size: Number($("dragon-size").value), power: $("dragon-power").value }), msg);
$("dragon-size").addEventListener("change", () => saveDisplay("Velikost draka uložena."));
$("dragon-power").addEventListener("change", () => saveDisplay("Režim výkonu uložen."));
// MRK-189: zvuky draka; posuvník ukazuje hodnotu hned, ukládá se až po puštění
const saveSound = (msg) =>
  act(() => invoke("set_dragon_sound", {
    on: $("dragon-sound").checked,
    volume: Number($("dragon-volume").value),
    quiet: $("dragon-sound-quiet").checked,
  }), msg);
$("dragon-sound").addEventListener("change", () => saveSound("Zvuky draka uloženy."));
$("dragon-sound-quiet").addEventListener("change", () => saveSound("Ztlumení uloženo."));
$("dragon-volume").addEventListener("input", () => {
  volumeTouched = true;
  $("dragon-volume-value").textContent = `${$("dragon-volume").value} %`;
});
$("dragon-volume").addEventListener("change", () => {
  volumeTouched = false; // ukládá se právě zobrazená hodnota, obnova ji smí zase nastavit
  saveSound("Hlasitost uložena.");
});
// MRK-205: měření výkonu – tabulka podle stavu draka, kopírování jako Markdown
let perfMarkdown = "";
const fmt = (x) => (x === null || x === undefined ? "–" : String(x).replace(".", ","));
async function renderPerf() {
  try {
    const r = await invoke("perf_report");
    perfMarkdown = r.markdown;
    const body = $("perf-table").querySelector("tbody");
    body.replaceChildren();
    for (const row of r.rows) {
      if (!row.samples) continue;
      const tr = document.createElement("tr");
      for (const text of [row.label, row.samples, `${fmt(row.cpu_avg)} / ${fmt(row.cpu_max)} %`, `${fmt(row.ram_avg)} MB`, fmt(row.fps_avg)]) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.append(td);
      }
      body.append(tr);
    }
    const since = r.since ? new Date(r.since * 1000).toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" }) : null;
    $("perf-info").textContent = !r.supported
      ? "Měření funguje jen na Windows."
      : body.childElementCount
        ? `Měří se od ${since}. CPU je podíl výkonu celého počítače (všechna jádra = 100 %).`
        : "Zatím nic naměřeno – první hodnoty přijdou do 10 s.";
  } catch (e) {
    $("perf-info").textContent = String(e);
  }
}
$("perf-refresh").addEventListener("click", renderPerf);
$("perf-reset").addEventListener("click", () => act(() => invoke("perf_reset"), "Měření začíná znovu.").then(renderPerf));
$("perf-copy").addEventListener("click", () =>
  act(() => navigator.clipboard.writeText(perfMarkdown), "Tabulka zkopírovaná."));
renderPerf();
for (const id of ["shortcut-home", "shortcut-hide"]) $(id).addEventListener("input", () => { keysTouched = true; });
$("dragon-keys-form").addEventListener("submit", (e) => {
  e.preventDefault();
  saveDragon("Zkratky uloženy.").then(() => { keysTouched = false; });
});
$("dragon-home").addEventListener("click", () => act(() => invoke("dragon_home")));
$("autostart").addEventListener("change", (e) => act(() => invoke("set_autostart", { enabled: e.target.checked })));
$("auto-update").addEventListener("change", (e) => act(() => invoke("set_auto_update", { enabled: e.target.checked })));
$("check-update").addEventListener("click", () => act(() => invoke("check_update_now")));
$("app-form").addEventListener("submit", (e) => {
  e.preventDefault();
  act(() => invoke("add_app", {
    name: $("app-name").value, target: $("app-target").value, args: $("app-args").value, process: $("app-process").value,
  }), "Aplikace přidána.").then(() => $("app-form").reset());
});

refresh();
setInterval(refresh, 2000);
