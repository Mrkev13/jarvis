// MRK-258: Limity AI – parsování limitů a modelů, texty využití.
import assert from "node:assert/strict";
import { test } from "node:test";

import { blockedConfigured, parseLimit, parseModels, usageText, usageTone } from "./jarvisBudget.ts";

test("limit: celé číslo 0–max, mezery jako oddělovač tisíců", () => {
  assert.equal(parseLimit("300 000", 1_000_000), 300000);
  assert.equal(parseLimit("0", 10), 0);
  assert.equal(parseLimit("11", 10), null);
  assert.equal(parseLimit("-1", 10), null);
  assert.equal(parseLimit("1.5", 10), null);
  assert.equal(parseLimit("", 10), null);
});

test("modely: řádky i čárky, bez duplicit, bez mezer uvnitř", () => {
  assert.deepEqual(parseModels("a/b\n c/d , a/b\n\n"), ["a/b", "c/d"]);
  assert.equal(parseModels("model s mezerou"), null);
  assert.equal(parseModels(Array.from({ length: 11 }, (_, i) => `m${i}`).join("\n")), null);
  assert.deepEqual(parseModels(""), []);
});

test("využití: procenta a tón", () => {
  assert.equal(usageText(125, 500), "125 z 500 (25 %)");
  assert.equal(usageText(5, 0), "5 z 0 (100 %)");
  assert.equal(usageTone(10, 100), "success");
  assert.equal(usageTone(80, 100), "warning");
  assert.equal(usageTone(100, 100), "danger");
});

test("nakonfigurovaný, ale nepovolený model (Vision) se ukáže", () => {
  assert.deepEqual(blockedConfigured({ configured: { chat: "a", summary: "a", vision: "v" }, allowed_models: ["a"] }), ["v"]);
  assert.deepEqual(blockedConfigured({ configured: { chat: "a", summary: "b", vision: null }, allowed_models: ["a", "b"] }), []);
});
