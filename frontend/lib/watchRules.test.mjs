// MRK-170: Nastavení → Hlídání – stav pravidla, parametry a popisky intervalu.
import assert from "node:assert/strict";
import { test } from "node:test";

import { editableParams, formatParam, intervalLabel, PARAM_LABELS, parseParam, plural, ruleStatus } from "./watchRules.ts";

const rule = (over = {}) => ({
  id: "school.deadline_collision", label: "Kolize termínů", description: "", area: "school", module: "school",
  available: true, severity: "important", enabled: true, default_enabled: true, push: true, push_default: true,
  interval_minutes: 60, cooldown_hours: 72, params: { horizon_days: 21 }, param_defaults: { horizon_days: 21 },
  last_evaluated_at: null, last_error: null, open: 0, snoozed: 0, ...over,
});

test("rule status", () => {
  assert.equal(ruleStatus(rule()), "Nic nehlásí");
  assert.equal(ruleStatus(rule({ open: 3, snoozed: 1 })), "2 otevřená · 1 odložené");
  assert.equal(ruleStatus(rule({ open: 5 })), "5 otevřených");
  assert.equal(ruleStatus(rule({ open: 1, snoozed: 1 })), "1 odložené");
  assert.equal(ruleStatus(rule({ enabled: false, open: 2 })), "Vypnuto");
  assert.equal(ruleStatus(rule({ available: false })), "Modul je vypnutý");
  assert.equal(ruleStatus(rule({ last_error: "evaluate_failed:RuntimeError" })), "Poslední kontrola selhala");
});

test("editable params skip unknown keys and booleans", () => {
  assert.deepEqual(editableParams(rule()), [["horizon_days", 21]]);
  assert.deepEqual(editableParams(rule({ params: { secret_key: 3, horizon_days: true } })), []);
});

test("param parsing respects the range", () => {
  assert.equal(parseParam("horizon_days", "30"), 30);
  assert.equal(parseParam("horizon_days", " 7 "), 7);
  assert.equal(parseParam("horizon_days", "0"), null);
  assert.equal(parseParam("horizon_days", "500"), null);
  assert.equal(parseParam("horizon_days", ""), null);
  assert.equal(parseParam("horizon_days", "abc"), null);
  assert.equal(parseParam("unknown", "5"), null);
  assert.equal(parseParam("horizon_days", "7,5"), null, "dny jen celé");
});

test("gaming before exam params (MRK-171)", () => {
  assert.equal(parseParam("hours_threshold", "1,5"), 1.5);
  assert.equal(parseParam("hours_threshold", "0,25"), null);
  assert.equal(parseParam("hours_threshold", "13"), null);
  assert.equal(parseParam("days_before", "5"), 5);
  assert.equal(parseParam("days_before", "31"), null);
  assert.equal(formatParam(1.5), "1,5");
  assert.deepEqual(editableParams(rule({ params: { days_before: 5, hours_threshold: 2 } })),
    [["days_before", 5], ["hours_threshold", 2]]);
});

test("interval labels and plural", () => {
  assert.deepEqual([30, 60, 180, 1440, 2880].map(intervalLabel),
    ["každých 30 min", "každou hodinu", "každé 3 h", "jednou denně", "každé 2 dny"]);
  assert.deepEqual([1, 2, 4, 5, 0].map((n) => plural(n, "a", "b", "c")), ["a", "b", "b", "c", "c"]);
});

test("chytrá upozornění: parametry mají popisky a rozsahy", () => {
  assert.equal(parseParam("days_ahead", "0"), 0);
  assert.equal(parseParam("days_ahead", "15"), null);
  assert.equal(parseParam("missed_days", "1"), null);
  assert.equal(parseParam("missed_days", "3"), 3);
  assert.equal(parseParam("lookback_days", "2,5"), null);
  assert.equal(PARAM_LABELS.lookback_days.unit, "dní");
});
