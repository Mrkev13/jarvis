import { pragueDayKey } from '../../lib/format.ts';

/** Active occurrence (MRK-40: recurring masters expanded by the backend) or a historical record. */
export interface CalendarEvent {
  /** Stable per-instance key; several occurrences of one recurring event share `id`. */
  key?: string;
  id: number;
  source_id: number;
  title: string;
  location: string | null;
  starts_at: string;
  ends_at: string;
  all_day: boolean;
  starts_on: string | null;
  ends_on: string | null;
  status: 'active' | 'cancelled';
  /** `source_missing` = no longer in the source's latest complete feed (kept as history, not cancelled). */
  state?: 'active' | 'cancelled' | 'source_missing';
  recurring?: boolean;
}
export interface CalendarPayload {
  today: string;
  events: CalendarEvent[];
  history?: CalendarEvent[];
  selected?: CalendarEvent | null;
  sources: { id: number; name: string; enabled: boolean; configured: boolean; key?: string | null }[];
  moodle_configured: boolean;
  /** MRK-77: every allowlisted ICS source (Moodle, Google…) and whether its private address is set on the server. */
  available_sources?: { key: string; name: string; configured: boolean }[];
  /** At least one source is set up (older backends: only `moodle_configured`). */
  configured?: boolean;
  /** MRK-143: stav zápisu do kalendáře „Standa Hub“ v Googlu (nikdy token ani ID kalendáře). */
  google_write?: GoogleWriteStatus;
}

export interface GoogleWriteStatus {
  configured: boolean;
  connected: boolean;
  calendar_ready: boolean;
  calendar_name: string;
  last_sync_at: string | null;
  last_check_at: string | null;
  error: string | null;
  error_text: string | null;
  /** MRK-144: projekce rozvrhu (starší backend pole nemá). */
  projection?: TimetableProjection;
}

export interface TimetableProjection {
  enabled: boolean;
  linked: number;
  pending: number;
  last_sync_at: string | null;
  last_full_at: string | null;
  error: string | null;
  error_text: string | null;
  next_attempt_at: string | null;
}

/** MRK-145: stav projekce školních termínů (`GET /school/google-calendar`) – stejné pole jako rozvrh + počet termínů. */
export interface SchoolDeadlinesProjection extends TimetableProjection {
  connected: boolean;
  deadlines: number;
}

export const TIMETABLE_WORDS = { what: 'rozvrhu', off: 'Rozvrh se do Googlu nezapisuje.' };
export const SCHOOL_WORDS = { what: 'školních termínů', off: 'Školní termíny se do Googlu nezapisují.' };

/** MRK-144: řádek stavu projekce rozvrhu (bez falešného úspěchu – chyba má přednost). MRK-145: i školní termíny. */
export function projectionView(p: TimetableProjection, now: Date = new Date(), words: { what: string; off: string } = TIMETABLE_WORDS): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral'; detail: string } {
  if (p.error) {
    const when = p.next_attempt_at ? ` Další pokus ${new Date(p.next_attempt_at).toLocaleTimeString('cs-CZ', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit' })}.` : '';
    return { label: p.error === 'unavailable' || p.error === 'rate_limited' ? 'Google nedostupný' : 'chyba synchronizace', tone: 'warning', detail: `${p.error_text ?? 'Synchronizace se nepovedla.'}${when}` };
  }
  if (!p.enabled) {
    return p.linked
      ? { label: 'mažu z Googlu', tone: 'warning', detail: `Zbývá smazat ${p.linked} ${eventsWord(p.linked)} ${words.what} – dokončí to další synchronizace.` }
      : { label: 'vypnuto', tone: 'neutral', detail: words.off };
  }
  const ago = p.last_sync_at ? minutesAgo(p.last_sync_at, now) : null;
  const pending = p.pending ? ` Čeká ${p.pending} ${p.pending === 1 ? 'změna' : p.pending < 5 ? 'změny' : 'změn'}.` : '';
  return {
    label: 'zapnuto', tone: 'success',
    detail: `V Googlu ${p.linked} ${eventsWord(p.linked)} ${words.what}${ago === null ? '' : `, synchronizováno ${ago}`}.${pending}`,
  };
}

