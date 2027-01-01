// MRK-266: souhrn přípravy na zkoušku – čisté funkce.
import assert from "node:assert/strict";
import { test } from "node:test";

import { summaryNotes, summaryPath, topicFlag } from "./examSummaryLib.ts";

const topic = (over) => ({ topic: "Ústava", in_plan: true, matched: true, plan_text: null, entries: [], ...over });
const summary = (over) => ({ exam: { id: 1, title: "Z", exam_date: null, open: true, subject_id: 1 }, days_left: null,
  days_left_label: null, plan: null, sources: [], topics: [], unavailable: [], ...over });

test("cesta souhrnu", () => {
  assert.equal(summaryPath(7), "/school/exam-prep/7/summary");
});

test("štítky témat: v plánu bez materiálu, mimo plán, bez plánu nic", () => {
  assert.deepEqual(topicFlag(topic({ matched: false })), { text: "Bez kartiček a otázek", tone: "warning" });
  assert.deepEqual(topicFlag(topic({ in_plan: false })), { text: "Mimo témata plánu", tone: "neutral" });
  assert.equal(topicFlag(topic({ in_plan: null })), null);
  assert.equal(topicFlag(topic({})), null);
});

test("poznámky: nedostupný zdroj a prázdný předmět", () => {
  assert.deepEqual(summaryNotes(summary({ unavailable: ["quizzes"] })),
    ["Nedostupné: Testy.", "K předmětu zatím není plán přípravy, kartičky ani testy."]);
  assert.deepEqual(summaryNotes(summary({ sources: [{ key: "flashcards" }] })), []);
});
