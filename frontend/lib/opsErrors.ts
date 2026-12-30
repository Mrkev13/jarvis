/**
 * MRK-249: Systém → Provozní chyby (stránka /server). Čte `GET /system/errors` (backend/ops_center.py): aktivní
 * selhání seskupená podle zdroje, jen pevné texty, časy, počty a kódy kategorií. Opakování jen přes allowlist
 * (`POST /system/errors/retry`). Čisté funkce, testy: opsErrors.test.mjs.
 */
import type { Tone } from "./ui.ts";

export type OpsIssue = {
  key: string;
  source: string;
  label: string;
  impact: string;
  severity: "warning" | "critical";
  detail: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  last_ok_at: string | null;
  next_attempt_at: string | null;
  count: number | null;
  href: string | null;
  retry: string | null;
};
export type OpsGroup = { source: string; label: string; issues: OpsIssue[] };
export type OpsRecovery = { key: string; source: string; label: string; at: string | null; minutes: number | null };
export type OpsErrors = {
  checked_at: string;
  status: "ok" | "warning" | "critical";
  total: number;
  groups: OpsGroup[];
  recovered: OpsRecovery[];
  retry_actions: Record<string, string>;
};

const STATUS: Record<string, { label: string; tone: Tone }> = {
  ok: { label: "Bez chyb", tone: "success" },
  warning: { label: "Upozornění", tone: "warning" },
  critical: { label: "Vážná chyba", tone: "danger" },
};

export function overallStatus(status: string): { label: string; tone: Tone } {
  return STATUS[status] ?? { label: "Neznámý stav", tone: "neutral" };
}

export function severityTone(severity: string): Tone {
  return severity === "critical" ? "danger" : "warning";
}

/** Česky čitelná kategorie chyby (kód z backendu), neznámý kód se ukáže tak, jak je. */
const DETAILS: Record<string, string> = {
  job_failed: "běh skončil chybou",
  evaluate_failed: "vyhodnocení selhalo",
  backup_failed: "záloha selhala",
  stale: "zastaralé",
  source_failed: "zdroj se nepodařilo přečíst",
  request_failed: "požadavek selhal",
  rate_limited: "limit poskytovatele (429)",
};

export function detailLabel(detail: string | null): string | null {
  if (!detail) return null;
  if (DETAILS[detail]) return DETAILS[detail];
  const m = detail.match(/^(?:exhausted:)?(?:http_)?(\d{3})$/);
  if (m) return `odpověď služby ${m[1]}`;
  if (detail.startsWith("exhausted:")) return `vyčerpané pokusy (${detail.slice(10)})`;
  return detail;
}

/** „3× · poprvé … · naposledy …“ – formátování časů dodá volající (formatDateTime). */
export function occurrenceText(issue: OpsIssue, fmt: (iso: string | null) => string): string {
  const parts: string[] = [];
  if (issue.count != null && issue.count > 1) parts.push(`${issue.count}×`);
  if (issue.first_seen_at && issue.first_seen_at !== issue.last_seen_at) parts.push(`poprvé ${fmt(issue.first_seen_at)}`);
  if (issue.last_seen_at) parts.push(`naposledy ${fmt(issue.last_seen_at)}`);
  if (issue.last_ok_at) parts.push(`naposledy OK ${fmt(issue.last_ok_at)}`);
  if (issue.next_attempt_at) parts.push(`další pokus ${fmt(issue.next_attempt_at)}`);
  return parts.join(" · ");
}

/** Akce opakování s popiskem; jen ty, které backend nabízí v `retry_actions` (allowlist). */
export function retryActionsOf(data: OpsErrors): { id: string; label: string }[] {
  const ids = new Set(data.groups.flatMap((g) => g.issues.map((i) => i.retry)).filter((r): r is string => !!r));
  return [...ids].filter((id) => data.retry_actions[id]).sort().map((id) => ({ id, label: data.retry_actions[id] }));
}
