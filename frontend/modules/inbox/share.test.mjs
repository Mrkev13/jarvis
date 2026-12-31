// MRK-236: sdílení do Inboxu – bezpečné URL, skládání textu bez opakování, limity, idempotence klíče, manifest.
import assert from "node:assert/strict";
import { test } from "node:test";

import { composeShared, MAX_TEXT, safeGet, safeSet, safeUrl, savedSlot, shareKey } from "./share.ts";
import manifest from "../../app/manifest.ts";

test("safeUrl: jen http(s), bez přihlašovacích údajů a obřích adres", () => {
  assert.equal(safeUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(safeUrl("  http://example.com  "), "http://example.com/");
  for (const bad of ["javascript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd", "ftp://x.cz",
    "https://user:pw@example.com/", "nesmysl", "", null, `https://x.cz/${"a".repeat(1100)}`]) {
    assert.equal(safeUrl(bad), null, String(bad).slice(0, 40));
  }
});

test("compose: název + text + odkaz, každý jen jednou (Android dává odkaz do textu)", () => {
  assert.deepEqual(composeShared({ title: "Článek", text: "Zajímavé", url: "https://x.cz/a" }),
    { text: "Článek\nZajímavé\nhttps://x.cz/a", url: "https://x.cz/a", warnings: [], empty: false });
  const android = composeShared({ title: "Článek", text: "Článek https://x.cz/a" });
  assert.equal(android.text, "Článek https://x.cz/a");
  assert.equal(android.url, "https://x.cz/a");
  assert.equal(composeShared({ url: "https://x.cz/a", text: "https://x.cz/a" }).text, "https://x.cz/a");
  assert.equal(composeShared({ title: "https://x.cz/a", url: "https://x.cz/a" }).text, "https://x.cz/a");
});

test("compose: nebezpečný odkaz zahodí s varováním, řídicí znaky pryč, limit 2000", () => {
  const evil = composeShared({ text: "klikni", url: "javascript:alert(1)" });
  assert.deepEqual([evil.text, evil.url], ["klikni", null]);
  assert.match(evil.warnings[0], /http\(s\)/);
  assert.equal(composeShared({ text: "a\u0000b\u202Ec\r\nd" }).text, "abc\nd");
  const long = composeShared({ text: "x".repeat(5000) });
  assert.equal(long.text.length, MAX_TEXT);
  assert.match(long.warnings[0], /zkrácený/);
  assert.equal(composeShared({}).empty, true);
  assert.equal(composeShared({ text: " a " }).empty, true);
});

test("shareKey: stejná query = tentýž klíč (obnovení), jiná query = nový", () => {
  const store = new Map();
  const s = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  let n = 0;
  const rand = () => `0000000${++n}-aaaa-bbbb-cccc-dddddddddddd`;
  const a = shareKey(s, "text=ahoj", rand);
  assert.equal(shareKey(s, "text=ahoj", rand), a);
  assert.notEqual(shareKey(s, "text=jinak", rand), a);
  assert.match(a, /^share-[A-Za-z0-9-]{8,58}$/);
  assert.ok(a.length <= 64, "server přijme klíč nejvýš 64 znaků");
  store.set("inbox-share:x", "<script>");
  assert.notEqual(shareKey(s, "x", rand), "<script>", "podvržený klíč se nepoužije");
  assert.equal(savedSlot("q"), "inbox-share-saved:q");
});

test("manifest: share target GET na /inbox/share (bez souborů)", () => {
  const m = manifest();
  assert.deepEqual(m.share_target, { action: "/inbox/share", method: "GET", params: { title: "title", text: "text", url: "url" } });
});

test("shareKey: nedostupný nebo plný storage nevyhodí a klíč zůstane stabilní (review #285)", () => {
  const broken = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw Object.assign(new Error("quota"), { name: "QuotaExceededError" }); },
  };
  let n = 0;
  const rand = () => `abcdef12-0000-0000-0000-00000000000${n++}`;
  const a = shareKey(broken, "text=plno", rand);
  assert.match(a, /^share-/);
  assert.equal(shareKey(broken, "text=plno", rand), a, "opakované Uložit = tentýž klíč (idempotence)");
  assert.equal(safeGet(broken, "x"), null);
  assert.doesNotThrow(() => safeSet(broken, "x", "1"));
});
