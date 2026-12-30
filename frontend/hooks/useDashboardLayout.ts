"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { apiJson, jsonBody } from "@/lib/api";
import {
  availableWidgets,
  defaultLayout,
  LAYOUT_STORAGE_KEY,
  normalizeLayout,
  parseStoredLayout,
  preserveUnavailable,
  serializeLayout,
  WIDGETS,
  type DashboardLayout,
  type WidgetDef,
} from "@/lib/dashboardLayout";
import { useModuleAccess } from "@/hooks/useModules";
import { createPreferenceSync } from "@/lib/preferenceSync";

/**
 * Rozložení Řídicího centra (Roadmap 4F) v localStorage (verzovaný klíč, ověřený obsah, poškozená data → výchozí).
 * Server ani první hydratace localStorage nevidí → `layout = null`: stránka ukáže kostru a hned po hydrataci
 * vykreslí ULOŽENÉ rozložení – žádné bliknutí výchozího a žádný hydration mismatch.
 * Změny se ukládají hned (žádný koncept, nic se neztratí zavřením úprav); jiná záložka se srovná přes `storage`.
 * Roadmap 6C: rozložení obsahuje jen widgety dostupných modulů; uložené záznamy vypnutých zůstávají (viz
 * preserveUnavailable), takže vypnutí modulu nic nesmaže a zapnutí vrátí widget, jak byl.
 *
 * MRK-78: zdroj pravdy je server (GET/PUT/DELETE /preferences/dashboard_layout), localStorage je jen rychlá kopie
 * pro první vykreslení. Po načtení stránky se rozložení stáhne ze serveru (úprava na PC tak platí i v mobilu);
 * když server nic nemá a zařízení má starší uložené rozložení, převezme se (PUT). Bez lokální kopie se čeká na
 * server (kostra), aby nebliklo výchozí. Server nedostupný → platí lokální kopie a stránka ukáže hlášku.
 * MRK-231: lokální úprava, kterou server ještě nepotvrdil, má přednost i při opakovaném načtení po výpadku.
 */
const CHANGE_EVENT = "standa-hub:dashboard-layout";

// MRK-18 A2: dostupné widgety závisí na runtime stavu modulů → cache i podle jejich sady (key).
let cache: { raw: string | null; key: string; layout: DashboardLayout } | null = null;
/** Když úložiště nejde použít, změny platí v paměti do obnovení stránky. */
let memoryRaw: string | null = null;

const PREFERENCE_PATH = "/preferences/dashboard_layout";

export type LayoutSync = { settled: boolean; error: string | null };
let sync: LayoutSync = { settled: false, error: null };

function setSync(next: Partial<LayoutSync>) {
  sync = { ...sync, ...next };
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY);
  } catch {
    return memoryRaw; // soukromé okno / zakázané úložiště
  }
}

function snapshotFor(available: WidgetDef[], key: string): DashboardLayout | null {
  const raw = readRaw();
  if (raw === null && !sync.settled) return null; // nic lokálně → počkat na server (žádné bliknutí výchozího)
  if (!cache || cache.raw !== raw || cache.key !== key) cache = { raw, key, layout: parseStoredLayout(raw, available) };
  return cache.layout;
}

function getServerSnapshot(): DashboardLayout | null {
  return null;
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === LAYOUT_STORAGE_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

function writeLocal(raw: string | null) {
  try {
    if (raw) window.localStorage.setItem(LAYOUT_STORAGE_KEY, raw);
    else window.localStorage.removeItem(LAYOUT_STORAGE_KEY);
  } catch {
    memoryRaw = raw;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

// MRK-231: neodeslaná lokální úprava přežije výpadek i „Zkusit znovu“ – načtení ze serveru ji nepřepíše,
// ale odešle znovu (stejná logika a testy jako menu: lib/preferenceSync.ts).
const remote = createPreferenceSync({
  readRaw,
  writeRaw: writeLocal,
  fetchRemote: async () => (await apiJson<{ value: unknown }>(PREFERENCE_PATH))?.value,
  putRemote: (value) => apiJson(PREFERENCE_PATH, jsonBody("PUT", { value })),
  deleteRemote: () => apiJson(PREFERENCE_PATH, { method: "DELETE" }),
  // celý registr: uložené záznamy vypnutých modulů zůstanou
  normalize: (value) => (value ? serializeLayout(normalizeLayout(value, WIDGETS)) : null),
  // server nic nemá → rozložení z tohoto zařízení se převezme (i převod starší verze lokálně)
  adoptLocal: (local) => serializeLayout(parseStoredLayout(local, WIDGETS)),
  onError: (failed) => {
    if ((sync.error !== null) !== failed) setSync({ error: failed ? "sync" : null });
  },
  onSettled: () => {
    if (!sync.settled) setSync({ settled: true });
  },
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
});

function write(layout: DashboardLayout | null, available: WidgetDef[]) {
  remote.save(layout ? serializeLayout(preserveUnavailable(layout, readRaw(), available)) : null);
}

/** Po chybě: znovu stáhnout (když se to ještě nepovedlo), jinak znovu uložit – neodeslaná úprava se neztratí. */
function retrySync() {
  void remote.retry();
}

function getSync(): LayoutSync {
  return sync;
}

const SERVER_SYNC: LayoutSync = { settled: false, error: null };
function getServerSync(): LayoutSync {
  return SERVER_SYNC;
}

export function useDashboardLayout() {
  const { access } = useModuleAccess();
  const available = useMemo(() => availableWidgets(access), [access]);
  const key = available.map((d) => d.id).join(",");
  const getSnapshot = useCallback(() => snapshotFor(available, key), [available, key]);
  const layout = useSyncExternalStore<DashboardLayout | null>(subscribe, getSnapshot, getServerSnapshot);
  const syncState = useSyncExternalStore<LayoutSync>(subscribe, getSync, getServerSync);
  useEffect(() => {
    void remote.pull();
  }, []);
  const update = useCallback((fn: (current: DashboardLayout) => DashboardLayout) => {
    const current = snapshotFor(available, key);
    if (!current) return;
    const next = fn(current);
    if (next !== current) write(next, available);
  }, [available, key]);
  /** Výchozí rozložení = smazaný klíč (budoucí změny výchozího se tak projeví i u resetovaných uživatelů). */
  const reset = useCallback(() => write(null, available), [available]);
  const defaults = useCallback(() => defaultLayout(available), [available]);
  return { layout, update, reset, defaults, available, syncError: syncState.error !== null, retrySync };
}
