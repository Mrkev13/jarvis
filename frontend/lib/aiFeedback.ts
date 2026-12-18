// MRK-168: nahlášení špatné odpovědi Jarvise (tlačítko u odpovědi v chatu) a přehled nahlášení se scénáři.
// Chyby jen z kategorií backendu (ai_feedback.py) → český text; nikdy tělo odpovědi.

export const FEEDBACK_PATH = "/ai/feedback";
export const NOTE_MAX = 1000;

export type FeedbackStatus = "new" | "test" | "resolved";
export const FEEDBACK_STATUSES: { value: FeedbackStatus; label: string }[] = [
  { value: "new", label: "Nové" },
  { value: "test", label: "Převedeno na test" },
  { value: "resolved", label: "Vyřešeno" },
];

export type AnswerTrace = {
  v?: number;
  path?: string;
  route?: { reason?: string; areas?: string[]; tools?: string[]; write_intent?: boolean; routed?: boolean };
  widened?: boolean;
  rounds?: string[][];
  pending?: string[];
};

export type FeedbackReport = {
  id: number;
  message_id: number | null;
  status: FeedbackStatus;
  status_label: string;
  question: string | null;
  answer: string | null;
  note: string | null;
  redacted: boolean;
  trace: AnswerTrace | null;
  expected_tools: string[];
  scenario_available: boolean;
  created_at: string | null;
};

export type FeedbackList = { reports: FeedbackReport[]; counts: Record<FeedbackStatus, number>; tools: string[] };

/** Přehled načítá jen jeden stav – filtr běží na serveru před limitem výpisu (MRK-168 review). */
export function listPath(status: FeedbackStatus): string {
  return `${FEEDBACK_PATH}?status=${encodeURIComponent(status)}`;
}

/**
 * Promítne uložené nahlášení do načteného výpisu jednoho stavu: když stav změnil, zmizí z výpisu a počty se posunou
 * (počty jsou globální ze serveru, nepřepočítávají se z omezeného výpisu).
 */
export function applyUpdate(list: FeedbackList, shown: FeedbackStatus, report: FeedbackReport): FeedbackList {
  const prev = list.reports.find((r) => r.id === report.id);
  const counts = { ...list.counts };
  if (prev && prev.status !== report.status) {
    counts[prev.status] = Math.max(0, (counts[prev.status] ?? 0) - 1);
    counts[report.status] = (counts[report.status] ?? 0) + 1;
  }
  const reports =
    report.status === shown ? list.reports.map((r) => (r.id === report.id ? report : r)) : list.reports.filter((r) => r.id !== report.id);
  return { ...list, reports, counts };
}

const ERRORS: Record<string, string> = {
  already_reported: "Tahle odpověď už je nahlášená.",
  message_not_found: "Odpověď už neexistuje – načti konverzaci znovu.",
  note_too_long: `Poznámka je moc dlouhá (nejvýš ${NOTE_MAX} znaků).`,
  invalid_note: "Poznámka není platná.",
  invalid_message: "Odpověď nejde nahlásit.",
  report_not_found: "Nahlášení už neexistuje – načti přehled znovu.",
  invalid_expected_tools: "Vyber jen nástroje ze seznamu (nejvýš 5).",
  expected_tools_required: "Nejdřív vyber, jaký nástroj měl Jarvis použít.",
  question_unavailable: "Dotaz se neuložil (Finance), scénář z něj nejde udělat.",
  invalid_status: "Neznámý stav.",
  nothing_to_update: "Není co uložit.",
  network: "Server je nedostupný – zkus to znovu.",
};
const GENERIC = "Nepodařilo se to uložit.";

export function feedbackError(category: unknown): string {
  return typeof category === "string" && Object.hasOwn(ERRORS, category) ? ERRORS[category] : GENERIC;
}

export type Outcome<T> = { ok: true; data: T } | { ok: false; category: string | null; message: string };
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;

async function call<T>(fetcher: Fetcher, path: string, init: RequestInit = {}): Promise<Outcome<T>> {
  let res: Response;
  try {
    res = await fetcher(path, init);
  } catch {
    return { ok: false, category: "network", message: feedbackError("network") };
  }
  if (res.ok) {
    try {
      return { ok: true, data: (await res.json()) as T };
    } catch {
      return { ok: false, category: null, message: GENERIC };
    }
  }
  let category: string | null = null;
  try {
    const body = (await res.json()) as { detail?: { category?: unknown } };
    category = typeof body?.detail?.category === "string" ? body.detail.category : null;
  } catch {
    // ne-JSON tělo – obecná hláška
  }
  return { ok: false, category, message: feedbackError(category) };
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export function reportAnswer(messageId: number, note: string, fetcher: Fetcher): Promise<Outcome<FeedbackReport>> {
  const trimmed = note.trim();
  return call(fetcher, FEEDBACK_PATH, json("POST", { message_id: messageId, note: trimmed || null }));
}

export function updateReport(
  id: number,
  patch: { status?: FeedbackStatus; expected_tools?: string[] },
  fetcher: Fetcher,
): Promise<Outcome<FeedbackReport>> {
  return call(fetcher, `${FEEDBACK_PATH}/${id}`, json("PATCH", patch));
}

export function fetchScenario(id: number, fetcher: Fetcher): Promise<Outcome<Record<string, unknown>>> {
  return call(fetcher, `${FEEDBACK_PATH}/${id}/scenario`);
}

/** Scénář jako soubor do backend/tests/ai_scenarios/<id>.json (název = id scénáře). */
export function scenarioFile(scenario: Record<string, unknown>): { name: string; text: string } {
  const id = typeof scenario.id === "string" && /^[a-z0-9-]+$/.test(scenario.id) ? scenario.id : "scenario";
  return { name: `${id}.json`, text: `${JSON.stringify(scenario, null, 2)}\n` };
}

/** Lidský souhrn, jak Jarvis odpověď poskládal: „Nabídnuté: 8 nástrojů (oblasti: cíle…) · Zavolané: get_goals“. */
export function traceSummary(trace: AnswerTrace | null): string[] {
  if (!trace) return ["Souhrn rozhodnutí chybí (starší odpověď)."];
  if (trace.path === "planner") return ["Odpověď z Planneru (bez nástrojů AI)."];
  const route = trace.route ?? {};
  const rows: string[] = [];
  const areas = route.areas?.length ? ` · oblasti: ${route.areas.join(", ")}` : "";
  rows.push(`Router: ${route.reason || "?"}${areas}${route.write_intent ? " · záměr zápisu" : ""}${trace.widened ? " · rozšířeno" : ""}`);
  rows.push(`Nabídnuté nástroje (${route.tools?.length ?? 0}): ${route.tools?.join(", ") || "žádné"}`);
  const called = (trace.rounds ?? []).map((r, i) => `${i + 1}. kolo: ${r.join(", ")}`);
  rows.push(called.length ? `Zavolané: ${called.join(" · ")}` : "Zavolané: nic");
  if (trace.pending?.length) rows.push(`Navržené akce: ${trace.pending.join(", ")}`);
  return rows;
}
