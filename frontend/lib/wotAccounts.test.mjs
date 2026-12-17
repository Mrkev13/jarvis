// Druhý WoT účet: parsování ?account=, adresy API a výběr účtu.
import assert from "node:assert/strict";
import { test } from "node:test";

import { currentAccount, NICKNAME_RE, parseAccount, withAccount } from "./wotAccounts.ts";

test("account from URL", () => {
  assert.equal(parseAccount("3"), 3);
  for (const raw of [null, undefined, "", "0", "-1", "1.5", "abc"]) assert.equal(parseAccount(raw), 0, String(raw));
});

test("api path gets account only for extra accounts", () => {
  assert.equal(withAccount("/wot/mastery", 0), "/wot/mastery");
  assert.equal(withAccount("/wot/mastery", 2), "/wot/mastery?account=2");
  assert.equal(withAccount("/wot/stats?period=all", 2), "/wot/stats?period=all&account=2");
});

test("current account falls back to the main one", () => {
  const list = [
    { id: 0, label: "Hlavní účet", nickname: null, primary: true, last_sync_at: null, last_result: null },
    { id: 4, label: "druhy_ucet", nickname: "druhy_ucet", primary: false, last_sync_at: null, last_result: "ok" },
  ];
  assert.equal(currentAccount(list, 4)?.id, 4);
  assert.equal(currentAccount(list, 9)?.id, 0);
  assert.equal(currentAccount([], 0), null);
});

test("nickname rule matches the backend", () => {
  assert.ok(NICKNAME_RE.test("nicitel_tanku0330"));
  assert.ok(!NICKNAME_RE.test("ab"));
  assert.ok(!NICKNAME_RE.test("má diakritiku"));
});
