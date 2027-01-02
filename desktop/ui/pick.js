// MRK-211: výběr výřezu. Okno posílá jen dva body tažení (CSS px); fyzické pixely podle DPI monitoru počítá agent
// (`agent_core::vision::region::from_drag`). Nic se tu nefotí – snímek udělá agent až po zavření tohoto okna.

function mount() {
  const tauri = window.__TAURI__;
  if (!tauri) return;
  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
  const box = document.getElementById("box");
  const hint = document.getElementById("hint");
  let start = null;

  const cancel = () => invoke("vision_pick_cancel").catch(() => window.close());
  const draw = (a, b) => {
    Object.assign(box.style, {
      left: `${Math.min(a.x, b.x)}px`, top: `${Math.min(a.y, b.y)}px`,
      width: `${Math.abs(a.x - b.x)}px`, height: `${Math.abs(a.y - b.y)}px`,
    });
    box.hidden = false;
  };

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") cancel();
  });
  document.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    cancel();
  });
  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY };
    document.body.setPointerCapture(e.pointerId);
    hint.hidden = true;
  });
  document.addEventListener("pointermove", (e) => {
    if (start) draw(start, { x: e.clientX, y: e.clientY });
  });
  document.addEventListener("pointerup", async (e) => {
    if (!start) return;
    const a = start;
    start = null;
    try {
      await invoke("vision_pick_done", { a: [a.x, a.y], b: [e.clientX, e.clientY] });
    } catch (err) {
      box.hidden = true;
      hint.hidden = false;
      hint.className = "bad";
      hint.textContent = `${typeof err === "string" ? err : err?.text || err} Esc = zrušit.`;
    }
  });
  window.focus();
}

if (typeof document !== "undefined") mount();
