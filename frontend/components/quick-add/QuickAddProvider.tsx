"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { isQuickAddShortcut } from "@/lib/quickAdd";
import { QuickAddDialog } from "./QuickAddDialog";

const QuickAddContext = createContext<{ open: (text?: unknown) => void } | null>(null);

/** Otevření Rychlého přidání odkudkoli (tlačítko „+" v shellu; Inbox s předvyplněným textem – MRK-235).
 * Jde předat rovnou jako onClick: jiný argument než řetězec (událost) = prázdné pole. */
export function useOpenQuickAdd(): (text?: unknown) => void {
  return useContext(QuickAddContext)?.open ?? (() => undefined);
}

/**
 * Rychlé přidání (Roadmap 4E): jeden globální vstup (Ctrl/⌘+Shift+K a „+" v shellu). Jen v přihlášeném
 * shellu (AppShell) – na /login se nevykreslí. Ctrl+K (bez Shiftu) zůstává vyhledávání.
 */
export function QuickAddProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [initialText, setInitialText] = useState("");
  const openQuickAdd = useCallback((text?: unknown) => {
    setInitialText(typeof text === "string" ? text.slice(0, 300) : "");
    setOpen(true);
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || !isQuickAddShortcut(e)) return;
      e.preventDefault();
      setInitialText("");
      setOpen(true);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <QuickAddContext.Provider value={{ open: openQuickAdd }}>
      {children}
      <QuickAddDialog open={open} initialText={initialText} onClose={() => setOpen(false)} />
    </QuickAddContext.Provider>
  );
}
