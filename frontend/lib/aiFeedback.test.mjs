// MRK-168: nahlášení špatné odpovědi – volání API, chyby jen z kategorií, soubor scénáře, souhrn rozhodnutí.
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyUpdate, feedbackError, fetchScenario, listPath, reportAnswer, scenarioFile, traceSummary, updateReport } from "./aiFeedback.ts";

test("report sends message id and trimmed note; errors map to safe text", async () => {
  const seen = [];
  const ok = async (path, init) => {
    seen.push({ path, init });
    return new Response(JSON.stringify({ id: 7, status: "new" }), { status: 201 });
  };
  const r = await reportAnswer(42, "  měl použít Aktivitu  ", ok);
  assert.equal(r.ok, true);
  assert.equal(seen[0].path, "/ai/feedback");
  assert.deepEqual(JSON.parse(seen[0].init.body), { message_id: 42, note: "měl použít Aktivitu" });
  await reportAnswer(42, "   ", ok);
  assert.deepEqual(JSON.parse(seen[1].init.body), { message_id: 42, note: null }, "prázdná poznámka = null");

  const fail = (status, body) => async () => new Response(body, { status });
  let e = await reportAnswer(42, "", fail(409, JSON.stringify({ detail: { category: "already_reported" } })));
  assert.deepEqual([e.ok, e.category], [false, "already_reported"]);
  assert.match(e.message, /už je nahlášená/);
  e = await reportAnswer(42, "", fail(500, "<html>CANARY</html>"));
  assert.doesNotMatch(e.message, /CANARY/);
  e = await reportAnswer(42, "", async () => { throw new TypeError("offline"); });
  assert.equal(e.category, "network");
  assert.equal(feedbackError("toString"), feedbackError("x"), "žádné vlastnosti z prototypu");
});

test("update and scenario paths", async () => {
  const seen = [];
  const rec = async (path, init) => { seen.push([path, init?.method ?? "GET", init?.body]); return new Response("{}", { status: 200 }); };
  await updateReport(3, { status: "test", expected_tools: ["get_recent_activity"] }, rec);
  await fetchScenario(3, rec);
  assert.deepEqual(seen, [
    ["/ai/feedback/3", "PATCH", JSON.stringify({ status: "test", expected_tools: ["get_recent_activity"] })],
    ["/ai/feedback/3/scenario", "GET", undefined],
  ]);
});

test("scenario file is named after its id and safe", () => {
  assert.equal(scenarioFile({ id: "feedback-12", v: 1 }).name, "feedback-12.json");
  assert.equal(scenarioFile({ id: "../etc/passwd" }).name, "scenario.json");
  assert.ok(scenarioFile({ id: "feedback-1" }).text.endsWith("}\n"));
});

test("trace summary is readable", () => {
  const rows = traceSummary({
    route: { reason: "areas", areas: ["goals", "school"], tools: ["get_goals", "get_school_exams"], write_intent: false },
    rounds: [["get_goals"]],
    pending: ["add_reminder"],
  });
  assert.deepEqual(rows, [
    "Router: areas · oblasti: goals, school",
    "Nabídnuté nástroje (2): get_goals, get_school_exams",
    "Zavolané: 1. kolo: get_goals",
    "Navržené akce: add_reminder",
  ]);
  assert.match(traceSummary(null)[0], /chybí/);
  assert.match(traceSummary({ path: "planner" })[0], /Planner/);
});

test("overview loads one status from the server and keeps global counts on update", () => {
  assert.equal(listPath("new"), "/ai/feedback?status=new");
  const list = {
    reports: [{ id: 1, status: "new" }, { id: 2, status: "new" }],
    counts: { new: 2, test: 0, resolved: 205 },
    tools: [],
  };
  const moved = applyUpdate(list, "new", { id: 1, status: "resolved" });
  assert.deepEqual(moved.reports.map((r) => r.id), [2], "změněný stav zmizí z výpisu");
  assert.deepEqual(moved.counts, { new: 1, test: 0, resolved: 206 }, "počty z serveru se jen posunou");
  const same = applyUpdate(list, "new", { id: 2, status: "new", note: "x" });
  assert.equal(same.reports[1].note, "x");
  assert.deepEqual(same.counts, list.counts);
});
