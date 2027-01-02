import { test } from 'node:test';
import assert from 'node:assert/strict';

// MRK-145: stav projekce školních termínů – stejná logika jako rozvrh, vlastní slova
test('projectionView se slovy školních termínů', async () => {
  const { projectionView, SCHOOL_WORDS } = await import('./lib.ts');
  const base = { enabled: false, linked: 0, pending: 0, last_sync_at: null, last_full_at: null, error: null, error_text: null, next_attempt_at: null, connected: true, deadlines: 0 };
  assert.equal(projectionView(base, new Date(), SCHOOL_WORDS).detail, 'Školní termíny se do Googlu nezapisují.');
  assert.match(projectionView({ ...base, linked: 2 }, new Date(), SCHOOL_WORDS).detail, /Zbývá smazat 2 události školních termínů/);
  const now = new Date('2027-02-15T10:00:00Z');
  const on = projectionView({ ...base, enabled: true, linked: 1, last_sync_at: '2027-02-15T09:59:50+00:00' }, now, SCHOOL_WORDS);
  assert.equal(on.detail, 'V Googlu 1 událost školních termínů, synchronizováno právě teď.');
  assert.equal(projectionView({ ...base, enabled: true, linked: 1 }, now).detail, 'V Googlu 1 událost rozvrhu.', 'výchozí = rozvrh');
});
