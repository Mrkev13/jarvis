"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, EmptyState, ErrorState, LoadingState, StatusBadge, TextLink } from "@/components/ui";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { detailLabel, occurrenceText, overallStatus, retryActionsOf, severityTone, type OpsErrors } from "@/lib/opsErrors";

/**
 * MRK-249: Systém → Provozní chyby. Aktivní selhání podle zdroje z `GET /system/errors` (jen pevné texty, časy, počty a
 * kódy kategorií). Opakovat jde jen operace, které backend výslovně povolí (allowlist idempotentních akcí); ostatní
 * chyby mají jen odkaz, kde je řešit.
 */
export function OpsErrorsCard() {
  const [data, setData] = useState<OpsErrors | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiJson<OpsErrors>("/system/errors", { cache: "no-store" }));
      setError(null);
    } catch (e) {
      setError(errorMessage(e, "Provozní chyby se nepodařilo načíst."));
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const retry = useCallback(async (action: string, label: string) => {
    setBusy(action);
    setNotice(null);
    try {
      const res = await apiJson<{ affected: number }>("/system/errors/retry", jsonBody("POST", { action }));
      setNotice(`${label}: hotovo (${res.affected}).`);
    } catch (e) {
      setNotice(errorMessage(e, "Opakování se nepodařilo."));
    } finally {
      setBusy(null);
      await load();
    }
  }, [load]);

  const status = data ? overallStatus(data.status) : null;
  const actions = data ? retryActionsOf(data) : [];

  return (
    <Card id="chyby" className="scroll-mt-24" data-ops-errors={data?.status ?? ""}>
      <CardHeader
        title="Provozní chyby"
        icon="alert"
        description="Co teď nefunguje: zdroj, dopad, první a poslední výskyt. Opakovat jde jen bezpečné operace."
        actions={status ? <StatusBadge tone={status.tone} dot>{status.label}</StatusBadge> : null}
      />
      {error && !data ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingState lines={3} label="Načítám provozní chyby…" />
      ) : (
        <div className="space-y-5">
          {notice ? <p role="status" className="text-sm text-ink-2" data-ops-notice="">{notice}</p> : null}
          {data.groups.length === 0 ? (
            <EmptyState compact>Žádné aktivní chyby.</EmptyState>
          ) : (
            data.groups.map((g) => (
              <section key={g.source} aria-labelledby={`ops-${g.source}`} data-ops-group={g.source}>
                <h3 id={`ops-${g.source}`} className="mb-2 text-sm font-semibold text-ink">{g.label}</h3>
                <ul className="divide-y divide-line-subtle">
                  {g.issues.map((i) => {
                    const detail = detailLabel(i.detail);
                    const when = occurrenceText(i, formatDateTime);
                    return (
                      <li key={i.key} className="py-2.5 text-sm" data-ops-issue={i.key}>
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                          <span className="font-medium text-ink">{i.label}</span>
                          <StatusBadge tone={severityTone(i.severity)}>{i.severity === "critical" ? "Vážné" : "Varování"}</StatusBadge>
                        </div>
                        <p className="mt-0.5 text-ink-2">{i.impact}</p>
                        {when || detail ? (
                          <p className="mt-0.5 text-xs text-ink-muted">{[detail, when].filter(Boolean).join(" · ")}</p>
                        ) : null}
                        {i.href ? <p className="mt-1 text-xs"><TextLink href={i.href}>Otevřít</TextLink></p> : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
          {actions.length ? (
            <div className="flex flex-wrap gap-2" data-ops-actions="">
              {actions.map((a) => (
                <Button key={a.id} variant="secondary" busy={busy === a.id} busyLabel="Opakuji…" disabled={busy !== null}
                  onClick={() => void retry(a.id, a.label)} data-ops-retry={a.id}>
                  {a.label}
                </Button>
              ))}
            </div>
          ) : null}
          {data.recovered.length ? (
            <section aria-labelledby="ops-recovered" data-ops-recovered="">
              <h3 id="ops-recovered" className="mb-2 text-sm font-semibold text-ink">Nedávno vyřešeno</h3>
              <ul className="space-y-1 text-sm">
                {data.recovered.map((r) => (
                  <li key={r.key} className="flex flex-wrap items-center justify-between gap-x-3 text-ink-2">
                    <span>{r.label}</span>
                    <span className="text-xs text-ink-muted">{formatDateTime(r.at)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      )}
    </Card>
  );
}
