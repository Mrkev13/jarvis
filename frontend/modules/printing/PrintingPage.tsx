"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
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
  StatusBadge,
  Tabs,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiFetch, apiJson, apiUrl, errorMessage, jsonBody, readErrorDetail } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  ATTEMPT_STATUS_OPTIONS,
  attemptBody,
  attemptForm,
  attemptMeta,
  checkFile,
  czk,
  emptyAttemptForm,
  emptyFilter,
  emptyModelForm,
  emptyText,
  fileSize,
  filterActive,
  formatDay,
  MODEL_STATUS_OPTIONS,
  minutesLabel,
  modelBody,
  modelForm,
  modelMeta,
  modelsUrl,
  statusTone,
  targetModelId,
  VIEW_OPTIONS,
  type AttemptForm,
  type ModelForm,
  type PrintAttempt,
  type PrintFilter,
  type PrintModel,
  type PrintPayload,
  type PrintView,
} from "./lib";

const todayIso = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" });

/**
 * 3D tisk (MRK-252): evidence modelů a pokusů o tisk. Filtr podle stavu, materiálu, textu a souboru; detail modelu
 * s historií pokusů a souborem (STL / 3MF / OBJ). Nic se nemaže – modely se archivují. Bez řízení tiskárny a bez AI.
 */
export default function PrintingPage() {
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám modely…" /></ContentContainer>}>
      <PrintingPageInner />
    </Suspense>
  );
}