function eventsWord(n: number): string {
  return n === 1 ? 'událost' : n >= 2 && n <= 4 ? 'události' : 'událostí';
}

function minutesAgo(iso: string, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'právě teď';
  if (min < 60) return `před ${min} min`;
  const h = Math.round(min / 60);
  return h < 24 ? `před ${h} h` : `před ${Math.round(h / 24)} d`;
}

/** MRK-143: stav připojení pro kartu „Zápis do Google Kalendáře“. */
export function googleWriteView(s: GoogleWriteStatus): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral'; detail: string } {
  if (!s.configured) return { label: 'nenastaveno', tone: 'neutral', detail: 'Na serveru chybí OAuth klient nebo soubor pro token (GOOGLE_* v env).' };
  if (!s.connected) {
    return s.error === 'invalid_grant'
      ? { label: 'odpojeno', tone: 'danger', detail: s.error_text ?? 'Google přístup odvolal – připoj účet znovu.' }
      : { label: 'nepřipojeno', tone: 'neutral', detail: `Hub si v Googlu vytvoří vlastní kalendář „${s.calendar_name}“ a do jiných nezasahuje.` };
  }
  if (s.error) return { label: 'Google nedostupný', tone: 'warning', detail: s.error_text ?? 'Poslední ověření se nepovedlo.' };
  return {
    label: 'připojeno', tone: 'success',
    detail: s.calendar_ready ? `Kalendář „${s.calendar_name}“ je připravený.` : 'Kalendář se připravuje.',
  };
}

type SyncCounts = { created: number; updated: number; cancelled: number; errors: number };
export type SyncResult = SyncCounts & { sources?: Record<string, Partial<SyncCounts> & { error?: string }> };

export function anySourceConfigured(data: Pick<CalendarPayload, 'configured' | 'moodle_configured'>): boolean {
  return data.configured ?? data.moodle_configured;
}

