"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useModuleAccess } from "@/hooks/useModules";
import { isSearchShortcut } from "@/lib/search";
import { isTypingTarget, resolveShortcut } from "@/lib/shortcuts";
import { CommandPalette } from "./CommandPalette";
import { ShortcutsDialog } from "./ShortcutsDialog";

const SearchContext = createContext<{ open: () => void; openShortcuts: () => void } | null>(null);

/** Otevření globálního vyhledávání odkudkoli (tlačítka v shellu). */
export function useOpenSearch(): () => void {
  return useContext(SearchContext)?.open ?? (() => undefined);
}

/** MRK-271: přehled klávesových zkratek bez klávesnice (tlačítko v paletě). */
export function useOpenShortcuts(): () => void {
  return useContext(SearchContext)?.openShortcuts ?? (() => undefined);
}

/**
 * Globální vyhledávání (Roadmap 4D): jediná paleta pro celou aplikaci. Jen v přihlášeném shellu
 * (AppShell) – na /login se nevykreslí, takže nevzniknou žádné neautorizované požadavky.
 * MRK-271: tentýž posluchač obsluhuje i zkratky aplikace (lib/shortcuts.ts) – žádný další globální posluchač.
 */
export function SearchProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const router = useRouter();
  const { access } = useModuleAccess();
  const latest = useRef({ access, router, open, help });
  useEffect(() => {
    latest.current = { access, router, open, help };
  });
  const pending = useRef<number | null>(null);
  const openSearch = useCallback(() => { setHelp(false); setOpen(true); }, []);
  const openShortcuts = useCallback(() => { setOpen(false); setHelp(true); }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (isSearchShortcut(e)) {
        e.preventDefault();
        setHelp(false);
        setOpen((o) => !o);
        return;
      }
      const cur = latest.current;
      // při psaní, nad otevřeným dialogem (vlastním i cizím) a během IME skladby zkratky nic nedělají
      if (cur.open || cur.help || e.isComposing || isTypingTarget(e.target as HTMLElement | null)
        || document.querySelector('[aria-modal="true"]')) {
        pending.current = null;
        return;
      }
      const { action, pending: next } = resolveShortcut(e, pending.current, Date.now(), cur.access);
      pending.current = next;
      if (!action) return;
      e.preventDefault();
      if (action.type === "search") setOpen(true);
      else if (action.type === "help") setHelp(true);
      else cur.router.push(action.href);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <SearchContext.Provider value={{ open: openSearch, openShortcuts }}>
      {children}
      <CommandPalette open={open} onClose={() => setOpen(false)} onShortcuts={openShortcuts} />
      <ShortcutsDialog open={help} onClose={() => setHelp(false)} />
    </SearchContext.Provider>
  );
}
