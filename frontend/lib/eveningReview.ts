/** MRK-256: Denní uzávěrka – normalizace odpovědi GET /evening-review (vše spočítal backend, bez AI). */

export type EveningItem = {
  id: string;
  type: string;
  title: string;
  subtitle: string;
  date: string | null;
  time: string | null;
  status: string;
  href: string | null;
};

export type EveningSuggestion = { ref: string; title: string; label: string; untilLocal: string };

/** Ranní rituál: priority dne vyhodnocené backendem (hotovo = dokončené v Hubu). */
export type EveningPriority = { ref: string; title: string; href: string | null; done: boolean };

export type EveningSettings = { enabled: boolean; time: string };

export type EveningReview = {
  featureEnabled: boolean;
  settings: EveningSettings;
  due: boolean;
  notifiedAt: string | null;
  summary: string;
  done: EveningItem[];
  doneCount: number;
  open: EveningItem[];
  openCount: number;
  tomorrow: EveningItem[];
  tomorrowCount: number;
  suggestions: EveningSuggestion[];
  priorities: EveningPriority[];
  errors: string[];
};

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** Jen interní odkazy (žádné absolutní URL ani `//host`). */
export function internalHref(v: unknown): string | null {
  return typeof v === "string" && v.startsWith("/") && !v.startsWith("//") ? v : null;
}

function items(v: unknown): EveningItem[] {
  return (Array.isArray(v) ? v : []).map(obj).filter((i) => str(i.id) && str(i.title)).map((i) => ({
    id: str(i.id),
    type: str(i.type),
    title: str(i.title),
    subtitle: str(i.subtitle),
    date: str(i.date) || null,
    time: str(i.time) || null,
    status: str(i.status),
    href: internalHref(i.href),
  }));
}

export function isValidTime(v: string): boolean {
  return TIME.test(v);
}

export function normalizeEvening(raw: unknown): EveningReview {
  const r = obj(raw);
  const s = obj(r.settings);
  const review = obj(r.review);
  const tomorrowOption = (Array.isArray(review.snooze_options) ? review.snooze_options : []).map(obj)
    .find((o) => o.id === "tomorrow");
  const untilLocal = str(tomorrowOption?.until_local);
  const list = (key: string) => items(review[key]);
  return {
    featureEnabled: r.feature_enabled !== false,
    settings: {
      enabled: s.enabled !== false,
      time: isValidTime(str(s.time)) ? str(s.time) : "21:00",
    },
    due: r.due === true,
    notifiedAt: str(r.notified_at) || null,
    summary: str(review.summary),
    done: list("done"),
    doneCount: num(review.done_count, list("done").length),
    open: list("open"),
    openCount: num(review.open_count, list("open").length),
    tomorrow: list("tomorrow"),
    tomorrowCount: num(review.tomorrow_count, list("tomorrow").length),
    // Návrh odložení jen pro připomínku a jen když backend poslal čas „zítra“ – jinak nic nenabízíme.
    suggestions: untilLocal
      ? (Array.isArray(review.suggestions) ? review.suggestions : []).map(obj)
          .filter((x) => /^reminder:\d+$/.test(str(x.ref)) && x.action === "snooze")
          .map((x) => ({ ref: str(x.ref), title: str(x.title), label: str(x.label) || "Odložit na zítra", untilLocal }))
      : [],
    priorities: (Array.isArray(obj(review.priorities).items) ? (obj(review.priorities).items as unknown[]) : []).map(obj)
      .filter((p) => str(p.ref) && str(p.title))
      .map((p) => ({ ref: str(p.ref), title: str(p.title), href: internalHref(p.href), done: p.done === true })),
    errors: Object.keys(obj(review.errors)),
  };
}

/** Kolik dalších položek se nevešlo do zkráceného seznamu. */
export function moreLabel(shown: number, total: number): string | null {
  const rest = total - shown;
  return rest > 0 ? `a ${rest} další` : null;
}

export function reminderId(ref: string): number | null {
  const m = /^reminder:(\d+)$/.exec(ref);
  return m ? Number(m[1]) : null;
}
