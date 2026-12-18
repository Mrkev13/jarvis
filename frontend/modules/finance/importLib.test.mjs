// MRK-64: Finance import – chyby z allowlistu, popisky, stavový automat a upload (syrové tělo, bez hodnot).
import test from "node:test";
import assert from "node:assert/strict";

import {
  INITIAL_STATE,
  cancelImport,
  commitImport,
  confirmLabel,
  dateRangeLabel,
  fileProblem,
  formatLabel,
  importErrorMessage,
  importReducer,
  importableAccounts,
  isTerminal,
  issueText,
  resultSummary,
  uploadStatement,
} from "./importLib.ts";

const counts = (over = {}) => ({ new: 0, duplicate: 0, changed: 0, pending_skipped: 0, invalid: 0, possible_duplicate: 0, ...over });
const preview = (over = {}) => ({
  preview_token: "7-0123456789abcdef", import_id: 7, account_id: 2, status: "previewed", already_imported: false,
  adapter: "mbank_gpc", adapter_version: "1", date_from: "2026-10-01", date_to: "2026-10-31",
  counts: counts({ new: 3 }), issues: [], issues_total: 0, expires_at: null, ...over,
});

test("error messages only from the allowlist, never the server text", () => {
  assert.match(importErrorMessage("unknown_format"), /nepodařilo rozpoznat/);
  assert.match(importErrorMessage("already_imported"), /už je importovaný/);
  assert.match(importErrorMessage("invalid_rows_need_consent"), /přeskočit/);
  const generic = importErrorMessage("x");
  assert.equal(importErrorMessage("<script>"), generic);
  assert.equal(importErrorMessage({ category: "unknown_format" }), generic);
  assert.equal(importErrorMessage("toString"), generic, "žádné vlastnosti z prototypu");
});

test("issues show row, category and column, no values", () => {
  assert.equal(issueText({ row: 12, code: "amount_invalid", field: "amount" }), "Řádek 12: neplatná částka (částka)");
  assert.equal(issueText({ row: 3, code: "weird", field: "secret_col" }), "Řádek 3: neplatný řádek (jiný sloupec)");
  assert.equal(issueText({ row: 4, code: "date_invalid", field: null }), "Řádek 4: neplatné datum");
});

test("labels", () => {
  const formats = [{ id: "mbank_gpc", version: "1", label: "mBank – GPC (ABO)" }];
  assert.equal(formatLabel("mbank_gpc", "1", formats), "mBank – GPC (ABO), verze 1");
  assert.equal(formatLabel("other", "1", formats), "neznámý formát");
  assert.equal(dateRangeLabel("2026-10-01", "2026-10-31"), "1. 10. 2026 – 31. 10. 2026");
  assert.equal(dateRangeLabel("2026-10-01", "2026-10-01"), "1. 10. 2026");
  assert.equal(dateRangeLabel(null, null), "bez transakcí");
  assert.equal(confirmLabel(counts({ new: 1 })), "Importovat 1 nový");
  assert.equal(confirmLabel(counts({ new: 3, possible_duplicate: 2 })), "Importovat 5 nových");
  assert.equal(confirmLabel(counts({ changed: 2 })), "Uložit 2 opravy");
  assert.equal(confirmLabel(counts({ duplicate: 9 })), null, "nic nového");
  assert.equal(confirmLabel(counts({ new: 4, invalid: 2 })), "Importovat platné a přeskočit 2 neplatné");
  assert.equal(resultSummary(counts({ new: 4, duplicate: 1, invalid: 2 })), "Import hotový: nové 4, už zapsané 1, přeskočené neplatné 2.");
  assert.equal(fileProblem({ size: 0 }, 100), "Soubor je prázdný.");
  assert.match(fileProblem({ size: 3 * 1024 * 1024 }, 2 * 1024 * 1024), /nejvýš 2 MB/);
  assert.equal(fileProblem({ size: 10 }, null), null);
  const acc = (id, over = {}) => ({ id, name: `A${id}`, institution: null, kind: "current", currency: "CZK", masked_identifier: null, builtin: false, archived: false, ...over });
  assert.deepEqual(importableAccounts([acc(1, { builtin: true }), acc(2), acc(3, { archived: true })]).map((a) => a.id), [2]);
});

