// MRK-242: profily akcí v okně nastavení – editor (kroky jen z výčtu), náhled před spuštěním, výsledek po krocích
// a ukončení. main.js volá window.jarvisProfiles.render(v) při každém obnovení stavu; text jen přes textContent.
import { STEP_KINDS, canAdd, cloneProfiles, makeStep, runSummary, stepLabel } from "./profiles-lib.js";

const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
};

let last = null; // poslední stav z agenta (profile_command)
let lastKey = "";
let draft = null; // rozpracované profily
let dirty = false;

function setDirty(on) {
  dirty = on;
  $("profiles-save").disabled = !on;
  $("profiles-dirty").hidden = !on;
}

function message(text, ok = true) {
  const m = $("profiles-msg");
  m.textContent = text;
  m.className = ok ? "muted" : "bad-text";
}

const command = (cmd) => invoke("profile_command", { command: cmd });

function options(st) {
  return { apps: st.apps || [], pages: st.hub_pages || [], minutes: st.focus_minutes || [] };
}

function valueControl(kind, opts) {
  if (kind === "open_link") return el("input", { type: "url", placeholder: "https://moodle…", maxLength: 300 });
  const select = el("select");
  const list =
    kind === "launch_app" ? opts.apps.map((a) => [a.id, a.name])
    : kind === "open_hub" ? opts.pages
    : opts.minutes.map((m) => [String(m), `${m} min`]);
  for (const [value, label] of list) select.append(el("option", { value, textContent: label }));
  if (!list.length) select.append(el("option", { value: "", textContent: "Seznam aplikací je prázdný", disabled: true }));
  return select;
}

function renderProfile(profile, index, opts) {
  const box = el("details", { className: "profile" });
  box.open = !!renderProfile.open?.has(index);
  box.addEventListener("toggle", () => {
    renderProfile.open ??= new Set();
    if (box.open) renderProfile.open.add(index);
    else renderProfile.open.delete(index);
  });
  const saved = last.profiles.some((p) => p.id === profile.id);
  box.append(el("summary", { textContent: `${profile.name || "Bez názvu"} · ${profile.steps.length} kroků` }));

  const name = el("input", { value: profile.name, maxLength: 40, required: true });
  name.addEventListener("input", () => { profile.name = name.value; setDirty(true); });
  box.append(el("label", {}, "Název", name));

  const steps = el("ol", { className: "list steps" });
  profile.steps.forEach((step, i) => {
    const remove = el("button", { type: "button", className: "ghost", textContent: "Odebrat" });
    remove.setAttribute("aria-label", `Odebrat krok ${i + 1}`);
    remove.addEventListener("click", () => { profile.steps.splice(i, 1); setDirty(true); draw(); });
    steps.append(el("li", {}, el("span", { textContent: stepLabel(step, opts.apps, opts.pages) }), remove));
  });
  box.append(steps);

  const kind = el("select");
  kind.setAttribute("aria-label", "Druh kroku");
  for (const k of STEP_KINDS) kind.append(el("option", { value: k.kind, textContent: k.label }));
  let value = valueControl(kind.value, opts);
  const add = el("button", { type: "button", className: "ghost", textContent: "Přidat krok" });
  const row = el("div", { className: "row" }, kind, value, add);
  kind.addEventListener("change", () => {
    const next = valueControl(kind.value, opts);
    value.replaceWith(next);
    value = next;
  });
  add.addEventListener("click", () => {
    const step = makeStep(kind.value, value.value, opts);
    if (!canAdd(profile, step)) {
      message(step ? "Krok nejde přidat (nejvýš 8 kroků, soustředění jen jednou)." : "Vyplň platnou hodnotu (odkaz jen https://).", false);
      return;
    }
    profile.steps.push(step);
    setDirty(true);
    draw();
  });
  box.append(row);

  const preview = el("button", { type: "button", textContent: "Náhled a spuštění…" });
  preview.disabled = dirty || !saved;
  preview.title = preview.disabled ? "Nejdřív ulož změny" : "";
  preview.addEventListener("click", () => openPreview(profile.id));
  const del = el("button", { type: "button", className: "ghost", textContent: "Smazat profil" });
  del.addEventListener("click", () => { draft.splice(index, 1); setDirty(true); draw(); });
  box.append(el("div", { className: "row" }, preview, del));
  return box;
}

function draw() {
  const opts = options(last);
  const list = $("profiles");
  list.replaceChildren(...draft.map((p, i) => renderProfile(p, i, opts)));
  $("profiles-add").disabled = draft.length >= 8;
}

function renderStatus(run) {
  $("profile-status").textContent = runSummary(run);
  $("profile-end").hidden = !run?.active;
}

function openPreview(id) {
  const profile = last?.profiles.find((p) => p.id === id);
  if (!profile) return;
  const opts = options(last);
  $("preview-title").textContent = `Profil ${profile.name}`;
  $("preview-steps").replaceChildren(...profile.steps.map((s) => el("li", { textContent: stepLabel(s, opts.apps, opts.pages) })));
  $("preview-run").hidden = false;
  $("preview-run").dataset.id = id;
  $("preview-note").textContent = "Spustí se jen tyhle kroky. Aplikace se při ukončení profilu nezavírají.";
  $("profile-preview").showModal();
}

// Překreslit editor jen při skutečné změně (obnova každé 2 s by jinak zavírala rozbalené selecty)
function apply(st, force = false) {
  last = st;
  const key = JSON.stringify([st.profiles, st.apps]);
  if (!dirty && (force || key !== lastKey)) {
    lastKey = key;
    draft = cloneProfiles(st.profiles);
    draw();
  }
  renderStatus(st.run);
}

async function refresh() {
  try {
    apply(await command({ action: "state" }));
  } catch (e) {
    message(String(e), false);
  }
}

$("profiles-add").addEventListener("click", () => {
  draft.push({ id: "", name: `Profil ${draft.length + 1}`, steps: [] });
  setDirty(true);
  draw();
});
$("profiles-save").addEventListener("click", async () => {
  try {
    const st = await command({ action: "save", profiles: draft });
    setDirty(false);
    apply(st, true);
    message("Profily uloženy.");
  } catch (e) {
    message(String(e), false); // agent nic neuložil
  }
});
$("profiles-reset").addEventListener("click", async () => {
  try {
    const st = await command({ action: "reset" });
    setDirty(false);
    apply(st, true);
    message("Vráceny výchozí profily.");
  } catch (e) {
    message(String(e), false);
  }
});
$("profile-end").addEventListener("click", async () => {
  apply(await command({ action: "end" }));
  message("Profil ukončen.");
});
$("preview-run").addEventListener("click", async (e) => {
  e.preventDefault();
  const button = $("preview-run");
  button.disabled = true;
  try {
    const st = await command({ action: "run", id: button.dataset.id });
    apply(st);
    const run = st.run;
    $("preview-steps").replaceChildren(...run.results.map((r) =>
      el("li", { className: r.ok ? "ok-text" : "bad-text", textContent: r.ok ? `✓ ${r.label}` : `✗ ${r.label}: ${r.error}` })));
    $("preview-note").textContent = runSummary(run);
    button.hidden = true;
  } catch (err) {
    $("preview-note").textContent = String(err);
  } finally {
    button.disabled = false;
  }
});
$("preview-close").addEventListener("click", () => $("profile-preview").close());
// z menu draka: náhled profilu (spouští až tlačítko)
tauri.event.listen("jarvis-profile-preview", (e) => openPreview(e.payload));

window.jarvisProfiles = { refresh };
refresh();
