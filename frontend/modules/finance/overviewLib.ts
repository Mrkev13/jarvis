// MRK-66: čisté funkce měsíčního přehledu Financí (bez API a bez Reactu).
import { formatMinor } from "./ledgerLib.ts";

export const OVERVIEW_PATH = "/finance/overview";

export type MonthTotals = {
  income_minor: number;
  expenses_minor: number;
  net_minor: number;
  transfers_in_minor: number;
  transfers_out_minor: number;
  count: number;
};

export type MonthOverview = {
  month: string; // YYYY-MM
  date_from: string;
  date_to: string;
  is_current: boolean;
  currency: string;
  totals: MonthTotals;
  previous: { month: string; income_minor: number; expenses_minor: number; net_minor: number };
  difference: { income_minor: number; expenses_minor: number; net_minor: number };
  by_category: { category_id: number | null; name: string; amount_minor: number; count: number }[];
  largest_expenses: { id: number; booked_on: string; title: string; amount_minor: number; category_id: number | null; category_name: string }[];
  review: { uncategorized: number; possible_duplicate: number };
  other_currencies: (MonthTotals & { currency: string })[];
};

const MONTHS = ["leden", "únor", "březen", "duben", "květen", "červen", "červenec", "srpen", "září", "říjen", "listopad", "prosinec"];
const MONTH_RE = /^(\d{4})-(\d{2})$/;

/** „2026-10“ → „Říjen 2026“. */
export function monthLabel(month: string): string {
  const m = MONTH_RE.exec(month);
  if (!m) return month;
  const name = MONTHS[Number(m[2]) - 1] ?? m[2];
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${m[1]}`;
}

/** „2026-01“ + (−1) → „2025-12“. */
export function shiftMonth(month: string, delta: number): string {
  const m = MONTH_RE.exec(month);
  if (!m) return month;
  const index = Number(m[1]) * 12 + Number(m[2]) - 1 + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

export function overviewPath(month: string | null): string {
  return month && MONTH_RE.test(month) ? `${OVERVIEW_PATH}?month=${month}` : OVERVIEW_PATH;
}

/** Rozdíl proti minulému měsíci: „+1 200 Kč proti září“, „beze změny proti září“. */
export function differenceText(diffMinor: number, currency: string, previousMonth: string): string {
  const name = monthLabel(previousMonth).split(" ")[0].toLowerCase();
  const against = `proti ${PREPOSITIONAL[name] ?? name}`;
  return diffMinor === 0 ? `beze změny ${against}` : `${formatMinor(diffMinor, currency, true)} ${against}`;
}

// „proti“ + 3. pád
const PREPOSITIONAL: Record<string, string> = {
  leden: "lednu", únor: "únoru", březen: "březnu", duben: "dubnu", květen: "květnu", červen: "červnu",
  červenec: "červenci", srpen: "srpnu", září: "září", říjen: "říjnu", listopad: "listopadu", prosinec: "prosinci",
};

/** Šířka pruhu kategorie v % (nejvyšší = 100, nenulová částka aspoň 2 %, aby byla vidět). */
export function barPercent(amount: number, max: number): number {
  if (max <= 0 || amount <= 0) return 0;
  return Math.max(2, Math.round((amount / max) * 100));
}

/** Odkaz na transakce: kategorie (nebo „ostatní“ = jen výdaje) v daném měsíci. */
export function categoryHref(o: Pick<MonthOverview, "date_from" | "date_to">, categoryId: number | null): string {
  const p = new URLSearchParams({ direction: "out", from: o.date_from, to: o.date_to });
  if (categoryId !== null) p.set("category", String(categoryId));
  return `/finance/transactions?${p.toString()}`;
}
