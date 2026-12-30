// MRK-238: čistá logika stránky Kartičky.
import assert from "node:assert/strict";
import { test } from "node:test";

import { activeDeckId, advanceQueue, cardBody, cardMeta, cardsLabel, deckBody, deckMeta, sourceLabel } from "./lib.ts";

const card = (over = {}) => ({
  id: 1, deck_id: 1, front: "Q", back: "A", topic: "Determinanty", material_id: null, material_title: null,
  source_note: null, interval_days: 0, repetitions: 0, reviews_total: 0, due_on: "2027-01-10", days_until: 0,
  state: "new", mastered: false, active: true, ...over,
});

test("labels", () => {
  assert.deepEqual([1, 2, 4, 5, 0].map(cardsLabel), ["1 kartička", "2 kartičky", "4 kartičky", "5 kartiček", "0 kartiček"]);
  assert.equal(deckMeta({ total: 3, mastered: 1, subject_name: "LA", topic: null }), "3 kartičky · LA · zvládnuto 1/3");
  assert.equal(cardMeta(card()), "Determinanty · zatím neopakovaná");
  assert.equal(cardMeta(card({ state: "learning", days_until: 1, reviews_total: 2, topic: null })), "další opakování zítra · 2× opakováno");
  assert.equal(sourceLabel(card({ material_title: "Přednáška 3", source_note: "slajd 12" })), "Přednáška 3, slajd 12");
  assert.equal(sourceLabel(card()), null);
});

test("form bodies validate and trim", () => {
  assert.throws(() => deckBody({ name: " ", subjectId: "", topic: "" }), /název/);
  assert.deepEqual(deckBody({ name: " Matice ", subjectId: "3", topic: "" }), { name: "Matice", subject_id: 3, topic: null });
  assert.throws(() => cardBody({ front: "q", back: " ", topic: "", materialId: "", sourceNote: "" }), /odpověď/);
  assert.deepEqual(cardBody({ front: " q ", back: "a", topic: "T", materialId: "7", sourceNote: "" }, 2),
    { front: "q", back: "a", topic: "T", material_id: 7, source_note: null, deck_id: 2 });
});

test("session queue: again goes to the end, other grades remove the card", () => {
  const q = [card({ id: 1 }), card({ id: 2 })];
  assert.deepEqual(advanceQueue(q, q[0], "good").map((c) => c.id), [2]);
  const again = advanceQueue(q, q[0], "again", { reviews_total: 1 });
  assert.deepEqual(again.map((c) => c.id), [2, 1]);
  assert.equal(again[1].reviews_total, 1, "další odpověď pošle aktuální počet opakování (stale check)");
});

test("activeDeckId: sada z odkazu na kartičku se po návratu na seznam zahodí (review #281)", () => {
  const resolved = { card: "7", deck: 1 };
  assert.equal(activeDeckId(null, "7", resolved), 1, "?card=7 otevře sadu kartičky");
  assert.equal(activeDeckId(null, null, resolved), null, "Všechny sady → přehled, ne stará sada");
  assert.equal(activeDeckId(null, "9", resolved), null, "jiná kartička čeká na vlastní sadu");
  assert.equal(activeDeckId("3", "7", resolved), 3, "explicitní ?deck= má přednost");
  assert.equal(activeDeckId(null, "7", null), null);
});
