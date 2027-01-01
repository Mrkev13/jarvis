// MRK-233: Osobní úkoly – formulář, texty řádků a manifest (registr bez centrálních úprav).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BULK_MAX, bulkActionsFor, bulkBody, bulkSummary, emptyTaskForm, emptyText, estimateLabel, pruneSelected, selectableView,
  sortableView, targetTaskId, taskBody, taskForm, taskMeta, tasksUrl, toggleAll, toggleSelected, urgencyBadge,
} from "./lib.ts";
import { TASKS_UI } from "./manifest.ts";
import { MODULES, MODULE_UI } from "../../lib/modules.ts";
import { NAV_PAGES } from "../../lib/navigation.ts";
import { areaMeta } from "../../lib/areas.ts";

const task = {
  id: 7, title: "Zavolat pojišťovně", status: "open", priority: "high", priority_label: "vysoká", due_on: "2027-01-11",
  due_label: "zítra", overdue: false, note: "číslo smlouvy v mailu", estimate_minutes: 90, goal_id: 3, goal_title: "Pořádek",
  reminder: { id: 4, status: "scheduled", due_local: "11.01. 09:00" }, done_via_reminder: false, completed_at: null,
  archived: false, bucket: "upcoming", version: "2027-01-10T08:00:00",
};

test("form → body: povinný název, odhad celé minuty, připomínka jen při založení, verze při úpravě", () => {
  assert.throws(() => taskBody(emptyTaskForm()), /Doplň název/);
  const created = taskBody({ ...emptyTaskForm(), title: "  Koupit   mléko ", estimate: "30", remindAt: "2027-01-11T08:00" });
  assert.deepEqual(created, { title: "Koupit mléko", priority: "normal", due_on: null, note: null, estimate_minutes: 30,
    goal_id: null, remind_at_local: "2027-01-11T08:00" });
  assert.throws(() => taskBody({ ...emptyTaskForm(), title: "x", estimate: "1,5" }), /Odhad/);
  assert.throws(() => taskBody({ ...emptyTaskForm(), title: "x", estimate: "0" }), /Odhad/);
  const edited = taskBody({ ...taskForm(task), remindAt: "2027-01-12T08:00" }, task.version);
  assert.equal(edited.expected_updated_at, task.version);
  assert.equal(edited.remind_at_local, undefined, "připomínka se při úpravě nemění");
  assert.deepEqual([edited.goal_id, edited.due_on, edited.estimate_minutes], [3, "2027-01-11", 90]);
});

test("texty řádku", () => {
  assert.deepEqual([30, 60, 90, null].map(estimateLabel), ["30 min", "1 h", "1 h 30 min", null]);
  assert.equal(taskMeta(task), "termín zítra · odhad 1 h 30 min · cíl Pořádek · připomínka 11.01. 09:00");
  assert.equal(taskMeta({ ...task, due_label: null, estimate_minutes: null, goal_title: null, reminder: null }), "bez termínu");
  assert.equal(taskMeta({ ...task, due_label: null, estimate_minutes: null, goal_title: null,
    reminder: { id: 4, status: "done", due_local: "x" }, done_via_reminder: true }), "hotovo přes připomínku");
  assert.equal(taskMeta({ ...task, due_label: "po termínu (8. 1. 2027)", estimate_minutes: null, goal_title: null, reminder: null }),
    "po termínu (8. 1. 2027)");
  assert.match(emptyText("today"), /Na dnes nic/);
});

test("manifest: navigace, oblast, akce Dnes splní úkol přes endpoint modulu", () => {
  assert.equal(MODULE_UI.tasks, TASKS_UI);
  const m = MODULES.find((x) => x.id === "tasks");
  assert.ok(m.implemented && m.routes.includes("/tasks"));
  assert.ok(NAV_PAGES.some((p) => p.href === "/tasks" && p.module === "tasks"));
  assert.equal(areaMeta("tasks").label, "Úkoly");
  assert.equal(TASKS_UI.todayActions.personal_task.complete.path, "/tasks/{id}/complete?source=today");
});

