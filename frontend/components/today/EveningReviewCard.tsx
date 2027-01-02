"use client";

import Link from "next/link";
import { useState } from "react";
import { Button, Card, CardHeader, EmptyState, ErrorState, FormField, LoadingState, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import {
  isValidTime,
  moreLabel,
  normalizeEvening,
  reminderId,
  type EveningItem,
  type EveningReview,
  type EveningSettings,
} from "@/lib/eveningReview";

/**
 * MRK-256: Denní uzávěrka – večerní protějšek Denního přehledu. Všechno spočítal Hub (žádné AI); nic se samo
 * nepřepisuje: odložení připomínky na zítra je jen nabídka a provede se až kliknutím (stávající endpoint s auditem).
 */
export function EveningReviewCard({ onChanged }: { onChanged?: () => void }) {
  const resource = useApiResource<unknown>("/evening-review");
  const data = resource.data ? normalizeEvening(resource.data) : null;
  const [notice, setNotice] = useState<string | null>(null);

  if (resource.loading) return <LoadingState lines={2} label="Načítám uzávěrku…" />;
  if (resource.status === "error" || !data) {
    return <ErrorState message={resource.error ?? "Uzávěrku se nepodařilo načíst."} onRetry={() => void resource.reload()} />;
  }
  if (!data.featureEnabled) return null;

  const reload = async () => {
    await resource.reload();
    onChanged?.();
  };

  return (
    <Card aria-labelledby="today-evening-title" data-evening-review id="uzaverka" data-evening-due={data.due ? "1" : "0"}>
      <CardHeader
        title={<span id="today-evening-title">Denní uzávěrka</span>}
        icon="clock"
        description={
          data.settings.enabled
            ? data.due
              ? "Jak dopadl dnešek a co čeká zítra."
              : `Uzávěrka přijde v ${data.settings.time} (jedna notifikace denně). Náhled:`
            : "Uzávěrka je vypnutá – náhled je k dispozici kdykoli."
        }
      />
      {data.summary ? <p className="text-sm" data-evening-summary>{data.summary}</p> : null}
      {data.errors.length ? (
        <p role="status" className="mt-2 text-xs text-warning">Některá data se nepodařilo načíst – uzávěrka může být neúplná.</p>
      ) : null}
      {notice ? <p role="status" className="mt-2 text-xs text-ink-muted" data-evening-notice>{notice}</p> : null}

      {data.priorities.length ? <PrioritiesRecap data={data} /> : null}

      <div className="mt-3 grid gap-4 md:grid-cols-3">
        <Group title="Hotovo dnes" testid="done" items={data.done} total={data.doneCount} empty="Dnes nic odškrtnutého." />
        <OpenGroup data={data} onDone={reload} onNotice={setNotice} />
        <Group title="Zítra" testid="tomorrow" items={data.tomorrow} total={data.tomorrowCount} empty="Zítra žádný termín." />
      </div>

      <EveningSettingsForm settings={data.settings} onSaved={reload} />
    </Card>
  );
}

/** Ranní rituál: jak dopadly priority dne (vyhodnotil Hub). */
function PrioritiesRecap({ data }: { data: EveningReview }) {
  const done = data.priorities.filter((p) => p.done).length;
  return (
    <section aria-label="Priority dne" data-evening-group="priorities" className="mt-3">
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
        Priority dne ({done}/{data.priorities.length})
      </h3>
      <ul className="space-y-0.5">
        {data.priorities.map((p) => (
          <li key={p.ref} className="flex min-w-0 items-center gap-2 text-sm" data-evening-priority={p.ref} data-done={p.done ? "1" : "0"}>
            <span aria-hidden="true" className={p.done ? "text-success" : "text-warning"}>{p.done ? "✓" : "○"}</span>
            <span className="min-w-0 flex-1 break-words">
              {p.href ? <Link href={p.href} className="inline-flex min-h-10 items-center hover:underline">{p.title}</Link> : p.title}
            </span>
            <span className="text-xs text-ink-muted">{p.done ? "splněno" : "nesplněno"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ItemLine({ item }: { item: EveningItem }) {
  const label = item.time ? `${item.time} · ${item.title}` : item.title;
  return (
    <li className="min-w-0 break-words text-sm" data-evening-item={item.id}>
      {item.href ? <Link href={item.href} className="inline-flex min-h-10 items-center hover:underline">{label}</Link> : label}
    </li>
  );
}

function Group({ title, testid, items, total, empty }: { title: string; testid: string; items: EveningItem[]; total: number; empty: string }) {
  const more = moreLabel(items.length, total);
  return (
    <section aria-label={title} data-evening-group={testid}>
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">{title} ({total})</h3>
      {items.length ? (
        <ul className="space-y-0.5">
          {items.map((it) => <ItemLine key={it.id} item={it} />)}
          {more ? <li className="text-xs text-ink-muted">{more}</li> : null}
        </ul>
      ) : (
        <EmptyState compact>{empty}</EmptyState>
      )}
    </section>
  );
}

function OpenGroup({ data, onDone, onNotice }: { data: EveningReview; onDone: () => Promise<void>; onNotice: (m: string | null) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const suggestion = (ref: string) => data.suggestions.find((s) => s.ref === ref);
  const more = moreLabel(data.open.length, data.openCount);

  const snooze = async (ref: string) => {
    const s = suggestion(ref);
    const id = reminderId(ref);
    if (!s || id === null) return;
    setBusy(ref);
    onNotice(null);
    try {
      await apiJson(`/reminders/${id}/snooze?source=today`, jsonBody("POST", { until_local: s.untilLocal }));
      onNotice(`Odloženo na zítra: ${s.title}`);
      await onDone();
    } catch (err) {
      onNotice(errorMessage(err, "Odložení se nepovedlo."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label="Zůstává otevřené" data-evening-group="open">
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">Zůstává otevřené ({data.openCount})</h3>
      {data.open.length ? (
        <ul className="space-y-0.5">
          {data.open.map((it) => {
            const s = suggestion(it.id);
            return (
              <li key={it.id} className="flex flex-wrap items-center gap-2" data-evening-item={it.id}>
                <span className="min-w-0 flex-1 break-words text-sm">
                  {it.href ? <Link href={it.href} className="inline-flex min-h-10 items-center hover:underline">{it.title}</Link> : it.title}
                </span>
                {s ? (
                  <Button size="sm" variant="secondary" onClick={() => void snooze(it.id)} busy={busy === it.id}
                    busyLabel="Odkládám…" disabled={busy !== null} data-evening-snooze={it.id}>
                    {s.label}
                  </Button>
                ) : null}
              </li>
            );
          })}
          {more ? <li className="text-xs text-ink-muted">{more}</li> : null}
        </ul>
      ) : (
        <EmptyState compact>Nic otevřeného – hezký večer.</EmptyState>
      )}
    </section>
  );
}

function EveningSettingsForm({ settings, onSaved }: { settings: EveningSettings; onSaved: () => Promise<void> }) {
  const [enabled, setEnabled] = useState(settings.enabled);
  const [time, setTime] = useState(settings.time);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const valid = isValidTime(time);
  const dirty = enabled !== settings.enabled || time !== settings.time;

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setMessage(null);
    try {
      await apiJson("/evening-review/settings", jsonBody("PUT", { enabled, time }));
      setMessage("Uloženo.");
      await onSaved();
    } catch (err) {
      setMessage(errorMessage(err, "Nastavení se nepodařilo uložit."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="mt-4 border-t border-line-subtle pt-3" data-evening-settings>
      <summary className="cursor-pointer text-xs text-ink-muted">Nastavení uzávěrky</summary>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} data-evening-enabled />
          Posílat večerní uzávěrku
        </label>
        <FormField label="Čas" error={valid ? undefined : "Zadej čas HH:MM."}>
          {(p) => (
            <input {...p} type="time" value={time} onChange={(e) => setTime(e.target.value)} className={fieldClass}
              disabled={!enabled} data-evening-time />
          )}
        </FormField>
        <Button size="sm" variant="primary" onClick={() => void save()} busy={busy} busyLabel="Ukládám…"
          disabled={!dirty || !valid} data-evening-save>
          Uložit
        </Button>
        {message ? <span role="status" className="text-xs text-ink-muted">{message}</span> : null}
      </div>
    </details>
  );
}
