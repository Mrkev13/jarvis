/**
 * Moduly a jejich feature flagy (Roadmap 6C) – čistá logika bez Reactu a bez `process.env` (testy: modules.test.mjs).
 *
 * Zrcadlo `backend/module_registry.py` (paritu hlídá backend test test_module_registry.py): stejná id, výchozí
 * stav, implementace, schopnosti, typy záznamů a druhy Rychlého přidání. MRK-18 A2: zapnutí modulů přichází za
 * běhu z GET /modules (`lib/moduleRuntime.ts`, `hooks/useModules.ts`) – žádné build-time flagy z prostředí;
 * komponenty se ptají přes `ModuleAccess`.
 *
 * Modul je DOSTUPNÝ = `implemented` && flag. Flag neimplementovaného modulu nic neodkryje.
 * Co nepatří žádnému modulu (Řídicí centrum, Dnes, Plánovač, Připomínky, Paměť, AI…), je jádro → vždy dostupné.
 * Flagy řídí dostupnost, ne oprávnění (auth řeší proxy.ts + backend).
 */

import type { WidgetDef } from "./dashboardLayout.ts";
import { HABITS_UI } from "../modules/habits/manifest.ts";
import { LIFE_ADMIN_UI } from "../modules/life_admin/manifest.ts";
import { TASKS_UI } from "../modules/tasks/manifest.ts";
import { GAMES_UI } from "../modules/games/manifest.ts";
import { PRINTING_UI } from "../modules/printing/manifest.ts";
import { FLASHCARDS_UI } from "../modules/flashcards/manifest.ts";
import { QUIZZES_UI } from "../modules/quizzes/manifest.ts";
import { INBOX_UI } from "../modules/inbox/manifest.ts";
import { PROJECTS_UI } from "../modules/projects/manifest.ts";
import { WOW_UI } from "../modules/wow/manifest.ts";
import { TRADING_UI } from "../modules/trading/manifest.ts";
import { COMPUTER_UI } from "../modules/computer/manifest.ts";
import { FITNESS_UI } from "../modules/fitness/manifest.ts";
import { CALENDAR_UI } from "../modules/calendar/manifest.ts";

export const CAPABILITIES = ["nav", "search", "quick_add", "today", "dashboard", "ai_context"] as const;
export type Capability = (typeof CAPABILITIES)[number];
/** MRK-79: skupiny navigace – hlavní menu, rozbalitelné „Další“ a „Systém“ (pod Nastavením). */
export type NavGroup = "main" | "more" | "system";

export interface ModuleDef {
  id: string;
  label: string;
  defaultEnabled: boolean;
  implemented: boolean;
  capabilities: Capability[];
  /** Typy záznamů (SearchResult.type, ref „<typ>:<id>"). */
  entityTypes: string[];
  /** Stránky modulu (přesná cesta nebo vše pod ní). */
  routes: string[];
  quickAddKinds: string[];
}

/** Budoucí modul: zatím bez stránek i schopností, výchozí vypnutý (nehotová stránka se nikdy neukáže). */
function planned(id: string, label: string): ModuleDef {
  return { id, label, defaultEnabled: false, implemented: false, capabilities: [], entityTypes: [], routes: [], quickAddKinds: [] };
}

