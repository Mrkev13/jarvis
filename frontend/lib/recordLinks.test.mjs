// MRK-237: propojené záznamy – dotaz, text skrytých, filtr kandidátů.
import assert from "node:assert/strict";
import { test } from "node:test";

import { freshCandidates, hiddenText, linksQuery } from "./recordLinks.ts";

test("dotaz a text skrytých propojení", () => {
  assert.equal(linksQuery("personal_task", 3), "/links?type=personal_task&id=3");
  assert.equal(hiddenText(0), null);
  assert.match(hiddenText(1), /^1 propojení není dostupné/);
  assert.match(hiddenText(3), /^3 propojení nejsou dostupná/);
});

test("kandidáti bez sebe a bez už propojených", () => {
  const c = (type, id) => ({ type, id, title: `${type}${id}`, type_label: "x" });
  const links = [{ link_id: 1, type: "goal", id: 2, type_label: "Cíl", title: "g", state: null, href: "/goals?goal=2" }];
  assert.deepEqual(freshCandidates([c("goal", 1), c("goal", 2), c("personal_task", 5)], { type: "personal_task", id: 5 }, links).map((x) => x.id), [1]);
});
