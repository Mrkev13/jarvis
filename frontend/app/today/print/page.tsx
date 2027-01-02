"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { apiJson } from "@/lib/api";
import { pragueDayKey } from "@/lib/format";
import {
  addDays, buildWeek, isEmptyWeek, occurrencesPath, SOURCE_LABEL, weekRangeLabel, weekStart,
  type PrintAssignment, type PrintExam, type PrintOccurrence, type PrintSourceKey, type PrintSources, type PrintTask,
  type PrintWorkSession,
} from "@/lib/weekPrint";

/**
 * Tisknutelný týdenní plán (MRK-267): rozvrh a kalendář, práce, úkoly a termíny školy na jeden list A4.
 * Jen čte existující endpointy (GET) – při zobrazení ani tisku se nic nezapisuje. Finance ani poznámky se netisknou.
 * Stránka běží bez aplikačního rámu (lib/shell.ts PRINT_ROUTES); tisk = prohlížeč (Ctrl+P / Uložit jako PDF).
 */
export default function WeekPrintPage() {
  return <Suspense fallback={null}><WeekPrint /></Suspense>;
}

type Loaded = { sources: PrintSources; failed: PrintSourceKey[] };

async function loadWeek(monday: string): Promise<Loaded> {
  const failed: PrintSourceKey[] = [];
  const settle = async <T,>(key: PrintSourceKey, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch {
      if (!failed.includes(key)) failed.push(key);
      return undefined;
    }
  };
  const [occ, work, tasksToday, tasksUpcoming, assignments, exams] = await Promise.all([
    settle("calendar", () => apiJson<{ occurrences: PrintOccurrence[] }>(occurrencesPath(monday))),
    settle("work", () => apiJson<PrintWorkSession[]>("/work/sessions")),
    settle("tasks", () => apiJson<{ tasks: PrintTask[] }>("/tasks?view=today")),
    settle("tasks", () => apiJson<{ tasks: PrintTask[] }>("/tasks?view=upcoming")),
    settle("school", () => apiJson<PrintAssignment[]>("/school/assignments")),
    settle("school", () => apiJson<PrintExam[]>("/school/exams")),
  ]);
  return {
    failed: (Object.keys(SOURCE_LABEL) as PrintSourceKey[]).filter((k) => failed.includes(k)),
    sources: {
      occurrences: occ?.occurrences,
      work,
      tasks: [...(tasksToday?.tasks ?? []), ...(tasksUpcoming?.tasks ?? [])],
      assignments,
      exams,
    },
  };
}

function WeekPrint() {
  const today = pragueDayKey(new Date());
  const monday = weekStart(useSearchParams().get("week"), today);
  const [state, setState] = useState<{ monday: string; data: Loaded } | null>(null);
  useEffect(() => {
    let alive = true;
    void loadWeek(monday).then((data) => { if (alive) setState({ monday, data }); });
    return () => { alive = false; };
  }, [monday]);
  const data = state?.monday === monday ? state.data : null;
  const days = data ? buildWeek(monday, data.sources) : null;

  return (
    <div className="mx-auto max-w-[210mm] px-4 py-6 print:max-w-none print:p-0">
      <nav aria-label="Tisk týdne" className="mb-4 flex flex-wrap items-center gap-2 text-sm print:hidden" data-print-toolbar>
        <Link href="/today" className="rounded-[var(--radius-control)] border border-line px-3 py-2 text-ink hover:bg-hover">← Dnes</Link>
        <Link href={`/today/print?week=${addDays(monday, -7)}`} className="rounded-[var(--radius-control)] border border-line px-3 py-2 text-ink hover:bg-hover">Předchozí týden</Link>
        <Link href={`/today/print?week=${addDays(monday, 7)}`} className="rounded-[var(--radius-control)] border border-line px-3 py-2 text-ink hover:bg-hover">Další týden</Link>
        <button type="button" onClick={() => window.print()} disabled={!days}
          className="rounded-[var(--radius-control)] bg-accent px-3 py-2 font-medium text-app disabled:opacity-50">Vytisknout</button>
        <span className="text-ink-muted">Finance a poznámky se netisknou.</span>
      </nav>

      <article data-print-sheet className="rounded-[var(--radius-card)] border border-line bg-white p-6 text-black print:rounded-none print:border-0 print:p-0">
        <header className="mb-4 flex items-baseline justify-between gap-4 border-b border-black/30 pb-2">
          <h1 className="text-xl font-semibold">Týdenní plán</h1>
          <p className="text-sm tabular-nums" data-testid="print-range">{weekRangeLabel(monday)}</p>
        </header>
        {!days ? (
          <p className="text-sm">Načítám týden…</p>
        ) : (
          <>
            {isEmptyWeek(days) ? <p className="mb-3 text-sm" data-testid="print-empty">Na tento týden není nic naplánované.</p> : null}
            <div className="space-y-3">
              {days.map((d) => (
                <section key={d.date} data-print-day={d.date} className="break-inside-avoid border-b border-black/15 pb-2">
                  <h2 className="text-sm font-semibold first-letter:uppercase">{d.label}</h2>
                  {d.rows.length ? (
                    <ul className="mt-1 space-y-0.5 text-sm">
                      {d.rows.map((r) => (
                        <li key={r.key} data-print-row={r.kind} className="grid grid-cols-[7.5rem_1fr] gap-2">
                          <span className="tabular-nums text-black/70">{r.time}</span>
                          <span>{r.kind === "task" || r.kind === "assignment" ? "☐ " : ""}{r.title}{r.detail ? <span className="text-black/60"> · {r.detail}</span> : null}</span>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="mt-1 text-sm text-black/50">—</p>}
                </section>
              ))}
            </div>
            <footer className="mt-3 text-xs text-black/60" data-testid="print-footer">
              Zdroje: {(Object.keys(SOURCE_LABEL) as PrintSourceKey[]).filter((k) => !data!.failed.includes(k)).map((k) => SOURCE_LABEL[k]).join(", ") || "žádné"}.
              {data!.failed.length ? <> Nedostupné (chybí v plánu): {data!.failed.map((k) => SOURCE_LABEL[k]).join(", ")}.</> : null}
            </footer>
          </>
        )}
      </article>
    </div>
  );
}