// Jeden řádek = jeden modul (backend test parity čte tento tvar).
export const MODULES: ModuleDef[] = [
  { id: "school", label: "Škola", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "quick_add", "today", "dashboard", "ai_context"], entityTypes: ["subject", "assignment", "exam", "study_material", "study_course"], routes: ["/school"], quickAddKinds: ["exam", "assignment"] },
  { id: "work", label: "Práce", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "quick_add", "today", "dashboard", "ai_context"], entityTypes: ["work_session"], routes: ["/work"], quickAddKinds: ["work"] },
  { id: "finance", label: "Finance", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "quick_add", "today", "dashboard"], entityTypes: ["transaction"], routes: ["/finance"], quickAddKinds: ["finance"] },
  { id: "goals", label: "Cíle", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today", "dashboard", "ai_context"], entityTypes: ["goal"], routes: ["/goals"], quickAddKinds: [] },
  { id: "wot", label: "World of Tanks", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "dashboard", "ai_context"], entityTypes: ["wot_grind", "wot_resource", "wot_replay"], routes: ["/wot"], quickAddKinds: [] },
  { id: "mff", label: "Marvel Future Fight", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "dashboard", "ai_context"], entityTypes: ["mff_character"], routes: ["/mff"], quickAddKinds: [] },
  planned("food", "Jídlo"),
  { id: "fitness", label: "Fitness & Rehab", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today", "ai_context"], entityTypes: ["fitness_exercise", "fitness_workout", "fitness_rehab_exercise", "fitness_rehab_session", "fitness_football"], routes: ["/fitness"], quickAddKinds: [] },
  { id: "habits", label: "Návyky", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today", "dashboard", "ai_context"], entityTypes: ["habit"], routes: ["/habits"], quickAddKinds: [] },
  { id: "calendar", label: "Kalendář", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today", "ai_context"], entityTypes: ["calendar_event"], routes: ["/calendar"], quickAddKinds: [] },
  { id: "wow", label: "World of Warcraft", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "dashboard", "ai_context"], entityTypes: ["wow_character", "wow_wish", "wow_collection"], routes: ["/wow"], quickAddKinds: [] },
  { id: "trading", label: "Trading", defaultEnabled: true, implemented: true, capabilities: ["nav"], entityTypes: [], routes: ["/trading"], quickAddKinds: [] },
  { id: "computer", label: "Počítač", defaultEnabled: true, implemented: true, capabilities: ["nav", "ai_context"], entityTypes: [], routes: ["/devices", "/device"], quickAddKinds: [] },
  { id: "life_admin", label: "Předplatné a doklady", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today"], entityTypes: ["life_document", "life_subscription"], routes: ["/life-admin"], quickAddKinds: [] },
  { id: "tasks", label: "Úkoly", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today", "ai_context"], entityTypes: ["personal_task"], routes: ["/tasks"], quickAddKinds: [] },
  { id: "games", label: "Hry", defaultEnabled: true, implemented: true, capabilities: ["nav", "search"], entityTypes: ["game"], routes: ["/games"], quickAddKinds: [] },
  { id: "printing", label: "3D tisk", defaultEnabled: false, implemented: true, capabilities: ["nav", "search"], entityTypes: ["print_model"], routes: ["/printing"], quickAddKinds: [] },
  { id: "flashcards", label: "Kartičky", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "today"], entityTypes: ["flashcard", "flashcard_deck"], routes: ["/flashcards"], quickAddKinds: [] },
  { id: "quizzes", label: "Testy", defaultEnabled: true, implemented: true, capabilities: ["nav", "search"], entityTypes: ["quiz_attempt", "quiz_question"], routes: ["/quizzes"], quickAddKinds: [] },
  { id: "inbox", label: "Inbox", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "ai_context"], entityTypes: ["inbox_item"], routes: ["/inbox"], quickAddKinds: [] },
  { id: "projects", label: "Projekty", defaultEnabled: true, implemented: true, capabilities: ["nav", "search", "ai_context"], entityTypes: ["personal_project"], routes: ["/projects"], quickAddKinds: [] },
  planned("knowledge", "Znalosti"),
  planned("car", "Auto"),
  planned("travel", "Cestování"),
  planned("entertainment", "Zábava"),
];

// ---------- frontendový manifest modulu (MRK-20) ----------

/**
 * Co modul dává sdíleným registrům frontendu: položku navigace (sidebar, mobilní menu i Ctrl+K), parametry
 * odkazů z vyhledávání (`/school?exam=12` → zvýraznění řádku) a pořadí skupiny v Ctrl+K. Jádro (Řídicí centrum,
 * Dnes, Připomínky, Paměť…) má své položky v navigation.ts / search.ts. Klíč = `ModuleDef.id`.
 */
export interface ModuleUi {
  /** `group` (MRK-79): skupina v menu – bez něj hlavní navigace, `more` = rozbalitelná skupina „Další“. */
  nav?: { href: string; label: string; keywords: string[]; order: number; group?: NavGroup };
  searchParams?: string[];
  searchGroupOrder?: number;
  /** MRK-21: barva oblasti (celé názvy tříd doslova, ať je Tailwind najde) – štítky, skupiny vyhledávání. */
  area?: { bg: string; border: string; text: string };
  /** Český název typu záznamu (řádky Dnes pro čtečku: „Návyk: Rehab"). */
  typeLabels?: Record<string, string>;
  /**
   * Akce řádku Dnes pro typy záznamů modulu (`TodayItem.actions` z backendu). Jen data: endpoint modulu
   * (`{id}` = id záznamu z refu) a texty – Dnes je provede jednou obecnou cestou (useTodayActions).
   */
  todayActions?: Record<string, Record<string, ModuleTodayAction>>;
  /** Widgety Řídicího centra (komponenty v modules/registry.tsx pod stejným id). */
  widgets?: WidgetDef[];
}

export interface ModuleTodayAction {
  /** Text tlačítka („Splněno"). */
  button: string;
  /** Přístupný název s názvem záznamu – `{title}` se nahradí („Splnit návyk: {title}"). */
  ariaLabel: string;
  /** Hláška po úspěchu – `{title}` se nahradí. */
  success: string;
  /** POST endpoint modulu, `{id}` = id záznamu („/habits/{id}/entries?source=today"), `{date}` = datum položky Dnes. */
  path: string;
  body?: Record<string, unknown>;
  /** Hlavní akce řádku (fokus po obnovení); jinak vedlejší. */
  primary?: boolean;
}

export const MODULE_UI: Record<string, ModuleUi> = {
  habits: HABITS_UI,
  life_admin: LIFE_ADMIN_UI,
  tasks: TASKS_UI,
  games: GAMES_UI,
  printing: PRINTING_UI,
  flashcards: FLASHCARDS_UI,
  quizzes: QUIZZES_UI,
  inbox: INBOX_UI,
  projects: PROJECTS_UI,
  wow: WOW_UI,
  trading: TRADING_UI,
  computer: COMPUTER_UI,
  calendar: CALENDAR_UI,
  fitness: FITNESS_UI,
  goals: {
    nav: { href: "/goals", label: "Cíle", keywords: ["goals", "goal", "cíl", "progres"], order: 10 },
    searchParams: ["goal"], searchGroupOrder: 50,
  },
  school: {
    nav: { href: "/school", label: "Škola", keywords: ["school", "úkol", "úkoly", "zkouška", "zkoušky", "předmět", "předměty", "termín", "termíny"], order: 20 },
    searchParams: ["subject", "assignment", "exam", "material", "course"], searchGroupOrder: 10,
    typeLabels: { study_material: "Studijní materiál", subject: "Předmět" },  // subject: varování o absencích v Dnes (MRK-86)
  },
  work: {
    nav: { href: "/work", label: "Práce", keywords: ["work", "hodiny", "výdělek", "projekty"], order: 30, group: "more" },
    searchParams: ["session"], searchGroupOrder: 30,
  },
  finance: {
    nav: { href: "/finance", label: "Finance", keywords: ["peníze", "transakce", "výdaj", "výdaje", "příjem", "příjmy", "bilance"], order: 40, group: "more" },
    searchParams: ["transaction"], searchGroupOrder: 40,
  },
  wot: {
    nav: { href: "/wot", label: "World of Tanks", keywords: ["wot", "tanky", "grind", "tank"], order: 50 },
    searchParams: ["grind", "replay"], searchGroupOrder: 70,
  },
  mff: {
    nav: { href: "/mff", label: "Marvel Future Fight", keywords: ["mff", "marvel", "future fight", "postava", "postavy"], order: 60, group: "more" },
    searchParams: ["character"], searchGroupOrder: 80,
  },
};

/** Modul, kterému patří druh Rychlého přidání (null = jádro, např. připomínka). */
/** Deklarace akce Dnes pro typ záznamu (null = akce jádra nebo neznámá). */
export function moduleTodayAction(entityType: string, action: string, ui: Record<string, ModuleUi> = MODULE_UI): ModuleTodayAction | null {
  for (const m of Object.values(ui)) {
    const found = m.todayActions?.[entityType]?.[action];
    if (found) return found;
  }
  return null;
}

/** Akce, které modul pro daný typ záznamu deklaruje (pro převzetí `TodayItem.actions`). */
export function moduleTodayActionIds(entityType: string, ui: Record<string, ModuleUi> = MODULE_UI): string[] {
  return Object.values(ui).flatMap((m) => Object.keys(m.todayActions?.[entityType] ?? {}));
}

export function quickAddOwner(kind: string, modules: ModuleDef[] = MODULES): ModuleDef | null {
  return modules.find((m) => m.quickAddKinds.includes(kind)) ?? null;
}

export type ModuleFlags = Record<string, boolean>;

/**
 * Výchozí stav podle manifestu (bez prostředí i uložených voleb). MRK-18 A2: aplikace ho NEPOUŽÍVÁ jako runtime
 * zdroj – skutečný stav jde z GET /modules (`lib/moduleRuntime.ts`); slouží testům a dokumentaci výchozího stavu.
 */
export function manifestFlags(modules: ModuleDef[] = MODULES): ModuleFlags {
  return Object.fromEntries(modules.map((m) => [m.id, m.defaultEnabled]));
}

function underRoute(pathname: string, route: string): boolean {
  return pathname === route || pathname.startsWith(`${route}/`);
}

/** Cokoli, co může patřit modulu (stránka navigace, widget, rychlá akce…). Bez `module` = jádro. */
export interface ModuleOwned {
  module?: string;
}

export interface ModuleAccess {
  isAvailable(id: string): boolean;
  /** Kanonická odpověď: smí modul `id` přispívat do `capability`? Neznámý modul = ne. */
  allows(id: string, capability: Capability): boolean;
  /** Položka bez modulu (jádro) = ano; jinak `allows(module, capability)`. */
  allowsOwned(item: ModuleOwned, capability: Capability): boolean;
  /** Widget / prvek, který patří více modulům: dostupný, když aspoň jeden z nich smí (prázdný seznam = jádro). */
  allowsAny(ids: readonly string[] | undefined, capability: Capability): boolean;
  allowsEntity(type: string | null | undefined, capability: Capability): boolean;
  allowsQuickAddKind(kind: string): boolean;
  moduleForPath(pathname: string): ModuleDef | null;
  /** Cesta stránky, kterou smí aplikace otevřít (cesta vypnutého modulu = ne). */
  allowsPath(pathname: string): boolean;
}

/**
 * Přístup k modulům pro jednu sadu flagů. Budoucí uživatelské preference: předat flagy už zúžené volbou
 * uživatele (`{...appFlags, food: appFlags.food && userPrefs.food}`) – uživatel smí modul jen vypnout.
 */
export function createModuleAccess(flags: ModuleFlags, modules: ModuleDef[] = MODULES): ModuleAccess {
  const byId = new Map(modules.map((m) => [m.id, m]));
  const byEntity = new Map(modules.flatMap((m) => m.entityTypes.map((t) => [t, m] as const)));
  const byKind = new Map(modules.flatMap((m) => m.quickAddKinds.map((k) => [k, m] as const)));

  const isAvailable = (id: string) => {
    const m = byId.get(id);
    return Boolean(m && m.implemented && (flags[m.id] ?? m.defaultEnabled));
  };
  const allows = (id: string, capability: Capability) => {
    const m = byId.get(id);
    return Boolean(m && m.capabilities.includes(capability) && isAvailable(m.id));
  };
  const moduleForPath = (pathname: string) => modules.find((m) => m.routes.some((r) => underRoute(pathname, r))) ?? null;

  return {
    isAvailable,
    allows,
    allowsOwned: (item, capability) => !item.module || allows(item.module, capability),
    allowsAny: (ids, capability) => !ids?.length || ids.some((id) => allows(id, capability)),
    allowsEntity: (type, capability) => {
      const owner = byEntity.get(type ?? "");
      return !owner || allows(owner.id, capability);
    },
    allowsQuickAddKind: (kind) => {
      const owner = byKind.get(kind);
      return !owner || allows(owner.id, "quick_add");
    },
    moduleForPath,
    allowsPath: (pathname) => {
      const owner = moduleForPath(pathname);
      return !owner || isAvailable(owner.id);
    },
  };
}

/** Odkaz (např. z „Nedávno otevřené") vede jen na dostupnou stránku; query/hash se ignoruje. */
export function allowsHref(access: ModuleAccess, href: string): boolean {
  return access.allowsPath(href.split(/[?#]/, 1)[0] || "/");
}
