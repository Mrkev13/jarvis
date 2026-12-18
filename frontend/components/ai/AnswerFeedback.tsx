"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui";
import { NOTE_MAX, type FeedbackReport, type Outcome } from "@/lib/aiFeedback";
import { cx } from "@/lib/ui";

export type ReportAnswer = (serverId: number, note: string) => Promise<Outcome<FeedbackReport>>;

/**
 * MRK-168: „Špatná odpověď“ u odpovědi Jarvise – krátká poznámka, co bylo špatně. Uloží se dotaz, cesta
 * rozhodnutí a odpověď (backend, bez Finance a secrets); přehled je v Nastavení → Jarvis → Nahlášené odpovědi.
 */
export function AnswerFeedback({ serverId, reported, onReport }: { serverId: number; reported: boolean; onReport: ReportAnswer }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const id = useId();

  if (reported || done) {
    return (
      <p role="status" className="text-xs text-ink-faint" data-answer-feedback="reported">
        {done ? "Nahlášeno – díky. Najdeš to v Nastavení → Jarvis → Nahlášené odpovědi." : "Odpověď je nahlášená jako špatná."}
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cx(
          "inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-xs text-ink-faint transition-colors pointer-coarse:min-h-11",
          "hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
        )}
      >
        <span aria-hidden="true">⚑</span> Špatná odpověď
      </button>
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const out = await onReport(serverId, note);
    setBusy(false);
    if (out.ok) setDone(true);
    else if (out.category !== "already_reported") setError(out.message);
  }

  return (
    <form onSubmit={submit} aria-label="Nahlásit špatnou odpověď" className="space-y-2 rounded-[var(--radius-control)] border border-line bg-surface-2 p-3">
      <label htmlFor={id} className="block text-sm font-medium text-ink">
        Co bylo špatně? <span className="font-normal text-ink-muted">(nepovinné)</span>
      </label>
      <textarea
        id={id}
        value={note}
        maxLength={NOTE_MAX}
        rows={2}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Např. měl se podívat do Aktivity, ne do cílů."
        className="w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      />
      <p className="text-xs text-ink-muted">Uloží se dotaz, odpověď a jak Jarvis vybíral nástroje. Finance a hesla ne.</p>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" size="sm" busy={busy} busyLabel="Nahlašuji…">
          Nahlásit
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
        >
          Zrušit
        </Button>
      </div>
    </form>
  );
}
