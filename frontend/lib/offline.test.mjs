// Offline režim Dnes / Inbox: snímky, fronta zápisů bez duplicit, úklid při odhlášení.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  actionOp, captureOp, classifyStatus, clearOffline, enqueue, flushMessage, flushQueue, isNetworkError,
  loadSnapshot, QUEUE_MAX, readQueue, saveSnapshot, savedAtLabel,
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
  assert.equal(loadSnapshot("today", new Date(NOW.getTime() + 8 * 86400000), kv), null, "starší než 7 dní");
  assert.equal(loadSnapshot("inbox", NOW, kv), null);
  kv.setItem("standa-hub:offline:snap:bad", "{");
  assert.equal(loadSnapshot("bad", NOW, kv), null);
  assert.equal(loadSnapshot("today", NOW, null), null, "bez úložiště");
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
  assert.equal(savedAtLabel("2026-10-12T06:30:00Z", NOW), "dnes 08:30");
  assert.equal(savedAtLabel("2026-10-10T06:30:00Z", NOW), "10. 10. 08:30");
  assert.equal(flushMessage({ sent: 0, conflicts: 0, rejected: 0, remaining: 2 }), null);
  assert.equal(flushMessage({ sent: 2, conflicts: 1, rejected: 0, remaining: 1 }),
    "Offline změny: odesláno 2, 1 už provedeno nebo změněno jinde · čeká ještě 1.");
});
