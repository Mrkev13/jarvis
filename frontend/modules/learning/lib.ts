/**
 * Vzdělávání mimo školu (MRK-253) – čistá logika bez Reactu (testy: lib.test.mjs). Data skládá backend
 * (GET /learning, modules/learning/service.py): postup z milníků, součty minut a platnost certifikátu se počítají tam.
 */

export type LearningKind = "skill" | "course" | "certification";
export type LearningStatus = "planned" | "in_progress" | "paused" | "completed" | "dropped";

export interface Milestone {
  id: number;
  item_id: number;
  title: string;
  evidence_url: string | null;
  done: boolean;
  done_on: string | null;
  position: number;
}

export interface TimeEntry {
  id: number;
  item_id: number;
  day: string;
  minutes: number;
  label: string;
  note: string | null;
}

export interface LearningItem {
  id: number;
  kind: LearningKind;
  kind_label: string;
  title: string;
  provider: string | null;
  status: LearningStatus;
  status_label: string;
  url: string | null;
  credential_id: string | null;
  goal_id: number | null;
  goal_title: string | null;
  started_on: string | null;
  completed_on: string | null;
  valid_until: string | null;
  valid_days: number | null;
  expired: boolean;
  note: string | null;
  archived: boolean;
  milestones: Milestone[];
  milestones_done: number;
  milestones_total: number;
  progress_pct: number | null;
  minutes_total: number;
  minutes_total_label: string;
  minutes_recent: number;
  time_entries: TimeEntry[];
}

export interface LearningPayload {
  date: string;
  items: LearningItem[];
  archived: LearningItem[];
  goals: { id: number; title: string; area: string }[];
  summary: { in_progress: number; completed: number; completed_this_year: number; minutes_recent: number; recent_days: number };
}

export const KIND_OPTIONS: { value: LearningKind; label: string }[] = [
  { value: "course", label: "Kurz" },
  { value: "certification", label: "Certifikace" },
  { value: "skill", label: "Dovednost" },
];

export const STATUS_OPTIONS: { value: LearningStatus; label: string }[] = [
  { value: "planned", label: "V plánu" },
  { value: "in_progress", label: "Probíhá" },
  { value: "paused", label: "Pozastaveno" },
  { value: "completed", label: "Dokončeno" },
  { value: "dropped", label: "Ukončeno" },
];

/** Stav slovem i tónem (nikdy jen barvou). */
export const STATUS_TONE: Record<LearningStatus, "info" | "neutral" | "warning" | "success" | "danger"> = {
  planned: "neutral",
  in_progress: "info",
  paused: "warning",
  completed: "success",
  dropped: "neutral",
};

/** ISO den → „3. 1. 2027". */
export function dateCz(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

/** Minuty → „45 min", „2 h", „3 h 15 min" (stejně jako backend service.format_minutes). */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** „90", „1:30", „1,5 h", „2h", „45 min" → minuty; chyba = Error s českou zprávou. */
export function parseMinutes(raw: string): number {
  const t = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!t) throw new Error("Doplň čas.");
  let minutes: number;
  const hm = /^(\d{1,2}):(\d{2})$/.exec(t);
  const hours = /^(\d+(?:[.,]\d+)?)h$/.exec(t);
  const mins = /^(\d+)(?:min|m)?$/.exec(t);
  if (hm) minutes = Number(hm[1]) * 60 + Number(hm[2]);
  else if (hours) minutes = Math.round(Number(hours[1].replace(",", ".")) * 60);
  else if (mins) minutes = Number(mins[1]);
  else throw new Error("Čas zadej v minutách (90), hodinách (1,5 h) nebo jako 1:30.");
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error("Čas musí být 1 minuta až 24 hodin.");
  return minutes;
}

export interface ItemForm {
  title: string;
  kind: LearningKind;
  provider: string;
  status: LearningStatus;
  url: string;
  credentialId: string;
  goalId: string;
  startedOn: string;
  completedOn: string;
  validUntil: string;
  note: string;
}

export const emptyItemForm = (): ItemForm => ({
  title: "", kind: "course", provider: "", status: "planned", url: "", credentialId: "", goalId: "",
  startedOn: "", completedOn: "", validUntil: "", note: "",
});

const clean = (s: string) => s.trim().replace(/\s+/g, " ");

/** Kontrola odkazu jako na serveru: jen http(s), žádné javascript: apod. */
export function checkUrl(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (!/^https?:\/\//i.test(t)) throw new Error("Odkaz musí začínat http:// nebo https://.");
  return t;
}

/** Formulář → tělo POST/PUT /learning/items (server ověřuje znovu). Stav jde jen při založení. */
export function itemBody(form: ItemForm, editing: boolean): Record<string, unknown> {
  const title = clean(form.title);
  if (!title) throw new Error("Doplň název.");
  const body: Record<string, unknown> = {
    title, kind: form.kind, provider: clean(form.provider) || null, url: checkUrl(form.url),
    credential_id: clean(form.credentialId) || null, goal_id: form.goalId ? Number(form.goalId) : null,
    started_on: form.startedOn || null, completed_on: form.completedOn || null, valid_until: form.validUntil || null,
    note: form.note.trim() || null,
  };
  if (!editing) body.status = form.status;
  return body;
}

/** Uložená položka → formulář pro úpravu. */
export function itemForm(i: LearningItem): ItemForm {
  return {
    title: i.title, kind: i.kind, provider: i.provider ?? "", status: i.status, url: i.url ?? "",
    credentialId: i.credential_id ?? "", goalId: i.goal_id ? String(i.goal_id) : "", startedOn: i.started_on ?? "",
    completedOn: i.completed_on ?? "", validUntil: i.valid_until ?? "", note: i.note ?? "",
  };
}

/** Text řádku: „Kurz · Coursera · milníky 2/5 (40 %) · 3 h 15 min · dokončeno 3. 1. 2027". */
export function itemMeta(i: LearningItem): string {
  const parts = [i.kind_label];
  if (i.provider) parts.push(i.provider);
  if (i.milestones_total) parts.push(`milníky ${i.milestones_done}/${i.milestones_total} (${i.progress_pct} %)`);
  if (i.minutes_total) parts.push(i.minutes_total_label);
  if (i.completed_on) parts.push(`dokončeno ${dateCz(i.completed_on)}`);
  else if (i.started_on) parts.push(`od ${dateCz(i.started_on)}`);
  if (i.valid_until) parts.push(i.expired ? `platnost skončila ${dateCz(i.valid_until)}` : `platí do ${dateCz(i.valid_until)}`);
  return parts.join(" · ");
}

/** Jaké stavy nabídnout jako další krok (tlačítka); aktuální stav nikdy. */
export function nextStatuses(status: LearningStatus): LearningStatus[] {
  switch (status) {
    case "planned": return ["in_progress", "dropped"];
    case "in_progress": return ["completed", "paused", "dropped"];
    case "paused": return ["in_progress", "dropped"];
    case "completed": return ["in_progress"];
    case "dropped": return ["planned", "in_progress"];
  }
}

export const STATUS_ACTION: Record<LearningStatus, string> = {
  planned: "Vrátit do plánu",
  in_progress: "Začít / pokračovat",
  paused: "Pozastavit",
  completed: "Dokončeno",
  dropped: "Ukončit",
};
