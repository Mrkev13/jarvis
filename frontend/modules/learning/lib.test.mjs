import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkUrl, emptyItemForm, formatMinutes, itemBody, itemForm, itemMeta, nextStatuses, parseMinutes } from './lib.ts';
import { LEARNING_UI } from './manifest.ts';

test('čas: minuty, hodiny i h:mm → minuty; nesmysl a mimo rozsah = česká chyba', () => {
  assert.deepEqual(['90', '45 min', '1:30', '1,5 h', '2h'].map(parseMinutes), [90, 45, 90, 90, 120]);
  for (const bad of ['', 'x', '0', '25:00', '1500']) assert.throws(() => parseMinutes(bad), Error, bad);
  assert.deepEqual([45, 60, 195].map(formatMinutes), ['45 min', '1 h', '3 h 15 min']);
});

test('odkaz: jen http(s), prázdný = null', () => {
  assert.equal(checkUrl(' https://x.cz/a '), 'https://x.cz/a');
  assert.equal(checkUrl(''), null);
  assert.throws(() => checkUrl('javascript:alert(1)'));
});

test('formulář ↔ tělo: stav jen při založení, prázdné = null, cíl jako číslo', () => {
  const form = { ...emptyItemForm(), title: '  CCNA   1 ', kind: 'certification', status: 'completed', goalId: '4', credentialId: ' X-1 ' };
  const body = itemBody(form, false);
  assert.deepEqual([body.title, body.status, body.goal_id, body.credential_id, body.provider, body.url], ['CCNA 1', 'completed', 4, 'X-1', null, null]);
  assert.equal('status' in itemBody(form, true), false, 'úprava stav nemění – na to je samostatná akce');
  assert.throws(() => itemBody({ ...form, title: ' ' }, false));
  assert.throws(() => itemBody({ ...form, url: 'ftp://x' }, false));
  const back = itemForm({ title: 'A', kind: 'course', provider: null, status: 'planned', url: null, credential_id: null, goal_id: 3, started_on: null, completed_on: null, valid_until: null, note: null });
  assert.deepEqual([back.goalId, back.provider, back.completedOn], ['3', '', '']);
});

test('řádek a další kroky', () => {
  const item = { kind_label: 'Kurz', provider: 'Coursera', milestones_total: 5, milestones_done: 2, progress_pct: 40, minutes_total: 195, minutes_total_label: '3 h 15 min', completed_on: null, started_on: '2027-01-03', valid_until: null, expired: false };
  assert.equal(itemMeta(item), 'Kurz · Coursera · milníky 2/5 (40 %) · 3 h 15 min · od 3. 1. 2027');
  assert.equal(itemMeta({ ...item, milestones_total: 0, minutes_total: 0, completed_on: '2027-01-09', valid_until: '2026-12-31', expired: true }),
    'Kurz · Coursera · dokončeno 9. 1. 2027 · platnost skončila 31. 12. 2026');
  for (const s of ['planned', 'in_progress', 'paused', 'completed', 'dropped']) assert.ok(!nextStatuses(s).includes(s));
  assert.deepEqual(nextStatuses('in_progress'), ['completed', 'paused', 'dropped']);
});

test('manifest: stránka /learning v menu „Další", parametr hledání odpovídá backendu (?item=)', () => {
  assert.equal(LEARNING_UI.nav.href, '/learning');
  assert.equal(LEARNING_UI.nav.group, 'more');
  assert.deepEqual(LEARNING_UI.searchParams, ['item']);
});
