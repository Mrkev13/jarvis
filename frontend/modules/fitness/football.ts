// MRK-251: fotbalová evidence – typy a čisté pomocné funkce (formulář → payload, texty statistik). Statistiky
// počítá backend (modules/fitness/football.py); tady jen zobrazení. Žádné zdravotní hodnocení ani doporučení.

export type FootballKind = 'match' | 'training';
export type FootballEntry = {
  id: number; kind: FootballKind; kind_label: string; played_on: string; attended: boolean; position: string | null;
  minutes: number | null; opponent: string | null; notes: string | null; workout_id: number | null;
  rehab_session_id: number | null; archived: boolean; season: string;
};
export type FootballStats = {
  matches: number; matches_played: number; matches_missed: number; minutes: number; avg_minutes: number | null;
  trainings: number; trainings_attended: number; training_attendance_pct: number | null;
  minutes_by_position: { position: string; minutes: number }[];
};
export type FootballList = { season: string; season_start: number; entries: FootballEntry[]; stats: FootballStats };

export type FootballDraft = {
  kind: FootballKind; played_on: string; attended: boolean; position: string; minutes: string; opponent: string;
  notes: string; workout_id: string; rehab_session_id: string;
};
export type FootballPayload = {
  kind: FootballKind; played_on: string; attended: boolean; position: string | null; minutes: number | null;
  opponent: string | null; notes: string | null; workout_id: number | null; rehab_session_id: number | null;
};

export const POSITIONS = ['Brankář', 'Obránce', 'Záložník', 'Útočník'] as const;

export function emptyDraft(today: string): FootballDraft {
  return { kind: 'match', played_on: today, attended: true, position: '', minutes: '', opponent: '', notes: '',
    workout_id: '', rehab_session_id: '' };
}

const optionalId = (raw: string) => (/^[1-9][0-9]*$/.test(raw) ? Number(raw) : null);
const text = (raw: string) => raw.trim() || null;

/** Formulář → tělo POST /fitness/football. Chyba = česká hláška pro uživatele. */
export function buildFootballPayload(d: FootballDraft, today: string): FootballPayload {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.played_on)) throw new Error('Vyplň datum.');
  if (d.played_on > today) throw new Error('Datum nesmí být v budoucnu.');
  let minutes: number | null = null;
  if (d.attended && d.minutes.trim()) {
    if (!/^\d{1,3}$/.test(d.minutes.trim()) || Number(d.minutes) > 300) throw new Error('Minuty: celé číslo 0–300.');
    minutes = Number(d.minutes);
  }
  return {
    kind: d.kind, played_on: d.played_on, attended: d.attended, position: d.attended ? text(d.position) : null, minutes,
    opponent: d.kind === 'match' ? text(d.opponent) : null, notes: text(d.notes),
    workout_id: optionalId(d.workout_id), rehab_session_id: optionalId(d.rehab_session_id),
  };
}

/** Jeden řádek historie: „Zápas vs. X · 90 min · Obránce“ / „Trénink · neúčast“. */
export function entrySummary(e: FootballEntry): string {
  const head = e.kind_label + (e.kind === 'match' && e.opponent ? ` vs. ${e.opponent}` : '');
  if (!e.attended) return `${head} · neúčast`;
  const parts = [head];
  if (e.minutes != null) parts.push(`${e.minutes} min`);
  if (e.position) parts.push(e.position);
  return parts.join(' · ');
}

/** Řádky statistik sezóny (jen počty z evidence). */
export function statLines(s: FootballStats): { label: string; value: string }[] {
  return [
    { label: 'Zápasy (odehráno / celkem)', value: `${s.matches_played} / ${s.matches}` },
    { label: 'Odehrané minuty', value: `${s.minutes} min${s.avg_minutes != null ? ` · Ø ${s.avg_minutes} min/zápas` : ''}` },
    { label: 'Tréninky (účast / celkem)', value: `${s.trainings_attended} / ${s.trainings}${s.training_attendance_pct != null ? ` · ${s.training_attendance_pct} %` : ''}` },
  ];
}

/** Rok začátku sezóny (1. 7.) pro dané datum YYYY-MM-DD. */
export function seasonStart(day: string): number {
  const [y, m] = day.split('-').map(Number);
  return m >= 7 ? y : y - 1;
}

/** Cesta seznamu: bez sezóny = aktuální (server, Praha); archivované vždy (UI je umí obnovit). */
export function footballListPath(season: number | null): string {
  return `/fitness/football?include_archived=true${season != null ? `&season=${season}` : ''}`;
}
