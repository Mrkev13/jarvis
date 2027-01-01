// MRK-252: 3D tisk – formuláře, filtr → URL, texty řádků a manifest (registr bez centrálních úprav).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  attemptBody, attemptForm, attemptMeta, checkFile, czk, emptyAttemptForm, emptyFilter, emptyModelForm, emptyText,
  fileSize, filterActive, formatDay, minutesLabel, modelBody, modelForm, modelMeta, modelsUrl, statusTone, targetModelId,
} from "./lib.ts";
import { PRINTING_UI } from "./manifest.ts";
import { MODULES, MODULE_UI } from "../../lib/modules.ts";

const summary = { attempts: 3, success: 2, failed: 1, success_pct: 67, printed_pieces: 4, actual_minutes: 210,
  cost_czk: "20.40", last_on: "2027-01-11", last_status: "success" };
const model = { id: 5, name: "Držák", source_url: "https://example.com/m", material: "PETG", note: "na stůl",
  status: "ready", status_label: "připraveno k tisku", archived: false,
  file: { name: "drzak.stl", type: "stl", size: 1_572_864, href: "/printing/models/5/file" }, summary, version: "v1" };
const attempt = { id: 9, model_id: 5, printed_on: "2027-01-11", material: "PETG", quantity: 2, estimated_minutes: 90,
  actual_minutes: null, estimated_label: "1 h 30 min", actual_label: null, status: "planned", status_label: "naplánováno",
  finished: false, result_note: null, cost_czk: "12.40", version: "a1" };

test("model: povinný název, jen http(s) odkaz, verze při úpravě", () => {
  assert.throws(() => modelBody(emptyModelForm()), /Doplň název/);
  assert.throws(() => modelBody({ ...emptyModelForm(), name: "x", sourceUrl: "javascript:alert(1)" }), /http/);
  assert.deepEqual(modelBody({ ...emptyModelForm(), name: "  Držák   v2 ", material: " PLA " }),
    { name: "Držák v2", source_url: null, material: "PLA", note: null, status: "idea" });
  const edited = modelBody(modelForm(model), model.version);
  assert.equal(edited.expected_updated_at, "v1");
  assert.equal(edited.source_url, "https://example.com/m");
});

test("pokus: den, kusy, doba v minutách nebo h:mm, náklad s čárkou", () => {
  const f = emptyAttemptForm("2027-01-12");
  assert.deepEqual(attemptBody({ ...f, estimated: "1:30", actual: "95", cost: "12,5", status: "success" }), {
    printed_on: "2027-01-12", material: null, quantity: 1, estimated_minutes: 90, actual_minutes: 95, status: "success",
    result_note: null, cost_czk: "12.5" });
  assert.throws(() => attemptBody({ ...f, quantity: "0" }), /aspoň 1/);
  assert.throws(() => attemptBody({ ...f, estimated: "1,5" }), /Odhad/);
  assert.throws(() => attemptBody({ ...f, cost: "-3" }), /Náklad/);
  assert.throws(() => attemptBody({ ...f, printedOn: "" }), /den tisku/);
  const edited = attemptBody(attemptForm(attempt), attempt.version);
  assert.deepEqual([edited.quantity, edited.estimated_minutes, edited.cost_czk, edited.expected_updated_at], [2, 90, "12.40", "a1"]);
});

test("filtr → URL jen s vyplněnými parametry", () => {
  assert.equal(modelsUrl("active", emptyFilter()), "/printing/models?view=active");
  assert.equal(modelsUrl("archived", { status: "ready", material: " PLA ", q: "držák", hasFile: "no" }),
    "/printing/models?view=archived&status=ready&material=PLA&q=dr%C5%BE%C3%A1k&has_file=false");
  assert.equal(filterActive(emptyFilter()), false);
  assert.equal(filterActive({ ...emptyFilter(), hasFile: "yes" }), true);
  assert.equal(emptyText("active", true), "Filtru neodpovídá žádný model.");
});

test("texty řádků a pomocníci", () => {
  assert.equal(modelMeta(model), "PETG · 3 pokusy · úspěšnost 67 % · naposledy 11. 1. 2027 · STL 1,5 MB");
  assert.equal(modelMeta({ ...model, file: null, material: null, summary: { ...summary, attempts: 0 } }), "zatím bez tisku");
  assert.equal(attemptMeta(attempt), "2 ks · odhad 1 h 30 min · PETG");
  assert.equal(attemptMeta({ ...attempt, actual_label: "2 h" }), "2 ks · trvalo 2 h · PETG");
  assert.equal(formatDay("2027-01-05"), "5. 1. 2027");
  assert.deepEqual([fileSize(900), fileSize(2048), minutesLabel(125), minutesLabel(null), czk("7.50")],
    ["900 B", "2 kB", "2 h 5 min", null, "7,50 Kč"]);
  assert.deepEqual(["success", "failed", "printing", "idea"].map(statusTone), ["success", "danger", "warning", "neutral"]);
  assert.deepEqual([targetModelId("7"), targetModelId("0"), targetModelId("x"), targetModelId(null)], [7, null, null, null]);
});

test("soubor: jen STL / 3MF / OBJ a limit velikosti (server ověří obsah znovu)", () => {
  assert.equal(checkFile({ name: "a.STL", size: 10 }, 50), null);
  assert.match(checkFile({ name: "a.exe", size: 10 }, 50), /STL, 3MF nebo OBJ/);
  assert.match(checkFile({ name: "a.3mf", size: 51 * 1024 * 1024 }, 50), /50 MB/);
  assert.match(checkFile({ name: "a.obj", size: 0 }, 50), /prázdný/);
});

test("manifest: modul je v registru, výchozí vypnutý, bez AI", () => {
  const def = MODULES.find((m) => m.id === "printing");
  assert.equal(def.defaultEnabled, false);
  assert.deepEqual(def.capabilities, ["nav", "search"]);
  assert.equal(MODULE_UI.printing, PRINTING_UI);
  assert.equal(PRINTING_UI.nav.group, "more");
});
