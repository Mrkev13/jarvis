/**
 * MRK-271: klávesové zkratky aplikace. Jen čisté funkce – posluchač je jediný, ten stávající v `SearchProvider`
 * (žádný další globální posluchač kláves). Pravidla:
 * - vlastní zkratky jsou jen holé klávesy bez Ctrl/Cmd/Alt (žádná kolize s prohlížečem: Ctrl+T, Ctrl+D…),
 *   výjimkou jsou stávající Ctrl+K (hledání) a Ctrl+Shift+K (Rychlé přidání),
 * - při psaní (input, textarea, select, contenteditable) a nad otevřeným modálním dialogem se nic neděje,
 * - navigace je dvojice „g“ + písmeno (jako v e-mailových klientech), do 1,5 s,
 * - každá akce má i cestu bez klávesnice (menu, tlačítko hledání, „Klávesové zkratky“ v paletě).
 */
import type { ModuleAccess } from "./modules.ts";
import { NAV_PAGES, navPagesFor } from "./navigation.ts";

export type KeyLike = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey?: boolean; repeat?: boolean };

export type ShortcutAction = { type: "search" } | { type: "help" } | { type: "go"; href: string };

/** Navigační dvojice g + písmeno → stránka. Stránka vypnutého modulu se nenabízí ani neotevře. */
export const GO_SHORTCUTS: readonly { key: string; href: string; label: string }[] = [
  { key: "h", href: "/", label: "Řídicí centrum" },
  { key: "d", href: "/today", label: "Dnes" },
  { key: "t", href: "/tasks", label: "Úkoly" },
  { key: "i", href: "/inbox", label: "Inbox" },
  { key: "r", href: "/reminders", label: "Připomínky" },
  { key: "a", href: "/ai", label: "AI asistent" },
  { key: "n", href: "/settings", label: "Nastavení" },
];

export const SEQUENCE_TIMEOUT_MS = 1500;

/** Navigační zkratky na stránky, které aplikace má a dostupné moduly povolují (vypnutý modul = žádná zkratka). */
export function availableGoShortcuts(access: ModuleAccess | null) {
  const pages = new Set((access ? navPagesFor(access) : NAV_PAGES).map((p) => p.href));
  return GO_SHORTCUTS.filter((g) => pages.has(g.href));
}

/** Přehled zkratek pro dialog (jen dostupné stránky). */
export function shortcutList(access: ModuleAccess | null): { keys: string[]; label: string }[] {
  return [
    { keys: ["Ctrl", "K"], label: "Hledat (paleta příkazů)" },
    { keys: ["/"], label: "Hledat – fokus do vyhledávání" },
    { keys: ["Ctrl", "Shift", "K"], label: "Rychlé přidání" },
    { keys: ["?"], label: "Tento přehled zkratek" },
    ...availableGoShortcuts(access).map((g) => ({ keys: ["g", g.key], label: `Přejít: ${g.label}` })),
    { keys: ["Esc"], label: "Zavřít dialog" },
  ];
}

type El = { tagName?: string; isContentEditable?: boolean; getAttribute?: (name: string) => string | null; type?: string } | null | undefined;

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number", "date", "time",
  "datetime-local", "month", "week"]);

/** Uživatel právě píše (nebo pracuje s ovládacím prvkem, který klávesy potřebuje) – zkratky se nepoužijí. */
export function isTypingTarget(el: El): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return TEXT_INPUT_TYPES.has((el.type || el.getAttribute?.("type") || "").toLowerCase());
  const role = el.getAttribute?.("role");
  return role === "textbox" || role === "combobox" || role === "slider" || role === "spinbutton";
}

const plain = (e: KeyLike) => !e.ctrlKey && !e.metaKey && !e.altKey;

/**
 * Stav dvojice „g“: `pendingSince` = čas stisku „g“ (nebo null). Vrací akci a nový stav. Žádná akce = klávesa
 * patří stránce/prohlížeči (volající nic nezastavuje).
 */
export function resolveShortcut(
  e: KeyLike, pendingSince: number | null, now: number, access: ModuleAccess | null,
): { action: ShortcutAction | null; pending: number | null } {
  if (!plain(e) || e.repeat) return { action: null, pending: null };
  const key = e.key;
  if (pendingSince !== null && now - pendingSince <= SEQUENCE_TIMEOUT_MS) {
    const go = availableGoShortcuts(access).find((g) => g.key === key.toLowerCase());
    if (go) return { action: { type: "go", href: go.href }, pending: null };
    return { action: null, pending: null };
  }
  if (key === "g" || key === "G") return { action: null, pending: now };
  if (key === "/") return { action: { type: "search" }, pending: null };
  if (key === "?") return { action: { type: "help" }, pending: null };
  return { action: null, pending: null };
}
