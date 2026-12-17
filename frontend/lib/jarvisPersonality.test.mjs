// MRK-184: osobnost Jarvise – rozsah hodnot, poznání hotového profilu, text do schránky.
import assert from "node:assert/strict";
import { test } from "node:test";

import { appliesLabel, clampTrait, presetOf, profileText, sameTraits } from "./jarvisPersonality.ts";

const DEFAULTS = { curiosity: 70, playfulness: 65, sarcasm: 45, talkativeness: 30, autonomy: 85, expressiveness: 45 };
const PRESETS = [
  { id: "default", label: "Výchozí", values: DEFAULTS },
  { id: "quiet", label: "Tichý", values: { ...DEFAULTS, talkativeness: 5 } },
];

test("hodnota je celé číslo 0–100", () => {
  assert.equal(clampTrait(150), 100);
  assert.equal(clampTrait(-3), 0);
  assert.equal(clampTrait("42.6"), 43);
  assert.equal(clampTrait(""), null);
  assert.equal(clampTrait("abc"), null);
  assert.equal(clampTrait(undefined), null);
});

test("ruční změna posuvníku = vlastní profil", () => {
  assert.equal(presetOf(DEFAULTS, PRESETS), "default");
  assert.equal(presetOf({ ...DEFAULTS, talkativeness: 5 }, PRESETS), "quiet");
  assert.equal(presetOf({ ...DEFAULTS, sarcasm: 46 }, PRESETS), "custom");
  assert.ok(sameTraits(DEFAULTS, { ...DEFAULTS }));
  assert.ok(!sameTraits(DEFAULTS, { ...DEFAULTS, autonomy: 0 }));
});

test("kde vlastnost platí a text profilu", () => {
  assert.equal(appliesLabel(["dragon", "chat", "voice"]), "drak, chat, hlas");
  const meta = [{ key: "sarcasm", label: "Sarkasmus", description: "", default: 45, applies: ["dragon"] }];
  assert.equal(profileText(DEFAULTS, meta), "Osobnost Jarvise\nSarkasmus: 45 %");
});
