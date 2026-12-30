// MRK-228: synchronizace menu se serverem – neodeslaná lokální úprava se nesmí ztratit (Codex review #241).
import assert from "node:assert/strict";
import { test } from "node:test";

import { createMenuSync } from "./menuLayoutSync.ts";

const GOALS = JSON.stringify({ items: [{ href: "/goals", group: "main" }] });
const FINANCE = JSON.stringify({ items: [{ href: "/finance", group: "main" }] });

function harness({ server = JSON.parse(GOALS), local = null } = {}) {
  const state = { local, server, online: true, calls: [], errors: [], timers: [] };
  const sync = createMenuSync({
    readRaw: () => state.local,
    writeRaw: (raw) => {
      state.local = raw;
    },
    fetchRemote: async () => {
      state.calls.push("GET");
      if (!state.online) throw new Error("offline");
      return state.server;
    },
    putRemote: async (value) => {
      state.calls.push("PUT");
      if (!state.online) throw new Error("offline");
      state.server = value;
    },
    deleteRemote: async () => {
      state.calls.push("DELETE");
      if (!state.online) throw new Error("offline");
      state.server = null;
    },
    normalize: (value) => (value ? JSON.stringify(value) : null),
    onError: (failed) => state.errors.push(failed),
    schedule: (fn) => {
      state.timers.push(fn);
      return fn;
    },
    cancel: (fn) => {
      state.timers = state.timers.filter((t) => t !== fn);
    },
  });
  const flush = async () => {
    while (state.timers.length) {
      const fns = state.timers.splice(0);
      for (const fn of fns) fn();
      await new Promise((r) => setImmediate(r));
    }
  };
  return { sync, state, flush };
}

test("online: načtení převezme server, úprava se odešle", async () => {
  const { sync, state, flush } = harness();
  await sync.pull();
  assert.equal(state.local, GOALS);
  sync.save(FINANCE);
  await flush();
  assert.deepEqual(state.calls, ["GET", "PUT"]);
  assert.equal(JSON.stringify(state.server), FINANCE);
  assert.equal(sync.hasUnsent(), false);
});

test("regrese: GET fail → úprava → PUT fail → retry GET nesmí vrátit staré menu", async () => {
  const { sync, state, flush } = harness();
  state.online = false;
  await sync.pull(); // GET selže
  sync.save(FINANCE); // uživatel upraví menu offline
  await flush(); // PUT selže
  assert.equal(state.local, FINANCE);
  assert.equal(sync.hasUnsent(), true);
  state.online = true;
  await sync.retry(); // „Zkusit znovu“ = GET
  assert.equal(state.local, FINANCE, "lokální úprava zůstane");
  await flush();
  assert.deepEqual(state.calls, ["GET", "PUT", "GET", "PUT"]);
  assert.equal(JSON.stringify(state.server), FINANCE, "a odešle se na server");
  assert.equal(sync.hasUnsent(), false);
  assert.equal(state.errors.at(-1), false);
});

test("regrese: offline reset na výchozí menu se po obnovení odešle jako DELETE", async () => {
  const { sync, state, flush } = harness({ local: GOALS });
  state.online = false;
  await sync.pull();
  sync.save(null);
  await flush();
  state.online = true;
  await sync.retry();
  await flush();
  assert.equal(state.local, null);
  assert.equal(state.server, null);
  assert.deepEqual(state.calls, ["GET", "DELETE", "GET", "DELETE"]);
});

test("úprava během načítání má přednost před odpovědí serveru", async () => {
  const { sync, state, flush } = harness();
  const pending = sync.pull();
  sync.save(FINANCE);
  await pending;
  assert.equal(state.local, FINANCE);
  await flush();
  assert.equal(JSON.stringify(state.server), FINANCE);
});

test("úprava během běžícího PUT se odešle hned po něm", async () => {
  const { sync, state } = harness();
  await sync.pull();
  sync.save(FINANCE);
  const sending = sync.pushNow();
  sync.save(GOALS); // změna během běžícího PUT
  await sending;
  assert.deepEqual(state.calls, ["GET", "PUT", "PUT"]);
  assert.equal(JSON.stringify(state.server), GOALS);
  assert.equal(sync.hasUnsent(), false);
});

// Řízený server: každý zápis čeká, dokud ho test nedokončí – tak jde ověřit pořadí dokončení.
function deferredHarness() {
  const state = { local: null, server: JSON.parse(GOALS), writes: [], pending: [] };
  const write = (value) =>
    new Promise((resolve) => {
      state.pending.push(() => {
        state.server = value;
        state.writes.push(value === null ? "DELETE" : JSON.stringify(value));
        resolve();
      });
    });
  const sync = createMenuSync({
    readRaw: () => state.local,
    writeRaw: (raw) => {
      state.local = raw;
    },
    fetchRemote: async () => state.server,
    putRemote: (value) => write(value),
    deleteRemote: () => write(null),
    normalize: (value) => (value ? JSON.stringify(value) : null),
    onError: () => {},
    schedule: () => null,
    cancel: () => {},
  });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) {
      const next = state.pending.shift();
      if (next) next();
      await new Promise((r) => setImmediate(r));
    }
  };
  return { sync, state, settle };
}

test("regrese: překrývající se zápisy – starší PUT nesmí doběhnout až po novějším", async () => {
  const { sync, state, settle } = deferredHarness();
  await sync.pull();
  sync.save(GOALS);
  const a = sync.pushNow(); // PUT A běží
  sync.save(FINANCE);
  const b = sync.pushNow(); // jen se připojí – druhý požadavek se nesmí odeslat souběžně
  assert.equal(state.pending.length, 1, "v jednu chvíli běží jen jeden zápis");
  await settle();
  await Promise.all([a, b]);
  assert.deepEqual(state.writes, [GOALS, FINANCE]);
  assert.equal(JSON.stringify(state.server), FINANCE);
  assert.equal(state.local, FINANCE);
  assert.equal(sync.hasUnsent(), false);
});

test("regrese: reset (DELETE) během běžícího PUT – na serveru skončí výchozí menu", async () => {
  const { sync, state, settle } = deferredHarness();
  await sync.pull();
  sync.save(FINANCE);
  const a = sync.pushNow();
  sync.save(null);
  const b = sync.pushNow();
  await settle();
  await Promise.all([a, b]);
  assert.deepEqual(state.writes, [FINANCE, "DELETE"]);
  assert.equal(state.server, null);
  assert.equal(sync.hasUnsent(), false);
});
