// Vývojový mock backendu pro vizuální kontrolu UI (Roadmap 4A) – NE produkce, žádný Groq.
// Data v scripts/fixtures/*.json vznikla ze skutečných backendových služeb (seed + fake LLM).
// Spuštění: node scripts/mock-api.mjs  (port 8000, nebo MOCK_API_PORT)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { handleAi } from "./mock-ai.mjs";
import { stubPng } from "./stub-png.mjs";
import { MODULES } from "../lib/modules.ts";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
// Routy po issue (mock-api-routes/*.mjs): nové mock cesty patří do vlastního souboru, ne sem – dva PR se pak nesrazí.
// Soubor exportuje `default function ({ url, req, body, respond, fixture, ACTION_DELAY_MS })` a vrátí true, když
// požadavek obsloužil; zkouší se v pořadí názvů před vestavěnými cestami (README ve složce).
const ROUTES_DIR = new URL("./mock-api-routes/", import.meta.url);
const SECTION_ROUTES = await Promise.all((await import("node:fs")).readdirSync(ROUTES_DIR).filter((n) => n.endsWith(".mjs")).sort()
  .map(async (n) => (await import(new URL(n, ROUTES_DIR))).default));
const PORT = Number(process.env.MOCK_API_PORT || 8000);
const DELAY_MS = Number(process.env.MOCK_API_DELAY_MS || 0); // simulace pomalé sítě pro skeletony
const ACTION_DELAY_MS = 700; // akce trvají chvíli, aby byl vidět busy stav

// MRK-56: přijaté importy ZIPu (jen velikosti) – materials-import-check ověřuje, že UI posílá syrový ZIP.
const materialImports = [];
// MRK-78: uložené preference (rozložení Řídicího centra) – /__mock/preferences/reset?fail=all|write simuluje výpadek
const preferences = new Map();
const menuLayoutState = { value: null }; // MRK-228
const preferenceCalls = [];
const preferenceFail = { mode: null };

// MRK-248: tvar `GET /push/history` (delivery_history.history) – jedno zařízení, tři doručení: otevřené, předané po
// automatickém opakování a nedoručené (vyčerpané pokusy). Žádný obsah upozornění.
const DELIVERY_HISTORY = {
  checked_at: "2027-01-10T09:00:00Z", days: 14, retention_days: 30,
  devices: [{
    id: 1, label: "Chrome · Android", created_at: "2027-01-01T08:00:00Z", last_success_at: "2027-01-10T07:00:00Z",
    disabled: false, failure_count: 0,
    deliveries: [
      { id: 3, notification_type: "reminder", area: "reminders", raised_at: "2027-01-10T07:00:00Z", queued_at: "2027-01-10T07:00:00Z",
        status: "sent", stage: "opened", attempts: 1, handed_at: "2027-01-10T07:00:02Z", received_at: "2027-01-10T07:00:03Z",
        opened_at: "2027-01-10T07:01:00Z", read_in_app: true, error: null, retries: 0,
        events: [{ kind: "attempt", at: "2027-01-10T07:00:02Z", attempt: 1, trigger: "first", outcome: "sent", error: null },
          { kind: "shown", at: "2027-01-10T07:00:03Z", attempt: null, trigger: null, outcome: null, error: null },
          { kind: "clicked", at: "2027-01-10T07:01:00Z", attempt: null, trigger: null, outcome: null, error: null }] },
      { id: 2, notification_type: "attendance_prompt", area: "school", raised_at: "2027-01-09T12:00:00Z", queued_at: "2027-01-09T12:00:00Z",
        status: "sent", stage: "handed", attempts: 2, handed_at: "2027-01-09T12:01:05Z", received_at: null, opened_at: null,
        read_in_app: false, error: null, retries: 1,
        events: [{ kind: "attempt", at: "2027-01-09T12:00:05Z", attempt: 1, trigger: "first", outcome: "retry", error: "http_503" },
          { kind: "attempt", at: "2027-01-09T12:01:05Z", attempt: 2, trigger: "auto_retry", outcome: "sent", error: null }] },
      { id: 1, notification_type: "reminder", area: "reminders", raised_at: "2027-01-08T06:00:00Z", queued_at: "2027-01-08T06:00:00Z",
        status: "failed", stage: "failed", attempts: 5, handed_at: null, received_at: null, opened_at: null, read_in_app: false,
        error: "exhausted:network:Timeout", retries: 4,
        events: [1, 2, 3, 4, 5].map((n) => ({ kind: "attempt", at: "2027-01-08T06:00:00Z", attempt: n, trigger: n === 1 ? "first" : "auto_retry",
          outcome: n === 5 ? "failed" : "retry", error: n === 5 ? "exhausted:network:Timeout" : "network:Timeout" })) },
    ],
  }],
};
// MRK-241: Export dat – katalog tvaru `GET /exports` (export_service.catalog_view)
const EXPORT_CATALOG = {
  schema_version: 1, formats: ["json", "csv"], limits: { max_rows: 50000, max_seconds: 30, max_period_days: 3700 },
  modules: [
    { id: "core", label: "Připomínky a paměť", datasets: [{ key: "reminders", label: "Připomínky", period_field: "due_at", columns: ["id", "title"] },
      { key: "memories", label: "Paměť", period_field: "created_at", columns: ["id", "content"] }] },
    { id: "school", label: "Škola", datasets: [{ key: "subjects", label: "Předměty", period_field: null, columns: ["id", "name"] },
      { key: "assignments", label: "Úkoly", period_field: "due_date", columns: ["id", "title"] },
      { key: "exams", label: "Zkoušky a testy", period_field: "exam_date", columns: ["id", "title"] }] },
    { id: "habits", label: "Návyky", datasets: [{ key: "habits", label: "Návyky", period_field: null, columns: ["id", "name"] }] },
  ],
  finance: { id: "finance", label: "Finance", datasets: [{ key: "transactions", label: "Transakce", period_field: "booked_on", columns: ["id"] }] },
};
const exportState = { calls: [] };

// MRK-273: tvar `GET /system/consistency` (consistency_checks.run_checks) – pevné texty, počty a id, žádný obsah.
const consistencyCheck = (key, label, status, count = 0, ids = [], error = null) => ({ key, area: "x", label,
  hint: "Oprav záznam v příslušném modulu.", status, count, sample_ids: ids, error, duration_ms: 3 });
const CONSISTENCY_REPORT = {
  checked_at: "2027-01-10T09:00:00Z", sample_limit: 10, summary: { ok: 2, issues: 1, error: 1 },
  checks: [
    consistencyCheck("goals_progress_range", "Cíl s průběhem mimo 0–100 %", "ok"),
    consistencyCheck("notifications_duplicate_open", "Víc nevyřešených upozornění se stejným klíčem", "issues", 12, [3, 5, 8, 9, 11, 14, 15, 20, 21, 22]),
    consistencyCheck("delivery_events_orphan", "Historie doručení bez doručení", "error", 0, [], "OperationalError"),
    consistencyCheck("work_sessions_invalid", "Směna s neplatnými hodinami nebo sazbou", "ok"),
  ],
};
const CONSISTENCY_FINANCE = {
  checked_at: "2027-01-10T09:00:00Z", sample_limit: 10, summary: { ok: 2, issues: 0, error: 0 },
  checks: [consistencyCheck("finance_effective_category", "Transakce s účinnou kategorií jinou než ruční / pravidlová", "ok"),
    consistencyCheck("work_sessions_missing_finance_tx", "Směna odkazuje na smazanou transakci", "ok")],
};

// MRK-269: tvar `GET /work/forecast` (work_forecast.forecast) – listopad, den 10, 5 směn, změna sazby 200 → 220.
function workForecast(scenarioRaw) {
  const hours = scenarioRaw === null ? null : Number(scenarioRaw);
  const projection = { basis: "average", hours: 40, rate: 220, earnings: 8800, worked_days: 5, elapsed_days: 10,
    remaining_days: 20, free_days: 19, avg_hours_per_worked_day: 4, worked_day_share: 0.5 };
  const scenario = hours === null ? null : { basis: "scenario", hours, rate: 220, earnings: Math.round(hours * 220 * 100) / 100 };
  return {
    month: "2026-11", status: "current", today: "2026-11-10", days_in_month: 30,
    actual: { hours: 20, earnings: 4240, shifts: 5, worked_days: 5, rates: [200, 220] },
    scheduled_ahead: { hours: 6, earnings: 1320, shifts: 1 }, last_rate: 220, projection, scenario,
    // scénář už zahrnuje směny zapsané dopředu (6 h) – přičítají se jen k projekci průměrem
    estimate_total: scenario
      ? { hours: 20 + scenario.hours, earnings: 4240 + scenario.earnings, basis: "scenario" }
      : { hours: 20 + 6 + projection.hours, earnings: 4240 + 1320 + projection.earnings, basis: "average" },
    is_estimate: true,
  };
}

// MRK-170: Proactive Engine – stavová pravidla tvaru `GET /watch/rules` (proactive_engine.rules_overview);
// PATCH mění zapnutí / push / parametry, POST /notifications/{id}/snooze se zapíše do watchState.snoozed.
const WATCH_RULES = () => [
  { id: "school.deadlines", label: "Školní termíny", description: "Blížící se a prošlé odevzdání a zkoušky.", area: "school",
    module: "school", available: true, severity: "warning", enabled: true, default_enabled: true, push: false, push_default: false,
    interval_minutes: 60, cooldown_hours: 24, params: {}, param_defaults: {}, last_evaluated_at: "2026-10-11T08:00:00", last_error: null, open: 2, snoozed: 0 },
  { id: "school.absence_limit", label: "Limit absencí", description: "Poslední povolená, vyčerpaná nebo překročená absence.", area: "school",
    module: "school", available: true, severity: "warning", enabled: true, default_enabled: true, push: true, push_default: true,
    interval_minutes: 60, cooldown_hours: 72, params: {}, param_defaults: {}, last_evaluated_at: "2026-10-11T08:00:00", last_error: null, open: 1, snoozed: 1 },
  { id: "school.deadline_collision", label: "Kolize termínů", description: "Víc zkoušek nebo zkouška a odevzdání ve stejný den.", area: "school",
    module: "school", available: true, severity: "warning", enabled: true, default_enabled: true, push: true, push_default: true,
    interval_minutes: 60, cooldown_hours: 72, params: { horizon_days: 21 }, param_defaults: { horizon_days: 21 },
    last_evaluated_at: "2026-10-11T08:00:00", last_error: null, open: 0, snoozed: 0 },
  { id: "computer.gaming_before_exam", label: "Hraní před zkouškou", description: "Blíží se zkouška a hry na PC dnes běžely déle, než je limit.",
    area: "school", module: "computer", available: true, severity: "important", enabled: true, default_enabled: true, push: true,
    push_default: true, interval_minutes: 60, cooldown_hours: 12, params: { days_before: 5, hours_threshold: 2 },
    param_defaults: { days_before: 5, hours_threshold: 2 }, last_evaluated_at: "2026-10-11T08:00:00", last_error: null, open: 0, snoozed: 0 },
  { id: "trading.paper", label: "Paper trading", description: "Výpadek dat nebo vypnutá strategie.", area: "trading",
    module: "trading", available: false, severity: "warning", enabled: true, default_enabled: true, push: false, push_default: false,
    interval_minutes: 60, cooldown_hours: 24, params: {}, param_defaults: {}, last_evaluated_at: null, last_error: null, open: 0, snoozed: 0 },
];
const watchState = { rules: WATCH_RULES(), calls: [], snoozed: [] };
// MRK-184: osobnost Jarvise – tvar `GET /jarvis/personality` (jarvis_personality.get_personality)
const PERSONALITY_DEFAULTS = { curiosity: 70, playfulness: 65, sarcasm: 45, talkativeness: 30, autonomy: 85, expressiveness: 45 };
const PERSONALITY_META = [
  ["curiosity", "Zvědavost", "Zkoumání okolí a pozorování.", ["dragon"]],
  ["playfulness", "Hravost", "Hravé animace a reakce.", ["dragon", "chat", "voice"]],
  ["sarcasm", "Sarkasmus", "Intenzita ironického humoru.", ["dragon", "chat", "voice"]],
  ["talkativeness", "Upovídanost", "Četnost nevyžádaných komentářů.", ["dragon", "chat", "voice"]],
  ["autonomy", "Samostatnost", "Spontánní animace a projevy.", ["dragon"]],
  ["expressiveness", "Expresivita", "Výraznost pohybů a emocí.", ["dragon", "voice"]],
].map(([key, label, description, applies]) => ({ key, label, description, applies, default: PERSONALITY_DEFAULTS[key] }));
const PERSONALITY_PRESETS = [
  { id: "default", label: "Výchozí", values: PERSONALITY_DEFAULTS },
  { id: "professional", label: "Profesionální", values: { curiosity: 45, playfulness: 20, sarcasm: 10, talkativeness: 25, autonomy: 40, expressiveness: 30 } },
  { id: "playful", label: "Hravý", values: { curiosity: 85, playfulness: 90, sarcasm: 60, talkativeness: 50, autonomy: 90, expressiveness: 80 } },
  { id: "quiet", label: "Tichý", values: { curiosity: 40, playfulness: 30, sarcasm: 20, talkativeness: 5, autonomy: 25, expressiveness: 25 } },
];
const personalityState = { traits: null, updated_at: null, calls: [] };
// MRK-258: Limity AI – tvar `GET/PUT /ai/budget` (llm_guard.status)
const BUDGET_DEFAULTS = { daily_calls: 500, daily_tokens: 300000, monthly_calls: 10000, monthly_tokens: 6000000, allowed_models: ["openai/gpt-oss-120b"] };
const budgetState = { settings: { ...BUDGET_DEFAULTS }, calls: [] };
function budgetPayload() {
  return {
    ...budgetState.settings,
    usage: { day: { period: "2026-12-17", calls: 412, tokens: 121500 }, month: { period: "2026-12", calls: 3120, tokens: 2210000 } },
    configured: { chat: "openai/gpt-oss-120b", summary: "openai/gpt-oss-120b", vision: "meta-llama/vision-demo" },
    provider: { host: "api.groq.com", allowed: true },
    max_limits: { daily_calls: 20000, daily_tokens: 20000000, monthly_calls: 500000, monthly_tokens: 500000000 },
    disclaimer: "Počty jsou lokální odhad Hubu, ne faktura poskytovatele. Skutečné náklady a podmínky bezplatného použití ověř v konzoli poskytovatele.",
    updated_at: null,
  };
}
function personalityPayload() {
  const traits = personalityState.traits ?? PERSONALITY_DEFAULTS;
  const same = (a, b) => Object.keys(b).every((k) => a[k] === b[k]);
  return {
    traits,
    preset: PERSONALITY_PRESETS.find((p) => same(traits, p.values))?.id ?? "custom",
    is_default: same(traits, PERSONALITY_DEFAULTS),
    updated_at: personalityState.updated_at,
  };
}

const GET_ROUTES = {
  "/dashboard": () => fixture("dashboard"),
  "/briefing/today": () => fixture("briefing"),
  "/weekly-review": () => fixture("weekly-review"),
  "/weekly-review/history": () => fixture("weekly-history"),
  // Týdenní statistiky – tvar weekly_stats.payload (Metric.as_dict), syntetická čísla
  "/weekly-review/stats": () => ({ week_start: "2026-10-05", partial: true, stats: [
    { key: "work_hours", label: "Odpracováno", unit: "h", cur: 6, prev: 2, cur_text: "6 h", prev_text: "2 h", delta_text: "+4 h (+200 %)", trend: "up", note: "", url: "/work" },
    { key: "study_hours", label: "Studium (příprava na zkoušky, testy)", unit: "h", cur: 2.5, prev: 4, cur_text: "2,5 h", prev_text: "4 h", delta_text: "−1,5 h (−38 %)", trend: "worse", note: "", url: "/school" },
    { key: "game_hours", label: "Hry na PC", unit: "h", cur: 3, prev: 1, cur_text: "3 h", prev_text: "1 h", delta_text: "+2 h (+200 %)", trend: "up", note: "", url: "/devices" },
    { key: "habits_done", label: "Splněné návyky", unit: "", cur: 9, prev: 6, cur_text: "9", prev_text: "6", delta_text: "+3", trend: "better", note: "vynecháno 2", url: "/habits" },
    { key: "deadlines_met", label: "Termíny splněné včas", unit: "", cur: 3, prev: 3, cur_text: "3", prev_text: "3", delta_text: "±0", trend: "same", note: "po termínu 1", url: "/school" },
  ] }),
  "/notifications/summary": () => fixture("notifications-summary"),
  "/notifications": () => fixture("notifications").filter((n) => !watchState.snoozed.some((s) => s.id === n.id)),
  "/push/config": () => fixture("push-config"),
  // Roadmap 4B: moduly
  "/finance/summary": () => fixture("finance-summary"),
  "/finance/transactions": () => fixture("finance-transactions"),
  "/goals/list": () => fixture("goals-list"),
  "/goals/summary": () => fixture("goals-summary"),
  "/memories": () => fixture("memories"),
  "/mff/characters": () => fixture("mff-characters"),
  "/mff/summary": () => fixture("mff-summary"),
  "/school/assignments": () => schoolState.assignments,
  "/school/exams": () => schoolState.exams,
  "/school/moodle-deadlines": () => fixture("school-moodle-deadlines"),  // MRK-76: Moodle termíny u předmětu
  // MRK-42: studijní materiály (syntetické, žádná URL Moodlu ani token)
  "/school/materials": () => fixture("school-materials"),
  "/__mock/materials/imports": () => materialImports,  // MRK-56: velikosti přijatých ZIPů (kontrola UI)
  "/school/materials/1": () => fixture("school-material-1"),
  "/school/materials/1/content": () => fixture("school-material-1-content"),  // MRK-44 (dotaz ?q= se ignoruje)
  "/work/sessions": () => fixture("work-sessions"),
  "/work/summary": () => fixture("work-summary"),
  "/wot/grinds": () => wotState.grinds,
  "/wot/resources": () => ({ ...fixture("wot-resources"), ...wotAccount.amounts }),  // MRK-105: + synchronizované
  "/activity": () => fixture("activity"),
  // Roadmap 4G: GET /today ze skutečného today_service (ne 11. 10. 2026 14:30 Praha). Prázdný den a částečnou
  // chybu (fixtures/today-empty.json, today-partial.json) podstrkuje ui-check přes page.route.
  "/today": () => fixture(todayState.fixture),
};

// MRK-19: doménové události mocku – SSE /events/stream (Last-Event-ID replay, keepalive). Události vznikají
// z PUT /modules/{id} (system.module.enabled/disabled) a z /__mock/events/emit?type=…; /__mock/events = seznam.
const mockEvents = [];
const sseClients = new Set();
const sseFrame = (e) => `id: ${e.id}\nevent: domain_event\ndata: ${JSON.stringify(e)}\n\n`;
function mockEvent(type, moduleId, aggregateType, aggregateId, payload) {
  const e = { id: mockEvents.length + 1, type, module_id: moduleId, aggregate_type: aggregateType, aggregate_id: aggregateId,
    occurred_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), payload };
  mockEvents.push(e);
  for (const res of sseClients) res.write(sseFrame(e));
  return e;
}
function openEventStream(req, res, url) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": req.headers.origin || "*", "Access-Control-Allow-Credentials": "true" });
  res.write("retry: 1000\n\n");
  const raw = req.headers["last-event-id"] ?? url.searchParams.get("last_event_id");
  const cursor = /^\d+$/.test(String(raw ?? "")) ? Number(raw) : null;
  const pos = cursor ?? mockEvents.length;
  res.write(`id: ${pos}\nevent: ready\ndata: ${JSON.stringify({ latest_id: pos })}\n\n`);
  if (cursor !== null) for (const e of mockEvents.filter((x) => x.id > cursor)) res.write(sseFrame(e));
  sseClients.add(res);
  const beat = setInterval(() => res.write(": keepalive\n\n"), 15000);
  req.on("close", () => { clearInterval(beat); sseClients.delete(res); });
}