test("state machine: upload → preview → commit → done; invalid rows need explicit consent", () => {
  let s = importReducer(INITIAL_STATE, { type: "upload" });
  assert.equal(s.step, "uploading");
  s = importReducer(s, { type: "previewed", preview: preview({ counts: counts({ new: 2, invalid: 1 }) }) });
  assert.equal(s.step, "preview");
  assert.equal(importReducer(s, { type: "commit" }), s, "bez souhlasu se nic nestane");
  s = importReducer(s, { type: "skip_invalid", value: true });
  s = importReducer(s, { type: "commit" });
  assert.equal(s.step, "committing");
  assert.equal(importReducer(s, { type: "failed", restart: false }).step, "preview", "síť: náhled platí dál");
  assert.equal(importReducer(s, { type: "failed", restart: true }).step, "pick", "vypršel: znovu výběr");
  s = importReducer(s, { type: "committed", result: preview() });
  assert.equal(s.step, "done");
  assert.equal(importReducer(s, { type: "reset" }).step, "pick");
});

test("state machine: already imported, cancel, failed upload", () => {
  const up = importReducer(INITIAL_STATE, { type: "upload" });
  assert.equal(importReducer(up, { type: "previewed", preview: preview({ already_imported: true, status: "committed" }) }).step, "already");
  assert.equal(importReducer(up, { type: "failed", restart: false }).step, "pick");
  const p = importReducer(up, { type: "previewed", preview: preview() });
  assert.equal(importReducer(p, { type: "cancel" }).step, "cancelling");
  assert.equal(importReducer(INITIAL_STATE, { type: "commit" }), INITIAL_STATE);
  assert.ok(isTerminal("preview_expired") && !isTerminal("network") && !isTerminal(null));
});

test("upload sends the raw file without a filename; errors map to safe text", async () => {
  const calls = [];
  const ok = async (path, init) => {
    calls.push({ path, init });
    return new Response(JSON.stringify(preview()), { status: 200 });
  };
  const file = new Blob(["synthetic"], { type: "" });
  const out = await uploadStatement(file, 2, ok);
  assert.equal(out.ok, true);
  assert.equal(calls[0].path, "/finance/imports/preview?account_id=2");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/octet-stream");
  assert.equal(calls[0].init.body, file);

  const fail = (status, body) => async () => new Response(body, { status });
  let r = await uploadStatement(file, 2, fail(415, JSON.stringify({ detail: { category: "unknown_format" } })));
  assert.deepEqual([r.ok, r.category], [false, "unknown_format"]);
  r = await uploadStatement(file, 2, fail(413, "<html>proxy CANARY</html>"));
  assert.equal(r.category, "file_too_large");
  assert.doesNotMatch(r.message, /CANARY/);
  r = await uploadStatement(file, 2, async () => { throw new TypeError("offline"); });
  assert.equal(r.category, "network");

  const seen = [];
  const rec = async (path) => { seen.push(path); return new Response("{}", { status: 200 }); };
  await commitImport("7-abc", true, rec);
  await commitImport("7-abc", false, rec);
  await cancelImport("7-abc", rec);
  assert.deepEqual(seen, ["/finance/imports/7-abc/commit?skip_invalid=true", "/finance/imports/7-abc/commit", "/finance/imports/7-abc/cancel"]);
});

// regrese (review MRK-64): commit na serveru mohl proběhnout, i když odpověď nedorazila – nikdy „nic se nezapsalo“
test("commit with a lost or unreadable response is unverified, never 'nothing written'", async () => {
  const lost = async () => { throw new TypeError("Failed to fetch"); };
  const cases = [
    lost,
    async () => new Response("not json", { status: 200 }), // úspěch, ale tělo nejde přečíst
    async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }), // proxy bez kategorie
  ];
  for (const fetcher of cases) {
    const r = await commitImport("7-abc", false, fetcher);
    assert.deepEqual([r.ok, r.category], [false, "unverified"]);
    assert.match(r.message, /není ověřený/);
    assert.match(r.message, /historii/);
    assert.doesNotMatch(r.message, /Nic se nezapsalo/);
    assert.equal(isTerminal(r.category), false, "náhled zůstane, uživatel nejdřív ověří historii");
  }
  // backend řekl, že commit selhal a vrátil se → tam „nic se nezapsalo“ platí
  const failed = await commitImport("7-abc", false, async () =>
    new Response(JSON.stringify({ detail: { category: "commit_failed" } }), { status: 500 }));
  assert.equal(failed.category, "commit_failed");
  assert.match(failed.message, /Nic se nezapsalo/);
  // obecné hlášky bez kategorie nic netvrdí o zápisu
  assert.doesNotMatch(importErrorMessage(null), /nezapsalo/);
  assert.doesNotMatch(importErrorMessage("network"), /nezapsalo/);
  const up = await uploadStatement(new Blob(["x"]), 2, lost);
  assert.equal(up.category, "network", "nahrání náhledu nic nezapisuje – obyčejná síťová chyba");
});
