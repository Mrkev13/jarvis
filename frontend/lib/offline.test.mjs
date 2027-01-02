// Offline režim Dnes / Inbox: snímky, fronta zápisů bez duplicit, úklid při odhlášení.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  actionOp, captureOp, classifyStatus, clearOffline, enqueue, flushMessage, flushQueue, freshData, isNetworkError, offlineView,
  loadSnapshot, QUEUE_MAX, readQueue, sanitizeForDevice, saveSnapshot, savedAtLabel, SNAPSHOT_VERSION,
} from "./offline.ts";

function memory() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k),
    key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, _m: m,
  };
}
const NOW = new Date("2026-10-12T08:00:00Z");

test("snapshot roundtrip, expiry and corrupt data", () => {
  const kv = memory();
  saveSnapshot("today", { a: 1 }, NOW, kv);
  assert.deepEqual(loadSnapshot("today", NOW, kv), { data: { a: 1 }, saved_at: NOW.toISOString() });
  assert.equal(JSON.parse(kv.getItem("standa-hub:offline:snap:today")).v, SNAPSHOT_VERSION);
  assert.equal(loadSnapshot("today", new Date(NOW.getTime() + 25 * 3600000), kv), null, "Dnes: TTL 24 h");
  assert.equal(kv.getItem("standa-hub:offline:snap:today"), null, "prošlý snímek se ze zařízení smaže");
  saveSnapshot("inbox:new", { b: 1 }, NOW, kv);
  assert.ok(loadSnapshot("inbox:new", new Date(NOW.getTime() + 6 * 86400000), kv), "Inbox: do 7 dní");
  assert.equal(loadSnapshot("inbox:new", new Date(NOW.getTime() + 8 * 86400000), kv), null, "Inbox: TTL 7 dní");
  kv.setItem("standa-hub:offline:snap:old", JSON.stringify({ v: 0, data: {}, saved_at: NOW.toISOString() }));
  assert.equal(loadSnapshot("old", NOW, kv), null, "jiná verze se nečte");
  assert.equal(loadSnapshot("inbox", NOW, kv), null);
  kv.setItem("standa-hub:offline:snap:bad", "{");
  assert.equal(loadSnapshot("bad", NOW, kv), null);
  assert.equal(loadSnapshot("today", NOW, null), null, "bez úložiště");
});

test("Dnes snapshot never stores Finance items or amounts", () => {
  const kv = memory();
  const today = {
    summary: { next: { title: "Netflix", subtitle: "Předplatné · 199 Kč · platba dnes", area: "life_admin" } },
    attention: [
      { id: "notification:2", title: "Cíl spoření stagnuje", area: "finance" },
      { id: "life_subscription:1", title: "Spotify", subtitle: "Předplatné · 1 299,50 Kč · platba zítra", area: "life_admin" },
      { id: "life_subscription:2", title: "iCloud", subtitle: "Předplatné · 9,99 EUR · platba za 3 dny", area: "life_admin" },
    ],
    timeline: [{ id: "reminder:1", title: "Lékař", subtitle: "Kontrola", area: "health" }],
  };
  saveSnapshot("today", today, NOW, kv);
  const raw = kv.getItem("standa-hub:offline:snap:today");
  assert.doesNotMatch(raw, /Kč|EUR|spoření|finance|199|1 299/);
  const back = loadSnapshot("today", NOW, kv).data;
  assert.deepEqual(back.attention.map((i) => i.subtitle), ["Předplatné · platba zítra", "Předplatné · platba za 3 dny"]);
  assert.equal(back.summary.next.subtitle, "Předplatné · platba dnes");
  assert.equal(back.timeline[0].subtitle, "Kontrola");
  assert.equal(sanitizeForDevice({ area: "finance", x: 1 }), null);
  assert.equal(sanitizeForDevice("€5 měsíčně"), "");
  // Inbox: text uživatele se neupravuje (není to data Financí)
  saveSnapshot("inbox:new", { items: [{ text: "Vrátit Petrovi 200 Kč" }] }, NOW, kv);
  assert.equal(loadSnapshot("inbox:new", NOW, kv).data.items[0].text, "Vrátit Petrovi 200 Kč");
});

test("queue dedupes by id, caps size and only accepts inbox paths", () => {
  const kv = memory();
  const op = captureOp({ text: "Koupit mléko", source: "manual", client_key: "inbox-abc12345" }, NOW);
  assert.equal(op.id, "capture:inbox-abc12345");
  assert.ok(enqueue(op, kv));
  assert.ok(enqueue(op, kv), "stejné id = úspěch bez druhé položky");
  assert.equal(readQueue(kv).length, 1);
  assert.equal(enqueue({ ...op, id: "x", path: "/finance/tx" }, kv), false, "jen /inbox");
  for (let i = 0; i < QUEUE_MAX; i += 1) enqueue({ ...op, id: `c${i}` }, kv);
  assert.equal(readQueue(kv).length, QUEUE_MAX);
  assert.equal(enqueue({ ...op, id: "over" }, kv), false);
});

test("action op carries the version for the stale check", () => {
  const op = actionOp({ id: 7, text: "Nápad", version: "2026-10-12T07:00:00" }, "archive", NOW);
  assert.deepEqual([op.id, op.path, op.body], ["action:7:archive:2026-10-12T07:00:00", "/inbox/7/archive",
    { expected_updated_at: "2026-10-12T07:00:00" }]);
});