// MRK-28: „Co se změnilo" – položky relativně k času spuštění mocku (období 24 h / 7 d / 30 d má co filtrovat).
// GET /changes respektuje since/module/limit a vypnuté moduly; /__mock/changes/complete přidá splněný úkol
// „z jiného zařízení" a vyšle doménovou událost (stránka se má obnovit přes SSE, bez pollingu).
const MOCK_START = Date.now();
const ago = (ms) => new Date(MOCK_START - ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const H = 3_600_000;
const changesState = {
  items: [
    { id: "event:41", occurred_at: ago(1 * H), module_id: "school", entity_type: "assignment", entity_id: "12", kind: "completed",
      title: "Úkol splněn: Sada 4 – integrály", summary: "", href: "/school?assignment=12", source: "event" },
    { id: "activity:900", occurred_at: ago(3 * H), module_id: "finance", entity_type: "finance_transaction", entity_id: "77", kind: "created",
      title: "Výdaj 249 Kč – Jídlo", summary: "", href: "/finance?transaction=77", source: "activity" },
    { id: "event:40", occurred_at: ago(5 * H), module_id: "habits", entity_type: "entry", entity_id: "3", kind: "done",
      title: "Rehab kolene: splněno (dnes)", summary: "", href: "/habits", source: "event" },
    { id: "activity:880", occurred_at: ago(26 * H), module_id: null, entity_type: "reminder", entity_id: "5", kind: "created",
      title: "Připomínka: zavolat zubaři", summary: "", href: "/reminders?reminder=5", source: "activity" },
    { id: "activity:850", occurred_at: ago(3 * 24 * H), module_id: "wot", entity_type: "wot_grind", entity_id: "2", kind: "updated",
      title: "Grind upraven: Object 279 (e)", summary: "", href: "/wot?grind=2", source: "activity" },
    { id: "activity:700", occurred_at: ago(10 * 24 * H), module_id: "work", entity_type: "work_session", entity_id: "9", kind: "deleted",
      title: "Směna smazána", summary: "", href: null, source: "activity" },
  ],
  calls: [],
};
function changesResponse(url) {
  changesState.calls.push(url.search);
  const available = new Set(modulesConfig().filter((m) => m.available).map((m) => m.id));
  const since = Date.parse(url.searchParams.get("since") || ago(7 * 24 * H));
  const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 50), 200));
  const wanted = (url.searchParams.get("module") || "").split(",").filter(Boolean);
  const inWindow = changesState.items
    .filter((i) => Date.parse(i.occurred_at) >= since && (i.module_id === null || available.has(i.module_id)))
    .sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : -1));
  const counts = new Map();
  for (const i of inWindow) counts.set(i.module_id ?? "core", (counts.get(i.module_id ?? "core") ?? 0) + 1);
  const filters = [
    ...(counts.has("core") ? [{ id: "core", label: "Obecné", count: counts.get("core") }] : []),
    ...MODULES.filter((m) => counts.has(m.id)).map((m) => ({ id: m.id, label: m.label, count: counts.get(m.id) })),
  ];
  const items = wanted.length ? inWindow.filter((i) => wanted.includes(i.module_id ?? "core")) : inWindow;
  return { since: new Date(since).toISOString().replace(/\.\d{3}Z$/, "Z"), items: items.slice(0, limit), total: items.length,
    truncated: items.length > limit, filters };
}

function send(res, req, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    ...extraHeaders,
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": req.headers.origin || "*",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

// Game Enrichment B: stavový WoT (splnění grindu, historie, milníky, screenshoty). Výchozí data = fixtures ze
// skutečného wot_service; /__mock/wot/reset vrátí výchozí stav. Screenshoty = neutrální testovací PNG (ne herní
// grafika); id 5 představuje soubor smazaný z disku (404 → náhradní stav v galerii).
// MRK-86: týden mocku = týden fixture Dnes (neděle 11. 10. 2026 → pondělí 5. 10.)
const PROGRESS_WEEK = "2026-10-05";
const PROGRESS_PREV = "2026-09-28";
const CREDIT_LABELS = { pending: "nesplněn", passed: "splněn", failed: "neuznán" };
// MRK-112: rytmus výuky jako backend (každý týden / ob týden od kotvy), 26 kalendářních týdnů zpět
const isoAddWeeks = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 7 * 86400000).toISOString().slice(0, 10);
// MRK-148: p.timetable = týdny s výukou z rozvrhu (cvičení / semináře / laborky) – přebíjí ruční rytmus
const isClassWeek = (p, iso) => (p.timetable ? p.timetable.includes(iso)
  : p.every !== 2 || Math.round((Date.parse(iso) - Date.parse(p.anchor)) / (7 * 86400000)) % 2 === 0);
// stejné texty a úrovně jako backend modules/school/progress.py (zjednodušeně, jen pro UI kontroly)
function subjectProgress(s) {
  const p = schoolState.progress[s.id] ?? (schoolState.progress[s.id] = { credit: "pending", creditDate: null, limit: null, weeks: {} });
  const classWeeks = Array.from({ length: 26 }, (_, i) => isoAddWeeks(PROGRESS_WEEK, -i)).filter((w) => isClassWeek(p, w));
  const weeks = Object.entries(p.weeks).filter(([w]) => isClassWeek(p, w)).sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([week_start, present]) => ({ week_start, present }));
  const present = weeks.filter((w) => w.present).length;
  const absent = weeks.length - present;
  const remaining = p.limit === null ? null : p.limit - absent;
  const level = remaining === null ? null : remaining < 0 ? "exceeded" : remaining === 0 ? "exhausted" : remaining === 1 ? "last" : "ok";
  const base = weeks.length ? `byl ${present} z ${weeks.length}` : "docházka zatím nezapsaná";
  const tail = { exceeded: `limit překročen o ${-remaining}`, exhausted: "už žádná nezbývá", last: "zbývá poslední" }[level] ?? `zbývá ${remaining}`;
  const text = p.limit === null ? (absent ? `${base}, absence ${absent}` : base) : `${base}, absence ${absent} z max. ${p.limit} (${tail})`;
  const warning = p.credit !== "passed" && ["last", "exhausted", "exceeded"].includes(level)
    ? `${s.name}: ${level === "exceeded" ? "limit absencí překročen" : level === "exhausted" ? "vyčerpané absence" : "zbývá poslední povolená absence"} (${absent} z max. ${p.limit})`
    : null;
  const exams = schoolState.exams.filter((e) => e.subject_id === s.id);
  const closed = exams.filter((e) => !SCHOOL_EXAM_OPEN.includes(e.status ?? ""));
  return {
    id: s.id, name: s.name, code: s.code ?? "", semester: s.semester ?? "", active: s.active,
    credit: { status: p.credit, label: CREDIT_LABELS[p.credit], date: p.creditDate },
    exams: { open: exams.length - closed.length, closed: closed.length, passed: closed.filter((e) => e.status === "passed").length,
      failed: closed.filter((e) => e.status === "failed").length,
      results: closed.map((e) => ({ id: e.id, title: e.title, date: e.exam_date, outcome: e.status,
        outcome_label: { passed: "složeno", failed: "nesloženo" }[e.status] ?? "bez hodnocení", result: e.result_value ?? null })) },
    attendance: { present, absent, recorded: weeks.length, limit: p.limit, remaining, level, text, warning,
      this_week: isClassWeek(p, PROGRESS_WEEK) ? p.weeks[PROGRESS_WEEK] ?? null : null, weeks,
      class_weeks: classWeeks, class_this_week: isClassWeek(p, PROGRESS_WEEK) },
    schedule: { source: p.timetable ? "timetable" : "manual", every: p.every === 2 ? 2 : 1, anchor: p.every === 2 ? p.anchor : null },
  };
}
const progressCalls = [];
let failNextAttendance = false;
// MRK-14: stavová Škola (splnění / uzavření / znovuotevření); /__mock/school/reset vrátí fixtures.
const schoolState = {};
const remindersState = { stateful: false, removed: new Set() };

// MRK-127: World of Warcraft – stavový mock tvaru skutečného `GET /wow` (modules/wow/service.overview).
// /__mock/wow/reset vrátí výchozí stav; ?configured=0 = server bez klíčů Blizzard API; ?forever=1 = WoW Forever (MRK-130).
const WOW_CHARS = () => [
  { id: 1, name: "Thrallík", realm_slug: "pyrewood-village", realm_name: "Pyrewood Village", level: 42, target_level: 60,
    levels_to_go: 18, at_target: false, class_name: "Shaman", race_name: "Orc", faction: "Horde", active_spec: "Enhancement",
    item_level: null, professions: [{ name: "Mining", skill: 150, max: 225, secondary: false }, { name: "Herbalism", skill: 140, max: 225, secondary: false }],
    last_login_at: "2026-10-11T10:00:00Z", sync_status: "ok", sync_label: "aktuální", last_synced_at: new Date(Date.now() - 3 * 3600e3).toISOString(),
    // MRK-139: obrázky z character-media (UI kontrola je podvrhne neutrálním PNG, nic se nestahuje)
    avatar_url: "https://render.worldofwarcraft.com/eu/character/pyrewood-village/1/1-avatar.jpg",
    render_url: "https://render.worldofwarcraft.com/eu/character/pyrewood-village/1/1-main-raw.png" },
  { id: 2, name: "Jaina", realm_slug: "pyrewood-village", realm_name: "Pyrewood Village", level: 60, target_level: 60,
    levels_to_go: 0, at_target: true, class_name: "Mage", race_name: "Human", faction: "Alliance", active_spec: null,
    item_level: null, professions: [], last_login_at: null, sync_status: "ok", sync_label: "aktuální",
    last_synced_at: new Date(Date.now() - 26 * 3600e3).toISOString() },
  { id: 3, name: "Rexxar", realm_slug: "golemagg", realm_name: "golemagg", level: null, target_level: null, levels_to_go: null,
    at_target: false, class_name: null, race_name: null, faction: null, active_spec: null, item_level: null, professions: [],
    last_login_at: null, sync_status: "not_found", sync_label: "postava nenalezena", last_synced_at: null },
];
// MRK-128: sbírka – historie 8 dní (týdenní trend +3 mounti), seznam „chci získat" (1 chybí, 1 získaný)
const WOW_DAY = (back) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
const WOW_COLLECTIONS = () => ({
  history: [
    { day: WOW_DAY(8), mounts: 41, pets: 30, achievements: 210, achievement_points: 2140, updated_at: null },
    { day: WOW_DAY(5), mounts: 42, pets: 30, achievements: 214, achievement_points: 2180, updated_at: null },
    { day: WOW_DAY(2), mounts: 43, pets: 31, achievements: 216, achievement_points: 2200, updated_at: null },
    { day: WOW_DAY(0), mounts: 44, pets: 31, achievements: 219, achievement_points: 2235, updated_at: new Date(Date.now() - 2 * 3600e3).toISOString() },
  ],
  wishes: [
    { id: 1, kind: "mount", kind_label: "mount", name: "Invincible's Reins", acquired: false, acquired_at: null, created_at: "2026-11-01T10:00:00Z" },
    { id: 2, kind: "achievement", kind_label: "achievement", name: "Loremaster", acquired: true, acquired_at: new Date(Date.now() - 26 * 3600e3).toISOString(), created_at: "2026-10-01T10:00:00Z" },
  ],
  seq: 10,
});
let tradingMode = "ok";
function tradingOverview() {
  if (tradingMode === "setup") return { configured: false, status: "not_configured" };
  if (tradingMode === "down") return { configured: true, status: "unavailable", message: "Trading API neodpovídá (URLError). Zkontroluj kontejnery standa-trading." };
  const st = (name, total, ret, vs, extra = {}) => ({ name, label: name === "buy_hold_spy" ? "SPY (benchmark)" : name, benchmark: name === "buy_hold_spy",
    total, return_pct: ret, vs_spy: vs, invested_pct: null, active: true, disabled_reason: null, ...extra });
  return {
    configured: true, status: "ok", report_date: "2026-11-24", best: "sma_cross",
    health: { ok: true, data_until: "2026-11-24", stale: false, runs: [
      { job: "collect", status: "ok", at: "2026-11-24T22:05:00Z" }, { job: "trade", status: "ok", at: "2026-11-24T22:10:00Z" }] },
    strategies: [
      st("sma_cross", 10011.96, 0.12, 0.44, { invested_pct: 15.2 }), st("ema_trailing", 9972.11, -0.28, 0.04, { invested_pct: 18.4 }),
      st("rsi_revert", 8820.4, -11.8, -11.48, { active: false, disabled_reason: "drawdown 12 % > 10 %", invested_pct: 0 }),
      st("buy_hold_spy", 9967.77, -0.32, null, { invested_pct: 94.1 }),
    ],
    fills: [{ strategy: "sma_cross", side: "buy", symbol: "AAPL", qty: 2 }, { strategy: "buy_hold_spy", side: "buy", symbol: "SPY", qty: 13 }],
    signals: [{ strategy: "ema_trailing", action: "sell", symbol: "XOM" }],
    // tvary ze skutečného API standa-trading (/equity, /positions, /orders)
    // 90 dní (2026-08-27 … 2026-11-24) jako skutečné /equity?days=90: den i → 10 000 + i × krok (propad dní 60–62)
    equity: { sma_cross: tradingCurve(10), ema_trailing: tradingCurve(5), buy_hold_spy: tradingCurve(2) },
    positions: [
      { strategy: "sma_cross", symbol: "AAPL", qty: 2, avg_price: 347.9539, opened_date: "2026-11-23", last_close: 354.07, last_date: "2026-11-24", pnl_pct: 1.76, pnl_usd: 12.23 },
      { strategy: "sma_cross", symbol: "AMZN", qty: 3, avg_price: 260.3901, opened_date: "2026-11-23", last_close: 252.29, last_date: "2026-11-24", pnl_pct: -3.11, pnl_usd: -24.3 },
      { strategy: "ema_trailing", symbol: "UNH", qty: 3, avg_price: 322.4612, opened_date: "2026-11-23", last_close: 341.88, last_date: "2026-11-24", pnl_pct: 6.02, pnl_usd: 58.26 },
    ],
    orders_pending: [{ id: 19, strategy: "ema_trailing", side: "buy", symbol: "COST", qty: 0.9179, created_date: "2026-11-24", fill_date: null, fill_price: null, fee: null }],
    orders_filled: [{ id: 16, strategy: "ema_trailing", side: "sell", symbol: "XOM", qty: 6, created_date: "2026-11-23", fill_date: "2026-11-24", fill_price: 157.3413, fee: 1 }],
  };
}
function tradingCurve(step) {
  const start = Date.UTC(2026, 7, 27);
  let peak = 0;
  return Array.from({ length: 90 }, (_, i) => {
    const total = 10000 + i * step - (i >= 60 && i <= 62 ? 80 : 0);
    peak = Math.max(peak, total);
    return { date: new Date(start + i * 864e5).toISOString().slice(0, 10), total, drawdown_pct: Math.round(((total - peak) / peak) * 10000) / 100 };
  });
}
const TIMETABLE_KINDS = { lecture: "Přednáška", seminar: "Seminář", exercise: "Cvičení", lab: "Laboratoř" };
const TT_DAYS = ["pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota", "neděle"];
function timetableEntry(id, b) {
  const subject = (fixture("school-subjects") || []).find((s) => s.id === Number(b.subject_id));
  return { id, subject_id: Number(b.subject_id), subject_name: subject ? subject.name : `Předmět ${b.subject_id}`, title: subject ? subject.name : "",
    kind: b.kind, kind_label: TIMETABLE_KINDS[b.kind] ?? null, room: b.room ?? null, weekday: Number(b.weekday), weekday_label: TT_DAYS[Number(b.weekday)],
    start: b.start, end: b.end, valid_from: b.valid_from, valid_until: b.valid_until,
    // MRK-142: rytmus (každý / ob týden); next_date backend počítá z dneška, mock ho jen opakuje z fixture
    every: Number(b.every) === 2 ? 2 : 1, week_anchor: b.week_anchor ?? b.valid_from, next_date: b.next_date ?? null,
    next_regular_date: b.next_regular_date ?? b.next_date ?? null, exceptions: [] };
}
function TIMETABLE() {
  const subjects = fixture("school-subjects") || [];
  const first = subjects[0] ? subjects[0].id : 1;
  return { seq: 10, entries: [
    timetableEntry(1, { subject_id: first, kind: "lecture", weekday: 0, start: "09:00", end: "10:30", room: "S5", valid_from: "2026-10-01", valid_until: "2027-01-31" }),
    timetableEntry(2, { subject_id: first, kind: "exercise", weekday: 2, start: "12:20", end: "13:50", room: "K2", valid_from: "2026-10-01", valid_until: "2027-01-31",
      every: 2, week_anchor: "2026-10-05", next_date: "2026-12-09" }),
  ] };
}
let timetableState = TIMETABLE();
// MRK-153: syntetické statistiky WoT – „teď“ = 11. 10. 2026 10:00 UTC (týden fixture Dnes), data od 1. 9. 2026
const WOT_STATS_NOW = Date.parse("2026-10-11T10:00:00Z");
const WOT_STATS_SINCE = Date.parse("2026-09-01T08:00:00Z");
const WOT_PERIODS = [["today", "Dnes", 1], ["3d", "3 dny", 3], ["week", "Týden", 7], ["month", "Měsíc", 30], ["half", "Půl roku", 182], ["all", "Celkově", null]];
// ---------- MRK-157: Počítač (spárovaná PC) ----------
function devicesInitial() {
  const at = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
  return {
    seq: 3,
    devices: [{
      id: 1, name: "Herní PC", platform: "windows", agent_version: "0.1.0", created_at: at(60 * 24), revoked: false,
      wake_ready: true, offline: false, // MRK-161: /__mock/devices/offline přepne PC na vypnuté
      status: { cpu_percent: 14.5, ram_percent: 41.3, uptime_minutes: 185, running: ["wot"], replays_enabled: true, replays_uploaded: 3,
        wol_mac: "A8:A1:59:12:34:56",
        disks: [{ name: "C:", free_gb: 120.5, total_gb: 476 }, { name: "D:", free_gb: 40, total_gb: 931 }] },
      apps: [{ id: "wot", name: "World of Tanks" }, { id: "wgc", name: "Wargaming Game Center" }, { id: "steam", name: "Steam" }, { id: "discord", name: "Discord" }],
      recent: [
        { id: 2, kind: "power", payload: { action: "lock", delay_seconds: 0 }, status: "succeeded", label: "zamknout", created_at: at(90), completed_at: at(90), result_message: "Zamknutí hned" },
        { id: 1, kind: "launch_app", payload: { app_id: "wot" }, status: "succeeded", label: "spustit World of Tanks", created_at: at(180), completed_at: at(180), result_message: "Spuštěno: World of Tanks" },
      ],
    }],
  };
}
let devicesState = devicesInitial();
let opsDeliveriesRetried = false; // MRK-249: mock Provozní chyby
let opsCalendarRefreshed = false; // MRK-247: mock Integrace

// MRK-164: čas v aplikacích z PC – 7 dní, dnes = poslední den, týden se počítá jen z ukázkových hodnot
function mockAppTime() {
  const mins = [[95, 20], [0, 0], [140, 35], [60, 0], [210, 45], [30, 15], [85, 25]]; // [WoT, Discord]
  const days = mins.map(([wot, discord], i) => {
    const d = new Date(Date.now() - (6 - i) * 86400000);
    const apps = [{ name: "World of Tanks", minutes: wot }, { name: "Discord", minutes: discord }].filter((a) => a.minutes > 0);
    return { date: d.toISOString().slice(0, 10), minutes: wot + discord, apps };
  });
  const week = { minutes: 0, apps: [{ name: "World of Tanks", minutes: 325 }, { name: "Discord", minutes: 85 }] };
  week.minutes = week.apps.reduce((a, x) => a + x.minutes, 0);
  return { days, today: { minutes: days[6].minutes, apps: days[6].apps }, week };
}

function devicesView() {
  const now = new Date().toISOString();
  for (const d of devicesState.devices) {
    for (const c of d.recent) {
      // simulace PC: zařazený příkaz je za ~1,5 s hotový
      if (c.status === "queued" && Date.now() - Date.parse(c.created_at) > 1500) {
        c.status = "succeeded"; c.completed_at = now; c.result_message = `Provedeno: ${c.label}`;
      }
    }
  }
  return devicesState.devices.filter((d) => !d.revoked).map(({ offline, ...d }) => ({
    ...d, online: !offline, last_seen_at: offline ? new Date(Date.now() - 3 * 3600e3).toISOString() : now, recent: d.recent.slice(0, 5),
  }));
}

function devicesCommand(d, kind, payload) {
  const verbs = { shutdown: "vypnout", sleep: "uspat", lock: "zamknout" };
  let label;
  if (kind === "launch_app") {
    const app = d.apps.find((a) => a.id === payload.app_id);
    if (!app) return null;
    label = `spustit ${app.name}`;
  } else if (kind === "power") {
    const delay = Number(payload.delay_seconds || 0);
    label = `${verbs[payload.action] || payload.action}${delay >= 60 ? ` za ${delay / 60} min` : ""}`;
  } else if (kind === "power_cancel") {
    label = "zrušit časovač vypnutí";
  } else return null;
  const cmd = { id: ++devicesState.seq, kind, payload, status: "queued", label, created_at: new Date().toISOString(), completed_at: null, result_message: null };
  d.recent.unshift(cmd);
  return cmd;
}

