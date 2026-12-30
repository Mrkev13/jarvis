// MRK-257: zdroje odpovědi – pojistka tvaru a popisky stáří.
import assert from "node:assert/strict";
import { test } from "node:test";

import { answerSourcesFrom, isInternalHref, sourceAgeLabel } from "./answerSources.ts";

test("jen interní odkazy Hubu", () => {
  assert.ok(isInternalHref("/school?exam=12"));
  for (const bad of ["https://evil.example", "//evil.example/x", "javascript:alert(1)", "/\\evil", "school", "/x y", null]) {
    assert.equal(isInternalHref(bad), false, String(bad));
  }
});

test("neplatné položky se zahodí, prázdné → null", () => {
  const out = answerSourcesFrom([
    { kind: "exam", id: 3, title: "Test", href: "/school?exam=3", kind_label: "Zkouška", basis: "record", updated_at: null },
    { kind: "x", id: 4, title: "Cizí", href: "https://evil.example" },
    { kind: "x", id: "5", title: "Bez čísla", href: "/goals" },
  ], ["zkoušky", 7]);
  assert.deepEqual(out.sources.map((s) => s.id), [3]);
  assert.deepEqual(out.missing, ["zkoušky"]);
  assert.equal(answerSourcesFrom([], []), null);
  assert.equal(answerSourcesFrom(undefined, undefined), null);
});

test("stáří: aktualizováno / možná zastaralé / neznámé", () => {
  assert.equal(sourceAgeLabel({ updatedAt: "2026-12-28T10:00:00+01:00", stale: false }), "aktualizováno 28. 12. 2026");
  assert.equal(sourceAgeLabel({ updatedAt: "2026-09-01T11:00:00+02:00", stale: true }), "možná zastaralé · změněno 1. 9. 2026");
  assert.equal(sourceAgeLabel({ updatedAt: null, stale: false }), "stáří neznámé");
});
