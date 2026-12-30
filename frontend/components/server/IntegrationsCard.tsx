"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, EmptyState, ErrorState, LoadingState, StatusBadge, TextLink } from "@/components/ui";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { integrationDetail, stateBadge, type Integrations } from "@/lib/integrations";

/**
 * MRK-247: Systém → Integrace. Stav a čerstvost dat z externích služeb z `GET /system/integrations` – kdy se data
 * naposledy povedlo načíst, poslední pokus, další běh a kód chyby. Žádné klíče, URL ani odpovědi API. „Načíst znovu“
 * jen u selhávajících / zastaralých zdrojů, které nabízejí bezpečné read-only obnovení.
 */
export function IntegrationsCard() {
  const [data, setData] = useState<Integrations | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiJson<Integrations>("/system/integrations", { cache: "no-store" }));
      setError(null);
    } catch (e) {
      setError(errorMessage(e, "Stav integrací se nepodařilo načíst."));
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
      await apiJson("/system/errors/retry", jsonBody("POST", { action }));
      setNotice(`${label}: načteno znovu.`);
    } catch (e) {
      setNotice(errorMessage(e, "Obnovení se nepodařilo."));
    } finally {
      setBusy(null);
      await load();
    }
  }, [load]);

  const items = data?.integrations ?? [];

  return (
    <Card id="integrace" className="scroll-mt-24" data-integrations="">
      <CardHeader
        title="Integrace"
        icon="refresh"
        description="Jak čerstvá jsou data z externích služeb. Čerstvost se počítá jen z posledního úspěšného načtení."
      />
      {error && !data ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingState lines={3} label="Načítám stav integrací…" />
      ) : items.length === 0 ? (
        <EmptyState compact>Žádná zapnutá integrace.</EmptyState>
      ) : (
        <div className="space-y-3">
          {notice ? <p role="status" className="text-sm text-ink-2" data-integrations-notice="">{notice}</p> : null}
          <ul className="divide-y divide-line-subtle">
            {items.map((i) => {
              const badge = stateBadge(i.state);
              return (
                <li key={i.key} className="py-2.5 text-sm" data-integration={i.key} data-integration-state={i.state}>
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="font-medium text-ink">
                      {i.href ? <TextLink href={i.href}>{i.label}</TextLink> : i.label}
                    </span>
                    <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                  </div>
                  <p className="mt-0.5 text-xs text-ink-muted">{integrationDetail(i, formatDateTime)}</p>
                  {i.retry ? (
                    <div className="mt-2">
                      <Button size="sm" variant="secondary" busy={busy === i.retry} busyLabel="Načítám…"
                        disabled={busy !== null} onClick={() => void retry(i.retry as string, i.label)}
                        data-integration-retry={i.key}>
                        Načíst znovu
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Card>
  );
}