function wotStatsMock(period) {
  const p = WOT_PERIODS.find((x) => x[0] === period) ?? WOT_PERIODS[2];
  const days = p[2];
  const dayMs = 86400000;
  const from = days ? Date.parse("2026-10-11T00:00:00+02:00") - (days - 1) * dayMs : null;
  const iso = (t) => new Date(t).toISOString().replace(".000Z", "Z");
  const summ = (b, w, dmg, fr, xp, sv) => ({ battles: b, wins: w, win_rate: b ? Math.round(1000 * w / b) / 10 : null,
    avg_damage: b ? Math.round(10 * dmg / b) / 10 : null, avg_frags: b ? Math.round(10 * fr / b) / 10 : null,
    avg_xp: b ? Math.round(10 * xp / b) / 10 : null, survival: b ? Math.round(1000 * sv / b) / 10 : null });
  const daily = days && days > 1 ? Array.from({ length: days }, (_, i) => {
    const d = new Date(from + i * dayMs + 3 * 3600000).toISOString().slice(0, 10);
    const b = Date.parse(d) < WOT_STATS_SINCE ? 0 : (i * 7 + 3) % 9;
    return { date: d, ...summ(b, Math.round(b * 0.55), b * 3100, b, b * 900, Math.round(b * 0.4)) };
  }) : [];
  const total = days === null ? 1520 : days === 1 ? 6 : daily.reduce((a, d) => a + d.battles, 0);
  const tanks = [["Object 279 (e)", 10, 0.4], ["Kranvagn", 10, 0.35], ["Progetto 65", 8, 0.25]].map(([name, tier, share], i) => {
    const b = Math.max(0, Math.round(total * share));
    return { tank_id: i + 1, name, tier, tag: null, ...summ(b, Math.round(b * (0.6 - i * 0.05)), b * (3600 - i * 400), b * 1.1, b * 950, Math.round(b * 0.45)) };
  }).filter((t) => t.battles > 0);
  const series = (start, step) => {
    const pts = [];
    for (let t = WOT_STATS_SINCE, v = start; t <= WOT_STATS_NOW; t += 2 * dayMs, v += step) pts.push({ at: iso(t), value: Math.round(v) });
    if (from === null) return pts;
    const before = pts.filter((x) => Date.parse(x.at) < from);
    return [...(before.length ? [{ ...before[before.length - 1], at: iso(from) }] : []), ...pts.filter((x) => Date.parse(x.at) >= from)];
  };
  const rating = series(5100, 7);
  const sum = tanks.reduce((a, t) => [a[0] + t.battles, a[1] + t.wins], [0, 0]);
  return {
    period: p[0], label: p[1], periods: WOT_PERIODS.map(([key, label]) => ({ key, label })),
    from: from === null ? null : iso(from), to: iso(WOT_STATS_NOW), data_since: iso(WOT_STATS_SINCE),
    partial: from !== null && from < WOT_STATS_SINCE,
    summary: summ(sum[0], sum[1], tanks.reduce((a, t) => a + t.avg_damage * t.battles, 0), sum[0] * 1.1, sum[0] * 950, Math.round(sum[0] * 0.45)),
    best_tank: tanks[0] ?? null, tanks, daily, rating, rating_now: rating.length ? rating[rating.length - 1].value : null,
    rating_change: rating.length > 1 ? rating[rating.length - 1].value - rating[0].value : null,
    resources: { credits: series(7_800_000, 45_000), gold: series(12_500, 0), free_xp: series(150_000, 2_000), bonds: series(5_900, 20) },
  };
}
// MRK-105: propojení s Wargamingem
// amounts = hodnoty po synchronizaci; bump = příští GET /wot/account (pomalý) je „načte z Wargamingu“;
// loginFail = příští POST /wot/account/login selže (opakování bez obnovení stránky)
const WOT_ACCOUNT = () => ({ connected: false, last_sync_at: null, amounts: {}, bump: null, loginFail: false });
let wotAccount = WOT_ACCOUNT();
function wotAccountStatus() {
  const src = wotAccount.connected ? "wargaming" : "manual";
  const at = wotAccount.connected ? wotAccount.last_sync_at : "2026-10-09T17:30:00+00:00";
  const res = { ...(fixture("wot-resources") || {}), ...wotAccount.amounts };
  return { configured: true, missing: [], connected: wotAccount.connected, status: wotAccount.connected ? "connected" : "not_connected",
    expires_at: wotAccount.connected ? "2026-10-25T08:00:00+00:00" : null, last_sync_at: wotAccount.last_sync_at, error: null, error_text: null,
    resources: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { amount: v, source: src, updated_at: at }])) };
}
const wowState = { configured: true, forever: false, characters: WOW_CHARS(), seq: 10, collections: WOW_COLLECTIONS() };
function wowCollections() {
  const h = wowState.collections.history;
  const last = h.at(-1) ?? null;
  const base = h[0] && h[0] !== last ? h[0] : null;
  const keys = ["mounts", "pets", "achievements", "achievement_points"];
  const week = Object.fromEntries(keys.map((k) => [k, base && last ? last[k] - base[k] : null]));
  const wishes = [...wowState.collections.wishes].sort((a, b) => Number(a.acquired) - Number(b.acquired) || a.id - b.id);
  return { latest: last, week, history: h, wishes, open_wishes: wishes.filter((w) => !w.acquired).length };
}
function wowOverview() {
  const chars = [...wowState.characters].sort((a, b) => (b.level ?? 0) - (a.level ?? 0) || a.name.localeCompare(b.name));
  const withTarget = chars.filter((c) => c.target_level != null);
  return {
    config: wowState.configured ? { configured: true, region: "eu", namespace: wowState.forever ? "profile-forever-eu" : "profile-classic1x-eu" } : { configured: false, region: null, namespace: null },
    summary: { characters: chars.length, max_level: Math.max(0, ...chars.map((c) => c.level ?? 0)), with_target: withTarget.length,
      at_target: withTarget.filter((c) => c.level != null && c.level >= c.target_level).length },
    characters: chars,
    collections: wowCollections(),
  };
}
function wowTarget(c, target) {
  c.target_level = target;
  c.levels_to_go = target != null && c.level != null ? Math.max(0, target - c.level) : null;
  c.at_target = target != null && c.level != null && c.level >= target;
}
function resetSchool() {
  Object.assign(schoolState, { assignments: fixture("school-assignments"), exams: fixture("school-exams"),
    subjects: fixture("school-subjects") });  // MRK-75: id 4 = archivovaný předmět
  // MRK-86: zápočet a docházka – Fyzika má limit 2 a jednu absenci (zbývá poslední), Dějepis zápočet splněný
  schoolState.progress = {
    2: { credit: "pending", creditDate: null, limit: 2, weeks: { [PROGRESS_PREV]: false, "2026-09-21": true } },
    3: { credit: "passed", creditDate: "2026-10-02", limit: null, weeks: { [PROGRESS_PREV]: true } },
  };
}
resetSchool();

// MRK-172: příprava na zkoušky – mock návrhu (rovnoměrně do dnů před zkouškou, bez dnů jiných otevřených zkoušek)
const PREP_TODAY = "2026-10-11";
const prepLabel = (iso) => { const [y, m, d] = iso.split("-").map(Number); return `${d}. ${m}. ${y}`; };
const prepAddDay = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
function prepStatus(blocks) {
  const total = blocks.length, done = blocks.filter((b) => b.done).length;
  const behind = blocks.filter((b) => b.day < PREP_TODAY && !b.done).length;
  const word = (n) => (n === 1 ? "blok" : n >= 2 && n <= 4 ? "bloky" : "bloků");
  const state = !total ? "none" : done === total ? "done" : behind ? "behind" : "on_track";
  const label = state === "none" ? "Bez plánu" : state === "done" ? `${done}/${total} bloků, hotovo`
    : state === "behind" ? `${done}/${total} bloků, pozadu o ${behind} ${word(behind)}` : `${done}/${total} bloků, v plánu`;
  return { state, label, total, done, due: blocks.filter((b) => b.day < PREP_TODAY).length, behind,
    done_hours: blocks.filter((b) => b.done).reduce((s, b) => s + b.hours, 0) };
}
function prepView(id) {
  const exam = schoolState.exams.find((e) => e.id === id);
  const p = schoolState.prep[id];
  const open = SCHOOL_EXAM_OPEN.includes(exam.status ?? "");
  let proposal = null;
  if (p && open && exam.exam_date) {
    const busy = new Set(schoolState.exams.filter((e) => e.id !== id && SCHOOL_EXAM_OPEN.includes(e.status ?? "")).map((e) => e.exam_date));
    const days = [];
    for (let d = prepAddDay(PREP_TODAY, 1); d < exam.exam_date; d = prepAddDay(d, 1)) if (!busy.has(d)) days.push(d);
    const doneHours = p.blocks.filter((b) => b.done).reduce((s, b) => s + b.hours, 0);
    const hours = Math.max(0, p.settings.hours_needed - doneHours);
    const perDay = Math.max(1, Math.floor(p.settings.max_hours_per_day / p.settings.block_hours));
    const n = Math.min(Math.ceil(hours / p.settings.block_hours), days.length * perDay);
    const blocks = [];
    for (let i = 0; i < n; i++) {
      const day = days[Math.floor((i * days.length) / n)];
      const topic = p.settings.topics.length ? p.settings.topics[Math.floor((i * p.settings.topics.length) / n)] : null;
      blocks.push({ day, day_label: prepLabel(day), hours: Math.min(p.settings.block_hours, hours - i * p.settings.block_hours), topic });
    }
    const planned = blocks.reduce((s, b) => s + b.hours, 0);
    proposal = { key: `mock-${id}-${p.rev}-${p.blocks.filter((b) => b.done).length}`, blocks, hours: planned,
      shortfall_hours: Math.round((hours - planned) * 100) / 100, free_days: days.length, replaces: p.blocks.filter((b) => !b.done).length,
      remaining_hours: Math.round(hours * 100) / 100 };
  }
  return {
    exam: { id, title: exam.title, exam_date: exam.exam_date, open, subject_id: exam.subject_id },
    settings: p ? p.settings : null,
    blocks: p ? p.blocks.map((b) => ({ ...b, day_label: prepLabel(b.day) })) : [],
    status: prepStatus(p ? p.blocks : []),
    proposal,
    materials: exam.subject_id === 1 ? [{ id: 1, title: "Přednáška 1 – limity", type: "pdf", href: "/school/materials?material=1" }] : [],
  };
}
function resetPrep() {
  schoolState.prepSeq = 10;
  schoolState.prep = {
    1: { rev: 1, settings: { hours_needed: 6, max_hours_per_day: 2, block_hours: 1, topics: ["Limity", "Derivace", "Integrály"], reminder_time: "17:00" },
      blocks: [
        { id: 1, day: "2026-10-09", hours: 1, topic: "Limity", done: true, reminder_id: 501 },
        { id: 2, day: "2026-10-10", hours: 1, topic: "Limity", done: false, reminder_id: 502 },
        { id: 3, day: "2026-10-12", hours: 1, topic: "Derivace", done: false, reminder_id: 503 },
        { id: 4, day: "2026-10-13", hours: 1, topic: "Derivace", done: false, reminder_id: 504 },
        { id: 5, day: "2026-10-14", hours: 2, topic: "Integrály", done: false, reminder_id: 505 },
      ] },
  };
}
resetPrep();
const SCHOOL_ASSIGNMENT_DONE = ["done", "completed", "hotovo", "closed", "finished"];
const SCHOOL_EXAM_OPEN = ["upcoming", "scheduled", ""];

const wotState = {};
function resetWot() {
  Object.assign(wotState, {
    grinds: fixture("wot-grinds"),
    completed: fixture("wot-completed"),
    milestones: fixture("wot-milestones"),
    files: new Map(),
    seq: 100,
    // Game Enrichment C: knihovna replayů (fixtures ze skutečného wot_replay_service)
    replays: fixture("wot-replays").items,
    // MRK-106: odznaky všech tanků (tvar wot_mastery_service.overview); refresh „najde“ nové M na IS-3
    mastery: WOT_MASTERY(),
    // další WoT účty (druhý účet hráče); id 0 = hlavní účet z env serveru
    accounts: [],
  });
}
function wotAccounts() {
  return [{ id: 0, label: "Hlavní účet", nickname: null, primary: true, last_sync_at: null, last_result: null },
    ...wotState.accounts.map((a) => ({ id: a.id, label: a.nickname, nickname: a.nickname, primary: false,
      last_sync_at: wotNow(), last_result: "ok", message: null }))];
}
function wotAccountRef(url) {
  const id = Number(url.searchParams.get("account") || 0);
  return wotState.accounts.some((a) => a.id === id) ? id : 0;
}
function WOT_MASTERY() {
  const t = (tank_id, name, tier, nation, nation_label, type_label, mark, battles, ace_count = mark === 4 ? 1 : 0) => ({
    tank_id, name, short_name: name, tag: null, tier, nation, nation_label, type: null, type_label, mark,
    mark_label: ["–", "III", "II", "I", "M"][mark], battles, ace_count, ace_detected_at: null, ace_milestone_id: null, pending_replay: false,
  });
  return [
    t(1, "Object 279 (e)", 10, "ussr", "SSSR", "TT", 4, 310, 3),
    t(2, "Kranvagn", 10, "sweden", "Švédsko", "TT", 3, 140),
    t(3, "IS-3", 8, "ussr", "SSSR", "TT", 2, 220),
    t(4, "Progetto M35 mod. 46", 8, "italy", "Itálie", "ST", 4, 180),
    t(5, "Löwe", 8, "germany", "Německo", "TT", 0, 12),
    t(6, "T-34", 5, "ussr", "SSSR", "ST", 1, 60),
  ];
}
function wotMasteryOverview(account = 0) {
  // další účet: jiné odznaky (tvar stejný) – tanky 1, 3 a 5, Löwe s M
  const source = account ? wotState.mastery.filter((r) => [1, 3, 5].includes(r.tank_id))
    .map((r) => ({ ...r, ...(r.tank_id === 5 ? { mark: 4, mark_label: "M", ace_count: 1, battles: 95 } : { mark: 1, mark_label: "III", battles: 30 }) }))
    : wotState.mastery;
  const rows = [...source].sort((a, b) => (b.tier ?? 0) - (a.tier ?? 0) || b.mark - a.mark || a.name.localeCompare(b.name));
  const by_mark = { M: 0, I: 0, II: 0, III: 0, "–": 0 };
  for (const r of rows) by_mark[r.mark_label] += 1;
  return { config: { configured: true, region: "eu" }, account, accounts: wotAccounts(),
    summary: { tanks: rows.length, with_ace: by_mark.M, by_mark, last_synced_at: new Date(Date.now() - 2 * 3600e3).toISOString(),
      pending_replays: rows.filter((r) => r.pending_replay).length },
    tanks: rows };
}
// ui-check nahrává scripts/fixtures/replay-upload.wotreplay (syntetický) → odpověď skutečného serveru pro tentýž soubor
const REPLAY_UPLOAD = fixture("wot-replay-upload");
const REPLAY_MAGIC = Buffer.from([0x12, 0x32, 0x34, 0x11]);
const PRESET_TAGS = ["mko", "carry", "spotting", "record", "mistake", "fun", "close-game"];
const normText = (t) => String(t ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
function replayView(r) {
  const m = r.linked_milestone_id ? wotMilestone(r.linked_milestone_id) : null;
  const milestone = m ? { id: m.id, tank: m.tank, mastery: m.mastery, map_name: m.map_name, played_on: m.played_on, screenshots: m.screenshots } : null;
  return { ...r, linked_milestone_id: m ? m.id : null, milestone };
}
function replayList(qs) {
  const rows = wotState.replays;
  const facets = {
    tanks: [...new Set(rows.map((r) => r.tank_name || r.tank_tag).filter(Boolean))].sort((a, b) => normText(a).localeCompare(normText(b))),
    maps: [...new Set(rows.map((r) => r.map_name).filter(Boolean))].sort((a, b) => normText(a).localeCompare(normText(b))),
    tags: [...new Set(rows.flatMap((r) => r.tags))].sort((a, b) => ((PRESET_TAGS.indexOf(a) + 1 || 99) - (PRESET_TAGS.indexOf(b) + 1 || 99)) || a.localeCompare(b)),
  };
  const q = normText(qs.get("q"));
  const g = (k) => qs.get(k) || "";
  let out = rows.filter((r) => {
    const hay = normText([r.tank_name, r.tank_tag, r.map_name, r.notes, r.original_filename, r.tags.join(" ")].filter(Boolean).join(" "));
    if (q && !q.split(" ").every((w) => hay.includes(w))) return false;
    if (g("tank") && ![r.tank_name, r.tank_tag].includes(g("tank"))) return false;
    if (g("map") && r.map_name !== g("map")) return false;
    if (g("tag") && !r.tags.includes(g("tag").toLowerCase())) return false;
    if (g("favorite") && String(r.favorite) !== g("favorite")) return false;
    if (g("mastery") && (r.mastery || "none") !== g("mastery")) return false;
    if (g("result") && r.battle_result !== g("result")) return false;
    return true;
  });
  const sort = g("sort") || "played_desc";
  if (sort === "uploaded_desc") out = [...out].sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at) || b.id - a.id);
  else {
    const dated = out.filter((r) => r.played_at).sort((a, b) => a.played_at.localeCompare(b.played_at) || a.id - b.id);
    if (sort === "played_desc") dated.reverse();
    out = [...dated, ...out.filter((r) => !r.played_at).sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at))];
  }
  return { items: out.map(replayView), total: rows.length, facets, preset_tags: PRESET_TAGS, statuses: ["parsed", "partial", "unsupported", "invalid"] };
}
resetWot();
const SHOT_COLORS = [[58, 70, 84], [64, 80, 72], [84, 70, 58], [70, 64, 90]];
const wotNow = () => new Date().toISOString().slice(0, 19) + "Z";
function wotMilestone(id) {
  return wotState.milestones.find((m) => m.id === id);
}

