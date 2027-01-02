/**
 * MRK-272: filtr a řazení termínů ve Škole (URL `?kind=&subject=&sort=`). Čisté funkce, testy:
 * schoolAgendaFilter.test.mjs. Neplatné hodnoty → výchozí; předmět jen z existujících předmětů.
 */
import { enumParam, idParam } from "./listUrlState.ts";

export const AGENDA_KINDS = ["all", "assignment", "exam", "moodle"] as const;
export type AgendaKindFilter = (typeof AGENDA_KINDS)[number];
export const AGENDA_SORTS = ["soonest", "latest"] as const;
export type AgendaSort = (typeof AGENDA_SORTS)[number];

export const AGENDA_DEFAULTS = { kind: "all", subject: "", sort: "soonest" } as const;

export const KIND_OPTIONS: { value: AgendaKindFilter; label: string }[] = [
  { value: "all", label: "Vše" },
  { value: "assignment", label: "Úkoly" },
  { value: "exam", label: "Zkoušky" },
  { value: "moodle", label: "Moodle" },
];
export const SORT_OPTIONS: { value: AgendaSort; label: string }[] = [
  { value: "soonest", label: "Nejbližší první" },
  { value: "latest", label: "Nejpozdější první" },
];

export type AgendaFilter = { kind: AgendaKindFilter; subject: number | null; sort: AgendaSort };

type Params = { get(key: string): string | null };

/** Výběr z URL. `subjectIds` = známé předměty; dokud se nenačtou (null), id se jen syntakticky ověří. */
export function readAgendaFilter(params: Params, subjectIds: ReadonlySet<number> | null): AgendaFilter {
  const subject = idParam(params.get("subject"));
  return {
    kind: enumParam(params.get("kind"), AGENDA_KINDS, AGENDA_DEFAULTS.kind),
    subject: subject !== null && (subjectIds === null || subjectIds.has(subject)) ? subject : null,
    sort: enumParam(params.get("sort"), AGENDA_SORTS, AGENDA_DEFAULTS.sort),
  };
}

export function isFiltered(f: AgendaFilter): boolean {
  return f.kind !== "all" || f.subject !== null;
}

type Entry = { kind: "assignment" | "exam" | "moodle"; item: { subject_id: number } };

export function matchesAgenda(entry: Entry, f: AgendaFilter): boolean {
  return (f.kind === "all" || entry.kind === f.kind) && (f.subject === null || entry.item.subject_id === f.subject);
}
