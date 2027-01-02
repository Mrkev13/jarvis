// MRK-204: chat s Jarvisem u draka. Žádná AI tady ani v agentovi – zprávy jdou do chatu Hubu (stejná konverzace,
// paměť a osobnost). Text jen přes textContent. Návrh změny = karta; zápis až po „Potvrdit“ (Hub: stale check, audit).

/** Co ukázat v logu: zprávy konverzace + čekající karty návrhů. Čistá funkce pro testy. */
export function entries(messages, actions, waiting) {
  const out = (messages || [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.content || "").trim())
    .map((m) => ({ kind: "msg", role: m.role, text: String(m.content) }));
  for (const a of actions || []) out.push({ kind: "action", action: a });
  if (waiting) out.push({ kind: "msg", role: "assistant", text: "Jarvis přemýšlí…", thinking: true });
  return out;
}

/** Chyba z agenta: `{text, unsure}` (unsure = Hub mohl zápis provést, jen odpověď se ztratila). */
export function errorOf(e) {
  if (e && typeof e === "object" && typeof e.text === "string") return { text: e.text, unsure: !!e.unsure };
  return { text: String(e), unsure: false };
}

/** Stav před odesláním pro pozdější ověření: konverzace a nejvyšší id zprávy, které okno znalo (id v Hubu rostou). */
export function sendMark(conversationId, messages) {
  let maxId = 0;
  for (const m of messages || []) {
    if (!Number.isInteger(m?.id)) return { conversationId, maxId: null };
    maxId = Math.max(maxId, m.id);
  }
  return { conversationId, maxId };
}

/**
 * Co říct po ztracené odpovědi na odeslání. `before` = sendMark před odesláním, `view` = historie načtená z Hubu
 * (null, když ani načtení nešlo). Dorazila = v té samé konverzaci je **nová** zpráva (id > známé maximum)
 * uživatele s tímhle textem – starší stejný text nic nedokazuje. Nejde-li to rozhodnout, nic netvrdí.
 */
export function afterLostSend(before, view, text) {
  const unknown = { arrived: null, keepText: true,
    text: "Hub neodpověděl – nevím, jestli zpráva dorazila. Než ji pošleš znovu, podívej se do Hubu." };
  if (!view || !before || before.maxId === null || before.conversationId == null) return unknown;
  if (view.conversation_id !== before.conversationId) return unknown;
  const fresh = [];
  for (const m of view.messages || []) {
    if (!Number.isInteger(m?.id)) return unknown;
    if (m.id > before.maxId) fresh.push(m);
  }
  const want = text.trim();
  if (fresh.some((m) => m.role === "user" && String(m.content || "").trim() === want)) {
    return { arrived: true, keepText: false,
      text: "Zpráva dorazila, jen se ztratila odpověď. Historie je načtená z Hubu (případný návrh změny najdeš tam)." };
  }
  return { arrived: false, keepText: true, text: "Hub neodpověděl a zpráva v historii není – můžeš ji poslat znovu." };
}

/** Enter odešle, Shift+Enter dělá nový řádek (a během psaní IME nic). */
export const sendsOnKey = (e) => e.key === "Enter" && !e.shiftKey && !e.isComposing;

// MRK-212: událost po „Ukázat Jarvisovi“ – číslo konverzace (starší agent) nebo objekt
// {conversation_id, suggestion}. Návrh je jen text pro chat; připomínku založí až běžný
// chat (pending action) a potvrzení uživatele.
export function visionPayload(payload) {
  const raw = Number.isInteger(payload) ? { conversation_id: payload } : payload;
  if (!raw || !Number.isInteger(raw.conversation_id)) return null;
  const s = raw.suggestion;
  const text = (v) => typeof v === "string" && v.trim() !== "";
  const suggestion =
    s && text(s.title) && text(s.message) && s.message.length <= 300
      ? { title: s.title, label: text(s.due_label) ? s.due_label : s.due || "", message: s.message }
      : null;
  return { conversationId: raw.conversation_id, suggestion };
}

