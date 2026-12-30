/**
 * MRK-228: vlastní menu – které stránky jsou v hlavní navigaci a které ve skupině „Další“, a v jakém pořadí.
 * Čisté funkce (testy: menuLayout.test.mjs). Uložené na serveru jako preference `menu_layout` (sdílené PC ↔ mobil).
 *
 * - Řídicí centrum (`/`) zůstává první a Nastavení (skupina `system`) poslední – nejdou přesunout.
 * - Uložené pořadí platí jen pro stránky, které existují; nová stránka (nový modul) se doplní na konec své výchozí
 *   skupiny. Vypnutý modul v menu chybí, ale jeho uložené místo zůstane (`mergeHidden`), takže po zapnutí se vrátí.
 */
import type { NavGroup, NavPage } from "./navigation.ts";

export type MenuGroup = Extract<NavGroup, "main" | "more">;
export type MenuLayoutItem = { href: string; group: MenuGroup };
export type MenuLayout = { version: 1; items: MenuLayoutItem[] };
export type MenuItem = { href: string; label: string; group: MenuGroup };

export const MENU_LAYOUT_STORAGE_KEY = "standa-hub:menu-layout:v1";
export const MENU_PREFERENCE_PATH = "/preferences/menu_layout";
const MAX_ITEMS = 64;
const PINNED_FIRST = "/";

const defaultGroup = (p: NavPage): NavGroup => p.group ?? "main";
const isCustomizable = (p: NavPage) => p.href !== PINNED_FIRST && (defaultGroup(p) === "main" || defaultGroup(p) === "more");

/** Cokoli (server, localStorage) → platné rozložení, nebo null (= výchozí menu). */
export function normalizeMenuLayout(raw: unknown): MenuLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const items = (raw as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  const seen = new Set<string>();
  const clean: MenuLayoutItem[] = [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const { href, group } = it as { href?: unknown; group?: unknown };
    if (typeof href !== "string" || !href.startsWith("/") || href.startsWith("//") || href.length > 100 || seen.has(href)) continue;
    if (group !== "main" && group !== "more") continue;
    seen.add(href);
    clean.push({ href, group });
    if (clean.length >= MAX_ITEMS) break;
  }
  return { version: 1, items: clean };
}

export function parseStoredMenuLayout(raw: string | null): MenuLayout | null {
  if (!raw) return null;
  try {
    return normalizeMenuLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Stránky menu v pořadí podle rozložení: `/` první, pak uložené (s uloženou skupinou), pak nové, nakonec Systém. */
export function applyMenuLayout(pages: NavPage[], layout: MenuLayout | null): NavPage[] {
  if (!layout || !layout.items.length) return pages;
  const byHref = new Map(pages.filter(isCustomizable).map((p) => [p.href, p]));
  const placed: NavPage[] = [];
  for (const item of layout.items) {
    const page = byHref.get(item.href);
    if (!page) continue;
    byHref.delete(item.href);
    placed.push({ ...page, group: item.group === "main" ? undefined : "more" });
  }
  const pinned = pages.filter((p) => p.href === PINNED_FIRST);
  const rest = pages.filter((p) => byHref.has(p.href));
  const fixed = pages.filter((p) => p.href !== PINNED_FIRST && !isCustomizable(p));
  return [...pinned, ...placed, ...rest, ...fixed];
}

/** Položky pro editor v Nastavení – jen přesouvatelné, v aktuálním pořadí. */
export function menuItems(pages: NavPage[], layout: MenuLayout | null): MenuItem[] {
  return applyMenuLayout(pages, layout).filter(isCustomizable)
    .map((p) => ({ href: p.href, label: p.label, group: defaultGroup(p) === "more" ? "more" : "main" }));
}

/** Posun položky nahoru (-1) / dolů (+1) v rámci její skupiny; na kraji skupiny se nic nestane. */
export function moveItem(items: MenuItem[], href: string, delta: -1 | 1): MenuItem[] {
  const i = items.findIndex((x) => x.href === href);
  if (i < 0) return items;
  let j = i + delta;
  while (j >= 0 && j < items.length && items[j].group !== items[i].group) j += delta;
  if (j < 0 || j >= items.length) return items;
  const next = [...items];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/** Přesun do druhé skupiny – na její konec (hlavní menu) / začátek (Další), ať je hned vidět, kam se položka dostala. */
export function setGroup(items: MenuItem[], href: string, group: MenuGroup): MenuItem[] {
  const item = items.find((x) => x.href === href);
  if (!item || item.group === group) return items;
  const others = items.filter((x) => x.href !== href);
  const moved = { ...item, group };
  const lastMain = others.map((x) => x.group).lastIndexOf("main");
  const at = group === "main" ? lastMain + 1 : others.findIndex((x) => x.group === "more");
  const pos = at < 0 ? others.length : at;
  return [...others.slice(0, pos), moved, ...others.slice(pos)];
}

/** Položky editoru → rozložení; skupina „main“ před „more“. Uložená místa stránek, které teď nejsou vidět (vypnutý
 *  modul), zůstanou za nimi, ať se po zapnutí vrátí. */
export function toMenuLayout(items: MenuItem[], previous: MenuLayout | null): MenuLayout {
  const ordered = [...items.filter((x) => x.group === "main"), ...items.filter((x) => x.group === "more")];
  const shown = new Set(ordered.map((x) => x.href));
  const hidden = (previous?.items ?? []).filter((x) => !shown.has(x.href));
  return { version: 1, items: [...ordered.map(({ href, group }) => ({ href, group })), ...hidden].slice(0, MAX_ITEMS) };
}

export const serializeMenuLayout = (layout: MenuLayout) => JSON.stringify(layout);
