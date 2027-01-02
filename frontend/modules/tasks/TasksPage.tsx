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
  StatusBadge,
  Tabs,
} from "@/components/ui";
import { RecordLinks } from "@/components/record-links/RecordLinks";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import { enumParam, withParams } from "@/lib/listUrlState";
import {
  DEFAULT_TASK_VIEW,
  bulkActionsFor,
  bulkBody,
  bulkSummary,
  emptyTaskForm,
  emptyText,
  PRIORITY_OPTIONS,
  SORT_OPTIONS,
  sortableView,
  taskBody,
  taskForm,
  targetTaskId,
  taskMeta,
  TASK_VIEWS,
  pruneSelected,
  selectableView,
  toggleAll,
  toggleSelected,
  tasksUrl,
  urgencyBadge,
  VIEW_OPTIONS,
  type BulkAction,
  type BulkResult,
  type Task,
  type TaskForm,
  type TaskSort,
  type TasksPayload,
  type TaskView,
} from "./lib";

/**
 * Osobní úkoly (MRK-233): obecný seznam mimo školu – název, termín, priorita, poznámka, odhad, volitelný cíl
 * a připomínka. Pohledy Dnes / Nadcházející / Hotovo / Archiv. Nic se nemaže – archivace jde vrátit.
 * Úkol s termínem se ukáže i v Dnes (s připomínkou jen jednou – jako připomínka).
 */
export default function TasksPage() {
  // useSearchParams (cílový odkaz ?task=) potřebuje v Next 16 hranici Suspense
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám úkoly…" /></ContentContainer>}>
      <TasksPageInner />
    </Suspense>
  );
}

