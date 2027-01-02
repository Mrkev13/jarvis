/**
 * Osobní projekty (MRK-234) – čistá logika bez Reactu (testy: lib.test.mjs). Postup a nejbližší krok počítá backend
 * (backend/modules/projects/service.py + project_links.py) – tady jen texty a těla požadavků.
 */

export type ProjectView = "active" | "done" | "archived";

export interface ProjectStep {
  type: "milestone" | "personal_task";
  id: number;
  title: string;
  due_label: string | null;
  href?: string;
}

export interface Project {
  id: number;
  title: string;
  status: "active" | "done";
  due_on: string | null;
  due_label: string | null;
  note: string | null;
  goal_id: number | null;
  goal_title: string | null;
  archived: boolean;
  bucket: ProjectView;
  version: string;
  progress: { done: number; total: number; percent: number };
  next_step: ProjectStep | null;
  milestones: { id: number; title: string; due_on: string | null; due_label: string | null; done: boolean; version: string }[];
  tasks: { id: number; title: string; done: boolean; archived: boolean; due_label: string | null; href: string }[];
}

export interface ProjectsPayload {
  view: ProjectView;
  counts: Record<ProjectView, number>;
  projects: Project[];
}

export const VIEW_OPTIONS: { value: ProjectView; label: string; empty: string }[] = [
  { value: "active", label: "Aktivní", empty: "Žádný aktivní projekt. Založ první – třeba řidičák nebo vlastní web." },
  { value: "done", label: "Hotové", empty: "Zatím nic dokončeného." },
  { value: "archived", label: "Archiv", empty: "Archiv je prázdný." },
];

export const emptyText = (view: ProjectView): string => VIEW_OPTIONS.find((v) => v.value === view)?.empty ?? "";

export interface ProjectForm {
  title: string;
  dueOn: string;
  goalId: string;
  note: string;
}

export const emptyProjectForm = (): ProjectForm => ({ title: "", dueOn: "", goalId: "", note: "" });

export function projectForm(p: Project): ProjectForm {
  return { title: p.title, dueOn: p.due_on ?? "", goalId: p.goal_id ? String(p.goal_id) : "", note: p.note ?? "" };
}

/** Formulář → tělo POST/PUT /projects (server ověřuje znovu). */
export function projectBody(form: ProjectForm, version?: string): Record<string, unknown> {
  const title = form.title.trim().replace(/\s+/g, " ");
  if (!title) throw new Error("Doplň název projektu.");
  if (title.length > 200) throw new Error("Název je moc dlouhý.");
  const body: Record<string, unknown> = {
    title, due_on: form.dueOn || null, goal_id: form.goalId ? Number(form.goalId) : null, note: form.note.trim() || null,
  };
  if (version) body.expected_updated_at = version;
  return body;
}

/** „2 z 5 hotovo (40 %)" / „zatím bez kroků". */
export function progressLabel(p: Project["progress"]): string {
  return p.total ? `${p.done} z ${p.total} hotovo (${p.percent} %)` : "zatím bez kroků";
}

/** „Další krok: Jízdy (zítra)" / „Další krok: úkol Foto" / null. */
export function stepLabel(step: ProjectStep | null): string | null {
  if (!step) return null;
  const what = step.type === "milestone" ? step.title : `úkol ${step.title}`;
  return `Další krok: ${what}${step.due_label ? ` (${step.due_label})` : ""}`;
}

/** `?project=` z cílového odkazu → id (jen kladné celé číslo). */
export function targetProjectId(raw: string | null): number | null {
  if (!raw || !/^\d{1,9}$/.test(raw)) return null;
  const id = Number(raw);
  return id > 0 ? id : null;
}
