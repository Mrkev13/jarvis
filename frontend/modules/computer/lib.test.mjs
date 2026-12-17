// MRK-157: čisté funkce stránky Počítač.
import assert from "node:assert/strict";
import { test } from "node:test";

import { capitalize, codeMinutesLeft, quickAction, replaysLabel, commandStatus, diskLabel, hasPendingCommand, lastSeenLabel, pctLabel, runningNames, uptimeLabel } from "./lib.ts";

const sp = (x) => x.replace(/\s/g, " ");

test("last seen and uptime labels", () => {
  const now = Date.parse("2026-11-28T10:00:00Z");
  assert.equal(lastSeenLabel(null, now), "zatím se neohlásil");
  assert.equal(lastSeenLabel("2026-11-28T09:59:40Z", now), "právě teď");
  assert.equal(lastSeenLabel("2026-11-28T09:55:00Z", now), "před 5 min");
  assert.equal(lastSeenLabel("2026-11-28T07:00:00Z", now), "před 3 h");
  assert.equal(uptimeLabel(null), "–");
  assert.equal(uptimeLabel(42), "42 min");
  assert.equal(uptimeLabel(125), "2 h 5 min");
  assert.equal(uptimeLabel(60 * 72), "3 dní");
  assert.equal(pctLabel(41.6), "42 %");
});

test("disk, running apps, statuses", () => {
  const d = diskLabel({ name: "C:", free_gb: 120.5, total_gb: 476 });
  assert.equal(sp(d.text), "C: 121 GB volno z 476 GB");
  assert.equal(sp(diskLabel({ name: "D:", free_gb: 12.25, total_gb: 64 }).text), "D: 12,3 GB volno z 64 GB");
  assert.ok(Math.abs(d.freeShare - 120.5 / 476) < 1e-9);
  const device = { apps: [{ id: "wot", name: "World of Tanks" }], status: { running: ["wot", "x"] }, recent: [] };
  assert.deepEqual(runningNames(device), ["World of Tanks", "x"]);
  assert.equal(commandStatus("failed").tone, "danger");
  assert.equal(commandStatus("expired").label, "Propadlo");
  assert.equal(hasPendingCommand([device]), false);
  assert.equal(hasPendingCommand([{ ...device, recent: [{ status: "queued" }] }]), true);
});

test("pairing code countdown", () => {
  const now = Date.parse("2026-11-28T10:00:00Z");
  assert.equal(codeMinutesLeft("2026-11-28T10:09:30Z", now), 10);
  assert.equal(codeMinutesLeft("2026-11-28T09:59:00Z", now), 0);
});

test("capitalize", () => {
  assert.equal(capitalize("zamknout"), "Zamknout");
  assert.equal(capitalize("úklid"), "Úklid");
  assert.equal(capitalize(""), "");
});

test("replays label", () => {
  assert.equal(replaysLabel(null), null);
  assert.equal(replaysLabel({ running: [] }), null);
  assert.match(replaysLabel({ replays_enabled: false }), /vypnuté/);
  assert.match(replaysLabel({ replays_enabled: true, replays_uploaded: 0 }), /samy nahrají/);
  assert.match(replaysLabel({ replays_enabled: true, replays_uploaded: 3 }), /zatím 3/);
});

test("MRK-167: quick action from a phone shortcut", () => {
  const dev = (id, online, apps = []) => ({ id, name: `PC ${id}`, online, apps, recent: [], status: null });
  assert.equal(quickAction(null, []), null);
  assert.equal(quickAction("smazat", [dev(1, true)]), null, "jen známé akce");
  assert.deepEqual(quickAction("zamknout", []), { ok: false, message: "Rychlá akce: žádný spárovaný počítač." });
  assert.match(quickAction("zamknout", [dev(1, false)]).message, /offline/);
  const lock = quickAction("zamknout", [dev(1, false), dev(2, true)]);
  assert.equal(lock.ok, true);
  assert.equal(lock.device.id, 2, "přednost má online PC");
  assert.equal(lock.title, "Zamknout počítač „PC 2“?");
  assert.match(quickAction("wot", [dev(1, true, [{ id: "steam", name: "Steam" }])]).message, /World of Tanks/);
  const byName = quickAction("wot", [dev(1, true, [{ id: "tanky", name: "World of Tanks EU" }])]);
  assert.equal(byName.app.id, "tanky");
  const wot = quickAction("wot", [dev(1, true, [{ id: "wot", name: "World of Tanks" }])]);
  assert.equal(wot.title, "Spustit World of Tanks na „PC 1“?");
});
