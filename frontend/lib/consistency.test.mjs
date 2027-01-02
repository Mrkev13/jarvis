// MRK-273: stav, řazení a text nálezů kontroly konzistence.
import assert from "node:assert/strict";
import { test } from "node:test";

import { findingText, reportStatus, sortedChecks } from "./consistency.ts";

const c = (key, status, count = 0, ids = [], error = null) => ({ key, area: "x", label: key, hint: "", status, count, sample_ids: ids, error, duration_ms: 1 });

test("status and sorting", () => {
  const r = { checked_at: "", sample_limit: 10, summary: { ok: 1, issues: 2, error: 0 },
    checks: [c("a", "ok"), c("b", "issues", 1, [3]), c("c", "issues", 5, [1, 2, 3, 4, 5])] };
  assert.deepEqual(reportStatus(r), { tone: "warning", label: "Nálezy: 2" });
  assert.deepEqual(sortedChecks(r).map((x) => x.key), ["c", "b", "a"]);
  assert.deepEqual(reportStatus({ ...r, summary: { ok: 3, issues: 0, error: 0 } }), { tone: "success", label: "Vše v pořádku" });
  assert.equal(reportStatus({ ...r, summary: { ok: 1, issues: 0, error: 2 } }).label, "2 kontroly selhaly");
  assert.equal(sortedChecks({ ...r, checks: [c("a", "ok"), c("z", "error", 0, [], "RuntimeError")] })[0].key, "z");
});

test("finding text", () => {
  assert.equal(findingText(c("a", "issues", 1, [7]), 10), "1 záznam (id 7)");
  assert.equal(findingText(c("a", "issues", 3, [4, 9, 12]), 10), "3 záznamy (id 4, 9, 12)");
  assert.equal(findingText(c("a", "issues", 25, [1, 2]), 2), "25 záznamů (prvních 2: id 1, 2)");
  assert.equal(findingText(c("a", "error", 0, [], "OperationalError"), 10), "Kontrola selhala (OperationalError) – ostatní běžely dál.");
  assert.equal(findingText(c("a", "ok"), 10), "V pořádku");
});
