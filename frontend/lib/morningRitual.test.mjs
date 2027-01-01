import { test } from "node:test";
import assert from "node:assert/strict";
import { hasCandidates, normalizeRitual, progressLabel, toggleRef } from "./morningRitual.ts";

const raw = {
  date: "2026-10-10",
  max_priorities: 3,
  candidates: {
    burning: [{ ref: "assignment:2", title: "Prošlý úkol", href: "https://evil.example", severity: "warning" }],
    today: [
      { ref: "reminder:1", title: "Zavolat", time: "18:00", href: "/reminders?reminder=1" },
      { ref: "assignment:2", title: "Duplicita" },
      { ref: "notification:x", title: "Špatný ref" },
    ],
    plan: "nesmysl",
  },
  priorities: { items: [{ ref: "reminder:1", title: "Zavolat", done: true }, { ref: "exam:3", title: "Zkouška" }] },
  errors: { attention: "x" },
};

test("normalizace: platné refy, jen interní odkazy, každý ref jednou, počty", () => {
  const r = normalizeRitual(raw);
  assert.deepEqual(r.candidates.burning.map((c) => [c.ref, c.href, c.group]), [["assignment:2", null, "burning"]]);
  assert.deepEqual(r.candidates.today.map((c) => c.ref), ["reminder:1"]);
  assert.equal(r.candidates.today[0].href, "/reminders?reminder=1");
  assert.deepEqual(r.candidates.plan, []);
  assert.deepEqual([r.done, r.total, r.max, r.partial], [1, 2, 3, true]);
  assert.equal(hasCandidates(r), true);
  assert.equal(hasCandidates(normalizeRitual(null)), false);
  assert.equal(normalizeRitual(null).max, 3);
});

test("výběr: nejvýš max, odebrání vždy", () => {
  let s = [];
  for (const ref of ["a:1", "a:2", "a:3", "a:4"]) s = toggleRef(s, ref, 3);
  assert.deepEqual(s, ["a:1", "a:2", "a:3"]);
  assert.deepEqual(toggleRef(s, "a:2", 3), ["a:1", "a:3"]);
});

test("popisek průběhu", () => {
  assert.equal(progressLabel(0, 0), "Priority dne nejsou vybrané.");
  assert.equal(progressLabel(1, 3), "Splněno 1 z 3.");
  assert.equal(progressLabel(2, 2), "Všechny priority splněné (2/2).");
});
