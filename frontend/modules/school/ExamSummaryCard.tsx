"use client";

// MRK-266: souhrn přípravy na zkoušku v kartě zkoušky – plán (bloky, hodiny), kartičky a testy předmětu
// po tématech. Jen čtení; čísla z backendu, bez odhadu šance na úspěch.
import Link from "next/link";
import { useEffect, useRef } from "react";

import { ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { hasTopics, summaryNotes, summaryPath, topicFlag, type ExamSummary } from "./examSummaryLib";

export function ExamSummaryCard({ examId, version }: { examId: number; version: string }) {
  const res = useApiResource<ExamSummary>(summaryPath(examId));
  const s = res.data;
  // `version` se mění se stavem plánu (odškrtnutý blok, nový plán…) → načíst znovu (první render načte hook sám)
  const { reload } = res;
  const seen = useRef(version);
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    void reload();
  }, [version, reload]);
  if (res.loading && !s) return <LoadingState lines={2} label="Načítám souhrn přípravy…" />;
  if (!s) return <ErrorState message={res.error ?? "Souhrn přípravy se nepodařilo načíst."} onRetry={() => void res.reload()} retrying={res.refreshing} />;
  const notes = summaryNotes(s);

  return (
    <section aria-label="Souhrn přípravy" data-testid="exam-summary" className="space-y-2 border-t border-line pt-3 text-sm">
      <h5 className="text-xs font-semibold uppercase tracking-wide text-ink-2">
        Souhrn přípravy{s.days_left_label ? ` · ${s.days_left_label}` : ""}
      </h5>
      {s.plan ? <p className="text-ink" data-testid="exam-summary-plan">Plán: {s.plan.blocks_done}/{s.plan.blocks_total} bloků · {s.plan.text}</p> : null}

      {s.sources.length ? (
        <div className="grid gap-2 sm:grid-cols-2">
          {s.sources.map((src) => (
            <div key={src.key} className="rounded-md border border-line-subtle p-2" aria-label={`Souhrn: ${src.label}`} role="group">
              <Link href={src.href} className="text-xs font-semibold text-accent underline-offset-2 hover:underline">{src.label}</Link>
              <dl className="mt-1 grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-xs">
                {src.metrics.map((m) => (
                  <div key={m.label} className="contents">
                    <dt className="text-ink-2">{m.label}</dt>
                    <dd className="text-right tabular-nums text-ink">{m.value}</dd>
                  </div>
                ))}
              </dl>
              {src.untopiced ? <p className="mt-1 text-xs text-ink-muted">Bez tématu: {src.untopiced}</p> : null}
              {src.history.length ? (
                <ul aria-label={`Starší výsledky: ${src.label}`} className="mt-1 space-y-0.5 text-xs text-ink-muted">
                  {src.history.map((h, i) => <li key={`${h.label}-${i}`} className="tabular-nums">{h.label}: {h.value}</li>)}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {hasTopics(s) ? (
        <ul aria-label="Témata" className="space-y-1">
          {s.topics.map((t) => {
            const flag = topicFlag(t);
            return (
              <li key={t.topic} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-medium text-ink">{t.topic}</span>
                {flag ? <StatusBadge tone={flag.tone}>{flag.text}</StatusBadge> : null}
                {t.plan_text ? <span className="text-xs text-ink-2">Plán: {t.plan_text}</span> : null}
                {t.entries.map((e) => (
                  <span key={e.source} className={e.weak ? "text-xs text-warning" : "text-xs text-ink-2"}>
                    {e.label}: {e.text}{e.weak ? " · slabé" : ""}
                  </span>
                ))}
              </li>
            );
          })}
        </ul>
      ) : null}

      {notes.map((n) => <p key={n} className="text-xs text-ink-muted">{n}</p>)}
    </section>
  );
}
