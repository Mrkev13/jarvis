"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  ContentContainer,
  EmptyState,
  ErrorState,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  StatusBadge,
  Tabs,
} from "@/components/ui";
import { RecordLinks } from "@/components/record-links/RecordLinks";
import { useApiResource } from "@/hooks/useApiResource";
import { useModuleAccess } from "@/hooks/useModules";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  emptyProjectForm,
  emptyText,
  progressLabel,
  projectBody,
  projectForm,
  stepLabel,
  targetProjectId,
  VIEW_OPTIONS,
  type Project,
  type ProjectForm,
  type ProjectsPayload,
  type ProjectView,
} from "./lib";

type Options = { tasks: { id: number; title: string }[]; goals: { id: number; title: string }[] };

/**
 * Osobní projekty (MRK-234): větší věci (řidičák, vlastní projekt) s milníky a odkazy na existující úkoly.
 * Postup a nejbližší krok počítá Hub z hotových položek; archivace nic nemaže a úkoly nemění.
 */
export default function ProjectsPage() {
  // useSearchParams (cílový odkaz ?project=) potřebuje v Next 16 hranici Suspense
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám projekty…" /></ContentContainer>}>
      <ProjectsInner />
    </Suspense>
  );
}

function ProjectsInner() {
  const target = targetProjectId(useSearchParams().get("project"));
  const [view, setView] = useState<ProjectView>("active");
  const res = useApiResource<ProjectsPayload>(`/projects?view=${view}`);
  const options = useApiResource<Options>("/projects/options");
  const { access } = useModuleAccess();
  const tasksOn = access.isAvailable("tasks");
  const [form, setForm] = useState<ProjectForm>(() => emptyProjectForm());
  const [editing, setEditing] = useState<Project | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<Project | null>(null);
  const [milestoneDraft, setMilestoneDraft] = useState<Record<number, string>>({});

  // cílový odkaz (hledání, změny): otevřít záložku, ve které projekt je
  useEffect(() => {
    if (target === null) return;
    let alive = true;
    apiJson<{ project: Project }>(`/projects/${target}`)
      .then((body) => { if (alive) setView(body.project.bucket); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [target]);

  async function call(projectId: number, path: string, init: RequestInit) {
    setBusyId(projectId);
    setActionError(null);
    try {
      await apiJson(path, init);
    } catch (err) {
      setActionError(errorMessage(err, "Akce se nepovedla."));
    } finally {
      setBusyId(null);
      await Promise.all([res.reload(), options.reload()]);
    }
  }

  const post = (p: Project, path: string, body: Record<string, unknown> = { expected_updated_at: p.version }) =>
    call(p.id, path, jsonBody("POST", body));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = projectBody(form, editing?.version);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      await apiJson(editing ? `/projects/${editing.id}` : "/projects", jsonBody(editing ? "PUT" : "POST", body));
      setEditing(null);
      setForm(emptyProjectForm());
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  function renderProject(p: Project, idx: number) {
    const busy = busyId === p.id;
    const step = stepLabel(p.next_step);
    const draft = milestoneDraft[p.id] ?? "";
    return (
      <Card key={p.id} as="article" data-search-target={`project-${p.id}`} style={staggerStyle(idx)} className="motion-card space-y-3" aria-busy={busy}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold text-ink" data-testid="project-title">{p.title}</h2>
            <p className="text-xs text-ink-muted">
              {[p.due_label ? `termín ${p.due_label}` : null, p.goal_title ? `cíl ${p.goal_title}` : null].filter(Boolean).join(" · ") || "bez termínu"}
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {p.status === "done" ? <StatusBadge tone="success" dot>hotovo</StatusBadge> : null}
            {p.archived ? <StatusBadge tone="neutral">archiv</StatusBadge> : null}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between text-xs text-ink-2">
            <span data-testid="project-progress">{progressLabel(p.progress)}</span>
            <span>{p.progress.percent} %</span>
          </div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-surface" role="progressbar" aria-label={`Postup projektu ${p.title}`}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.progress.percent}>
            <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${p.progress.percent}%` }} />
          </div>
          {step ? <p className="mt-2 text-sm text-ink" data-testid="project-step">{step}</p> : null}
        </div>

        {p.note ? <p className="whitespace-pre-line text-sm text-ink-2">{p.note}</p> : null}

        <section aria-label={`Milníky – ${p.title}`} className="space-y-1">
          <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-muted">Milníky</h3>
          {p.milestones.length ? (
            <ul className="space-y-1">
              {p.milestones.map((m) => (
                <li key={m.id} className="flex items-center gap-2">
                  <Button size="sm" variant={m.done ? "secondary" : "ghost"} disabled={busy || p.archived} aria-pressed={m.done}
                    aria-label={`${m.done ? "Znovu otevřít" : "Splnit"} milník: ${m.title}`}
                    onClick={() => void post(p, `/projects/milestones/${m.id}/${m.done ? "reopen" : "complete"}`, { expected_updated_at: m.version })}>
                    <span aria-hidden="true">{m.done ? "✓" : "○"}</span>
                  </Button>
                  <span className={m.done ? "text-sm text-ink-muted line-through" : "text-sm text-ink"}>{m.title}</span>
                  {m.due_label ? <span className="text-xs text-ink-muted">{m.due_label}</span> : null}
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-ink-muted">Zatím žádný milník.</p>}
          {!p.archived ? (
            <form className="flex gap-2 pt-1" onSubmit={(e) => {
              e.preventDefault();
              if (!draft.trim()) return;
              void post(p, `/projects/${p.id}/milestones`, { title: draft }).then(() => setMilestoneDraft((d) => ({ ...d, [p.id]: "" })));
            }}>
              <label className="sr-only" htmlFor={`ms-${p.id}`}>Nový milník – {p.title}</label>
              <input id={`ms-${p.id}`} value={draft} maxLength={200} placeholder="Nový milník…" className={fieldClass}
                onChange={(e) => setMilestoneDraft((d) => ({ ...d, [p.id]: e.target.value }))} />
              <Button type="submit" size="sm" variant="secondary" disabled={busy || !draft.trim()}>Přidat</Button>
            </form>
          ) : null}
        </section>

        {tasksOn ? (
          <section aria-label={`Úkoly – ${p.title}`} className="space-y-1">
            <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-muted">Úkoly</h3>
            {p.tasks.length ? (
              <ul className="space-y-1">
                {p.tasks.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <Link href={t.href} className={t.done || t.archived ? "text-ink-muted line-through hover:underline" : "text-accent-strong hover:underline"}>{t.title}</Link>
                    {t.archived ? <span className="text-xs text-ink-muted">archivovaný</span> : t.done ? <span className="text-xs text-ink-muted">hotovo</span> : null}
                    {t.due_label && !t.done ? <span className="text-xs text-ink-muted">{t.due_label}</span> : null}
                    {!p.archived ? (
                      <Button size="sm" variant="ghost" disabled={busy} aria-label={`Odpojit úkol: ${t.title}`}
                        onClick={() => void call(p.id, `/projects/${p.id}/tasks/${t.id}`, { method: "DELETE" })}>Odpojit</Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : <p className="text-xs text-ink-muted">Žádný navázaný úkol.</p>}
            {!p.archived && (options.data?.tasks.length ?? 0) > 0 ? (
              <div className="pt-1">
                <label className="sr-only" htmlFor={`link-${p.id}`}>Navázat úkol – {p.title}</label>
                <select id={`link-${p.id}`} value="" className={fieldClass} disabled={busy}
                  onChange={(e) => e.target.value && void post(p, `/projects/${p.id}/tasks`, { task_id: Number(e.target.value) })}>
                  <option value="">Navázat existující úkol…</option>
                  {options.data!.tasks.map((t) => <option key={t.id} value={String(t.id)}>{t.title}</option>)}
                </select>
              </div>
            ) : null}
          </section>
        ) : null}

        <RecordLinks type="personal_project" id={p.id} title={p.title} readOnly={p.archived} />

        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          {p.archived ? (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Obnovit projekt: ${p.title}`} onClick={() => void post(p, `/projects/${p.id}/restore`)}>Obnovit</Button>
          ) : (
            <>
              <Button size="sm" variant="secondary" busy={busy} busyLabel="Ukládám…" aria-label={`${p.status === "done" ? "Znovu otevřít" : "Dokončit"} projekt: ${p.title}`}
                onClick={() => void post(p, `/projects/${p.id}/${p.status === "done" ? "reopen" : "complete"}`)}>
                {p.status === "done" ? "Znovu otevřít" : "Dokončit"}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Upravit projekt: ${p.title}`} onClick={() => { setEditing(p); setForm(projectForm(p)); }}>Upravit</Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Archivovat projekt: ${p.title}`} onClick={() => setArchiveTarget(p)}>Archivovat</Button>
            </>
          )}
        </div>
      </Card>
    );
  }

  const data = res.data;
  const tabs = VIEW_OPTIONS.map((v) => ({ value: v.value, label: v.label, count: data?.counts[v.value] }));

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · projekty</HudLabel>}
        title="Projekty"
        subtitle="Větší věci rozdělené na milníky a úkoly. Postup spočítá Hub sám z toho, co je hotové."
      />

      {actionError ? <ErrorState message={actionError} /> : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-4">
          <Tabs id="projects-view" label="Pohled na projekty" items={tabs} value={view} onChange={setView} className="max-w-full flex-wrap" />
          <div role="tabpanel" id="projects-view-panel" aria-labelledby={`projects-view-${view}`} className="space-y-3">
            {res.loading && !data ? (
              <LoadingState lines={4} label="Načítám projekty…" />
            ) : res.status === "error" || !data ? (
              <ErrorState message={res.error} onRetry={() => void res.reload()} />
            ) : data.projects.length ? (
              data.projects.map(renderProject)
            ) : (
              <EmptyState compact>{emptyText(view)}</EmptyState>
            )}
          </div>
        </div>

        <Card as="section" aria-labelledby="project-form">
          <CardHeader as="h2" title={<span id="project-form">{editing ? "Upravit projekt" : "Nový projekt"}</span>} />
          <form onSubmit={(e) => void submit(e)} className="space-y-3">
            <FormField label="Název">
              {(f) => <input {...f} value={form.title} maxLength={200} placeholder="Řidičák, vlastní web…" onChange={(e) => setForm((s) => ({ ...s, title: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Termín" hint="Nepovinné">
              {(f) => <input {...f} type="date" value={form.dueOn} onChange={(e) => setForm((s) => ({ ...s, dueOn: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Cíl" hint="Nepovinné">
              {(f) => (
                <select {...f} value={form.goalId} onChange={(e) => setForm((s) => ({ ...s, goalId: e.target.value }))} className={fieldClass}>
                  <option value="">Bez cíle</option>
                  {(options.data?.goals ?? []).map((g) => <option key={g.id} value={String(g.id)}>{g.title}</option>)}
                </select>
              )}
            </FormField>
            <FormField label="Poznámka" hint="Nepovinné">
              {(f) => <textarea {...f} rows={2} value={form.note} onChange={(e) => setForm((s) => ({ ...s, note: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">
                {editing ? "Uložit změny" : "Založit projekt"}
              </Button>
              {editing ? <Button variant="ghost" onClick={() => { setEditing(null); setForm(emptyProjectForm()); }}>Zrušit</Button> : null}
            </div>
          </form>
        </Card>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archivovat projekt?"
        message={archiveTarget ? `${archiveTarget.title} zmizí z aktivních. Milníky i navázané úkoly zůstanou beze změny a jde to obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archiveTarget) await post(archiveTarget, `/projects/${archiveTarget.id}/archive`);
          setArchiveTarget(null);
        }}
        onCancel={() => setArchiveTarget(null)}
      />
    </ContentContainer>
  );
}
