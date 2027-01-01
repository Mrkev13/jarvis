"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AreaBadge, Button, Card, CardHeader, EmptyState, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import {
  GROUPS,
  hasCandidates,
  normalizeRitual,
  progressLabel,
  toggleRef,
  type MorningRitual,
  type RitualCandidate,
} from "@/lib/morningRitual";
import { cx } from "@/lib/ui";

/**
 * Ranní rituál: co hoří, termíny dnes a výběr až 3 priorit dne. Kandidáty i vyhodnocení spočítal Hub (bez AI);
 * priority pak ukazuje drak na PC a večer je vyhodnotí Denní uzávěrka. `refreshSignal` = změna Dneška (dokončení
 * z řádku) → znovu načíst, ať je vidět splněná priorita.
 */
export function MorningRitualCard({ refreshSignal }: { refreshSignal?: string }) {
  const resource = useApiResource<unknown>("/morning-ritual");
  const data = resource.data ? normalizeRitual(resource.data) : null;
  const [editing, setEditing] = useState(false);
  const reload = resource.reload;
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void reload();
  }, [refreshSignal, reload]);

  if (resource.loading) return <LoadingState lines={2} label="Načítám ranní rituál…" />;
  if (resource.status === "error" || !data) {
    return <ErrorState message={resource.error ?? "Ranní rituál se nepodařilo načíst."} onRetry={() => void resource.reload()} />;
  }
  const chosen = data.total > 0;
  if (!chosen && !hasCandidates(data) && !editing) return null; // nic nehoří ani nečeká → karta by jen zabírala místo

  return (
    <Card aria-labelledby="today-ritual-title" data-morning-ritual data-ritual-state={chosen && !editing ? "chosen" : "choosing"}>
      <CardHeader
        title={<span id="today-ritual-title">{chosen && !editing ? "Priority dne" : "Ranní rituál"}</span>}
        icon="sun"
        description={
          chosen && !editing
            ? progressLabel(data.done, data.total)
            : `Co hoří a co je dnes na řadě – vyber si až ${data.max} priority dne.`
        }
        actions={
          chosen && !editing ? (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)} data-ritual-edit>
              Změnit
            </Button>
          ) : null
        }
      />
      {data.partial ? (
        <p role="status" className="mb-2 text-xs text-warning">Některá data se nepodařilo načíst – nabídka může být neúplná.</p>
      ) : null}
      {chosen && !editing ? (
        <ChosenList data={data} />
      ) : (
        <Chooser
          data={data}
          onCancel={chosen ? () => setEditing(false) : undefined}
          onSaved={async () => {
            await resource.reload();
            setEditing(false);
          }}
        />
      )}
    </Card>
  );
}

function ChosenList({ data }: { data: MorningRitual }) {
  return (
    <ol aria-label="Priority dne" className="space-y-1.5">
      {data.priorities.map((p, i) => (
        <li
          key={p.ref}
          data-ritual-priority={p.ref}
          data-done={p.done ? "1" : "0"}
          className="flex min-h-11 items-center gap-3 rounded-[var(--radius-control)] border border-line-subtle bg-surface-2 px-3 py-2"
        >
          <span aria-hidden="true" className={cx("w-5 shrink-0 text-center font-mono text-sm tabular-nums", p.done ? "text-success" : "text-accent-strong")}>
            {p.done ? "✓" : i + 1}
          </span>
          <span className={cx("min-w-0 flex-1 break-words text-sm", p.done ? "text-ink-muted line-through decoration-ink-faint" : "text-ink")}>
            {p.href ? (
              <Link href={p.href} className="hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70">
                {p.title}
              </Link>
            ) : (
              p.title
            )}
          </span>
          <StatusBadge tone={p.done ? "success" : "neutral"}>{p.done ? "Hotovo" : "Otevřené"}</StatusBadge>
        </li>
      ))}
    </ol>
  );
}

function Chooser({ data, onSaved, onCancel }: { data: MorningRitual; onSaved: () => Promise<void>; onCancel?: () => void }) {
  const [selected, setSelected] = useState<string[]>(() => data.priorities.map((p) => p.ref));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const full = selected.length >= data.max;

  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await apiJson("/morning-ritual/priorities", jsonBody("PUT", { refs: selected }));
      await onSaved();
    } catch (err) {
      setMessage(errorMessage(err, "Priority se nepodařilo uložit."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="grid gap-4 md:grid-cols-3">
        {GROUPS.map((g) => (
          <section key={g.id} aria-label={g.title} data-ritual-group={g.id}>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              {g.title} ({data.candidates[g.id].length})
            </h3>
            {data.candidates[g.id].length ? (
              <ul className="space-y-1.5">
                {data.candidates[g.id].map((c) => (
                  <CandidateRow
                    key={c.ref}
                    c={c}
                    order={selected.indexOf(c.ref)}
                    disabled={busy || (full && !selected.includes(c.ref))}
                    onToggle={() => setSelected((s) => toggleRef(s, c.ref, data.max))}
                  />
                ))}
              </ul>
            ) : (
              <EmptyState compact>{g.empty}</EmptyState>
            )}
          </section>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-line-subtle pt-3">
        <span className="text-sm tabular-nums text-ink-2" aria-live="polite" data-ritual-count>
          Vybráno {selected.length} z {data.max}
        </span>
        <Button variant="primary" size="sm" onClick={() => void save()} busy={busy} busyLabel="Ukládám…"
          disabled={!selected.length && !data.total} data-ritual-save>
          {selected.length || !data.total ? "Uložit priority" : "Zrušit priority"}
        </Button>
        {onCancel ? (
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            Zpět
          </Button>
        ) : null}
        {message ? <span role="alert" className="text-xs text-danger">{message}</span> : null}
      </div>
    </div>
  );
}

function CandidateRow({ c, order, disabled, onToggle }: { c: RitualCandidate; order: number; disabled: boolean; onToggle: () => void }) {
  const on = order >= 0;
  return (
    <li>
      <button
        type="button"
        aria-pressed={on}
        disabled={disabled}
        onClick={onToggle}
        data-ritual-candidate={c.ref}
        className={cx(
          "flex min-h-11 w-full items-center gap-2 rounded-[var(--radius-control)] border px-3 py-2 text-left text-sm transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 disabled:cursor-not-allowed disabled:opacity-50",
          on ? "border-accent/60 bg-accent/10 text-ink" : "border-line-subtle bg-surface-2 text-ink-2 hover:border-accent/40",
        )}
      >
        <span
          aria-hidden="true"
          className={cx(
            "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border font-mono text-[11px] tabular-nums",
            on ? "border-accent bg-accent text-app" : "border-line",
          )}
        >
          {on ? order + 1 : ""}
        </span>
        <span className="min-w-0 flex-1 break-words">
          {c.time ? <span className="mr-1 font-mono text-xs tabular-nums text-ink-muted">{c.time}</span> : null}
          {c.title}
        </span>
        {c.area ? <AreaBadge area={c.area} className="hidden sm:inline-flex md:hidden xl:inline-flex" /> : null}
      </button>
    </li>
  );
}
