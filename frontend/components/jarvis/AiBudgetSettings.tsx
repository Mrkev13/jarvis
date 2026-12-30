"use client";

import { useState } from "react";
import { Button, Card, CardHeader, ErrorState, LoadingState, Progress, StatusBadge, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import {
  LIMIT_FIELDS, blockedConfigured, parseLimit, parseModels, usageText, usageTone,
  type AiBudget, type BudgetLimitKey,
} from "@/lib/jarvisBudget";

/**
 * MRK-258: Jarvis → Limity AI. Tvrdé denní a měsíční limity volání a tokenů a seznam povolených modelů. Hub je hlídá
 * před každým voláním modelu (chat, přehledy, Vision); po vyčerpání se model nevolá a deterministické funkce běží dál.
 * Počty jsou lokální odhad Hubu, ne faktura poskytovatele.
 */
export function AiBudgetSettings() {
  const resource = useApiResource<AiBudget>("/ai/budget");
  const [drafts, setDrafts] = useState<Partial<Record<BudgetLimitKey, string>>>({});
  const [modelsDraft, setModelsDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const data = resource.data;
  if (resource.loading && !data) return <LoadingState lines={3} label="Načítám limity AI…" />;
  if (!data) return <ErrorState message={resource.error ?? "Limity AI nejsou dostupné."} onRetry={() => void resource.reload()} />;

  const values = Object.fromEntries(
    LIMIT_FIELDS.map(({ key }) => [key, drafts[key] === undefined ? data[key] : parseLimit(drafts[key]!, data.max_limits[key])]),
  ) as Record<BudgetLimitKey, number | null>;
  const models = modelsDraft === null ? data.allowed_models : parseModels(modelsDraft);
  const valid = models !== null && LIMIT_FIELDS.every(({ key }) => values[key] !== null);
  const dirty = modelsDraft !== null || Object.keys(drafts).length > 0;
  const blocked = blockedConfigured(data);

  async function save() {
    if (!valid || !models) return;
    setBusy(true);
    setError(null);
    try {
      resource.setData(await apiJson<AiBudget>("/ai/budget", jsonBody("PUT", { ...values, allowed_models: models })));
      setDrafts({});
      setModelsDraft(null);
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err, "Limity se nepodařilo uložit."));
    } finally {
      setBusy(false);
    }
  }

  const rows = [
    { label: "Dnes · volání", used: data.usage.day.calls, limit: data.daily_calls },
    { label: "Dnes · tokeny", used: data.usage.day.tokens, limit: data.daily_tokens },
    { label: "Měsíc · volání", used: data.usage.month.calls, limit: data.monthly_calls },
    { label: "Měsíc · tokeny", used: data.usage.month.tokens, limit: data.monthly_tokens },
  ];

  return (
    <Card as="section" aria-labelledby="jarvis-budget-title" data-testid="jarvis-budget">
      <CardHeader as="h2" title={<span id="jarvis-budget-title">Limity AI</span>}
        actions={<StatusBadge tone={data.provider.allowed ? "success" : "danger"} dot>
          {data.provider.allowed ? `poskytovatel ${data.provider.host}` : "poskytovatel není povolený"}
        </StatusBadge>} />
      <p className="text-sm text-ink-muted">
        Hub hlídá každé volání modelu (chat, Denní a Týdenní přehled, Obrazovka z PC). Po dosažení limitu se model
        <strong className="text-ink"> nezavolá</strong> – vše, co jde spočítat bez AI, funguje dál. Volá se jen
        povolený poskytovatel a modely ze seznamu níže; jinam se nic automaticky nepřepíná.
      </p>
      <p className="mt-2 rounded-md border border-border px-3 py-2 text-xs text-ink-muted" data-testid="jarvis-budget-disclaimer">
        {data.disclaimer}
      </p>

      <ul className="mt-4 grid gap-3 sm:grid-cols-2" aria-label="Využití limitů" data-testid="jarvis-budget-usage">
        {rows.map((r) => (
          <li key={r.label} className="min-w-0">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <span className="text-ink">{r.label}</span>
              <span className="text-xs text-ink-muted tabular-nums">{usageText(r.used, r.limit)}</span>
            </div>
            <Progress size="sm" className="mt-1" tone={usageTone(r.used, r.limit)} label={r.label}
              value={r.limit > 0 ? Math.min(100, (r.used / r.limit) * 100) : 100} />
          </li>
        ))}
      </ul>

      {error ? <div className="mt-4"><ErrorState message={error} /></div> : null}
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {LIMIT_FIELDS.map(({ key, label }) => (
          <label key={key} className="flex flex-col gap-1 text-sm text-ink-muted">
            {label}
            <input inputMode="numeric" value={drafts[key] ?? String(data[key])} aria-invalid={values[key] === null}
              data-testid={`jarvis-budget-${key}`}
              onChange={(e) => { setSaved(false); setDrafts((d) => ({ ...d, [key]: e.target.value })); }}
              className={`${fieldClass} w-full`} />
            {values[key] === null ? <span className="text-xs text-danger">Celé číslo 0–{data.max_limits[key].toLocaleString("cs-CZ")}.</span> : null}
          </label>
        ))}
      </div>
      <label className="mt-4 flex flex-col gap-1 text-sm text-ink-muted">
        Povolené modely (jeden na řádek) – jen ty, u kterých máš ověřené bezplatné použití
        <textarea rows={3} value={modelsDraft ?? data.allowed_models.join("\n")} aria-invalid={models === null}
          data-testid="jarvis-budget-models"
          onChange={(e) => { setSaved(false); setModelsDraft(e.target.value); }}
          className={`${fieldClass} w-full font-mono text-xs`} />
        {models === null ? <span className="text-xs text-danger">Max. 10 modelů, bez mezer v názvu.</span> : null}
      </label>
      {blocked.length > 0 ? (
        <p className="mt-2 text-xs text-warning" data-testid="jarvis-budget-blocked">
          Nakonfigurovaný, ale nepovolený model: {blocked.join(", ")} – jeho volání Hub zablokuje.
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button size="sm" busy={busy} busyLabel="Ukládám…" disabled={!dirty || !valid} onClick={() => void save()}>
          Uložit limity
        </Button>
        {saved && !dirty ? <span className="text-xs text-success" role="status">Uloženo</span> : null}
      </div>
    </Card>
  );
}
