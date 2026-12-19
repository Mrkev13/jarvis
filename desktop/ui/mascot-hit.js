// MRK-198: průchozí kliknutí přes průhledné části okna postavičky. Dvakrát za sekundu si od 3D draka vyžádá
// průhlednost posledního snímku (jarvis-alpha-request → jarvis-alpha), přidá bublinu a změněnou masku pošle agentovi.
// Bez WebGL (SVG) je drakem celé tlačítko. Agent pak sám hlídá kurzor a přepíná průchodnost okna.
import { dilate, emptyMask, encode, markAlpha, markRect } from "./hit-mask.js";

const tauri = window.__TAURI__;
const jarvis = document.getElementById("jarvis");
const bubble = document.getElementById("bubble");
const canvas = document.getElementById("jarvis3d");

let last = "";
let dragon = null; // maska draka z posledního snímku 3D (už rozšířená o okraj)

const rectOf = (el) => el.getBoundingClientRect();

function fromAlpha(alpha) {
  const mask = emptyMask(window.innerWidth, window.innerHeight);
  const r = rectOf(canvas);
  markAlpha(mask, alpha.data, alpha.width, alpha.height, r.left, r.top, r.width, r.height);
  return dilate(mask);
}

function fromButton() {
  const mask = emptyMask(window.innerWidth, window.innerHeight);
  const r = rectOf(jarvis);
  return markRect(mask, r.left, r.top, r.width, r.height);
}

function publish() {
  const base = jarvis.classList.contains("has-3d") && dragon ? dragon : fromButton();
  const out = { ...base, bits: base.bits.slice() };
  if (!bubble.hidden) {
    const b = rectOf(bubble);
    markRect(out, b.left, b.top, b.width, b.height);
  }
  const enc = encode(out);
  const key = `${enc.cols}x${enc.rows}:${enc.bits}`;
  if (key === last) return;
  last = key;
  tauri.core.invoke("set_hit_mask", { mask: enc }).catch(() => {});
}

// 3D drak odpoví hned po dalším vykresleném snímku (data platí jen během události)
jarvis.addEventListener("jarvis-alpha", (e) => {
  dragon = fromAlpha(e.detail);
  publish();
});

// bublina a SVG postavička se kontrolují dvakrát za sekundu; 3D drak pošle nový snímek, až nějaký vykreslí
// (při omezeném pohybu jen při změně výrazu – mezitím platí poslední maska)
setInterval(() => {
  if (document.hidden) return;
  if (jarvis.classList.contains("has-3d")) jarvis.dispatchEvent(new CustomEvent("jarvis-alpha-request"));
  publish();
}, 500);
