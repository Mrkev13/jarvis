/**
 * Osobní úkoly (MRK-233) – čistá logika bez Reactu (testy: lib.test.mjs). Data skládá backend (GET /tasks,
 * backend/modules/tasks/service.py): rozdělení do pohledů, „po termínu" i stav podle navázané připomínky počítá on.
 */

export type TaskView = "today" | "upcoming" | "done" | "archived";
export type TaskPriority = "low" | "normal" | "high";
/** MRK-263: „due" = termín a priorita, „urgency" = skupiny naléhavosti s vysvětlením (počítá backend). */
export type TaskSort = "due" | "urgency";
export type UrgencyKey = "overdue" | "soon" | "high" | "dated" | "undated";

export interface TaskUrgency {
  key: UrgencyKey;
  rank: number;
  label: string;
}

export interface Task {
  id: number;
  title: string;
  status: "open" | "done";
  priority: TaskPriority;
  priority_label: string;
  due_on: string | null;
  due_label: string | null;
  overdue: boolean;
  note: string | null;
  estimate_minutes: number | null;
  goal_id: number | null;
  goal_title: string | null;
  reminder: { id: number; status: string; due_local: string } | null;
  done_via_reminder: boolean;
  completed_at: string | null;
  archived: boolean;
  bucket: TaskView;
  version: string;
  /** Jen u otevřených úkolů; hotové a archivované doporučení nemají. Starší backend pole nemá. */
  urgency?: TaskUrgency | null;
}

export interface TasksPayload {
  date: string;
  view: TaskView;
  sort?: TaskSort;
  counts: Record<TaskView, number>;
  tasks: Task[];
}

export const TASK_VIEWS: readonly TaskView[] = ["today", "upcoming", "done", "archived"];
export const DEFAULT_TASK_VIEW: TaskView = "today";

export const VIEW_OPTIONS: { value: TaskView; label: string; empty: string }[] = [
  { value: "today", label: "Dnes", empty: "Na dnes nic – úkoly bez termínu a po termínu se ukážou tady." },
  { value: "upcoming", label: "Nadcházející", empty: "Žádné úkoly s budoucím termínem." },
  { value: "done", label: "Hotovo", empty: "Zatím nic hotového." },
  { value: "archived", label: "Archiv", empty: "Archiv je prázdný." },
];

export const PRIORITY_OPTIONS: { value: TaskPriority; label: string }[] = [
  { value: "normal", label: "Běžná" },
  { value: "high", label: "Vysoká" },
  { value: "low", label: "Nízká" },
];

export interface TaskForm {
  title: string;
  priority: TaskPriority;
  dueOn: string;
  note: string;
  estimate: string;
  goalId: string;
  remindAt: string; // jen při založení: „RRRR-MM-DDTHH:MM" (datetime-local, pražský čas)
}

export const emptyTaskForm = (): TaskForm => ({
  title: "", priority: "normal", dueOn: "", note: "", estimate: "", goalId: "", remindAt: "",
});

const clean = (s: string) => s.trim().replace(/\s+/g, " ");

/** Formulář → tělo POST/PUT /tasks (server ověřuje znovu). `version` = stale check při úpravě. */
export function taskBody(form: TaskForm, version?: string): Record<string, unknown> {
  const title = clean(form.title);
  if (!title) throw new Error("Doplň název úkolu.");
  if (title.length > 200) throw new Error("Název je moc dlouhý.");
  const body: Record<string, unknown> = { title, priority: form.priority, due_on: form.dueOn || null };
  const note = form.note.trim();
  body.note = note || null;
  const estimate = form.estimate.trim();
  if (estimate) {
    const minutes = Number(estimate);
    if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 10080) throw new Error("Odhad musí být 1–10080 minut.");
    body.estimate_minutes = minutes;
  } else {
    body.estimate_minutes = null;
  }
  body.goal_id = form.goalId ? Number(form.goalId) : null;
  if (version) body.expected_updated_at = version;
  else if (form.remindAt) body.remind_at_local = form.remindAt;
  return body;
}

/** Uložený úkol → formulář pro úpravu (připomínka se mění zvlášť). */
export function taskForm(t: Task): TaskForm {
  return {
    title: t.title, priority: t.priority, dueOn: t.due_on ?? "", note: t.note ?? "",
    estimate: t.estimate_minutes ? String(t.estimate_minutes) : "", goalId: t.goal_id ? String(t.goal_id) : "", remindAt: "",
  };
}

