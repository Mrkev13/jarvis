/**
 * MRK-170 Proactive Engine – typy a čisté helpery pro Nastavení → Hlídání (GET/PATCH /watch/rules).
 * Pravidla počítá backend deterministicky (bez AI); tady je jen jejich popis a přepínače.
 */

export type WatchRule = {
  id: string;
  label: string;
  description: string;
  area: string;
  module: string | null;
  available: boolean;
  severity: string;
  enabled: boolean;
  default_enabled: boolean;
  push: boolean;
  push_default: boolean;
  interval_minutes: number;
  cooldown_hours: number;
  params: Record<string, number | boolean>;
  param_defaults: Record<string, number | boolean>;
  last_evaluated_at: string | null;
  last_error: string | null;
  open: number;
  snoozed: number;
};

/** Popisky známých parametrů; neznámý parametr se v UI neukazuje (nechceme technické klíče). */
export const PARAM_LABELS: Record<string, { label: string; unit: string; min: number; max: number; integer?: boolean }> = {
  horizon_days: { label: "Hlídat dopředu", unit: "dní", min: 1, max: 180, integer: true },
  // MRK-171 hraní před zkouškou
  days_before: { label: "Dní před zkouškou", unit: "dní", min: 1, max: 30, integer: true },
  hours_threshold: { label: "Upozornit od", unit: "h hraní/den", min: 0.5, max: 12 },
  // chytrá upozornění (zkouška bez procvičení, předplatné, návyky, úkoly bez času)
  lookback_days: { label: "Procvičování za posledních", unit: "dní", min: 1, max: 30, integer: true },
  days_ahead: { label: "Kolik dní dopředu", unit: "dní", min: 0, max: 14, integer: true },
  missed_days: { label: "Upozornit po", unit: "vynechaných dnech", min: 2, max: 14, integer: true },
};

export function editableParams(rule: WatchRule): [string, number][] {
  return Object.entries(rule.params)
    .filter(([key, value]) => key in PARAM_LABELS && typeof value === "number")
    .map(([key, value]) => [key, value as number]);
}

/** Číslo pro políčko / text s desetinnou čárkou („1,5“). */
export function formatParam(value: number): string {
  return String(value).replace(".", ",");
}

/** Číslo z políčka parametru, nebo null (prázdné / mimo rozsah / ne číslo). */
export function parseParam(key: string, raw: string): number | null {
  const meta = PARAM_LABELS[key];
  const value = Number(raw.replace(",", ".").trim());
  if (!meta || raw.trim() === "" || !Number.isFinite(value)) return null;
  if (value < meta.min || value > meta.max) return null;
  if (meta.integer && !Number.isInteger(value)) return null;
  return value;
}

/** „2 otevřená · 1 odložené“ / „Nic nehlásí“ / „Vypnuto“ / „Modul je vypnutý“. */
export function ruleStatus(rule: WatchRule): string {
  if (!rule.available) return "Modul je vypnutý";
  if (!rule.enabled) return "Vypnuto";
  if (rule.last_error) return "Poslední kontrola selhala";
  const active = rule.open - rule.snoozed;
  const parts: string[] = [];
  if (active > 0) parts.push(`${active} ${plural(active, "otevřené", "otevřená", "otevřených")}`);
  if (rule.snoozed > 0) parts.push(`${rule.snoozed} ${plural(rule.snoozed, "odložené", "odložená", "odložených")}`);
  return parts.length ? parts.join(" · ") : "Nic nehlásí";
}

/** „každou hodinu“, „každých 30 min“, „jednou denně“. */
export function intervalLabel(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return minutes === 1440 ? "jednou denně" : `každé ${minutes / 1440} dny`;
  if (minutes === 60) return "každou hodinu";
  if (minutes > 60 && minutes % 60 === 0) return `každé ${minutes / 60} h`;
  return `každých ${minutes} min`;
}

export function plural(n: number, one: string, few: string, many: string): string {
  if (n === 1) return one;
  if (n >= 2 && n <= 4) return few;
  return many;
}
