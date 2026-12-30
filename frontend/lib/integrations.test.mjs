// MRK-247: Integrace – stavy, stáří dat a detail bez textů odpovědí.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ageLabel, integrationDetail, scheduleLabel, stateBadge } from "./integrations.ts";

const item = (over = {}) => ({
  key: "calendar:moodle", module: "calendar", label: "Kalendář – Moodle", schedule: "manual", state: "fresh",
  max_age_seconds: 604800, last_success_at: null, last_attempt_at: null, next_run_at: null, age_seconds: null,
  error: null, consecutive_failures: 0, href: "/calendar", retry: null, ...over,
});
const fmt = (v) => (v ? v.slice(11, 16) : "–");

test("state badges", () => {
  assert.deepEqual(stateBadge("fresh"), { label: "Aktuální", tone: "success" });
  assert.equal(stateBadge("failing").tone, "danger");
  assert.equal(stateBadge("stale").tone, "warning");
  assert.equal(stateBadge("x").label, "Neznámý stav");
  assert.equal(scheduleLabel("on_view"), "při otevření stránky");
});

test("age labels", () => {
  assert.equal(ageLabel(null), "–");
  assert.equal(ageLabel(30), "právě teď");
  assert.equal(ageLabel(300), "před 5 min");
  assert.equal(ageLabel(3 * 3600), "před 3 h");
  assert.equal(ageLabel(47 * 3600), "před 47 h");
  assert.equal(ageLabel(3 * 86400), "před 3 dny");
});

test("detail: failing keeps old data age, not configured, never", () => {
  assert.equal(
    integrationDetail(item({ state: "failing", last_success_at: "2026-12-29T10:00:00Z", age_seconds: 86400,
      last_attempt_at: "2026-12-30T09:50:00Z", error: "feed_unavailable", consecutive_failures: 2 }), fmt),
    "data před 24 h · poslední pokus 09:50 · obnovuje se ručně · chyba feed_unavailable (2× po sobě)",
  );
  assert.equal(integrationDetail(item({ state: "not_configured" }), fmt), "Služba není nastavená na serveru.");
  assert.equal(integrationDetail(item({ state: "never", schedule: "hourly", next_run_at: "2026-12-30T11:00:00Z" }), fmt),
    "zatím žádná načtená data · další běh 11:00");
});