/** „45 min", „1 h 30 min", „2 h". */
export function estimateLabel(minutes: number | null): string | null {
  if (!minutes) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Text řádku: „termín zítra · odhad 45 min · cíl Maturita · připomínka 12.01. 09:00". */
export function taskMeta(t: Task): string {
  const parts: string[] = [];
  if (t.due_label) parts.push(t.due_label.startsWith("po termínu") ? t.due_label : `termín ${t.due_label}`);
  const est = estimateLabel(t.estimate_minutes);
  if (est) parts.push(`odhad ${est}`);
  if (t.goal_title) parts.push(`cíl ${t.goal_title}`);
  if (t.reminder && (t.reminder.status === "scheduled" || t.reminder.status === "fired")) parts.push(`připomínka ${t.reminder.due_local}`);
  if (t.done_via_reminder) parts.push("hotovo přes připomínku");
  return parts.join(" · ") || "bez termínu";
}

/** Prázdná hláška pohledu. */
export const emptyText = (view: TaskView): string => VIEW_OPTIONS.find((v) => v.value === view)?.empty ?? "";

/** `?task=` z cílového odkazu → id úkolu (jen kladné celé číslo, jinak null). */
export function targetTaskId(raw: string | null): number | null {
  if (!raw || !/^\d{1,9}$/.test(raw)) return null;
  const id = Number(raw);
  return id > 0 ? id : null;
}

// ---------- hromadné akce (MRK-268) ----------

export type BulkAction = "complete" | "archive";
export const BULK_MAX = 100; // stejný strop jako backend (service.BULK_MAX)

export interface BulkResult {
  ok: boolean;
  action: BulkAction;
  counts: { done: number; already: number; failed: number };
  results: { id: number; result: "done" | "already" | "failed"; title: string | null; error?: string | null }[];
}

/** Ve kterém pohledu jde vybírat: archiv ne (tam jen obnova po jednom). */
export const selectableView = (view: TaskView): boolean => view !== "archived";

/** Hromadné dokončení dává smysl jen u otevřených úkolů. */
export const bulkActionsFor = (view: TaskView): BulkAction[] =>
  view === "archived" ? [] : view === "done" ? ["archive"] : ["complete", "archive"];

/** Přepne výběr jednoho úkolu (nový Set – React stav). */
export function toggleSelected(selected: ReadonlySet<number>, id: number): Set<number> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Vše / nic z aktuálního seznamu (víc než BULK_MAX nevybere). */
export function toggleAll(selected: ReadonlySet<number>, tasks: Task[]): Set<number> {
  const ids = tasks.slice(0, BULK_MAX).map((t) => t.id);
  return ids.length && ids.every((id) => selected.has(id)) ? new Set() : new Set(ids);
}

/** Výběr omezený na úkoly, které v seznamu pořád jsou (po načtení, přepnutí pohledu…). */
export function pruneSelected(selected: ReadonlySet<number>, tasks: Task[]): Set<number> {
  const visible = new Set(tasks.map((t) => t.id));
  return new Set([...selected].filter((id) => visible.has(id)));
}

/** Tělo POST /tasks/bulk – s verzí každého úkolu (stale check po položkách). */
export function bulkBody(action: BulkAction, tasks: Task[], selected: ReadonlySet<number>) {
  const items = tasks.filter((t) => selected.has(t.id)).map((t) => ({ id: t.id, expected_updated_at: t.version }));
  if (!items.length) throw new Error("Vyber aspoň jeden úkol.");
  if (items.length > BULK_MAX) throw new Error(`Najednou jde nejvýš ${BULK_MAX} úkolů.`);
  return { action, items };
}

const czCount = (n: number, one: string, few: string, many: string) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;

/** Souhrn výsledku: „Dokončeno 3 úkoly · 1 už byl hotový · 2 se nepovedly“ + seznam chyb po úkolech. */
export function bulkSummary(r: BulkResult): { tone: "success" | "warning"; text: string; failures: string[] } {
  const verb = r.action === "complete" ? "Dokončeno" : "Archivováno";
  const parts = [`${verb} ${czCount(r.counts.done, "úkol", "úkoly", "úkolů")}`];
  if (r.counts.already) {
    const [one, many] = r.action === "complete" ? ["hotový", "hotové"] : ["archivovaný", "archivované"];
    parts.push(r.counts.already === 1 ? `1 už byl ${one}` : `${r.counts.already} už byly ${many}`);
  }
  if (r.counts.failed) parts.push(r.counts.failed === 1 ? "1 se nepovedl" : `${r.counts.failed} se nepovedly`);
  const failures = r.results
    .filter((x) => x.result === "failed")
    .map((x) => `${x.title ?? `Úkol #${x.id}`}: ${x.error ?? "nepovedlo se"}`);
  return { tone: r.counts.failed ? "warning" : "success", text: parts.join(" · "), failures };
}

export const SORT_OPTIONS: { value: TaskSort; label: string }[] = [
  { value: "due", label: "Podle termínu" },
  { value: "urgency", label: "Podle naléhavosti" },
];

/** Řazení dává smysl jen u otevřených úkolů (Dnes, Nadcházející); Hotovo a Archiv jsou vždy od nejnovějších. */
export const sortableView = (view: TaskView): boolean => view === "today" || view === "upcoming";

/** URL seznamu: `sort` posílá jen u otevřených pohledů a jen když není výchozí. */
export function tasksUrl(view: TaskView, sort: TaskSort): string {
  return sortableView(view) && sort === "urgency" ? `/tasks?view=${view}&sort=urgency` : `/tasks?view=${view}`;
}

/** Odznak naléhavosti: jen při řazení podle naléhavosti a jen u otevřeného úkolu. */
export function urgencyBadge(t: Task, sort: TaskSort): { label: string; tone: "danger" | "warning" | "info" | "neutral" } | null {
  if (sort !== "urgency" || !t.urgency) return null;
  const tone = t.urgency.key === "overdue" ? "danger" : t.urgency.key === "soon" || t.urgency.key === "high" ? "warning"
    : t.urgency.key === "dated" ? "info" : "neutral";
  return { label: t.urgency.label, tone };
}
