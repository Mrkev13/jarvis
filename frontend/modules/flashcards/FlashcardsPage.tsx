"use client";

import { Suspense, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  ContentContainer,
  EmptyState,
  EntityList,
  EntityRow,
  ErrorState,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  PageSection,
  Progress,
  StatusBadge,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  activeDeckId,
  advanceQueue,
  cardBody,
  cardForm,
  cardMeta,
  cardsLabel,
  deckBody,
  deckForm,
  deckMeta,
  emptyCardForm,
  emptyDeckForm,
  GRADE_OPTIONS,
  sourceLabel,
  STATE_META,
  type Card as FlashCard,
  type CardForm,
  type DeckDetail,
  type DeckForm,
  type FlashcardsPayload,
  type Grade,
  type ResolvedCardDeck,
  type SessionPayload,
} from "./lib";

type ArchiveTarget = { kind: "deck"; id: number; name: string } | { kind: "card"; id: number; name: string };

/** Procvičování: otázka → „Ukázat odpověď“ → ohodnocení. Další termín spočítá backend (bez modelu). */
function StudySession({ deckId, onDone }: { deckId: number; onDone: () => void }) {
  const res = useApiResource<SessionPayload>(`/flashcards/decks/${deckId}/session`);
  // fronta relace: po první odpovědi vlastní stav (zodpovězené ubývají), do té doby data ze serveru
  const [answeredQueue, setQueue] = useState<FlashCard[] | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answered, setAnswered] = useState(0);

  const queue = answeredQueue ?? res.data?.cards ?? null;

  if (res.loading || queue === null) {
    return res.status === "error" ? <ErrorState message={res.error} onRetry={() => void res.reload()} /> : <LoadingState lines={2} label="Načítám kartičky…" />;
  }
  const current = queue[0];

  async function grade(g: Grade) {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiJson<{ reviews_total: number }>(`/flashcards/cards/${current.id}/review`, jsonBody("POST", { grade: g, expected_reviews: current.reviews_total }));
      setQueue(advanceQueue(queue ?? [], current, g, r));
      setAnswered((n) => n + 1);
      setRevealed(false);
    } catch (err) {
      setError(errorMessage(err, "Hodnocení se nepovedlo uložit."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card as="section" aria-labelledby="flash-study" data-flash-study>
      <CardHeader as="h2" title={<span id="flash-study">Procvičování</span>} />
      {error ? <ErrorState message={error} /> : null}
      {!current ? (
        <div className="space-y-3">
          <EmptyState compact>{answered ? `Hotovo – zopakováno ${cardsLabel(answered)}. Další přijdou podle plánu.` : "Dnes tu nic k opakování není."}</EmptyState>
          <Button variant="secondary" onClick={onDone}>Zavřít procvičování</Button>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-xs text-muted" aria-live="polite">Zbývá {cardsLabel(queue.length)}{answered ? ` · hotovo ${answered}` : ""}</p>
          <div className="rounded-md border border-border bg-surface-2 p-4">
            <p className="text-xs uppercase tracking-wide text-muted">Otázka{current.topic ? ` · ${current.topic}` : ""}</p>
            <p className="mt-1 whitespace-pre-wrap text-lg" data-testid="study-front">{current.front}</p>
          </div>
          {revealed ? (
            <>
              <div className="rounded-md border border-border p-4">
                <p className="text-xs uppercase tracking-wide text-muted">Odpověď</p>
                <p className="mt-1 whitespace-pre-wrap" data-testid="study-back">{current.back}</p>
                {sourceLabel(current) ? <p className="mt-2 text-xs text-muted">Zdroj: {sourceLabel(current)}</p> : null}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Jak dobře jsi to věděl?">
                {GRADE_OPTIONS.map((o) => (
                  <Button key={o.value} variant={o.variant} disabled={busy} onClick={() => void grade(o.value)} aria-label={`${o.label} – ${o.hint}`}>
                    {o.label}
                  </Button>
                ))}
              </div>
            </>
          ) : (
            <Button variant="primary" className="w-full" onClick={() => setRevealed(true)}>Ukázat odpověď</Button>
          )}
          <Button variant="ghost" size="sm" onClick={onDone}>Ukončit</Button>
        </div>
      )}
    </Card>
  );
}

function DeckView({ deckId, overview, onBack, onChanged, startStudy }: {
  deckId: number; overview: FlashcardsPayload; onBack: () => void; onChanged: () => Promise<void>; startStudy: boolean;
}) {
  const res = useApiResource<DeckDetail>(`/flashcards/decks/${deckId}`);
  const [studying, setStudying] = useState(startStudy);
  const [form, setForm] = useState<CardForm>(() => emptyCardForm());
  const [editId, setEditId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archive, setArchive] = useState<ArchiveTarget | null>(null);
  const [shown, setShown] = useState<number | null>(null);

  async function reload() {
    await Promise.all([res.reload(), onChanged()]);
  }

  async function act(key: string, path: string) {
    setBusyKey(key);
    setError(null);
    try {
      await apiJson(path, jsonBody("POST", {}));
      await reload();
    } catch (err) {
      setError(errorMessage(err, "Akce se nepovedla."));
    } finally {
      setBusyKey(null);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = cardBody(form, editId ? undefined : deckId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await apiJson(editId ? `/flashcards/cards/${editId}` : "/flashcards/cards", jsonBody(editId ? "PUT" : "POST", body));
      setForm(emptyCardForm(editId ? "" : form.topic));
      setEditId(null);
      await reload();
    } catch (err) {
      setError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  const data = res.data;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>← Všechny sady</Button>
        {data && data.deck.due > 0 && !studying ? (
          <Button variant="primary" size="sm" onClick={() => setStudying(true)}>Procvičovat ({cardsLabel(data.deck.due)})</Button>
        ) : null}
      </div>
      {error ? <ErrorState message={error} /> : null}
      {res.loading ? (
        <LoadingState lines={4} label="Načítám sadu…" />
      ) : res.status === "error" || !data ? (
        <ErrorState message={res.error} onRetry={() => void res.reload()} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          <div className="min-w-0 space-y-6">
            <h2 className="text-xl font-semibold" data-testid="deck-title">{data.deck.name}</h2>
            <p className="text-sm text-muted">{deckMeta(data.deck)}</p>
            {studying ? <StudySession deckId={deckId} onDone={() => { setStudying(false); void reload(); }} /> : null}

            <PageSection labelledBy="flash-topics" title="Zvládnutá témata">
              {data.topics.length ? (
                <ul className="space-y-3" data-flash-topics>
                  {data.topics.map((t) => (
                    <li key={t.label}>
                      <div className="mb-1 flex justify-between gap-2 text-sm">
                        <span>{t.label}</span>
                        <span className="text-muted">{t.mastered}/{t.total} · {t.mastered_pct} %</span>
                      </div>
                      <Progress value={t.mastered_pct} label={`Zvládnuto: ${t.label}`} tone={t.mastered_pct === 100 ? "success" : "accent"} size="sm" />
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState compact>Zatím žádné kartičky – přidej první vpravo.</EmptyState>
              )}
            </PageSection>

            <PageSection labelledBy="flash-cards" title="Kartičky">
              {data.cards.length ? (
                <EntityList label="Kartičky">
                  {data.cards.map((c, idx) => {
                    const key = `card-${c.id}`;
                    const meta = STATE_META[c.state];
                    return (
                      <EntityRow
                        key={c.id}
                        searchTarget={`card-${c.id}`}
                        style={staggerStyle(idx)}
                        className="motion-card"
                        busy={busyKey === key}
                        title={<span data-testid="card-front">{c.front}</span>}
                        badges={<StatusBadge tone={meta.tone} dot>{meta.label}</StatusBadge>}
                        meta={
                          <span>
                            {cardMeta(c)}
                            {shown === c.id ? <span className="mt-1 block whitespace-pre-wrap text-foreground">{c.back}{sourceLabel(c) ? ` (zdroj: ${sourceLabel(c)})` : ""}</span> : null}
                          </span>
                        }
                        actions={
                          <>
                            <Button size="sm" variant="ghost" aria-expanded={shown === c.id} aria-label={`Odpověď: ${c.front}`} onClick={() => setShown(shown === c.id ? null : c.id)}>
                              {shown === c.id ? "Skrýt" : "Odpověď"}
                            </Button>
                            <Button size="sm" variant="ghost" disabled={busyKey === key} aria-label={`Upravit kartičku: ${c.front}`} onClick={() => { setEditId(c.id); setForm(cardForm(c)); }}>Upravit</Button>
                            <Button size="sm" variant="ghost" disabled={busyKey === key} aria-label={`Archivovat kartičku: ${c.front}`} onClick={() => setArchive({ kind: "card", id: c.id, name: c.front })}>Archivovat</Button>
                          </>
                        }
                      />
                    );
                  })}
                </EntityList>
              ) : null}
            </PageSection>

            {data.archived_cards.length ? (
              <PageSection labelledBy="flash-archived-cards" title="Archivované kartičky">
                <EntityList label="Archivované kartičky">
                  {data.archived_cards.map((c) => (
                    <EntityRow key={c.id} muted busy={busyKey === `card-${c.id}`} title={c.front}
                      actions={<Button size="sm" variant="ghost" aria-label={`Obnovit kartičku: ${c.front}`} onClick={() => void act(`card-${c.id}`, `/flashcards/cards/${c.id}/restore`)}>Obnovit</Button>} />
                  ))}
                </EntityList>
              </PageSection>
            ) : null}
          </div>

          <Card as="section" aria-labelledby="flash-card-form">
            <CardHeader as="h2" title={<span id="flash-card-form">{editId ? "Upravit kartičku" : "Nová kartička"}</span>} />
            <form onSubmit={(e) => void submit(e)} className="space-y-3">
              <FormField label="Otázka">
                {(p) => <textarea {...p} rows={2} value={form.front} placeholder="Co je determinant?" onChange={(e) => setForm((f) => ({ ...f, front: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Odpověď">
                {(p) => <textarea {...p} rows={3} value={form.back} onChange={(e) => setForm((f) => ({ ...f, back: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Téma" hint="Nepovinné – podle něj se počítá přehled zvládnutých témat">
                {(p) => <input {...p} value={form.topic} onChange={(e) => setForm((f) => ({ ...f, topic: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Zdroj z materiálů" hint="Nepovinné – jen materiály stažené z Moodle">
                {(p) => (
                  <select {...p} value={form.materialId} onChange={(e) => setForm((f) => ({ ...f, materialId: e.target.value }))} className={fieldClass}>
                    <option value="">Bez odkazu</option>
                    {overview.materials.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
                  </select>
                )}
              </FormField>
              <FormField label="Kde v materiálu" hint="Nepovinné – slajd, kapitola, strana">
                {(p) => <input {...p} value={form.sourceNote} placeholder="slajd 12" onChange={(e) => setForm((f) => ({ ...f, sourceNote: e.target.value }))} className={fieldClass} />}
              </FormField>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">{editId ? "Uložit změny" : "Přidat kartičku"}</Button>
                {editId ? <Button variant="ghost" onClick={() => { setEditId(null); setForm(emptyCardForm()); }}>Zrušit</Button> : null}
              </div>
            </form>
          </Card>
        </div>
      )}
      <ConfirmDialog
        open={archive !== null}
        title="Archivovat kartičku?"
        message={archive ? `„${archive.name}“ se přestane opakovat. Historie zůstane a jde ji kdykoli obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archive) await act(`card-${archive.id}`, `/flashcards/cards/${archive.id}/archive`);
          setArchive(null);
        }}
        onCancel={() => setArchive(null)}
      />
    </>
  );
}

function FlashcardsInner() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const res = useApiResource<FlashcardsPayload>("/flashcards");
  const [form, setForm] = useState<DeckForm>(() => emptyDeckForm());
  const [editId, setEditId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archive, setArchive] = useState<ArchiveTarget | null>(null);
  const [cardDeck, setCardDeck] = useState<ResolvedCardDeck | null>(null);

  const cardParam = params.get("card");
  useEffect(() => {
    // odkaz na kartičku (vyhledávání, Změny) → otevře její sadu
    if (!cardParam || params.get("deck")) return;
    let alive = true;
    apiJson<{ deck_id: number }>(`/flashcards/cards/${cardParam}/reviews`).then((r) => { if (alive) setCardDeck({ card: cardParam, deck: r.deck_id }); }).catch(() => {});
    return () => { alive = false; };
  }, [cardParam, params]);

  const deckParam = activeDeckId(params.get("deck"), cardParam, cardDeck);
  const openDeck = (id: number | null, study = false) =>
    router.push(id ? `${pathname}?deck=${id}${study ? "&study=1" : ""}` : pathname);

  async function act(key: string, path: string) {
    setBusyKey(key);
    setError(null);
    try {
      await apiJson(path, jsonBody("POST", {}));
      await res.reload();
    } catch (err) {
      setError(errorMessage(err, "Akce se nepovedla."));
    } finally {
      setBusyKey(null);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = deckBody(form);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await apiJson(editId ? `/flashcards/decks/${editId}` : "/flashcards/decks", jsonBody(editId ? "PUT" : "POST", body));
      setForm(emptyDeckForm());
      setEditId(null);
      await res.reload();
    } catch (err) {
      setError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  const data = res.data;
  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · škola</HudLabel>}
        title="Kartičky"
        subtitle="Sady otázek podle předmětu a tématu. Další opakování se počítá z tvého hodnocení – bez AI."
      />
      {error ? <ErrorState message={error} /> : null}
      {res.loading ? (
        <LoadingState lines={4} label="Načítám kartičky…" />
      ) : res.status === "error" || !data ? (
        <ErrorState message={res.error} onRetry={() => void res.reload()} />
      ) : deckParam ? (
        <DeckView key={deckParam} deckId={deckParam} overview={data} onBack={() => openDeck(null)} onChanged={res.reload}
          startStudy={params.get("study") === "1"} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          <div className="min-w-0 space-y-6">
            <p className="text-sm text-muted" data-flash-totals>
              Celkem {cardsLabel(data.totals.total)} · k opakování {data.totals.due} · zvládnuto {data.totals.mastered}
            </p>
            <PageSection labelledBy="flash-decks" title="Sady">
              {data.decks.length ? (
                <EntityList label="Sady kartiček">
                  {data.decks.map((d, idx) => (
                    <EntityRow
                      key={d.id}
                      searchTarget={`deck-${d.id}`}
                      style={staggerStyle(idx)}
                      className="motion-card"
                      tone={d.due ? "warning" : "neutral"}
                      busy={busyKey === `deck-${d.id}`}
                      title={<button type="button" className="inline-flex min-h-10 items-center text-left hover:underline" onClick={() => openDeck(d.id)} data-testid="deck-name">{d.name}</button>}
                      badges={d.due ? <StatusBadge tone="warning" dot>{d.due} k opakování</StatusBadge> : null}
                      meta={deckMeta(d)}
                      actions={
                        <>
                          {d.due ? <Button size="sm" variant="secondary" aria-label={`Procvičovat: ${d.name}`} onClick={() => openDeck(d.id, true)}>Procvičovat</Button> : null}
                          <Button size="sm" variant="ghost" aria-label={`Upravit sadu: ${d.name}`} onClick={() => { setEditId(d.id); setForm(deckForm(d)); }}>Upravit</Button>
                          <Button size="sm" variant="ghost" aria-label={`Archivovat sadu: ${d.name}`} onClick={() => setArchive({ kind: "deck", id: d.id, name: d.name })}>Archivovat</Button>
                        </>
                      }
                    />
                  ))}
                </EntityList>
              ) : (
                <EmptyState compact>Zatím žádná sada – založ první vpravo (např. podle předmětu nebo zkoušky).</EmptyState>
              )}
            </PageSection>
            {data.archived_decks.length ? (
              <PageSection labelledBy="flash-archived" title="Archivované sady">
                <EntityList label="Archivované sady">
                  {data.archived_decks.map((d) => (
                    <EntityRow key={d.id} muted busy={busyKey === `deck-${d.id}`} title={d.name}
                      actions={<Button size="sm" variant="ghost" aria-label={`Obnovit sadu: ${d.name}`} onClick={() => void act(`deck-${d.id}`, `/flashcards/decks/${d.id}/restore`)}>Obnovit</Button>} />
                  ))}
                </EntityList>
              </PageSection>
            ) : null}
          </div>

          <Card as="section" aria-labelledby="flash-deck-form">
            <CardHeader as="h2" title={<span id="flash-deck-form">{editId ? "Upravit sadu" : "Nová sada"}</span>} />
            <form onSubmit={(e) => void submit(e)} className="space-y-3">
              <FormField label="Název">
                {(p) => <input {...p} value={form.name} placeholder="Lineární algebra – zkouška" onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Předmět" hint="Nepovinné">
                {(p) => (
                  <select {...p} value={form.subjectId} onChange={(e) => setForm((f) => ({ ...f, subjectId: e.target.value }))} className={fieldClass}>
                    <option value="">Bez předmětu</option>
                    {data.subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                )}
              </FormField>
              <FormField label="Téma" hint="Nepovinné">
                {(p) => <input {...p} value={form.topic} onChange={(e) => setForm((f) => ({ ...f, topic: e.target.value }))} className={fieldClass} />}
              </FormField>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">{editId ? "Uložit změny" : "Založit sadu"}</Button>
                {editId ? <Button variant="ghost" onClick={() => { setEditId(null); setForm(emptyDeckForm()); }}>Zrušit</Button> : null}
              </div>
            </form>
          </Card>
        </div>
      )}
      <ConfirmDialog
        open={archive !== null}
        title="Archivovat sadu?"
        message={archive ? `${archive.name} zmizí z Dnes a z procvičování. Nic se nemaže a jde to kdykoli obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archive) await act(`deck-${archive.id}`, `/flashcards/decks/${archive.id}/archive`);
          setArchive(null);
        }}
        onCancel={() => setArchive(null)}
      />
    </ContentContainer>
  );
}

/** Studijní kartičky (MRK-238): sady, ruční kartičky s odkazem na materiál, procvičování s deterministickým plánem. */
export default function FlashcardsPage() {
  return (
    <Suspense fallback={null}>
      <FlashcardsInner />
    </Suspense>
  );
}
