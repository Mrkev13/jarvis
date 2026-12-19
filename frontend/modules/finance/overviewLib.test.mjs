// MRK-66: měsíční přehled Financí – čisté funkce.
import assert from "node:assert/strict";
import { test } from "node:test";

import { barPercent, categoryHref, differenceText, monthLabel, overviewPath, shiftMonth } from "./overviewLib.ts";

test("měsíc: popisek a posun přes hranici roku", () => {
  assert.equal(monthLabel("2026-10"), "Říjen 2026");
  assert.equal(monthLabel("2027-01"), "Leden 2027");
  assert.equal(shiftMonth("2027-01", -1), "2026-12");
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-10", 0), "2026-10");
  assert.equal(overviewPath("2026-10"), "/finance/overview?month=2026-10");
  assert.equal(overviewPath("bad"), "/finance/overview");
  assert.equal(overviewPath(null), "/finance/overview");
});

test("rozdíl proti minulému měsíci", () => {
  assert.equal(differenceText(120000, "CZK", "2026-09"), "+1\u00a0200\u00a0Kč proti září");
  assert.equal(differenceText(-50, "CZK", "2026-01"), "−0,50\u00a0Kč proti lednu");
  assert.equal(differenceText(0, "CZK", "2026-03"), "beze změny proti březnu");
});

test("pruhy a odkazy kategorií", () => {
  assert.equal(barPercent(500, 1000), 50);
  assert.equal(barPercent(1, 100000), 2);
  assert.equal(barPercent(0, 1000), 0);
  assert.equal(barPercent(10, 0), 0);
  const o = { date_from: "2026-10-01", date_to: "2026-10-31" };
  assert.equal(categoryHref(o, 4), "/finance/transactions?direction=out&from=2026-10-01&to=2026-10-31&category=4");
  assert.equal(categoryHref(o, null), "/finance/transactions?direction=out&from=2026-10-01&to=2026-10-31");
});
