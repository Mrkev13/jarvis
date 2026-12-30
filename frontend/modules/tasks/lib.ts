/**
 * Osobní úkoly (MRK-233) – čistá logika bez Reactu (testy: lib.test.mjs). Data skládá backend (GET /tasks,
 * backend/modules/tasks/service.py): rozdělení do pohledů, „po termínu" i stav podle navázané připomínky počítá on.
 */

export type TaskView = "today" | "upcoming" | "done" | "archived";
export type TaskPriority = "low" | "normal" | "high";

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
}

export interface TasksPayload {
  date: string;
  view: TaskView;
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
