"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { apiJson, jsonBody } from "@/lib/api";
import {
  MENU_LAYOUT_STORAGE_KEY, MENU_PREFERENCE_PATH, normalizeMenuLayout, parseStoredMenuLayout, serializeMenuLayout,
  type MenuLayout,
} from "@/lib/menuLayout";

/**
 * MRK-228: vlastní pořadí a skupiny menu. Zdroj pravdy = server (`/preferences/menu_layout`, sdílené PC ↔ mobil),
 * localStorage = rychlá kopie pro první vykreslení (bez bliknutí výchozího menu po načtení). Stejný vzor jako
 * useDashboardLayout, jen jednodušší: změna se hned zapíše lokálně a s krátkým zpožděním na server. Server
 * nedostupný → platí lokální kopie a editor ukáže hlášku. Před hydratací (SSR) = výchozí menu.
 */
const CHANGE_EVENT = "standa-hub:menu-layout";
const PUSH_DELAY_MS = 300;

let cache: { raw: string | null; layout: MenuLayout | null } | null = null;
let memoryRaw: string | null = null;
let pullState: "idle" | "running" | "done" | "failed" = "idle";
let dirtyDuringPull = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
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

async function pushNow() {
  const raw = readRaw();
  try {
    if (raw) await apiJson(MENU_PREFERENCE_PATH, jsonBody("PUT", { value: JSON.parse(raw) }));
    else await apiJson(MENU_PREFERENCE_PATH, { method: "DELETE" });
    setError(false);
  } catch {
    setError(true);
  }
}

function schedulePush() {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void pushNow();
  }, PUSH_DELAY_MS);
}

async function pull() {
  if (pullState === "running" || pullState === "done") return;
  pullState = "running";
  dirtyDuringPull = false;
  try {
    const res = await apiJson<{ value: unknown }>(MENU_PREFERENCE_PATH);
    pullState = "done";
    if (dirtyDuringPull) {
      schedulePush();
    } else {
      const layout = normalizeMenuLayout(res?.value);
      const raw = layout ? serializeMenuLayout(layout) : null;
      if (raw !== readRaw()) writeLocal(raw); // server nic nemá = výchozí menu i na tomhle zařízení
    }
    setError(false);
  } catch {
    pullState = "failed";
    setError(true);
  }
}

function save(layout: MenuLayout | null) {
  writeLocal(layout ? serializeMenuLayout(layout) : null);
  if (pullState === "running") dirtyDuringPull = true;
  else schedulePush();
}

function retry() {
  if (pullState === "failed") {
    pullState = "idle";
    void pull();
  } else void pushNow();
}

const getError = () => syncError;

export function useMenuLayout() {
  const layout = useSyncExternalStore<MenuLayout | null>(subscribe, snapshot, () => null);
  const error = useSyncExternalStore<boolean>(subscribe, getError, () => false);
  useEffect(() => {
    void pull();
  }, []);
  const reset = useCallback(() => save(null), []);
  return { layout, save, reset, syncError: error, retry };
}
