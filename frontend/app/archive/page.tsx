"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Button,
  Card,
  CardHeader,
  ContentContainer,
  EmptyState,
  ErrorState,
  HudLabel,
  LoadingState,
  PageHeader,
  StatusBadge,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiUrl } from "@/lib/api";
import { archiveUrl, markdownUrl, previousMonth, printUrl, shiftMonth, validMonth, type MonthlyArchive } from "@/lib/monthlyArchive";

const todayIso = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" });

/**
 * Měsíční archiv „co se stalo" – deterministický souhrn měsíce (škola, práce, cíle, návyky, úkoly, Aktivita;
 * Finance jen čísla). Stáhnout jako Markdown nebo otevřít samostatnou stránku k tisku. Bez AI, nic se neukládá.
 */
export default function ArchivePage() {
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám archiv…" /></ContentContainer>}>
      <ArchivePageInner />
    </Suspense>
  );
}

function ArchivePageInner() {
  const raw = useSearchParams().get("month");
  const current = todayIso().slice(0, 7);
  const [month, setMonth] = useState(() => (validMonth(raw) && raw <= current ? raw : previousMonth(todayIso())));
  const res = useApiResource<MonthlyArchive>(archiveUrl(month));
  const data = res.data;

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Přehled · měsíc</HudLabel>}
        title="Měsíční archiv"
        subtitle="Co se za měsíc stalo – spočítané z tvých záznamů, bez AI. Stáhni si to jako Markdown nebo vytiskni."
      />

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Button variant="ghost" aria-label="Předchozí měsíc" onClick={() => setMonth((m) => shiftMonth(m, -1, current))}>‹</Button>
        <label className="flex flex-col gap-1 text-sm text-ink-muted">
          Měsíc
          <input type="month" value={month} max={current} data-testid="archive-month"
            onChange={(e) => { if (validMonth(e.target.value) && e.target.value <= current) setMonth(e.target.value); }}
            className="min-h-10 rounded-[var(--radius-control)] border border-line bg-surface-2 px-3 py-2 text-sm text-ink [color-scheme:dark]" />
        </label>
        <Button variant="ghost" aria-label="Další měsíc" disabled={month >= current} onClick={() => setMonth((m) => shiftMonth(m, 1, current))}>›</Button>
        <div className="ml-auto flex flex-wrap gap-2">
          <a className="inline-flex min-h-10 items-center rounded-[var(--radius-control)] border border-line px-3 text-sm text-ink hover:border-accent/60"
            href={apiUrl(markdownUrl(month))} download>Stáhnout Markdown</a>
          <a className="inline-flex min-h-10 items-center rounded-[var(--radius-control)] border border-line px-3 text-sm text-ink hover:border-accent/60"
            href={apiUrl(printUrl(month))} target="_blank" rel="noopener noreferrer">Verze k tisku</a>
        </div>
      </div>

      {res.loading && !data ? (
        <LoadingState lines={5} label="Počítám měsíc…" />
      ) : res.status === "error" || !data ? (
        <ErrorState message={res.error} onRetry={() => void res.reload()} />
      ) : (
        <div className="space-y-4" data-testid="archive">
          <h2 className="text-lg font-semibold">
            <span className="capitalize">{data.label}</span> {data.partial ? <StatusBadge tone="warning">měsíc ještě běží</StatusBadge> : null}
          </h2>
          {data.sections.length ? (
            <div className="grid gap-4 md:grid-cols-2">
              {data.sections.map((s) => (
                <Card key={s.key} as="section" aria-labelledby={`archive-${s.key}`}>
                  <CardHeader as="h3" title={<span id={`archive-${s.key}`}>{s.title}</span>} />
                  <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
                    {s.numbers.map((n) => (
                      <div key={n.label} className="contents">
                        <dt className="text-ink-muted">{n.label}</dt>
                        <dd className="font-medium">{n.value}</dd>
                      </div>
                    ))}
                  </dl>
                  {s.items.length ? (
                    <ul className="mt-3 list-disc space-y-0.5 pl-5 text-sm">
                      {s.items.map((i, idx) => <li key={`${s.key}-${idx}`}>{i}</li>)}
                    </ul>
                  ) : null}
                  {s.note ? <p className="mt-2 text-xs text-ink-muted">{s.note}</p> : null}
                </Card>
              ))}
            </div>
          ) : <EmptyState compact>V tomhle měsíci nic není.</EmptyState>}
        </div>
      )}
    </ContentContainer>
  );
}