/** „Moodle a Google Kalendář“ – connected sources for the page header; empty when none. */
export function connectedSources(data: Pick<CalendarPayload, 'available_sources'>): string {
  const names = (data.available_sources ?? []).filter(s => s.configured).map(s => s.name);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} a ${names[names.length - 1]}` : names[0] ?? '';
}

/** Notice after POST /calendar/sync: summed counts, then each source that failed (names only, never a reason text). */
export function syncNotice(result: SyncResult, available: CalendarPayload['available_sources'] = []): string {
  const text = `Přidáno ${result.created}, změněno ${result.updated}, zrušeno ${result.cancelled}.`
    + (result.errors ? ` ${result.errors} položek se nepodařilo načíst.` : '');
  const failed = Object.entries(result.sources ?? {}).filter(([, r]) => r.error)
    .map(([key]) => available.find(s => s.key === key)?.name ?? key);
  return failed.length ? `${text} Nepodařilo se načíst: ${failed.join(', ')} (uložené události zůstaly).` : text;
}

export function groupEvents(events: CalendarEvent[], today: string) {
  const groups: Record<'today' | 'upcoming' | 'cancelled' | 'past', CalendarEvent[]> = {
    today: [], upcoming: [], cancelled: [], past: [],
  };
  for (const event of [...events].sort((a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime() || a.id - b.id)) {
    const day = event.all_day ? event.starts_on! : pragueDayKey(event.starts_at);
    const end = new Date(event.ends_at).getTime();
    const start = new Date(event.starts_at).getTime();
    const lastDay = event.all_day ? event.ends_on! : pragueDayKey(new Date(end > start ? end - 1 : end));
    if (!isActive(event)) groups.cancelled.push(event);
    else if (day <= today && (event.all_day ? today < lastDay : today <= lastDay)) groups.today.push(event);
    else if (day > today) groups.upcoming.push(event);
    else groups.past.push(event);
  }
  return groups;
}

function shortDate(value: string) {
  return new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(value + 'T00:00:00Z'));
}

export function eventTime(event: CalendarEvent): string {
  if (event.all_day) {
    const last = new Date(event.ends_on! + 'T00:00:00Z');
    last.setUTCDate(last.getUTCDate() - 1);
    const lastDay = last.toISOString().slice(0, 10);
    return `Celý den · ${shortDate(event.starts_on!)}${lastDay === event.starts_on ? '' : ` – ${shortDate(lastDay)}`}`;
  }
  const day = new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'Europe/Prague' });
  const clock = new Intl.DateTimeFormat('cs-CZ', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' });
  const start = new Date(event.starts_at), end = new Date(event.ends_at);
  const finish = start.getTime() === end.getTime() ? '' :
    ` – ${pragueDayKey(start) !== pragueDayKey(end) ? day.format(end) + ' ' : ''}${clock.format(end)}`;
  return `${day.format(start)} · ${clock.format(start)}${finish}`;
}

export function isActive(event: CalendarEvent) {
  return event.status !== 'cancelled' && (event.state ?? 'active') === 'active';
}

export function eventState(event: CalendarEvent) {
  if (event.status === 'cancelled' || event.state === 'cancelled') return 'Zrušeno';
  return event.state === 'source_missing' ? 'Zmizelo ze zdroje' : 'Událost';
}

// ---------- MRK-32: free blocks (derived from active occurrences by the backend) ----------

export interface FreeBlock {
  starts_at: string;
  ends_at: string;
  local_date: string;
  local_start: string;
  local_end: string;
  duration_minutes: number;
}
export interface FreeBlocksPayload {
  start: string;
  end: string;
  min_minutes: number;
  truncated: boolean;
  blocks: FreeBlock[];
}

export const FREE_BLOCK_MINUTES = [15, 30, 60, 90, 120] as const;

/** „1 h 30 min", „45 min", „2 h". */
export function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return [hours ? `${hours} h` : '', rest || !hours ? `${rest} min` : ''].filter(Boolean).join(' ');
}

/** „10:30–12:00 · 1 h 30 min" (backend already gives Prague-local clock times). */
export function freeBlockLabel(block: FreeBlock): string {
  return `${block.local_start}–${block.local_end} · ${formatDuration(block.duration_minutes)}`;
}

/** One local day [day, day+1) with the default 07:00–22:00 bounds; `day` is YYYY-MM-DD. */
export function freeBlocksPath(day: string, minMinutes: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const next = new Date(day + 'T00:00:00Z');
  next.setUTCDate(next.getUTCDate() + 1);
  return `/calendar/free-blocks?start=${day}&end=${next.toISOString().slice(0, 10)}&min_minutes=${minMinutes}`;
}

// ---------- MRK-13: unified day timeline (GET /timeline/day; projection, never stored) ----------

export interface TimelineItem {
  id: string;
  kind: string;
  module_id: string | null;
  title: string;
  subtitle: string;
  starts_at: string | null;
  ends_at: string | null;
  all_day: boolean;
  date: string;
  status: string;
  href: string | null;
  busy: boolean;
  local_start?: string;
  local_end?: string | null;
}
export interface DayTimelinePayload {
  date: string;
  all_day_items: TimelineItem[];
  timed_items: TimelineItem[];
  free_blocks: FreeBlock[];
  free_blocks_from: string[];
  truncated: boolean;
}
export type DayRow = { type: 'item'; key: string; item: TimelineItem } | { type: 'free'; key: string; block: FreeBlock };

export function timelinePath(day: string, minMinutes = 30): string | null {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? `/timeline/day?date=${day}&min_minutes=${minMinutes}` : null;
}

/** Timed items and free gaps in one chronological list. Overlapping items stay separate rows (never merged);
 * on the same instant an item comes before a free gap. Server order is kept for items. */
export function dayRows(data: Pick<DayTimelinePayload, 'timed_items' | 'free_blocks'>): DayRow[] {
  const rows: (DayRow & { at: number; rank: number; index: number })[] = [
    ...data.timed_items.map((item, index) => ({ type: 'item' as const, key: item.id, item, at: Date.parse(item.starts_at!), rank: 0, index })),
    ...data.free_blocks.map((block, index) => ({ type: 'free' as const, key: `free:${block.starts_at}`, block, at: Date.parse(block.starts_at), rank: 1, index })),
  ];
  rows.sort((a, b) => a.at - b.at || a.rank - b.rank || a.index - b.index);
  return rows.map(({ at: _at, rank: _rank, index: _index, ...row }) => row as DayRow);
}

export function timelineTime(item: TimelineItem): string {
  if (!item.local_start) return '';
  return item.local_end && item.local_end !== item.local_start ? `${item.local_start}–${item.local_end}` : item.local_start;
}

// ---------- MRK-264: mapa vytíženosti 14 dní (GET /timeline/load-map; projekce, nic se neukládá) ----------

export type LoadLevel = 'free' | 'light' | 'medium' | 'full' | 'unknown';
export interface LoadMapEntry { id: string; title: string; kind: string; href: string | null; local_start?: string | null; local_end?: string | null }
export interface LoadMapDeadline { id: string; kind: string; title: string; href: string | null; estimate_minutes: number | null; estimable: boolean }
export interface LoadMapDay {
  date: string;
  window_minutes: number;
  busy_known: boolean;
  busy_minutes: number | null;
  free_minutes: number | null;
  longest_free_minutes: number | null;
  free_blocks: FreeBlock[];
  events: LoadMapEntry[];
  all_day: LoadMapEntry[];
  deadlines: LoadMapDeadline[];
  estimate_minutes: number;
  unestimated: number;
  level: LoadLevel;
  level_label: string;
  truncated: boolean;
}
export interface LoadMapPayload {
  start: string;
  end: string;
  days: LoadMapDay[];
  window: { start: string; end: string };
  min_free_minutes: number;
  busy_known: boolean;
  workload_complete: boolean;
  truncated: boolean;
}

export const LOAD_MAP_DAYS = 14;

export function loadMapPath(start: string, days = LOAD_MAP_DAYS): string | null {
  return /^\d{4}-\d{2}-\d{2}$/.test(start) ? `/timeline/load-map?start=${start}&days=${days}` : null;
}

export const LOAD_TONE: Record<LoadLevel, 'success' | 'info' | 'warning' | 'danger' | 'neutral'> = {
  free: 'success', light: 'info', medium: 'warning', full: 'danger', unknown: 'neutral',
};

const WEEKDAYS = ['ne', 'po', 'út', 'st', 'čt', 'pá', 'so'];

/** „po 19. 10." (datum je pražské ISO z backendu – počítá se v UTC, aby nezáleželo na zóně prohlížeče). */
export function loadDayLabel(iso: string): string {
  const d = new Date(iso + 'T00:00:00Z');
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}. ${d.getUTCMonth() + 1}.`;
}

