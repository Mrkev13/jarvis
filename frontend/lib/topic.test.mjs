import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canSearchTopic, countLabel, hiddenNote, topicExact, topicGroups, topicHref, topicQuery } from './topic.ts';

const r = (id, area, score, type = id.split(':')[0]) => ({ id, type, title: id, subtitle: '', area, href: `/x?${id}`, score });
const payload = {
  query: 'matematika',
  exact: [r('subject:1', 'school', 100)],
  related: [r('exam:1', 'school', 30), r('assignment:2', 'school', 45), r('personal_task:3', 'tasks', 70), r('memory:4', 'memory', 30)],
  total: 5, shown: 5, hidden_by_type: {},
};

test('odkaz a dotaz: oříznutý, zakódovaný, min. 2 znaky', () => {
  assert.equal(topicHref('  Matematika 1 '), '/topic?q=Matematika%201');
  assert.equal(topicQuery(null), '');
  assert.equal(topicQuery('x'.repeat(150)).length, 100);
  assert.deepEqual(['m', ' m ', 'ma'].map(canSearchTopic), [false, false, true]);
});

test('skupiny po oblastech: nejlepší shoda první, uvnitř podle skóre', () => {
  const groups = topicGroups(payload);
  assert.deepEqual(groups.map((g) => g.key), ['tasks', 'school', 'memory']);
  assert.deepEqual(groups[1].results.map((x) => x.id), ['assignment:2', 'exam:1']);
});

test('vypnutý modul: jeho záznamy zmizí i z přesných shod', () => {
  const access = { allowsEntity: (type) => type !== 'personal_task' && type !== 'subject', allowsPath: () => true };
  const groups = topicGroups(payload, access);
  assert.ok(!groups.some((g) => g.results.some((x) => x.type === 'personal_task')));
  assert.deepEqual(topicExact(payload, access), []);
});

test('skryté záznamy se přiznají, počty česky', () => {
  assert.equal(hiddenNote(payload), '');
  assert.equal(hiddenNote({ ...payload, hidden_by_type: { reminder: 3, exam: 3 } }), 'Dalších 6 záznamů se nevešlo – upřesni téma.');
  assert.equal(hiddenNote({ ...payload, hidden_by_type: { reminder: 1 } }), 'Další záznam se nevešel – upřesni téma.');
  assert.equal(hiddenNote({ ...payload, hidden_by_type: { reminder: 2, exam: 1 } }), 'Další 3 záznamy se nevešly – upřesni téma.');
  assert.deepEqual([1, 3, 7].map(countLabel), ['1 záznam', '3 záznamy', '7 záznamů']);
});
