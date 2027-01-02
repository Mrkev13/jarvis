// MRK-17: postavička Jarvise. Stav z aplikace (mascot_state) každou 1,5 s; klik otevře Hub, tažení přesune okno.
// Jen vlastní příkazy aplikace přes invoke, text přes textContent.
"use strict";

const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
const jarvis = document.getElementById("jarvis");
const bubble = document.getElementById("bubble");
const bubbleText = document.getElementById("bubble-text");

let lastPersonality = "";

// MRK-205: velikost draka – agent mění velikost okna, obsah se přepočítá podle jeho šířky (základ 170 px)
const fitSize = () => {
  const k = Math.min(2, Math.max(0.5, (window.innerWidth || 170) / 170));
  document.documentElement.style.setProperty("--k", String(k));
};
fitSize();
window.addEventListener("resize", fitSize);
let lastLife = "";
let lastMilestone = null;

async function refresh() {
  try {
    const v = await invoke("mascot_state");
    jarvis.dataset.mood = v.mood;
    jarvis.title = v.title;
    jarvis.setAttribute("aria-label", `${v.title} – otevřít Hub`);
    bubble.hidden = !v.bubble;
    bubbleText.textContent = v.bubble || "";
    bubble.classList.toggle("long", (v.bubble || "").length > 90); // ranní pozdrav (MRK-163)
    // MRK-203: tlačítka bubliny (bubble-actions.js) – jen u termínu z Hubu, který jde vyřídit
    document.dispatchEvent(new CustomEvent("jarvis-actions", { detail: (v.bubble && v.actions) || null }));
    // MRK-185: osobnost pro řeč těla 3D draka (mascot3d.js) – jen při změně
    const p = JSON.stringify([v.personality || null, v.personality_rev || 0]);
    if (p !== lastPersonality) {
      lastPersonality = p;
      jarvis.dataset.personality = JSON.stringify({ traits: v.personality || null, rev: v.personality_rev || 0 });
      jarvis.dispatchEvent(new CustomEvent("jarvis-personality"));
    }
    // MRK-205: režim výkonu (mascot3d.js podle něj volí snímky za s a rozlišení)
    if (jarvis.dataset.power !== (v.power || "smooth")) jarvis.dataset.power = v.power || "smooth";
    // MRK-189: zvuky (dragon-sounds.js) – zapnuto, hlasitost, ticho (noc / Nerušit) z agenta
    const snd = JSON.stringify(v.sound || null);
    if (jarvis.dataset.sound !== snd) jarvis.dataset.sound = snd;
    // MRK-215: odznaky za úspěšný týden („games,habits“; prázdné = žádný)
    const rewards = (v.rewards || []).join(",");
    if ((jarvis.dataset.rewards || "") !== rewards) jarvis.dataset.rewards = rewards;
    // MRK-214: sezónní doplňky (výchozí zapnuto; mascot3d.js je přidá podle data v Praze)
    const season = v.season === false ? "off" : "on";
    if (jarvis.dataset.season !== season) jarvis.dataset.season = season;
    // MRK-243: doplněk z inventáře a bidýlko (agent posílá už ověřené hodnoty; výchozí = beze změny vzhledu)
    const accessory = v.accessory || "auto";
    if (jarvis.dataset.accessory !== accessory) jarvis.dataset.accessory = accessory;
    const perch = v.perch || "none";
    if (jarvis.dataset.perch !== perch) jarvis.dataset.perch = perch;
    // MRK-199: klidová barva reaktoru z nastavení (mascot3d.js ji čte při každém snímku)
    if (jarvis.dataset.reactor !== (v.reactor || "cyan")) jarvis.dataset.reactor = v.reactor || "cyan";
    // MRK-180: denní doba, únava a návrat k PC pro 3D draka – jen při změně
    const l = JSON.stringify(v.life || null);
    if (l !== lastLife) {
      lastLife = l;
      jarvis.dataset.life = l;
      jarvis.dispatchEvent(new CustomEvent("jarvis-life"));
    }
    // MRK-191: nový milník (bublinu ukazuje agent) → drak oslaví; první načtení stav jen zapamatuje
    const m = v.milestone_rev || 0;
    if (lastMilestone !== null && m !== lastMilestone) jarvis.dispatchEvent(new CustomEvent("jarvis-milestone"));
    lastMilestone = m;
  } catch {
    jarvis.dataset.mood = "warning";
  }
}

// klik vs. tažení: pohyb o víc než 4 px = přesun okna, jinak otevřít Hub
// 3D drak na klik krátce zareaguje (událost jarvis-poke čte mascot3d.js, MRK-179)
// MRK-191: historie interakcí – agent si drží jen počty (klik, pohlazení, přehrané animace)
const record = (kind, name) => invoke("dragon_record", { kind, name: name ?? null }).catch(() => {});
jarvis.addEventListener("jarvis-record", (e) => record(e.detail?.kind, e.detail?.name));
const poke = () => {
  record("click");
  jarvis.dispatchEvent(new CustomEvent("jarvis-poke"));
  invoke("open_hub").catch(() => {});
};
let down = null;
jarvis.addEventListener("pointerdown", (e) => {
  if (e.button === 0) down = { x: e.screenX, y: e.screenY, dragging: false };
});
jarvis.addEventListener("pointermove", (e) => {
  if (!down || down.dragging) return;
  if (Math.abs(e.screenX - down.x) + Math.abs(e.screenY - down.y) > 4) {
    down.dragging = true;
    tauri.window.getCurrentWindow().startDragging().catch(() => {});
  }
});
jarvis.addEventListener("pointerup", () => {
  const wasClick = down && !down.dragging;
  down = null;
  if (wasClick) poke();
});
// MRK-202: rychlé menu draka (pravé tlačítko, klávesa Menu / Shift+F10); jinde v okně žádné menu WebView
document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (e.target instanceof Node && jarvis.contains(e.target)) invoke("dragon_menu").catch(() => {});
});
jarvis.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    poke();
  }
});

// MRK-188: pohyb po ploše – fáze z agenta (chůze, vzlet, let, přistání, klid) předá 3D drakovi
tauri.event
  .listen("jarvis-roam", (e) => jarvis.dispatchEvent(new CustomEvent("jarvis-roam", { detail: e.payload })))
  .catch(() => {});
// omezený pohyb ve Windows (Usnadnění → Efekty animace) = drak sám nikam nechodí
const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
const reportMotion = () => invoke("set_reduced_motion", { reduced: reduce.matches }).catch(() => {});
reduce.addEventListener("change", reportMotion);
reportMotion();

refresh();
setInterval(refresh, 1500);
// MRK-203: po kliknutí na tlačítko bubliny hned ukázat odpověď draka
document.addEventListener("jarvis-refresh", () => refresh());
