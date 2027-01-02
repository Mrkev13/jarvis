/**
 * Inbox (MRK-235) – čistá logika bez Reactu (testy: lib.test.mjs). Data skládá backend (GET /inbox,
 * backend/inbox_conversions.py): počty, deterministický návrh zařazení i odkaz na výsledný záznam počítá on.
 */

export type InboxView = "new" | "processed" | "archived";
export type InboxTarget = "personal_task" | "reminder";

export type InboxSuggestion =
  | { target: "personal_task"; label: string; title: string }
  | { target: "reminder"; label: string; title: string | null; due_local: string | null }
  | { target: "quick_add"; label: string; kind: string };

export interface InboxItem {
  id: number;
  text: string;
  url: string | null;
  source: "manual" | "quick_add" | "share";
  status: InboxView;
  result_type: InboxTarget | null;
  result_id: number | null;
  result: { type: InboxTarget; id: number; title: string | null; href: string; exists: boolean } | null;
  created_at: string;
  processed_at: string | null;
  version: string;
  suggestion?: InboxSuggestion;
}

export interface InboxPayload {
  view: InboxView;
  counts: Record<InboxView, number>;
  items: InboxItem[];
}

export const VIEW_OPTIONS: { value: InboxView; label: string; empty: string }[] = [
  { value: "new", label: "Nezpracované", empty: "Inbox je prázdný. Sem patří nápady, odkazy a věci, které ještě nemají místo." },
  { value: "processed", label: "Zpracované", empty: "Zatím nic zpracovaného." },
  { value: "archived", label: "Archiv", empty: "Archiv je prázdný." },
];

export const TARGET_LABELS: Record<InboxTarget, string> = { personal_task: "Úkol", reminder: "Připomínka" };
const SOURCE_LABELS: Record<InboxItem["source"], string> = { manual: "ručně", quick_add: "Rychlé přidání", share: "sdílení" };

export const emptyText = (view: InboxView): string => VIEW_OPTIONS.find((v) => v.value === view)?.empty ?? "";

/** Klíč idempotence uložení: jeden na jedno odeslání (opakovaný pokus po chybě posílá tentýž). */
export function newClientKey(rand: () => string = () => globalThis.crypto.randomUUID()): string {
  return `inbox-${rand().replace(/[^A-Za-z0-9-]/g, "").slice(0, 56)}`;
}

/** Tělo POST /inbox. */
export function captureBody(text: string, source: InboxItem["source"], clientKey: string): Record<string, unknown> {
  const t = text.trim();
  if (t.length < 2) throw new Error("Napiš aspoň pár znaků.");
  if (t.length > 2000) throw new Error("Text je moc dlouhý (nejvýš 2000 znaků).");
  return { text: t, source, client_key: clientKey };
}

export interface ConvertForm {
  target: InboxTarget;
  title: string;
  dueOn: string;      // úkol: nepovinný termín RRRR-MM-DD
  dueLocal: string;   // připomínka: RRRR-MM-DDTHH:MM (Praha)
}

const firstLine = (text: string) => (text.trim().split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim().slice(0, 200);

/** Výchozí formulář převodu podle návrhu (jen předvyplnění). Výchozí cíl: Připomínky jsou jádro (vždy dostupné); Úkoly jsou přepínatelný modul. */
export function convertForm(item: InboxItem, tasksOn = true): ConvertForm {
  const s = item.suggestion;
  if (s?.target === "reminder" || !tasksOn) {
    if (s?.target !== "reminder") return { target: "reminder", title: firstLine(item.text), dueOn: "", dueLocal: "" };
    return { target: "reminder", title: s.title ?? firstLine(item.text), dueOn: "", dueLocal: s.due_local ?? "" };
  }
  return { target: "personal_task", title: s?.target === "personal_task" ? s.title : firstLine(item.text), dueOn: "", dueLocal: "" };
}

/** Formulář → tělo POST /inbox/{id}/convert (server ověřuje znovu). */
export function convertBody(form: ConvertForm, version: string): Record<string, unknown> {
  const title = form.title.trim().replace(/\s+/g, " ");
  if (!title) throw new Error("Doplň název.");
  const body: Record<string, unknown> = { target: form.target, title, expected_updated_at: version };
  if (form.target === "reminder") {
    if (!form.dueLocal) throw new Error("Vyber, kdy připomenout.");
    body.due_local = form.dueLocal;
  } else if (form.dueOn) {
    body.due_on = form.dueOn;
  }
  return body;
}

/** „12. 1. 2027" z ISO (UTC) – pražský den. */
export function dateLabel(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("cs-CZ", { day: "numeric", month: "numeric", year: "numeric", timeZone: "Europe/Prague" }).format(d);
}

/** Řádek pod textem: „přidáno 12. 1. 2027 · Rychlé přidání" / „→ Úkol: Koupit monitor". */
export function itemMeta(item: InboxItem): string {
  const parts = [`přidáno ${dateLabel(item.created_at)}`];
  if (item.source !== "manual") parts.push(SOURCE_LABELS[item.source]);
  if (item.status === "processed") {
    parts.push(item.result ? `→ ${TARGET_LABELS[item.result.type]}${item.result.title ? `: ${item.result.title}` : item.result.exists ? "" : " (už neexistuje)"}` : "vyřízeno ručně");
  }
  return parts.join(" · ");
}

/** Popisek návrhu zařazení („Návrh: Připomínka"), nic se neprovádí samo. */
export function suggestionLabel(s: InboxSuggestion | undefined): string | null {
  if (!s) return null;
  return s.target === "quick_add" ? "Návrh: zařadit přes Rychlé přidání" : `Návrh: ${s.label}`;
}

/** Cílový odkaz `/inbox?item=N` → id (kladné celé číslo), jinak null. */
export function targetItemId(raw: string | null): number | null {
  if (!raw || !/^[1-9][0-9]{0,8}$/.test(raw)) return null;
  return Number(raw);
}
