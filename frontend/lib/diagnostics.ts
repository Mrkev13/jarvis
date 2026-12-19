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
export type Diagnostics = {
  checked_at: string;
  health: Health;
  backups: DiagnosticsBackup[];
  activity: { weeks: DiagnosticsWeek[] };
  notifications: { open_ops_alerts: number };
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
