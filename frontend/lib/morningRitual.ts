/** Ranní rituál – normalizace GET /morning-ritual a výběr priorit dne (vše spočítal backend, bez AI). */

export type RitualGroup = "burning" | "today" | "plan";

export type RitualCandidate = {
  ref: string;
  title: string;
  area: string | null;
  time: string | null;
  href: string | null;
  severity: string | null;
  group: RitualGroup;
};

export type RitualPriority = { ref: string; title: string; area: string | null; href: string | null; done: boolean };

export type MorningRitual = {
  date: string;
  max: number;
  candidates: Record<RitualGroup, RitualCandidate[]>;
  priorities: RitualPriority[];
  done: number;
  total: number;
  partial: boolean;
};

export const GROUPS: { id: RitualGroup; title: string; empty: string }[] = [
  { id: "burning", title: "Hoří", empty: "Nic po termínu." },
  { id: "today", title: "Termíny dnes", empty: "Dnes žádný termín." },
  { id: "plan", title: "Z plánovače", empty: "Plánovač nic nenavrhuje." },
];

const REF = /^[a-z_]{1,40}:\d{1,12}$/;

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : []).map(obj);

/** Jen interní odkazy (žádné absolutní URL ani `//host`). */
function internalHref(v: unknown): string | null {
  return typeof v === "string" && v.startsWith("/") && !v.startsWith("//") ? v : null;
}

export function normalizeRitual(raw: unknown): MorningRitual {
  const r = obj(raw);
  const c = obj(r.candidates);
  const p = obj(r.priorities);
  const seen = new Set<string>();
  const candidates = Object.fromEntries(
    GROUPS.map(({ id }) => [
      id,
      arr(c[id])
        .filter((x) => REF.test(str(x.ref)) && str(x.title) && !seen.has(str(x.ref)) && seen.add(str(x.ref)))
        .map((x) => ({
          ref: str(x.ref),
          title: str(x.title),
          area: str(x.area) || null,
          time: str(x.time) || null,
          href: internalHref(x.href),
          severity: str(x.severity) || null,
          group: id,
        })),
    ]),
  ) as Record<RitualGroup, RitualCandidate[]>;
  const priorities = arr(p.items)
    .filter((x) => REF.test(str(x.ref)) && str(x.title))
    .map((x) => ({ ref: str(x.ref), title: str(x.title), area: str(x.area) || null, href: internalHref(x.href), done: x.done === true }));
  const max = typeof r.max_priorities === "number" && r.max_priorities > 0 ? r.max_priorities : 3;
  return {
    date: str(r.date),
    max,
    candidates,
    priorities,
    done: priorities.filter((x) => x.done).length,
    total: priorities.length,
    partial: Object.keys(obj(r.errors)).length > 0,
  };
}

export function hasCandidates(r: MorningRitual): boolean {
  return GROUPS.some(({ id }) => r.candidates[id].length > 0);
}

/** Přepnutí výběru: odebrání vždy, přidání jen do limitu (pořadí = pořadí kliknutí). */
export function toggleRef(selected: string[], ref: string, max: number): string[] {
  if (selected.includes(ref)) return selected.filter((x) => x !== ref);
  return selected.length >= max ? selected : [...selected, ref];
}

export function progressLabel(done: number, total: number): string {
  if (!total) return "Priority dne nejsou vybrané.";
  return done === total ? `Všechny priority splněné (${done}/${total}).` : `Splněno ${done} z ${total}.`;
}
