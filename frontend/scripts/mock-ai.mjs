// Mock AI asistenta pro vizuální kontrolu (Roadmap 4C) – ŽÁDNÝ Groq. Tvary odpovědí odpovídají backendu:
// /chat {answer, pending_actions[], planner_result?}, chyby 429/500 {error, answer}, /actions/confirm
// {ok, result: {undo_available}}, /actions/undo {ok, pending_action}, /ai/reject/{id}, /conversations CRUD.
// Scénář /chat se volí podle textu zprávy (viz SCENARIOS). Stav je v paměti procesu.
import { readFileSync } from "node:fs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const iso = (d) => d.toISOString().slice(0, 19); // naive UTC jako backend

let seq = 100;
let actionSeq = 500;
const now = Date.parse("2026-10-11T17:00:00Z");
const conversations = [
  { id: 1, title: "Plán na týden", created_at: iso(new Date(now - 86400000)), updated_at: iso(new Date(now - 3600000)) },
  { id: 2, title: "Finance – září a rezerva na tři měsíce výdajů (dlouhý název)", created_at: iso(new Date(now - 5 * 86400000)), updated_at: iso(new Date(now - 2 * 86400000)) },
  { id: 3, title: "Prázdný chat", created_at: iso(new Date(now - 7 * 86400000)), updated_at: iso(new Date(now - 6 * 86400000)) },
];
const messages = {
  1: [
    { id: 1, role: "user", content: "Co mám dnes dělat?", created_at: iso(new Date(now - 3700000)) },
    {
      id: 2,
      role: "assistant",
      content:
        "## Dnešek\nNejdřív **dokonči úkol Sada** – je po termínu. Pak:\n\n1. Připrav se na `Zkouška fyzika` (15. 10.).\n2. Zapiš včerejší práci.\n\n_Finance jsou v pořádku_, výdaje jsou pod průměrem.",
      created_at: iso(new Date(now - 3650000)),
    },
    { id: 3, role: "assistant", content: "✅ Přidán pracovní záznam.\n\n10. 10. 2026\nKlient XYZ\n6,5 h\n2 437,50 Kč", created_at: iso(new Date(now - 3600000)) },
  ],
  2: [
    { id: 4, role: "user", content: "Kolik jsem utratil v září?", created_at: iso(new Date(now - 2 * 86400000)) },
    { id: 5, role: "assistant", content: "V září jsi utratil **5 090 Kč**, nejvíc za bydlení (2 200 Kč).", created_at: iso(new Date(now - 2 * 86400000 + 60000)) },
    { id: 6, role: "assistant", content: "⚠️ AI má plnou kapacitu (Groq rate limit). Zkus to prosím za 10–20 sekund znovu.", created_at: iso(new Date(now - 2 * 86400000 + 120000)) },
  ],
  3: [],
};

// MRK-168: nahlášené odpovědi (stejné tvary jako ai_feedback.py)
const TOOLS = ["get_goals", "get_reminders", "get_recent_activity", "get_school_exams", "add_reminder"];
const feedback = [];
const reportOf = (r) => ({
  ...r,
  status_label: { new: "nové", test: "převedeno na test", resolved: "vyřešeno" }[r.status],
  scenario_available: !r.redacted && r.expected_tools.length > 0,
});

// smazání v mocku napoprvé selže (zastaralý náhled) → stav „Zkusit znovu"; druhý pokus projde
const failOnce = new Set();
const pending = (tool, args, preview) => ({ id: String(++actionSeq), tool, arguments: args, expires_at: null, ...(preview ? { preview } : {}) });

function withFailOnce(action) {
  failOnce.add(action.id);
  return action;
}

