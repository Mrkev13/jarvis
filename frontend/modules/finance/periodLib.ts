// MRK-270: čisté funkce ročního přehledu / vlastního období Financí (GET /finance/overview/period). Jen Finance UI.
import type { MonthTotals } from "./overviewLib.ts";
import { monthLabel } from "./overviewLib.ts";

export const PERIOD_PATH = "/finance/overview/period";
export const MAX_PERIOD_MONTHS = 36;

export type PeriodMonth = {
  month: string;
  date_from: string;
  date_to: string;
  partial: boolean;
  future: boolean;
  totals: MonthTotals;
  other_currencies: (MonthTotals & { currency: string })[];
};

export type PeriodOverview = {
  kind: "year" | "custom";
  year: number | null;
  date_from: string;
  date_to: string;
  currency: string;
  totals: MonthTotals;
  months: PeriodMonth[];
  by_category: { category_id: number | null; name: string; amount_minor: number; count: number }[];
  largest_expenses: { id: number; booked_on: string; title: string; amount_minor: number; category_id: number | null; category_name: string }[];
  other_currencies: (MonthTotals & { currency: string })[];
  is_empty: boolean;
};

export type PeriodSelection = { kind: "year"; year: number | null } | { kind: "custom"; from: string; to: string };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Chyba vlastního období (česky), nebo null když je platné. Stejná pravidla jako backend (parse_period). */
export function customPeriodError(from: string, to: string): string | null {
  if (!from || !to) return "Vyplň datum od i do.";
  if (!validDate(from) || !validDate(to)) return "Neplatné datum.";
  if (to < from) return "Datum do je před datem od.";
  const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
  if (months > MAX_PERIOD_MONTHS) return `Období může mít nejvýš ${MAX_PERIOD_MONTHS} měsíců.`;
  return null;
}

/** Cesta API pro výběr; neplatné vlastní období → null (nic se nenačítá). */
export function periodPath(sel: PeriodSelection): string | null {
  if (sel.kind === "year") return sel.year === null ? PERIOD_PATH : `${PERIOD_PATH}?year=${sel.year}`;
  if (customPeriodError(sel.from, sel.to)) return null;
  return `${PERIOD_PATH}?${new URLSearchParams({ from: sel.from, to: sel.to }).toString()}`;
}

/** Titulek období: „Rok 2026“ / „1. 3. 2026 – 31. 5. 2026“. */
export function periodTitle(o: Pick<PeriodOverview, "kind" | "year" | "date_from" | "date_to">): string {
  if (o.kind === "year" && o.year !== null) return `Rok ${o.year}`;
  return `${czDate(o.date_from)} – ${czDate(o.date_to)}`;
}

function czDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${Number(d)}. ${Number(m)}. ${y}`;
}

/** Popisek řádku měsíce („Říjen 2026“, u oříznutého „Říjen 2026 (1.–15.)“). */
export function monthRowLabel(m: PeriodMonth): string {
  const base = monthLabel(m.month);
  if (!m.partial) return base;
  return `${base} (${Number(m.date_from.slice(8))}.–${Number(m.date_to.slice(8))}.)`;
}

/** Kontrola konzistence: součet měsíců (hlavní měna) = součet období. */
export function monthsMatchTotal(o: Pick<PeriodOverview, "months" | "totals">): boolean {
  const keys: (keyof MonthTotals)[] = ["income_minor", "expenses_minor", "net_minor", "transfers_in_minor", "transfers_out_minor", "count"];
  return keys.every((k) => o.months.reduce((sum, m) => sum + m.totals[k], 0) === o.totals[k]);
}

/** Odkaz na transakce v období (kategorie nebo všechny výdaje). */
export function periodCategoryHref(o: Pick<PeriodOverview, "date_from" | "date_to">, categoryId: number | null): string {
  const p = new URLSearchParams({ direction: "out", from: o.date_from, to: o.date_to });
  if (categoryId !== null) p.set("category", String(categoryId));
  return `/finance/transactions?${p.toString()}`;
}
