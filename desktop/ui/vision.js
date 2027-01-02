// MRK-209: náhled snímku pro Jarvise. Snímek drží agent v paměti; sem přijde jen náhled jako bajty → `blob:` URL
// (po zavření / novém snímku revokovaná). Zakrytí se posílá jako podíly šířky a výšky; agent je vypálí do pixelů
// ještě před kódováním. MRK-210: automatická zakrytí z místního OCR jsou už vypálená v náhledu; když OCR nejde,
// Odeslat je vypnuté (fail closed). Bez kliknutí na „Odeslat Jarvisovi“ se nic neodešle; Zrušit i zavření okna snímek zahodí.

/** Obdélník tažení (dva body v pixelech zobrazeného obrázku) → zakrytí jako podíl 0–1, oříznuté na obrázek.
 *  Příliš malé (omylem kliknutí) → null. Čistá funkce pro testy. */
export function coverFrom(a, b, width, height, minPx = 4) {
  if (!(width > 0 && height > 0)) return null;
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const x0 = clamp(Math.min(a.x, b.x), width);
  const x1 = clamp(Math.max(a.x, b.x), width);
  const y0 = clamp(Math.min(a.y, b.y), height);
  const y1 = clamp(Math.max(a.y, b.y), height);
  if (x1 - x0 < minPx || y1 - y0 < minPx) return null;
  return { x: x0 / width, y: y0 / height, w: (x1 - x0) / width, h: (y1 - y0) / height };
}

export function errorOf(e) {
  if (e && typeof e === "object" && typeof e.text === "string") return { text: e.text, unsure: !!e.unsure };
  return { text: String(e), unsure: false };
}

