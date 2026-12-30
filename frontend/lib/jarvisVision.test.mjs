// MRK-207: nastavení Analýzy obrazovky z PC – parsování limitu a texty stavu.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseDailyLimit, statusText, usageLabel } from "./jarvisVision.ts";

test("denní limit: celé číslo 1–200", () => {
  assert.equal(parseDailyLimit("20"), 20);
  assert.equal(parseDailyLimit(" 1 "), 1);
  assert.equal(parseDailyLimit("200"), 200);
  for (const bad of ["", "0", "201", "1.5", "-3", "abc", "1000"]) assert.equal(parseDailyLimit(bad), null, bad);
});

test("stav a využití", () => {
  assert.deepEqual(statusText({ enabled: false, model_configured: true }), { tone: "neutral", label: "vypnuto" });
  assert.deepEqual(statusText({ enabled: true, model_configured: true }), { tone: "success", label: "zapnuto" });
  assert.equal(statusText({ enabled: true, model_configured: false }).tone, "warning");
  assert.equal(usageLabel({ used_today: 3, daily_limit: 20 }), "Dnes 3 z 20 snímků");
});