test("status classification", () => {
  assert.deepEqual([200, 201, 409, 422, 404, 401, 500, 503, 429, null].map(classifyStatus),
    ["ok", "ok", "conflict", "rejected", "rejected", "retry", "retry", "retry", "retry", "retry"]);
});

test("flush sends in order, stops on retry, keeps the rest", async () => {
  const kv = memory();
  const a = captureOp({ text: "A", client_key: "inbox-aaaaaaaa" }, NOW);
  const b = actionOp({ id: 1, text: "B", version: "v1" }, "done", NOW);
  const c = captureOp({ text: "C", client_key: "inbox-cccccccc" }, NOW);
  [a, b, c].forEach((o) => enqueue(o, kv));
  const sent = [];
  const first = await flushQueue(async (op) => { sent.push(op.id); return op.id === c.id ? "retry" : op.id === b.id ? "conflict" : "ok"; }, kv);
  assert.deepEqual(sent, [a.id, b.id, c.id]);
  assert.deepEqual(first, { sent: 1, conflicts: 1, rejected: 0, remaining: 1 });
  assert.deepEqual(readQueue(kv).map((o) => o.id), [c.id]);
  const second = await flushQueue(async () => { throw new TypeError("offline"); }, kv);
  assert.equal(second.remaining, 1, "výjimka = síť, nic se nezahodí");
  const third = await flushQueue(async () => "ok", kv);
  assert.deepEqual(third, { sent: 1, conflicts: 0, rejected: 0, remaining: 0 });
  assert.equal(kv.getItem("standa-hub:offline:queue"), null);
});

test("replaying a capture is safe: same client_key is sent again, never a new one", async () => {
  const kv = memory();
  const op = captureOp({ text: "A", client_key: "inbox-same1234" }, NOW);
  enqueue(op, kv);
  const bodies = [];
  await flushQueue(async (o) => { bodies.push(o.body.client_key); return "retry"; }, kv);
  await flushQueue(async (o) => { bodies.push(o.body.client_key); return "ok"; }, kv);
  assert.deepEqual(bodies, ["inbox-same1234", "inbox-same1234"]);
});

test("clear removes only offline keys", () => {
  const kv = memory();
  saveSnapshot("today", {}, NOW, kv);
  enqueue(captureOp({ text: "A", client_key: "inbox-aaaaaaaa" }, NOW), kv);
  kv.setItem("standa-hub.hud", "x");
  clearOffline(kv);
  assert.deepEqual([...kv._m.keys()], ["standa-hub.hud"]);
});

test("labels", () => {
  assert.equal(isNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkError(new Error("HTTP 500")), false);
  assert.equal(savedAtLabel("2026-10-12T06:30:00Z", NOW), "08:30");
  assert.equal(savedAtLabel("2026-10-10T06:30:00Z", NOW), "10. 10. 08:30");
  assert.equal(flushMessage({ sent: 0, conflicts: 0, rejected: 0, remaining: 2 }), null);
  assert.equal(flushMessage({ sent: 2, conflicts: 1, rejected: 0, remaining: 1 }),
    "Offline změny: odesláno 2, 1 už provedeno nebo změněno jinde · čeká ještě 1.");
});

// Regrese (Codex P2 #340): přepnutí pohledu nesmí uložit data předchozí cesty pod nový klíč.
test("fresh data only for the current key", () => {
  const newView = { view: "new", items: [1] };
  const belongs = (view) => (d) => d.view === view;
  assert.equal(freshData({ key: "inbox:new", data: newView, status: "success", error: null, baseline: null, belongs: belongs("new") }), newView);
  // klíč se změnil, nový GET ještě neskončil: data = základ předchozí cesty → neukládat
  assert.equal(freshData({ key: "inbox:archived", data: newView, status: "success", error: null, baseline: newView, belongs: belongs("archived") }), null);
  // i bez základu to pojistí belongs
  assert.equal(freshData({ key: "inbox:archived", data: newView, status: "success", error: null, baseline: null, belongs: belongs("archived") }), null);
  const archived = { view: "archived", items: [] };
  assert.equal(freshData({ key: "inbox:archived", data: archived, status: "success", error: null, baseline: newView, belongs: belongs("archived") }), archived);
  assert.equal(freshData({ key: "today", data: newView, status: "success", error: "x", baseline: null }), null, "chyba = neukládat");
});

// Regrese (Codex P2 #340): selhání obnovení nad ponechanými daty (resourceReducer: status success + error) = offline.
test("refresh failure over retained data shows the snapshot with its time", () => {
  const live = { a: 2 };
  const snap = { key: "today", data: { a: 1 }, saved_at: "2026-10-12T06:30:00Z" };
  const r = { key: "today", data: live, status: "success", error: "Nepodařilo se spojit se serverem.", baseline: null };
  assert.deepEqual(offlineView(r, snap), { data: { a: 1 }, offline: true, savedAt: "2026-10-12T06:30:00Z" });
  assert.deepEqual(offlineView({ ...r, error: null }, snap), { data: live, offline: false, savedAt: null }, "bez chyby živá data");
  assert.deepEqual(offlineView(r, { ...snap, key: "inbox:new" }), { data: live, offline: false, savedAt: null }, "snímek jiného klíče ne");
  // přepnutý pohled bez snímku: ponechaná data předchozí cesty se neukážou
  const old = { view: "new" };
  assert.deepEqual(offlineView({ key: "inbox:archived", data: old, status: "success", error: "x", baseline: old,
    belongs: (d) => d.view === "archived" }, null), { data: null, offline: false, savedAt: null });
});
