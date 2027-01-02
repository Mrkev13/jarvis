// MRK-255: rozpočty – čisté funkce.
import assert from "node:assert/strict";
import { test } from "node:test";

import { alertText, budgetsPath, monthShort, remainingText } from "./budgetLib.ts";

test("cesta API s měsícem i bez", () => {
  assert.equal(budgetsPath(null), "/finance/budgets");
  assert.equal(budgetsPath("2026-10"), "/finance/budgets?month=2026-10");
});

test("zbývá / překročeno", () => {
  assert.equal(remainingText({ remaining_minor: 50000 }, "CZK"), "Zbývá 500\u00a0Kč");
  assert.equal(remainingText({ remaining_minor: 0 }, "CZK"), "Zbývá 0\u00a0Kč");
  assert.equal(remainingText({ remaining_minor: -25050 }, "CZK"), "Překročeno o 250,50\u00a0Kč");
});

test("upozornění jen když je co hlásit", () => {
  assert.equal(alertText([{ status: "ok" }]), null);
  assert.equal(alertText([{ status: "over" }, { status: "warning" }, { status: "warning" }]), "Rozpočty – přes limit: 1, blízko limitu: 2");
});

test("měsíc do věty", () => {
  assert.equal(monthShort("2026-10"), "10/2026");
  assert.equal(monthShort("x"), "x");
});
