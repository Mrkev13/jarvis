// MRK-265: náhled použitého kontextu – pojistka tvaru a texty.
import assert from "node:assert/strict";
import { test } from "node:test";

import { answerContextFrom, contextSummary } from "./answerContext.ts";

test("tvar: platná data projdou, cizí a dlouhé hodnoty se zahodí", () => {
  const ctx = answerContextFrom({
    modules: ["Škola", "x".repeat(200), 5],
    tools: [{ name: "get_school_exams", label: "zkoušky", empty: false }, { name: "rm -rf /", label: "x" },
      { name: "get_goals", label: "cíle", empty: true }, "junk"],
  });
  assert.deepEqual(ctx, { modules: ["Škola"], tools: [
    { name: "get_school_exams", label: "zkoušky", empty: false }, { name: "get_goals", label: "cíle", empty: true }] });
  for (const bad of [null, undefined, "x", {}, { modules: [] }]) assert.equal(answerContextFrom(bad), null);
});

test("shrnutí", () => {
  assert.equal(contextSummary({ modules: ["Škola"], tools: [{ name: "a", label: "a", empty: false }] }), "1 oblast · 1 nástroj");
  assert.equal(contextSummary({ modules: [], tools: [] }), "bez nástrojů");
  assert.equal(contextSummary({ modules: ["A", "B"], tools: Array(5).fill({ name: "a", label: "a", empty: false }) }), "2 oblasti · 5 nástrojů");
});
