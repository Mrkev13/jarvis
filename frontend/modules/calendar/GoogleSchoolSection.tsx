'use client';

import { useState } from 'react';
import { Button, ConfirmDialog, ErrorState, StatusBadge } from '@/components/ui';
import { useApiResource } from '@/hooks/useApiResource';
import { useModuleAccess } from '@/hooks/useModules';
import { apiJson, errorMessage, jsonBody } from '@/lib/api';
import { projectionView, SCHOOL_WORDS, type SchoolDeadlinesProjection } from './lib';

/**
 * MRK-145: školní termíny z Moodlu → kalendář „Standa Hub“. Stav a zapnutí patří Škole (`/school/google-calendar`),
 * proto se sekce ukáže jen s dostupným modulem Škola. Zapnutí i vypnutí je potvrzená akce.
 */
export function GoogleSchoolSection({ calendarName }: { calendarName: string }) {
  const { access } = useModuleAccess();
  const enabled = access.isAvailable('school');
  const resource = useApiResource<SchoolDeadlinesProjection>(enabled ? '/school/google-calendar' : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'on' | 'off' | null>(null);
  const p = resource.data;
  if (!enabled || !p) return null;
  const view = projectionView(p, new Date(), SCHOOL_WORDS);

  async function post(key: string, path: string) {
    setBusy(key);
    setError(null);
    try {
      await apiJson(path, jsonBody('POST', {}));
    } catch (err) {
      setError(errorMessage(err, 'Akce se nepovedla.'));
    } finally {
      await resource.reload();
      setBusy(null);
    }
  }

  return (
    <div className="mt-4 space-y-2 border-t border-border pt-3" data-google-school>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">Školní termíny v Googlu</p>
        <StatusBadge tone={view.tone} dot><span data-testid="google-school-state">{view.label}</span></StatusBadge>
      </div>
      <p className="text-sm text-ink-muted">{view.detail}</p>
      {error ? <ErrorState message={error} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant={p.enabled ? 'ghost' : 'primary'} disabled={busy !== null}
          onClick={() => setConfirm(p.enabled ? 'off' : 'on')}>
          {p.enabled ? 'Vypnout termíny v Googlu' : 'Zapisovat školní termíny do Googlu'}
        </Button>
        {p.enabled || p.linked ? (
          <Button variant="secondary" busy={busy === 'sync'} busyLabel="Synchronizuji…"
            onClick={() => void post('sync', '/school/google-calendar/sync')}>Synchronizovat termíny</Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'on' ? 'Zapisovat školní termíny do Googlu?' : 'Vypnout školní termíny v Googlu?'}
        message={confirm === 'on'
          ? `Hub zapíše termíny z Moodlu spárované s předměty do kalendáře „${calendarName}“ (jen název, předmět a odkaz do Hubu, bez obsahu zadání a bez upozornění). Zrušený nebo zmizelý termín z Googlu smaže.`
          : `Hub smaže ${p.linked} ${p.linked === 1 ? 'událost' : p.linked >= 2 && p.linked <= 4 ? 'události' : 'událostí'} školních termínů z kalendáře „${calendarName}“. Termíny v Hubu zůstanou.`}
        confirmLabel={confirm === 'on' ? 'Zapnout' : 'Vypnout a smazat'}
        cancelLabel="Zpět"
        busyLabel={confirm === 'on' ? 'Zapínám…' : 'Vypínám…'}
        onConfirm={async () => {
          await post('toggle', confirm === 'on' ? '/school/google-calendar/enable' : '/school/google-calendar/disable');
          setConfirm(null);
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
