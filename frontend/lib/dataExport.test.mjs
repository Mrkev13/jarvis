// MRK-241: Export osobních dat – cesta, tělo, období, název souboru, chyby.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  datasetSummary, exportBody, exportChoices, exportErrorMessage, exportPath, filenameFromDisposition, periodError,
} from "./dataExport.ts";

test("finance goes only to the separate authorized endpoint", () => {
  assert.equal(exportPath("finance"), "/exports/finance/authorized");
  assert.equal(exportPath("school"), "/exports/school");
  assert.equal(exportPath("a/b"), "/exports/a%2Fb");
});

test("body carries pin only for finance and skips empty dates", () => {
  assert.deepEqual(exportBody("school", "csv", "", "", "1234"), { format: "csv" });
  assert.deepEqual(exportBody("school", "json", "2027-01-01", "2027-01-31"),
    { format: "json", date_from: "2027-01-01", date_to: "2027-01-31" });
  assert.deepEqual(exportBody("finance", "json", "", "2027-01-31", "1234"),
    { format: "json", date_to: "2027-01-31", pin: "1234" });
});

test("period validation", () => {
  assert.equal(periodError("", "", 3700), null);
  assert.equal(periodError("2027-01-01", "2027-01-01", 3700), null);
  assert.match(periodError("2027-02-01", "2027-01-01", 3700), /po jeho konci/);
  assert.match(periodError("2027-01-01", "2027-01-03", 2), /nejvýš 2 dní/);
  assert.match(periodError("1.1.2027", "", 3700), /RRRR-MM-DD/);
});

test("filename from content-disposition is sanitized", () => {
  assert.equal(filenameFromDisposition('attachment; filename="standa-hub-school-20270101.zip"', "x.zip"),
    "standa-hub-school-20270101.zip");
  assert.equal(filenameFromDisposition('attachment; filename="../../etc/passwd"', "x.zip"), "x.zip");
  assert.equal(filenameFromDisposition(null, "x.json"), "x.json");
});

test("error messages prefer known codes", () => {
  assert.equal(exportErrorMessage(403, { error: "invalid_pin", message: "Nesprávný PIN." }), "Nesprávný PIN.");
  assert.match(exportErrorMessage(413, { error: "too_large" }), /zkrať období/);
  assert.equal(exportErrorMessage(400, { error: "x", message: "Server říká" }), "Server říká");
  assert.match(exportErrorMessage(401, null), /Přihlášení/);
  assert.match(exportErrorMessage(500, "html"), /HTTP 500/);
});

test("choices and summary", () => {
  const school = { id: "school", label: "Škola", datasets: [{ key: "a", label: "Úkoly", period_field: "due_date", columns: [] },
    { key: "e", label: "Zkoušky", period_field: null, columns: [] }] };
  const finance = { id: "finance", label: "Finance", datasets: [{ key: "t", label: "Transakce", period_field: "booked_on", columns: [] }] };
  const catalog = { schema_version: 1, formats: ["json", "csv"], limits: { max_rows: 1, max_seconds: 1, max_period_days: 1 },
    modules: [school], finance };
  assert.deepEqual(exportChoices(catalog).map((m) => m.id), ["school", "finance"]);
  assert.deepEqual(exportChoices({ ...catalog, finance: null }).map((m) => m.id), ["school"]);
  assert.deepEqual(exportChoices(null), []);
  assert.equal(datasetSummary(school), "Úkoly, Zkoušky · 2 tabulky");
  assert.equal(datasetSummary(finance), "Transakce · 1 tabulka");
  assert.equal(datasetSummary(null), "");
});
