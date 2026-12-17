"use client";

import { useState } from "react";
import { Button, Card, CardHeader, ErrorState, LoadingState, StatusBadge, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { cx } from "@/lib/ui";
import { PARAM_LABELS, editableParams, formatParam, intervalLabel, parseParam, ruleStatus, type WatchRule } from "@/lib/watchRules";

type RulesResponse = { rules: WatchRule[] };
type Patch = { enabled?: boolean; push?: boolean; params?: Record<string, number> };

/**
 * MRK-170: Nastavení → Hlídání. Deterministická pravidla Proactive Engine (bez AI): zapnutí, push u důležitých
 * upozornění a parametry. Vypnutí pravidla jeho otevřená upozornění vyřeší; změna se zapíše do Aktivity.
 */
export function WatchRulesCard() {
  const resource = useApiResource<RulesResponse>("/watch/rules");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(rule: WatchRule, patch: Patch) {
    if (busy) return;
    setBusy(rule.id);
    setError(null);
    try {
      const data = await apiJson<RulesResponse>(`/watch/rules/${encodeURIComponent(rule.id)}`, jsonBody("PATCH", patch));
      resource.setData(data);
    } catch (err) {
      setError(errorMessage(err, "Změnu se nepodařilo uložit."));
    } finally {
      setBusy(null);
    }
  }

  const rules = resource.data?.rules ?? [];

  return (
    <Card aria-labelledby="settings-watch-title" data-testid="watch-rules" id="hlidani">
      <CardHeader
        title={<span id="settings-watch-title">Hlídání</span>}
        icon="bell"
        description="Pevná pravidla, která hlídají termíny, absence a cíle. Počítá je kód, ne AI. Vypnutím pravidla se jeho upozornění uzavřou."
      />
      {resource.loading ? (
        <LoadingState label="Načítám pravidla…" />
      ) : resource.error ? (
        <ErrorState message={resource.error} onRetry={() => void resource.reload()} />
      ) : (
        <ul className="mt-3 divide-y divide-line">
          {rules.map((rule) => (
            <RuleRow key={rule.id} rule={rule} busy={busy !== null} onSave={(patch) => void save(rule, patch)} />
          ))}
        </ul>
      )}
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </Card>
  );
}

function RuleRow({ rule, busy, onSave }: { rule: WatchRule; busy: boolean; onSave: (patch: Patch) => void }) {
  const disabled = busy || !rule.available;
  const status = ruleStatus(rule);
  const tone = !rule.available || !rule.enabled ? "neutral" : rule.last_error ? "danger" : rule.open > rule.snoozed ? "warning" : "success";
  return (
    <li className="py-3 first:pt-0 last:pb-0" data-testid={`watch-rule-${rule.id}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink">{rule.label}</p>
          <p className="mt-0.5 text-xs text-ink-muted">{rule.description}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
            <StatusBadge tone={tone}>{status}</StatusBadge>
            <span>
              Kontrola {intervalLabel(rule.interval_minutes)}
              {rule.last_evaluated_at ? `, naposledy ${formatDateTime(rule.last_evaluated_at)}` : ""}
            </span>
          </div>
        </div>
        <Switch
          checked={rule.enabled}
          disabled={disabled}
          label={`${rule.label}: ${rule.enabled ? "zapnuto" : "vypnuto"}`}
          testId={`watch-toggle-${rule.id}`}
          onChange={() => onSave({ enabled: !rule.enabled })}
        />
      </div>
      {rule.enabled && rule.available ? (
        <div className="mt-2 flex flex-wrap items-end gap-x-6 gap-y-2">
          <label className="flex items-center gap-2 text-xs text-ink-2">
            <Switch
              checked={rule.push}
              disabled={disabled}
              label={`Push u důležitých: ${rule.push ? "zapnuto" : "vypnuto"}`}
              testId={`watch-push-${rule.id}`}
              onChange={() => onSave({ push: !rule.push })}
            />
            Push u důležitých
          </label>
          {editableParams(rule).map(([key, value]) => (
            <ParamField key={`${key}:${value}`} paramKey={key} value={value} disabled={disabled} ruleId={rule.id}
              onSave={(next) => onSave({ params: { [key]: next } })} />
          ))}
        </div>
      ) : null}
    </li>
  );
}

function ParamField({ paramKey, value, disabled, ruleId, onSave }: {
  paramKey: string; value: number; disabled: boolean; ruleId: string; onSave: (value: number) => void;
}) {
  const meta = PARAM_LABELS[paramKey];
  const [raw, setRaw] = useState(formatParam(value));
  const parsed = parseParam(paramKey, raw);
  const invalid = parsed === null;
  const changed = !invalid && parsed !== value;
  const inputId = `watch-param-${ruleId}-${paramKey}`;
  return (
    <div className="flex items-end gap-2">
      <div className="space-y-1">
        <label htmlFor={inputId} className="block text-xs text-ink-2">
          {meta.label} ({meta.unit})
        </label>
        <input
          id={inputId}
          data-testid={inputId}
          inputMode={meta.integer ? "numeric" : "decimal"}
          className={cx(fieldClass, "w-24")}
          value={raw}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          onChange={(event) => setRaw(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && changed) onSave(parsed);
          }}
        />
      </div>
      {changed ? (
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => onSave(parsed)}>
          Uložit
        </Button>
      ) : invalid ? (
        <span className="pb-2 text-xs text-danger">
          {formatParam(meta.min)}–{formatParam(meta.max)}
        </span>
      ) : null}
    </div>
  );
}

function Switch({ checked, disabled, label, testId, onChange }: {
  checked: boolean; disabled: boolean; label: string; testId: string; onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-testid={testId}
      onClick={onChange}
      className={cx(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
        "disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "border-accent/60 bg-accent/25" : "border-line bg-surface-2",
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          "absolute h-4 w-4 rounded-full transition-transform",
          checked ? "translate-x-[22px] bg-accent-strong" : "translate-x-[3px] bg-ink-muted",
        )}
      />
    </button>
  );
}
