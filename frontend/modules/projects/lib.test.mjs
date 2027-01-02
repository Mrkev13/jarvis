// MRK-234: osobní projekty – formulář, texty postupu a kroku, cílový odkaz, manifest.
import assert from "node:assert/strict";
import { test } from "node:test";

import { emptyProjectForm, progressLabel, projectBody, projectForm, stepLabel, targetProjectId } from "./lib.ts";
import { PROJECTS_UI } from "./manifest.ts";
import { MODULES, MODULE_UI } from "../../lib/modules.ts";
import { NAV_PAGES } from "../../lib/navigation.ts";

test("form → body: povinný název, prázdné = null, verze při úpravě", () => {
  assert.throws(() => projectBody(emptyProjectForm()), /Doplň název/);
  assert.deepEqual(projectBody({ ...emptyProjectForm(), title: "  Řidičák  ", goalId: "4" }),
    { title: "Řidičák", due_on: null, goal_id: 4, note: null });
  const p = { title: "Web", due_on: "2027-03-01", goal_id: null, note: "x", version: "v1" };
  assert.equal(projectBody(projectForm(p), p.version).expected_updated_at, "v1");
});

test("texty: postup, další krok, cílový odkaz", () => {
  assert.equal(progressLabel({ done: 2, total: 5, percent: 40 }), "2 z 5 hotovo (40 %)");
  assert.equal(progressLabel({ done: 0, total: 0, percent: 0 }), "zatím bez kroků");
  assert.equal(stepLabel({ type: "milestone", id: 1, title: "Jízdy", due_label: "zítra" }), "Další krok: Jízdy (zítra)");
  assert.equal(stepLabel({ type: "personal_task", id: 2, title: "Foto", due_label: null }), "Další krok: úkol Foto");
  assert.equal(stepLabel(null), null);
  assert.equal(targetProjectId("7"), 7);
  for (const bad of [null, "0", "-1", "x", "1.5"]) assert.equal(targetProjectId(bad), null);
});

test("manifest: modul implementovaný, navigace ve skupině Další", () => {
  assert.equal(MODULE_UI.projects, PROJECTS_UI);
  assert.equal(MODULES.find((m) => m.id === "projects")?.implemented, true);
  assert.equal(NAV_PAGES.find((p) => p.href === "/projects")?.group, "more");
});
