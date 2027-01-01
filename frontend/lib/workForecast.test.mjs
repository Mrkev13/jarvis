// MRK-269: odhad výdělku – vstup scénáře a vysvětlení základu odhadu.
import assert from "node:assert/strict";
import { test } from "node:test";

import { basisText, forecastPath, parseScenarioHours } from "./workForecast.ts";

const base = {
  month: "2026-11", status: "current", today: "2026-11-10", days_in_month: 30,
  actual: { hours: 20, earnings: 4000, shifts: 5, worked_days: 5, rates: [200] },
  scheduled_ahead: { hours: 0, earnings: 0, shifts: 0 }, last_rate: 200,
  projection: { basis: "average", hours: 40, rate: 200, earnings: 8000, worked_days: 5, elapsed_days: 10, remaining_days: 20,
    free_days: 20, avg_hours_per_worked_day: 4, worked_day_share: 0.5 },
  scenario: null, estimate_total: { hours: 60, earnings: 12000, basis: "average" }, is_estimate: true,
};

test("scenario hours parsing", () => {
  assert.equal(parseScenarioHours(""), null);
  assert.equal(parseScenarioHours("12,5"), 12.5);
  assert.equal(parseScenarioHours(" 30 "), 30);
  assert.equal(parseScenarioHours("-1"), null);
  assert.equal(parseScenarioHours("1e3"), null);
  assert.equal(parseScenarioHours("745"), null);
  assert.equal(forecastPath(null), "/work/forecast");
  assert.equal(forecastPath(12.5), "/work/forecast?scenario_hours=12.5");
});

test("basis text", () => {
  assert.equal(basisText(base), "Podle tempa: 5 z 10 dní se směnou, průměr 4 h, sazba 200 Kč/h, zbývá 20 dní.");
  assert.equal(basisText({ ...base, scenario: { basis: "scenario", hours: 12.5, rate: 220, earnings: 2750 } }),
    "Scénář: ještě 12,5 h × 220 Kč/h.");
  assert.equal(basisText({ ...base, projection: null, actual: { ...base.actual, worked_days: 0 } }),
    "Zatím žádná odpracovaná směna – odhad nejde spočítat.");
  assert.equal(basisText({ ...base, status: "closed" }), "Měsíc je uzavřený – zobrazuje se jen skutečnost.");
});