// kouč soustředění: věta o bloku se vloží vždy (agent ji vydá jen jednou). Rozepsaný text zůstane a věta se
// připojí na nový řádek – nic se neztratí (Codex review #326).
export function withDraft(current, draft) {
  if (!current.trim()) return draft;
  return `${current.replace(/\s+$/, "")}\n${draft}`;
}

function mount() {
  const tauri = window.__TAURI__;
  if (!tauri) return;
  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
  const log = document.getElementById("log");
  const title = document.getElementById("conv-title");
  const error = document.getElementById("error");
  const form = document.getElementById("composer");
  const input = document.getElementById("message");
  const send = document.getElementById("send");
  const fresh = document.getElementById("new-chat");

  const state = { conversationId: null, messages: [], actions: [], waiting: false, suggestion: null };

  const showError = (text) => {
    error.hidden = !text;
    error.textContent = text || "";
  };

  const actionCard = (a) => {
    const box = document.createElement("section");
    box.className = "action";
    const h = document.createElement("h3");
    h.textContent = a.title;
    box.append(h);
    if (a.lines?.length) {
      const ul = document.createElement("ul");
      for (const line of a.lines) {
        const li = document.createElement("li");
        li.textContent = line;
        ul.append(li);
      }
      box.append(ul);
    }
    const buttons = document.createElement("div");
    buttons.className = "buttons";
    const result = document.createElement("p");
    result.className = "result";
    result.hidden = true;
    const decide = (cmd) => async () => {
      for (const b of buttons.querySelectorAll("button")) b.disabled = true;
      try {
        const r = await invoke(cmd, { actionId: a.id });
        result.textContent = r.text;
        result.className = `result ${r.ok ? "ok" : "bad"}`;
        if (r.ok || cmd === "chat_reject") state.actions = state.actions.filter((x) => x.id !== a.id);
        else for (const b of buttons.querySelectorAll("button")) b.disabled = false;
      } catch (e) {
        const err = errorOf(e);
        result.textContent = err.text;
        result.className = "result bad";
        // neurčitý výsledek: změna už mohla proběhnout – žádné opakování odsud, stav ukáže Hub
        if (err.unsure) state.actions = state.actions.filter((x) => x.id !== a.id);
        else for (const b of buttons.querySelectorAll("button")) b.disabled = false;
      }
      result.hidden = false;
    };
    const ok = document.createElement("button");
    ok.type = "button";
    ok.textContent = "Potvrdit";
    ok.addEventListener("click", decide("chat_confirm"));
    const no = document.createElement("button");
    no.type = "button";
    no.className = "ghost";
    no.textContent = "Zrušit";
    no.addEventListener("click", decide("chat_reject"));
    buttons.append(ok, no);
    box.append(buttons, result);
    return box;
  };

  // MRK-212: nabídka připomínky z termínu na snímku – tlačítko jen pošle větu do chatu
  const suggestionCard = (sg) => {
    const box = document.createElement("section");
    box.className = "action suggestion";
    const h = document.createElement("h3");
    h.textContent = "Chceš z toho udělat připomínku?";
    const ul = document.createElement("ul");
    for (const line of [sg.title, sg.label].filter(Boolean)) {
      const li = document.createElement("li");
      li.textContent = line;
      ul.append(li);
    }
    const buttons = document.createElement("div");
    buttons.className = "buttons";
    const yes = document.createElement("button");
    yes.type = "button";
    yes.textContent = "Navrhnout připomínku";
    yes.disabled = state.waiting;
    yes.addEventListener("click", () => {
      if (state.waiting) return;
      state.suggestion = null;
      input.value = sg.message;
      form.requestSubmit();
    });
    const no = document.createElement("button");
    no.type = "button";
    no.className = "ghost";
    no.textContent = "Ne";
    no.addEventListener("click", () => {
      state.suggestion = null;
      render();
    });
    buttons.append(yes, no);
    box.append(h, ul, buttons);
    return box;
  };

  const render = () => {
    log.replaceChildren();
    const items = entries(state.messages, state.actions, state.waiting);
    if (!items.length) {
      const p = document.createElement("p");
      p.className = "empty";
      p.textContent = "Zeptej se na cokoliv – konverzace se uloží i do Hubu.";
      log.append(p);
    }
    for (const it of items) {
      if (it.kind === "action") {
        log.append(actionCard(it.action));
        continue;
      }
      const div = document.createElement("div");
      div.className = `msg ${it.role}${it.thinking ? " thinking" : ""}${it.error ? " error" : ""}`;
      div.textContent = it.text;
      log.append(div);
    }
    if (state.suggestion) log.append(suggestionCard(state.suggestion));
    log.scrollTop = log.scrollHeight;
    send.disabled = state.waiting;
    fresh.disabled = state.waiting;
  };

  const apply = (view) => {
    state.conversationId = view.conversation_id ?? null;
    state.messages = view.messages || [];
    title.textContent = view.title || "Nová konverzace";
  };

  const load = async () => {
    try {
      apply(await invoke("chat_load", { conversationId: state.conversationId }));
      showError("");
    } catch (e) {
      title.textContent = "bez spojení";
      showError(errorOf(e).text);
    }
    render();
  };

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || state.waiting) return;
    state.waiting = true;
    const mark = sendMark(state.conversationId, state.messages);
    state.messages = [...state.messages, { role: "user", content: text }];
    render();
    try {
      const r = await invoke("chat_send", { conversationId: state.conversationId, message: text });
      input.value = "";
      state.conversationId = r.conversation_id ?? state.conversationId;
      state.messages = [...state.messages, { role: "assistant", content: r.answer }];
      state.actions = [...state.actions, ...(r.actions || [])];
      showError(r.ok ? "" : "Jarvis teď neodpověděl – zkus to za chvíli.");
    } catch (e) {
      const err = errorOf(e);
      state.messages = state.messages.slice(0, -1);
      if (!err.unsure) {
        // jisté odmítnutí před zápisem: nic se neodeslalo, zpráva zůstane v políčku
        showError(err.text);
      } else {
        // odpověď se ztratila, zpráva ale mohla být uložená (Hub ji ukládá před AI) – ověřit z historie
        let view = null;
        try {
          view = await invoke("chat_load", { conversationId: state.conversationId });
        } catch {
          view = null;
        }
        const r = afterLostSend(mark, view, text);
        if (view && r.arrived) apply(view);
        if (!r.keepText) input.value = "";
        showError(r.text);
      }
    }
    state.waiting = false;
    render();
    input.focus();
  });
  input.addEventListener("keydown", (e) => {
    if (sendsOnKey(e)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  fresh.addEventListener("click", async () => {
    try {
      apply(await invoke("chat_new"));
      state.actions = [];
      state.suggestion = null;
      showError("");
    } catch (e) {
      showError(errorOf(e).text);
    }
    render();
    input.focus();
  });
  // kouč soustředění: předvyplněná věta o bloku z menu draka – jen do políčka, odešle uživatel (Enter)
  const takeDraft = async () => {
    let text = null;
    try {
      text = await invoke("chat_draft");
    } catch {
      return;
    }
    if (typeof text !== "string" || !text) return;
    input.value = withDraft(input.value, text);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  };
  // okno se při zavření jen schová; po znovuotevření načíst, co mezitím přibylo (třeba z Hubu)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.waiting) load();
    if (!document.hidden) takeDraft();
  });
  // MRK-209: odpověď na snímek z „Ukázat Jarvisovi“ je v konverzaci, kterou Hub právě založil
  tauri.event?.listen?.("chat-conversation", (e) => {
    const v = visionPayload(e.payload);
    if (!v || state.waiting) return;
    state.conversationId = v.conversationId;
    state.actions = [];
    state.suggestion = v.suggestion;
    load();
  });
  tauri.event?.listen?.("chat-draft", () => takeDraft());
  load();
  input.focus();
  takeDraft();
}

if (typeof document !== "undefined") mount();