const SCENARIOS = [
  {
    // MRK-257: odpověď s ověřenými zdroji (jeden možná zastaralý), výpočtem a chybějícími daty; jeden „cizí“
    // odkaz, který frontend musí zahodit (backend by ho nikdy neposlal – pojistka tvaru).
    match: /kdy mám zápočet/i,
    status: 200,
    body: () => ({
      answer: "Zápočtový test z mechaniky máš **14. 1. 2027**. Laboratorní protokol odevzdej do 8. 1.; cíl Přečíst dvanáct knih je na 40 %.",
      pending_actions: [],
      sources: [
        { kind: "exam", id: 1, title: "Zápočtový test z mechaniky", subtitle: "Test · Fyzika · 14. 1. 2027", href: "/school?exam=1",
          kind_label: "Zkouška", basis: "record", updated_at: "2026-12-28T10:00:00+01:00", stale: false },
        { kind: "assignment", id: 2, title: "Laboratorní protokol", subtitle: "Úkol · Fyzika", href: "/school?assignment=2",
          kind_label: "Úkol", basis: "record", updated_at: "2026-09-01T11:00:00+02:00", stale: true },
        { kind: "goal", id: 3, title: "Přečíst dvanáct knih", subtitle: "Cíl · 40 %", href: "/goals?goal=3",
          kind_label: "Cíl", basis: "computed", updated_at: null, stale: false },
        { kind: "exam", id: 9, title: "Cizí odkaz", href: "https://evil.example/x", kind_label: "Zkouška", basis: "record" },
      ],
      missing: ["připomínky"],
      // MRK-265: náhled použitého kontextu (jen názvy z registrů); jeden neplatný název frontend zahodí
      context: {
        modules: ["Datum a čas", "Škola", "Cíle"],
        tools: [{ name: "get_school_exams", label: "zkoušky", empty: false }, { name: "get_reminders", label: "připomínky", empty: true },
          { name: "<script>", label: "x", empty: false }],
      },
    }),
  },
  {
    match: /denní limit/i,
    status: 429,
    body: () => ({
      error: "AI provider má vyčerpaný denní limit (rate limit tokenů/požadavků za den byl překročen).",
      answer: "⚠️ AI provider má vyčerpaný denní limit.\n\nDenní limit se během pár sekund neobnoví – zkus to prosím později.",
      pending_actions: [],
    }),
  },
  {
    match: /limit/i,
    status: 429,
    body: () => ({
      error: "AI provider nedisponuje (Rate limit 8 000 tokenů/minutu byl překročen).",
      answer: "⚠️ AI provider nedisponuje (Rate limit 8 000 tokenů/minutu byl překročen).\n\nZa 10 sekund by to mělo zase fungovat.",
      pending_actions: [],
    }),
  },
  // MRK-83 (Z16): výpadek AI ve 2. kole po návrhu v 1. kole – chybová odpověď nese už uložený návrh
  {
    match: /výpadek po návrhu/i,
    status: 503,
    body: () => ({
      error: "AI je dočasně nedostupné.",
      answer: "⚠️ AI je dočasně nedostupné.\n\nNávrh změny z tohoto dotazu je připravený níže – můžeš ho potvrdit nebo zrušit.",
      pending_actions: [pending("add_work_session", { date_value: "2026-10-11", hours: 2, project: "Klient XYZ", hourly_rate: 375, description: "Po výpadku" })],
    }),
  },
  { match: /chyba/i, status: 500, body: () => ({ error: "Interní chyba: mock", answer: "⚠️ Stala se neočekávaná chyba při volání AI.", pending_actions: [] }) },
  {
    match: /plán|plan/i,
    status: 200,
    body: () => ({ answer: "Plán na tento týden:", pending_actions: [], planner_result: { card_type: "weekly", payload: fixture("planner-weekly") } }),
  },
  {
    match: /zapiš|zapis|práci/i,
    status: 200,
    body: () => ({
      answer: "Připravil jsem zápis práce. Potvrď ho, nebo zamítni.",
      pending_actions: [pending("add_work_session", { date_value: "2026-10-10", hours: 6.5, project: "Klient XYZ", hourly_rate: 375, description: "Workshop" })],
    }),
  },
  {
    match: /smaž|smaz/i,
    status: 200,
    body: () => ({
      answer: "Našel jsem 12 transakcí za oběd. Smazání proběhne až po potvrzení.",
      pending_actions: [
        withFailOnce(pending("modify_records", {}, {
          kind: "delete",
          entity: "finance_transaction",
          title: "Smazat transakce",
          count: 12,
          warnings: ["Smazané transakce nepůjde obnovit z aplikace."],
          items: Array.from({ length: 12 }, (_, i) => ({ label: `${i + 1}. 10. 2026 · Oběd · 189,90 Kč`, changes: [] })),
        })),
      ],
    }),
  },
  {
    match: /uprav|změň|zmen/i,
    status: 200,
    body: () => ({
      answer: "Připravil jsem úpravu k potvrzení.",
      pending_actions: [
        pending("modify_records", {}, {
          kind: "update",
          entity: "finance_transaction",
          title: "Upravit transakci",
          count: 1,
          warnings: [],
          items: [{ label: "9. 10. 2026 · Jídlo · oběd s kolegy", changes: [{ label: "Částka", old: "320 Kč", new: "450 Kč" }, { label: "Popis", old: "oběd s kolegy", new: "oběd s týmem" }] }],
        }),
      ],
    }),
  },
  {
    match: /.*/,
    status: 200,
    body: (text) => ({
      answer: `## Odpověď\nRozumím: _${text}_.\n\n- Úkoly: **1 po termínu**\n- Práce tento měsíc: 31,5 h\n\n\`\`\`\nukázkový blok kódu\n\`\`\``,
      pending_actions: [],
    }),
  },
];

