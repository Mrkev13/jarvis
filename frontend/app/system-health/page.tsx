"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, ContentContainer, ErrorState, HudLabel, LoadingState, PageHeader, StatusBadge, TextLink } from "@/components/ui";
import { apiJson, errorMessage } from "@/lib/api";
import { formatBytes } from "@/lib/diagnostics";
import { backupRows, databaseRows, errorsSummary, jobRow, levelMeta, schedulerMeta, type HubHealth, type Row } from "@/lib/hubHealth";

/**
 * Systém → Zdraví Hubu: jeden read-only přehled provozu z `GET /system/hub-health` – záloha a obnova, plánovač,
 * provozní chyby a databáze (velikost, migrace). Jen stavy, čísla a časy; nic nezapisuje. Podrobnosti zůstávají
 * na stránce Stav serveru (/server).
 */
function Rows({ rows, name }: { rows: Row[]; name: string }) {
  return (
    <dl className="divide-y divide-line-subtle">
      {rows.map((r) => (
        <div key={r.key} className="py-2.5" data-hub-row={`${name}:${r.key}`}>
          <div className="flex items-center justify-between gap-3">
            <dt className="min-w-0 text-sm text-ink-2">{r.label}</dt>
            <dd className="shrink-0"><StatusBadge tone={r.tone}>{r.value}</StatusBadge></dd>
          </div>
          {r.hint ? <p className="mt-1 text-xs text-ink-muted">{r.hint}</p> : null}
        </div>
      ))}
    </dl>
  );
}

export default function HubHealthPage() {
  const [data, setData] = useState<HubHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      setData(await apiJson<HubHealth>("/system/hub-health", { cache: "no-store" }));
      setError(null);
    } catch (e) {
      setError(errorMessage(e, "Zdraví Hubu se nepodařilo načíst."));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 60000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load]);

  const overall = data ? levelMeta(data.status) : null;
  const sched = data ? schedulerMeta(data.scheduler.status) : null;

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Systém</HudLabel>}
        title="Zdraví Hubu"
        subtitle="Zálohy a obnova, plánovač, provozní chyby a databáze na jednom místě. Jen stav – nic se tu nemění."
        actions={<Button variant="secondary" busy={busy} busyLabel="Kontroluji…" onClick={() => void load()}>Zkontrolovat</Button>}
      />
      {error && !data ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingState lines={6} label="Zjišťuji zdraví Hubu…" />
      ) : (
        <div className="space-y-6" data-hub-health={data.status}>
          {error ? <p role="status" className="text-sm text-danger">{error}</p> : null}
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm text-ink-2">Celkový stav</p>
                <p className="text-xs text-ink-muted">{errorsSummary(data)}</p>
              </div>
              {overall ? <StatusBadge tone={overall.tone} dot>{overall.label}</StatusBadge> : null}
            </div>
          </Card>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card data-hub-section="backup">
              <CardHeader title="Zálohy a obnova" icon="folder"
                actions={<StatusBadge tone={levelMeta(data.levels.backup).tone}>{levelMeta(data.levels.backup).label}</StatusBadge>} />
              <Rows rows={backupRows(data)} name="backup" />
            </Card>
            <Card data-hub-section="scheduler">
              <CardHeader title="Plánovač" icon="clock"
                actions={sched ? <StatusBadge tone={sched.tone}>{sched.label}</StatusBadge> : null} />
              {data.scheduler.jobs.length ? (
                <Rows rows={data.scheduler.jobs.map((j) => jobRow(j))} name="job" />
              ) : (
                <p className="text-sm text-ink-muted">Stav úloh se nepodařilo zjistit.</p>
              )}
            </Card>
            <Card data-hub-section="errors">
              <CardHeader title="Provozní chyby" icon="alert"
                actions={<StatusBadge tone={levelMeta(data.levels.errors).tone}>{levelMeta(data.levels.errors).label}</StatusBadge>} />
              <p className="text-sm text-ink-2">{errorsSummary(data)}</p>
              {data.errors.groups.length ? (
                <Rows rows={data.errors.groups.map((g) => ({ key: g.source, label: g.label, value: String(g.count), tone: "warning" }))} name="errors" />
              ) : null}
              <p className="mt-3 text-xs text-ink-muted">Podrobnosti a bezpečné opakování: <TextLink href="/server#chyby">Stav serveru → Provozní chyby</TextLink></p>
            </Card>
            <Card data-hub-section="database">
              <CardHeader title="Databáze" icon="clipboard"
                actions={<StatusBadge tone={levelMeta(data.levels.database).tone}>{levelMeta(data.levels.database).label}</StatusBadge>} />
              <Rows rows={databaseRows(data, formatBytes)} name="db" />
            </Card>
          </div>
        </div>
      )}
    </ContentContainer>
  );
}
