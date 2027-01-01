"use client";

import { Suspense, useState } from "react";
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
  StatusBadge,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  emptyQuestionForm,
  finishBody,
  isAnswered,
  questionBody,
  questionForm,
  questionMeta,
  questionsLabel,
  scoreLabel,
  scoreTone,
  sourceLabel,
  topicOptions,
  type AttemptDetail,
  type AttemptItem,
  type Draft,
  type QuestionForm,
  type QuizzesPayload,
} from "./lib";

/** Běžící test: jedna otázka po druhé, odpovědi drží klient a na server jdou najednou při vyhodnocení. */
function Runner({ attempt, onFinished }: { attempt: AttemptDetail; onFinished: (a: AttemptDetail) => void }) {
  const [idx, setIdx] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const item = attempt.items[idx];
  const d = drafts[item.id] ?? {};
  const answered = attempt.items.filter((i) => isAnswered(i, drafts[i.id])).length;
  const set = (patch: Draft) => setDrafts((all) => ({ ...all, [item.id]: { ...all[item.id], ...patch } }));

  async function finish() {
    setBusy(true);
    setError(null);
    try {
      onFinished(await apiJson<AttemptDetail>(`/quizzes/attempts/${attempt.id}/finish`, jsonBody("POST", finishBody(attempt.items, drafts))));
    } catch (err) {
      setError(errorMessage(err, "Test se nepodařilo vyhodnotit."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card as="section" aria-labelledby="quiz-run" data-quiz-run>
      <CardHeader as="h2" title={<span id="quiz-run">Test · otázka {idx + 1} z {attempt.question_count}</span>}
        actions={<span className="text-xs text-muted" aria-live="polite">zodpovězeno {answered}/{attempt.question_count}</span>} />
      {error ? <ErrorState message={error} /> : null}
      <div className="space-y-4">
        <div className="rounded-md border border-border bg-surface-2 p-4">
          <p className="text-xs uppercase tracking-wide text-muted">{item.kind === "choice" ? "Vyber odpověď" : "Odpověz"}{item.topic ? ` · ${item.topic}` : ""}</p>
          <p className="mt-1 whitespace-pre-wrap text-lg" data-testid="quiz-prompt">{item.prompt}</p>
        </div>
        {item.kind === "choice" ? (
          <fieldset className="space-y-2">
            <legend className="sr-only">Možnosti</legend>
            {(item.choices ?? []).map((c, i) => (
              <label key={i} className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 ${d.choice === i ? "border-accent bg-accent/10" : "border-border"}`}>
                <input type="radio" name={`item-${item.id}`} checked={d.choice === i} onChange={() => set({ choice: i })} />
                <span>{c}</span>
              </label>
            ))}
          </fieldset>
        ) : (
          <div className="space-y-3">
            <FormField label="Tvoje odpověď" hint="Nepovinné – pro porovnání se vzorovou">
              {(p) => <textarea {...p} rows={3} value={d.text ?? ""} onChange={(e) => set({ text: e.target.value })} className={fieldClass} />}
            </FormField>
            {d.revealed ? (
              <>
                <div className="rounded-md border border-border p-4">
                  <p className="text-xs uppercase tracking-wide text-muted">Vzorová odpověď</p>
                  <p className="mt-1 whitespace-pre-wrap" data-testid="quiz-answer">{item.answer}</p>
                  {sourceLabel(item) ? <p className="mt-2 text-xs text-muted">Zdroj: {sourceLabel(item)}</p> : null}
                </div>
                <div className="grid grid-cols-2 gap-2" role="group" aria-label="Měl jsi to správně?">
                  <Button variant={d.selfCorrect === true ? "primary" : "secondary"} aria-pressed={d.selfCorrect === true} onClick={() => set({ selfCorrect: true })}>Správně</Button>
                  <Button variant={d.selfCorrect === false ? "danger" : "secondary"} aria-pressed={d.selfCorrect === false} onClick={() => set({ selfCorrect: false })}>Špatně</Button>
                </div>
              </>
            ) : (
              <Button variant="secondary" className="w-full" onClick={() => set({ revealed: true })}>Ukázat vzorovou odpověď</Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" disabled={idx === 0} onClick={() => setIdx(idx - 1)}>Předchozí</Button>
          {idx < attempt.items.length - 1 ? <Button variant="secondary" onClick={() => setIdx(idx + 1)}>Další</Button> : null}
          <Button variant="primary" busy={busy} busyLabel="Vyhodnocuji…" className="ml-auto" onClick={() => void finish()}>
            Vyhodnotit{answered < attempt.question_count ? ` (${attempt.question_count - answered} bez odpovědi = špatně)` : ""}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function ResultItem({ item }: { item: AttemptItem }) {
  const given = item.kind === "choice"
    ? (item.given_choice !== null && item.choices ? item.choices[item.given_choice] : null)
    : item.given_text;
  const correct = item.kind === "choice" && item.choices && item.correct_choice !== null ? item.choices[item.correct_choice] : item.answer;
  return (
    <li className="rounded-md border border-border p-3" data-quiz-result-item>
      <div className="flex items-start justify-between gap-3">
        <p className="whitespace-pre-wrap font-medium">{item.position}. {item.prompt}</p>
        <StatusBadge tone={item.is_correct ? "success" : "danger"} dot>{item.is_correct ? "správně" : "špatně"}</StatusBadge>
      </div>
      <p className="mt-1 text-sm text-muted">Tvoje odpověď: {given || "—"}</p>
      <p className="text-sm">Správně: {correct}</p>
      {item.kind === "choice" && item.answer !== correct ? <p className="text-sm text-muted">{item.answer}</p> : null}
      {sourceLabel(item) ? <p className="mt-1 text-xs text-muted">Zdroj: {sourceLabel(item)}</p> : null}
    </li>
  );
}

function AttemptView({ attemptId, onBack, onChanged }: { attemptId: number; onBack: () => void; onChanged: () => Promise<void> }) {
  const res = useApiResource<AttemptDetail>(`/quizzes/attempts/${attemptId}`);
  const [finished, setFinished] = useState<AttemptDetail | null>(null);
  const a = finished ?? res.data;
  if (res.loading && !a) return <LoadingState lines={3} label="Načítám test…" />;
  if (!a) return <ErrorState message={res.error} onRetry={() => void res.reload()} />;
  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" onClick={onBack}>← Zpět na testy</Button>
      {a.status === "in_progress" ? (
        <Runner attempt={a} onFinished={(done) => { setFinished(done); void onChanged(); }} />
      ) : (
        <Card as="section" aria-labelledby="quiz-result" data-quiz-result>
          <CardHeader as="h2" title={<span id="quiz-result">Výsledek testu</span>}
            actions={<StatusBadge tone={scoreTone(a.score_pct)} dot><span data-testid="quiz-score">{scoreLabel(a)}</span></StatusBadge>} />
          <ol className="space-y-2">{a.items.map((i) => <ResultItem key={i.id} item={i} />)}</ol>
        </Card>
      )}
    </div>
  );
}

function QuizzesInner() {
  const res = useApiResource<QuizzesPayload>("/quizzes");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [form, setForm] = useState<QuestionForm>(() => emptyQuestionForm());
  const [editId, setEditId] = useState<number | null>(null);
  const [start, setStart] = useState({ subjectId: "", topic: "", size: "10" });
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archive, setArchive] = useState<{ id: number; name: string } | null>(null);
  const data = res.data;
  const attemptParam = Number(params.get("attempt")) || null;

  function openAttempt(id: number | null) {
    router.push(id ? `${pathname}?attempt=${id}` : pathname);
  }

  async function startTest(topic?: string) {
    setBusyKey(topic ? `topic-${topic}` : "start");
    setError(null);
    try {
      const body = topic !== undefined
        ? { topic, size: 10 }
        : { subject_id: start.subjectId ? Number(start.subjectId) : null, topic: start.topic || null, size: Number(start.size) || 10 };
      const a = await apiJson<AttemptDetail>("/quizzes/attempts", jsonBody("POST", body));
      await res.reload();
      openAttempt(a.id);
    } catch (err) {
      setError(errorMessage(err, "Test se nepodařilo založit."));
    } finally {
      setBusyKey(null);
    }
  }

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
    setSaving(true);
    setError(null);
    try {
      await apiJson(editId ? `/quizzes/questions/${editId}` : "/quizzes/questions", jsonBody(editId ? "PUT" : "POST", questionBody(form)));
      setForm(emptyQuestionForm());
      setEditId(null);
      await res.reload();
    } catch (err) {
      setError(errorMessage(err, "Otázku se nepodařilo uložit."));
    } finally {
      setSaving(false);
    }
  }

  const highlighted = Number(params.get("question")) || null;
  const choices = form.choicesText.split("\n").map((s) => s.trim()).filter(Boolean);

  return (
    <ContentContainer>
      <PageHeader eyebrow={<HudLabel>Modul · škola</HudLabel>} title="Testy"
        subtitle="Vlastní otázky z materiálů, procvičovací testy a slabá témata. Vyhodnocuje kód – bez AI." />
      {error ? <ErrorState message={error} /> : null}
      {res.loading ? (
        <LoadingState lines={4} label="Načítám testy…" />
      ) : res.status === "error" || !data ? (
        <ErrorState message={res.error} onRetry={() => void res.reload()} />
      ) : attemptParam ? (
        <AttemptView key={attemptParam} attemptId={attemptParam} onBack={() => openAttempt(null)} onChanged={res.reload} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start">
          <div className="min-w-0 space-y-6">
            <Card as="section" aria-labelledby="quiz-start" data-quiz-start>
              <CardHeader as="h2" title={<span id="quiz-start">Nový test</span>} />
              {data.questions.length ? (
                <form onSubmit={(e) => { e.preventDefault(); void startTest(); }} className="grid gap-3 sm:grid-cols-[1fr_1fr_6rem_auto] sm:items-end">
                  <FormField label="Předmět">
                    {(p) => (
                      <select {...p} value={start.subjectId} onChange={(e) => setStart((s) => ({ ...s, subjectId: e.target.value }))} className={fieldClass}>
                        <option value="">Všechny</option>
                        {data.subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                    )}
                  </FormField>
                  <FormField label="Téma">
                    {(p) => (
                      <select {...p} value={start.topic} onChange={(e) => setStart((s) => ({ ...s, topic: e.target.value }))} className={fieldClass}>
                        <option value="">Všechna</option>
                        {topicOptions(data.questions).map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                    )}
                  </FormField>
                  <FormField label="Otázek">
                    {(p) => <input {...p} type="number" min={1} max={50} value={start.size} onChange={(e) => setStart((s) => ({ ...s, size: e.target.value }))} className={fieldClass} />}
                  </FormField>
                  <Button type="submit" variant="primary" busy={busyKey === "start"} busyLabel="Zakládám…">Spustit test</Button>
                </form>
              ) : (
                <EmptyState compact>Nejdřív přidej pár otázek vpravo – test z nich vybere naposledy chybné a nové.</EmptyState>
              )}
            </Card>

            {data.topics.length ? (
              <PageSection labelledBy="quiz-topics" title="Témata">
                <EntityList label="Úspěšnost podle témat">
                  {data.topics.map((t) => (
                    <EntityRow key={t.label} tone={t.weak ? "danger" : "neutral"}
                      title={t.label}
                      badges={<StatusBadge tone={t.weak ? "danger" : "success"} dot>{t.weak ? "k opakování" : "v pořádku"} · {t.recent_pct} %</StatusBadge>}
                      meta={`naposledy ${t.recent_correct}/${t.questions} otázek správně · celkem ${t.correct}/${t.answered}`}
                      actions={t.topic && t.weak ? <Button size="sm" variant="secondary" busy={busyKey === `topic-${t.topic}`} aria-label={`Procvičit téma: ${t.label}`} onClick={() => void startTest(t.topic!)}>Procvičit</Button> : null} />
                  ))}
                </EntityList>
              </PageSection>
            ) : null}

            <PageSection labelledBy="quiz-questions" title={`Otázky (${data.questions.length})`}>
              {data.questions.length ? (
                <EntityList label="Otázky">
                  {data.questions.map((q, idx) => (
                    <EntityRow key={q.id} searchTarget={`question-${q.id}`} style={staggerStyle(idx)} className={`motion-card${highlighted === q.id ? " ring-1 ring-accent" : ""}`}
                      tone={q.last_correct === false ? "warning" : "neutral"} busy={busyKey === `q-${q.id}`}
                      title={<span data-testid="question-prompt">{q.prompt}</span>}
                      badges={q.last_correct === false ? <StatusBadge tone="warning" dot>naposledy špatně</StatusBadge> : null}
                      meta={[questionMeta(q), sourceLabel(q) ? `zdroj: ${sourceLabel(q)}` : ""].filter(Boolean).join(" · ")}
                      actions={
                        <>
                          <Button size="sm" variant="ghost" aria-label={`Upravit otázku: ${q.prompt}`} onClick={() => { setEditId(q.id); setForm(questionForm(q)); }}>Upravit</Button>
                          <Button size="sm" variant="ghost" aria-label={`Archivovat otázku: ${q.prompt}`} onClick={() => setArchive({ id: q.id, name: q.prompt })}>Archivovat</Button>
                        </>
                      } />
                  ))}
                </EntityList>
              ) : (
                <EmptyState compact>Zatím žádné otázky.</EmptyState>
              )}
            </PageSection>

            {data.attempts.length ? (
              <PageSection labelledBy="quiz-history" title="Historie testů">
                <EntityList label="Historie testů">
                  {data.attempts.map((a) => (
                    <EntityRow key={a.id} title={<button type="button" className="inline-flex min-h-10 items-center text-left hover:underline" onClick={() => openAttempt(a.id)}>
                      {new Date(a.started_at).toLocaleString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })} · {questionsLabel(a.question_count)}
                    </button>}
                      badges={<StatusBadge tone={scoreTone(a.score_pct)} dot>{scoreLabel(a)}</StatusBadge>}
                      meta={[a.subject_name, a.topic].filter(Boolean).join(" · ") || undefined} />
                  ))}
                </EntityList>
              </PageSection>
            ) : null}

            {data.archived_questions.length ? (
              <PageSection labelledBy="quiz-archived" title="Archivované otázky">
                <EntityList label="Archivované otázky">
                  {data.archived_questions.map((q) => (
                    <EntityRow key={q.id} muted busy={busyKey === `q-${q.id}`} title={q.prompt}
                      actions={<Button size="sm" variant="ghost" aria-label={`Obnovit otázku: ${q.prompt}`} onClick={() => void act(`q-${q.id}`, `/quizzes/questions/${q.id}/restore`)}>Obnovit</Button>} />
                  ))}
                </EntityList>
              </PageSection>
            ) : null}
          </div>

          <Card as="section" aria-labelledby="quiz-form">
            <CardHeader as="h2" title={<span id="quiz-form">{editId ? "Upravit otázku" : "Nová otázka"}</span>} />
            <form onSubmit={(e) => void submit(e)} className="space-y-3">
              <FormField label="Typ">
                {(p) => (
                  <select {...p} value={form.kind} onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as QuestionForm["kind"] }))} className={fieldClass}>
                    <option value="open">Otevřená (ohodnotíš sám)</option>
                    <option value="choice">Výběr z možností</option>
                  </select>
                )}
              </FormField>
              <FormField label="Otázka">
                {(p) => <textarea {...p} rows={3} value={form.prompt} onChange={(e) => setForm((f) => ({ ...f, prompt: e.target.value }))} className={fieldClass} />}
              </FormField>
              {form.kind === "choice" ? (
                <>
                  <FormField label="Možnosti" hint="Jedna na řádek, 2–6">
                    {(p) => <textarea {...p} rows={4} value={form.choicesText} onChange={(e) => setForm((f) => ({ ...f, choicesText: e.target.value }))} className={fieldClass} />}
                  </FormField>
                  <FormField label="Správná možnost">
                    {(p) => (
                      <select {...p} value={form.correct} onChange={(e) => setForm((f) => ({ ...f, correct: e.target.value }))} className={fieldClass}>
                        {(choices.length ? choices : ["—"]).map((c, i) => <option key={i} value={i}>{i + 1}. {c}</option>)}
                      </select>
                    )}
                  </FormField>
                </>
              ) : null}
              <FormField label={form.kind === "choice" ? "Vysvětlení" : "Vzorová odpověď"} hint={form.kind === "choice" ? "Nepovinné" : undefined}>
                {(p) => <textarea {...p} rows={3} value={form.answer} onChange={(e) => setForm((f) => ({ ...f, answer: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Předmět" hint="Nepovinné">
                {(p) => (
                  <select {...p} value={form.subjectId} onChange={(e) => setForm((f) => ({ ...f, subjectId: e.target.value }))} className={fieldClass}>
                    <option value="">Bez předmětu</option>
                    {data?.subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                )}
              </FormField>
              <FormField label="Téma" hint="Nepovinné – podle něj se počítají slabá témata">
                {(p) => <input {...p} value={form.topic} onChange={(e) => setForm((f) => ({ ...f, topic: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Materiál" hint="Jen existující materiál z Moodle">
                {(p) => (
                  <select {...p} value={form.materialId} onChange={(e) => setForm((f) => ({ ...f, materialId: e.target.value }))} className={fieldClass}>
                    <option value="">Bez odkazu</option>
                    {data?.materials.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
                  </select>
                )}
              </FormField>
              <FormField label="Kde v materiálu" hint="Např. slajd 12, kap. 3.2">
                {(p) => <input {...p} value={form.sourceNote} onChange={(e) => setForm((f) => ({ ...f, sourceNote: e.target.value }))} className={fieldClass} />}
              </FormField>
              {editId ? <p className="text-xs text-muted">Úprava nezmění výsledky dřívějších testů – ty mají vlastní kopii otázky.</p> : null}
              <div className="flex gap-2">
                <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">{editId ? "Uložit změny" : "Přidat otázku"}</Button>
                {editId ? <Button variant="ghost" onClick={() => { setEditId(null); setForm(emptyQuestionForm()); }}>Zrušit</Button> : null}
              </div>
            </form>
          </Card>
        </div>
      )}
      <ConfirmDialog
        open={archive !== null}
        title="Archivovat otázku?"
        message={archive ? `„${archive.name}“ se přestane objevovat v testech. Historie testů zůstane a otázku jde obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archive) await act(`q-${archive.id}`, `/quizzes/questions/${archive.id}/archive`);
          setArchive(null);
        }}
        onCancel={() => setArchive(null)}
      />
    </ContentContainer>
  );
}

/** Procvičovací testy (MRK-239): vlastní otázky s odkazem na materiál, testy vyhodnocené kódem, slabá témata. */
export default function QuizzesPage() {
  return (
    <Suspense fallback={null}>
      <QuizzesInner />
    </Suspense>
  );
}
