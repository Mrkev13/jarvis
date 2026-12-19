// MRK-65: čisté funkce transakcí, kategorií a pravidel Financí.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EMPTY_FILTERS,
  EMPTY_RULE,
  activeFilterCount,
  categoryOptions,
  fallbackText,
  filtersFromSearch,
  formatMinor,
  ledgerQuery,
  minorToInput,
  originText,
  parseMinor,
  ruleBody,
  ruleConstraints,
  ruleToForm,
} from "./ledgerLib.ts";

const NBSP = "\u00a0";

test("ledger query keeps only valid filters and adds the cursor", () => {
  assert.equal(ledgerQuery(EMPTY_FILTERS), "limit=50");
  const q = new URLSearchParams(
    ledgerQuery(
      { ...EMPTY_FILTERS, q: "  albert ", account: "3", category: "12", direction: "out", review: "uncategorized",
        from: "2026-10-01", to: "2026-10-31", importId: "7", showVoided: true },
      "abc",
      20,
    ),
  );
  assert.deepEqual(Object.fromEntries(q), {
    q: "albert", account_id: "3", category_id: "12", direction: "out", review: "uncategorized",
    date_from: "2026-10-01", date_to: "2026-10-31", import_id: "7", show_voided: "true", cursor: "abc", limit: "20",
  });
  const bad = new URLSearchParams(
    ledgerQuery({ ...EMPTY_FILTERS, account: "x", category: "0", direction: "up", review: "all", from: "1.10.2026" }),
  );
  assert.deepEqual([...bad.keys()], ["limit"], "neplatné hodnoty se neposílají");
  assert.equal(activeFilterCount({ ...EMPTY_FILTERS, q: "x", showVoided: true }), 2);
});

test("filters from the address: import link, review and transaction detail", () => {
  assert.deepEqual(filtersFromSearch("?import_id=12&review=possible_duplicate&transaction=5"), {
    filters: { ...EMPTY_FILTERS, importId: "12", review: "possible_duplicate" },
    transaction: 5,
  });
  assert.deepEqual(filtersFromSearch("?import_id=abc&review=all&transaction=-1"), { filters: EMPTY_FILTERS, transaction: null });
  // MRK-66: odkaz z přehledu (kategorie za měsíc)
  assert.deepEqual(filtersFromSearch("?category=3&direction=out&from=2026-10-01&to=2026-10-31").filters, {
    ...EMPTY_FILTERS, category: "3", direction: "out", from: "2026-10-01", to: "2026-10-31",
  });
  assert.deepEqual(filtersFromSearch("?category=x&direction=up&from=1.10.&to=").filters, EMPTY_FILTERS);
});

test("money in haléře: formatting and parsing without floats in logic", () => {
  assert.equal(formatMinor(-12345, "CZK"), `−123,45${NBSP}Kč`);
  assert.equal(formatMinor(250000, "CZK", true), `+2${NBSP}500${NBSP}Kč`);
  assert.equal(formatMinor(-1230, "EUR", true), `−12,30${NBSP}EUR`);
  assert.equal(formatMinor(0, "CZK", true), `0${NBSP}Kč`);
  assert.equal(parseMinor("100"), 10000);
  assert.equal(parseMinor("99,9"), 9990);
  assert.equal(parseMinor("1 250,05"), 125005);
  assert.equal(parseMinor(""), null);
  assert.ok(Number.isNaN(parseMinor("1,234")));
  assert.ok(Number.isNaN(parseMinor("-5")));
  assert.equal(parseMinor("0,07"), 7);
  assert.equal(minorToInput(125005), "1250,05");
  assert.equal(minorToInput(10000), "100");
  assert.equal(minorToInput(null), "");
});

const CATS = [
  { id: 1, key: "income", name: "Příjmy", kind: "income", parent_id: null, builtin: true, archived: false },
  { id: 2, key: "salary", name: "Výplata", kind: "income", parent_id: 1, builtin: true, archived: false },
  { id: 3, key: "food", name: "Potraviny", kind: "expense", parent_id: null, builtin: true, archived: false },
  { id: 4, key: null, name: "Kavárny", kind: "expense", parent_id: null, builtin: false, archived: true },
];

test("category options: parents with children, archived only when selected", () => {
  assert.deepEqual(
    categoryOptions(CATS).map((o) => o.label),
    ["Potraviny", "Příjmy", "Příjmy › Výplata"],
  );
  assert.ok(categoryOptions(CATS, 4).some((o) => o.value === "4" && o.label === "Kavárny (archiv)"));
});

test("category origin texts", () => {
  const rule = { id: 9, description: "Albert = potraviny", rule_label: "Obchodník obsahuje", archived: false };
  assert.equal(originText({ kind: "rule", rule, system: null }), "Pravidlo #9 – Albert = potraviny");
  assert.equal(
    originText({ kind: "rule", rule: { ...rule, description: null, archived: true }, system: null }),
    "Pravidlo #9 – Obchodník obsahuje (archivované)",
  );
  assert.equal(originText({ kind: "manual", rule: null, system: null }), "Ruční volba");
  assert.match(originText({ kind: "none", rule: null, system: null }), /Nezařazeno/);
  assert.equal(
    fallbackText({ kind: "manual", rule, system: { category_id: 3, category_name: "Potraviny" } }),
    "Bez ruční volby: Potraviny (pravidlo #9)",
  );
  assert.equal(fallbackText({ kind: "rule", rule, system: null }), null);
});

test("rule form: validation, body and editing a counterparty-account rule", () => {
  let out = ruleBody(EMPTY_RULE, null);
  assert.equal(out.body, null);
  assert.ok(out.errors.pattern && out.errors.category_id);
  out = ruleBody({ ...EMPTY_RULE, pattern: " Albert ", category_id: "3", amount_min: "100", amount_max: "99,9" }, null);
  assert.equal(out.errors.amount, "„Od“ je větší než „do“.");
  out = ruleBody({ ...EMPTY_RULE, rule_type: "vs", pattern: "12a", category_id: "3" }, null);
  assert.match(out.errors.pattern, /1–10 číslic/);
  out = ruleBody({ ...EMPTY_RULE, pattern: " Albert ", category_id: "3", priority: "5", direction: "out", amount_max: "500" }, null);
  assert.deepEqual(out.body, {
    rule_type: "merchant_contains", description: null, category_id: 3, priority: 5, direction: "out", account_id: null,
    amount_min_minor: null, amount_max_minor: 50000, pattern: "Albert",
  });
  const saved = {
    id: 4, rule_type: "counterparty_account", rule_label: "Účet protistrany", pattern: null, description: "Nájem",
    priority: 10, direction: null, amount_min_minor: 1000000, amount_max_minor: null, account_id: 2, category_id: 3,
    active: true, archived: false, specificity: 0,
  };
  const form = ruleToForm(saved);
  assert.equal(form.pattern, "", "číslo účtu se neukládá ani neukazuje");
  out = ruleBody(form, saved);
  assert.equal("pattern" in out.body, false, "prázdné číslo při úpravě = ponechat");
  assert.equal(out.body.amount_min_minor, 1000000);
  assert.equal(
    ruleConstraints(saved, [{ id: 2, name: "Běžný" }]),
    `od 10${NBSP}000${NBSP}Kč · účet Běžný`,
  );
});
