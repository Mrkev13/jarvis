// MRK-258: Limity AI – typy a čisté funkce pro Nastavení Jarvise (backend: llm_guard.py, GET/PUT /ai/budget).

export type BudgetLimitKey = "daily_calls" | "daily_tokens" | "monthly_calls" | "monthly_tokens";

export type BudgetUsage = { period: string; calls: number; tokens: number };

export type AiBudget = Record<BudgetLimitKey, number> & {
  allowed_models: string[];
  usage: { day: BudgetUsage; month: BudgetUsage };
  configured: { chat: string; summary: string; vision: string | null };
  provider: { host: string; allowed: boolean };
  max_limits: Record<BudgetLimitKey, number>;
  disclaimer: string;
  updated_at: string | null;
};

export const LIMIT_FIELDS: { key: BudgetLimitKey; label: string }[] = [
  { key: "daily_calls", label: "Volání za den" },
  { key: "daily_tokens", label: "Tokenů za den" },
  { key: "monthly_calls", label: "Volání za měsíc" },
  { key: "monthly_tokens", label: "Tokenů za měsíc" },
];

/** Limit z políčka: celé číslo 0–max (mezery jako oddělovač tisíců povolené), jinak null. 0 = AI vypnutá. */
export function parseLimit(raw: string, max: number): number | null {
  const text = raw.replace(/[\s\u00a0]/g, "");
  if (!/^\d{1,10}$/.test(text)) return null;
  const n = Number(text);
  return n <= max ? n : null;
}

/** Seznam modelů z textového pole (jeden na řádek / oddělené čárkou), bez duplicit; null = neplatné. */
export function parseModels(raw: string): string[] | null {
  const items = raw.split(/[\n,]/).map((m) => m.trim()).filter(Boolean);
  const unique = [...new Set(items)];
  if (unique.length > 10 || unique.some((m) => m.length > 100 || /\s/.test(m))) return null;
  return unique;
}

export function formatCount(n: number): string {
  return new Intl.NumberFormat("cs-CZ").format(n);
}

/** „123 z 500 (25 %)“ – kolik z limitu je vyčerpané (lokální odhad Hubu). */
export function usageText(used: number, limit: number): string {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  return `${formatCount(used)} z ${formatCount(limit)} (${pct} %)`;
}

export function usageTone(used: number, limit: number): "success" | "warning" | "danger" {
  if (limit <= 0 || used >= limit) return "danger";
  return used / limit >= 0.8 ? "warning" : "success";
}

/** Nakonfigurované modely, které nejsou povolené (např. Vision) – UI na ně upozorní. */
export function blockedConfigured(b: Pick<AiBudget, "configured" | "allowed_models">): string[] {
  const all = [b.configured.chat, b.configured.summary, b.configured.vision].filter((m): m is string => !!m);
  return [...new Set(all)].filter((m) => !b.allowed_models.includes(m));
}