test("cílový odkaz ?task=: jen kladné celé id (regrese review #274)", () => {
  assert.equal(targetTaskId("12"), 12);
  for (const bad of [null, "", "0", "-1", "1.5", "abc", "1e3", "12345678901"]) assert.equal(targetTaskId(bad), null, String(bad));
});

test("hromadné akce (MRK-268): výběr, tělo s verzemi, souhrn s chybami po úkolech", () => {
  const tasks = [1, 2, 3].map((id) => ({ ...task, id, title: `Úkol ${id}`, version: `v${id}` }));
  assert.equal(selectableView("archived"), false);
  assert.deepEqual(bulkActionsFor("today"), ["complete", "archive"]);
  assert.deepEqual(bulkActionsFor("done"), ["archive"]);
  let sel = toggleSelected(new Set(), 2);
  sel = toggleSelected(sel, 3);
  assert.deepEqual([...toggleSelected(sel, 3)], [2]);
  assert.deepEqual([...toggleAll(sel, tasks)].sort(), [1, 2, 3]);
  assert.deepEqual([...toggleAll(new Set([1, 2, 3]), tasks)], []);
  assert.deepEqual([...pruneSelected(new Set([2, 9]), tasks)], [2]);
  assert.deepEqual(bulkBody("complete", tasks, sel), {
    action: "complete", items: [{ id: 2, expected_updated_at: "v2" }, { id: 3, expected_updated_at: "v3" }],
  });
  assert.throws(() => bulkBody("archive", tasks, new Set()), /aspoň jeden/);
  const many = Array.from({ length: BULK_MAX + 5 }, (_, i) => ({ ...task, id: i + 1 }));
  assert.equal(toggleAll(new Set(), many).size, BULK_MAX);
  assert.throws(() => bulkBody("archive", many, new Set(many.map((t) => t.id))), /nejvýš 100/);
  const s = bulkSummary({
    ok: false, action: "complete", counts: { done: 3, already: 1, failed: 2 },
    results: [
      { id: 4, result: "failed", title: "Zavolat", error: "Úkol se mezitím změnil – načti ho znovu." },
      { id: 9, result: "failed", title: null, error: "Úkol neexistuje." },
    ],
  });
  assert.equal(s.tone, "warning");
  assert.equal(s.text, "Dokončeno 3 úkoly · 1 už byl hotový · 2 se nepovedly");
  assert.deepEqual(s.failures, ["Zavolat: Úkol se mezitím změnil – načti ho znovu.", "Úkol #9: Úkol neexistuje."]);
  const ok = bulkSummary({ ok: true, action: "archive", counts: { done: 5, already: 2, failed: 0 }, results: [] });
  assert.deepEqual([ok.tone, ok.text], ["success", "Archivováno 5 úkolů · 2 už byly archivované"]);
});

// MRK-263: řazení podle naléhavosti
test("tasksUrl/sortableView/urgencyBadge: řazení jen u otevřených pohledů, odznak jen v režimu naléhavosti", () => {
  assert.equal(tasksUrl("today", "urgency"), "/tasks?view=today&sort=urgency");
  assert.equal(tasksUrl("today", "due"), "/tasks?view=today");
  assert.equal(tasksUrl("done", "urgency"), "/tasks?view=done", "Hotovo se neřadí podle naléhavosti");
  assert.deepEqual(["today", "upcoming", "done", "archived"].map(sortableView), [true, true, false, false]);
  const overdue = { ...task, urgency: { key: "overdue", rank: 0, label: "po termínu" } };
  assert.deepEqual(urgencyBadge(overdue, "urgency"), { label: "po termínu", tone: "danger" });
  assert.equal(urgencyBadge(overdue, "due"), null);
  assert.equal(urgencyBadge({ ...task, urgency: null }, "urgency"), null, "hotový úkol bez doporučení");
  assert.equal(urgencyBadge({ ...task }, "urgency"), null, "starší backend bez pole");
});
