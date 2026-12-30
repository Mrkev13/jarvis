"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { apiJson, jsonBody } from "@/lib/api";
import {
  MENU_LAYOUT_STORAGE_KEY, MENU_PREFERENCE_PATH, normalizeMenuLayout, parseStoredMenuLayout, serializeMenuLayout,
  type MenuLayout,
} from "@/lib/menuLayout";
import { createPreferenceSync } from "@/lib/preferenceSync";

/**
 * MRK-228: vlastní pořadí a skupiny menu. Zdroj pravdy = server (`/preferences/menu_layout`, sdílené PC ↔ mobil),
 * localStorage = rychlá kopie pro první vykreslení (bez bliknutí výchozího menu po načtení). Stejný vzor jako
 * useDashboardLayout, jen jednodušší: změna se hned zapíše lokálně a s krátkým zpožděním na server. Server
 * nedostupný → platí lokální kopie a editor ukáže hlášku. Před hydratací (SSR) = výchozí menu.
 */
const CHANGE_EVENT = "standa-hub:menu-layout";

let cache: { raw: string | null; layout: MenuLayout | null } | null = null;
let memoryRaw: string | null = null;
let syncError = false;

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(MENU_LAYOUT_STORAGE_KEY);
  } catch {
    return memoryRaw;
  }
}

function writeLocal(raw: string | null) {
  try {
    if (raw) window.localStorage.setItem(MENU_LAYOUT_STORAGE_KEY, raw);
    else window.localStorage.removeItem(MENU_LAYOUT_STORAGE_KEY);
  } catch {
    memoryRaw = raw;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function setError(next: boolean) {
  if (syncError === next) return;
  syncError = next;
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function snapshot(): MenuLayout | null {
  const raw = readRaw();
  if (!cache || cache.raw !== raw) cache = { raw, layout: parseStoredMenuLayout(raw) };
  return cache.layout;
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === MENU_LAYOUT_STORAGE_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

// Neodeslaná lokální úprava přežije výpadek i „Zkusit znovu“ (logika a testy: lib/preferenceSync.ts).
const sync = createPreferenceSync({
  readRaw,
  writeRaw: writeLocal,
  fetchRemote: async () => (await apiJson<{ value: unknown }>(MENU_PREFERENCE_PATH))?.value,
  putRemote: (value) => apiJson(MENU_PREFERENCE_PATH, jsonBody("PUT", { value })),
  deleteRemote: () => apiJson(MENU_PREFERENCE_PATH, { method: "DELETE" }),
  normalize: (value) => {
    const layout = normalizeMenuLayout(value);
    return layout ? serializeMenuLayout(layout) : null;
  },
  onError: setError,
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
});

function save(layout: MenuLayout | null) {
  sync.save(layout ? serializeMenuLayout(layout) : null);
}

function retry() {
  void sync.retry();
}

const getError = () => syncError;

export function useMenuLayout() {
  const layout = useSyncExternalStore<MenuLayout | null>(subscribe, snapshot, () => null);
  const error = useSyncExternalStore<boolean>(subscribe, getError, () => false);
  useEffect(() => {
    void sync.pull();
  }, []);
  const reset = useCallback(() => save(null), []);
  return { layout, save, reset, syncError: error, retry };
}
