// MRK-257: zdroje odpovědi Jarvise. Ověřuje je backend (answer_sources.py); tady jen pojistka tvaru –
// odkaz musí být interní cesta Hubu („/…“, ne „//“ ani schéma), jinak se zdroj nezobrazí.

export type AnswerSource = {
  kind: string;
  id: number;
  title: string;
  subtitle: string;
  href: string;
  kindLabel: string;
  /** „record“ = uložený záznam (fakt), „computed“ = výpočet Hubu (např. progres cíle). */
  basis: "record" | "computed";
  updatedAt: string | null;
  stale: boolean;
};

export type AnswerSources = { sources: AnswerSource[]; missing: string[] };

export function isInternalHref(href: unknown): href is string {
  return typeof href === "string" && /^\/(?![/\\])[^\s]*$/.test(href) && !/^\/[a-z][a-z0-9+.-]*:/i.test(href);
}

const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);

/** Z odpovědi `/chat` (`sources`, `missing`). Neplatné položky se zahodí. */
export function answerSourcesFrom(rawSources: unknown, rawMissing: unknown): AnswerSources | null {
  const sources: AnswerSource[] = [];
  for (const r of Array.isArray(rawSources) ? rawSources : []) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "number" || !str(o.title) || !isInternalHref(o.href)) continue;
    sources.push({
      kind: str(o.kind), id: o.id, title: str(o.title), subtitle: str(o.subtitle), href: o.href,
      kindLabel: str(o.kind_label, "Záznam"), basis: o.basis === "computed" ? "computed" : "record",
      updatedAt: typeof o.updated_at === "string" ? o.updated_at : null, stale: o.stale === true,
    });
  }
  const missing = (Array.isArray(rawMissing) ? rawMissing : []).filter((m): m is string => typeof m === "string" && m.length > 0);
  return sources.length || missing.length ? { sources, missing } : null;
}

/** „aktualizováno 28. 12.“ / „stáří neznámé“ (pražský čas z backendu s offsetem). */
export function sourceAgeLabel(s: Pick<AnswerSource, "updatedAt" | "stale">): string {
  if (!s.updatedAt) return "stáří neznámé";
  const t = Date.parse(s.updatedAt);
  if (Number.isNaN(t)) return "stáří neznámé";
  const d = new Date(t).toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", year: "numeric" });
  return s.stale ? `možná zastaralé · změněno ${d}` : `aktualizováno ${d}`;
}