function TasksPageInner() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const target = targetTaskId(params.get("task"));
  // MRK-272: pohled je v URL (?view=…) – reload, návrat z úkolu i sdílený odkaz ho zachovají; neplatný = Dnes
  const view = enumParam(params.get("view"), TASK_VIEWS, DEFAULT_TASK_VIEW);
  // ruční přepnutí zahodí cílový ?task= (jinak by ho reload znovu otevřel)
  const setView = (next: TaskView) =>
    router.replace(withParams(pathname, params, { view: next, task: null }, { view: DEFAULT_TASK_VIEW }), { scroll: false });
  // Cílový odkaz (hledání, Dnes, briefing): otevřít záložku, ve které úkol je – SearchHighlighter ho pak zvýrazní.
  useEffect(() => {
    if (target === null) return;
    let alive = true;
    apiJson<{ task: Task }>(`/tasks/${target}`)
      .then((body) => {
        if (!alive) return;
        const { pathname: path, search } = window.location; // aktuální adresa (ne zachycená při spuštění efektu)
        router.replace(withParams(path, search.slice(1), { view: body.task.bucket }, { view: DEFAULT_TASK_VIEW }),
                       { scroll: false });
      })
      .catch(() => undefined); // neexistující úkol = zůstane výchozí pohled
    return () => { alive = false; };
  }, [target, router]);
  const [sort, setSort] = useState<TaskSort>("due");
  const res = useApiResource<TasksPayload>(tasksUrl(view, sort));
  const goals = useApiResource<{ goals: { id: number; title: string }[] }>("/tasks/goals");
  const [form, setForm] = useState<TaskForm>(() => emptyTaskForm());
  const [editing, setEditing] = useState<Task | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [linksOpen, setLinksOpen] = useState<number | null>(null); // MRK-237: propojení načítá jen rozbalený řádek
  const [actionError, setActionError] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<Task | null>(null);
  // Hromadné akce (MRK-268): výběr platí jen pro aktuální pohled; výsledek se hlásí po úkolech.
  const [rawSelected, setSelected] = useState<Set<number>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState<BulkAction | null>(null);
  const [bulkArchiveOpen, setBulkArchiveOpen] = useState(false);
  const [bulkReport, setBulkReport] = useState<ReturnType<typeof bulkSummary> | null>(null);
  // Výběr jen z úkolů, které v načteném seznamu pořád jsou (po reloadu, změně jinde…) – odvozeno při renderu.
  const selected = pruneSelected(rawSelected, res.data?.tasks ?? []);

  function changeView(v: TaskView) {
    setSelected(new Set());
    setBulkReport(null);
    setView(v);
  }

  async function runBulk(action: BulkAction) {
    if (!res.data) return;
    let body;
    try {
      body = bulkBody(action, res.data.tasks, selected);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setBulkBusy(action);
    setActionError(null);
    setBulkReport(null);
    try {
      const result = await apiJson<BulkResult>("/tasks/bulk", jsonBody("POST", body));
      setBulkReport(bulkSummary(result));
      // Nepovedené zůstanou vybrané (dají se zkusit znovu po načtení), provedené z výběru zmizí.
      setSelected(new Set(result.results.filter((r) => r.result === "failed").map((r) => r.id)));
    } catch (err) {
      setActionError(errorMessage(err, "Hromadná akce se nepovedla."));
    } finally {
      setBulkBusy(null);
      await res.reload();
    }
  }

  async function act(t: Task, action: "complete" | "reopen" | "archive" | "restore") {
    setBusyId(t.id);
    setActionError(null);
    try {
      await apiJson(`/tasks/${t.id}/${action}`, jsonBody("POST", { expected_updated_at: t.version }));
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Akce se nepovedla."));
      await res.reload();
    } finally {
      setBusyId(null);
    }
  }

  function startEdit(t: Task) {
    setEditing(t);
    setForm(taskForm(t));
  }

  function cancelEdit() {
    setEditing(null);
    setForm(emptyTaskForm());
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = taskBody(form, editing?.version);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      await apiJson(editing ? `/tasks/${editing.id}` : "/tasks", jsonBody(editing ? "PUT" : "POST", body));
      cancelEdit();
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  function renderTask(t: Task, idx: number) {
    const busy = busyId === t.id;
    const done = t.status === "done";
    const urgent = urgencyBadge(t, sort);
    return (
      <EntityRow
        key={t.id}
        searchTarget={`task-${t.id}`}
        style={staggerStyle(idx)}
        className="motion-card"
        tone={t.overdue ? "danger" : t.due_label === "dnes" && !done ? "warning" : "neutral"}
        muted={done || t.archived}
        busy={busy}
        leading={selectableView(view) ? (
          <input
            type="checkbox"
            data-testid="task-select"
            className="mt-1 h-4 w-4 accent-[var(--color-accent)]"
            checked={selected.has(t.id)}
            disabled={bulkBusy !== null}
            aria-label={`Vybrat úkol: ${t.title}`}
            onChange={() => setSelected(toggleSelected(selected, t.id))}
          />
        ) : undefined}
        title={<span data-testid="task-title">{t.title}</span>}
        badges={
          <>
            {urgent ? <span data-testid="task-urgency"><StatusBadge tone={urgent.tone}>{urgent.label}</StatusBadge></span> : null}
            {t.overdue && !urgent ? <StatusBadge tone="danger" dot>po termínu</StatusBadge> : null}
            {t.priority === "high" && urgent?.label !== "vysoká priorita" ? <StatusBadge tone="warning">vysoká priorita</StatusBadge> : null}
            {t.priority === "low" ? <StatusBadge tone="neutral">nízká priorita</StatusBadge> : null}
            {done ? <StatusBadge tone="success" dot>hotovo</StatusBadge> : null}
          </>
        }
        meta={<span data-testid="task-meta">{taskMeta(t)}{t.note ? ` · ${t.note}` : ""}</span>}
        actions={
          t.archived ? (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Obnovit úkol: ${t.title}`} onClick={() => void act(t, "restore")}>
              Obnovit
            </Button>
          ) : (
            <>
              {done ? (
                <Button size="sm" variant="ghost" busy={busy} busyLabel="Ukládám…" aria-label={`Znovu otevřít: ${t.title}`} onClick={() => void act(t, "reopen")}>
                  Znovu otevřít
                </Button>
              ) : (
                <Button size="sm" variant="secondary" busy={busy} busyLabel="Ukládám…" aria-label={`Hotovo: ${t.title}`} onClick={() => void act(t, "complete")}>
                  <span aria-hidden="true">✓</span> Hotovo
                </Button>
              )}
              {!done ? (
                <Button size="sm" variant="ghost" disabled={busy} aria-label={`Upravit úkol: ${t.title}`} onClick={() => startEdit(t)}>
                  Upravit
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" aria-expanded={linksOpen === t.id} aria-label={`Propojení úkolu: ${t.title}`}
                onClick={() => setLinksOpen((cur) => (cur === t.id ? null : t.id))}>
                Propojení
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Archivovat úkol: ${t.title}`} onClick={() => setArchiveTarget(t)}>
                Archivovat
              </Button>
            </>
          )
        }
      >
        {linksOpen === t.id ? <div className="pt-2"><RecordLinks type="personal_task" id={t.id} title={t.title} readOnly={t.archived} /></div> : null}
      </EntityRow>
    );
  }

  const data = res.data;
  const bulkActions = bulkActionsFor(view);
  const allSelected = !!data?.tasks.length && data.tasks.every((t) => selected.has(t.id));
  const tabs = VIEW_OPTIONS.map((v) => ({ value: v.value, label: v.label, count: data?.counts[v.value] }));

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · úkoly</HudLabel>}
        title="Úkoly"
        subtitle="Osobní věci k vyřízení mimo školu. Co má termín, uvidíš i v Dnes."
      />

      {actionError ? <ErrorState message={actionError} /> : null}
      {bulkReport ? (
        <div role="status" data-testid="tasks-bulk-report" className="space-y-1">
          <StatusBadge tone={bulkReport.tone} dot>{bulkReport.text}</StatusBadge>
          {bulkReport.failures.length ? (
            <ul className="list-disc pl-5 text-sm text-ink-muted">
              {bulkReport.failures.map((f) => <li key={f}>{f}</li>)}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <Tabs id="tasks-view" label="Pohled na úkoly" items={tabs} value={view} onChange={changeView} className="max-w-full flex-wrap" />
            {sortableView(view) ? (
              <label className="flex items-center gap-2 text-sm text-ink-muted">
                Řazení
                <select value={sort} onChange={(e) => setSort(e.target.value as TaskSort)} className={`${fieldClass} w-auto`} data-testid="tasks-sort">
                  {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
            ) : null}
          </div>
          {sortableView(view) && sort === "urgency" ? (
            <p className="text-xs text-ink-muted">Nahoře po termínu, pak co končí do týdne, vysoká priorita, ostatní s termínem a nakonec bez termínu. Odhad času pořadí nemění.</p>
          ) : null}
          {selectableView(view) && data?.tasks.length ? (
            <div data-testid="tasks-bulk-bar" className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  data-testid="tasks-select-all"
                  className="h-4 w-4 accent-[var(--color-accent)]"
                  checked={allSelected}
                  disabled={bulkBusy !== null}
                  onChange={() => setSelected(toggleAll(selected, data.tasks))}
                />
                {selected.size ? <span data-testid="tasks-selected-count">Vybráno {selected.size}</span> : "Vybrat vše"}
              </label>
              {selected.size ? (
                <>
                  {bulkActions.includes("complete") ? (
                    <Button size="sm" variant="secondary" busy={bulkBusy === "complete"} busyLabel="Dokončuji…" disabled={bulkBusy !== null} onClick={() => void runBulk("complete")}>
                      <span aria-hidden="true">✓</span> Dokončit vybrané
                    </Button>
                  ) : null}
                  <Button size="sm" variant="ghost" busy={bulkBusy === "archive"} busyLabel="Archivuji…" disabled={bulkBusy !== null} onClick={() => setBulkArchiveOpen(true)}>
                    Archivovat vybrané
                  </Button>
                  <Button size="sm" variant="ghost" disabled={bulkBusy !== null} onClick={() => setSelected(new Set())}>
                    Zrušit výběr
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
          <div role="tabpanel" id="tasks-view-panel" aria-labelledby={`tasks-view-${view}`}>
            {res.loading && !data ? (
              <LoadingState lines={4} label="Načítám úkoly…" />
            ) : res.status === "error" || !data ? (
              <ErrorState message={res.error} onRetry={() => void res.reload()} />
            ) : data.tasks.length ? (
              <EntityList label={`Úkoly – ${VIEW_OPTIONS.find((v) => v.value === view)?.label}`}>{data.tasks.map(renderTask)}</EntityList>
            ) : (
              <EmptyState compact>{emptyText(view)}</EmptyState>
            )}
          </div>
        </div>

        <Card as="section" aria-labelledby="task-form">
          <CardHeader as="h2" title={<span id="task-form">{editing ? "Upravit úkol" : "Nový úkol"}</span>} />
          <form onSubmit={(e) => void submit(e)} className="space-y-3">
            <FormField label="Název">
              {(p) => <input {...p} value={form.title} maxLength={200} placeholder="Zavolat pojišťovně, koupit lístky…" onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Termín" hint="Nepovinné">
                {(p) => <input {...p} type="date" value={form.dueOn} onChange={(e) => setForm((f) => ({ ...f, dueOn: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Priorita">
                {(p) => (
                  <select {...p} value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value as TaskForm["priority"] }))} className={fieldClass}>
                    {PRIORITY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </FormField>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Odhad (min)" hint="Nepovinné">
                {(p) => <input {...p} inputMode="numeric" value={form.estimate} placeholder="30" onChange={(e) => setForm((f) => ({ ...f, estimate: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Cíl" hint="Nepovinné">
                {(p) => (
                  <select {...p} value={form.goalId} onChange={(e) => setForm((f) => ({ ...f, goalId: e.target.value }))} className={fieldClass}>
                    <option value="">Bez cíle</option>
                    {(goals.data?.goals ?? []).map((g) => <option key={g.id} value={String(g.id)}>{g.title}</option>)}
                  </select>
                )}
              </FormField>
            </div>
            {!editing ? (
              <FormField label="Připomenout" hint="Nepovinné – připomínka se splní spolu s úkolem">
                {(p) => <input {...p} type="datetime-local" value={form.remindAt} onChange={(e) => setForm((f) => ({ ...f, remindAt: e.target.value }))} className={fieldClass} />}
              </FormField>
            ) : null}
            <FormField label="Poznámka" hint="Nepovinné">
              {(p) => <textarea {...p} rows={2} value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">
                {editing ? "Uložit změny" : "Přidat úkol"}
              </Button>
              {editing ? <Button variant="ghost" onClick={cancelEdit}>Zrušit</Button> : null}
            </div>
          </form>
        </Card>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archivovat úkol?"
        message={archiveTarget ? `${archiveTarget.title} zmizí ze seznamu i z Dnes a jeho připomínka se zruší. Nic se nemaže a jde to obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archiveTarget) await act(archiveTarget, "archive");
          setArchiveTarget(null);
        }}
        onCancel={() => setArchiveTarget(null)}
      />
      <ConfirmDialog
        open={bulkArchiveOpen}
        title={`Archivovat ${selected.size} ${selected.size === 1 ? "úkol" : selected.size <= 4 ? "úkoly" : "úkolů"}?`}
        message="Vybrané úkoly zmizí ze seznamu i z Dnes a jejich připomínky se zruší. Nic se nemaže a jde to obnovit po jednom v Archivu."
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          await runBulk("archive");
          setBulkArchiveOpen(false);
        }}
        onCancel={() => setBulkArchiveOpen(false)}
      />
    </ContentContainer>
  );
}
