"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, CardHeader, EmptyState, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { apiJson, errorMessage } from "@/lib/api";
import { backupStatus, formatBytes, weekAreas, weekBar, weekLabel, type Diagnostics } from "@/lib/diagnostics";
import { formatDateTime } from "@/lib/format";

/**
 * MRK-85: Systém → Diagnostika. Jen čísla (počty změn po oblastech a týdnech, poslední zálohy, otevřená systémová
 * upozornění) z `GET /system/diagnostics` – žádný obsah záznamů. Vyžaduje přihlášení (na rozdíl od /health).
 */
export function DiagnosticsCard() {
  const [data, setData] = useState<Diagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiJson<Diagnostics>("/system/diagnostics", { cache: "no-store" }));
      setError(null);
    } catch (e) {
      setError(errorMessage(e, "Diagnostiku se nepodařilo načíst."));
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const weeks = data?.activity.weeks ?? [];
  const open = data?.notifications.open_ops_alerts ?? 0;

  return (
    <Card id="diagnostika" className="scroll-mt-24" data-diagnostics="">
      <CardHeader
        title="Diagnostika"
        icon="clipboard"
        description="Jen čísla: kolik změn přibylo po týdnech, poslední zálohy a otevřená systémová upozornění. Žádný obsah záznamů."
      />
      {error && !data ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingState lines={4} label="Načítám diagnostiku…" />
      ) : (
        <div className="space-y-5">
          <p className="text-sm text-ink-2" data-diagnostics-ops={open}>
            Otevřená systémová upozornění:{" "}
            <StatusBadge tone={open ? "warning" : "success"}>{open ? String(open) : "žádná"}</StatusBadge>
          </p>

          <section aria-labelledby="diag-weeks">
            <h3 id="diag-weeks" className="mb-2 text-sm font-semibold text-ink">Změny po týdnech</h3>
            {weeks.every((w) => !w.total) ? (
              <EmptyState compact>Za posledních 8 týdnů žádné změny.</EmptyState>
            ) : (
              <ul className="space-y-2">
                {weeks.map((w) => (
                  <li key={w.week} data-diagnostics-week={w.week} className="text-sm">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="text-ink-2">od {weekLabel(w.start)}</span>
                      <span className="tabular-nums text-ink">{w.total}</span>
                    </div>
                    <div className="mt-1 h-1.5 rounded-full bg-surface-2" aria-hidden="true">
                      <div className="h-1.5 rounded-full bg-accent/70" style={{ width: `${weekBar(w, weeks)}%` }} />
                    </div>
                    {w.total ? (
                      <p className="mt-1 text-xs text-ink-muted">
                        {weekAreas(w).map((a) => `${a.label} ${a.count}`).join(" · ")}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="diag-backups">
            <h3 id="diag-backups" className="mb-2 text-sm font-semibold text-ink">Poslední zálohy</h3>
            {data.backups.length === 0 ? (
              <EmptyState compact>Zatím žádná záloha.</EmptyState>
            ) : (
              <ul className="divide-y divide-line-subtle">
                {data.backups.map((b, i) => {
                  const s = backupStatus(b.status);
                  return (
                    <li key={`${b.started_at}-${i}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm" data-diagnostics-backup={b.status}>
                      <span className="text-ink-2">{formatDateTime(b.started_at)}</span>
                      <span className="flex items-center gap-2">
                        <span className="tabular-nums text-xs text-ink-muted">
                          {formatBytes(b.size_bytes)}{b.duration_seconds != null ? ` · ${b.duration_seconds} s` : ""}
                        </span>
                        <StatusBadge tone={s.tone}>{s.label}</StatusBadge>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </Card>
  );
}