function touch(id) {
  const c = conversations.find((x) => x.id === id);
  if (c) c.updated_at = iso(new Date());
}

/** Vrátí true, když požadavek obsloužil. */
export function handleAi(req, url, body, respond) {
  const p = url.pathname;
  if (p === "/conversations" && req.method === "GET") {
    respond(200, [...conversations].sort((a, b) => b.updated_at.localeCompare(a.updated_at)));
    return true;
  }
  if (p === "/conversations" && req.method === "POST") {
    const c = { id: ++seq, title: (body?.title || "").trim() || "Nový chat", created_at: iso(new Date()), updated_at: iso(new Date()) };
    conversations.unshift(c);
    messages[c.id] = [];
    respond(200, c, 300);
    return true;
  }
  const conv = /^\/conversations\/(\d+)$/.exec(p);
  if (conv) {
    const id = Number(conv[1]);
    const c = conversations.find((x) => x.id === id);
    if (!c) return respond(404, { detail: "conversation_not_found" }), true;
    if (req.method === "PATCH") {
      c.title = String(body?.title || "").trim() || c.title;
      c.updated_at = iso(new Date());
      respond(200, c, 300);
    } else if (req.method === "DELETE") {
      conversations.splice(conversations.indexOf(c), 1);
      respond(200, { ok: true }, 500);
    }
    return true;
  }
  const msgs = /^\/conversations\/(\d+)\/messages$/.exec(p);
  if (msgs) {
    const id = Number(msgs[1]);
    if (!messages[id]) return respond(404, { detail: "conversation_not_found" }), true;
    if (req.method === "GET") respond(200, messages[id].map((m) => ({ ...m, reported: feedback.some((f) => f.message_id === m.id) })), 250);
    else {
      messages[id].push({ id: ++seq, role: body.role, content: body.content, created_at: iso(new Date()) });
      touch(id);
      respond(200, {});
    }
    return true;
  }
  if (p === "/chat" && req.method === "POST") {
    const text = String(body?.message || "");
    const id = Number(body?.conversation_id);
    const s = SCENARIOS.find((x) => x.match.test(text));
    const out = s.body(text);
    if (messages[id]) {
      messages[id].push({ id: ++seq, role: "user", content: text, created_at: iso(new Date()) });
      if (s.status === 200) {
        messages[id].push({ id: ++seq, role: "assistant", content: out.answer, created_at: iso(new Date()) });
        out.message_id = seq; // MRK-168: uložená odpověď jde nahlásit
      }
      touch(id);
    }
    respond(s.status, out, 900);
    return true;
  }
  if (p === "/actions/confirm" && req.method === "POST") {
    const id = String(body?.action_id || "");
    const failing = failOnce.delete(id);
    respond(200, failing ? { ok: false, error: "action_already_processed", detail: "Akce byla už potvrzena, zamítnuta nebo vypršela." } : { ok: true, tool: "x", arguments: {}, result: { undo_available: true } }, 800);
    return true;
  }
  if (p === "/actions/undo" && req.method === "POST") {
    respond(200, {
      ok: true,
      pending_action: pending("undo_change", {}, {
        kind: "undo",
        entity: "work_session",
        title: "Vrátit změnu",
        count: 1,
        warnings: [],
        items: [{ label: "10. 10. 2026 · 6,5 h · Klient XYZ", changes: [{ label: "Stav", old: "uloženo", new: "smazáno" }] }],
      }),
    }, 400);
    return true;
  }
  if (p === "/ai/feedback" && req.method === "POST") {
    const mid = body?.message_id;
    const all = Object.values(messages).flat();
    const msg = all.find((m) => m.id === mid && m.role === "assistant");
    if (!msg) return respond(404, { detail: { category: "message_not_found" } }), true;
    if (feedback.some((f) => f.message_id === mid)) return respond(409, { detail: { category: "already_reported" } }), true;
    const convId = Number(Object.keys(messages).find((k) => messages[k].includes(msg)));
    const before = messages[convId].filter((m) => m.role === "user" && m.id < mid).pop();
    const redacted = /utratil|finance|účtu/i.test(before?.content ?? "");
    const r = {
      id: feedback.length + 1, message_id: mid, status: "new", question: redacted ? null : before?.content ?? null,
      answer: redacted ? null : msg.content, note: body?.note ?? null, redacted, expected_tools: [],
      trace: { v: 1, route: { reason: "areas", areas: ["goals", "reminders"], tools: ["get_goals", "get_reminders"], write_intent: false, routed: true },
        widened: false, rounds: [["get_goals"]], pending: [] },
      created_at: iso(new Date()),
    };
    feedback.push(r);
    respond(201, reportOf(r), 300);
    return true;
  }
  if (p === "/ai/feedback" && req.method === "GET") {
    const counts = { new: 0, test: 0, resolved: 0 };
    for (const f of feedback) counts[f.status] += 1;
    const only = url.searchParams.get("status");
    const rows = feedback.filter((f) => !only || f.status === only);
    respond(200, { reports: rows.slice().reverse().map(reportOf), counts, tools: TOOLS }, 200);
    return true;
  }
  const fbItem = /^\/ai\/feedback\/(\d+)(\/scenario)?$/.exec(p);
  if (fbItem) {
    const r = feedback.find((f) => f.id === Number(fbItem[1]));
    if (!r) return respond(404, { detail: { category: "report_not_found" } }), true;
    if (fbItem[2]) {
      if (!reportOf(r).scenario_available) return respond(409, { detail: { category: "expected_tools_required" } }), true;
      respond(200, { v: 1, id: `feedback-${r.id}`, note: r.note ?? "", messages: [{ role: "user", content: r.question }],
        observed: { route_reason: "areas", route_tools: r.trace.route.tools, called_tools: ["get_goals"], pending_tools: [] },
        expected: { tools: r.expected_tools } }, 150);
      return true;
    }
    if (req.method === "PATCH") {
      if (Array.isArray(body?.expected_tools)) r.expected_tools = body.expected_tools;
      if (body?.status === "test" && !r.expected_tools.length) return respond(409, { detail: { category: "expected_tools_required" } }), true;
      if (body?.status) r.status = body.status;
      respond(200, reportOf(r), 250);
      return true;
    }
  }
  if (p.startsWith("/ai/reject/") && req.method === "POST") {
    respond(200, { ok: true, status: "rejected" }, 300);
    return true;
  }
  return false;
}
