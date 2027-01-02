// MRK-235: Inbox – tělo uložení, převod (předvyplnění z návrhu), texty řádků a manifest.
import assert from "node:assert/strict";
import { test } from "node:test";

import { captureBody, convertBody, convertForm, emptyText, itemMeta, newClientKey, suggestionLabel, targetItemId } from "./lib.ts";
import { createModuleAccess } from "../../lib/modules.ts";
import { INBOX_UI } from "./manifest.ts";
import { MODULES, MODULE_UI } from "../../lib/modules.ts";
import { NAV_PAGES } from "../../lib/navigation.ts";

const item = {
  id: 3, text: "Koupit nový monitor\nhttps://x.cz/m", url: "https://x.cz/m", source: "quick_add", status: "new",
  result_type: null, result_id: null, result: null, created_at: "2027-01-10T08:00:00Z", processed_at: null,
  version: "2027-01-10T08:00:00", suggestion: { target: "personal_task", label: "Úkol", title: "Koupit nový monitor" },
};

test("uložení: text oříznutý, délka hlídaná, klíč idempotence povinně v těle", () => {
  assert.deepEqual(captureBody("  nápad ", "manual", "inbox-k"), { text: "nápad", source: "manual", client_key: "inbox-k" });
  assert.throws(() => captureBody(" x ", "manual", "k"), /pár znaků/);
  assert.throws(() => captureBody("x".repeat(2001), "manual", "k"), /moc dlouhý/);
  const key = newClientKey(() => "1234abcd-ef56-7890-abcd-ef1234567890");
  assert.match(key, /^inbox-[A-Za-z0-9-]{8,58}$/);
  assert.ok(key.length <= 64);
});

test("převod: předvyplnění z návrhu, připomínka potřebuje čas, verze jde do těla", () => {
  const form = convertForm(item);
  assert.deepEqual(form, { target: "personal_task", title: "Koupit nový monitor", dueOn: "", dueLocal: "" });
  assert.deepEqual(convertBody({ ...form, dueOn: "2027-01-12" }, item.version),
    { target: "personal_task", title: "Koupit nový monitor", expected_updated_at: item.version, due_on: "2027-01-12" });
  const rem = convertForm({ ...item, suggestion: { target: "reminder", label: "Připomínka", title: "Zavolat", due_local: "2027-01-11T17:00" } });
  assert.deepEqual(rem, { target: "reminder", title: "Zavolat", dueOn: "", dueLocal: "2027-01-11T17:00" });
  assert.throws(() => convertBody({ ...rem, dueLocal: "" }, "v"), /kdy připomenout/);
  assert.throws(() => convertBody({ ...form, title: "  " }, "v"), /Doplň název/);
  const fromQuick = convertForm({ ...item, suggestion: { target: "quick_add", label: "Rychlé přidání", kind: "finance" } });
  assert.equal(fromQuick.title, "Koupit nový monitor", "bez návrhu úkolu = první řádek textu");
});

test("řádek: zdroj, výsledek s odkazem, ručně vyřízené a smazaný výsledek", () => {
  assert.equal(itemMeta(item), "přidáno 10. 1. 2027 · Rychlé přidání");
  const done = { ...item, source: "manual", status: "processed",
    result: { type: "personal_task", id: 9, title: "Koupit monitor", href: "/tasks?task=9", exists: true } };
  assert.equal(itemMeta(done), "přidáno 10. 1. 2027 · → Úkol: Koupit monitor");
  assert.equal(itemMeta({ ...done, result: null }), "přidáno 10. 1. 2027 · vyřízeno ručně");
  assert.equal(itemMeta({ ...done, result: { ...done.result, title: null, exists: false } }),
    "přidáno 10. 1. 2027 · → Úkol (už neexistuje)");
  assert.equal(suggestionLabel(item.suggestion), "Návrh: Úkol");
  assert.equal(suggestionLabel({ target: "quick_add", label: "x", kind: "work" }), "Návrh: zařadit přes Rychlé přidání");
  assert.equal(suggestionLabel(undefined), null);
  assert.match(emptyText("new"), /Inbox je prázdný/);
});

test("manifest: registr bez centrálních úprav, navigace ve skupině Další", () => {
  assert.equal(MODULE_UI.inbox, INBOX_UI);
  assert.deepEqual(MODULES.find((m) => m.id === "inbox")?.routes, ["/inbox"]);
  const page = NAV_PAGES.find((p) => p.href === "/inbox");
  assert.equal(page?.group, "more");
});

test("Codex P2 (#284): připomínka je jádro – převod na ni jde i při vypnutých Úkolech", () => {
  const item = { id: 1, text: "Zavolat\nvíc", url: null, source: "manual", status: "new", suggestion: null, version: "v" };
  assert.equal(createModuleAccess({}).isAvailable("reminders"), false, "reminders není přepínatelný modul – nesmí se ptát přes access");
  assert.equal(convertForm(item).target, "personal_task");
  assert.deepEqual(convertForm(item, false), { target: "reminder", title: "Zavolat", dueOn: "", dueLocal: "" });
});

test("Codex P2 (#284): cílový odkaz ?item= → id", () => {
  assert.equal(targetItemId("12"), 12);
  for (const bad of [null, "", "0", "-3", "x", "1.5", "1234567890"]) assert.equal(targetItemId(bad), null);
});
