'use client';
import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Button, Card, CardHeader, EmptyState, FormField, StatusBadge, fieldClass } from '@/components/ui';
import { buildFootballPayload, emptyDraft, entrySummary, POSITIONS, statLines, type FootballDraft, type FootballEntry, type FootballList, type FootballPayload } from './football';
import { pragueDate, type RehabSession, type Workout } from './lib';

/** MRK-251: fotbalová evidence – formulář zápasu/tréninku. Jen fakta, žádné zdravotní doporučení. */
export function FootballForm({ onSave, busy, workouts, rehab }: { onSave: (p: FootballPayload) => Promise<void>; busy: boolean; workouts: Workout[]; rehab: RehabSession[] }) {
  const today = pragueDate();
  const [d, setD] = useState<FootballDraft>(() => emptyDraft(today));
  const set = (patch: Partial<FootballDraft>) => setD((prev) => ({ ...prev, ...patch }));
  let payload: FootballPayload | null = null;
  let validation = '';
  try { payload = buildFootballPayload(d, today); } catch (e) { validation = e instanceof Error ? e.message : 'Zkontroluj údaje.'; }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (payload && !busy) await onSave(payload);
  }
  return <form onSubmit={(e) => void submit(e)} className="space-y-4" data-testid="football-form">
    <div className="grid gap-3 sm:grid-cols-2">
      <FormField label="Druh">{(p) => <select {...p} className={fieldClass} value={d.kind} onChange={(e) => set({ kind: e.target.value as FootballDraft['kind'] })}><option value="match">Zápas</option><option value="training">Trénink</option></select>}</FormField>
      <FormField label="Datum">{(p) => <input {...p} className={fieldClass} type="date" max={today} required value={d.played_on} onChange={(e) => set({ played_on: e.target.value })} />}</FormField>
    </div>
    <label className="flex min-h-10 items-center gap-2 text-sm"><input type="checkbox" checked={d.attended} onChange={(e) => set({ attended: e.target.checked })} />Zúčastnil jsem se</label>
    {d.attended ? <div className="grid gap-3 sm:grid-cols-2">
      <FormField label="Pozice (volitelné)">{(p) => <input {...p} className={fieldClass} list="football-positions" maxLength={40} value={d.position} onChange={(e) => set({ position: e.target.value })} />}</FormField>
      <FormField label="Odehrané minuty (volitelné)">{(p) => <input {...p} className={fieldClass} type="number" inputMode="numeric" min={0} max={300} step={1} value={d.minutes} onChange={(e) => set({ minutes: e.target.value })} />}</FormField>
      <datalist id="football-positions">{POSITIONS.map((x) => <option key={x} value={x} />)}</datalist>
    </div> : null}
    {d.kind === 'match' ? <FormField label="Soupeř (volitelné)">{(p) => <input {...p} className={fieldClass} maxLength={120} value={d.opponent} onChange={(e) => set({ opponent: e.target.value })} />}</FormField> : null}
    <div className="grid gap-3 sm:grid-cols-2">
      <FormField label="Navázat trénink (volitelné)">{(p) => <select {...p} className={fieldClass} value={d.workout_id} onChange={(e) => set({ workout_id: e.target.value })}><option value="">—</option>{workouts.map((w) => <option key={w.id} value={w.id}>{w.performed_on} · {w.title || 'Trénink'}</option>)}</select>}</FormField>
      <FormField label="Navázat rehabilitaci (volitelné)">{(p) => <select {...p} className={fieldClass} value={d.rehab_session_id} onChange={(e) => set({ rehab_session_id: e.target.value })}><option value="">—</option>{rehab.map((r) => <option key={r.id} value={r.id}>{r.performed_on} · Rehab</option>)}</select>}</FormField>
    </div>
    <FormField label="Poznámka (volitelné)">{(p) => <textarea {...p} className={fieldClass} maxLength={2000} value={d.notes} onChange={(e) => set({ notes: e.target.value })} />}</FormField>
    <Button type="submit" variant="primary" busy={busy} busyLabel="Ukládám…" disabled={!payload}>Uložit</Button>
    {validation ? <p className="text-sm text-ink-muted">{validation}</p> : null}
  </form>;
}

export function FootballOverview({ data, selected, busy, onArchive, onSeason }: { data: FootballList; selected: number | null; busy: boolean; onArchive: (e: FootballEntry) => void; onSeason: (start: number) => void }) {
  return <>
    <Card data-testid="football-stats"><CardHeader title={`Sezóna ${data.season}`} actions={<span className="flex items-center gap-1"><Button size="sm" variant="ghost" aria-label="Předchozí sezóna" disabled={data.season_start <= 2000} onClick={() => onSeason(data.season_start - 1)}>‹</Button><Button size="sm" variant="ghost" aria-label="Další sezóna" disabled={data.season_start >= 2100} onClick={() => onSeason(data.season_start + 1)}>›</Button></span>} />
      <dl className="grid gap-2 text-sm sm:grid-cols-3">{statLines(data.stats).map((l) => <div key={l.label}><dt className="text-ink-muted">{l.label}</dt><dd className="font-medium tabular-nums">{l.value}</dd></div>)}</dl>
      {data.stats.minutes_by_position.length ? <p className="mt-2 text-sm text-ink-muted">Minuty podle pozice: {data.stats.minutes_by_position.map((p) => `${p.position} ${p.minutes} min`).join(' · ')}</p> : null}
      <p className="mt-2 text-xs text-ink-faint">Jen evidence zápisů – žádné hodnocení zdraví ani doporučení k návratu.</p>
    </Card>
    <Card><CardHeader title="Zápasy a tréninky" />
      {data.entries.length ? <ul className="divide-y divide-line">{data.entries.map((e) => <li key={e.id} id={`football-${e.id}`} data-search-target={`football-${e.id}`} tabIndex={-1} className={`flex flex-wrap items-center justify-between gap-2 py-3 ${selected === e.id ? 'rounded-lg bg-accent/10 px-2' : ''}`}>
        <div className="min-w-0">
          <p className="text-sm font-medium">{entrySummary(e)}</p>
          <p className="text-xs text-ink-muted">{e.played_on}{e.workout_id ? <> · <Link className="text-accent hover:underline" href={`/fitness?workout=${e.workout_id}`}>trénink #{e.workout_id}</Link></> : null}{e.rehab_session_id ? <> · <Link className="text-accent hover:underline" href={`/fitness?rehab_session=${e.rehab_session_id}`}>rehab #{e.rehab_session_id}</Link></> : null}</p>
          {e.notes ? <p className="whitespace-pre-wrap text-xs text-ink-muted">{e.notes}</p> : null}
        </div>
        <div className="flex items-center gap-2">{e.archived ? <StatusBadge tone="neutral">Archivováno</StatusBadge> : null}<Button size="sm" variant="ghost" disabled={busy} onClick={() => onArchive(e)}>{e.archived ? 'Obnovit' : 'Archivovat'}</Button></div>
      </li>)}</ul> : <EmptyState>Tuto sezónu zatím žádný zápas ani trénink.</EmptyState>}
    </Card>
  </>;
}
