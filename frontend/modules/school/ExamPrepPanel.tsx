"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Button, ConfirmDialog, ErrorState, FormField, LoadingState, StatusBadge, fieldClass } from "@/components/ui";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { cx } from "@/lib/ui";
import {
  blocksLabel,
  draftFrom,
  draftPayload,
  hoursLabel,
  prepTone,
  proposalClearsRest,
  proposalSummary,
  validateDraft,
  type PrepDraft,
  type PrepView,
} from "./examPrepLib";
import { ExamSummaryCard } from "./ExamSummaryCard";

/**
 * MRK-172: příprava na zkoušku. Nastavení (hodiny, max. denně, blok, témata, čas připomínky) → backend navrhne
 * bloky (vynechá dny jiných zkoušek) → „Uložit plán" je až potvrzení: bloky se uloží jako připomínky.
 * Bloky se odškrtávají tady nebo v Připomínkách; stav i skluz počítá backend.
 */
export function ExamPrepPanel({ examId, onStatus }: { examId: number; onStatus?: (view: PrepView) => void }) {
  const [view, setView] = useState<PrepView | null>(null);
  const [draft, setDraft] = useState<PrepDraft | null>(null);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // u uloženého plánu je návrh schovaný, dokud uživatel nechce přeplánovat (nebo nezmění nastavení)
  const [replanning, setReplanning] = useState(false);

  const accept = useCallback((v: PrepView) => {
    setView(v);
    setDraft(draftFrom(v.settings));
    onStatus?.(v);
  }, [onStatus]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const v = await apiJson<PrepView>(`/school/exam-prep/${examId}`);
      accept(v);
      setEditing(!v.settings);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e, "Přípravu se nepodařilo načíst."));
    } finally {
      setLoading(false);
    }
  }, [examId, accept]);

  useEffect(() => {
    queueMicrotask(() => void load());
  }, [load]);

  async function write(key: string, path: string, init: RequestInit, done: string) {
    setBusy(key);
    setError(null);
    try {
      accept(await apiJson<PrepView>(path, init));
      setNotice(done);
      return true;
    } catch (e) {
      setError(errorMessage(e, "Uložení se nepodařilo – zkus to znovu."));
      // stale návrh: načti aktuální stav, ať je vidět, co se změnilo
      if (key === "apply") void load();
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function saveSettings() {
    if (!draft) return;
    const invalid = validateDraft(draft);
    if (invalid) {
      setError(invalid);
      return;
    }
    if (await write("settings", `/school/exam-prep/${examId}`, jsonBody("PUT", draftPayload(draft)), "Nastavení uloženo – zkontroluj návrh a ulož plán.")) {
      setEditing(false);
      setReplanning(true);
    }
  }

  if (loading && !view) return <LoadingState lines={2} label="Načítám přípravu…" />;
  if (loadError && !view) return <ErrorState message={loadError} onRetry={() => void load()} retrying={loading} />;
  if (!view || !draft) return null;

  const set = (field: keyof PrepDraft) => (e: { target: { value: string } }) => setDraft((d) => (d ? { ...d, [field]: e.target.value } : d));
  const proposal = view.proposal;
  const summary = proposal ? proposalSummary(proposal) : null;

  return (
    <div className="mt-3 space-y-3 rounded-lg border border-line bg-surface-2 p-3" aria-label={`Příprava: ${view.exam.title}`} role="group">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold text-ink">Příprava</h4>
        <StatusBadge tone={prepTone(view.status.state)}>{view.status.label}</StatusBadge>
        {view.settings && !editing ? (
          <span className="text-xs text-ink-2">
            {hoursLabel(view.settings.hours_needed)} celkem · max. {hoursLabel(view.settings.max_hours_per_day)} denně · připomínka v {view.settings.reminder_time}
          </span>
        ) : null}
        {view.settings && !editing && view.exam.open ? (
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>Upravit</Button>
        ) : null}
        {view.blocks.length > 0 && proposal && !editing && !replanning ? (
          <Button size="sm" variant="ghost" onClick={() => setReplanning(true)}>Přeplánovat</Button>
        ) : null}
      </div>

      <p role="status" aria-live="polite" className={cx("text-sm text-success", !notice && "sr-only")}>{notice}</p>
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}

      {editing && view.exam.open ? (
        <form
          className="grid grid-cols-2 gap-2 sm:grid-cols-4"
          onSubmit={(e) => {
            e.preventDefault();
            void saveSettings();
          }}
        >
          <FormField label="Hodin celkem">
            {(p) => <input {...p} className={fieldClass} inputMode="decimal" value={draft.hours_needed} onChange={set("hours_needed")} placeholder="např. 8" />}
          </FormField>
          <FormField label="Max. hodin denně">
            {(p) => <input {...p} className={fieldClass} inputMode="decimal" value={draft.max_hours_per_day} onChange={set("max_hours_per_day")} />}
          </FormField>
          <FormField label="Blok (h)">
            {(p) => <input {...p} className={fieldClass} inputMode="decimal" value={draft.block_hours} onChange={set("block_hours")} />}
          </FormField>
          <FormField label="Připomínka v">
            {(p) => <input {...p} className={fieldClass} type="time" value={draft.reminder_time} onChange={set("reminder_time")} />}
          </FormField>
          <div className="col-span-2 sm:col-span-4">
            <FormField label="Témata (jedno na řádek, v pořadí učení)">
              {(p) => <textarea {...p} className={cx(fieldClass, "min-h-20")} value={draft.topics} onChange={set("topics")} />}
            </FormField>
          </div>
          <div className="col-span-2 flex flex-wrap gap-2 sm:col-span-4">
            <Button type="submit" size="sm" variant="primary" busy={busy === "settings"} busyLabel="Ukládám…">Navrhnout bloky</Button>
            {view.settings ? (
              <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setDraft(draftFrom(view.settings)); setError(null); }}>Zrušit</Button>
            ) : null}
          </div>
        </form>
      ) : null}

      {proposal && summary && !editing && (replanning || !view.blocks.length) ? (
        <div className="space-y-2">
          <p className="text-sm text-ink-2"><span className="font-medium text-ink">Návrh:</span> {summary.text}</p>
          {summary.warning ? <p className="text-sm text-warning">{summary.warning}</p> : null}
          {proposalClearsRest(proposal) ? (
            <Button
              size="sm"
              variant="primary"
              busy={busy === "apply"}
              busyLabel="Odebírám…"
              onClick={() => void write("apply", `/school/exam-prep/${examId}/apply`, jsonBody("POST", { proposal_key: proposal.key }),
                `Zbytek plánu odebrán – ${blocksLabel(proposal.replaces)}, připomínky zrušeny.`).then((ok) => ok && setReplanning(false))}
            >
              Odebrat zbylé bloky
            </Button>
          ) : null}
          {proposal.blocks.length ? (
            <>
              <ul aria-label="Navržené bloky" className="flex flex-wrap gap-1.5 text-xs">
                {proposal.blocks.map((b, i) => (
                  <li key={`${b.day}-${i}`} className="rounded border border-line px-2 py-1 text-ink-2">
                    {b.day_label} · {hoursLabel(b.hours)}{b.topic ? ` · ${b.topic}` : ""}
                  </li>
                ))}
              </ul>
              <Button
                size="sm"
                variant="primary"
                busy={busy === "apply"}
                busyLabel="Ukládám plán…"
                onClick={() => void write("apply", `/school/exam-prep/${examId}/apply`, jsonBody("POST", { proposal_key: proposal.key }),
                  `Plán uložen – ${proposal.blocks.length} připomínek v ${view.settings?.reminder_time ?? ""}.`).then((ok) => ok && setReplanning(false))}
              >
                {view.blocks.length ? "Uložit nový plán" : "Uložit plán"}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      {view.blocks.length ? (
        <ul aria-label="Bloky učení" className="space-y-1">
          {view.blocks.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                checked={b.done}
                disabled={busy !== null}
                aria-label={`Blok ${b.day_label}${b.topic ? `, ${b.topic}` : ""}: ${b.done ? "splněno" : "nesplněno"}`}
                onChange={() => void write(`block:${b.id}`, `/school/exam-prep/blocks/${b.id}/${b.done ? "reopen" : "complete"}`, jsonBody("POST"),
                  b.done ? `Blok ${b.day_label} znovu otevřen.` : `Blok ${b.day_label} splněn.`)}
              />
              <span className={cx(b.done ? "text-ink-muted line-through" : "text-ink")}>
                {b.day_label} · {hoursLabel(b.hours)}{b.topic ? ` · ${b.topic}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {view.materials.length ? (
        <div>
          <p className="text-xs font-medium text-ink-2">Studijní materiály předmětu</p>
          <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm">
            {view.materials.map((m) => (
              <li key={m.id}><Link className="text-accent underline-offset-2 hover:underline" href={m.href}>{m.title}</Link></li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* MRK-266: plán + kartičky + testy předmětu po tématech (jen čtení) */}
      <ExamSummaryCard examId={examId} version={`${view.status.done}/${view.status.total}/${view.settings?.topics.join("|") ?? ""}`} />

      {view.settings && view.exam.open ? (
        <Button
          size="sm"
          variant="ghost"
          busy={busy === "delete"}
          busyLabel="Mažu…"
          onClick={() => setConfirmDelete(true)}
        >
          Smazat přípravu
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirmDelete}
        title={`Smazat přípravu na ${view.exam.title}?`}
        message="Bloky se smažou a nesplněné připomínky se zruší. Splněné zůstanou v historii připomínek."
        confirmLabel="Smazat"
        busyLabel="Mažu…"
        busy={busy === "delete"}
        onConfirm={async () => {
          const ok = await write("delete", `/school/exam-prep/${examId}`, jsonBody("DELETE"), "Příprava smazána.");
          setConfirmDelete(false);
          if (ok) setEditing(true);
        }}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}
