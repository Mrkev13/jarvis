// MRK-273: read-only kontrola konzistence dat (backend/consistency_checks.py). Jen pevné texty, počty a id.

export type ConsistencyCheck = {
  key: string;
  area: string;
  label: string;
  hint: string;
  status: "ok" | "issues" | "error";
  count: number;
  sample_ids: number[];
  error: string | null;
  duration_ms: number;
};

export type ConsistencyReport = {
  checked_at: string;
  sample_limit: number;
  summary: { ok: number; issues: number; error: number };
  checks: ConsistencyCheck[];
};

export const CONSISTENCY_PATH = "/system/consistency";
export const FINANCE_CONSISTENCY_PATH = "/system/consistency/finance";

/** Celkový stav: chyba kontroly > nález > vše v pořádku. */
export function reportStatus(r: ConsistencyReport): { tone: "success" | "warning" | "danger"; label: string } {
  if (r.summary.error) return { tone: "danger", label: `${r.summary.error} ${r.summary.error === 1 ? "kontrola selhala" : "kontroly selhaly"}` };
  if (r.summary.issues) return { tone: "warning", label: `Nálezy: ${r.summary.issues}` };
  return { tone: "success", label: "Vše v pořádku" };
}

/** Problémy nahoře (selhání, pak nálezy podle počtu), v pořádku dole. */
export function sortedChecks(r: ConsistencyReport): ConsistencyCheck[] {
  const rank = { error: 0, issues: 1, ok: 2 } as const;
  return [...r.checks].sort((a, b) => rank[a.status] - rank[b.status] || b.count - a.count || a.key.localeCompare(b.key));
}

/** „3 záznamy (id 4, 9, 12)“ / „25 záznamů (prvních 10: id 1, 2, …)“. */
export function findingText(c: ConsistencyCheck, sampleLimit: number): string {
  if (c.status === "error") return `Kontrola selhala (${c.error ?? "chyba"}) – ostatní běžely dál.`;
  if (c.status === "ok") return "V pořádku";
  const noun = c.count === 1 ? "záznam" : c.count >= 2 && c.count <= 4 ? "záznamy" : "záznamů";
  const ids = c.sample_ids.join(", ");
  return c.count > c.sample_ids.length
    ? `${c.count} ${noun} (prvních ${Math.min(sampleLimit, c.sample_ids.length)}: id ${ids})`
    : `${c.count} ${noun} (id ${ids})`;
}
