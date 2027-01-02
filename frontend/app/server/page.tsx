"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, ContentContainer, ErrorState, HudLabel, LoadingState, PageHeader, StatusBadge, TextLink } from "@/components/ui";
import { DiagnosticsCard } from "@/components/server/DiagnosticsCard";
import { IntegrationsCard } from "@/components/server/IntegrationsCard";
import { OpsErrorsCard } from "@/components/server/OpsErrorsCard";
import { ConsistencyCard } from "@/components/server/ConsistencyCard";
import { apiFetch } from "@/lib/api";
import { statusRows, versionLabel, type Health } from "@/lib/serverStatus";

/**
 * MRK-167: Stav serveru – cíl zkratky na ploše telefonu. Čte `GET /health` (i odpověď 503 nese stav, proto ne apiJson):
 * server, databáze, migrace, plánovač a poslední záloha. Žádná business data.
 */
export default function ServerStatusPage() {
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const res = await apiFetch("/health", { cache: "no-store" });
      setHealth((await res.json()) as Health);
      setError(null);
    } catch {
      setError("Server neodpovídá – Hub je nedostupný nebo telefon nemá spojení.");
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 30000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load]);

  const rows = health ? statusRows(health) : [];
  const version = health ? versionLabel(health) : null;

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Systém</HudLabel>}
        title="Stav serveru"
        subtitle="Jestli Hub běží, databáze, plánovač a poslední záloha. Obnovuje se každých 30 s."
        actions={<Button variant="secondary" busy={busy} busyLabel="Kontroluji…" onClick={() => void load()} data-server-refresh="">Zkontrolovat</Button>}
      />
      {error && !health ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !health ? (
        <LoadingState lines={4} label="Zjišťuji stav serveru…" />
      ) : (
        <Card data-server-status={health.status}>
          {error ? <p role="status" className="mb-3 text-sm text-danger">{error}</p> : null}
          <dl className="divide-y divide-line-subtle">
            {rows.map((r) => (
              <div key={r.key} className="flex items-center justify-between gap-3 py-2.5" data-server-row={r.key}>
                <dt className="text-sm text-ink-2">{r.label}</dt>
                <dd><StatusBadge tone={r.tone} dot={r.key === "overall"}>{r.value}</StatusBadge></dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs text-ink-muted">
            {version ? `Verze ${version} · ` : ""}Počítač: <TextLink href="/devices">stránka Počítač</TextLink> · <TextLink href="/system-health">Zdraví Hubu</TextLink>
          </p>
        </Card>
      )}
      {/* MRK-249: aktivní provozní chyby (po přihlášení) */}
      <div className="mt-6">
        <OpsErrorsCard />
      </div>
      {/* MRK-247: stav a čerstvost externích integrací */}
      <div className="mt-6">
        <IntegrationsCard />
      </div>
      {/* MRK-273: read-only kontrola konzistence dat (na požádání) */}
      <div className="mt-6">
        <ConsistencyCard />
      </div>
      {/* MRK-85: diagnostika (jen čísla, po přihlášení) */}
      <div className="mt-6">
        <DiagnosticsCard />
      </div>
    </ContentContainer>
  );
}
