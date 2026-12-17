// MRK-167: stránka Stav serveru – převod /health na řádky.
import assert from "node:assert/strict";
import { test } from "node:test";

import { agoLabel, statusRows, versionLabel } from "./serverStatus.ts";

const NOW = Date.parse("2026-12-16T10:00:00Z");

test("ago label", () => {
  assert.equal(agoLabel(null, NOW), "nikdy");
  assert.equal(agoLabel("2026-12-16T09:59:30Z", NOW), "právě teď");
  assert.equal(agoLabel("2026-12-16T09:15:00Z", NOW), "před 45 min");
  assert.equal(agoLabel("2026-12-16T03:00:00Z", NOW), "před 7 h");
  assert.equal(agoLabel("2026-12-13T10:00:00Z", NOW), "před 3 dny");
});

test("healthy server with a fresh backup", () => {
  const rows = statusRows({
    status: "healthy", database: { status: "reachable" }, migrations: { status: "current" }, scheduler: { status: "running" },
    backup: { state: "ok", last_success_at: "2026-12-16T03:00:00Z", last_attempt_status: "success" },
  }, NOW);
  assert.deepEqual(rows.map((r) => [r.label, r.value, r.tone]), [
    ["Server", "V pořádku", "success"], ["Databáze", "Dostupná", "success"], ["Migrace", "Aktuální", "success"],
    ["Plánovač", "Běží", "success"], ["Poslední záloha", "před 7 h", "success"],
  ]);
});

test("problems are visible", () => {
  const rows = statusRows({
    status: "unhealthy", database: { status: "unreachable" }, migrations: { status: "unknown" }, scheduler: { status: "stopped" },
    backup: { state: "stale", last_success_at: null, last_attempt_status: "failed" },
  }, NOW);
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.equal(by.overall.tone, "danger");
  assert.equal(by.db.value, "Nedostupná");
  assert.equal(by.migrations.value, "Nezjištěno", "bez DB se migrace nezjistí – není to chyba migrací");
  assert.equal(by.scheduler.tone, "danger");
  assert.equal(by.backup.value, "nikdy · poslední pokus selhal");
  assert.equal(by.backup.tone, "danger");
  assert.equal(statusRows({ status: "healthy", backup: { state: "disabled", last_success_at: null, last_attempt_status: null } }, NOW).at(-1).value, "Vypnuté");
});

test("version label", () => {
  assert.equal(versionLabel({ status: "healthy" }), null);
  assert.equal(versionLabel({ status: "healthy", version: { version: "1.2.0", commit: "abcdef1234" } }), "1.2.0 · abcdef1");
  assert.equal(versionLabel({ status: "healthy", version: { version: null, commit: "abcdef1234" } }), "abcdef1");
});
