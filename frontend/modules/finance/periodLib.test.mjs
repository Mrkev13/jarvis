// MRK-270: výběr období, cesty API, titulky a kontrola součtu měsíců.
import assert from "node:assert/strict";
import { test } from "node:test";

import { customPeriodError, monthRowLabel, monthsMatchTotal, periodCategoryHref, periodPath, periodTitle } from "./periodLib.ts";

const t = (income, expenses, count = 1) => ({ income_minor: income, expenses_minor: expenses, net_minor: income - expenses,
  transfers_in_minor: 0, transfers_out_minor: 0, count });

test("custom period validation mirrors backend", () => {
  assert.equal(customPeriodError("", "2026-01-01"), "Vyplň datum od i do.");
  assert.equal(customPeriodError("2026-02-30", "2026-03-01"), "Neplatné datum.");
  assert.equal(customPeriodError("2026-03-01", "2026-02-01"), "Datum do je před datem od.");
  assert.equal(customPeriodError("2026-01-01", "2028-12-31"), null);
  assert.equal(customPeriodError("2026-01-01", "2029-01-01"), "Období může mít nejvýš 36 měsíců.");
});

test("api path", () => {
  assert.equal(periodPath({ kind: "year", year: null }), "/finance/overview/period");
  assert.equal(periodPath({ kind: "year", year: 2025 }), "/finance/overview/period?year=2025");
  assert.equal(periodPath({ kind: "custom", from: "2026-03-01", to: "2026-05-31" }), "/finance/overview/period?from=2026-03-01&to=2026-05-31");
  assert.equal(periodPath({ kind: "custom", from: "2026-03-01", to: "" }), null);
});

test("titles and labels", () => {
  assert.equal(periodTitle({ kind: "year", year: 2026, date_from: "2026-01-01", date_to: "2026-12-31" }), "Rok 2026");
  assert.equal(periodTitle({ kind: "custom", year: null, date_from: "2026-03-01", date_to: "2026-05-31" }), "1. 3. 2026 – 31. 5. 2026");
  const m = { month: "2026-10", date_from: "2026-10-01", date_to: "2026-10-15", partial: true, future: false, totals: t(0, 0, 0), other_currencies: [] };
  assert.equal(monthRowLabel(m), "Říjen 2026 (1.–15.)");
  assert.equal(monthRowLabel({ ...m, partial: false }), "Říjen 2026");
  assert.equal(periodCategoryHref({ date_from: "2026-01-01", date_to: "2026-12-31" }, 4),
    "/finance/transactions?direction=out&from=2026-01-01&to=2026-12-31&category=4");
});

test("months sum to the total", () => {
  const months = [{ totals: t(100, 40) }, { totals: t(50, 70) }];
  assert.equal(monthsMatchTotal({ months, totals: t(150, 110, 2) }), true);
  assert.equal(monthsMatchTotal({ months, totals: t(150, 100, 2) }), false);
});
