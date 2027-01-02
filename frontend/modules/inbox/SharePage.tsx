"use client";

import { Suspense, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Button,
  Card,
  CardHeader,
  ContentContainer,
  ErrorState,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  StatusBadge,
} from "@/components/ui";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { captureBody } from "./lib";
import { composeShared, safeGet, safeSet, savedSlot, shareKey } from "./share";

/**
 * Sdílet do Inboxu (MRK-236): cíl Web Share Target (Android, nainstalovaná PWA) i ruční alternativa (iOS, desktop).
 * Ukáže náhled, uloží se až tlačítkem – právě jednou (klíč sdílení v sessionStorage + unikátní client_key na serveru).
 */
export default function SharePage() {
  // useSearchParams potřebuje v Next 16 hranici Suspense
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={3} label="Načítám sdílení…" /></ContentContainer>}>
      <ShareInner />
    </Suspense>
  );
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function ShareInner() {
  const params = useSearchParams();
  const query = params.toString();
  const shared = Boolean(params.get("title") || params.get("text") || params.get("url"));
  const initial = useMemo(
    () => composeShared({ title: params.get("title"), text: params.get("text"), url: params.get("url") }),
    [params],
  );
  const [text, setText] = useState(initial.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(() => shared && safeGet(storage(), savedSlot(query)) === "1");
  const [clipboardNote, setClipboardNote] = useState<string | null>(null);
  const draft = useMemo(() => composeShared({ text }), [text]);
  const canPaste = typeof navigator !== "undefined" && Boolean(navigator.clipboard?.readText);

  async function save() {
    if (draft.empty || saving) return;
    setSaving(true);
    setError(null);
    // u sdílení klíč podle query (obnovení = tentýž klíč); ruční vložení = klíč podle textu v této relaci
    try {
      const key = shareKey(storage(), shared && text === initial.text ? query : `manual:${text}`);
      await apiJson("/inbox", jsonBody("POST", captureBody(draft.text, "share", key)));
      if (shared) safeSet(storage(), savedSlot(query), "1");
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err, "Uložení do Inboxu se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  async function paste() {
    setClipboardNote(null);
    try {
      const value = await navigator.clipboard.readText();
      if (value.trim()) setText(composeShared({ text: value }).text);
      else setClipboardNote("Schránka je prázdná.");
    } catch {
      setClipboardNote("Ke schránce nemám přístup – vlož text ručně (podržet → Vložit).");
    }
  }

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Inbox · sdílení</HudLabel>}
        title="Sdílet do Inboxu"
        subtitle="Ulož text nebo odkaz z jiné aplikace. Nic se neuloží samo a nic nejde do AI."
      />
      <div className="max-w-2xl space-y-4">
        {saved ? (
          <Card as="section" aria-labelledby="share-done" data-testid="share-saved">
            <CardHeader as="h2" title={<span id="share-done">Uloženo do Inboxu</span>} />
            <div className="space-y-3">
              <StatusBadge tone="success" dot>Uloženo</StatusBadge>
              <p className="whitespace-pre-line break-words text-sm text-ink-2">{draft.text}</p>
              <div className="flex flex-wrap gap-2">
                <Link href="/inbox" className="inline-flex min-h-10 items-center rounded-[var(--radius-control)] bg-accent px-3 text-sm font-semibold text-black">
                  Otevřít Inbox
                </Link>
                <Button variant="ghost" onClick={() => { setSaved(false); setText(""); }}>Uložit další</Button>
              </div>
            </div>
          </Card>
        ) : (
          <Card as="section" aria-labelledby="share-preview">
            <CardHeader as="h2" title={<span id="share-preview">{shared ? "Náhled sdíleného" : "Vložit text nebo odkaz"}</span>} />
            <div className="space-y-3">
              {!shared ? (
                <p className="text-sm text-ink-muted" data-testid="share-fallback">
                  Na Androidu v Chromu nainstaluj Hub na plochu – pak se objeví v nabídce Sdílet. Na iPhonu sdílení
                  do webové aplikace nejde: zkopíruj text nebo odkaz a vlož ho sem.
                </p>
              ) : null}
              {[...initial.warnings, ...draft.warnings.filter((w) => !initial.warnings.includes(w))].map((w) => (
                <p key={w} role="note" className="text-xs text-warning">{w}</p>
              ))}
              <FormField label="Text" hint="Můžeš ho před uložením upravit">
                {(p) => (
                  <textarea
                    {...p}
                    rows={5}
                    maxLength={2000}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    className={fieldClass}
                    data-testid="share-text"
                  />
                )}
              </FormField>
              {draft.url ? (
                <p className="break-all text-xs text-ink-muted" data-testid="share-url">
                  Odkaz: <a href={draft.url} target="_blank" rel="noopener noreferrer nofollow" className="text-accent-strong hover:underline">{draft.url}</a>
                </p>
              ) : null}
              {error ? <ErrorState message={error} /> : null}
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" onClick={() => void save()} disabled={draft.empty} busy={saving} busyLabel="Ukládám…" data-testid="share-save">
                  Uložit do Inboxu
                </Button>
                {canPaste ? (
                  <Button variant="secondary" onClick={() => void paste()} disabled={saving}>Vložit ze schránky</Button>
                ) : null}
                <Link href="/inbox" className="inline-flex min-h-10 items-center rounded-[var(--radius-control)] px-3 text-sm text-ink-2 hover:bg-hover">
                  Zrušit
                </Link>
              </div>
              {clipboardNote ? <p className="text-xs text-ink-muted">{clipboardNote}</p> : null}
            </div>
          </Card>
        )}
      </div>
    </ContentContainer>
  );
}
