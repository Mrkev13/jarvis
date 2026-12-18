// MRK-172: Study Planner – formulář přípravy, popisky stavu a návrhu.
import assert from "node:assert/strict";
import { test } from "node:test";

import { blocksLabel, draftFrom, draftPayload, emptyDraft, hoursLabel, prepTone, proposalClearsRest, proposalSummary, validateDraft } from "./examPrepLib.ts";

test("labels", () => {
  assert.equal(hoursLabel(1.5), "1,5 h");
  assert.equal(hoursLabel(4), "4 h");
  assert.deepEqual([1, 2, 5].map(blocksLabel), ["1 blok", "2 bloky", "5 bloků"]);
  assert.equal(prepTone("behind"), "warning");
  assert.equal(prepTone("done"), "success");
});

test("draft validation and payload", () => {
  const d = { ...emptyDraft(), hours_needed: "6,5", topics: " Ústava \n\n Smlouvy  a závazky " };
  assert.equal(validateDraft(d), null);
  assert.deepEqual(draftPayload(d), {
    hours_needed: 6.5, max_hours_per_day: 2, block_hours: 1, topics: ["Ústava", "Smlouvy a závazky"], reminder_time: "17:00",
  });
  assert.match(validateDraft(emptyDraft()), /Hodiny přípravy/);
  assert.match(validateDraft({ ...d, block_hours: "3" }), /delší než maximum/);
  assert.match(validateDraft({ ...d, reminder_time: "25:00" }), /HH:MM/);
  assert.match(validateDraft({ ...d, hours_needed: "abc" }), /Hodiny přípravy/);
});

test("draft from saved settings", () => {
  const d = draftFrom({ hours_needed: 7.5, max_hours_per_day: 2, block_hours: 1.5, topics: ["A", "B"], reminder_time: "08:30" });
  assert.deepEqual(d, { hours_needed: "7,5", max_hours_per_day: "2", block_hours: "1,5", topics: "A\nB", reminder_time: "08:30" });
  assert.deepEqual(draftFrom(null), emptyDraft());
});

test("proposal summary", () => {
  const blocks = [
    { day: "2026-11-09", day_label: "9. 11. 2026", hours: 1, topic: null },
    { day: "2026-11-12", day_label: "12. 11. 2026", hours: 1, topic: null },
  ];
  const s = proposalSummary({ key: "k", blocks, hours: 2, shortfall_hours: 0, free_days: 4, replaces: 0, remaining_hours: 2 });
  assert.equal(s.text, "2 bloky · 2 h · 9. 11. 2026 – 12. 11. 2026.");
  assert.equal(s.warning, null);
  const t = proposalSummary({ key: "k", blocks, hours: 2, shortfall_hours: 1.5, free_days: 1, replaces: 3, remaining_hours: 3.5 });
  assert.match(t.text, /Nahradí 3 bloky/);
  assert.match(t.warning, /Nevejde se 1,5 h/);
  assert.match(proposalSummary({ key: "k", blocks: [], hours: 0, shortfall_hours: 3, free_days: 0, replaces: 0, remaining_hours: 3 }).warning, /nezbývá/);
  const clear = { key: "k", blocks: [], hours: 0, shortfall_hours: 0, free_days: 4, replaces: 8, remaining_hours: 0 };
  assert.equal(proposalClearsRest(clear), true);
  assert.deepEqual(proposalSummary(clear), { text: "Hodiny přípravy jsou splněné. Odebere 8 bloků dosavadního plánu.", warning: null });
  assert.equal(proposalClearsRest({ ...clear, replaces: 0 }), false);
  assert.equal(proposalClearsRest({ ...clear, remaining_hours: 1 }), false);
});
