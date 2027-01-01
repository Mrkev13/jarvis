'use client';

import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button, Card, CardHeader, ContentContainer, EmptyState, ErrorState, HudLabel, LoadingState, PageHeader } from '@/components/ui';
import { useApiResource } from '@/hooks/useApiResource';
import { apiJson, jsonBody } from '@/lib/api';
import { CalendarList } from './CalendarList';
import { DayTimelineCard } from './DayTimelineCard';
import { GoogleWriteCard } from './GoogleWriteCard';
import { FreeBlocksCard } from './FreeBlocksCard';
import { LoadMapCard } from './LoadMapCard';
import { WeekView } from './WeekView';
import { anySourceConfigured, connectedSources, groupEvents, syncNotice, type CalendarPayload, type SyncResult } from './lib';

export default function CalendarPage() {
  const selected = useSearchParams().get('event');
  const eventId = selected && /^[1-9][0-9]*$/.test(selected) ? selected : null;
  const calendar = useApiResource<CalendarPayload>(`/calendar${eventId ? `?event=${eventId}` : ''}`);
  const [syncing, setSyncing] = useState(false);
  const [weekRefresh, setWeekRefresh] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  async function sync() {
    setSyncing(true); setSyncError(null); setNotice(null);
    try {
      // MRK-77: all configured sources at once; one failing feed is reported by name, the others still sync
      const result = await apiJson<SyncResult>('/calendar/sync', jsonBody('POST', {}));
      setNotice(syncNotice(result, calendar.data?.available_sources));
      await calendar.reload();
      setWeekRefresh(value => value + 1);
    } catch {
      setSyncError('Synchronizace se nepovedla. Uložené události zůstaly zachované.');
    } finally { setSyncing(false); }
  }
  const data = calendar.data;
  const groups = groupEvents(data?.events ?? [], data?.today ?? '');
  const history = data?.history ?? [];
  const selectedEvent = data?.selected && !history.some(h => h.id === data.selected!.id) ? data.selected : null;
  const sources = Object.fromEntries((data?.sources ?? []).map(source => [source.id, source.name]));
  const configured = data ? anySourceConfigured(data) : false;
  const connected = data ? connectedSources(data) : '';
  return <ContentContainer>
    <PageHeader eyebrow={<HudLabel>Modul · kalendář</HudLabel>} title="Kalendář"
      subtitle={connected ? `Události dnes a v příštích týdnech · zdroje: ${connected}.` : 'Události dnes a v příštích týdnech.'}
      actions={<Button variant="secondary" busy={syncing} disabled={!configured} onClick={() => void sync()}>Synchronizovat</Button>} />
    {notice ? <p role="status" className="text-sm text-ink-muted">{notice}</p> : null}
    {syncError ? <ErrorState message={syncError} /> : null}
    {calendar.loading ? <LoadingState lines={4} /> : null}
    {calendar.error ? <ErrorState message="Kalendář se nepodařilo načíst." onRetry={() => void calendar.reload()} /> : null}
    {data ? <>
      {!configured ? <EmptyState>Zdroj ještě není připojený. Uložené události můžeš dál prohlížet.</EmptyState> : null}
      <Card><CardHeader title="Dnes" icon="calendar" /><CalendarList events={groups.today} sources={sources} empty="Dnes nemáš žádné události." /></Card>
      <WeekView today={data.today} refresh={weekRefresh} />
      <DayTimelineCard today={data.today} />
      <FreeBlocksCard today={data.today} />
      <LoadMapCard today={data.today} />
      <Card><CardHeader title="Nadcházející" /><CalendarList events={groups.upcoming} sources={sources} empty="Žádné nadcházející události." /></Card>
      {groups.past.length ? <Card><CardHeader title="Nedávné události" /><CalendarList events={groups.past} sources={sources} empty="" /></Card> : null}
      {selectedEvent ? <Card><CardHeader title="Vybraná událost" /><CalendarList events={[selectedEvent]} sources={sources} empty="" /></Card> : null}
      {history.length ? <Card><CardHeader title="Zrušené a zmizelé ze zdroje" /><CalendarList events={history} sources={sources} empty="" /></Card> : null}
      {data.google_write ? <GoogleWriteCard status={data.google_write} onChanged={calendar.reload} /> : null}
    </> : null}
  </ContentContainer>;
}
