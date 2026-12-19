/**
 * MRK-85: Systém → Diagnostika (stránka /server). Čte `GET /system/diagnostics` (backend/diagnostics.py): jen čísla,
 * stavy a časy – počty změn po oblastech a týdnech, poslední zálohy, otevřená systémová upozornění. Čisté funkce,
 * testy: diagnostics.test.mjs.
 */
import { AREA_STYLES } from "./areas.ts";
import type { Health } from "./serverStatus.ts";
import type { Tone } from "./ui.ts";

export type DiagnosticsWeek = { week: string; start: string; total: number; areas: Record<string, number> };
export type DiagnosticsBackup = { started_at: string | null; status: string; size_bytes: number | null; duration_seconds: number | null };
export type AiWindow = {
  requests: number; llm_calls: number; errors: number; rate_limited: number; tokens: number;
  latency_avg_ms: number | null; latency_p95_ms: number | null;
};
export type Diagnostics = {
  checked_at: string;
  health: Health;
  backups: DiagnosticsBackup[];
  activity: { weeks: DiagnosticsWeek[] };
  notifications: { open_ops_alerts: number };
  ai?: { day: AiWindow; week: AiWindow };
};

export function areaName(area: string): string {
  return AREA_STYLES[area]?.label ?? area;
}

/** „14. 12.“ – začátek týdne (YYYY-MM-DD, pondělí). */
export function weekLabel(start: string): string {
  const [, m, d] = start.split("-").map(Number);
  return m && d ? `${d}. ${m}.` : start;
}

/** Oblasti týdne od nejčastější: [{area, label, count}] – nejvýš `limit`, zbytek sečtený jako „ostatní“. */
export function weekAreas(week: DiagnosticsWeek, limit = 4): { area: string; label: string; count: number }[] {
  const sorted = Object.entries(week.areas)
    .sort((a, b) => b[1] - a[1] || areaName(a[0]).localeCompare(areaName(b[0]), "cs"))
    .map(([area, count]) => ({ area, label: areaName(area), count }));
  if (sorted.length <= limit) return sorted;
  const rest = sorted.slice(limit - 1).reduce((sum, a) => sum + a.count, 0);
  return [...sorted.slice(0, limit - 1), { area: "_rest", label: "ostatní", count: rest }];
}

/** Šířka sloupce týdne v % vůči nejrušnějšímu týdnu (min. 2 %, ať je i malý týden vidět). */
export function weekBar(week: DiagnosticsWeek, weeks: DiagnosticsWeek[]): number {
  const max = Math.max(0, ...weeks.map((w) => w.total));
  if (!max || !week.total) return 0;
  return Math.max(2, Math.round((week.total / max) * 100));
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "–";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value.toLocaleString("cs-CZ", { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[i]}`;
}

const BACKUP_STATUS: Record<string, { label: string; tone: Tone }> = {
  success: { label: "OK", tone: "success" },
  failed: { label: "Selhala", tone: "danger" },
  running: { label: "Běží", tone: "info" },
};

export function backupStatus(status: string): { label: string; tone: Tone } {
  return BACKUP_STATUS[status] ?? { label: "Neznámý stav", tone: "neutral" };
}

/** „1,2 s“ / „850 ms“ / „–“. */
export function formatLatency(ms: number | null | undefined): string {
  if (ms == null) return "–";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toLocaleString("cs-CZ", { maximumFractionDigits: 1 })} s`;
}

/** Řádky AI chatu za 24 h a 7 dní: [{key, label, day, week, tone}] – tón podle chyb za 24 h. */
export function aiRows(ai: { day: AiWindow; week: AiWindow }): { key: string; label: string; day: string; week: string; tone: Tone }[] {
  const n = (v: number) => v.toLocaleString("cs-CZ");
  return [
    { key: "requests", label: "Dotazy", day: n(ai.day.requests), week: n(ai.week.requests), tone: "neutral" },
    { key: "errors", label: "Chyby", day: n(ai.day.errors), week: n(ai.week.errors), tone: ai.day.errors ? "danger" : "success" },
    { key: "rate_limited", label: "Limit Groq (429)", day: n(ai.day.rate_limited), week: n(ai.week.rate_limited), tone: ai.day.rate_limited ? "warning" : "neutral" },
    { key: "latency", label: "Odezva průměr / p95", day: `${formatLatency(ai.day.latency_avg_ms)} / ${formatLatency(ai.day.latency_p95_ms)}`,
      week: `${formatLatency(ai.week.latency_avg_ms)} / ${formatLatency(ai.week.latency_p95_ms)}`, tone: "neutral" },
    { key: "tokens", label: "Tokeny", day: n(ai.day.tokens), week: n(ai.week.tokens), tone: "neutral" },
  ];
}
