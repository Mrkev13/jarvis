// Měsíční archiv – výběr měsíce a odkazy (stránka /archive).
import assert from "node:assert/strict";
import { test } from "node:test";

import { archiveUrl, markdownUrl, previousMonth, printUrl, shiftMonth, validMonth } from "./monthlyArchive.ts";
import { NAV_PAGES } from "./navigation.ts";

test("výchozí měsíc = minulý, přes přelom roku", () => {
  assert.equal(previousMonth("2027-01-15"), "2026-12");
  assert.equal(previousMonth("2027-10-01"), "2027-09");
});

test("posun měsíce nikdy do budoucnosti", () => {
  assert.equal(shiftMonth("2027-01", -1, "2027-03"), "2026-12");
  assert.equal(shiftMonth("2026-12", 1, "2027-03"), "2027-01");
  assert.equal(shiftMonth("2027-03", 1, "2027-03"), "2027-03");
  assert.deepEqual(["2027-01", "2027-13", "27-01", null].map(validMonth), [true, false, false, false]);
});

test("odkazy na API a stránka v Ctrl+K (mimo hlavní menu)", () => {
  assert.equal(archiveUrl("2027-01"), "/archive/monthly?month=2027-01");
  assert.equal(markdownUrl("2027-01"), "/archive/monthly/2027-01.md");
  assert.equal(printUrl("2027-01"), "/archive/monthly/2027-01/print");
  const page = NAV_PAGES.find((p) => p.href === "/archive");
  assert.equal(page.menu, false);
  assert.equal(page.module, undefined, "jádro – vždy dostupné");
});
