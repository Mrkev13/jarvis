/**
 * Tisknutelný týdenní plán (MRK-267) – čistá logika bez Reactu (testy: weekPrint.test.mjs).
 * Skládá týden (po–ne, pražské dny) z EXISTUJÍCÍCH read endpointů: výskyty Kalendáře (včetně rozvrhu), záznamy Práce,
 * osobní Úkoly a termíny Školy. Nic neukládá ani nezapisuje. Finance a soukromé poznámky (poznámka úkolu, popis
 * úkolu ze školy, popis práce, sazba a výdělek) se do tisku nedostanou – výběr polí drží tento soubor.
 */
import { formatTime, parseApiInstant, pragueDayKey, pragueDayStartIso } from "./format.ts";
import { isDoneStatus, isExamClosed } from "./school.ts";

export type PrintSourceKey = "calendar" | "work" | "tasks" | "school";

export const SOURCE_LABEL: Record<PrintSourceKey, string> = {
  calendar: "Kalendář a rozvrh",
  work: "Práce",
  tasks: "Úkoly",
  school: "Škola",
};

export interface PrintOccurrence {
  key?: string; id: number; title: string; location: string | null; starts_at: string; ends_at: string;
  all_day: boolean; starts_on: string | null; ends_on: string | null; status: string;
}
export interface PrintWorkSession { id: number; date: string; hours: number; project: string | null }
export interface PrintTask { id: number; title: string; status: string; due_on: string | null; archived: boolean }
export interface PrintAssignment { id: number; title: string; due_date: string | null; status: string; subject_name?: string | null }
export interface PrintExam { id: number; title: string; exam_date: string | null; status: string; subject_name?: string | null }

export interface PrintSources {
  occurrences?: PrintOccurrence[];
  work?: PrintWorkSession[];
  tasks?: PrintTask[];
  assignments?: PrintAssignment[];
  exams?: PrintExam[];
}

export type PrintKind = "all_day" | "event" | "work" | "exam" | "assignment" | "task";
export interface PrintRow { key: string; kind: PrintKind; time: string; title: string; detail: string; at?: string }
export interface PrintDay { date: string; label: string; rows: PrintRow[] }

const DAY = 86_400_000;
const WEEKDAYS = ["neděle", "pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota"];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const toIso = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (iso: string, days: number): string => toIso(new Date(toDate(iso).getTime() + days * DAY));

/** Pondělí týdne, do kterého patří `iso` (kalendářní datum – počítá se v UTC, nezávisle na zóně prohlížeče). */
export function mondayOf(iso: string): string {
  const d = toDate(iso);
  return addDays(iso, -((d.getUTCDay() + 6) % 7));
}

/** `?week=` z adresy → pondělí; neplatné/chybějící → týden dneška (pražský den). */
export function weekStart(param: string | null, today: string): string {
  return mondayOf(param && ISO.test(param) && !Number.isNaN(toDate(param).getTime()) ? param : today);
}

export const weekDates = (monday: string): string[] => Array.from({ length: 7 }, (_, i) => addDays(monday, i));

/** „pondělí 4. 1. 2027". */
export function czDayLabel(iso: string): string {
  const d = toDate(iso);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}. ${d.getUTCMonth() + 1}. ${d.getUTCFullYear()}`;
}

/** „4. 1. – 10. 1. 2027". */
export function weekRangeLabel(monday: string): string {
  const a = toDate(monday), b = toDate(addDays(monday, 6));
  const left = a.getUTCFullYear() === b.getUTCFullYear() ? `${a.getUTCDate()}. ${a.getUTCMonth() + 1}.` : `${a.getUTCDate()}. ${a.getUTCMonth() + 1}. ${a.getUTCFullYear()}`;
  return `${left} – ${b.getUTCDate()}. ${b.getUTCMonth() + 1}. ${b.getUTCFullYear()}`;
}

/** Adresa výskytů Kalendáře pro týden [po, po+7). */
export const occurrencesPath = (monday: string) => `/calendar/occurrences?start=${monday}&end=${addDays(monday, 7)}`;

const KIND_RANK: Record<PrintKind, number> = { all_day: 0, exam: 1, assignment: 2, task: 3, event: 4, work: 5 };

const hoursLabel = (h: number) => `${Number.isInteger(h) ? h : h.toFixed(1).replace(".", ",")} h`;

/** Týden po dnech. Zrušené výskyty, hotové/archivované úkoly a uzavřené termíny se netisknou. */
export function buildWeek(monday: string, src: PrintSources): PrintDay[] {
  const dates = weekDates(monday);
  const inWeek = new Set(dates);
  const byDay = new Map<string, PrintRow[]>(dates.map((d) => [d, []]));
  const push = (day: string | null | undefined, row: PrintRow) => { if (day && inWeek.has(day)) byDay.get(day)!.push(row); };

  for (const o of src.occurrences ?? []) {
    if (o.status === "cancelled") continue;
    if (o.all_day && o.starts_on) {
      const end = o.ends_on && o.ends_on > o.starts_on ? o.ends_on : addDays(o.starts_on, 1);
      for (let d = o.starts_on; d < end; d = addDays(d, 1)) {
        push(d, { key: `ad:${o.key ?? o.id}:${d}`, kind: "all_day", time: "celý den", title: o.title, detail: o.location ?? "" });
      }
      continue;
    }
    const startDay = pragueDayKey(o.starts_at);
    const endDay = pragueDayKey(o.ends_at);
    const dayMark = (day: string) => `${toDate(day).getUTCDate()}. ${toDate(day).getUTCMonth() + 1}.`;
    const end = endDay !== startDay ? `${formatTime(o.ends_at)} (${dayMark(endDay)})` : formatTime(o.ends_at);
    // (Codex review #296) výskyt začal před týdnem a zasahuje do něj (endpoint vrací překryv) → první den týdne
    const carried = startDay < monday;
    if (carried && !(parseApiInstant(o.ends_at).getTime() > Date.parse(pragueDayStartIso(monday) ?? ""))) continue;
    const start = carried ? `${formatTime(o.starts_at)} (${dayMark(startDay)})` : formatTime(o.starts_at);
    push(carried ? monday : startDay, { key: `ev:${o.key ?? o.id}`, kind: "event", at: parseApiInstant(o.starts_at).toISOString(), time: `${start}–${end}`, title: o.title, detail: o.location ?? "" });
  }
  for (const w of src.work ?? []) {
    push(w.date, { key: `work:${w.id}`, kind: "work", time: hoursLabel(w.hours), title: "Práce", detail: w.project ?? "" });
  }
  for (const t of src.tasks ?? []) {
    if (t.status === "done" || t.archived) continue;
    push(t.due_on, { key: `task:${t.id}`, kind: "task", time: "termín", title: t.title, detail: "úkol" });
  }
  for (const a of src.assignments ?? []) {
    if (isDoneStatus(a.status)) continue;
    push(a.due_date, { key: `asg:${a.id}`, kind: "assignment", time: "termín", title: a.title, detail: a.subject_name ?? "škola" });
  }
  for (const e of src.exams ?? []) {
    if (isExamClosed(e.status)) continue;
    push(e.exam_date, { key: `exam:${e.id}`, kind: "exam", time: "zkouška", title: e.title, detail: e.subject_name ?? "škola" });
  }

  return dates.map((date) => ({
    date,
    label: czDayLabel(date),
    rows: byDay.get(date)!.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || (a.at ?? "").localeCompare(b.at ?? "")
      || a.title.localeCompare(b.title, "cs")),
  }));
}

export const isEmptyWeek = (days: PrintDay[]) => days.every((d) => d.rows.length === 0);
