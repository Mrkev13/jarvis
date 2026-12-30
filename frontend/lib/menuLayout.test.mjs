// MRK-228: vlastní menu – pořadí, skupiny, nové a vypnuté stránky.
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyMenuLayout, menuItems, moveItem, normalizeMenuLayout, parseStoredMenuLayout, setGroup, toMenuLayout } from "./menuLayout.ts";
import { createModuleAccess, MODULES } from "./modules.ts";
import { menuGroupsFor, menuPagesFor } from "./navigation.ts";

const ALL_ON = createModuleAccess(Object.fromEntries(MODULES.map((m) => [m.id, true])));
const PAGES = [
  { href: "/", label: "Řídicí centrum", area: null, keywords: [] },
  { href: "/a", label: "A", area: null, keywords: [] },
  { href: "/m", label: "M", area: null, keywords: [], group: "more" },
  { href: "/b", label: "B", area: null, keywords: [] },
  { href: "/n", label: "N", area: null, keywords: [], group: "more" },
  { href: "/settings", label: "Nastavení", area: null, keywords: [], group: "system" },
];
const hrefs = (pages) => pages.map((p) => p.href);
const layout = (...items) => ({ version: 1, items: items.map(([href, group]) => ({ href, group })) });

test("bez rozložení = výchozí menu", () => {
  assert.equal(applyMenuLayout(PAGES, null), PAGES);
  assert.equal(applyMenuLayout(PAGES, layout()), PAGES);
});

test("uložené pořadí a skupina; Řídicí centrum první, Nastavení poslední", () => {
  const out = applyMenuLayout(PAGES, layout(["/m", "main"], ["/b", "main"], ["/a", "more"], ["/settings", "main"], ["/", "more"]));
  assert.deepEqual(hrefs(out), ["/", "/m", "/b", "/a", "/n", "/settings"]);
  assert.equal(out.find((p) => p.href === "/m").group, undefined, "přesunuto do hlavního menu");
  assert.equal(out.find((p) => p.href === "/a").group, "more");
  assert.equal(out.find((p) => p.href === "/settings").group, "system", "Nastavení nejde přesunout");
});

test("nová stránka (není v rozložení) se doplní ve výchozí skupině, neznámá uložená se ignoruje", () => {
  const out = applyMenuLayout(PAGES, layout(["/b", "main"], ["/gone", "main"]));
  assert.deepEqual(hrefs(out), ["/", "/b", "/a", "/m", "/n", "/settings"]);
});

test("menuGroupsFor s rozložením: modul z Další je v hlavním menu, každá stránka právě jednou", () => {
  const groups = menuGroupsFor(ALL_ON, undefined, layout(["/wot", "main"], ["/school", "more"]));
  const byId = Object.fromEntries(groups.map((g) => [g.id, g.pages.map((p) => p.href)]));
  assert.ok(byId.main.includes("/wot") && !byId.more?.includes("/wot"));
  assert.ok(byId.more.includes("/school") && !byId.main.includes("/school"));
  const all = groups.flatMap((g) => g.pages.map((p) => p.href));
  assert.deepEqual([...all].sort(), menuPagesFor(ALL_ON).map((p) => p.href).sort());
});

test("editor: posun v rámci skupiny, na kraji nic", () => {
  const items = menuItems(PAGES, null);
  assert.deepEqual(items.map((x) => `${x.href}:${x.group}`), ["/a:main", "/m:more", "/b:main", "/n:more"]);
  assert.deepEqual(hrefs(moveItem(items, "/b", -1)), ["/b", "/m", "/a", "/n"]);
  assert.equal(moveItem(items, "/a", -1), items);
  assert.equal(moveItem(items, "/n", 1), items);
  assert.deepEqual(hrefs(moveItem(items, "/m", 1)), ["/a", "/n", "/b", "/m"]);
});

test("editor: přesun do hlavního menu na konec, do Další na začátek", () => {
  const items = menuItems(PAGES, null);
  const up = setGroup(items, "/n", "main");
  assert.deepEqual(up.map((x) => `${x.href}:${x.group}`), ["/a:main", "/m:more", "/b:main", "/n:main"]);
  const down = setGroup(items, "/a", "more");
  assert.deepEqual(down.filter((x) => x.group === "more").map((x) => x.href), ["/a", "/m", "/n"]);
  assert.equal(setGroup(items, "/a", "main"), items);
});

test("uložení: hlavní před Další, uložená místa skrytých stránek (vypnutý modul) zůstanou", () => {
  const previous = layout(["/off", "main"], ["/a", "main"]);
  const saved = toMenuLayout(setGroup(menuItems(PAGES, previous), "/n", "main"), previous);
  assert.deepEqual(saved.items.map((x) => `${x.href}:${x.group}`), ["/a:main", "/b:main", "/n:main", "/m:more", "/off:main"]);
});

test("normalizace: neplatné položky pryč, duplicity jednou, poškozený JSON = výchozí", () => {
  const raw = { version: 1, items: [{ href: "/a", group: "main" }, { href: "/a", group: "more" }, { href: "//x", group: "main" },
    { href: "/b", group: "system" }, { href: 5, group: "main" }, null, { href: "/c", group: "more" }] };
  assert.deepEqual(normalizeMenuLayout(raw), layout(["/a", "main"], ["/c", "more"]));
  assert.equal(normalizeMenuLayout(null), null);
  assert.equal(normalizeMenuLayout({ items: "x" }), null);
  assert.equal(parseStoredMenuLayout("{nope"), null);
  assert.equal(parseStoredMenuLayout(null), null);
});
