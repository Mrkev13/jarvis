"use client";

import { useState } from "react";
import { Button, Card, CardHeader, ErrorState, StatusBadge } from "@/components/ui";
import { useModuleAccess } from "@/hooks/useModules";
import { apiJson, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import {
  CONSISTENCY_PATH, FINANCE_CONSISTENCY_PATH, findingText, reportStatus, sortedChecks, type ConsistencyReport,
} from "@/lib/consistency";

/**
 * MRK-273: Systém → Kontrola dat. Read-only kontrola chybějících odkazů, duplicitních vazeb a neslučitelných stavů –
 * jen na požádání (tlačítko), nic neopravuje ani neukládá. Finance se kontrolují zvlášť (vlastní tlačítko, jen při
 * zapnutém modulu) a výsledek zůstává jen tady.
 */
export function ConsistencyCard() {
  const { access } = useModuleAccess();
  const financeOn = access.isAvailable("finance");
  const [core, setCore] = useState<ConsistencyReport | null>(null);
  const [finance, setFinance] = useState<ConsistencyReport | null>(null);
  const [busy, setBusy] = useState<"core" | "finance" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "core" | "finance") {
    setBusy(kind);
    setError(null);
    try {
      const report = await apiJson<ConsistencyReport>(kind === "core" ? CONSISTENCY_PATH : FINANCE_CONSISTENCY_PATH, { cache: "no-store" });
      if (kind === "core") setCore(report);
      else setFinance(report);
    } catch (e) {
      setError(errorMessage(e, "Kontrolu se nepodařilo spustit."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card id="kontrola-dat" className="scroll-mt-24" data-consistency="">
      <CardHeader
        title="Kontrola dat"
        icon="check"
        description="Hledá chybějící odkazy, duplicitní vazby a neslučitelné stavy. Jen čte – nic neopraví ani neuloží."
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" busy={busy === "core"} busyLabel="Kontroluji…" onClick={() => void run("core")} disabled={busy !== null}>
          {core ? "Zkontrolovat znovu" : "Zkontrolovat data"}
        </Button>
        {financeOn ? (
          <Button size="sm" variant="secondary" busy={busy === "finance"} busyLabel="Kontroluji…" onClick={() => void run("finance")}
            disabled={busy !== null} data-consistency-finance-run="">
            Zkontrolovat Finance zvlášť
          </Button>
        ) : null}
      </div>
      {error ? <ErrorState message={error} className="mt-3" /> : null}
      {core ? <Report report={core} title="Osobní data" kind="core" /> : null}
      {finance && financeOn ? <Report report={finance} title="Finance" kind="finance" /> : null}
    </Card>
  );
}

function Report({ report, title, kind }: { report: ConsistencyReport; title: string; kind: string }) {
  const status = reportStatus(report);
  return (
    <section className="mt-4 space-y-2" data-consistency-report={kind} aria-label={`Kontrola dat – ${title}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        <span className="flex items-center gap-2 text-xs text-ink-muted">
          {formatDateTime(report.checked_at)}
          <StatusBadge tone={status.tone} dot>{status.label}</StatusBadge>
        </span>
      </div>
      <ul className="space-y-1.5">
        {sortedChecks(report).map((c) => (
          <li key={c.key} data-consistency-check={c.key} data-consistency-status={c.status}
            className={c.status === "ok" ? "text-xs text-ink-muted" : "rounded-lg border border-line bg-surface-2 px-3 py-2"}>
            {c.status === "ok" ? (
              <span>✓ {c.label}: v pořádku</span>
            ) : (
              <>
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-ink">{c.label}</span>
                  <StatusBadge tone={c.status === "error" ? "danger" : "warning"}>{c.status === "error" ? "Selhalo" : "Nález"}</StatusBadge>
                </span>
                <span className="mt-0.5 block text-xs text-ink-2">{findingText(c, report.sample_limit)}</span>
                {c.status === "issues" ? <span className="block text-xs text-ink-muted">{c.hint}</span> : null}
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