function mount() {
  const tauri = window.__TAURI__;
  if (!tauri) return;
  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
  const $ = (id) => document.getElementById(id);
  const status = $("status");
  const shotBox = $("shot");
  const image = $("image");
  const coversBox = $("covers");
  const error = $("error");
  const question = $("question");
  const send = $("send");
  const cancel = $("cancel");
  const undo = $("undo");
  const quick = $("quick");
  const form = $("composer");

  const auto = $("auto");
  const state = { id: null, covers: [], url: null, sending: false, done: false, blocked: null };

  const showError = (text) => {
    error.hidden = !text;
    error.textContent = text || "";
  };
  const dropUrl = () => {
    if (state.url) URL.revokeObjectURL(state.url);
    state.url = null;
    image.removeAttribute("src");
  };
  // obrázek se vejde do místa, které zbývá po bannerech (zakrytí jsou v procentech, takže sedí i po změně)
  const stage = $("stage");
  const fit = () => {
    image.style.maxHeight = `${Math.max(120, stage.clientHeight - 24)}px`;
  };
  window.addEventListener("resize", fit);
  const render = () => {
    coversBox.replaceChildren();
    for (const c of state.covers) {
      const d = document.createElement("div");
      d.className = "cover";
      Object.assign(d.style, { left: `${c.x * 100}%`, top: `${c.y * 100}%`, width: `${c.w * 100}%`, height: `${c.h * 100}%` });
      coversBox.append(d);
    }
    const ready = state.id !== null && !state.sending && !state.done;
    // MRK-210: fail closed – bez místní kontroly textu Odeslat nejde
    send.disabled = !ready || !!state.blocked || !question.value.trim();
    undo.disabled = !ready || !state.covers.length;
    for (const b of quick.querySelectorAll("button")) b.disabled = !ready;
    question.disabled = !ready;
    fit();
  };

  const load = async () => {
    dropUrl();
    state.id = null;
    state.covers = [];
    state.done = false;
    state.blocked = null;
    auto.hidden = true;
    showError("");
    shotBox.hidden = true;
    status.hidden = false;
    status.textContent = "Načítám snímek…";
    let view;
    try {
      view = await invoke("vision_current");
    } catch (e) {
      view = { shot: null, error: errorOf(e).text, quick: [] };
    }
    if (!quick.childElementCount) {
      for (const q of view.quick || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ghost";
        b.textContent = q;
        b.addEventListener("click", () => {
          question.value = q;
          render();
          question.focus();
        });
        quick.append(b);
      }
    }
    if (!view.shot) {
      status.textContent = view.error || "Snímek není k dispozici.";
      render();
      return;
    }
    try {
      const bytes = await invoke("vision_preview", { id: view.shot.id });
      state.url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }));
      image.src = state.url;
      state.id = view.shot.id;
      state.blocked = view.shot.blocked || null;
      // MRK-210: co místní ochrana sama zakryla (už vypálené do obrázku – nejde sundat)
      if (view.shot.auto_redactions > 0) {
        auto.textContent = `Automaticky zakryto: ${(view.shot.notes || []).join(", ")}. Tohle zakrytí nejde sundat – když obrázek bez toho nedává smysl, vyfoť jiné okno.`;
        auto.hidden = false;
      }
      if (state.blocked) showError(state.blocked);
      status.hidden = true;
      shotBox.hidden = false;
    } catch (e) {
      status.textContent = errorOf(e).text;
    }
    render();
    question.focus();
  };

  // kreslení zakrytí tažením přes obrázek
  let start = null;
  let ghost = null;
  const point = (e) => {
    const r = image.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
  };
  shotBox.addEventListener("pointerdown", (e) => {
    if (state.id === null || state.sending || e.button !== 0) return;
    start = point(e);
    shotBox.setPointerCapture(e.pointerId);
    ghost = document.createElement("div");
    ghost.className = "cover drawing";
    coversBox.append(ghost);
  });
  shotBox.addEventListener("pointermove", (e) => {
    if (!start || !ghost) return;
    const c = coverFrom(start, point(e), start.w, start.h, 0);
    if (!c) return;
    Object.assign(ghost.style, { left: `${c.x * 100}%`, top: `${c.y * 100}%`, width: `${c.w * 100}%`, height: `${c.h * 100}%` });
  });
  const finish = (e) => {
    if (!start) return;
    const c = coverFrom(start, point(e), start.w, start.h);
    start = null;
    ghost = null;
    if (c) state.covers.push(c);
    render();
  };
  shotBox.addEventListener("pointerup", finish);
  shotBox.addEventListener("pointercancel", () => {
    start = null;
    ghost = null;
    render();
  });

  undo.addEventListener("click", () => {
    state.covers.pop();
    render();
  });
  question.addEventListener("input", render);
  question.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  const close = () => {
    dropUrl();
    invoke("vision_cancel", { id: state.id ?? 0 }).catch(() => window.close());
  };
  cancel.addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !state.sending) close();
  });
  window.addEventListener("pagehide", dropUrl);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = question.value.trim();
    if (state.id === null || state.sending || state.done || !text) return;
    state.sending = true;
    showError("");
    send.textContent = "Jarvis se dívá…";
    render();
    try {
      // úspěch: agent okno zavře a otevře chat u draka s odpovědí
      await invoke("vision_send", { id: state.id, question: text, covers: state.covers });
      dropUrl();
    } catch (err) {
      const x = errorOf(err);
      // snímek už agent zahodil (posílá se jen jednou) – nový pokus = nový snímek z menu draka
      state.done = true;
      dropUrl();
      shotBox.hidden = true;
      status.hidden = false;
      status.textContent = x.unsure
        ? "Odpověď se ztratila. Výsledek najdeš v chatu Jarvise v Hubu."
        : "Snímek se neodeslal. Nový uděláš z menu draka: Ukázat Jarvisovi…";
      showError(x.text);
      cancel.textContent = "Zavřít";
    }
    state.sending = false;
    send.textContent = "Odeslat Jarvisovi";
    render();
  });

  tauri.event?.listen?.("vision-shot", () => {
    if (!state.sending) load();
  });
  load();
}

if (typeof document !== "undefined") mount();
