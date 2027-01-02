// MRK-272: filtr termínů ve Škole z URL.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isFiltered, matchesAgenda, readAgendaFilter } from "./schoolAgendaFilter.ts";

const p = (qs) => new URLSearchParams(qs);

test("výchozí a neplatné hodnoty", () => {
  assert.deepEqual(readAgendaFilter(p(""), null), { kind: "all", subject: null, sort: "soonest" });
  assert.deepEqual(readAgendaFilter(p("kind=EXAM&subject=-3&sort=random"), null), { kind: "all", subject: null, sort: "soonest" });
  assert.deepEqual(readAgendaFilter(p("kind=exam&subject=2&sort=latest"), null), { kind: "exam", subject: 2, sort: "latest" });
});

test("neznámý předmět po načtení = všechny", () => {
  assert.equal(readAgendaFilter(p("subject=9"), new Set([1, 2])).subject, null);
  assert.equal(readAgendaFilter(p("subject=2"), new Set([1, 2])).subject, 2);
});

test("shoda záznamu a příznak filtru", () => {
  const f = readAgendaFilter(p("kind=exam&subject=2"), null);
  assert.equal(matchesAgenda({ kind: "exam", item: { subject_id: 2 } }, f), true);
  assert.equal(matchesAgenda({ kind: "assignment", item: { subject_id: 2 } }, f), false);
  assert.equal(matchesAgenda({ kind: "exam", item: { subject_id: 1 } }, f), false);
  assert.equal(isFiltered(f), true);
  assert.equal(isFiltered(readAgendaFilter(p("sort=latest"), null)), false, "řazení není filtr");
});
