// MRK-34: Life Admin – částky v haléřích, formuláře, texty řádků a manifest (registr bez centrálních úprav).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canMarkCharged, dateCz, daysLabel, documentBody, documentForm, documentMeta, emptyDocumentForm, emptySubscriptionForm,
  minorToInput, parseAmountMinor, subscriptionBody, subscriptionForm, subscriptionMeta,
} from "./lib.ts";
import { LIFE_ADMIN_UI } from "./manifest.ts";
import { MODULES, MODULE_UI } from "../../lib/modules.ts";
import { NAV_PAGES } from "../../lib/navigation.ts";
import { areaMeta } from "../../lib/areas.ts";

const sub = {
  id: 3, name: "Spotify", amount_minor: 19900, currency: "CZK", amount_label: "199 Kč", interval: "monthly",
  interval_label: "měsíčně", next_charge: "2027-01-03", days_until: 3, category: "Zábava", cancel_by: null, note: null,
  active: true, monthly_minor: 19900,
};
const doc = {
  id: 5, name: "Občanka", kind: "id_card", kind_label: "Občanský průkaz", expires_on: "2027-01-20", days_until: 21,
  remind_days: 30, state: "soon", note: null, active: true,
};

test("amount: koruny i haléře → celé číslo haléřů, nikdy float", () => {
  assert.equal(parseAmountMinor("199"), 19900);
  assert.equal(parseAmountMinor("199,5"), 19950);
  assert.equal(parseAmountMinor(" 1 299.90 "), 129990);
  assert.equal(parseAmountMinor("0,07"), 7);
  assert.throws(() => parseAmountMinor(""), /Doplň/);
  assert.throws(() => parseAmountMinor("12,345"), /haléře/);
  assert.throws(() => parseAmountMinor("-5"), /číslo/);
  assert.equal(minorToInput(19900), "199");
  assert.equal(minorToInput(19950), "199,50");
  assert.equal(minorToInput(7), "0,07");
});

test("subscription body: povinné název, částka a den platby; prázdné nepovinné se neposílají", () => {
  assert.throws(() => subscriptionBody(emptySubscriptionForm()), /název/);
  assert.throws(() => subscriptionBody({ ...emptySubscriptionForm(), name: "X", amount: "10" }), /platby/);
  assert.deepEqual(
    subscriptionBody({ ...emptySubscriptionForm(), name: "  Netflix  HD ", amount: "289", nextCharge: "2027-01-15" }),
    { name: "Netflix HD", amount_minor: 28900, currency: "CZK", interval: "monthly", next_charge: "2027-01-15" },
  );
  assert.deepEqual(
    subscriptionBody({ ...emptySubscriptionForm(), name: "Doména", amount: "9,99", currency: "EUR", interval: "yearly", nextCharge: "2027-05-01", category: " Web ", cancelBy: "2027-04-01" }),
    { name: "Doména", amount_minor: 999, currency: "EUR", interval: "yearly", next_charge: "2027-05-01", category: "Web", cancel_by: "2027-04-01" },
  );
  assert.deepEqual(subscriptionBody(subscriptionForm(sub)), { name: "Spotify", amount_minor: 19900, currency: "CZK", interval: "monthly", next_charge: "2027-01-03", category: "Zábava" });
});

test("document body: konec platnosti povinný, připomenutí 0–365 dní (prázdné = 30)", () => {
  assert.throws(() => documentBody(emptyDocumentForm()), /název/);
  assert.throws(() => documentBody({ ...emptyDocumentForm(), name: "Pas" }), /platnosti/);
  assert.deepEqual(documentBody({ ...emptyDocumentForm(), name: "Pas", kind: "passport", expiresOn: "2030-02-01", remindDays: "" }),
    { name: "Pas", kind: "passport", expires_on: "2030-02-01", remind_days: 30 });
  assert.throws(() => documentBody({ ...emptyDocumentForm(), name: "Pas", expiresOn: "2030-02-01", remindDays: "400" }), /0–365/);
  assert.throws(() => documentBody({ ...emptyDocumentForm(), name: "Pas", expiresOn: "2030-02-01", remindDays: "1,5" }), /0–365/);
  assert.deepEqual(documentBody(documentForm(doc)), { name: "Občanka", kind: "id_card", expires_on: "2027-01-20", remind_days: 30 });
});

test("texty: dny česky, datum bez ISO, částka jen ze serveru", () => {
  assert.deepEqual([0, 1, 3, 5, 12, -1, -3].map(daysLabel), ["dnes", "zítra", "za 3 dny", "za 5 dní", "za 12 dní", "před 1 dnem", "před 3 dny"]);
  assert.equal(dateCz("2027-01-03"), "3. 1. 2027");
  assert.equal(subscriptionMeta(sub), "199 Kč měsíčně · platba za 3 dny (3. 1. 2027)");
  assert.equal(subscriptionMeta({ ...sub, cancel_by: "2027-02-01" }), "199 Kč měsíčně · platba za 3 dny (3. 1. 2027) · zrušit do 1. 2. 2027");
  assert.equal(documentMeta(doc), "Občanský průkaz · platí do 20. 1. 2027 (za 21 dní)");
  assert.equal(documentMeta({ ...doc, days_until: -2, state: "expired" }), "Občanský průkaz · platnost skončila před 2 dny (20. 1. 2027)");
});

test("„Zaplaceno“ jen u platby na řadě (do 7 dní nebo po termínu)", () => {
  assert.equal(canMarkCharged(sub), true);
  assert.equal(canMarkCharged({ ...sub, days_until: -4 }), true);
  assert.equal(canMarkCharged({ ...sub, days_until: 8 }), false);
  assert.equal(canMarkCharged({ ...sub, active: false }), false);
});

test("manifest: modul v registru, stránka v menu Další, oblast a akce z Dnes", () => {
  const m = MODULES.find((x) => x.id === "life_admin");
  assert.ok(m?.implemented && m.defaultEnabled);
  assert.equal(MODULE_UI.life_admin, LIFE_ADMIN_UI);
  assert.ok(NAV_PAGES.some((p) => p.href === "/life-admin"));
  assert.equal(areaMeta("life_admin").label, "Předplatné a doklady");
  const action = LIFE_ADMIN_UI.todayActions?.life_subscription?.complete;
  assert.equal(action?.path, "/life-admin/subscriptions/{id}/charged?source=today&expected_next={date}");
});
