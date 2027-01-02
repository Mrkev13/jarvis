// MRK-251: fotbalová evidence – payload formuláře, texty historie a statistik.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFootballPayload, emptyDraft, entrySummary, footballListPath, seasonStart, statLines } from './football.ts';

const TODAY = '2026-10-09';

test('payload: zápas s minutami, pozicí a soupeřem; prázdné = null', () => {
  const p = buildFootballPayload({ ...emptyDraft(TODAY), minutes: '90', position: 'Obránce', opponent: ' FC X ' }, TODAY);
  assert.deepEqual(p, { kind: 'match', played_on: TODAY, attended: true, position: 'Obránce', minutes: 90, opponent: 'FC X',
    notes: null, workout_id: null, rehab_session_id: null });
});

test('payload: neúčast nemá minuty ani pozici, trénink nemá soupeře, odkazy jen kladná id', () => {
  const absent = buildFootballPayload({ ...emptyDraft(TODAY), attended: false, minutes: '45', position: 'Útočník' }, TODAY);
  assert.equal(absent.minutes, null);
  assert.equal(absent.position, null);
  const training = buildFootballPayload({ ...emptyDraft(TODAY), kind: 'training', opponent: 'X', workout_id: '3', rehab_session_id: 'x' }, TODAY);
  assert.equal(training.opponent, null);
  assert.equal(training.workout_id, 3);
  assert.equal(training.rehab_session_id, null);
});

test('payload: chyby', () => {
  assert.throws(() => buildFootballPayload({ ...emptyDraft(TODAY), played_on: '2026-10-10' }, TODAY), /budoucnu/);
  assert.throws(() => buildFootballPayload({ ...emptyDraft(TODAY), minutes: '301' }, TODAY), /0–300/);
  assert.throws(() => buildFootballPayload({ ...emptyDraft(TODAY), minutes: '-1' }, TODAY), /0–300/);
  assert.throws(() => buildFootballPayload({ ...emptyDraft(TODAY), played_on: '' }, TODAY), /datum/);
});

test('texty historie a statistik', () => {
  const base = { id: 1, kind: 'match', kind_label: 'Zápas', played_on: TODAY, attended: true, position: 'Obránce', minutes: 90,
    opponent: 'FC X', notes: null, workout_id: null, rehab_session_id: null, archived: false, season: '2026/27' };
  assert.equal(entrySummary(base), 'Zápas vs. FC X · 90 min · Obránce');
  assert.equal(entrySummary({ ...base, attended: false }), 'Zápas vs. FC X · neúčast');
  const lines = statLines({ matches: 3, matches_played: 2, matches_missed: 1, minutes: 120, avg_minutes: 60, trainings: 2,
    trainings_attended: 1, training_attendance_pct: 50, minutes_by_position: [] });
  assert.deepEqual(lines.map((l) => l.value), ['2 / 3', '120 min · Ø 60 min/zápas', '1 / 2 · 50 %']);
  assert.ok(!JSON.stringify(lines).match(/doporuč|zdrav|návrat/i));
  assert.equal(seasonStart('2026-07-01'), 2026);
  assert.equal(seasonStart('2027-06-30'), 2026);
});

test('cesta seznamu: aktuální sezóna bez parametru, jinak season (odkaz z hledání na minulý ročník)', () => {
  assert.equal(footballListPath(null), '/fitness/football?include_archived=true');
  assert.equal(footballListPath(2025), '/fitness/football?include_archived=true&season=2025');
  assert.equal(seasonStart('2025-10-01'), 2025);
  assert.equal(seasonStart('2026-06-30'), 2025);
  assert.equal(seasonStart('2026-07-01'), 2026);
});
