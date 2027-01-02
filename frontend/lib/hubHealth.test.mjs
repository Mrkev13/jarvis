// Systém → Zdraví Hubu: převod /system/hub-health na řádky.
import assert from "node:assert/strict";
import { test } from "node:test";

import { backupRows, databaseRows, errorsSummary, jobRow, levelMeta, schedulerMeta } from "./hubHealth.ts";

const NOW = Date.parse("2026-10-12T08:00:00Z");
const base = {
  checked_at: "2026-10-12T08:00:00Z", status: "ok",
  levels: { database: "ok", backup: "ok", scheduler: "ok", errors: "ok" },
  database: { status: "reachable", migrations: "current", size_bytes: 52428800 },
  backup: {
    local: { state: "ok", last_success_at: "2026-10-12T02:00:00Z", last_attempt_at: null, last_attempt_status: "success", age_seconds: 21600 },
    recent: [],
    offsite: { configured: true, status: "fresh", last_success_at: "2026-10-12T03:00:00Z", last_attempt_at: null,
      last_attempt_outcome: "success", last_check_at: "2026-10-11T04:00:00Z", last_check_status: "success", age_seconds: 18000 },
    restore: { tracked: false, last_verified_at: null },
  },
  scheduler: { status: "running", jobs: [] },
  errors: { status: "ok", total: 0, critical: 0, groups: [] },
};

test("levels and scheduler labels", () => {
  assert.deepEqual(levelMeta("critical"), { label: "Problém", tone: "danger" });
  assert.equal(levelMeta("nonsense").label, "Nezjištěno");
  assert.equal(schedulerMeta("stopped").tone, "danger");
  assert.equal(schedulerMeta("x").label, "Nezjištěno");
});

test("backup rows incl. untracked restore", () => {
  const rows = backupRows(base, NOW);
  assert.deepEqual(rows.map((r) => [r.key, r.value, r.tone]), [
    ["local", "před 6 h", "success"], ["offsite", "před 5 h", "success"], ["check", "před 28 h", "success"],
    ["restore", "Hub ji neeviduje", "neutral"],
  ]);
  assert.match(rows[3].hint, /Restore drill/);
  const bad = { ...base, backup: { ...base.backup,
    local: { ...base.backup.local, last_attempt_status: "failed" },
    offsite: { ...base.backup.offsite, status: "check_failed", last_check_status: "failed" } } };
  assert.deepEqual(backupRows(bad, NOW).slice(0, 3).map((r) => r.tone), ["danger", "danger", "danger"]);
  const off = { ...base, backup: { ...base.backup, local: { ...base.backup.local, state: "disabled" },
    offsite: { ...base.backup.offsite, configured: false } } };
  assert.deepEqual(backupRows(off, NOW).slice(0, 2).map((r) => r.value), ["Vypnutá", "Nenastavená"]);
});

test("job rows", () => {
  const j = { id: "h", label: "Hodinová údržba a záloha", enabled: true, status: "ok", running: false,
    last_success_at: "2026-10-12T07:00:00Z", last_failure_at: null, last_finished_at: null, consecutive_failures: 0 };
  assert.equal(jobRow(j, NOW).value, "OK před 1 h");
  assert.deepEqual([jobRow({ ...j, status: "failed", last_failure_at: "2026-10-12T07:30:00Z", consecutive_failures: 3 }, NOW).value],
    ["Selhala před 30 min · 3× po sobě"]);
  assert.equal(jobRow({ ...j, enabled: false }, NOW).value, "Vypnutá");
  assert.equal(jobRow({ ...j, last_success_at: null }, NOW).value, "Zatím neběžela");
  assert.equal(jobRow({ ...j, running: true }, NOW).tone, "info");
});

test("database rows and errors summary", () => {
  const rows = databaseRows(base, (n) => `${n} B`);
  assert.deepEqual(rows.map((r) => r.value), ["Dostupná", "Aktuální", "52428800 B"]);
  assert.equal(errorsSummary(base), "Žádné aktivní provozní chyby.");
  assert.equal(errorsSummary({ ...base, errors: { ...base.errors, total: 3, critical: 1 } }), "3 aktivní chyby (z toho závažných: 1).");
  assert.equal(errorsSummary({ ...base, errors: { ...base.errors, total: null } }), "Stav chyb se nepodařilo zjistit.");
});
