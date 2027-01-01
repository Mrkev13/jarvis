import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finishBody, isAnswered, parseChoices, questionBody, questionForm, questionsLabel, scoreLabel, topicOptions } from './lib.ts';

const choiceItem = { id: 1, kind: 'choice', choices: ['a', 'b'], correct_choice: 1 };
const openItem = { id: 2, kind: 'open', choices: null, correct_choice: null };

test('form ↔ payload: možnosti po řádcích, prázdná odpověď u výběru = správná možnost na serveru', () => {
  assert.deepEqual(parseChoices(' a \n\n b\n'), ['a', 'b']);
  const body = questionBody({ kind: 'choice', prompt: 'P', answer: ' ', choicesText: 'x\ny', correct: '1', subjectId: '3', topic: '', materialId: '', sourceNote: '' });
  assert.deepEqual([body.choices, body.correct_choice, body.answer, body.subject_id, body.topic], [['x', 'y'], 1, null, 3, null]);
  const open = questionBody({ kind: 'open', prompt: 'P', answer: 'A', choicesText: 'x', correct: '0', subjectId: '', topic: 'T', materialId: '7', sourceNote: '' });
  assert.deepEqual([open.choices, open.correct_choice, open.material_id], [null, null, 7]);
  const back = questionForm({ kind: 'choice', prompt: 'P', answer: 'y', choices: ['x', 'y'], correct_choice: 1, subject_id: null, topic: null, material_id: null, source_note: null });
  assert.deepEqual([back.answer, back.choicesText, back.correct], ['', 'x\ny', '1']);
});

test('rozpracované odpovědi: výběr = zvolená možnost, otevřená = sebehodnocení; neřešené se neposílají', () => {
  assert.equal(isAnswered(choiceItem, { choice: 0 }), true);
  assert.equal(isAnswered(openItem, { text: 'x', revealed: true }), false);
  assert.equal(isAnswered(openItem, { selfCorrect: false }), true);
  assert.deepEqual(finishBody([choiceItem, openItem], { 1: { choice: 0 } }), { answers: [{ item_id: 1, choice: 0 }] });
  assert.deepEqual(finishBody([openItem], { 2: { text: 't', selfCorrect: true } }).answers[0], { item_id: 2, text: 't', self_correct: true });
});

test('popisky: čeština a skóre', () => {
  assert.deepEqual([1, 3, 5].map(questionsLabel), ['1 otázka', '3 otázky', '5 otázek']);
  assert.equal(scoreLabel({ status: 'finished', correct_count: 3, question_count: 4, score_pct: 75 }), '3/4 · 75 %');
  assert.equal(scoreLabel({ status: 'in_progress', correct_count: null, question_count: 4, score_pct: null }), 'nedokončený');
  assert.deepEqual(topicOptions([{ topic: 'b' }, { topic: 'A' }, { topic: 'B' }, { topic: null }]), ['A', 'b']);
});
