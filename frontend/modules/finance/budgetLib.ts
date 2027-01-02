// MRK-255: kategoriální měsíční rozpočty – typy a čisté funkce. Čísla počítá server (ledger), tady jen zobrazení.
import { formatMinor } from "./ledgerLib.ts";

export type BudgetStatus = "ok" | "warning" | "over";

export type BudgetRow = {
  budget_id: number;
  category_id: number;
  name: string;
  valid_from: string;
  limit_minor: number;
  spent_minor: number;
  remaining_minor: number;
  count: number;
  pct: number;
  status: BudgetStatus;
};

export type MonthBudgets = {
  month: string;
  currency: string;
  budgets: BudgetRow[];
  unbudgeted: { category_id: number; name: string; spent_minor: number; count: number }[];
  totals: { limit_minor: number; spent_minor: number };
  other_currency_count: number;
  categories: { id: number; name: string }[];
};

export function budgetsPath(month: string | null): string {
  return month ? `/finance/budgets?month=${encodeURIComponent(month)}` : "/finance/budgets";
}

/** „2026-10“ → „10/2026“ (do věty „od …“ bez skloňování). */
export function monthShort(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  return m ? `${m[2]}/${m[1]}` : month;
}

export const STATUS_TONE: Record<BudgetStatus, "success" | "warning" | "danger"> = {
  ok: "success",
  warning: "warning",
  over: "danger",
};

/** Lidský stav: „Zbývá 500 Kč“ / „Překročeno o 250 Kč“ – jen popis, žádná rada. */
export function remainingText(b: Pick<BudgetRow, "remaining_minor">, currency: string): string {
  return b.remaining_minor >= 0
    ? `Zbývá ${formatMinor(b.remaining_minor, currency)}`
    : `Překročeno o ${formatMinor(-b.remaining_minor, currency)}`;
}

/** Lokální upozornění jen ve Finance UI: počet kategorií blízko limitu a přes limit. */
export function alertText(budgets: Pick<BudgetRow, "status">[]): string | null {
  const over = budgets.filter((b) => b.status === "over").length;
  const near = budgets.filter((b) => b.status === "warning").length;
  const parts: string[] = [];
  if (over) parts.push(`přes limit: ${over}`);
  if (near) parts.push(`blízko limitu: ${near}`);
  return parts.length ? `Rozpočty – ${parts.join(", ")}` : null;
}
