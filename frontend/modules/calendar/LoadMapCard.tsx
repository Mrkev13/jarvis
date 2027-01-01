'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Card, CardHeader, EmptyState, ErrorState, LoadingState, Progress, StatusBadge } from '@/components/ui';
import { useApiResource } from '@/hooks/useApiResource';
import { cx } from '@/lib/ui';
import {
  busyPercent, estimateText, freeBlockLabel, LOAD_TONE, loadDayLabel, loadDayText, loadMapNotes, loadMapPath,
  type LoadMapDay, type LoadMapPayload,
} from './lib';

const KIND_LABEL: Record<string, string> = { exam: 'zkouška', assignment: 'úkol ze školy', task: 'úkol' };

/**
 * MRK-264: vytíženost následujících 14 dní – obsazené hodiny (Kalendář, okno 07–22), volné bloky, termíny a odhad
 * zbývající práce zvlášť. Jen čte; nic se neplánuje ani nepřiděluje (MRK-35). Výpočet drží backend (load_map_service).
 */
export function LoadMapCard({ today }: { today: string }) {
  const resource = useApiResource<LoadMapPayload>(loadMapPath(today));
  const [picked, setPicked] = useState<string | null>(null);
  const data = resource.data;
  const selected = data?.days.find((d) => d.date === picked) ?? data?.days[0] ?? null;
  return <Card as="section" aria-labelledby="load-map-title" data-testid="load-map">
    <CardHeader title={<span id="load-map-title">Vytíženost 14 dní</span>} icon="calendar"
      description={data ? `Obsazeno = časové události z kalendáře v ${data.window.start}–${data.window.end}, celodenní se nepočítají. Odhad práce u termínů je zvlášť a čas neblokuje.` : undefined} />
    {resource.loading && !data ? <LoadingState lines={3} label="Počítám vytíženost…" />
      : resource.status === 'error' || !data ? <ErrorState message={resource.error} onRetry={() => void resource.reload()} />
      : <>
        {loadMapNotes(data).map((note) => <p key={note} role="note" data-testid="load-map-note" className="mb-2 text-sm text-warning">{note}</p>)}
        <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7" aria-label="Dny">
          {data.days.map((d) => <li key={d.date}>
            <button type="button" data-testid="load-day" data-level={d.level} aria-pressed={selected?.date === d.date}
              onClick={() => setPicked(d.date)}
              className={cx('w-full rounded-[var(--radius-control)] border px-2 py-2 text-left text-xs transition-colors hover:bg-hover',
                selected?.date === d.date ? 'border-accent bg-surface-2' : 'border-line-subtle')}>
              <span className="flex items-center justify-between gap-1">
                <span className="font-medium text-ink">{loadDayLabel(d.date)}</span>
                <StatusBadge tone={LOAD_TONE[d.level]}>{d.level_label}</StatusBadge>
              </span>
              <Progress value={busyPercent(d)} label={`Obsazeno ${loadDayLabel(d.date)}`} size="sm" tone={LOAD_TONE[d.level]} className="my-1.5" />
              <span className="block text-ink-muted">{d.busy_known ? `obsazeno ${busyPercent(d)} %` : 'neznámé'}</span>
              {d.deadlines.length ? <span className="block text-ink">{d.deadlines.length} {d.deadlines.length === 1 ? 'termín' : d.deadlines.length <= 4 ? 'termíny' : 'termínů'}</span> : null}
            </button>
          </li>)}
        </ol>
        {selected ? <LoadDayDetail day={selected} /> : null}
      </>}
  </Card>;
}

function LoadDayDetail({ day }: { day: LoadMapDay }) {
  const estimate = estimateText(day);
  return <div data-testid="load-day-detail" className="mt-4 space-y-3 text-sm">
    <p className="font-medium text-ink">{loadDayLabel(day.date)} · <span data-testid="load-day-text">{loadDayText(day)}</span></p>
    {estimate ? <p data-testid="load-day-estimate" className="text-ink-muted">{estimate} <span className="text-ink-faint">(není obsazený čas)</span></p> : null}
    {day.deadlines.length ? <div>
      <p className="text-ink-muted">Termíny</p>
      <ul className="mt-1 space-y-1">
        {day.deadlines.map((d) => <li key={d.id} data-testid="load-deadline">
          {d.href ? <Link href={d.href} className="text-accent hover:underline">{d.title}</Link> : d.title}
          <span className="text-ink-muted"> · {KIND_LABEL[d.kind] ?? d.kind}{d.estimable ? ` · ${d.estimate_minutes ? `odhad ${d.estimate_minutes} min` : 'bez odhadu'}` : ''}</span>
        </li>)}
      </ul>
    </div> : null}
    {day.events.length || day.all_day.length ? <div>
      <p className="text-ink-muted">Události</p>
      <ul className="mt-1 space-y-1">
        {day.all_day.map((e) => <li key={e.id}>{e.href ? <Link href={e.href} className="text-accent hover:underline">{e.title}</Link> : e.title} <span className="text-ink-muted">· celý den (čas neblokuje)</span></li>)}
        {day.events.map((e) => <li key={e.id}><span className="tabular-nums text-ink-muted">{e.local_start}–{e.local_end}</span> {e.href ? <Link href={e.href} className="text-accent hover:underline">{e.title}</Link> : e.title}</li>)}
      </ul>
    </div> : null}
    {day.busy_known ? day.free_blocks.length ? <div>
      <p className="text-ink-muted">Volné bloky</p>
      <ul className="mt-1 flex flex-wrap gap-2">{day.free_blocks.map((b) => <li key={b.starts_at}><StatusBadge tone="success">{freeBlockLabel(b)}</StatusBadge></li>)}</ul>
    </div> : <EmptyState compact>Žádný volný blok aspoň 30 min.</EmptyState> : null}
    {day.truncated ? <p className="text-warning">Údaje dne můžou být neúplné.</p> : null}
  </div>;
}
