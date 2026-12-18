"use client";

import { useEffect, useRef, useState } from "react";

import { Button, Card, CardHeader, EmptyState, ErrorState, LoadingState, StatusBadge, Tabs } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiFetch } from "@/lib/api";
import {
  applyUpdate,
  FEEDBACK_STATUSES,
  fetchScenario,
  listPath,
  scenarioFile,
  traceSummary,
  updateReport,
  type FeedbackList,
  type FeedbackReport,
  type FeedbackStatus,
} from "@/lib/aiFeedback";
import { formatDateTime } from "@/lib/format";
import type { Tone } from "@/lib/ui";

const TONE: Record<FeedbackStatus, Tone> = { new: "warning", test: "info", resolved: "success" };

/**
 * MRK-168: přehled nahlášených špatných odpovědí. U každé: dotaz, odpověď, poznámka a jak Jarvis vybíral nástroje.
 * Uživatel vybere, jaký nástroj měl Jarvis použít, převede nahlášení na test a stáhne scénář pro
 * `backend/tests/ai_scenarios/`; po opravě ho označí jako vyřešené.
 */
export function FeedbackReports() {
  const [filter, setFilter] = useState<FeedbackStatus>("new");
  // stav filtruje server (před limitem výpisu); počty v záložkách jsou globální
  const resource = useApiResource<FeedbackList>(listPath(filter));
  const list = resource.data;
  // uložení může doběhnout až po přepnutí záložky – pracuj vždy s aktuálním výpisem a záložkou, ne se stavem z kliknutí
  const latest = useRef({ resource, filter });
  useEffect(() => {
    latest.current = { resource, filter };
  });

  if (resource.status === "loading" && !list) return <LoadingState lines={3} label="Načítám nahlášené odpovědi…" />;
  if (resource.status === "error" && !list) {
    return <ErrorState message={resource.error ?? "Nahlášené odpovědi se nepodařilo načíst."} onRetry={() => void resource.reload()} />;
  }
  if (!list) return null;

  // při přepnutí záložky může chvíli zůstat výpis předchozího stavu – ukazuj jen odpovídající položky
  const shown = list.reports.filter((r) => r.status === filter);
  const replace = (report: FeedbackReport) => {
    const { resource: current, filter: shown } = latest.current;
    if (current.data) current.setData(applyUpdate(current.data, shown, report));
    void current.reload(); // počty a výpis znovu ze serveru (mohl se mezitím načíst jiný stav)
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted">
        Odpovědi, které jsi v chatu označil jako špatné. Vyber, jaký nástroj měl Jarvis použít, a stáhni regresní
        scénář – test pak hlídá, aby se chyba nevrátila.
      </p>
      <Tabs
        id="ai-feedback"
        label="Stav nahlášení"
        items={FEEDBACK_STATUSES.map((s) => ({ ...s, count: list.counts[s.value] ?? 0 }))}
        value={filter}
        onChange={setFilter}
      />
      <div role="tabpanel" id="ai-feedback-panel" aria-labelledby={`ai-feedback-${filter}`}>
        {shown.length === 0 && resource.status === "loading" ? (
          <LoadingState lines={2} label="Načítám nahlášené odpovědi…" />
        ) : shown.length === 0 ? (
          <Card>
            <EmptyState>
              <span className="block text-sm text-ink-muted">
                {filter === "new" ? "Žádná nová nahlášení. Špatnou odpověď nahlásíš v chatu tlačítkem „Špatná odpověď“." : "Tady zatím nic není."}
              </span>
            </EmptyState>
          </Card>
        ) : (
          <ul className="space-y-3" aria-label="Nahlášené odpovědi">
            {shown.map((r) => (
              <ReportItem key={r.id} report={r} tools={list.tools} onChange={replace} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function ReportItem({ report: r, tools, onChange }: { report: FeedbackReport; tools: string[]; onChange: (r: FeedbackReport) => void }) {
  const [expected, setExpected] = useState<string[]>(r.expected_tools);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function save(patch: { status?: FeedbackStatus; expected_tools?: string[] }, ok: string) {
    setBusy(ok);
    setMessage(null);
    const out = await updateReport(r.id, patch, apiFetch);
    setBusy(null);
    if (out.ok) {
      onChange(out.data);
      setMessage({ ok: true, text: ok });
    } else setMessage({ ok: false, text: out.message });
  }

  async function download() {
    setBusy("scenario");
    setMessage(null);
    const out = await fetchScenario(r.id, apiFetch);
    setBusy(null);
    if (!out.ok) {
      setMessage({ ok: false, text: out.message });
      return;
    }
    const file = scenarioFile(out.data);
    const url = URL.createObjectURL(new Blob([file.text], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.click();
    URL.revokeObjectURL(url);
    setMessage({ ok: true, text: `Scénář ${file.name} stažený – ulož ho do backend/tests/ai_scenarios/.` });
  }

  const dirty = expected.join(",") !== r.expected_tools.join(",");
  const toggle = (name: string) => setExpected((xs) => (xs.includes(name) ? xs.filter((x) => x !== name) : [...xs, name].slice(0, 5)));

  return (
    <li>
      <Card data-feedback-report={r.id}>
        <CardHeader
          as="h3"
          title={`Nahlášení #${r.id}`}
          description={r.created_at ? formatDateTime(r.created_at) : undefined}
          actions={<StatusBadge tone={TONE[r.status]}>{r.status_label}</StatusBadge>}
        />
        <dl className="mt-3 space-y-2 text-sm">
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-faint">Dotaz</dt>
            <dd className="whitespace-pre-wrap break-words text-ink">
              {r.redacted ? <span className="text-ink-muted">Neuloženo – dotaz se týkal Finance.</span> : r.question ?? "—"}
            </dd>
          </div>
          {!r.redacted ? (
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-faint">Odpověď</dt>
              <dd className="line-clamp-4 whitespace-pre-wrap break-words text-ink-2">{r.answer ?? "—"}</dd>
            </div>
          ) : null}
          {r.note ? (
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-faint">Co bylo špatně</dt>
              <dd className="whitespace-pre-wrap break-words text-ink">{r.note}</dd>
            </div>
          ) : null}
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-faint">Jak Jarvis rozhodl</dt>
            <dd>
              <ul className="space-y-0.5 break-words font-mono text-xs text-ink-2">
                {traceSummary(r.trace).map((row) => (
                  <li key={row}>{row}</li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>

        {!r.redacted ? (
          <fieldset className="mt-4">
            <legend className="mb-1.5 text-sm font-medium text-ink">Jaký nástroj měl Jarvis použít?</legend>
            <div className="flex flex-wrap gap-1.5">
              {tools.map((name) => {
                const on = expected.includes(name);
                return (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggle(name)}
                    className={
                      "min-h-8 rounded-full border px-2.5 font-mono text-xs transition-colors pointer-coarse:min-h-10 " +
                      (on ? "border-accent bg-accent/15 text-ink" : "border-line text-ink-muted hover:bg-hover hover:text-ink")
                    }
                  >
                    {name}
                  </button>
                );
              })}
            </div>
          </fieldset>
        ) : null}

        {message ? (
          <p role={message.ok ? "status" : "alert"} className={"mt-3 text-sm " + (message.ok ? "text-success" : "text-danger")}>
            {message.text}
          </p>
        ) : null}

        <div className="mt-4 flex flex-wrap gap-2">
          {!r.redacted && dirty ? (
            <Button size="sm" variant="secondary" busy={busy === "Uloženo."} onClick={() => void save({ expected_tools: expected }, "Uloženo.")}>
              Uložit nástroje
            </Button>
          ) : null}
          {r.status === "new" && !r.redacted ? (
            <Button
              size="sm"
              variant="primary"
              disabled={!expected.length}
              busy={busy === "Převedeno na test."}
              onClick={() => void save({ expected_tools: expected, status: "test" }, "Převedeno na test.")}
            >
              Převést na test
            </Button>
          ) : null}
          {r.scenario_available ? (
            <Button size="sm" variant="secondary" busy={busy === "scenario"} onClick={() => void download()}>
              Stáhnout scénář
            </Button>
          ) : null}
          {r.status !== "resolved" ? (
            <Button size="sm" variant="success" busy={busy === "Vyřešeno."} onClick={() => void save({ status: "resolved" }, "Vyřešeno.")}>
              Vyřešeno
            </Button>
          ) : (
            <Button size="sm" variant="ghost" busy={busy === "Vráceno mezi nové."} onClick={() => void save({ status: "new" }, "Vráceno mezi nové.")}>
              Znovu otevřít
            </Button>
          )}
        </div>
      </Card>
    </li>
  );
}
