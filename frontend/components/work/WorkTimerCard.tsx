"use client";

/**
 * MRK-240: časovač směny na stránce Práce (PC i telefon). Start, pauza, pokračování, náhled před uložením
 * s ruční korekcí hodin a zahození. Stav drží server (`/work/timer`); karta se obnoví po události `work.timer.*`,
 * takže časovač spuštěný na jiném zařízení nebo z draka se tu ukáže sám.
 */
import { useEffect, useState } from "react";
import { Button, Card, CardHeader, ErrorState, FormField, fieldClass, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { useDomainEvents } from "@/hooks/useDomainEvents";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatCzkExact, formatDate, formatNumber } from "@/lib/format";
import {
  formatDuration,
  isCorrection,
  isTimerEvent,
  liveElapsedSeconds,
  previewStillValid,
  statusLabel,
  type WorkTimerView,
} from "@/lib/workTimer";
import { estimateEarnings } from "@/lib/work";

export function WorkTimerCard({ onSaved }: { onSaved: () => void | Promise<void> }) {
  const res = useApiResource<WorkTimerView>("/work/timer");
  const view = res.data;
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // id časovače, ke kterému je náhled otevřený (null = zavřený)
  const [previewTimerId, setPreviewTimerId] = useState<string | null>(null);
  const [hours, setHours] = useState("");
  const [project, setProject] = useState("");
  const [rate, setRate] = useState("");
  const [description, setDescription] = useState("");

  const status = view?.status ?? "idle";
  const timerId = view?.timer?.id ?? null;
  // náhled zmizí, když časovač mezitím uložilo / zahodilo / rozběhlo jiné zařízení nebo běží jiný časovač
  const preview = previewStillValid(previewTimerId, view);

  useEffect(() => {
    if (status !== "running") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [status]);

  useDomainEvents({
    onEvent: (e) => {
      if (isTimerEvent(e.type)) void res.reload();
    },
    onReset: () => void res.reload(),
  });

  const elapsed = liveElapsedSeconds(view, now);

  async function run(action: string, body?: Record<string, unknown>) {
    setBusy(action);
    setError(null);
    try {
      const next = await apiJson<WorkTimerView>(`/work/timer/${action}`, jsonBody("POST", body ?? { timer_id: timerId }));
      res.setData(next);
      return next;
    } catch (err) {
      setError(errorMessage(err, "Časovač se nepodařilo ovládat."));
      void res.reload();
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function openPreview() {
    let current = view;
    if (status === "running") current = await run("pause");
    if (!current?.preview) return;
    setHours(String(current.preview.hours));
    setProject(current.preview.project);
    setRate(current.preview.hourly_rate ? String(current.preview.hourly_rate) : "");
    setDescription("");
    setPreviewTimerId(current.timer?.id ?? null);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const measured = view?.preview?.hours ?? 0;
    const parsed = Number.parseFloat(hours.replace(",", "."));
    const rateNum = rate ? Number.parseFloat(rate.replace(",", ".")) : 0;
    if (!preview) return;
    const saved = await run("finish", {
      timer_id: previewTimerId,
      project: project.trim(),
      description: description.trim(),
      hourly_rate: Number.isFinite(rateNum) ? rateNum : 0,
      hours: isCorrection(hours, measured) && Number.isFinite(parsed) ? parsed : null,
    });
    if (saved) {
      setPreviewTimerId(null);
      await onSaved();
    }
  }

  const tone = status === "running" ? "success" : status === "paused" ? "warning" : "neutral";
  const measuredHours = view?.preview?.hours ?? 0;
  const estimate = estimateEarnings(hours, rate);

  return (
    <Card as="section" aria-labelledby="work-timer-title">
      <CardHeader
        title={<span id="work-timer-title">Časovač směny</span>}
        actions={<StatusBadge tone={tone}>{statusLabel(status)}</StatusBadge>}
        description="Spustíš ho tady, na telefonu nebo z draka – běží jen jeden."
      />
      {error ? <ErrorState message={error} /> : null}
      {res.status === "error" && !view ? (
        <ErrorState message={res.error || "Stav časovače se nepodařilo načíst."} onRetry={() => void res.reload()} />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-3xl font-semibold tabular-nums text-ink" aria-live="off" data-work-timer-elapsed>
              {formatDuration(elapsed)}
            </div>
            {view?.timer ? (
              <p className="text-xs text-ink-muted">
                Směna ze dne {formatDate(view.preview?.date ?? "")}
                {view.timer.pauses ? ` · pauzy: ${view.timer.pauses}` : ""}
              </p>
            ) : null}
          </div>
          {!preview ? (
            <div className="flex flex-wrap gap-2">
              {status === "idle" ? (
                <Button variant="primary" busy={busy === "start"} busyLabel="Spouštím…" disabled={!view}
                  onClick={() => void run("start", {})}>
                  Začít směnu
                </Button>
              ) : null}
              {status === "running" ? (
                <Button variant="secondary" busy={busy === "pause"} busyLabel="Pozastavuji…" onClick={() => void run("pause")}>
                  Pauza
                </Button>
              ) : null}
              {status === "paused" ? (
                <Button variant="secondary" busy={busy === "resume"} busyLabel="Pokračuji…" onClick={() => void run("resume")}>
                  Pokračovat
                </Button>
              ) : null}
              {status !== "idle" ? (
                <Button variant="primary" disabled={busy !== null} onClick={() => void openPreview()}>
                  Ukončit
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {preview && view?.preview ? (
        <form onSubmit={save} className="mt-4 space-y-4 border-t border-line-subtle pt-4" aria-label="Náhled směny">
          <p className="text-sm text-ink-2">
            Naměřeno <span className="font-medium tabular-nums">{formatNumber(measuredHours, 2)} h</span>. Časovač je
            pozastavený, dokud směnu neuložíš nebo nezahodíš.
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label="Hodiny" hint={isCorrection(hours, measuredHours) ? "Ruční korekce – zapíše se do Aktivity" : undefined}
              error={view.preview.too_long && !isCorrection(hours, measuredHours) ? "Víc než 24 h – oprav hodiny." : undefined}>
              {(p) => (
                <input {...p} type="number" inputMode="decimal" min="0.01" max="24" step="0.01" value={hours}
                  onChange={(e) => setHours(e.target.value)} className={fieldClass} />
              )}
            </FormField>
            <FormField label="Projekt" hint="Nepovinné">
              {(p) => <input {...p} type="text" value={project} onChange={(e) => setProject(e.target.value)} className={fieldClass} />}
            </FormField>
            <FormField label="Hodinová sazba (Kč)" hint="Nepovinné">
              {(p) => (
                <input {...p} type="number" inputMode="decimal" min="0" value={rate}
                  onChange={(e) => setRate(e.target.value)} className={fieldClass} />
              )}
            </FormField>
            <FormField label="Popis" hint="Nepovinné">
              {(p) => <input {...p} type="text" value={description} onChange={(e) => setDescription(e.target.value)} className={fieldClass} />}
            </FormField>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-ink-muted" aria-live="polite">
              {estimate !== null ? <>Odhad výdělku: <span className="font-medium tabular-nums text-ink">{formatCzkExact(estimate)}</span></> : null}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" busy={busy === "discard"} busyLabel="Zahazuji…" disabled={busy !== null && busy !== "discard"}
                onClick={() => void run("discard", { timer_id: previewTimerId }).then((v) => v && setPreviewTimerId(null))}>
                Zahodit
              </Button>
              <Button variant="secondary" disabled={busy !== null}
                onClick={() => void run("resume", { timer_id: previewTimerId }).then((v) => v && setPreviewTimerId(null))}>
                Pokračovat
              </Button>
              <Button type="submit" variant="primary" busy={busy === "finish"} busyLabel="Ukládám…" disabled={busy !== null && busy !== "finish"}>
                Uložit směnu
              </Button>
            </div>
          </div>
        </form>
      ) : null}
    </Card>
  );
}
