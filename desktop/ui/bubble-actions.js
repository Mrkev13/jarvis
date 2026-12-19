// MRK-203: tlačítka v bublině draka – „Hotovo“ a „Odložit“ (po kliknutí volby odložení z Hubu).
// Agent posílá v mascot_state jen `actions = {notice, done, snooze: [{id, label}]}`; položku (ref) drží u sebe, takže
// okno pošle jen identitu bubliny, akci a id volby (notice_action). Zápis i audit dělá Hub, výsledek řekne drak v bublině.

/** Co ukázat: hlavní řádek (Hotovo / Odložit), nebo rozbalené volby odložení. Čistá funkce pro testy. */
export function buttonsFor(actions, expanded) {
  if (!actions) return [];
  const snooze = Array.isArray(actions.snooze) ? actions.snooze.filter((o) => o && o.id && o.label) : [];
  if (expanded && snooze.length) {
    return [...snooze.map((o) => ({ label: o.label, action: "snooze", option: o.id })),
      { label: "Zpět", action: "back", option: null }];
  }
  const out = [];
  if (actions.done) out.push({ label: "Hotovo", action: "done", option: null });
  if (snooze.length) out.push({ label: "Odložit", action: "expand", option: null });
  return out;
}

/** Klíč pro překreslení – stejné akce = nic se nemění (refresh běží každých 1,5 s). */
export const actionsKey = (actions) => JSON.stringify(actions || null);

function mount() {
  const tauri = window.__TAURI__;
  const row = document.getElementById("bubble-actions");
  if (!tauri || !row) return;
  let current = null;
  let key = "null";
  let expanded = false;
  let busy = false;

  const draw = () => {
    row.replaceChildren();
    for (const b of buttonsFor(current, expanded)) {
      const el = document.createElement("button");
      el.type = "button";
      el.textContent = b.label;
      el.disabled = busy;
      if (b.action === "done") el.className = "primary";
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (b.action === "expand" || b.action === "back") {
          expanded = b.action === "expand";
          draw();
          return;
        }
        busy = true;
        draw();
        // identita bubliny: agent odmítne kliknutí, pokud se bublina mezitím vyměnila (Codex review #218)
        tauri.core.invoke("notice_action", { notice: current?.notice ?? "", action: b.action, option: b.option })
          .catch(() => {})
          .finally(() => {
            busy = false;
            document.dispatchEvent(new CustomEvent("jarvis-refresh"));
          });
      });
      row.append(el);
    }
    row.hidden = row.childElementCount === 0;
    // dlouhý text se s tlačítky musí vejít nad draka: s tlačítky max. 3 řádky, při výběru odložení 2
    const bubble = document.getElementById("bubble");
    bubble?.classList.toggle("has-actions", !row.hidden);
    bubble?.classList.toggle("picking", !row.hidden && expanded);
  };

  document.addEventListener("jarvis-actions", (e) => {
    const next = actionsKey(e.detail);
    if (next === key) return;
    key = next;
    current = e.detail || null;
    expanded = false;
    draw();
  });
}

if (typeof document !== "undefined") mount();
