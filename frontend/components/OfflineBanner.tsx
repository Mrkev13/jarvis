"use client";

import { savedAtLabel } from "@/lib/offline";

/** Pruh „offline“: data jsou snímek z tohoto zařízení; volitelně kolik změn čeká na odeslání. */
export function OfflineBanner({ savedAt, pending = 0, what }: { savedAt: string | null; pending?: number; what: string }) {
  if (!savedAt && !pending) return null;
  return (
    <p role="status" data-offline-banner="" className="mb-4 rounded-[var(--radius-control)] border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-ink">
      {savedAt ? <><strong>Offline – data z {savedAtLabel(savedAt)}</strong> ({what} uložený v tomto zařízení, bez spojení se serverem). </> : null}
      {pending ? <>Čeká na odeslání: {pending}. Odešle se samo po připojení.</> : savedAt ? "Změny tu teď nejdou uložit." : null}
    </p>
  );
}