// Auth (Roadmap 4C – kontrola proxy a loginu): session cookie „expired" = neplatná session, jinak platná.
// POST /auth/login: PIN 1234 nastaví cookie „ok", jiný PIN = 401 invalid_credentials (jako backend).
const AUTH_COOKIE = "standa_hub_session";
const normalizeQuery = (t) => String(t ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
const searchCalls = []; // pro ui-check: kolik dotazů /search přišlo (debounce)
const quickAddCalls = []; // Roadmap 4E: texty /quick-add/parse (debounce, žádný zápis při rozboru)
const quickAddPrepared = [];
const quickAddConfirmed = [];
const quickAddFailOnce = new Set();
let quickAddSeq = 0;
// Roadmap 4H: akce z Dnes. Stav dne = fixture vygenerovaná skutečným backendem PO dané akci
// (today-after-*.json); /__mock/today/fail?mode=error|stale|confirm_error nastaví jednorázové selhání.
const todayState = { fixture: "today", fail: null, calls: [], seq: 0, undone: new Set() };
// MRK-256: Denní uzávěrka (syntetická data shodná s fixtures/today.json)
const eveningState = { settings: { enabled: true, time: "21:00" }, puts: [] };
const EV = (id, type, title, status, href, extra = {}) => ({ id, type, title, subtitle: "", area: null, date: "2026-10-11", time: null, status, href, source_id: Number(id.split(":")[1]), actions: [], ...extra });
function eveningPayload(todayCalls) {
  const snoozed = new Set(todayCalls.filter((c) => c.startsWith("snooze:")).map((c) => c.split(":").slice(1, 3).join(":")));
  const open = [
    EV("reminder:7", "reminder", "Vyndat prádlo", "due", "/reminders?reminder=7", { time: "13:00", actions: ["complete", "snooze"] }),
    EV("assignment:8", "assignment", "Esej o ústavě", "open", "/school?assignment=8", { actions: ["complete"] }),
    EV("assignment:1", "assignment", "Sada", "overdue", "/school?assignment=1", { date: "2026-10-02", actions: ["complete"] }),
    EV("reminder:5", "reminder", "Koupit lístky", "overdue", "/reminders?reminder=5", { date: "2026-10-10", actions: ["complete", "snooze"] }),
  ].filter((it) => !snoozed.has(it.id));
  const done = [EV("reminder:6", "reminder", "Zavolat mámě", "done", "/reminders?reminder=6", { time: "10:00" })];
  const tomorrow = [EV("reminder:2", "reminder", "Zalít květiny", "upcoming", "/reminders?reminder=2", { date: "2026-10-12", time: "08:00" })];
  const plural = (n, a, b, c) => (n === 1 ? a : n >= 2 && n <= 4 ? b : c);
  return {
    feature_enabled: true, settings: eveningState.settings,
    due: eveningState.settings.enabled && eveningState.settings.time <= "21:30",
    notified_at: null,
    review: {
      date: "2026-10-11",
      summary: `Uzávěrka: hotovo ${done.length} ${plural(done.length, "věc", "věci", "věcí")}, otevřené ${open.length}, zítra ${tomorrow.length} ${plural(tomorrow.length, "termín", "termíny", "termínů")}.`,
      done, done_count: done.length, open, open_count: open.length, tomorrow, tomorrow_count: tomorrow.length,
      suggestions: open.filter((it) => it.actions.includes("snooze")).map((it) => ({ ref: it.id, title: it.title, action: "snooze", option: "tomorrow", label: "Odložit na zítra 8:00" })),
      snooze_options: [{ id: "tomorrow", label: "Zítra 8:00", until_local: "2026-10-12T08:00" }],
      errors: {},
    },
  };
}
// Ranní rituál – tvar morning_ritual.payload nad fixtures/today.json; PUT uloží výběr (jen refy kandidátů).
const ritualState = { refs: [], puts: [] };
const RITUAL_DONE = new Set(["reminder:6"]);
function ritualPayload() {
  const t = fixture("today");
  const pick = (items, group, open) => items.filter((it) => /^[a-z_]+:\d+$/.test(it.id) && it.type !== "notification" && (!open || ["open", "due", "upcoming", "overdue"].includes(it.status)))
    .map((it) => ({ ref: it.id, title: it.title, area: it.area, type: it.type, time: it.time, date: it.date, href: it.href, severity: it.severity, group }));
  const candidates = { burning: pick(t.attention, "burning"), today: pick(t.timeline, "today", true), plan: pick(t.priorities, "plan") };
  const all = Object.values(candidates).flat();
  const items = ritualState.refs.map((ref) => { const c = all.find((x) => x.ref === ref); return { ref, title: c.title, area: c.area, href: c.href, done: RITUAL_DONE.has(ref) }; });
  return { date: t.date, max_priorities: 3, candidates, priorities: { items, done: items.filter((x) => x.done).length, total: items.length }, errors: {} };
}
const sessionOf = (req) => /(?:^|;\s*)standa_hub_session=([^;]+)/.exec(req.headers.cookie || "")?.[1] ?? null;

// MRK-18 A2: stav modulů mocku (uložené volby a vynucení „prostředím").
const moduleOverrides = new Map();
const moduleLocked = new Map();
function modulesConfig() {
  return MODULES.map((m) => {
    const locked = moduleLocked.has(m.id);
    const enabled = locked ? moduleLocked.get(m.id) : moduleOverrides.has(m.id) ? moduleOverrides.get(m.id) : m.defaultEnabled;
    const available = enabled && m.implemented;
    return {
      id: m.id, label: m.label, available, enabled,
      source: locked ? "env" : moduleOverrides.has(m.id) ? "db" : "default",
      locked, implemented: m.implemented, default_enabled: m.defaultEnabled, depends_on: [],
      capabilities: available ? m.capabilities : [],
    };
  });
}

// MRK-64: stav importu výpisů (jen syntetická data; vestavěný účet „Ruční / hotovost" se do importu nenabízí)
const financeImport = { seq: 100, accounts: [], imports: [] };
function resetFinanceImport() {
  financeImport.seq = 100;
  financeImport.accounts = [{ id: 1, name: "Ruční / hotovost", institution: null, kind: "cash", currency: "CZK",
    masked_identifier: null, builtin: true, archived: false }];
  financeImport.imports = [];
}
resetFinanceImport();
function financeRecord(i) {
  return { import_id: i.import_id, account_id: i.account_id, status: i.status, adapter: "mbank_gpc", counts: i.counts,
    created_at: i.created_at, finished_at: i.finished_at, date_from: "2026-10-01", date_to: "2026-10-31" };
}
function financePreview(i) {
  return { preview_token: `${i.import_id}-0123456789abcdef`, import_id: i.import_id, account_id: i.account_id, status: i.status,
    already_imported: i.status === "committed", adapter: "mbank_gpc", adapter_version: "1", date_from: "2026-10-01",
    date_to: "2026-10-31", counts: i.counts, issues: i.status === "committed" ? [] : i.issues,
    issues_total: i.status === "committed" ? i.counts.invalid : i.issues.length,
    expires_at: i.status === "previewed" ? "2026-10-20T10:30:00" : null };
}

// MRK-65: transakce, kategorie a pravidla (syntetická data, stav v paměti; reset spolu s importem)
const BUILTIN_CATS = [
  ["housing", "Bydlení", "expense", null], ["food", "Potraviny", "expense", null], ["restaurants", "Restaurace a jídlo", "expense", null],
  ["transport", "Doprava", "expense", null], ["shopping", "Nákupy", "expense", null], ["entertainment", "Zábava", "expense", null],
  ["income", "Příjmy", "income", null], ["salary", "Výplata", "income", "income"], ["income_other", "Ostatní příjmy", "income", "income"],
  ["other", "Ostatní", "expense", null], ["transfers", "Převody", "transfer", null], ["uncategorized", "Nezařazeno", "system", null],
];
const ledger = { seq: 500, categories: [], rules: [], txs: [] };
const fold = (t) => String(t ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
function resetLedger() {
  ledger.seq = 500;
  ledger.categories = [];
  for (const [key, name, kind, parent] of BUILTIN_CATS) {
    const parentId = parent ? ledger.categories.find((c) => c.key === parent).id : null;
    ledger.categories.push({ id: ledger.categories.length + 1, key, name, kind, parent_id: parentId, builtin: true, archived: false });
  }
  ledger.rules = [{ id: 1, rule_type: "merchant_contains", rule_label: "Obchodník obsahuje", pattern: "albert", description: "Albert = potraviny",
    priority: 100, direction: "out", amount_min_minor: null, amount_max_minor: null, account_id: null, category_id: 2, active: true,
    archived: false, specificity: 3 }];
  const catId = (key) => ledger.categories.find((c) => c.key === key).id;
  const parties = ["ALBERT 0412", "Kino Svět", "DPP jízdenka", "Lidl Praha", "Kavárna Na rohu"];
  ledger.txs = [];
  for (let i = 0; i < 62; i++) {
    const day = `2026-10-${String(31 - Math.floor(i / 2)).padStart(2, "0")}`;
    const income = i % 13 === 0;
    const party = income ? "Zaměstnavatel s.r.o." : parties[i % parties.length];
    const isAlbert = party.startsWith("ALBERT");
    ledger.txs.push({ id: 1000 + i, booked_on: day, amount_minor: income ? 3500000 : -(1990 + i * 137), currency: "CZK",
      direction: income ? "in" : "out", description: income ? "Mzda" : `Platba kartou ${i}`, counterparty_name: party,
      counterparty_account_masked: income ? "…4821/0800" : null, vs: income ? "1026" : null, account_id: 1, import_id: 7,
      source: "import", category_id: income ? catId("salary") : isAlbert ? catId("food") : catId("uncategorized"),
      overridden: income, possible_duplicate: i === 5, voided: false, rule_id: isAlbert ? 1 : null });
  }
}
resetLedger();
function ledgerRow(t) {
  const row = { ...t };
  delete row.rule_id;
  return { ...row, category_name: ledger.categories.find((c) => c.id === t.category_id)?.name ?? "Nezařazeno" };
}
function ledgerDetail(t) {
  const rule = t.rule_id ? ledger.rules.find((r) => r.id === t.rule_id) : null;
  const system = rule ? { category_id: rule.category_id, category_name: ledger.categories.find((c) => c.id === rule.category_id)?.name } : null;
  return { ...ledgerRow(t), account_name: "Ruční / hotovost", value_on: null, ks: null, ss: null,
    import: t.import_id ? { id: t.import_id, created_at: "2026-11-01T08:00:00" } : null, void_reason: null,
    category_origin: { kind: t.overridden ? "manual" : rule ? "rule" : "none",
      rule: rule ? { id: rule.id, description: rule.description, rule_label: rule.rule_label, archived: rule.archived } : null, system } };
}
function ruleOut(b, current) {
  const labels = { merchant_exact: "Obchodník přesně", merchant_contains: "Obchodník obsahuje", description_contains: "Popis obsahuje",
    counterparty_account: "Účet protistrany", vs: "Variabilní symbol" };
  const merged = { ...(current ?? { priority: 100, active: true, archived: false, direction: null, account_id: null,
    amount_min_minor: null, amount_max_minor: null, description: null }), ...b };
  if (!labels[merged.rule_type]) return { error: "Neznámý druh pravidla." };
  if (!current || "pattern" in b) {
    const pattern = fold(b.pattern).trim().replace(/\s+/g, " ");
    if (!pattern) return { error: "Zadej text, podle kterého se má pravidlo řídit." };
    merged.pattern = merged.rule_type === "counterparty_account" ? null : pattern;
  }
  if (!ledger.categories.some((c) => c.id === merged.category_id && c.key !== "uncategorized")) return { error: "Vyber kategorii." };
  const exact = ["merchant_exact", "counterparty_account", "vs"].includes(merged.rule_type);
  return { rule: { ...merged, rule_label: labels[merged.rule_type], specificity: (merged.account_id ? 0 : 2) + (exact ? 0 : 1) } };
}
const ruleSort = (a, b) => a.priority - b.priority || a.specificity - b.specificity || a.id - b.id;

// MRK-270: tvar `GET /finance/overview/period` (overview.period_overview) – celé měsíce mezi od a do.
function mockPeriod(kind, from, to) {
  const keys = ["income_minor", "expenses_minor", "net_minor", "transfers_in_minor", "transfers_out_minor", "count"];
  const months = [];
  let [y, m] = from.slice(0, 7).split("-").map(Number);
  const end = to.slice(0, 7);
  while (`${y}-${String(m).padStart(2, "0")}` <= end && months.length < 36) {
    const month = `${y}-${String(m).padStart(2, "0")}`;
    const o = mockOverview(month);
    months.push({ month, date_from: o.date_from, date_to: o.date_to, partial: false, future: month > "2026-10",
      totals: o.totals, other_currencies: [] });
    if (m === 12) { y += 1; m = 1; } else { m += 1; }
  }
  const totals = Object.fromEntries(keys.map((k) => [k, months.reduce((a, x) => a + x.totals[k], 0)]));
  const busiest = months.find((x) => x.totals.count) ? mockOverview(months.find((x) => x.totals.count).month) : null;
  return {
    kind, year: kind === "year" ? Number(from.slice(0, 4)) : null, date_from: from, date_to: to, currency: "CZK", totals, months,
    by_category: busiest?.by_category ?? [], largest_expenses: busiest?.largest_expenses ?? [],
    other_currencies: totals.count ? [{ currency: "EUR", income_minor: 0, expenses_minor: 1000, net_minor: -1000,
      transfers_in_minor: 0, transfers_out_minor: 0, count: 1 }] : [],
    is_empty: totals.count === 0,
  };
}

function mockOverview(month) {
  const [y, m] = month.split("-").map(Number);
  const prevMonth = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const transfers = ledger.categories.find((c) => c.key === "transfers").id;
  const uncategorized = ledger.categories.find((c) => c.key === "uncategorized").id;
  const totals = (mon) => {
    const rows = ledger.txs.filter((t) => !t.voided && t.currency === "CZK" && t.booked_on.startsWith(mon));
    const sum = (pred) => rows.filter(pred).reduce((a, t) => a + Math.abs(t.amount_minor), 0);
    const income = sum((t) => t.direction === "in" && t.category_id !== transfers);
    const expenses = sum((t) => t.direction === "out" && t.category_id !== transfers);
    return { income_minor: income, expenses_minor: expenses, net_minor: income - expenses,
      transfers_in_minor: sum((t) => t.direction === "in" && t.category_id === transfers),
      transfers_out_minor: sum((t) => t.direction === "out" && t.category_id === transfers), count: rows.length, rows };
  };
  const cur = totals(month);
  const prev = totals(prevMonth);
  const out = cur.rows.filter((t) => t.direction === "out" && t.category_id !== transfers);
  const byCat = new Map();
  for (const t of out) {
    const c = ledger.categories.find((x) => x.id === t.category_id);
    const key = c?.parent_id ?? t.category_id ?? uncategorized;
    const e = byCat.get(key) ?? { category_id: key, name: ledger.categories.find((x) => x.id === key)?.name ?? "Nezařazeno", amount_minor: 0, count: 0 };
    e.amount_minor += Math.abs(t.amount_minor);
    e.count += 1;
    byCat.set(key, e);
  }
  const ranked = [...byCat.values()].sort((a, b) => b.amount_minor - a.amount_minor || a.category_id - b.category_id);
  const by_category = ranked.slice(0, 5);
  if (ranked.length > 5) {
    const rest = ranked.slice(5);
    by_category.push({ category_id: null, name: "Ostatní kategorie", amount_minor: rest.reduce((a, r) => a + r.amount_minor, 0),
      count: rest.reduce((a, r) => a + r.count, 0) });
  }
  const pick = (t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== "rows"));
  const keys = ["income_minor", "expenses_minor", "net_minor"];
  const active = ledger.txs.filter((t) => !t.voided);
  return {
    month, date_from: `${month}-01`, date_to: `${month}-${String(last).padStart(2, "0")}`, is_current: month === "2026-10", currency: "CZK",
    totals: pick(cur),
    previous: { month: prevMonth, ...Object.fromEntries(keys.map((k) => [k, prev[k]])) },
    difference: Object.fromEntries(keys.map((k) => [k, cur[k] - prev[k]])),
    by_category,
    largest_expenses: [...out].sort((a, b) => a.amount_minor - b.amount_minor || b.id - a.id).slice(0, 5).map((t) => ({
      id: t.id, booked_on: t.booked_on, title: t.counterparty_name || t.description, amount_minor: t.amount_minor,
      category_id: t.category_id, category_name: ledger.categories.find((c) => c.id === t.category_id)?.name ?? "Nezařazeno" })),
    review: { uncategorized: active.filter((t) => t.category_id === uncategorized).length,
      possible_duplicate: active.filter((t) => t.possible_duplicate).length },
    other_currencies: [],
  };
}

function handleLedger(url, req, body, respond) {
  const path = url.pathname;
  if (path === "/finance/categories") {
    const all = url.searchParams.get("include_archived") === "true";
    if (req.method === "GET") return respond(200, ledger.categories.filter((c) => all || !c.archived), 120);
    const name = String(body?.name ?? "").trim();
    if (!name) return respond(422, { detail: "Název je povinný." }, ACTION_DELAY_MS);
    const parent = body?.parent_id ? ledger.categories.find((c) => c.id === body.parent_id) : null;
    if (parent && parent.parent_id) return respond(422, { detail: "Kategorie mají nejvýš dvě úrovně." }, ACTION_DELAY_MS);
    const cat = { id: ++ledger.seq, key: null, name, kind: body?.kind ?? "expense", parent_id: parent?.id ?? null, builtin: false, archived: false };
    ledger.categories.push(cat);
    return respond(200, cat, ACTION_DELAY_MS);
  }
  const catItem = /^\/finance\/categories\/(\d+)(\/archive)?$/.exec(path);
  if (catItem) {
    const cat = ledger.categories.find((c) => c.id === Number(catItem[1]));
    if (!cat) return respond(404, { detail: "Kategorie neexistuje." }, ACTION_DELAY_MS);
    if (catItem[2]) {
      if (cat.builtin) return respond(409, { detail: "Vestavěnou kategorii nejde archivovat." }, ACTION_DELAY_MS);
      cat.archived = true;
    } else {
      const name = String(body?.name ?? "").trim();
      if (!name) return respond(422, { detail: "Název je povinný." }, ACTION_DELAY_MS);
      cat.name = name;
    }
    return respond(200, cat, ACTION_DELAY_MS);
  }
  const accItem = /^\/finance\/accounts\/(\d+)(\/archive)?$/.exec(path);
  if (accItem) {
    const acc = financeImport.accounts.find((a) => a.id === Number(accItem[1]));
    if (!acc) return respond(404, { detail: "Účet neexistuje." }, ACTION_DELAY_MS);
    if (accItem[2]) {
      if (acc.builtin) return respond(409, { detail: "Vestavěný účet nejde archivovat." }, ACTION_DELAY_MS);
      acc.archived = true;
    } else {
      if (body?.name) acc.name = String(body.name).trim();
      if (body?.institution !== undefined) acc.institution = body.institution || null;
    }
    return respond(200, acc, ACTION_DELAY_MS);
  }
  if (path === "/finance/rules") {
    if (req.method === "GET") {
      const all = url.searchParams.get("include_archived") === "true";
      return respond(200, ledger.rules.filter((r) => all || !r.archived).sort((a, b) => Number(a.archived) - Number(b.archived) || ruleSort(a, b)), 120);
    }
    const out = ruleOut(body ?? {}, null);
    if (out.error) return respond(422, { detail: out.error }, ACTION_DELAY_MS);
    const rule = { ...out.rule, id: ++ledger.seq };
    ledger.rules.push(rule);
    return respond(200, rule, ACTION_DELAY_MS);
  }
  const ruleItem = /^\/finance\/rules\/(\d+)(\/archive)?$/.exec(path);
  if (ruleItem) {
    const idx = ledger.rules.findIndex((r) => r.id === Number(ruleItem[1]));
    if (idx < 0) return respond(404, { detail: "Pravidlo neexistuje." }, ACTION_DELAY_MS);
    if (ruleItem[2]) {
      ledger.rules[idx] = { ...ledger.rules[idx], archived: true, active: false };
      return respond(200, ledger.rules[idx], ACTION_DELAY_MS);
    }
    const out = ruleOut(body ?? {}, ledger.rules[idx]);
    if (out.error) return respond(422, { detail: out.error }, ACTION_DELAY_MS);
    ledger.rules[idx] = out.rule;
    return respond(200, out.rule, ACTION_DELAY_MS);
  }
  if (path === "/finance/ledger" && req.method === "GET") {
    const p = url.searchParams;
    const catFilter = p.get("category_id") ? Number(p.get("category_id")) : null;
    const catIds = catFilter ? [catFilter, ...ledger.categories.filter((c) => c.parent_id === catFilter).map((c) => c.id)] : null;
    const uncategorized = ledger.categories.find((c) => c.key === "uncategorized").id;
    const q = fold(p.get("q")).trim();
    let rows = ledger.txs.filter((t) =>
      (p.get("show_voided") === "true" || !t.voided) &&
      (!p.get("account_id") || t.account_id === Number(p.get("account_id"))) &&
      (!p.get("direction") || t.direction === p.get("direction")) &&
      (!catIds || catIds.includes(t.category_id)) &&
      (p.get("review") !== "uncategorized" || t.category_id === uncategorized) &&
      (p.get("review") !== "possible_duplicate" || t.possible_duplicate) &&
      (!p.get("import_id") || t.import_id === Number(p.get("import_id"))) &&
      (!p.get("date_from") || t.booked_on >= p.get("date_from")) &&
      (!p.get("date_to") || t.booked_on <= p.get("date_to")) &&
      (!q || fold(`${t.description} ${t.counterparty_name}`).includes(q)));
    const start = Number(p.get("cursor") || 0);
    const limit = Number(p.get("limit") || 50);
    const total = rows.length;
    const page = rows.slice(start, start + limit);
    rows = page.map(ledgerRow);
    return respond(200, { transactions: rows, next_cursor: start + limit < total ? String(start + limit) : null }, 180);
  }
  const txItem = /^\/finance\/ledger\/(\d+)(\/category)?$/.exec(path);
  if (txItem) {
    const tx = ledger.txs.find((t) => t.id === Number(txItem[1]));
    if (!tx) return respond(404, { detail: "Transakce neexistuje." }, ACTION_DELAY_MS);
    if (txItem[2] && req.method === "PUT") {
      const id = body?.category_id ?? null;
      if (id === null) {
        const rule = tx.rule_id ? ledger.rules.find((r) => r.id === tx.rule_id) : null;
        tx.category_id = rule ? rule.category_id : ledger.categories.find((c) => c.key === "uncategorized").id;
        tx.overridden = false;
      } else {
        if (!ledger.categories.some((c) => c.id === id)) return respond(422, { detail: "Kategorie neexistuje." }, ACTION_DELAY_MS);
        tx.category_id = id;
        tx.overridden = true;
      }
      return respond(200, ledgerDetail(tx), ACTION_DELAY_MS);
    }
    return respond(200, ledgerDetail(tx), 150);
  }
  return false;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      req.rawBody = Buffer.concat(chunks); // upload replaye (Game Enrichment C) potřebuje bajty
      const raw = req.rawBody.toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

// MRK-240: stav časovače směny mocku
const workTimer = { status: "idle", id: null, seq: 0, saved: [] };
function workTimerView() {
  if (workTimer.status === "idle") return { status: "idle", server_time: new Date().toISOString(), timer: null };
  return {
    status: workTimer.status,
    server_time: new Date().toISOString(),
    timer: { id: workTimer.id, started_at: "2026-10-11T12:00:00Z", running_since: null, paused_at: null, elapsed_seconds: 2700, pauses: 0 },
    preview: { date: "2026-10-11", hours: 0.75, too_long: false, project: "Servind", hourly_rate: 325 },
  };
}

// MRK-250: přihlášené relace (Nastavení → Bezpečnost). `/__mock/sessions/reset` vrátí výchozí stav.
function initialAuthSessions() {
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  return [
    { id: 11, device: "Chrome · Windows", ip_address: "100.64.0.2", created_at: ago(60 * 26), last_seen_at: ago(0), expires_at: ago(-60 * 24 * 29), current: true },
    { id: 12, device: "Safari · iPhone", ip_address: "100.64.0.3", created_at: ago(60 * 50), last_seen_at: ago(14), expires_at: ago(-60 * 24 * 28), current: false },
    { id: 13, device: "Firefox · Linux", ip_address: null, created_at: ago(60 * 24 * 6), last_seen_at: ago(60 * 24 * 3), expires_at: ago(-60 * 24 * 24), current: false },
  ];
}
let authSessions = initialAuthSessions();

createServer(async (req, res) => {
  const url = new URL(req.url, "http://mock");
  if (req.method === "OPTIONS") return send(res, req, 204);
  const respond = (status, body, delay = DELAY_MS, headers) => setTimeout(() => send(res, req, status, body, headers), delay);
  const body = req.method === "GET" ? null : await readBody(req);
  for (const route of SECTION_ROUTES) if (await route({ url, req, body, respond, fixture, ACTION_DELAY_MS })) return;
  if (url.pathname === "/auth/session/validate") {
    return respond(200, { valid: sessionOf(req) !== "expired", auth_disabled: false });
  }
  if (url.pathname === "/__mock/sessions/reset") { authSessions = initialAuthSessions(); return respond(200, { ok: true }, 0); }
  if (url.pathname === "/auth/sessions" && req.method === "GET") return respond(200, { auth_disabled: false, sessions: authSessions }, 120);
  if (url.pathname === "/auth/sessions/revoke-others" && req.method === "POST") {
    const n = authSessions.filter((s) => !s.current).length;
    authSessions = authSessions.filter((s) => s.current);
    return respond(200, { ok: true, revoked: n }, 200);
  }
  {
    const m = url.pathname.match(/^\/auth\/sessions\/(\d+)\/revoke$/);
    if (m && req.method === "POST") {
      const row = authSessions.find((s) => s.id === Number(m[1]));
      if (!row) return respond(404, { detail: { error: "not_found", message: "Relace neexistuje nebo už je odhlášená." } });
      if (row.current && !body?.confirm_current) return respond(409, { detail: { error: "confirm_current", message: "Potvrď odhlášení." } });
      authSessions = authSessions.filter((s) => s.id !== row.id);
      return respond(200, { ok: true, revoked: row.id, current: row.current }, 200);
    }
  }
  if (url.pathname === "/auth/login" && req.method === "POST") {
    if (body?.pin === "1234") {
      return respond(200, { ok: true }, 300, { "Set-Cookie": `${AUTH_COOKIE}=ok; Path=/; HttpOnly; SameSite=Lax` });
    }
    return respond(401, { ok: false, error: "invalid_credentials" }, 300);
  }
  // Roadmap 4D: /search – odpovědi ze skutečné search_service (fixtures/search.json, viz generátor);
  // neznámý dotaz = prázdný výsledek. Krátká prodleva ukáže stav „Hledám…".
  if (url.pathname === "/search" && req.method === "GET") {
    const nq = normalizeQuery(url.searchParams.get("q")).slice(0, 100);
    searchCalls.push(nq);
    const all = fixture("search");
    const hit = Object.entries(all).find(([k]) => normalizeQuery(k) === nq);
    return respond(200, hit ? { ...hit[1], query: nq } : { query: nq, results: [], total: 0 }, 220);
  }
  if (url.pathname === "/__mock/search-calls") return respond(200, searchCalls.splice(0));
  // MRK-64: Finance import – stavový mock (účty, náhled, potvrzení, historie). Obsah syntetického souboru řídí
  // výsledek: „UNKNOWN…" = neznámý formát, „…INVALID…" = 2 neplatné řádky; stejný obsah podruhé = už importováno.
  // Mock nikdy nevrací nic z obsahu souboru (stejně jako backend).
  if (url.pathname === "/__mock/finance/reset") {
    resetFinanceImport();
    resetLedger();
    return respond(200, { ok: true }, 0);
  }
  if (url.pathname === "/__mock/finance/state") return respond(200, { accounts: financeImport.accounts.length, imports: financeImport.imports.map((i) => i.status) }, 0);
  if (url.pathname === "/finance/accounts") {
    if (req.method === "GET") return respond(200, financeImport.accounts.filter((a) => url.searchParams.get("include_archived") === "true" || !a.archived), 120);
    if (req.method === "POST") {
      const name = String(body?.name ?? "").trim().replace(/\s+/g, " ");
      if (!name) return respond(422, { detail: "Název je povinný." }, ACTION_DELAY_MS);
      const acc = { id: ++financeImport.seq, name, institution: body?.institution || null, kind: "current", currency: "CZK",
        masked_identifier: null, builtin: false, archived: false };
      financeImport.accounts.push(acc);
      return respond(200, acc, ACTION_DELAY_MS);
    }
  }
  // MRK-270: rok / vlastní období složené z měsíčních přehledů mock ledgeru (součet měsíců = součet období)
  if (url.pathname === "/finance/overview/period" && req.method === "GET") {
    const from = url.searchParams.get("from"), to = url.searchParams.get("to");
    if (from || to) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? "") || to < from) {
        return respond(422, { detail: "Neplatné období." }, 80);
      }
      return respond(200, mockPeriod("custom", from, to), 120);
    }
    const year = /^\d{4}$/.test(url.searchParams.get("year") ?? "") ? Number(url.searchParams.get("year")) : 2026;
    return respond(200, mockPeriod("year", `${year}-01-01`, `${year}-12-31`), 120);
  }
  // MRK-66: měsíční přehled z mock ledgeru (aktuální měsíc mocku = říjen 2026)
  if (url.pathname === "/finance/overview" && req.method === "GET") {
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") ?? "") ? url.searchParams.get("month") : "2026-10";
    return respond(200, mockOverview(month), 120);
  }
  if (/^\/finance\/(ledger|rules|categories)(\/|$)|^\/finance\/accounts\/\d+/.test(url.pathname)) {
    if (handleLedger(url, req, body, respond) !== false) return;
  }
  if (url.pathname === "/finance/imports/limits" && req.method === "GET") {
    return respond(200, { max_bytes: 20 * 1024 * 1024, formats: [{ id: "mbank_gpc", version: "1", label: "mBank – GPC (ABO)" }] }, 80);
  }
  if (url.pathname === "/finance/imports" && req.method === "GET") {
    return respond(200, financeImport.imports.filter((i) => i.status !== "previewed").slice().reverse().map(financeRecord), 120);
  }
  if (url.pathname === "/finance/imports/preview" && req.method === "POST") {
    const data = (req.rawBody ?? Buffer.alloc(0)).toString("latin1");
    const accountId = Number(url.searchParams.get("account_id"));
    if (!financeImport.accounts.some((a) => a.id === accountId)) return respond(404, { detail: { category: "account_not_found" } }, ACTION_DELAY_MS);
    if (!data) return respond(400, { detail: { category: "file_empty" } }, ACTION_DELAY_MS);
    if (data.startsWith("UNKNOWN")) return respond(415, { detail: { category: "unknown_format" } }, ACTION_DELAY_MS);
    const done = financeImport.imports.find((i) => i.content === data && i.account_id === accountId && i.status === "committed");
    if (done) return respond(200, financePreview(done), ACTION_DELAY_MS);
    const invalid = data.includes("INVALID");
    const imp = { import_id: ++financeImport.seq, account_id: accountId, content: data, status: "previewed",
      counts: { new: 4, duplicate: 1, changed: 0, pending_skipped: 0, invalid: invalid ? 2 : 0, possible_duplicate: 0 },
      issues: invalid ? [{ row: 5, code: "amount_invalid", field: "amount" }, { row: 9, code: "date_invalid", field: "booked_on" }] : [],
      created_at: "2026-10-20T10:00:00", finished_at: null };
    financeImport.imports.push(imp);
    return respond(200, financePreview(imp), ACTION_DELAY_MS);
  }
  // MRK-269: odhad výdělku – skutečnost (2 sazby) a odhad podle tempa nebo podle scénáře hodin
  if (url.pathname === "/work/forecast" && req.method === "GET") return respond(200, workForecast(url.searchParams.get("scenario_hours")));
  // MRK-240: časovač směny (syntetický, bez hodin – 45 min naměřeno, uložení jen změní stav)
  if (url.pathname === "/work/timer" && req.method === "GET") return respond(200, workTimerView());
  const timerAction = /^\/work\/timer\/(start|pause|resume|finish|discard)$/.exec(url.pathname);
  if (timerAction && req.method === "POST") {
    const action = timerAction[1];
    if (action === "start") {
      if (workTimer.status !== "idle") return respond(200, { ...workTimerView(), changed: false }, ACTION_DELAY_MS);
      workTimer.status = "running";
      workTimer.id = `mock${++workTimer.seq}`;
      return respond(200, { ...workTimerView(), changed: true }, ACTION_DELAY_MS);
    }
    if (workTimer.status === "idle" || body?.timer_id !== workTimer.id) {
      return respond(409, { detail: "Časovač se mezitím změnil – načti stav znovu." }, ACTION_DELAY_MS);
    }
    if (action === "pause") workTimer.status = "paused";
    if (action === "resume") workTimer.status = "running";
    if (action === "finish" || action === "discard") {
      if (action === "finish") workTimer.saved.push({ ...body });
      workTimer.status = "idle";
      workTimer.id = null;
    }
    return respond(200, { ...workTimerView(), changed: true }, ACTION_DELAY_MS);
  }
  if (url.pathname === "/__mock/work-timer" && req.method === "GET") return respond(200, workTimer.saved);
  const financeAction = /^\/finance\/imports\/(\d+)-[0-9a-f]{16}\/(commit|cancel)$/.exec(url.pathname);
  if (financeAction && req.method === "POST") {
    const imp = financeImport.imports.find((i) => i.import_id === Number(financeAction[1]));
    if (!imp) return respond(404, { detail: { category: "preview_not_found" } }, ACTION_DELAY_MS);
    if (imp.status === "committed") return respond(409, { detail: { category: "already_imported" } }, ACTION_DELAY_MS);
    if (imp.status !== "previewed") return respond(409, { detail: { category: "preview_not_active" } }, ACTION_DELAY_MS);
    if (financeAction[2] === "cancel") {
      imp.status = "cancelled";
      imp.finished_at = "2026-10-20T10:05:00";
      return respond(200, { import_id: imp.import_id, status: imp.status }, ACTION_DELAY_MS);
    }
    if (imp.counts.invalid && url.searchParams.get("skip_invalid") !== "true") {
      return respond(409, { detail: { category: "invalid_rows_need_consent" } }, ACTION_DELAY_MS);
    }
    imp.status = "committed";
    imp.finished_at = "2026-10-20T10:05:00";
    return respond(200, financePreview(imp), ACTION_DELAY_MS);
  }
  if (url.pathname === "/finance/transactions" && req.method === "GET" && url.searchParams.has("import_id")) {
    const imp = financeImport.imports.find((i) => i.import_id === Number(url.searchParams.get("import_id")) && i.status === "committed");
    return respond(200, imp ? fixture("finance-transactions").slice(0, imp.counts.new) : []);
  }
  // MRK-18 A2: runtime stav modulů jako backend (public_config). Volby z Nastavení (PUT) platí hned, bez buildu.
  // /__mock/modules?disabled=wot,finance&locked=wot simuluje uložené volby a vynucení prostředím; /reset vše vrátí.
  if (url.pathname === "/__mock/modules/reset") {
    moduleOverrides.clear();
    moduleLocked.clear();
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/modules") {
    for (const id of (url.searchParams.get("disabled") || "").split(",").filter(Boolean)) moduleOverrides.set(id, false);
    for (const id of (url.searchParams.get("locked") || "").split(",").filter(Boolean)) moduleLocked.set(id, moduleOverrides.get(id) ?? true);
    return respond(200, { modules: modulesConfig() });
  }
  if (url.pathname === "/modules" && req.method === "GET") return respond(200, { modules: modulesConfig() }, 80);
  // MRK-184: osobnost Jarvise
  if (url.pathname === "/__mock/budget/reset") {
    Object.assign(budgetState, { settings: { ...BUDGET_DEFAULTS }, calls: [] });
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/budget") return respond(200, { calls: budgetState.calls });
  if (url.pathname === "/ai/budget" && req.method === "GET") return respond(200, budgetPayload(), 80);
  if (url.pathname === "/ai/budget" && req.method === "PUT") {
    budgetState.calls.push(body);
    budgetState.settings = { ...budgetState.settings, ...body };
    return respond(200, budgetPayload(), ACTION_DELAY_MS);
  }
  if (url.pathname === "/__mock/personality/reset") {
    Object.assign(personalityState, { traits: null, updated_at: null, calls: [] });
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/personality") return respond(200, { calls: personalityState.calls });
  if (url.pathname === "/jarvis/personality" && req.method === "GET") {
    return respond(200, { ...personalityPayload(), traits_meta: PERSONALITY_META, presets: PERSONALITY_PRESETS, defaults: PERSONALITY_DEFAULTS }, 80);
  }
  if (url.pathname === "/jarvis/personality" && req.method === "PUT") {
    const t = body?.traits ?? {};
    const keys = Object.keys(PERSONALITY_DEFAULTS);
    const valid = Object.keys(t).length === keys.length && keys.every((k) => Number.isInteger(t[k]) && t[k] >= 0 && t[k] <= 100);
    if (!valid) return respond(422, { detail: { category: "invalid_personality", message: "Osobnost musí mít všech šest vlastností jako celá čísla 0–100." } }, ACTION_DELAY_MS);
    personalityState.calls.push({ method: "PUT", traits: t });
    Object.assign(personalityState, { traits: { ...t }, updated_at: "2026-12-17T19:00:00Z" });
    return respond(200, personalityPayload(), ACTION_DELAY_MS);
  }
  if (url.pathname === "/jarvis/personality" && req.method === "DELETE") {
    personalityState.calls.push({ method: "DELETE" });
    Object.assign(personalityState, { traits: null, updated_at: null });
    return respond(200, personalityPayload(), ACTION_DELAY_MS);
  }
  // MRK-248: Historie doručení podle zařízení (Nastavení → Upozornění)
  if (url.pathname === "/push/history" && req.method === "GET") return respond(200, DELIVERY_HISTORY, 60);
  // MRK-241: Export dat (Nastavení) – katalog, obecný export a Finance jen s PINem (mock PIN 4821)
  if (url.pathname === "/__mock/exports") return respond(200, { calls: exportState.calls });
  if (url.pathname === "/__mock/exports/reset") {
    exportState.calls = [];
    return respond(200, { ok: true });
  }
  if (url.pathname === "/exports" && req.method === "GET") return respond(200, EXPORT_CATALOG, 60);
  const exportRoute = /^\/exports\/([a-z_]+)(\/authorized)?$/.exec(url.pathname);
  if (exportRoute && req.method === "POST") {
    const [, moduleId, authorized] = exportRoute;
    exportState.calls.push({ module: moduleId, authorized: Boolean(authorized), body: { ...body, pin: body?.pin ? "***" : undefined } });
    if (moduleId === "finance" && !authorized) return respond(403, { ok: false, error: "finance_separate", message: "Finance má samostatný autorizovaný export." });
    if (authorized && body?.pin !== "4821") return respond(403, { ok: false, error: "invalid_pin", message: "Nesprávný PIN." });
    if (body?.date_from && body?.date_to && body.date_from > body.date_to) return respond(400, { ok: false, error: "invalid_period", message: "Začátek období je po jeho konci." });
    const name = `standa-hub-${moduleId}-20270110-090000.${body?.format === "csv" ? "zip" : "json"}`;
    return respond(200, { schema: "standa-hub.export", schema_version: 1, module: moduleId, datasets: [] }, ACTION_DELAY_MS,
      { "Content-Disposition": `attachment; filename="${name}"`, "X-Export-Rows": "12",
        "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Rows" });
  }
  // MRK-170: Hlídání (Proactive Engine)
  if (url.pathname === "/__mock/watch/reset") {
    Object.assign(watchState, { rules: WATCH_RULES(), calls: [], snoozed: [] });
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/watch") return respond(200, { calls: watchState.calls, snoozed: watchState.snoozed });
  if (url.pathname === "/watch/rules" && req.method === "GET") return respond(200, { rules: watchState.rules }, 80);
  const watchRule = /^\/watch\/rules\/([a-z0-9_.]+)$/.exec(url.pathname);
  if (watchRule && req.method === "PATCH") {
    const rule = watchState.rules.find((r) => r.id === watchRule[1]);
    if (!rule) return respond(404, { detail: { code: "not_found", message: "Pravidlo neexistuje." } });
    watchState.calls.push({ id: rule.id, body });
    if (typeof body?.enabled === "boolean") Object.assign(rule, { enabled: body.enabled }, body.enabled ? {} : { open: 0, snoozed: 0 });
    if (typeof body?.push === "boolean") rule.push = body.push;
    for (const [key, value] of Object.entries(body?.params ?? {})) {
      if (!(key in rule.param_defaults) || typeof value !== "number" || value < 1 || value > 180) {
        return respond(422, { detail: { code: "invalid_param", message: "Neplatná hodnota parametru." } }, ACTION_DELAY_MS);
      }
      rule.params[key] = value;
    }
    return respond(200, { rules: watchState.rules }, ACTION_DELAY_MS);
  }
  const snoozeMatch = /^\/notifications\/(\d+)\/snooze$/.exec(url.pathname);
  if (snoozeMatch && req.method === "POST") {
    watchState.snoozed.push({ id: Number(snoozeMatch[1]), hours: body?.hours ?? null });
    return respond(200, { status: "ok", id: Number(snoozeMatch[1]), snoozed_until: "2026-10-12T08:00:00" }, ACTION_DELAY_MS);
  }
  if (url.pathname === "/events/stream" && req.method === "GET") return openEventStream(req, res, url);
  if (url.pathname === "/__mock/events") return respond(200, mockEvents);
  if (url.pathname === "/changes" && req.method === "GET") return respond(200, changesResponse(url), 60);
  // MRK-78: rozložení Řídicího centra na serveru (jako ui_preferences.py: jen povolený klíč, PUT {value}, DELETE)
  if (url.pathname === "/__mock/preferences/reset") {
    preferences.clear();
    preferenceCalls.length = 0;
    preferenceFail.mode = url.searchParams.get("fail");
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/preferences") return respond(200, { value: preferences.get("dashboard_layout") ?? null, calls: preferenceCalls });
  if (url.pathname === "/__mock/preferences/seed" && req.method === "POST") {
    preferences.set("dashboard_layout", body);
    return respond(200, { ok: true });
  }
  // MRK-228: vlastní menu – samostatně, ať nemíchá počty volání a výpadky kontrol rozložení (MRK-78)
  if (url.pathname === "/__mock/menu-layout/reset") { menuLayoutState.value = null; return respond(200, { ok: true }); }
  if (url.pathname === "/__mock/menu-layout") return respond(200, { value: menuLayoutState.value });
  if (url.pathname === "/preferences/menu_layout") {
    if (req.method === "PUT") menuLayoutState.value = body?.value ?? null;
    if (req.method === "DELETE") menuLayoutState.value = null;
    return respond(200, { key: "menu_layout", value: menuLayoutState.value, updated_at: null }, 40);
  }
  const pref = /^\/preferences\/([a-z_]+)$/.exec(url.pathname);
  if (pref) {
    if (pref[1] !== "dashboard_layout") return respond(404, { detail: { category: "unknown_preference" } });
    preferenceCalls.push(req.method);
    if (preferenceFail.mode === "all" || (preferenceFail.mode === "write" && req.method !== "GET")) return respond(503, { detail: "Server neodpovídá." });
    if (req.method === "PUT") preferences.set(pref[1], body?.value);
    if (req.method === "DELETE") preferences.delete(pref[1]);
    return respond(200, { key: pref[1], value: preferences.get(pref[1]) ?? null, updated_at: null }, 40);
  }
  // MRK-264: mapa vytíženosti – 14 dní od 11. 10. 2026, den 2 plný, den 3 s termíny a odhadem
  if (url.pathname === "/timeline/load-map" && req.method === "GET") {
    const start = new Date(`${url.searchParams.get("start") || "2026-10-11"}T00:00:00Z`);
    const days = Array.from({ length: Number(url.searchParams.get("days") || 14) }, (_, i) => {
      const d = new Date(start); d.setUTCDate(d.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      const busy = i === 1 ? 780 : i === 2 ? 180 : 0;
      const level = i === 1 ? ["full", "plno"] : i === 2 ? ["light", "lehce"] : ["free", "volno"];
      return { date, window_minutes: 900, busy_known: true, busy_minutes: busy, free_minutes: 900 - busy, longest_free_minutes: i === 1 ? 120 : 900 - busy,
        free_blocks: [{ starts_at: `${date}T05:00:00+00:00`, ends_at: `${date}T07:00:00+00:00`, local_date: date, local_start: "07:00", local_end: "09:00", duration_minutes: 120 }],
        events: busy ? [{ id: `calendar:${i}`, title: i === 1 ? "Blok přednášek" : "Laborka", kind: "calendar_event", href: "/calendar?event=41", local_start: "09:00", local_end: i === 1 ? "22:00" : "12:00" }] : [],
        all_day: i === 2 ? [{ id: "calendar:trip", title: "Exkurze", kind: "calendar_event", href: "/calendar?event=42" }] : [],
        deadlines: i === 2 ? [
          { id: "exam:1", kind: "exam", title: "Písemka z matiky", href: "/school?exam=1", estimate_minutes: null, estimable: false },
          { id: "task:5", kind: "task", title: "Napsat esej", href: "/tasks?task=5", estimate_minutes: 90, estimable: true },
          { id: "task:6", kind: "task", title: "Zavolat", href: "/tasks?task=6", estimate_minutes: null, estimable: true },
        ] : [],
        estimate_minutes: i === 2 ? 90 : 0, unestimated: i === 2 ? 1 : 0, level: level[0], level_label: level[1], truncated: false };
    });
    return respond(200, { start: days[0].date, end: "", days, window: { start: "07:00", end: "22:00" }, min_free_minutes: 30,
      busy_known: true, workload_complete: true, truncated: false }, 40);
  }
  // MRK-78: denní osa (jen volno pro „Můj den"; obsazenost z Kalendáře, 11. 10. 2026)
  if (url.pathname === "/timeline/day" && req.method === "GET") {
    return respond(200, { date: url.searchParams.get("date"), all_day_items: [], timed_items: [], truncated: false, free_blocks_from: ["calendar"],
      free_blocks: [
        { starts_at: "2026-10-11T05:00:00+00:00", ends_at: "2026-10-11T08:00:00+00:00", local_date: "2026-10-11", local_start: "07:00", local_end: "10:00", duration_minutes: 180 },
        { starts_at: "2026-10-11T12:00:00+00:00", ends_at: "2026-10-11T16:00:00+00:00", local_date: "2026-10-11", local_start: "14:00", local_end: "18:00", duration_minutes: 240 },
      ] }, 40);
  }
  if (url.pathname === "/__mock/changes/calls") return respond(200, changesState.calls);
  if (url.pathname === "/__mock/changes/reset") {
    changesState.items = changesState.items.filter((i) => !i.title.includes("z telefonu"));
    changesState.calls = [];
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/changes/complete") {
    const id = 100 + changesState.items.length;
    const e = mockEvent("school.assignment.completed", "school", "assignment", String(id), { assignment_id: id, subject_id: 1 });
    changesState.items.push({ id: `event:${e.id}`, occurred_at: e.occurred_at, module_id: "school", entity_type: "assignment",
      entity_id: String(id), kind: "completed", title: `Úkol splněn: Úkol z telefonu ${id}`, summary: "",
      href: `/school?assignment=${id}`, source: "event" });
    return respond(200, { ok: true, id });
  }
  const moduleMatch = url.pathname.match(/^\/modules\/([a-z_]+)$/);
  if (moduleMatch && req.method === "PUT") {
    const m = MODULES.find((x) => x.id === moduleMatch[1]);
    if (!m) return respond(404, { detail: { message: "Neznámý modul.", module: moduleMatch[1] } });
    if (!m.implemented) return respond(422, { detail: { message: "Modul zatím není hotový.", module: m.id } });
    if (moduleLocked.has(m.id)) return respond(409, { detail: { message: "Vynuceno konfigurací serveru.", module: m.id } }, 120);
    if (typeof body?.enabled !== "boolean" && body?.enabled !== null) return respond(422, { detail: "enabled musí být true/false/null" });
    const before = modulesConfig().find((x) => x.id === m.id).enabled;
    if (body.enabled === null || body.enabled === m.defaultEnabled) moduleOverrides.delete(m.id);
    else moduleOverrides.set(m.id, body.enabled);
    const after = modulesConfig().find((x) => x.id === m.id).enabled;
    if (after !== before) mockEvent(after ? "system.module.enabled" : "system.module.disabled", null, "module", m.id, { module_id: m.id, enabled: after, previous: before });
    return respond(200, modulesConfig().find((x) => x.id === m.id), 120);
  }
  // Roadmap 4E: Rychlé přidání. /quick-add/parse = odpovědi skutečného quick_add_service.parse (fixtures/quick-add.json,
  // now = 2026-10-11 17:00 UTC jako ostatní fixtures, předměty ze school-subjects.json); neznámý text = „unknown". /quick-add/prepare vrátí pending akci „qa-…", /actions/confirm
  // ji „zapíše" (bez undo). Popis „chyba" = první potvrzení selže (kontrola cesty „Zkusit znovu").
  if (url.pathname.startsWith("/quick-add/") && sessionOf(req) === "expired") return respond(401, { detail: "Not authenticated" });
  if (url.pathname === "/quick-add/parse" && req.method === "POST") {
    const text = String(body?.text ?? "").trim().replace(/\s+/g, " ");
    quickAddCalls.push(text);
    const hit = Object.entries(fixture("quick-add")).find(([k]) => k === text);
    if (text === "simuluj chybu") return respond(500, { detail: "Simulovaná chyba serveru." }, 150);
    const empty = text.length < 2;
    return respond(200, hit ? hit[1] : {
      kind: empty ? "empty" : "unknown", confidence: "low", fields: {}, display: { title: "", subtitle: "", area: null },
      warnings: [], needs_input: [], errors: [], ready: false,
    }, 150);
  }
  if (url.pathname === "/quick-add/prepare" && req.method === "POST") {
    const f = body?.fields ?? {};
    quickAddPrepared.push(body);
    const errors = [];
    if (!["reminder", "finance", "work", "exam", "assignment"].includes(body?.kind)) errors.push({ field: "kind", message: "Neznámý typ záznamu." });
    if (body?.kind === "finance" && !(Number(f.amount) > 0)) errors.push({ field: "amount", message: "Částka musí být kladná." });
    if (body?.kind === "work" && !(Number(f.hours) > 0 && Number(f.hours) <= 24)) errors.push({ field: "hours", message: "Hodiny musí být mezi 0 a 24." });
    if ((body?.kind === "exam" || body?.kind === "assignment") && !f.subject_id) errors.push({ field: "subject_id", message: "Vyber existující předmět." });
    if (errors.length) return respond(422, { detail: { errors } }, 200);
    const id = `qa-${++quickAddSeq}`;
    if (String(f.description || f.title || f.project || "").toLowerCase() === "chyba") quickAddFailOnce.add(id);
    return respond(200, { ok: true, pending_action: { id, tool: `quick_add:${body.kind}`, arguments: { ...f, _source: "quick_add" }, expires_at: null } }, 250);
  }
  if (url.pathname === "/actions/confirm" && req.method === "POST" && String(body?.action_id || "").startsWith("qa-")) {
    const id = String(body.action_id);
    if (quickAddFailOnce.delete(id)) return respond(200, { ok: false, error: "execution_failed", detail: "Zápis se nepodařil (simulace) – zkus to znovu." }, 400);
    quickAddConfirmed.push(id);
    return respond(200, { ok: true, tool: "x", arguments: {}, result: { id: quickAddConfirmed.length } }, 400);
  }
  if (url.pathname === "/__mock/quick-add") {
    return respond(200, { parse: quickAddCalls.splice(0), prepared: quickAddPrepared.splice(0), confirmed: quickAddConfirmed.splice(0) });
  }
  if (url.pathname === "/__mock/today/reset") {
    Object.assign(todayState, { fixture: "today", fail: null, calls: [], seq: 0, undone: new Set() });
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/today/fail") {
    todayState.fail = url.searchParams.get("mode");
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/today") return respond(200, todayState.calls);
  // MRK-256: Denní uzávěrka – tvar evening_review.payload (11. 10. 2026 21:30 Praha). Odložení z karty jde přes
  // POST /reminders/{id}/snooze?source=today (níže) → uzávěrka ho pak už nenabízí. /__mock/evening/reset vrátí výchozí.
  if (url.pathname === "/__mock/evening/reset") {
    Object.assign(eveningState, { settings: { enabled: true, time: "21:00" }, puts: [] });
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/evening") return respond(200, { puts: eveningState.puts });
  if (url.pathname === "/evening-review" && req.method === "GET") {
    const ev = eveningPayload(todayState.calls);
    ev.review.priorities = ritualPayload().priorities;
    return respond(200, ev);
  }
  if (url.pathname === "/__mock/ritual/reset") {
    Object.assign(ritualState, { refs: [], puts: [] });
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/ritual") return respond(200, { puts: ritualState.puts });
  if (url.pathname === "/morning-ritual" && req.method === "GET") return respond(200, ritualPayload());
  if (url.pathname === "/morning-ritual/priorities" && req.method === "PUT") {
    const refs = Array.isArray(body?.refs) ? body.refs : [];
    const known = new Set(Object.values(ritualPayload().candidates).flat().map((c) => c.ref));
    if (refs.length > 3 || !refs.every((r) => known.has(r))) return respond(422, { detail: { category: "invalid_priorities", message: "Neplatný výběr." } });
    ritualState.refs = refs;
    ritualState.puts.push(refs);
    return respond(200, ritualPayload(), ACTION_DELAY_MS);
  }
  if (url.pathname === "/evening-review/settings" && req.method === "PUT") {
    const ok = typeof body?.enabled === "boolean" && /^([01]\d|2[0-3]):[0-5]\d$/.test(String(body?.time ?? ""));
    if (!ok) return respond(422, { detail: { category: "invalid_settings", message: "Čas musí být HH:MM (00:00–23:59)." } }, ACTION_DELAY_MS);
    eveningState.settings = { enabled: body.enabled, time: body.time };
    eveningState.puts.push(eveningState.settings);
    return respond(200, { settings: eveningState.settings }, ACTION_DELAY_MS);
  }
  const todayReminder = /^\/reminders\/(\d+)\/(done|snooze)$/.exec(url.pathname);
  if (todayReminder && req.method === "POST" && url.searchParams.get("source") === "today") {
    const [, id, op] = todayReminder;
    todayState.calls.push(`${op}:reminder:${id}${body?.minutes ? `:+${body.minutes}` : body?.until_local ? `:${body.until_local}` : ""}`);
    const fail = todayState.fail;
    todayState.fail = null;
    if (fail === "error") return respond(500, { detail: "Simulovaná chyba serveru." }, 300);
    if (fail === "stale") {
      todayState.fixture = "today-after-reminder-done"; // jiná záložka ji mezitím dokončila
      return respond(400, { detail: "Připomínka už je hotová nebo zrušená." }, 300);
    }
    todayState.fixture = op === "done" ? "today-after-reminder-done" : "today-after-reminder-snooze";
    return respond(200, { id: Number(id), status: op === "done" ? "done" : "scheduled", next_label: "ne 11. 10. 2026 15:30" }, 400);
  }
  // MRK-126: volitelně stavové připomínky – Hotovo (jednorázová) / Zrušit je odebere z GET /reminders?status=active.
  // Zapíná /__mock/reminders/stateful (POST), /__mock/reminders/reset vrátí fixtures a vypne to (ostatní kontroly beze změny).
  if (url.pathname === "/__mock/wow/reset") {
    Object.assign(wowState, { configured: url.searchParams.get("configured") !== "0", forever: url.searchParams.get("forever") === "1", characters: WOW_CHARS(), seq: 10, collections: WOW_COLLECTIONS() });
    return respond(200, { ok: true });
  }
  // MRK-141: Trading – tvar modules/trading/service.overview; /__mock/trading/state?mode=ok|down|setup přepne stav
  if (url.pathname === "/__mock/trading/state") {
    tradingMode = url.searchParams.get("mode") || "ok";
    return respond(200, { ok: true });
  }
  if (url.pathname === "/trading" && req.method === "GET") {
    const day = url.searchParams.get("date");
    // den bez reportu (víkend) → jako skutečné API: chyba konektoru
    if (day === "2026-11-22") return respond(200, { configured: true, status: "unavailable", message: "Trading API vrátilo chybu 404." }, 150);
    return respond(200, day && tradingMode === "ok" ? { ...tradingOverview(), report_date: day } : tradingOverview(), 150);
  }
  if (url.pathname === "/wow" && req.method === "GET") return respond(200, wowOverview(), 150);
  if (url.pathname === "/wow/characters" && req.method === "POST") {
    const raw = String(body?.name ?? "").trim();
    const parts = raw.split(/[\s-]+/).filter(Boolean);
    const forever = parts.length === 2; // MRK-130: jméno + příjmení = WoW Forever bez realmu
    if (forever ? !parts.every((p) => /^\p{L}{2,12}$/u.test(p)) : !/^\p{L}{2,12}$/u.test(raw)) {
      return respond(400, { detail: "Jméno postavy: 2–12 písmen, bez mezer a číslic." });
    }
    const cap = (p) => p[0].toUpperCase() + p.slice(1).toLowerCase();
    const name = forever ? parts.map(cap).join(" ") : raw;
    const slug = forever ? "forever" : String(body?.realm ?? "").trim().toLowerCase().replace(/\s+/g, "-");
    if (wowState.characters.some((c) => c.realm_slug === slug && c.name.toLowerCase() === name.toLowerCase())) {
      return respond(409, { detail: "Tuhle postavu už sleduješ." }, 200);
    }
    const c = { id: ++wowState.seq, name: forever ? name : cap(name), realm_slug: slug,
      realm_name: forever ? "Forever · Normal" : String(body.realm).trim(), level: wowState.configured ? 12 : null, class_name: wowState.configured ? "Hunter" : null,
      race_name: wowState.configured ? "Night Elf" : null, faction: null, active_spec: null, item_level: null, professions: [],
      last_login_at: null, sync_status: wowState.configured ? "ok" : "pending", sync_label: wowState.configured ? "aktuální" : "čeká na načtení",
      last_synced_at: wowState.configured ? new Date().toISOString() : null };
    wowTarget(c, body?.target_level ?? null);
    wowState.characters.push(c);
    return respond(200, { result: wowState.configured ? "ok" : "not_configured",
      message: wowState.configured ? null : "WoW API není na serveru nastavené.", character: c }, 400);
  }
  const wowChar = /^\/wow\/characters\/(\d+)(\/refresh)?$/.exec(url.pathname);
  if (wowChar) {
    const c = wowState.characters.find((x) => x.id === Number(wowChar[1]));
    if (!c) return respond(404, { detail: "Postava neexistuje." });
    if (wowChar[2] && req.method === "POST") {
      c.last_synced_at = new Date().toISOString();
      return respond(200, { result: c.sync_status === "not_found" ? "not_found" : "ok", message: c.sync_status === "not_found" ? "Postava nenalezena – zkontroluj jméno a realm." : null, character: c }, 400);
    }
    if (req.method === "PATCH") { wowTarget(c, body?.target_level ?? null); return respond(200, c, 200); }
    if (req.method === "DELETE") {
      wowState.characters = wowState.characters.filter((x) => x !== c);
      return respond(200, { ok: true }, 300);
    }
  }
  // MRK-128: sbírka – tvar modules/wow/collections + router
  if (url.pathname === "/wow/collections/refresh" && req.method === "POST") {
    return respond(200, { result: wowState.configured ? "ok" : "not_configured", collections: wowCollections() }, 300);
  }
  if (url.pathname === "/wow/wishes" && req.method === "POST") {
    const kind = String(body?.kind ?? "");
    const name = String(body?.name ?? "").trim().replace(/\s+/g, " ");
    if (!["mount", "pet", "achievement"].includes(kind)) return respond(400, { detail: "Druh: mount, mazlíček nebo achievement." });
    if (name.length < 2 || name.length > 120) return respond(400, { detail: "Název: 2–120 znaků (anglicky, jak ho píše hra)." });
    if (wowState.collections.wishes.some((w) => w.kind === kind && w.name.toLowerCase() === name.toLowerCase())) return respond(409, { detail: "Tuhle položku už v seznamu máš." });
    // „Swift Brown Steed" je v mock sbírce → rovnou odškrtnuté (already_owned), ostatní čekají na API
    const owned = name.toLowerCase() === "swift brown steed";
    const w = { id: ++wowState.collections.seq, kind, kind_label: { mount: "mount", pet: "mazlíček", achievement: "achievement" }[kind], name,
      acquired: owned, acquired_at: owned ? new Date().toISOString() : null, created_at: new Date().toISOString() };
    wowState.collections.wishes.push(w);
    return respond(200, { ...w, already_owned: owned }, 250);
  }
  const wowWish = /^\/wow\/wishes\/(\d+)$/.exec(url.pathname);
  if (wowWish && req.method === "DELETE") {
    const before = wowState.collections.wishes.length;
    wowState.collections.wishes = wowState.collections.wishes.filter((w) => w.id !== Number(wowWish[1]));
    return before === wowState.collections.wishes.length ? respond(404, { detail: "Položka neexistuje." }) : respond(200, { ok: true }, 200);
  }
  if (url.pathname === "/wow/refresh" && req.method === "POST") {
    // tvar service.sync_due: nenalezená postava = selhání, ostatní ok
    if (!wowState.configured) return respond(200, { synced: 0, skipped: "not_configured" }, 200);
    const results = {};
    for (const c of wowState.characters) results[c.sync_status === "not_found" ? "not_found" : "ok"] = (results[c.sync_status === "not_found" ? "not_found" : "ok"] ?? 0) + 1;
    return respond(200, { synced: results.ok ?? 0, results, due: wowState.characters.length, remaining: 0 }, 400);
  }
  if (url.pathname === "/__mock/reminders/stateful") {
    remindersState.stateful = true;
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/reminders/reset") {
    Object.assign(remindersState, { stateful: false, removed: new Set() });
    return respond(200, { ok: true });
  }
  const reminderOp = /^\/reminders\/(\d+)\/(done|cancel)$/.exec(url.pathname);
  if (reminderOp && req.method === "POST" && remindersState.stateful) {
    const r = fixture("reminders-active").find((x) => x.id === Number(reminderOp[1]));
    if (r && (reminderOp[2] === "cancel" || r.recurrence === "none")) remindersState.removed.add(r.id);
    return respond(200, { ok: true, id: Number(reminderOp[1]) }, 300);
  }
  if (url.pathname === "/today/actions/prepare" && req.method === "POST") {
    todayState.calls.push(`prepare:${body?.ref}`);
    if (todayState.fail === "stale") {
      todayState.fail = null;
      todayState.fixture = "today-after-assignment-done";
      return respond(409, { detail: { error: "no_change", message: "Záznam už má požadované hodnoty – není co měnit." } }, 300);
    }
    const id = `today-${++todayState.seq}`;
    return respond(200, { ok: true, pending_action: { id, tool: "modify_records", arguments: { _source: "today" }, expires_at: null } }, 250);
  }
  if (url.pathname === "/actions/confirm" && req.method === "POST" && String(body?.action_id || "").startsWith("today-")) {
    const id = String(body.action_id);
    todayState.calls.push(`confirm:${id}`);
    if (todayState.fail === "confirm_error") {
      todayState.fail = null;
      return respond(200, { ok: false, error: "execution_failed", detail: "Simulovaná chyba při zápisu." }, 300);
    }
    if (id.includes("undo")) {
      todayState.fixture = "today";
      return respond(200, { ok: true, tool: "undo_change", arguments: {}, result: { undone: true } }, 300);
    }
    todayState.fixture = "today-after-assignment-done";
    return respond(200, { ok: true, tool: "modify_records", arguments: {}, result: { undo_available: true } }, 400);
  }
  if (url.pathname === "/actions/undo" && req.method === "POST" && String(body?.action_id || "").startsWith("today-")) {
    todayState.calls.push(`undo:${body.action_id}`);
    return respond(200, { ok: true, pending_action: { id: `today-undo-${body.action_id}`, tool: "undo_change", arguments: { _source: "today" } } }, 250);
  }
  if (url.pathname === "/__mock/school/timetable") {  // MRK-148: předmět s cvičením ob týden v rozvrhu (výuka tento týden)
    const id = Number(url.searchParams.get("subject"));
    subjectProgress(schoolState.subjects.find((x) => x.id === id) ?? { id, name: "" });
    schoolState.progress[id].timetable = Array.from({ length: 6 }, (_, i) => isoAddWeeks(PROGRESS_WEEK, -2 * i));
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/school/reset") {
    resetSchool();
    resetPrep();
    progressCalls.length = 0;
    failNextAttendance = false;
    return respond(200, { ok: true });
  }
  // MRK-75: předměty – archivované jen s ?include_archived=true; PATCH úprava / archivace / obnovení
  // MRK-41: ruční rozvrh (tvar modules/calendar/timetable.entry_dict); /__mock/timetable/reset vrátí výchozí stav
  if (url.pathname === "/__mock/timetable/reset") { timetableState = TIMETABLE(); return respond(200, { ok: true }); }
  if (url.pathname === "/calendar/timetable" && req.method === "GET") return respond(200, { entries: timetableState.entries, kinds: TIMETABLE_KINDS }, 120);
  if (url.pathname === "/calendar/timetable" && req.method === "POST") {
    if (!body?.subject_id) return respond(400, { detail: "Vyber předmět." });
    if (String(body.end) <= String(body.start)) return respond(400, { detail: "Konec musí být po začátku." });
    const e = timetableEntry(++timetableState.seq, body);
    timetableState.entries.push(e);
    return respond(200, e, 200);
  }
  // MRK-229: hromadný konec platnosti (všechno, nebo nic jako backend)
  if (url.pathname === "/calendar/timetable/validity" && req.method === "POST") {
    const picked = timetableState.entries.filter((e) => (body.entry_ids || []).includes(e.id));
    if (!picked.length || !body.valid_until) return respond(400, { detail: "Vyber hodiny, kterým se má změnit platnost." });
    if (picked.some((e) => e.valid_from > body.valid_until)) return respond(400, { detail: "V zadaném období není žádný takový den." });
    const changed = picked.filter((e) => e.valid_until !== body.valid_until);
    for (const e of changed) e.valid_until = body.valid_until;
    return respond(200, { updated: changed.length, entries: timetableState.entries, kinds: TIMETABLE_KINDS }, 200);
  }
  const ttEntry = /^\/calendar\/timetable\/(\d+)$/.exec(url.pathname);
  if (ttEntry) {
    const i = timetableState.entries.findIndex((e) => e.id === Number(ttEntry[1]));
    if (i < 0) return respond(404, { detail: "Hodina v rozvrhu neexistuje." });
    if (req.method === "PUT") { timetableState.entries[i] = { ...timetableEntry(timetableState.entries[i].id, body), exceptions: [] }; return respond(200, timetableState.entries[i], 200); }
    if (req.method === "DELETE") { timetableState.entries.splice(i, 1); return respond(200, { ok: true }, 200); }
  }
  const ttExc = /^\/calendar\/timetable\/(\d+)\/exceptions(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(url.pathname);
  if (ttExc) {
    const e = timetableState.entries.find((x) => x.id === Number(ttExc[1]));
    if (!e) return respond(404, { detail: "Hodina v rozvrhu neexistuje." });
    if (req.method === "POST") {
      e.exceptions = e.exceptions.filter((x) => x.date !== body.date);
      e.exceptions.push(body.action === "move"
        ? { date: body.date, action: "move", starts_at: `${body.new_date}T${body.start}:00+01:00`, ends_at: `${body.new_date}T${body.end}:00+01:00` }
        : { date: body.date, action: "cancel", starts_at: null, ends_at: null });
      return respond(200, e, 200);
    }
    if (req.method === "DELETE") { e.exceptions = e.exceptions.filter((x) => x.date !== ttExc[2]); return respond(200, e, 200); }
  }
  if (url.pathname === "/school/subjects" && req.method === "GET") {
    const all = url.searchParams.get("include_archived") === "true";
    return respond(200, schoolState.subjects.filter((s) => all || s.active), 60);
  }
  // MRK-86: zápočty a docházka (/__mock/school/progress-calls = zápisy pro kontrolu UI)
  if (url.pathname === "/school/progress" && req.method === "GET") {
    return respond(200, { week_start: PROGRESS_WEEK, previous_week_start: PROGRESS_PREV,
      subjects: schoolState.subjects.filter((s) => s.active).sort((a, b) => a.name.localeCompare(b.name, "cs")).map(subjectProgress) }, 80);
  }
  if (url.pathname === "/__mock/school/progress-calls") return respond(200, progressCalls);
  const progressMatch = /^\/school\/subject\/(\d+)\/(credit|attendance)$/.exec(url.pathname);
  if (progressMatch && req.method === "PUT") {
    const s = schoolState.subjects.find((x) => x.id === Number(progressMatch[1]));
    if (!s) return respond(404, { detail: { code: "not_found", message: "Předmět neexistuje." } });
    const b = body ?? {};
    progressCalls.push({ subject_id: s.id, kind: progressMatch[2], body: b });
    if (b.__fail || (progressMatch[2] === "attendance" && failNextAttendance)) {
      failNextAttendance = false;
      return respond(500, { detail: "Server odpověděl chybou." }, 100);
    }
    subjectProgress(s);
    const p = schoolState.progress[s.id];
    if (progressMatch[2] === "attendance" && b.present !== null && !isClassWeek(p, b.week_start)) {
      return respond(422, { detail: { code: "no_class_week", message: "V tomhle týdnu předmět výuku nemá (ob týden)." } }, 100);
    }
    if (progressMatch[2] === "credit") {
      p.credit = b.status;
      p.creditDate = b.status === "pending" ? null : b.date ?? "2026-10-11";
    } else if (b.present === null) {
      delete p.weeks[b.week_start];
    } else {
      p.weeks[b.week_start] = Boolean(b.present);
    }
    return respond(200, subjectProgress(s), 200);
  }
  if (url.pathname === "/__mock/school/fail-next-attendance") {
    failNextAttendance = true;
    return respond(200, { ok: true });
  }
  const subjectMatch = /^\/school\/subject\/(\d+)$/.exec(url.pathname);
  if (subjectMatch && req.method === "PATCH") {
    const item = schoolState.subjects.find((s) => s.id === Number(subjectMatch[1]));
    if (!item) return respond(404, { detail: { code: "not_found", message: "Předmět neexistuje." } });
    const b = body ?? {};
    if (b.name !== undefined && !String(b.name).trim()) {
      return respond(422, { detail: { code: "name_required", message: "Název předmětu je povinný." } }, 200);
    }
    if ("absence_limit" in b) {  // MRK-86: limit absencí patří k docházce
      subjectProgress(item);
      schoolState.progress[item.id].limit = b.absence_limit;
    }
    if ("attendance_every" in b) {  // MRK-112: rytmus výuky
      subjectProgress(item);
      const p = schoolState.progress[item.id];
      if (b.attendance_every === 2 && !b.attendance_anchor) {
        return respond(422, { detail: { code: "attendance_anchor_required", message: "U výuky ob týden vyber týden, kdy výuka je." } }, 150);
      }
      p.every = b.attendance_every === 2 ? 2 : 1;
      p.anchor = p.every === 2 ? b.attendance_anchor : null;
    }
    Object.assign(item, b);
    return respond(200, item, 300);
  }
  // MRK-172: příprava na zkoušky (zjednodušený tvar backendu modules/school/exam_prep.py; „dnes" = 2026-10-11).
  // Zkouška 1 má plán se skluzem o 1 blok, ostatní bez přípravy. /__mock/school/reset vrátí výchozí stav.
  if (url.pathname === "/school/exam-prep" && req.method === "GET") {
    return respond(200, Object.fromEntries(Object.keys(schoolState.prep).map((id) => [id, prepView(Number(id)).status])), 80);
  }
  // MRK-266: souhrn přípravy – plán z prepView, kartičky a testy jen u předmětu 1 (syntetické, tvar jako backend)
  const summaryMatch = /^\/school\/exam-prep\/(\d+)\/summary$/.exec(url.pathname);
  if (summaryMatch && req.method === "GET") {
    const id = Number(summaryMatch[1]);
    if (!schoolState.exams.some((e) => e.id === id)) return respond(404, { detail: { code: "not_found", message: "Zkouška neexistuje." } });
    const v = prepView(id);
    const plan = v.settings ? (() => {
      const done = v.status.done_hours, need = v.settings.hours_needed, rest = Math.max(0, need - done);
      return { state: v.status.state, label: v.status.label, blocks_done: v.status.done, blocks_total: v.status.total, behind: v.status.behind,
        hours_needed: need, done_hours: done, remaining_hours: rest, text: `${done} h z ${need} h odučeno, zbývá ${rest} h` };
    })() : null;
    const rich = v.exam.subject_id === 1;
    const sources = rich ? [
      { key: "flashcards", label: "Kartičky", href: "/flashcards?deck=1", untopiced: "2 kartičky, 1 k opakování", history: [],
        metrics: [{ label: "Kartičky", value: "14" }, { label: "K opakování", value: "5" }, { label: "Nové (ještě neopakované)", value: "3" }, { label: "Opakování za 7 dní", value: "9" }] },
      { key: "quizzes", label: "Testy", href: "/quizzes", untopiced: null,
        metrics: [{ label: "Dokončené testy", value: "2" }, { label: "Poslední test", value: "7/10 (70 %)" }, { label: "Odpovědi k předmětu", value: "11/20 správně" }],
        history: [{ label: "10. 10. 2026", value: "7/10 (70 %)" }, { label: "3. 10. 2026", value: "4/10 (40 %)" }] },
    ] : [];
    const blocksFor = (t) => { const mine = v.blocks.filter((b) => b.topic === t); return mine.length ? `${mine.filter((b) => b.done).length}/${mine.length} bloků splněno` : null; };
    const topics = rich ? [
      { topic: "Limity", in_plan: true, matched: true, plan_text: blocksFor("Limity"), entries: [
        { source: "flashcards", label: "Kartičky", text: "8 kartiček, 3 k opakování", weak: false },
        { source: "quizzes", label: "Testy", text: "2/5 naposledy správně (40 %)", weak: true }] },
      { topic: "Derivace", in_plan: true, matched: true, plan_text: blocksFor("Derivace"), entries: [
        { source: "flashcards", label: "Kartičky", text: "4 kartičky, 1 k opakování", weak: false }] },
      { topic: "Integrály", in_plan: true, matched: false, plan_text: blocksFor("Integrály"), entries: [] },
      { topic: "Posloupnosti", in_plan: false, matched: true, plan_text: null, entries: [
        { source: "quizzes", label: "Testy", text: "5/5 naposledy správně (100 %)", weak: false }] },
    ] : [];
    return respond(200, { exam: v.exam, days_left: 4, days_left_label: "zbývají 4 dny", plan, sources, topics, unavailable: [] }, 120);
  }
  const prepMatch = /^\/school\/exam-prep\/(\d+)(\/apply)?$/.exec(url.pathname);
  if (prepMatch) {
    const id = Number(prepMatch[1]);
    const exam = schoolState.exams.find((e) => e.id === id);
    if (!exam) return respond(404, { detail: { code: "not_found", message: "Zkouška neexistuje." } });
    if (req.method === "GET") return respond(200, prepView(id), 150);
    if (req.method === "PUT") {
      const b = body || {};
      if (!(b.hours_needed > 0 && b.hours_needed <= 200)) return respond(400, { detail: { code: "invalid", message: "Hodiny přípravy: víc než 0 a nejvýš 200." } });
      const old = schoolState.prep[id];
      schoolState.prep[id] = { settings: { hours_needed: b.hours_needed, max_hours_per_day: b.max_hours_per_day, block_hours: b.block_hours,
        topics: b.topics || [], reminder_time: b.reminder_time || "17:00" }, blocks: old?.blocks || [], rev: (old?.rev || 0) + 1 };
      return respond(200, prepView(id), ACTION_DELAY_MS);
    }
    if (req.method === "DELETE") {
      delete schoolState.prep[id];
      return respond(200, { deleted: true, ...prepView(id) }, ACTION_DELAY_MS);
    }
    if (req.method === "POST" && prepMatch[2]) {
      const view = prepView(id);
      if (!view.proposal || body?.proposal_key !== view.proposal.key) return respond(409, { detail: { code: "stale", message: "Návrh se mezitím změnil – načti ho znovu." } });
      const p = schoolState.prep[id];
      p.blocks = p.blocks.filter((x) => x.done).concat(view.proposal.blocks.map((x) => ({ ...x, id: ++schoolState.prepSeq, done: false, reminder_id: schoolState.prepSeq + 500 })));
      p.blocks.sort((a, c) => a.day.localeCompare(c.day));
      return respond(200, prepView(id), ACTION_DELAY_MS);
    }
  }
  const prepBlock = /^\/school\/exam-prep\/blocks\/(\d+)\/(complete|reopen)$/.exec(url.pathname);
  if (prepBlock && req.method === "POST") {
    const bid = Number(prepBlock[1]);
    const entry = Object.entries(schoolState.prep).find(([, p]) => p.blocks.some((x) => x.id === bid));
    if (!entry) return respond(404, { detail: { code: "not_found", message: "Blok neexistuje." } });
    const block = entry[1].blocks.find((x) => x.id === bid);
    if (block.done === (prepBlock[2] === "complete")) return respond(409, { detail: { code: "state", message: "Blok už je v tomhle stavu." } });
    block.done = prepBlock[2] === "complete";
    return respond(200, prepView(Number(entry[0])), ACTION_DELAY_MS);
  }
  const schoolMatch = /^\/school\/(assignment|exam)\/(\d+)\/(complete|reopen|close)$/.exec(url.pathname);
  if (schoolMatch && req.method === "POST") {
    const [, kind, rawId, action] = schoolMatch;
    const list = kind === "assignment" ? schoolState.assignments : schoolState.exams;
    const item = list.find((x) => x.id === Number(rawId));
    if (!item) return respond(404, { detail: { error: "not_found", message: "Položka neexistuje." } });
    const open = kind === "assignment" ? !SCHOOL_ASSIGNMENT_DONE.includes(item.status) : SCHOOL_EXAM_OPEN.includes(item.status);
    if ((action === "reopen") === open) return respond(409, { detail: { error: open ? "not_completed" : "already_completed", message: "Zastaralý stav." } }, 300);
    if (action === "complete") Object.assign(item, { status: "done", completed_at: new Date().toISOString().slice(0, 19) + "Z" });
    else if (action === "close") {
      const b = body ?? {};
      if (b.result_type === "percent" && !(Number(String(b.result_value).replace(",", ".")) <= 100)) {
        return respond(400, { detail: { error: "invalid_result_value", message: "Procenta: číslo 0–100." } }, 300);
      }
      Object.assign(item, { status: b.outcome || "passed", completed_at: new Date().toISOString().slice(0, 19) + "Z", result_type: b.result_type ?? null,
        result_value: b.result_type === "pass_fail" ? b.outcome : b.result_value ?? null });
    } else Object.assign(item, { status: kind === "assignment" ? "todo" : "upcoming", completed_at: null, result_type: null, result_value: null });
    return respond(200, { ok: true, item }, 450);
  }
  if (url.pathname === "/__mock/wot/reset") {
    resetWot();
    return respond(200, { ok: true });
  }
  // MRK-105: propojení s Wargamingem (tvar wot_account_service.status) – výchozí stav nepropojeno
  if (url.pathname === "/__mock/wot-account/reset") {
    wotAccount = { ...WOT_ACCOUNT(), loginFail: url.searchParams.get("loginFail") === "1" };
    return respond(200, { ok: true });
  }
  if (url.pathname === "/__mock/wot-account/bump") { wotAccount.bump = Number(url.searchParams.get("credits")); return respond(200, { ok: true }); }
  if (url.pathname === "/wot/account" && req.method === "GET") {
    if (wotAccount.connected && wotAccount.bump) {  // synchronizace změní částku; odpověď přijde až po rychlém /wot/resources
      wotAccount.amounts = { ...wotAccount.amounts, credits: wotAccount.bump };
      wotAccount.bump = null;
      wotAccount.last_sync_at = "2026-10-11T09:00:00+00:00";
      return respond(200, { ...wotAccountStatus(), sync: "ok" }, 1200);
    }
    return respond(200, { ...wotAccountStatus(), sync: "skipped" }, 120);
  }
  if (url.pathname === "/wot/account" && req.method === "DELETE") { wotAccount = WOT_ACCOUNT(); return respond(200, wotAccountStatus(), 200); }
  if (url.pathname === "/wot/account/login" && req.method === "POST") {
    if (wotAccount.loginFail) {
      wotAccount.loginFail = false;
      return respond(503, { detail: { code: "unavailable", message: "Wargaming API teď neodpovídá." } }, 150);
    }
    const b = body || {};
    return respond(200, { location: `${b.origin}/wot/connect/mock-state-0123456789abcdef?status=ok&access_token=mocktoken0123456789&account_id=1&expires_at=1800000000` }, 150);
  }
  if (url.pathname === "/wot/account/connect" && req.method === "POST") {
    const b = body || {};
    if (b.state !== "mock-state-0123456789abcdef" || b.status !== "ok") return respond(400, { detail: { code: "bad_state", message: "Odkaz z přihlášení je neplatný nebo starý – zkus propojení znovu." } }, 200);
    wotAccount = { ...wotAccount, connected: true, last_sync_at: "2026-10-11T08:00:00+00:00" };
    return respond(200, wotAccountStatus(), 250);
  }
  if (url.pathname === "/wot/account/sync" && req.method === "POST") return respond(200, { ...wotAccountStatus(), sync: "ok" }, 250);
  const wotComplete = /^\/wot\/grind\/(\d+)\/complete$/.exec(url.pathname);
  if (wotComplete && req.method === "POST") {
    const g = wotState.grinds.find((x) => x.id === Number(wotComplete[1]));
    if (!g) return respond(404, { detail: { error: "not_found", message: "Grind neexistuje." } });
    if (g.status === "completed") return respond(409, { detail: { error: "already_completed", message: "Grind už je splněný." } }, 300);
    const before = g.xp_remaining;
    Object.assign(g, { status: "completed", xp_remaining: 0, progress: 100 });
    const cid = ++wotState.seq;
    const completion = { id: `completion:${cid}`, completion_id: cid, grind_id: g.id, tank: g.tank, completed_at: wotNow(), started_at: g.started_at,
      xp_start: g.xp_start, xp_remaining_before: before, duration_days: g.started_at ? 30 : null, source: "manual", legacy: false };
    wotState.completed.unshift(completion);
    return respond(200, { ok: true, grind: g, completion }, 350);
  }
  if (url.pathname === "/wot/grinds/completed" && req.method === "GET") return respond(200, wotState.completed);
  // MRK-157: Počítač – stavová simulace spárovaného PC (tvar backend/modules/computer service.list_devices)
  // MRK-167: stránka Stav serveru (veřejné /health)
  if (url.pathname === "/health" && req.method === "GET") {
    return respond(200, {
      status: "healthy", checked_at: new Date().toISOString(), version: { version: "3.1.0", commit: "abc1234def" },
      database: { status: "reachable" }, migrations: { status: "current", current: ["0037"], head: ["0037"] },
      scheduler: { status: "running", backup_job_enabled: true, jobs: [] },
      backup: { status: "fresh", state: "ok", last_attempt_status: "success", last_attempt_at: new Date(Date.now() - 6 * 3600e3).toISOString(),
        last_success_at: new Date(Date.now() - 6 * 3600e3).toISOString(), age_seconds: 21600, max_age_seconds: 93600 },
    });
  }
  // MRK-249: Systém → Provozní chyby (tvar backend/ops_center.py); opakování doručení chybu vyřeší
  // MRK-273: read-only kontrola konzistence (jedna kontrola s nálezem, jedna selhaná, zbytek v pořádku; Finance zvlášť)
  if (url.pathname === "/system/consistency" && req.method === "GET") return respond(200, CONSISTENCY_REPORT, 150);
  if (url.pathname === "/system/consistency/finance" && req.method === "GET") return respond(200, CONSISTENCY_FINANCE, 150);
  if (url.pathname === "/system/errors" && req.method === "GET") {
    const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    const groups = [
      { source: "backup", label: "Zálohy", issues: [{ key: "backup:local", source: "backup", label: "Místní záloha",
        impact: "Poslední záloha databáze se nepovedla.", severity: "critical", detail: "backup_failed", first_seen_at: ago(30),
        last_seen_at: ago(6), last_ok_at: ago(54), next_attempt_at: null, count: 2, href: "/server#diagnostika", retry: null }] },
    ];
    if (!opsDeliveriesRetried) groups.push({ source: "delivery", label: "Doručování upozornění", issues: [{ key: "delivery:webpush",
      source: "delivery", label: "Web Push", impact: "Některá upozornění nedorazila na telefon nebo počítač (v Hubu jsou dál vidět).",
      severity: "warning", detail: "exhausted:http_503", first_seen_at: ago(3), last_seen_at: ago(1), last_ok_at: ago(20),
      next_attempt_at: null, count: 2, href: "/settings#push", retry: "deliveries" }] });
    return respond(200, { checked_at: new Date().toISOString(), status: "critical", total: groups.reduce((n, g) => n + g.issues.length, 0),
      groups, recovered: [{ key: "watchdog:net:1", source: "server", label: "Výpadek sítě serveru", at: ago(26), minutes: null }],
      retry_actions: { watch_rules: "Znovu vyhodnotit hlídání", deliveries: "Znovu odeslat nedoručená upozornění" } }, 100);
  }
  // MRK-247: Systém → Integrace (tvar backend/integration_status.py); obnovení kalendáře ho udělá čerstvým
  if (url.pathname === "/system/integrations" && req.method === "GET") {
    const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    const row = (o) => ({ module: null, max_age_seconds: 604800, last_success_at: null, last_attempt_at: null, next_run_at: null,
      age_seconds: null, error: null, consecutive_failures: 0, href: null, retry: null, ...o });
    const cal = opsCalendarRefreshed
      ? row({ key: "calendar:moodle", module: "calendar", label: "Kalendář – Moodle", schedule: "manual", state: "fresh",
          last_success_at: ago(0), last_attempt_at: ago(0), age_seconds: 5, href: "/calendar" })
      : row({ key: "calendar:moodle", module: "calendar", label: "Kalendář – Moodle", schedule: "manual", state: "failing",
          last_success_at: ago(30), last_attempt_at: ago(1), age_seconds: 108000, error: "feed_unavailable", consecutive_failures: 2,
          href: "/calendar", retry: "connector:calendar:moodle" });
    return respond(200, { checked_at: new Date().toISOString(), counts: {}, integrations: [cal,
      row({ key: "wot", module: "wot", label: "World of Tanks – hlavní účet", schedule: "hourly", state: "fresh", max_age_seconds: 10800,
        last_success_at: ago(0.5), last_attempt_at: ago(0.5), next_run_at: new Date(Date.now() + 1800e3).toISOString(), age_seconds: 1800, href: "/wot" }),
      row({ key: "trading", module: "trading", label: "Trading (standa-trading)", schedule: "on_view", state: "stale", max_age_seconds: 172800,
        last_success_at: ago(80), last_attempt_at: ago(80), age_seconds: 288000, href: "/trading" }),
      row({ key: "wow", module: "wow", label: "World of Warcraft – postavy", schedule: "hourly", state: "not_configured", href: "/wow" }),
    ] }, 100);
  }
  if (url.pathname === "/system/errors/retry" && req.method === "POST") {
    if (body?.action === "connector:calendar:moodle" && !opsCalendarRefreshed) {
      opsCalendarRefreshed = true;
      return respond(200, { ok: true, action: body.action, affected: 3 });
    }
    if (body?.action !== "deliveries" || opsDeliveriesRetried) return respond(409, { detail: "Není co opakovat – chyba už zmizela.", code: "nothing_to_retry" });
    opsDeliveriesRetried = true;
    return respond(200, { ok: true, action: "deliveries", affected: 2 });
  }
  if (url.pathname === "/__mock/ops/reset") { opsDeliveriesRetried = false; opsCalendarRefreshed = false; return respond(200, { ok: true }); }
  // MRK-85: Systém → Diagnostika (tvar backend/diagnostics.py – jen čísla)
  if (url.pathname === "/system/diagnostics" && req.method === "GET") {
    const monday = (i) => { const d = new Date(Date.UTC(2026, 11, 14) - i * 7 * 86400e3); return d.toISOString().slice(0, 10); };
    const areas = [{ school: 14, work: 9, finance: 6, goals: 3, ai: 2 }, { school: 8, reminders: 5 }, {}, { work: 21, memory: 1 },
      { school: 2 }, {}, { goals: 4, wot: 7 }, { mff: 1 }];
    return respond(200, {
      checked_at: new Date().toISOString(),
      health: { status: "healthy", database: { status: "reachable" }, migrations: { status: "current" }, scheduler: { status: "running" } },
      backups: [
        { started_at: new Date(Date.now() - 6 * 3600e3).toISOString(), status: "success", size_bytes: 52_428_800, duration_seconds: 14.2 },
        { started_at: new Date(Date.now() - 30 * 3600e3).toISOString(), status: "failed", size_bytes: null, duration_seconds: 2.1 },
        { started_at: new Date(Date.now() - 54 * 3600e3).toISOString(), status: "success", size_bytes: 51_200_000, duration_seconds: 13.8 },
      ],
      activity: { weeks: areas.map((a, i) => ({ week: `2026-W${String(51 - i).padStart(2, "0")}`, start: monday(i),
        total: Object.values(a).reduce((x, y) => x + y, 0), areas: a })) },
      notifications: { open_ops_alerts: 1 },
      ai: { day: { requests: 23, llm_calls: 41, errors: 1, rate_limited: 0, tokens: 182400, latency_avg_ms: 1840, latency_p95_ms: 4200 },
        week: { requests: 118, llm_calls: 205, errors: 3, rate_limited: 2, tokens: 951000, latency_avg_ms: 1710, latency_p95_ms: 3900 } },
    }, 150);
  }
  if (url.pathname === "/__mock/devices/reset") { devicesState = devicesInitial(); return respond(200, { ok: true }); }
  if (url.pathname === "/__mock/devices/offline") { devicesState.devices[0].offline = true; return respond(200, { ok: true }); }
  {
    // MRK-161: Wake-on-LAN – budíček; simulované PC se hned ohlásí (další GET /devices = online)
    const m = url.pathname.match(/^\/devices\/(\d+)\/wake$/);
    if (m && req.method === "POST") {
      const d = devicesState.devices.find((x) => x.id === Number(m[1]) && !x.revoked);
      if (!d) return respond(404, { detail: "Zařízení neexistuje nebo bylo odvoláno." });
      if (!d.offline) return respond(409, { detail: `Počítač „${d.name}“ už je zapnutý.` });
      d.offline = false;
      return respond(200, { ok: true, device_id: d.id, name: d.name, sent_at: new Date().toISOString() }, 200);
    }
  }
  if (url.pathname === "/devices" && req.method === "GET") return respond(200, { devices: devicesView(), app_time: mockAppTime() }, 120);
  if (url.pathname === "/devices/pairing-code" && req.method === "POST") {
    return respond(200, { code: "K7PX-M2QA", expires_at: new Date(Date.now() + 10 * 60000).toISOString() }, 150);
  }
  {
    const m = url.pathname.match(/^\/devices\/(\d+)\/(commands|revoke)$/);
    if (m && req.method === "POST") {
      const d = devicesState.devices.find((x) => x.id === Number(m[1]) && !x.revoked);
      if (!d) return respond(404, { detail: "Zařízení neexistuje nebo bylo odvoláno." });
      if (m[2] === "revoke") { d.revoked = true; return respond(200, { ok: true, revoked: true }, 150); }
      const cmd = devicesCommand(d, body?.kind, body?.payload || {});
      if (!cmd) return respond(422, { detail: "Tuhle aplikaci počítač nenahlásil – spustit jde jen aplikace z jeho seznamu." });
      return respond(200, { ok: true, command: cmd }, 200);
    }
  }
  // MRK-153: statistiky po bitvách (tvar wot_stats_service.stats) – deterministická syntetická data podle období
  if (url.pathname === "/wot/stats" && req.method === "GET") {
    const account = wotAccountRef(url);
    const out = { ...wotStatsMock(url.searchParams.get("period") || "week"), account };
    // další účet: bez zdrojů (jen u hlavního účtu), jiné tanky
    if (account) Object.assign(out, { resources: { credits: [], gold: [], free_xp: [], bonds: [] }, tanks: out.tanks.slice(0, 1) });
    return respond(200, out, 150);
  }
  if (url.pathname === "/wot/mastery" && req.method === "GET") return respond(200, wotMasteryOverview(wotAccountRef(url)), 150);
  if (url.pathname === "/wot/accounts" && req.method === "GET") return respond(200, { accounts: wotAccounts() }, 100);
  if (url.pathname === "/wot/accounts" && req.method === "POST") {
    const nick = String(body?.nickname ?? "").trim();
    if (!/^[A-Za-z0-9_]{3,24}$/.test(nick)) return respond(400, { detail: { code: "invalid_nickname", message: "Přezdívka má 3–24 znaků (písmena, číslice, podtržítko)." } });
    if (nick.toLowerCase() === "nikdo_takovy") return respond(404, { detail: { code: "not_found", message: "Účet s touhle přezdívkou Wargaming nenašel." } }, 300);
    if (wotState.accounts.some((a) => a.nickname.toLowerCase() === nick.toLowerCase())) return respond(409, { detail: { code: "duplicate", message: "Tenhle účet už v Hubu je." } });
    const a = { id: ++wotState.seq, nickname: nick };
    wotState.accounts.push(a);
    return respond(200, { id: a.id, accounts: wotAccounts() }, 300);
  }
  if (url.pathname.startsWith("/wot/accounts/") && req.method === "DELETE") {
    const id = Number(url.pathname.split("/").pop());
    if (!wotState.accounts.some((a) => a.id === id)) return respond(404, { detail: { code: "not_found", message: "Účet nenalezen." } });
    wotState.accounts = wotState.accounts.filter((a) => a.id !== id);
    return respond(200, { accounts: wotAccounts() }, 150);
  }
  if (url.pathname === "/wot/mastery/refresh" && req.method === "POST") {
    // první obnova „najde“ M na IS-3 → milník čekající na replay (jako wot_mastery_service._record_ace)
    const is3 = wotState.mastery.find((r) => r.tank_id === 3);
    let newAces = 0;
    if (is3.mark !== 4) {
      const m = { id: ++wotState.seq, milestone_type: "mastery", mastery: "ace", tank: "IS-3", map_name: null, played_on: wotNow().slice(0, 10),
        damage: null, assist: null, kills: null, base_xp: null, notes: "Zjištěno z Wargaming API – nahraj replay bitvy a statistiky se doplní samy.",
        favorite: false, source: "api", pending_replay: true, created_at: wotNow(), updated_at: wotNow(), screenshots: [] };
      wotState.milestones.unshift(m);
      Object.assign(is3, { mark: 4, mark_label: "M", ace_count: 1, ace_milestone_id: m.id, pending_replay: true, ace_detected_at: wotNow() });
      newAces = 1;
    }
    return respond(200, { result: "ok", tanks: wotState.mastery.length, changed: newAces, new_aces: newAces, baseline: false, message: null,
      mastery: wotMasteryOverview() }, 300);
  }
  if (url.pathname === "/wot/milestones" && req.method === "GET") {
    return respond(200, wotState.milestones.map((m) => ({ ...m, replay_ids: wotState.replays.filter((r) => r.linked_milestone_id === m.id).map((r) => r.id) })));
  }
  if (url.pathname === "/wot/milestones" && req.method === "POST") {
    if (!String(body?.tank ?? "").trim()) return respond(400, { detail: { error: "invalid_tank", message: "Vyplň pole tank." } });
    const m = { id: ++wotState.seq, milestone_type: "mastery", mastery: null, map_name: null, played_on: null, damage: null, assist: null, kills: null,
      base_xp: null, notes: null, favorite: false, ...body, tank: String(body.tank).trim(), created_at: wotNow(), updated_at: wotNow(), screenshots: [] };
    wotState.milestones.unshift(m);
    return respond(200, m, 250);
  }
  const wotMs = /^\/wot\/milestones\/(\d+)$/.exec(url.pathname);
  if (wotMs) {
    const m = wotMilestone(Number(wotMs[1]));
    if (!m) return respond(404, { detail: { error: "not_found", message: "Milník neexistuje." } });
    if (req.method === "PATCH") {
      Object.assign(m, body ?? {}, { updated_at: wotNow() });
      return respond(200, m, 200);
    }
    if (req.method === "DELETE") {
      wotState.milestones = wotState.milestones.filter((x) => x.id !== m.id);
      return respond(200, { ok: true, id: m.id, files_removed: m.screenshots.length }, 200);
    }
  }
  const wotUpload = /^\/wot\/milestones\/(\d+)\/screenshots$/.exec(url.pathname);
  if (wotUpload && req.method === "POST") {
    const m = wotMilestone(Number(wotUpload[1]));
    if (!m) return respond(404, { detail: { error: "not_found", message: "Milník neexistuje." } });
    const sid = ++wotState.seq;
    const shot = { id: sid, url: `/wot/screenshots/${sid}/file`, caption: url.searchParams.get("caption"), original_name: url.searchParams.get("filename"),
      content_type: "image/png", size_bytes: 1000, position: m.screenshots.length, created_at: wotNow() };
    m.screenshots.push(shot);
    wotState.files.set(sid, true);
    return respond(200, shot, 250);
  }
  const wotShot = /^\/wot\/screenshots\/(\d+)(\/file)?$/.exec(url.pathname);
  if (wotShot) {
    const sid = Number(wotShot[1]);
    if (wotShot[2] && req.method === "GET") {
      if (sid === 5) return respond(404, { detail: "Soubor neexistuje." });
      const png = stubPng(sid % 2 ? 320 : 256, sid % 2 ? 180 : 192, SHOT_COLORS[sid % SHOT_COLORS.length]);
      res.writeHead(200, { "Content-Type": "image/png", "Access-Control-Allow-Origin": req.headers.origin || "*", "Access-Control-Allow-Credentials": "true", "Cache-Control": "private, max-age=60" });
      return res.end(png);
    }
    const owner = wotState.milestones.find((m) => m.screenshots.some((s) => s.id === sid));
    if (!owner) return respond(404, { detail: { error: "not_found", message: "Screenshot neexistuje." } });
    if (req.method === "DELETE") {
      owner.screenshots = owner.screenshots.filter((s) => s.id !== sid);
      return respond(200, { ok: true, id: sid, file_removed: true });
    }
    if (req.method === "PATCH") {
      const s = owner.screenshots.find((x) => x.id === sid);
      if (body && "caption" in body) s.caption = body.caption;
      return respond(200, s);
    }
  }
  // ----- Game Enrichment C: knihovna replayů -----
  if (url.pathname === "/__mock/wot/milestones-empty") {
    wotState.milestones = [];
    return respond(200, { ok: true });
  }
  // „Vytvořit Mko z tohoto replaye" – jako backend: z údajů replaye, rovnou propojí; propojený → 409, bez tanku → 422
  const fromReplay = /^\/wot\/replays\/(\d+)\/milestone$/.exec(url.pathname);
  if (fromReplay && req.method === "POST") {
    const r = wotState.replays.find((x) => x.id === Number(fromReplay[1]));
    if (!r) return respond(404, { detail: { error: "not_found", message: "Replay neexistuje." } });
    if (r.linked_milestone_id && wotMilestone(r.linked_milestone_id)) return respond(409, { detail: { error: "already_linked", message: "Replay už je propojený s Mkem." } });
    const tank = r.tank_name || (r.tank_tag ? r.tank_tag.split(":").slice(1).join(":") : "");
    if (!tank) return respond(422, { detail: { error: "missing_tank", message: "Replay nemá tank – doplň ho v údajích replaye." } });
    const m = { id: ++wotState.seq, milestone_type: "mastery", mastery: r.mastery ?? null, tank, map_name: r.map_name ?? null,
      played_on: r.played_at ? String(r.played_at).slice(0, 10) : null, damage: r.damage ?? null, assist: r.assist ?? null, kills: r.kills ?? null,
      base_xp: r.base_xp ?? null, notes: null, favorite: false, created_at: wotNow(), updated_at: wotNow(), screenshots: [] };
    wotState.milestones.unshift(m);
    r.linked_milestone_id = m.id;
    return respond(200, { replay: replayView(r), milestone: m }, 300);
  }
  if (url.pathname === "/__mock/wot/replays-empty") {
    wotState.replays = [];
    return respond(200, { ok: true });
  }
  if (url.pathname === "/wot/replays" && req.method === "GET") return respond(200, replayList(url.searchParams), 150);
  if (url.pathname === "/wot/replays" && req.method === "POST") {
    const name = url.searchParams.get("filename") || "";
    const data = req.rawBody ?? Buffer.alloc(0);
    if (!name.toLowerCase().endsWith(".wotreplay") || !data.length) {
      return respond(400, { detail: { error: "invalid_file", message: !data.length ? "Soubor je prázdný." : "Nahrát jde jen soubor .wotreplay." } }, 300);
    }
    const sha = createHash("sha256").update(data).digest("hex");
    const dup = wotState.replays.find((r) => r.sha256 === sha);
    if (dup) return respond(409, { detail: { error: "duplicate", message: "Tenhle replay už v knihovně je.", replay_id: dup.id } }, 400);
    let r;
    if (sha === REPLAY_UPLOAD.sha256) r = { ...REPLAY_UPLOAD, original_filename: name };
    else if (data.subarray(0, 4).equals(REPLAY_MAGIC)) {
      r = { ...REPLAY_UPLOAD, sha256: sha, original_filename: name, parser_status: "unsupported", parser_warnings: ["Hlavičku replaye se nepodařilo přečíst (neznámá verze formátu)."],
        tank_tag: null, map_name: null, played_at: null, damage: null, assist: null, kills: null, base_xp: null, mastery: null, battle_result: null, game_version: null };
    } else return respond(400, { detail: { error: "invalid_file", message: "Soubor nevypadá jako replay World of Tanks." } }, 300);
    const id = ++wotState.seq;
    // jako backend: lidský název z manifestu (frontend) se uloží jen k rozpoznanému vozidlu
    const hint = (url.searchParams.get("tank_name") || "").split(/\s+/).filter(Boolean).join(" ");
    if (r.tank_tag && hint && hint.length <= 100) r = { ...r, tank_name: hint };
    r = { ...r, id, file_size: data.length, download_url: `/wot/replays/${id}/file`, uploaded_at: wotNow(), created_at: wotNow(), updated_at: wotNow(), tags: [], favorite: false, linked_milestone_id: null };
    wotState.replays.push(r);
    return respond(200, replayView(r), 600);
  }
  const wotReplay = /^\/wot\/replays\/(\d+)(\/file)?$/.exec(url.pathname);
  if (wotReplay) {
    const r = wotState.replays.find((x) => x.id === Number(wotReplay[1]));
    if (!r) return respond(404, { detail: { error: "not_found", message: "Replay neexistuje." } });
    if (wotReplay[2] && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${r.original_filename || `replay-${r.id}.wotreplay`}"`,
        "Access-Control-Allow-Origin": req.headers.origin || "*", "Access-Control-Allow-Credentials": "true" });
      return res.end(Buffer.concat([REPLAY_MAGIC, Buffer.from(r.sha256)]));
    }
    if (req.method === "GET") return respond(200, replayView(r));
    if (req.method === "PATCH") {
      const b = { ...(body ?? {}) };
      if ("linked_milestone_id" in b && b.linked_milestone_id != null && !wotMilestone(b.linked_milestone_id)) {
        return respond(404, { detail: { error: "milestone_not_found", message: "Milník neexistuje." } });
      }
      if ("played_at" in b && b.played_at && b.played_at.length === 10) b.played_at = `${b.played_at}T10:00:00Z`;
      Object.assign(r, b, { updated_at: wotNow() });
      return respond(200, replayView(r), 300);
    }
    if (req.method === "DELETE") {
      wotState.replays = wotState.replays.filter((x) => x.id !== r.id);
      return respond(200, { ok: true, id: r.id, file_removed: true }, 300);
    }
  }
  if (handleAi(req, url, body, respond)) return;
  if (req.method === "GET") {
    if (url.pathname === "/reminders") {
      const all = url.searchParams.get("status") === "all";
      const rows = fixture(all ? "reminders-all" : "reminders-active");
      return respond(200, all || !remindersState.stateful ? rows : rows.filter((r) => !remindersState.removed.has(r.id)));
    }
    if (url.pathname === "/planner") {
      const mode = url.searchParams.get("mode") || "daily";
      return respond(200, fixture(["daily", "weekly", "goal_review"].includes(mode) ? `planner-${mode}` : "planner-daily"));
    }
    const activityDetail = /^\/activity\/(\d+)$/.exec(url.pathname);
    if (activityDetail) {
      const item = fixture("activity-details")[activityDetail[1]];
      return item ? respond(200, item) : respond(404, { detail: "ActivityLog not found" });
    }
    if (url.pathname.startsWith("/weekly-review/week/")) return respond(200, fixture("weekly-review"));
    const route = GET_ROUTES[url.pathname];
    return route ? respond(200, route()) : respond(404, { detail: "Mock: neznámá cesta" });
  }
  // MRK-56: import ZIPu – syntetická odpověď: tělo začínající „PK" = úspěch, jinak allowlistovaná kategorie chyby.
  if (url.pathname === "/school/materials/import-zip" && req.method === "POST") {
    const data = req.rawBody ?? Buffer.alloc(0);
    materialImports.push(data.length);
    if (data.subarray(0, 2).toString("latin1") !== "PK") {
      return respond(400, { detail: { category: "not_course_export" } }, ACTION_DELAY_MS);
    }
    return respond(200, { courses: 1, created: 3, updated: 0, unchanged: 1, file_unsupported: 1, files_listed_missing: 0,
      completeness: "unproven" }, ACTION_DELAY_MS);
  }
  // Zápisy: úspěch po krátké prodlevě (UI ukáže busy stav), data se nemění.
  return respond(200, {}, ACTION_DELAY_MS);
}).listen(PORT, "127.0.0.1", () => console.log(`[mock-api] http://127.0.0.1:${PORT}`));