function PrintingPageInner() {
  const target = targetModelId(useSearchParams().get("model"));
  const [view, setView] = useState<PrintView>("active");
  const [filter, setFilter] = useState<PrintFilter>(emptyFilter);
  const res = useApiResource<PrintPayload>(modelsUrl(view, filter));
  const [selectedId, setSelectedId] = useState<number | null>(target);
  const [form, setForm] = useState<ModelForm>(emptyModelForm);
  const [editing, setEditing] = useState<PrintModel | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<PrintModel | null>(null);

  // cílový odkaz z hledání: otevřít detail a záložku, ve které model je
  useEffect(() => {
    if (target === null) return;
    let alive = true;
    apiJson<{ model: PrintModel }>(`/printing/models/${target}`)
      .then((b) => { if (alive) setView(b.model.archived ? "archived" : "active"); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [target]);

  async function act(m: PrintModel, action: "archive" | "restore") {
    setBusyId(m.id);
    setActionError(null);
    try {
      await apiJson(`/printing/models/${m.id}/${action}`, jsonBody("POST", { expected_updated_at: m.version }));
      if (action === "archive" && selectedId === m.id) setSelectedId(null);
    } catch (err) {
      setActionError(errorMessage(err, "Akce se nepovedla."));
    } finally {
      setBusyId(null);
      await res.reload();
    }
  }

  function startEdit(m: PrintModel) {
    setEditing(m);
    setForm(modelForm(m));
  }

  function cancelEdit() {
    setEditing(null);
    setForm(emptyModelForm());
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = modelBody(form, editing?.version);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      const out = await apiJson<{ model: PrintModel }>(editing ? `/printing/models/${editing.id}` : "/printing/models",
        jsonBody(editing ? "PUT" : "POST", body));
      cancelEdit();
      setSelectedId(out.model.id);
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  function renderModel(m: PrintModel, idx: number) {
    const busy = busyId === m.id;
    const open = selectedId === m.id;
    return (
      <EntityRow
        key={m.id}
        searchTarget={`model-${m.id}`}
        style={staggerStyle(idx)}
        className="motion-card"
        tone={open ? "accent" : "neutral"}
        muted={m.archived}
        busy={busy}
        title={<span data-testid="model-name">{m.name}</span>}
        badges={<StatusBadge tone={statusTone(m.status)} dot>{m.status_label}</StatusBadge>}
        meta={<span data-testid="model-meta">{modelMeta(m)}</span>}
        actions={
          m.archived ? (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Obnovit model: ${m.name}`} onClick={() => void act(m, "restore")}>
              Obnovit
            </Button>
          ) : (
            <>
              <Button size="sm" variant={open ? "secondary" : "ghost"} aria-pressed={open} aria-label={`Detail modelu: ${m.name}`}
                onClick={() => setSelectedId(open ? null : m.id)}>
                {open ? "Zavřít" : "Detail"}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Upravit model: ${m.name}`} onClick={() => startEdit(m)}>
                Upravit
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Archivovat model: ${m.name}`} onClick={() => setArchiveTarget(m)}>
                Archivovat
              </Button>
            </>
          )
        }
      />
    );
  }

  const data = res.data;
  const tabs = VIEW_OPTIONS.map((v) => ({ value: v.value, label: v.label, count: data?.counts[v.value] }));
  const filtered = filterActive(filter);

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · 3D tisk</HudLabel>}
        title="3D tisk"
        subtitle="Modely, které chceš vytisknout, a historie pokusů. Tiskárnu to neřídí – jen eviduje."
      />

      {actionError ? <ErrorState message={actionError} /> : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-4">
          <Tabs id="printing-view" label="Pohled na modely" items={tabs} value={view} onChange={setView} className="max-w-full flex-wrap" />
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" role="search" aria-label="Filtr modelů">
            <FormField label="Hledat">
              {(p) => <input {...p} type="search" value={filter.q} placeholder="název, poznámka…" onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Stav">
              {(p) => (
                <select {...p} value={filter.status} onChange={(e) => setFilter((f) => ({ ...f, status: e.target.value as PrintFilter["status"] }))} className={fieldClass}>
                  <option value="">Všechny</option>
                  {MODEL_STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              )}
            </FormField>
            <FormField label="Materiál">
              {(p) => (
                <select {...p} value={filter.material} onChange={(e) => setFilter((f) => ({ ...f, material: e.target.value }))} className={fieldClass}>
                  <option value="">Všechny</option>
                  {(data?.materials ?? []).map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              )}
            </FormField>
            <FormField label="Soubor">
              {(p) => (
                <select {...p} value={filter.hasFile} onChange={(e) => setFilter((f) => ({ ...f, hasFile: e.target.value as PrintFilter["hasFile"] }))} className={fieldClass}>
                  <option value="">Nezáleží</option>
                  <option value="yes">Se souborem</option>
                  <option value="no">Bez souboru</option>
                </select>
              )}
            </FormField>
          </div>
          {filtered ? (
            <Button size="sm" variant="ghost" onClick={() => setFilter(emptyFilter())}>Zrušit filtr</Button>
          ) : null}
          <div role="tabpanel" id="printing-view-panel" aria-labelledby={`printing-view-${view}`}>
            {res.loading && !data ? (
              <LoadingState lines={4} label="Načítám modely…" />
            ) : res.status === "error" || !data ? (
              <ErrorState message={res.error} onRetry={() => void res.reload()} />
            ) : data.models.length ? (
              <EntityList label={`3D modely – ${VIEW_OPTIONS.find((v) => v.value === view)?.label}`}>{data.models.map(renderModel)}</EntityList>
            ) : (
              <EmptyState compact>{emptyText(view, filtered)}</EmptyState>
            )}
          </div>
          {selectedId !== null ? (
            <ModelDetail key={selectedId} id={selectedId} maxMb={data?.max_file_mb ?? 50} onChanged={() => void res.reload()}
              onClose={() => setSelectedId(null)} />
          ) : null}
        </div>

        <Card as="section" aria-labelledby="model-form">
          <CardHeader as="h2" title={<span id="model-form">{editing ? "Upravit model" : "Nový model"}</span>} />
          <form onSubmit={(e) => void submit(e)} className="space-y-3">
            <FormField label="Název">
              {(p) => <input {...p} value={form.name} maxLength={200} placeholder="Držák na sluchátka…" onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Zdroj (odkaz)" hint="Nepovinné – Printables, Thingiverse…">
              {(p) => <input {...p} type="url" value={form.sourceUrl} maxLength={500} placeholder="https://…" onChange={(e) => setForm((f) => ({ ...f, sourceUrl: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Materiál" hint="Nepovinné">
                {(p) => <input {...p} value={form.material} maxLength={40} placeholder="PLA" list="printing-materials" onChange={(e) => setForm((f) => ({ ...f, material: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Stav modelu">
                {(p) => (
                  <select {...p} value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value as ModelForm["status"] }))} className={fieldClass}>
                    {MODEL_STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </FormField>
            </div>
            <datalist id="printing-materials">
              {["PLA", "PETG", "ABS", "ASA", "TPU", ...(data?.materials ?? [])].filter((m, i, a) => a.indexOf(m) === i).map((m) => <option key={m} value={m} />)}
            </datalist>
            <FormField label="Poznámka" hint="Nepovinné">
              {(p) => <textarea {...p} rows={2} value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">
                {editing ? "Uložit změny" : "Přidat model"}
              </Button>
              {editing ? <Button variant="ghost" onClick={cancelEdit}>Zrušit</Button> : null}
            </div>
          </form>
        </Card>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archivovat model?"
        message={archiveTarget ? `${archiveTarget.name} zmizí ze seznamu. Pokusy i soubor zůstanou a jde to obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archiveTarget) await act(archiveTarget, "archive");
          setArchiveTarget(null);
        }}
        onCancel={() => setArchiveTarget(null)}
      />
    </ContentContainer>
  );
}

function ModelDetail({ id, maxMb, onChanged, onClose }: { id: number; maxMb: number; onChanged: () => void; onClose: () => void }) {
  const detail = useApiResource<{ model: PrintModel }>(`/printing/models/${id}`);
  const [form, setForm] = useState<AttemptForm>(() => emptyAttemptForm(todayIso()));
  const [editing, setEditing] = useState<PrintAttempt | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PrintAttempt | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const m = detail.data?.model;

  async function after() {
    await detail.reload();
    onChanged();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = attemptBody(form, editing?.version);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await apiJson(editing ? `/printing/attempts/${editing.id}` : `/printing/models/${id}/attempts`, jsonBody(editing ? "PUT" : "POST", body));
      setEditing(null);
      setForm(emptyAttemptForm(todayIso()));
      await after();
    } catch (err) {
      setError(errorMessage(err, "Uložení pokusu se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  async function upload(file: File) {
    const problem = checkFile(file, maxMb);
    if (problem) {
      setError(problem);
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const res = await apiFetch(`/printing/models/${id}/file?filename=${encodeURIComponent(file.name)}`, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file,
      });
      if (!res.ok) throw new Error(await readErrorDetail(res));
      await after();
    } catch (err) {
      setError(errorMessage(err, "Nahrání souboru se nepovedlo."));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function removeFile() {
    setError(null);
    try {
      await apiJson(`/printing/models/${id}/file`, { method: "DELETE" });
      await after();
    } catch (err) {
      setError(errorMessage(err, "Odebrání souboru se nepovedlo."));
    }
  }

  if (detail.loading && !m) return <LoadingState lines={3} label="Načítám detail modelu…" />;
  if (!m) return <ErrorState message={detail.error} onRetry={() => void detail.reload()} />;
  const s = m.summary;

  return (
    <Card as="section" aria-labelledby="model-detail" data-testid="model-detail">
      <CardHeader as="h2" title={<span id="model-detail">{m.name}</span>}
        actions={<Button size="sm" variant="ghost" onClick={onClose}>Zavřít detail</Button>} />
      <div className="space-y-4 text-sm">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4" data-testid="model-summary">
          <div><dt className="text-ink-muted">Pokusy</dt><dd>{s.attempts}</dd></div>
          <div><dt className="text-ink-muted">Úspěšnost</dt><dd>{s.success_pct === null ? "–" : `${s.success_pct} %`}</dd></div>
          <div><dt className="text-ink-muted">Vytištěno kusů</dt><dd>{s.printed_pieces}</dd></div>
          <div><dt className="text-ink-muted">Čas tisku</dt><dd>{minutesLabel(s.actual_minutes) ?? "–"}</dd></div>
          {s.cost_czk ? <div><dt className="text-ink-muted">Náklad (ručně)</dt><dd>{czk(s.cost_czk)}</dd></div> : null}
        </dl>
        {m.source_url ? (
          <p><a className="text-accent underline underline-offset-2" href={m.source_url} target="_blank" rel="noopener noreferrer nofollow">Zdroj modelu</a></p>
        ) : null}
        {m.note ? <p className="whitespace-pre-line text-ink-muted">{m.note}</p> : null}

        <section aria-labelledby="model-file" className="space-y-2">
          <h3 id="model-file" className="font-medium">Soubor modelu</h3>
          {m.file ? (
            <p className="flex flex-wrap items-center gap-2" data-testid="model-file">
              <a className="text-accent underline underline-offset-2" href={apiUrl(m.file.href)} download>{m.file.name}</a>
              <span className="text-ink-muted">{m.file.type.toUpperCase()} · {fileSize(m.file.size)}</span>
              <Button size="sm" variant="ghost" onClick={() => void removeFile()}>Odebrat soubor</Button>
            </p>
          ) : <p className="text-ink-muted">Bez souboru.</p>}
          <label className="block">
            <span className="text-ink-muted">{m.file ? "Nahradit soubor" : "Nahrát soubor"} (STL, 3MF, OBJ, nejvýš {maxMb} MB)</span>
            <input ref={fileRef} type="file" accept=".stl,.3mf,.obj" disabled={uploading} aria-label="Vybrat soubor modelu"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} className={`${fieldClass} mt-1`} />
          </label>
          {uploading ? <p className="text-ink-muted" role="status">Nahrávám…</p> : null}
        </section>

        {error ? <ErrorState message={error} /> : null}

        <section aria-labelledby="model-attempts" className="space-y-2">
          <h3 id="model-attempts" className="font-medium">Historie pokusů</h3>
          {m.attempts?.length ? (
            <EntityList label={`Pokusy – ${m.name}`}>
              {m.attempts.map((a) => (
                <EntityRow
                  key={a.id}
                  tone={a.status === "failed" ? "danger" : "neutral"}
                  title={<span data-testid="attempt-day">{formatDay(a.printed_on)}</span>}
                  badges={<StatusBadge tone={statusTone(a.status)} dot>{a.status_label}</StatusBadge>}
                  meta={<span data-testid="attempt-meta">{attemptMeta(a)}{a.cost_czk ? ` · ${czk(a.cost_czk)}` : ""}{a.result_note ? ` · ${a.result_note}` : ""}</span>}
                  actions={
                    <>
                      <Button size="sm" variant="ghost" aria-label={`Upravit pokus ${formatDay(a.printed_on)}`} onClick={() => { setEditing(a); setForm(attemptForm(a)); }}>Upravit</Button>
                      <Button size="sm" variant="ghost" aria-label={`Smazat pokus ${formatDay(a.printed_on)}`} onClick={() => setDeleteTarget(a)}>Smazat</Button>
                    </>
                  }
                />
              ))}
            </EntityList>
          ) : <EmptyState compact>Zatím žádný pokus o tisk.</EmptyState>}
        </section>

        {!m.archived ? (
          <form onSubmit={(e) => void submit(e)} className="space-y-3" aria-labelledby="attempt-form">
            <h3 id="attempt-form" className="font-medium">{editing ? "Upravit pokus" : "Zapsat pokus o tisk"}</h3>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <FormField label="Den">
                {(p) => <input {...p} type="date" value={form.printedOn} onChange={(e) => setForm((f) => ({ ...f, printedOn: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Stav pokusu">
                {(p) => (
                  <select {...p} value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value as AttemptForm["status"] }))} className={fieldClass}>
                    {ATTEMPT_STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </FormField>
              <FormField label="Kusů">
                {(p) => <input {...p} inputMode="numeric" value={form.quantity} onChange={(e) => setForm((f) => ({ ...f, quantity: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Materiál pokusu" hint="Jinak z modelu">
                {(p) => <input {...p} value={form.material} maxLength={40} list="printing-materials" onChange={(e) => setForm((f) => ({ ...f, material: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Odhad doby" hint="min nebo h:mm">
                {(p) => <input {...p} value={form.estimated} placeholder="1:30" onChange={(e) => setForm((f) => ({ ...f, estimated: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Skutečná doba" hint="min nebo h:mm">
                {(p) => <input {...p} value={form.actual} placeholder="1:45" onChange={(e) => setForm((f) => ({ ...f, actual: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Náklad (Kč)" hint="Nepovinné, jen zde">
                {(p) => <input {...p} inputMode="decimal" value={form.cost} placeholder="12,50" onChange={(e) => setForm((f) => ({ ...f, cost: e.target.value }))} className={fieldClass} />}
              </FormField>
            </div>
            <FormField label="Výsledek" hint="Co se povedlo, co ne">
              {(p) => <textarea {...p} rows={2} value={form.resultNote} onChange={(e) => setForm((f) => ({ ...f, resultNote: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…">{editing ? "Uložit pokus" : "Zapsat pokus"}</Button>
              {editing ? <Button variant="ghost" onClick={() => { setEditing(null); setForm(emptyAttemptForm(todayIso())); }}>Zrušit</Button> : null}
            </div>
          </form>
        ) : <p className="text-ink-muted">Model je v archivu – nové pokusy až po obnovení.</p>}
      </div>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Smazat pokus o tisk?"
        message={deleteTarget ? `Pokus z ${formatDay(deleteTarget.printed_on)} zmizí z historie. Záznam o smazání zůstane v Aktivitě.` : undefined}
        confirmLabel="Smazat"
        cancelLabel="Ponechat"
        busyLabel="Mažu…"
        onConfirm={async () => {
          if (deleteTarget) {
            try {
              await apiJson(`/printing/attempts/${deleteTarget.id}?expected_updated_at=${encodeURIComponent(deleteTarget.version)}`, { method: "DELETE" });
              await after();
            } catch (err) {
              setError(errorMessage(err, "Smazání se nepovedlo."));
            }
          }
          setDeleteTarget(null);
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </Card>
  );
}
