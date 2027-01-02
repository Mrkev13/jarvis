// Roadmap 4B: login běží bez aplikačního rámu (žádný zvonek, žádná navigace).
import assert from "node:assert/strict";
import { test } from "node:test";

import { isBareRoute, isPrintRoute } from "./shell.ts";

test("login (and sub-paths) are bare routes", () => {
  assert.equal(isBareRoute("/login"), true);
  assert.equal(isBareRoute("/login/whatever"), true);
});

test("app pages keep the shell", () => {
  for (const p of ["/", "/reminders", "/review", "/loginx", "/planner"]) assert.equal(isBareRoute(p), false, p);
  assert.equal(isBareRoute(null), false);
});

test("tiskové stránky (MRK-267): jen /today/print, login zůstává bare", () => {
  assert.equal(isPrintRoute("/today/print"), true);
  for (const p of ["/today", "/today/printx", "/login", "/", null]) assert.equal(isPrintRoute(p), false, String(p));
  assert.equal(isBareRoute("/today/print"), false);
});
