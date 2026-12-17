// MRK-17: postavička Jarvise. Stav z aplikace (mascot_state) každou 1,5 s; klik otevře Hub, tažení přesune okno.
// Jen vlastní příkazy aplikace přes invoke, text přes textContent.
"use strict";

const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
const jarvis = document.getElementById("jarvis");
const bubble = document.getElementById("bubble");

async function refresh() {
  try {
    const v = await invoke("mascot_state");
    jarvis.dataset.mood = v.mood;
    jarvis.title = v.title;
    jarvis.setAttribute("aria-label", `${v.title} – otevřít Hub`);
    bubble.hidden = !v.bubble;
    bubble.textContent = v.bubble || "";
    bubble.classList.toggle("long", (v.bubble || "").length > 90); // ranní pozdrav (MRK-163)
  } catch {
    jarvis.dataset.mood = "warning";
  }
}

// klik vs. tažení: pohyb o víc než 4 px = přesun okna, jinak otevřít Hub
// 3D drak na klik krátce zareaguje (událost jarvis-poke čte mascot3d.js, MRK-179)
const poke = () => {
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
jarvis.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    poke();
  }
});

refresh();
setInterval(refresh, 1500);
