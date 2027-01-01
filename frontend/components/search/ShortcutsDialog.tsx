"use client";

import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui";
import { useModal } from "@/components/ui/useModal";
import { useModuleAccess } from "@/hooks/useModules";
import { shortcutList } from "@/lib/shortcuts";

/** MRK-271: přehled klávesových zkratek (klávesa „?“ nebo „Klávesové zkratky“ v paletě hledání). Esc zavře. */
export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return <Dialog onClose={onClose} />;
}

function Dialog({ onClose }: { onClose: () => void }) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const { access } = useModuleAccess();
  useModal({ open: true, panelRef, onClose });
  const rows = shortcutList(access);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[12vh] backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="shortcuts-dialog"
        className="w-full max-w-md rounded-card border border-line bg-elevated p-4 shadow-[var(--shadow-elevated)] focus:outline-none"
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-base font-semibold text-ink">Klávesové zkratky</h2>
          <Button size="sm" variant="ghost" onClick={onClose}>Zavřít</Button>
        </div>
        <p className="mb-3 text-xs text-ink-muted">
          Při psaní do pole se zkratky nepoužijí. Vše je dostupné i bez klávesnice – přes menu a hledání.
        </p>
        <dl className="space-y-1.5 text-sm">
          {rows.map((r) => (
            <div key={r.label} className="flex items-center justify-between gap-3">
              <dt className="min-w-0 text-ink-2">{r.label}</dt>
              <dd className="flex shrink-0 gap-1">
                {r.keys.map((k, i) => (
                  <kbd key={`${k}-${i}`} className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">{k}</kbd>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>,
    document.body,
  );
}
