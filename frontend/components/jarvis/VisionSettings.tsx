"use client";

import { useState } from "react";
import { Button, Card, CardHeader, ErrorState, LoadingState, StatusBadge, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { MAX_DAILY_LIMIT, parseDailyLimit, statusText, usageLabel, type VisionSettings as Settings } from "@/lib/jarvisVision";

/**
 * MRK-207: Jarvis → Obrazovka z PC. Výchozí vypnuto. Po zapnutí může drak na PC poslat jeden snímek obrazovky
 * s otázkou; Hub ho pošle vision modelu bez nástrojů, snímek nikam neukládá a do chatu zapíše jen otázku a odpověď.
 */
export function VisionSettings() {
  const resource = useApiResource<Settings>("/devices/vision");
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const data = resource.data;
  if (resource.loading && !data) return <LoadingState lines={2} label="Načítám nastavení…" />;
  if (!data) {
    return <ErrorState message={resource.error ?? "Nastavení není dostupné (modul Počítač je možná vypnutý)."} onRetry={() => void resource.reload()} />;
  }
  const limitText = limitDraft ?? String(data.daily_limit);
  const limit = parseDailyLimit(limitText);
  const status = statusText(data);

  async function save(enabled: boolean, dailyLimit: number) {
    setBusy(true);
    setError(null);
    try {
      resource.setData(await apiJson<Settings>("/devices/vision", jsonBody("PUT", { enabled, daily_limit: dailyLimit })));
      setLimitDraft(null);
    } catch (err) {
      setError(errorMessage(err, "Nastavení se nepodařilo uložit."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card as="section" aria-labelledby="jarvis-vision-title" data-testid="jarvis-vision">
      <CardHeader as="h2" title={<span id="jarvis-vision-title">Analýza obrazovky z PC</span>}
        actions={<StatusBadge tone={status.tone} dot>{status.label}</StatusBadge>} />
      <p className="text-sm text-ink-muted">
        Drak na PC ti na požádání pošle jeden snímek obrazovky s otázkou. Hub ho jen předá vision modelu (bez nástrojů –
        nic nezmění), <strong className="text-ink">snímek nikam neukládá</strong> a do chatu zapíše jen otázku
        a odpověď.
      </p>
      {!data.model_configured ? (
        <p className="mt-3 text-sm text-warning" data-testid="jarvis-vision-model">
          Na serveru chybí model (proměnná GROQ_VISION_MODEL) – dokud ho správce nenastaví, analýza nepůjde.
        </p>
      ) : null}
      {error ? <ErrorState message={error} /> : null}
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="flex items-center gap-2 text-sm text-ink">
          <input type="checkbox" checked={data.enabled} disabled={busy || limit === null}
            onChange={(e) => limit !== null && void save(e.target.checked, limit)} />
          Povolit analýzu obrazovky
        </label>
        <label className="flex flex-col gap-1 text-sm text-ink-muted">
          Denní limit snímků
          <input inputMode="numeric" value={limitText} aria-invalid={limit === null}
            onChange={(e) => setLimitDraft(e.target.value)} className={`${fieldClass} w-24`} />
        </label>
        <Button size="sm" variant="secondary" busy={busy} busyLabel="Ukládám…"
          disabled={limit === null || limit === data.daily_limit} onClick={() => limit !== null && void save(data.enabled, limit)}>
          Uložit limit
        </Button>
      </div>
      {limit === null ? <p className="mt-2 text-xs text-danger">Limit musí být celé číslo 1–{MAX_DAILY_LIMIT}.</p> : null}
      <p className="mt-3 text-xs text-ink-muted" data-testid="jarvis-vision-usage">
        {usageLabel(data)} · max. {data.limits.max_side} px a 1,5 MB na snímek
      </p>
    </Card>
  );
}