/** Podíl obsazeného okna v % (neznámá obsazenost = 0, číslo vedle říká „neznámé"). */
export const busyPercent = (d: LoadMapDay): number =>
  d.busy_known && d.window_minutes ? Math.round(((d.busy_minutes ?? 0) / d.window_minutes) * 100) : 0;

/** „obsazeno 2 h · volno 13 h (nejdelší 10 h)" nebo „obsazenost neznámá". */
export function loadDayText(d: LoadMapDay): string {
  if (!d.busy_known) return 'obsazenost neznámá';
  const busy = `obsazeno ${formatDuration(d.busy_minutes ?? 0)}`;
  if (!d.free_minutes) return `${busy} · bez volného bloku`;
  const longest = d.longest_free_minutes && d.longest_free_minutes < d.free_minutes ? ` (nejdelší ${formatDuration(d.longest_free_minutes)})` : '';
  return `${busy} · volno ${formatDuration(d.free_minutes)}${longest}`;
}

/** Odhad zbývající práce – zvlášť, nikdy jako obsazený čas. null = žádný termín s odhadem ani bez něj. */
export function estimateText(d: LoadMapDay): string | null {
  const parts: string[] = [];
  if (d.estimate_minutes) parts.push(`odhad práce ${formatDuration(d.estimate_minutes)}`);
  if (d.unestimated) parts.push(`${d.unestimated} bez odhadu`);
  return parts.length ? parts.join(' · ') : null;
}

/** Upozornění na chybějící nebo neúplné údaje celé mapy. */
export function loadMapNotes(p: LoadMapPayload): string[] {
  const notes: string[] = [];
  if (!p.busy_known) notes.push('Obsazenost neznámá – Kalendář je vypnutý nebo nedostupný. Termíny se ukazují dál.');
  if (!p.workload_complete) notes.push('Některé termíny se nepodařilo načíst.');
  if (p.truncated) notes.push('Údaje můžou být neúplné (narazily na limit).');
  return notes;
}
