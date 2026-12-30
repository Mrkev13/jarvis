'use client';

import { useState } from 'react';
import { Button, Card, CardHeader, ConfirmDialog, ErrorState, FormField, fieldClass, StatusBadge } from '@/components/ui';
import { apiJson, errorMessage, jsonBody } from '@/lib/api';
import { googleWriteView, type GoogleWriteStatus } from './lib';

/**
 * MRK-143: připojení Google účtu pro zápis do vyhrazeného kalendáře „Standa Hub“. Odkaz na souhlas Google se otevře
 * v nové kartě; Google přesměruje na 127.0.0.1 (stránka se nenačte) – adresu z adresního řádku vložíš sem.
 */
export function GoogleWriteCard({ status, onChanged }: { status: GoogleWriteStatus; onChanged: () => Promise<void> }) {
  const view = googleWriteView(status);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [response, setResponse] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err, 'Akce se nepovedla.'));
    } finally {
      setBusy(null);
    }
  }

  const start = () => run('start', async () => {
    const r = await apiJson<{ url: string }>('/calendar/google/authorize', jsonBody('POST', {}));
    setAuthUrl(r.url);
    window.open(r.url, '_blank', 'noopener');
  });
  const finish = () => run('connect', async () => {
    await apiJson('/calendar/google/connect', jsonBody('POST', { response }));
    setAuthUrl(null);
    setResponse('');
    await onChanged();
  });
  const post = (key: string, path: string) => run(key, async () => {
    try {
      await apiJson(path, jsonBody('POST', {}));
    } finally {
      await onChanged();
    }
  });

  return (
    <Card as="section" aria-labelledby="google-write" data-google-write>
      <CardHeader as="h2" title={<span id="google-write">Zápis do Google Kalendáře</span>}
        actions={<StatusBadge tone={view.tone} dot><span data-testid="google-write-state">{view.label}</span></StatusBadge>} />
      <p className="text-sm text-ink-muted">{view.detail}</p>
      {error ? <ErrorState message={error} /> : null}
      {status.configured ? (
        <div className="mt-3 space-y-3">
          {authUrl ? (
            <form onSubmit={(e) => { e.preventDefault(); void finish(); }} className="space-y-2">
              <p className="text-sm">
                Potvrď přístup v <a href={authUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-10 items-center underline">okně Google</a>.
                Google tě pak přesměruje na adresu 127.0.0.1, která se nenačte – zkopíruj ji celou z adresního řádku.
              </p>
              <FormField label="Adresa z prohlížeče po potvrzení">
                {(p) => <input {...p} value={response} autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:8765/?state=…&code=…" onChange={(e) => setResponse(e.target.value)} className={fieldClass} />}
              </FormField>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="primary" busy={busy === 'connect'} busyLabel="Připojuji…" disabled={!response.trim()}>Dokončit připojení</Button>
                <Button variant="ghost" onClick={() => { setAuthUrl(null); setResponse(''); }}>Zrušit</Button>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button variant={status.connected ? 'secondary' : 'primary'} busy={busy === 'start'} busyLabel="Otevírám…" onClick={() => void start()}>
                {status.connected || status.error === 'invalid_grant' ? 'Znovu připojit' : 'Připojit Google účet'}
              </Button>
              {status.connected ? (
                <>
                  <Button variant="ghost" busy={busy === 'check'} busyLabel="Ověřuji…" onClick={() => void post('check', '/calendar/google/check')}>Ověřit</Button>
                  <Button variant="ghost" disabled={busy !== null} onClick={() => setConfirmOff(true)}>Odpojit</Button>
                </>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmOff}
        title="Odpojit Google účet?"
        message={`Hub zapomene přístup ke Googlu. Kalendář „${status.calendar_name}“ v Googlu zůstane – smazat ho můžeš ručně.`}
        confirmLabel="Odpojit"
        cancelLabel="Ponechat"
        busyLabel="Odpojuji…"
        onConfirm={async () => { await post('off', '/calendar/google/disconnect'); setConfirmOff(false); }}
        onCancel={() => setConfirmOff(false)}
      />
    </Card>
  );
}
