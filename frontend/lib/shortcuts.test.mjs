// MRK-271: klávesové zkratky – konflikty s psaním, prohlížečem a vypnutými moduly.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createModuleAccess, manifestFlags } from "./modules.ts";
import { availableGoShortcuts, isTypingTarget, resolveShortcut, SEQUENCE_TIMEOUT_MS, shortcutList } from "./shortcuts.ts";

const key = (k, mods = {}) => ({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
const all = createModuleAccess(manifestFlags());
const el = (tagName, attrs = {}) => ({ tagName, type: attrs.type, isContentEditable: Boolean(attrs.ce), getAttribute: (n) => attrs[n] ?? null });

test("g + písmeno naviguje, jen do časového limitu", () => {
  let r = resolveShortcut(key("g"), null, 1000, all);
  assert.equal(r.action, null);
  assert.equal(r.pending, 1000);
  r = resolveShortcut(key("t"), r.pending, 1500, all);
  assert.deepEqual(r.action, { type: "go", href: "/tasks" });
  assert.equal(r.pending, null);
  assert.equal(resolveShortcut(key("t"), 1000, 1000 + SEQUENCE_TIMEOUT_MS + 1, all).action, null, "po limitu nic");
  assert.equal(resolveShortcut(key("x"), 1000, 1100, all).action, null, "neznámé písmeno nic");
});

test("/ hledání, ? přehled", () => {
  assert.deepEqual(resolveShortcut(key("/"), null, 0, all).action, { type: "search" });
  assert.deepEqual(resolveShortcut(key("?", { shiftKey: true }), null, 0, all).action, { type: "help" });
});

test("modifikátory prohlížeče a opakování klávesy se nepřebírají", () => {
  for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    assert.equal(resolveShortcut(key("g", mods), null, 0, all).pending, null);
    assert.equal(resolveShortcut(key("t", mods), 0, 10, all).action, null, "Ctrl+T zůstává prohlížeči");
    assert.equal(resolveShortcut(key("/", mods), null, 0, all).action, null);
  }
  assert.equal(resolveShortcut(key("/", { repeat: true }), null, 0, all).action, null);
});

test("vypnutý modul nemá zkratku ani řádek v přehledu", () => {
  const off = createModuleAccess({ ...manifestFlags(), tasks: false });
  assert.equal(resolveShortcut(key("t"), 0, 10, off).action, null);
  assert.ok(!availableGoShortcuts(off).some((g) => g.href === "/tasks"));
  assert.ok(availableGoShortcuts(all).some((g) => g.href === "/tasks"));
  assert.ok(!shortcutList(off).some((r) => r.label.includes("Úkoly")));
  assert.ok(availableGoShortcuts(all).every((g) => g.href !== "/inbox" || all.allowsPath("/inbox")));
});

test("psaní do polí zkratky blokuje, tlačítka a odkazy ne", () => {
  assert.ok(isTypingTarget(el("INPUT", { type: "text" })));
  assert.ok(isTypingTarget(el("INPUT")));
  assert.ok(isTypingTarget(el("TEXTAREA")));
  assert.ok(isTypingTarget(el("SELECT")));
  assert.ok(isTypingTarget(el("DIV", { ce: true })));
  assert.ok(isTypingTarget(el("DIV", { role: "combobox" })));
  assert.ok(isTypingTarget(el("DIV", { role: "slider" })));
  assert.ok(!isTypingTarget(el("INPUT", { type: "checkbox" })));
  assert.ok(!isTypingTarget(el("BUTTON")));
  assert.ok(!isTypingTarget(el("A")));
  assert.ok(!isTypingTarget(null));
});
