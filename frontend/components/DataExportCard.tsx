"use client";

import { useState } from "react";
import { Button, Card, CardHeader, ErrorState, FormField, LoadingState, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiFetch, jsonBody } from "@/lib/api";
import {
  FINANCE_ID, FORMAT_LABELS, datasetSummary, exportBody, exportChoices, exportErrorMessage, exportPath,
  filenameFromDisposition, periodError, type ExportCatalog, type ExportFormat,
} from "@/lib/dataExport";

/**
 * MRK-241: Nastavení → Export dat. Čitelná kopie vybraného modulu a období (JSON nebo CSV v ZIPu s manifestem) –
 * ne záloha. Finance jen samostatně po znovuzadání PINu; export se zapíše do Aktivity (jen počty).
 */
export function DataExportCard() {
  const resource = useApiResource<ExportCatalog>("/exports");
  const [moduleId, setModuleId] = useState("");
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const choices = exportChoices(resource.data);
  const selected = choices.find((m) => m.id === moduleId) ?? choices[0];
  const isFinance = selected?.id === FINANCE_ID;
  const maxDays = resource.data?.limits.max_period_days ?? 3700;
  const invalid = periodError(from, to, maxDays);

  async function download() {
    if (!selected || busy || invalid) return;
    if (isFinance && !pin) {
      setError("Export Finance vyžaduje PIN.");
      return;
    }
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await apiFetch(exportPath(selected.id), jsonBody("POST", exportBody(selected.id, format, from, to, pin)));
      if (!res.ok) {
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          // ne-JSON tělo – obecná hláška níže
        }
        setError(exportErrorMessage(res.status, body));
        return;
      }
      const blob = await res.blob();
      const name = filenameFromDisposition(res.headers.get("content-disposition"), `standa-hub-${selected.id}.${format === "csv" ? "zip" : "json"}`);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      const rows = res.headers.get("x-export-rows");
      setDone(`Staženo: ${name}${rows ? ` · ${rows} záznamů` : ""}`);
      setPin("");
    } catch {
      setError("Nepodařilo se spojit se serverem.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card aria-labelledby="settings-export-title" data-export-card="" id="export">
      <CardHeader
        title={<span id="settings-export-title">Export dat</span>}
        description="Kopie dat vybraného modulu pro vlastní analýzu – není to záloha. Časy v UTC, dny podle Prahy, UTF-8."
      />
      {resource.loading ? (
        <LoadingState lines={2} className="mt-3" />
      ) : resource.error ? (
        <ErrorState message={resource.error} onRetry={resource.reload} className="mt-3" />
      ) : !choices.length ? (
        <p className="mt-3 text-sm text-ink-muted">Žádný zapnutý modul teď nemá co exportovat.</p>
      ) : (
        <div className="mt-3 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="Modul" hint={datasetSummary(selected)}>
              {(props) => (
                <select
                  {...props}
                  className={fieldClass}
                  value={selected?.id ?? ""}
                  data-export-module=""
                  onChange={(e) => {
                    setModuleId(e.target.value);
                    setError(null);
                    setDone(null);
                  }}
                >
                  {choices.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id === FINANCE_ID ? `${m.label} (s PINem)` : m.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField label="Formát">
              {(props) => (
                <select {...props} className={fieldClass} value={format} data-export-format=""
                  onChange={(e) => setFormat(e.target.value as ExportFormat)}>
                  {(resource.data?.formats ?? ["csv", "json"]).map((f) => (
                    <option key={f} value={f}>{FORMAT_LABELS[f] ?? f}</option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField label="Od (včetně)" hint="Prázdné = od začátku">
              {(props) => <input {...props} type="date" className={fieldClass} value={from} data-export-from=""
                onChange={(e) => setFrom(e.target.value)} />}
            </FormField>
            <FormField label="Do (včetně)" hint="Prázdné = do dneška" error={invalid ?? undefined}>
              {(props) => <input {...props} type="date" className={fieldClass} value={to} data-export-to=""
                onChange={(e) => setTo(e.target.value)} />}
            </FormField>
          </div>
          {isFinance ? (
            <FormField label="PIN" hint="Finance se exportuje jen samostatně a po znovuzadání PINu.">
              {(props) => <input {...props} type="password" inputMode="numeric" autoComplete="off" className={fieldClass}
                value={pin} data-export-pin="" onChange={(e) => setPin(e.target.value)} />}
            </FormField>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" busy={busy} busyLabel="Připravuji…" disabled={Boolean(invalid)} onClick={download}
              data-export-download="">
              Stáhnout export
            </Button>
            {resource.data ? (
              <span className="text-xs text-ink-muted">
                Nejvýš {resource.data.limits.max_rows.toLocaleString("cs-CZ")} záznamů · schéma v{resource.data.schema_version}
              </span>
            ) : null}
          </div>
          {error ? <p role="alert" className="text-sm text-danger" data-export-error="">{error}</p> : null}
          {done ? <p role="status" className="text-sm text-success" data-export-done="">{done}</p> : null}
        </div>
      )}
    </Card>
  );
}
