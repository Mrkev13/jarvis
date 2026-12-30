"use client";

import { AskJarvis } from "@/components/ai/AskJarvis";
import { Suspense, useCallback, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  ActionMenu,
  CollapsibleGroup,
  Button,
  ButtonLink,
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
  MetricCard,
  PageHeader,
  PageSection,
  StatGrid,
  StatusBadge,
} from "@/components/ui";
import { SuccessPulse } from "@/components/motion/SuccessPulse";
import { useRowExit } from "@/components/motion/useRowExit";
import { apiFetch, jsonBody } from "@/lib/api";
import { withParams } from "@/lib/listUrlState";
import {
  AGENDA_DEFAULTS,
  KIND_OPTIONS,
  SORT_OPTIONS,
  isFiltered,
  matchesAgenda,
  readAgendaFilter,
  type AgendaFilter,
} from "@/lib/schoolAgendaFilter";
import { formatDate, formatRelativeDays } from "@/lib/format";
import { MAX_STAGGER, staggerStyle } from "@/lib/motion";
import {
  assignmentStatusMeta,
  daysUntil,
  deadlineMeta,
  emptyCloseDraft,
  examCloseBody,
  examResultLabel,
  examStatusMeta,
  EXAM_OUTCOMES,
  RESULT_TYPES,
  type ExamCloseDraft,
  examTypeLabel,
  isDoneStatus,
  isExamClosed,
  moodleDeadlines,
  offeredSubjects,
  type MoodleDeadline,
  sortByDate,
  type SchoolSubject,
} from "@/lib/school";
import { cx, priorityTone } from "@/lib/ui";
import { SubjectList } from "@/modules/school/SubjectList";
import { ProgressPanel } from "@/modules/school/ProgressPanel";
import { ExamPrepPanel } from "@/modules/school/ExamPrepPanel";
import { prepTone, type PrepSummaries, type PrepView } from "@/modules/school/examPrepLib";
import { Timetable } from "@/modules/school/Timetable";
import { useModuleAccess } from "@/hooks/useModules";

type Subject = SchoolSubject;

type Assignment = {
  id: number;
  title: string;
  description: string;
  due_date: string | null;
  priority: string;
  status: string;
  completed_at?: string | null;
  subject_id: number;
  subject_name: string;
};

type Exam = {
  id: number;
  title: string;
  exam_type: string;
  exam_date: string | null;
  status: string;
  notes: string;
  completed_at?: string | null;
  result_type?: string | null;
  result_value?: string | null;
  subject_id: number;
  subject_name: string;
};

type FormKind = "subject" | "assignment" | "exam" | null;

type AgendaItem =
  | { kind: "assignment"; key: string; date: string | null; item: Assignment }
  | { kind: "exam"; key: string; date: string | null; item: Exam }
  | { kind: "moodle"; key: string; date: string | null; item: MoodleDeadline };

/** MRK-123: po termínu víc dní → sbalená skupina „Starší po termínu“, bez červeného rámu. */
const STALE_DAYS = 7;
const PRIORITIES = ["low", "medium", "high"];
const ASSIGNMENT_STATUSES = ["todo", "in_progress", "done"];
const EXAM_TYPES = ["exam", "test", "quiz", "midterm", "oral", "other"];
const EXAM_STATUSES = ["upcoming", "passed", "failed"];

const FORM_IDS = {
  subject: "school-subject-form",
  assignment: "school-assignment-form",
  exam: "school-exam-form",
} as const;

function capitalize(text: string) {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/** Štítek termínu: „Po termínu · před 2 dny", „Zítra", „Za 5 dní", „Bez termínu". */
function DeadlineBadge({ date, kind, closed }: { date: string | null; kind: "assignment" | "exam"; closed: boolean }) {
  const days = daysUntil(date);
  if (days === null) {
    return closed ? null : <StatusBadge tone="neutral">Bez termínu</StatusBadge>;
  }
  const meta = deadlineMeta(days, kind, closed);
  const rel = formatRelativeDays(days);
  return (
    <StatusBadge tone={meta.tone} icon={meta.overdue ? "alert" : meta.tone === "warning" ? "clock" : undefined}>
      {meta.prefix ? `${meta.prefix} · ${rel}` : capitalize(rel)}
    </StatusBadge>
  );
}

export default function SchoolPage() {
  // MRK-272: filtr termínů je v URL (useSearchParams) – v Next 16 potřebuje hranici Suspense
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám školu…" /></ContentContainer>}>
      <SchoolPageInner />
    </Suspense>
  );
}

function SchoolPageInner() {
  const { access } = useModuleAccess();  // MRK-41: sekce Rozvrh jen se zapnutým Kalendářem
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [exams, setExams] = useState<Exam[]>([]);
  const [moodle, setMoodle] = useState<MoodleDeadline[]>([]);  // MRK-76: testy a uzávěrky z Kalendáře (Moodle)
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  // MRK-272: druh / předmět / řazení termínů z URL – reload, návrat i sdílený odkaz je zachovají; neplatné = výchozí
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const agendaFilter = readAgendaFilter(params, loadState === "ready" ? new Set(subjects.map((x) => x.id)) : null);
  const setAgendaFilter = (updates: Partial<Record<keyof AgendaFilter, string | number | null>>) =>
    router.replace(withParams(pathname, params, updates, { kind: AGENDA_DEFAULTS.kind, sort: AGENDA_DEFAULTS.sort }),
                   { scroll: false });
  const [retrying, setRetrying] = useState(false);

  const [formKind, setFormKind] = useState<FormKind>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [deletingAssignment, setDeletingAssignment] = useState<Assignment | null>(null);
  const [deletingExam, setDeletingExam] = useState<Exam | null>(null);
  // MRK-14: splnění / uzavření / znovuotevření
  const [completingAssignment, setCompletingAssignment] = useState<Assignment | null>(null);
  const [closingExam, setClosingExam] = useState<Exam | null>(null);
  const [closeDraft, setCloseDraft] = useState<ExamCloseDraft>(emptyCloseDraft);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [reopening, setReopening] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; signal: number } | null>(null);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  // MRK-172: příprava na zkoušky – stav u řádku, panel na klepnutí (odkaz z upozornění /school?exam=ID ho otevře)
  const [prepSummaries, setPrepSummaries] = useState<PrepSummaries>({});
  const [prepOpen, setPrepOpen] = useState<number[]>(() => {
    if (typeof window === "undefined") return [];
    const id = Number(new URLSearchParams(window.location.search).get("exam"));
    return Number.isInteger(id) && id > 0 ? [id] : [];
  });
  const onPrepStatus = useCallback((v: PrepView) => {
    setPrepSummaries((prev) => ({ ...prev, [String(v.exam.id)]: v.status }));
  }, []);
  // MRK-126: odcházející řádek plynule zmizí, fokus přejde na souseda (jinak na nadpis Termíny)
  const rowExit = useRowExit(() => document.getElementById("school-deadlines"));

  const [subjectDraft, setSubjectDraft] = useState({
    name: "",
    code: "",
    semester: "",
    credits: "",
    active: true,
  });
  const [assignmentDraft, setAssignmentDraft] = useState({
    title: "",
    description: "",
    due_date: "",
    priority: "medium",
    status: "todo",
    subject_id: "",
  });
  const [examDraft, setExamDraft] = useState({
    title: "",
    exam_type: "exam",
    exam_date: "",
    status: "upcoming",
    notes: "",
    subject_id: "",
  });

  const loadData = useCallback(async () => {
    try {
      const [subjRes, asRes, examRes] = await Promise.all([
        apiFetch("/school/subjects?include_archived=true"),  // MRK-75: archiv jen v sekci Předměty
        apiFetch("/school/assignments"),
        apiFetch("/school/exams"),
      ]);
      if (!subjRes.ok || !asRes.ok || !examRes.ok) {
        throw new Error("Failed to load school data");
      }
      const subj = (await subjRes.json()) as Subject[];
      const asgns = (await asRes.json()) as Assignment[];
      const exs = (await examRes.json()) as Exam[];
      setSubjects(subj);
      setAssignments(asgns);
      setExams(exs);
      // nepovinné: vypnutý Kalendář nebo chyba = Termíny jen z ručních záznamů
      apiFetch("/school/moodle-deadlines")
        .then((r) => (r.ok ? r.json() : null))
        .then((body) => setMoodle(moodleDeadlines(body)))
        .catch(() => setMoodle([]));
      apiFetch("/school/exam-prep")
        .then((r) => (r.ok ? r.json() : {}))
        .then((body: PrepSummaries) => setPrepSummaries(body && typeof body === "object" ? body : {}))
        .catch(() => setPrepSummaries({}));

      const offered = offeredSubjects(subj);
      const keep = (id: string) => (offered.some((s) => String(s.id) === id) ? id : offered[0] ? String(offered[0].id) : "");
      setAssignmentDraft((p) => ({ ...p, subject_id: keep(p.subject_id) }));
      setExamDraft((p) => ({ ...p, subject_id: keep(p.subject_id) }));

      setError(null);
      setLoadState("ready");
    } catch {
      setError("Nepodařilo se načíst školní data z backendu.");
      setLoadState((s) => (s === "ready" ? s : "error"));
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void loadData().catch(() => {});
    });
  }, [loadData]);

  async function retryLoad() {
    setRetrying(true);
    try {
      await loadData();
    } finally {
      setRetrying(false);
    }
  }

  function toggleForm(kind: "subject" | "assignment" | "exam") {
    setFormError(null);
    setFormKind((k) => (k === kind ? null : kind));
  }

  function closeForm() {
    setFormError(null);
    setFormKind(null);
  }

  async function handleSubjectSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!subjectDraft.name.trim()) {
      setFormError("Vyplň název předmětu.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setFormError(null);
    try {
      const body = {
        name: subjectDraft.name.trim(),
        code: subjectDraft.code.trim(),
        semester: subjectDraft.semester.trim(),
        credits: subjectDraft.credits === "" ? 0 : Number(subjectDraft.credits),
        active: subjectDraft.active,
      };
      const res = await apiFetch("/school/subject", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error("Failed to save subject");

      setFormKind(null);
      setSubjectDraft({
        name: "",
        code: "",
        semester: "",
        credits: "",
        active: true,
      });
      await loadData();
    } catch (err) {
      console.error(err);
      setError("Nepodařilo se uložit předmět.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAssignmentSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!assignmentDraft.title.trim() || !assignmentDraft.subject_id) {
      setFormError("Vyplň název úkolu a vyber předmět.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setFormError(null);
    try {
      const body = {
        title: assignmentDraft.title.trim(),
        description: assignmentDraft.description.trim(),
        due_date:
          assignmentDraft.due_date === "" ? null : assignmentDraft.due_date,
        priority: assignmentDraft.priority,
        status: assignmentDraft.status,
        subject_id: Number(assignmentDraft.subject_id),
      };
      const res = await apiFetch("/school/assignment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error("Failed to save assignment");

      setFormKind(null);
      setAssignmentDraft({
        title: "",
        description: "",
        due_date: "",
        priority: "medium",
        status: "todo",
        subject_id: offeredSubjects(subjects)[0] ? String(offeredSubjects(subjects)[0].id) : "",
      });
      await loadData();
    } catch (err) {
      console.error(err);
      setError("Nepodařilo se uložit úkol.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleExamSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!examDraft.title.trim() || !examDraft.subject_id) {
      setFormError("Vyplň název zkoušky a vyber předmět.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setFormError(null);
    try {
      const body = {
        title: examDraft.title.trim(),
        exam_type: examDraft.exam_type,
        exam_date: examDraft.exam_date === "" ? null : examDraft.exam_date,
        status: examDraft.status,
        notes: examDraft.notes.trim(),
        subject_id: Number(examDraft.subject_id),
      };
      const res = await apiFetch("/school/exam", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error("Failed to save exam");

      setFormKind(null);
      setExamDraft({
        title: "",
        exam_type: "exam",
        exam_date: "",
        status: "upcoming",
        notes: "",
        subject_id: offeredSubjects(subjects)[0] ? String(offeredSubjects(subjects)[0].id) : "",
      });
      await loadData();
    } catch (err) {
      console.error(err);
      setError("Nepodařilo se uložit zkoušku.");
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmDeleteAssignment() {
    if (!deletingAssignment) return;
    const a = deletingAssignment;
    try {
      await rowExit.run(`a-${a.id}`, async () => {
        const res = await apiFetch(`/school/assignment/${a.id}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Failed to delete assignment");
        return true;
      }, loadData);
    } catch (err) {
      console.error(err);
      setError("Nepodařilo se smazat úkol.");
    } finally {
      setDeletingAssignment(null);
    }
  }

  async function confirmDeleteExam() {
    if (!deletingExam) return;
    const ex = deletingExam;
    try {
      await rowExit.run(`e-${ex.id}`, async () => {
        const res = await apiFetch(`/school/exam/${ex.id}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Failed to delete exam");
        return true;
      }, loadData);
    } catch (err) {
      console.error(err);
      setError("Nepodařilo se smazat zkoušku.");
    } finally {
      setDeletingExam(null);
    }
  }

  /** Po úspěšném přechodu: obnovit data, zvýraznit řádek v nové sekci a oznámit to (i čtečce). */
  async function afterTransition(key: string, text: string) {
    await loadData();
    setHighlightKey(key);
    setNotice((n) => ({ text, signal: (n?.signal ?? 0) + 1 }));
  }

  async function schoolAction(path: string, body?: object): Promise<"ok" | "stale" | "error"> {
    const res = await apiFetch(path, body ? jsonBody("POST", body) : { method: "POST" });
    if (res.ok) return "ok";
    return res.status === 409 || res.status === 404 ? "stale" : "error";
  }

  async function confirmCompleteAssignment() {
    const a = completingAssignment;
    if (!a) return;
    try {
      // MRK-126: řádek z otevřených plynule odejde (do sbalené skupiny Hotové), fokus na souseda
      let stale = false;
      await rowExit.run(`a-${a.id}`, async () => {
        const r = await schoolAction(`/school/assignment/${a.id}/complete`);
        if (r === "error") throw new Error("complete failed");
        stale = r === "stale";
        return !stale;
      }, () => afterTransition(`a-${a.id}`, `Úkol „${a.title}“ je splněný – najdeš ho v Hotové a uzavřené.`));
      if (stale) await loadData();
    } catch (err) {
      console.error(err);
      setError("Úkol se nepodařilo označit jako splněný.");
    } finally {
      setCompletingAssignment(null);
    }
  }

  function updateClose(patch: Partial<ExamCloseDraft>) {
    setCloseDraft((d) => ({ ...d, ...patch }));
    setCloseError(null);
  }

  function openCloseExam(e: Exam) {
    setCloseDraft(emptyCloseDraft());
    setCloseError(null);
    setClosingExam(e);
  }

  async function confirmCloseExam() {
    const e = closingExam;
    if (!e) return;
    const parsed = examCloseBody(closeDraft);
    if (!parsed.ok) {
      setCloseError(parsed.error);
      return;
    }
    try {
      let result: "ok" | "stale" | "error" = "error";
      await rowExit.run(`e-${e.id}`, async () => {
        result = await schoolAction(`/school/exam/${e.id}/close`, parsed.body);
        if (result !== "error") setClosingExam(null);
        return result === "ok";
      }, () => afterTransition(`e-${e.id}`, `Zkouška „${e.title}“ je uzavřená.`));
      if (result === "error") setCloseError("Zkoušku se nepodařilo uzavřít.");
      else if (result === "stale") await loadData();
    } catch (err) {
      console.error(err);
      setCloseError("Zkoušku se nepodařilo uzavřít.");
    }
  }

  async function reopen(kind: "assignment" | "exam", id: number, title: string) {
    const key = `${kind === "assignment" ? "a" : "e"}-${id}`;
    setReopening(key);
    try {
      const r = await schoolAction(`/school/${kind}/${id}/reopen`);
      if (r === "error") throw new Error("reopen failed");
      if (r === "stale") await loadData();
      else await afterTransition(key, `${kind === "assignment" ? "Úkol" : "Zkouška"} „${title}“ je znovu otevřen${kind === "assignment" ? "ý" : "á"}.`);
    } catch (err) {
      console.error(err);
      setError("Položku se nepodařilo znovu otevřít.");
    } finally {
      setReopening(null);
    }
  }

  const activeSubjects = subjects.filter((s) => s.active).length;
  const openAssignmentList = assignments.filter((a) =>
    ["todo", "in_progress"].includes(a.status.toLowerCase()),
  );
  const openAssignments = openAssignmentList.length;
  const overdueAssignments = openAssignmentList.filter((a) => {
    const d = daysUntil(a.due_date);
    return d !== null && d < 0;
  }).length;
  const upcomingExams = exams.filter((e) =>
    ["upcoming"].includes(e.status.toLowerCase()),
  ).length;

  const toAgenda = (closed: boolean): AgendaItem[] => [
    ...assignments
      .filter((a) => isDoneStatus(a.status) === closed)
      .map((a): AgendaItem => ({ kind: "assignment", key: `a-${a.id}`, date: a.due_date, item: a })),
    ...exams
      .filter((e) => isExamClosed(e.status) === closed)
      .map((e): AgendaItem => ({ kind: "exam", key: `e-${e.id}`, date: e.exam_date, item: e })),
    ...(closed ? [] : moodle.map((m): AgendaItem => ({ kind: "moodle", key: `m-${m.key}`, date: m.date, item: m }))),
  ];
  const openAgendaAll = sortByDate(toAgenda(false).filter((x) => matchesAgenda(x, agendaFilter)), (x) => x.date,
                                   agendaFilter.sort === "latest");
  // MRK-123: po termínu víc než STALE_DAYS dní → sbalená skupina (červená má znamenat „teď“, ne „někdy dřív“)
  const isStale = (entry: AgendaItem) => {
    const d = daysUntil(entry.date);
    return d !== null && d < -STALE_DAYS;
  };
  const openAgenda = openAgendaAll.filter((x) => !isStale(x));
  const staleAgenda = openAgendaAll.filter(isStale);
  const closedAgenda = sortByDate(toAgenda(true).filter((x) => matchesAgenda(x, agendaFilter)), (x) => x.date, true);
  const filtered = isFiltered(agendaFilter);

  function renderAgendaRow(entry: AgendaItem, idx: number) {
    const stagger = staggerStyle(Math.min(idx, MAX_STAGGER));
    if (entry.kind === "moodle") {
      const m = entry.item;
      return (
        <EntityRow
          key={entry.key}
          rowKey={entry.key}
          searchTarget={`moodle-${m.key}`}
          style={stagger}
          className="motion-card"
          badges={
            <>
              <DeadlineBadge date={m.date} kind="exam" closed={false} />
              <StatusBadge tone="info">Moodle</StatusBadge>
            </>
          }
          title={m.title}
          meta={`${m.subject_name} · ${formatDate(m.date)}${m.time ? ` ${m.time}` : ""}`}
          actions={
            <ButtonLink href={m.href} size="sm" variant="ghost">
              V Kalendáři<span className="sr-only">: {m.title}</span>
            </ButtonLink>
          }
        />
      );
    }
    if (entry.kind === "assignment") {
      const a = entry.item;
      const done = isDoneStatus(a.status);
      const days = daysUntil(a.due_date);
      // červený rám a pulz jen u čerstvě propadlých (≤ STALE_DAYS), starší jsou ve sbalené skupině jen s odznakem
      const overdue = deadlineMeta(days, "assignment", done).overdue && (days === null || days >= -STALE_DAYS);
      const status = assignmentStatusMeta(a.status);
      const priority = priorityTone(a.priority);
      return (
        <EntityRow
          key={entry.key}
          rowKey={entry.key}
          exiting={rowExit.exiting.has(entry.key)}
          searchTarget={`assignment-${a.id}`}
          style={stagger}
          className={cx("motion-card motion-done-transition", done && "motion-done", overdue && "motion-attention", highlightKey === entry.key && "motion-highlight-row")}
          tone={overdue ? "danger" : "neutral"}
          muted={done}
          badges={
            <>
              <DeadlineBadge date={a.due_date} kind="assignment" closed={done} />
              <StatusBadge tone="neutral">Úkol</StatusBadge>
              <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
              <StatusBadge tone={done ? "neutral" : priority.tone}>Priorita: {priority.label.toLowerCase()}</StatusBadge>
            </>
          }
          title={a.title}
          meta={
            <>
              {a.subject_name || "—"}
              {a.due_date ? ` · termín ${formatDate(a.due_date)}` : ""}
              {done && a.completed_at ? ` · splněno ${formatDate(a.completed_at)}` : ""}
            </>
          }
          actions={
            <>
              {done ? (
                <Button size="sm" variant="secondary" onClick={() => void reopen("assignment", a.id, a.title)} busy={reopening === entry.key} busyLabel="Otevírám…" aria-label={`Znovu otevřít úkol ${a.title}`}>
                  Znovu otevřít
                </Button>
              ) : (
                <Button size="sm" variant="success" onClick={() => setCompletingAssignment(a)} aria-label={`Splnit úkol ${a.title}`}>
                  Splnit
                </Button>
              )}
              <ActionMenu
                icon="more"
                variant="ghost"
                ariaLabel={`Další akce: ${a.title}`}
                items={[{ label: "Smazat", ariaLabel: `Smazat úkol ${a.title}`, tone: "danger", onSelect: () => setDeletingAssignment(a) }]}
              />
            </>
          }
        >
          {a.description ? <p className="mt-1 max-w-prose whitespace-pre-wrap break-words text-sm text-ink-2">{a.description}</p> : null}
        </EntityRow>
      );
    }
    const e = entry.item;
    const closed = isExamClosed(e.status);
    const status = examStatusMeta(e.status);
    const prep = prepSummaries[String(e.id)];
    const canPrep = !closed && Boolean(e.exam_date);
    const showPrep = canPrep && prepOpen.includes(e.id);
    return (
      <EntityRow
        key={entry.key}
        rowKey={entry.key}
        exiting={rowExit.exiting.has(entry.key)}
        searchTarget={`exam-${e.id}`}
        style={stagger}
        className={cx("motion-card motion-done-transition", closed && "motion-done", highlightKey === entry.key && "motion-highlight-row")}
        muted={closed}
        badges={
          <>
            <DeadlineBadge date={e.exam_date} kind="exam" closed={closed} />
            <StatusBadge tone="neutral">{examTypeLabel(e.exam_type)}</StatusBadge>
            <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            {prep && prep.state !== "none" ? <StatusBadge tone={prepTone(prep.state)}>{prep.label}</StatusBadge> : null}
          </>
        }
        title={e.title}
        meta={
          <>
            {e.subject_name || "—"}
            {e.exam_date ? ` · ${formatDate(e.exam_date)}` : ""}
            {closed && examResultLabel(e.result_type, e.result_value) ? (
              <span className="font-medium text-ink"> · {examResultLabel(e.result_type, e.result_value)}</span>
            ) : null}
          </>
        }
        actions={
          <>
            {closed ? (
              <Button size="sm" variant="secondary" onClick={() => void reopen("exam", e.id, e.title)} busy={reopening === entry.key} busyLabel="Otevírám…" aria-label={`Znovu otevřít zkoušku ${e.title}`}>
                Znovu otevřít
              </Button>
            ) : (
              <Button size="sm" variant="success" onClick={() => openCloseExam(e)} aria-label={`Uzavřít zkoušku ${e.title}`}>
                Uzavřít
              </Button>
            )}
            {canPrep ? (
              <Button
                size="sm"
                variant="secondary"
                aria-expanded={showPrep}
                aria-label={`Příprava na zkoušku ${e.title}`}
                onClick={() => setPrepOpen((prev) => (prev.includes(e.id) ? prev.filter((x) => x !== e.id) : [...prev, e.id]))}
              >
                Příprava
              </Button>
            ) : null}
            <ActionMenu
              icon="more"
              variant="ghost"
              ariaLabel={`Další akce: ${e.title}`}
              items={[{ label: "Smazat", ariaLabel: `Smazat zkoušku ${e.title}`, tone: "danger", onSelect: () => setDeletingExam(e) }]}
            />
          </>
        }
      >
        {e.notes ? <p className="mt-1 max-w-prose whitespace-pre-wrap break-words text-sm text-ink-2">{e.notes}</p> : null}
        {showPrep ? <ExamPrepPanel examId={e.id} onStatus={onPrepStatus} /> : null}
      </EntityRow>
    );
  }

  const formActions = (label: string) => (
    <>
      {formError ? (
        <p role="alert" className="text-sm text-danger">
          {formError}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" busy={submitting} busyLabel="Ukládám…">
          {label}
        </Button>
        <Button variant="ghost" onClick={closeForm}>
          Zrušit
        </Button>
      </div>
    </>
  );

  const subjectOptions = offeredSubjects(subjects).map((s) => (
    <option key={s.id} value={String(s.id)}>
      {s.name}
    </option>
  ));
  const subjectHint = offeredSubjects(subjects).length === 0 ? "Nejdřív přidej (nebo obnov) předmět." : undefined;

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · škola</HudLabel>}
        title="Škola"
        subtitle="Termíny úkolů a zkoušek, předměty a jejich stav."
        actions={<ButtonLink href="/school/materials" variant="secondary">Studijní materiály</ButtonLink>}
      />

      {loadState === "loading" ? (
        <LoadingState lines={5} label="Načítám školní data…" />
      ) : loadState === "error" ? (
        <ErrorState message={error ?? "Nepodařilo se načíst školní data z backendu."} onRetry={() => void retryLoad()} retrying={retrying} />
      ) : (
        <>
          {error ? <ErrorState message={error} /> : null}

          <StatGrid cols={3}>
            <MetricCard
              label="Otevřené úkoly"
              value={openAssignments}
              hint={overdueAssignments > 0 ? undefined : "nic po termínu"}
              trend={overdueAssignments > 0 ? `${overdueAssignments} po termínu` : undefined}
              trendTone="danger"
            />
            <MetricCard label="Nadcházející zkoušky" value={upcomingExams} />
            <MetricCard label="Aktivní předměty" value={activeSubjects} className="col-span-2 md:col-span-1" />
          </StatGrid>

          {/* ===== TERMÍNY ===== */}
          <PageSection
            labelledBy="school-deadlines"
            title="Termíny"
            description="Otevřené úkoly a zkoušky seřazené podle data."
            actions={
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-expanded={formKind === "assignment"}
                  aria-controls={FORM_IDS.assignment}
                  onClick={() => toggleForm("assignment")}
                >
                  Přidat úkol
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-expanded={formKind === "exam"}
                  aria-controls={FORM_IDS.exam}
                  onClick={() => toggleForm("exam")}
                >
                  Přidat zkoušku
                </Button>
              </>
            }
          >
            {formKind === "assignment" && (
              <Card as="div" id={FORM_IDS.assignment}>
                <CardHeader as="h3" title="Nový úkol" />
                <form onSubmit={handleAssignmentSubmit} className="space-y-4">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <FormField label="Název *" className="md:col-span-2">
                      {(p) => (
                        <input
                          {...p}
                          type="text"
                          value={assignmentDraft.title}
                          onChange={(e) => setAssignmentDraft((d) => ({ ...d, title: e.target.value }))}
                          className={fieldClass}
                          placeholder="např. Naučit se kapitolu 3"
                        />
                      )}
                    </FormField>
                    <FormField label="Popis" hint="Nepovinné" className="md:col-span-2">
                      {(p) => (
                        <textarea
                          {...p}
                          value={assignmentDraft.description}
                          onChange={(e) => setAssignmentDraft((d) => ({ ...d, description: e.target.value }))}
                          className={cx(fieldClass, "resize-none")}
                          rows={2}
                        />
                      )}
                    </FormField>
                    <FormField label="Předmět *" hint={subjectHint}>
                      {(p) => (
                        <select
                          {...p}
                          value={assignmentDraft.subject_id}
                          onChange={(e) => setAssignmentDraft((d) => ({ ...d, subject_id: e.target.value }))}
                          className={fieldClass}
                        >
                          {subjectOptions}
                        </select>
                      )}
                    </FormField>
                    <FormField label="Termín">
                      {(p) => (
                        <input
                          {...p}
                          type="date"
                          value={assignmentDraft.due_date}
                          onChange={(e) => setAssignmentDraft((d) => ({ ...d, due_date: e.target.value }))}
                          className={fieldClass}
                        />
                      )}
                    </FormField>
                    <FormField label="Priorita">
                      {(p) => (
                        <select
                          {...p}
                          value={assignmentDraft.priority}
                          onChange={(e) => setAssignmentDraft((d) => ({ ...d, priority: e.target.value }))}
                          className={fieldClass}
                        >
                          {PRIORITIES.map((v) => (
                            <option key={v} value={v}>
                              {priorityTone(v).label}
                            </option>
                          ))}
                        </select>
                      )}
                    </FormField>
                    <FormField label="Stav">
                      {(p) => (
                        <select
                          {...p}
                          value={assignmentDraft.status}
                          onChange={(e) => setAssignmentDraft((d) => ({ ...d, status: e.target.value }))}
                          className={fieldClass}
                        >
                          {ASSIGNMENT_STATUSES.map((v) => (
                            <option key={v} value={v}>
                              {assignmentStatusMeta(v).label}
                            </option>
                          ))}
                        </select>
                      )}
                    </FormField>
                  </div>
                  {formActions("Uložit úkol")}
                </form>
              </Card>
            )}

            {formKind === "exam" && (
              <Card as="div" id={FORM_IDS.exam}>
                <CardHeader as="h3" title="Nová zkouška" />
                <form onSubmit={handleExamSubmit} className="space-y-4">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <FormField label="Název *" className="md:col-span-2">
                      {(p) => (
                        <input
                          {...p}
                          type="text"
                          value={examDraft.title}
                          onChange={(e) => setExamDraft((d) => ({ ...d, title: e.target.value }))}
                          className={fieldClass}
                          placeholder="např. Zkouška z práva"
                        />
                      )}
                    </FormField>
                    <FormField label="Předmět *" hint={subjectHint}>
                      {(p) => (
                        <select
                          {...p}
                          value={examDraft.subject_id}
                          onChange={(e) => setExamDraft((d) => ({ ...d, subject_id: e.target.value }))}
                          className={fieldClass}
                        >
                          {subjectOptions}
                        </select>
                      )}
                    </FormField>
                    <FormField label="Datum">
                      {(p) => (
                        <input
                          {...p}
                          type="date"
                          value={examDraft.exam_date}
                          onChange={(e) => setExamDraft((d) => ({ ...d, exam_date: e.target.value }))}
                          className={fieldClass}
                        />
                      )}
                    </FormField>
                    <FormField label="Typ">
                      {(p) => (
                        <select
                          {...p}
                          value={examDraft.exam_type}
                          onChange={(e) => setExamDraft((d) => ({ ...d, exam_type: e.target.value }))}
                          className={fieldClass}
                        >
                          {EXAM_TYPES.map((v) => (
                            <option key={v} value={v}>
                              {examTypeLabel(v)}
                            </option>
                          ))}
                        </select>
                      )}
                    </FormField>
                    <FormField label="Stav">
                      {(p) => (
                        <select
                          {...p}
                          value={examDraft.status}
                          onChange={(e) => setExamDraft((d) => ({ ...d, status: e.target.value }))}
                          className={fieldClass}
                        >
                          {EXAM_STATUSES.map((v) => (
                            <option key={v} value={v}>
                              {examStatusMeta(v).label}
                            </option>
                          ))}
                        </select>
                      )}
                    </FormField>
                    <FormField label="Poznámky" hint="Témata, místo, pomůcky…" className="md:col-span-2">
                      {(p) => (
                        <textarea
                          {...p}
                          value={examDraft.notes}
                          onChange={(e) => setExamDraft((d) => ({ ...d, notes: e.target.value }))}
                          className={cx(fieldClass, "resize-none")}
                          rows={2}
                        />
                      )}
                    </FormField>
                  </div>
                  {formActions("Uložit zkoušku")}
                </form>
              </Card>
            )}

            {notice ? (
              <p role="status" data-testid="school-notice" className="flex items-center gap-2 rounded-[var(--radius-control)] border border-success/40 bg-success/5 px-3 py-2 text-sm text-ink">
                <SuccessPulse signal={notice.signal} className="min-w-0 flex-1">
                  {notice.text}
                </SuccessPulse>
                <Button size="sm" variant="ghost" onClick={() => setNotice(null)} aria-label="Zavřít oznámení">
                  ×
                </Button>
              </p>
            ) : null}

            {/* MRK-272: filtr a řazení termínů (stav v URL) */}
            <div className="flex flex-wrap items-end gap-2" role="group" aria-label="Filtr termínů" data-school-filter>
              <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-muted">
                Druh
                <select className={cx(fieldClass, "min-h-11")} value={agendaFilter.kind}
                        onChange={(ev) => setAgendaFilter({ kind: ev.target.value })}>
                  {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-muted">
                Předmět
                <select className={cx(fieldClass, "min-h-11 max-w-[14rem]")} value={agendaFilter.subject ?? ""}
                        onChange={(ev) => setAgendaFilter({ subject: ev.target.value || null })}>
                  <option value="">Všechny</option>
                  {[...subjects].sort((a, b) => a.name.localeCompare(b.name, "cs")).map((x) => (
                    <option key={x.id} value={x.id}>{x.name}</option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-muted">
                Řazení
                <select className={cx(fieldClass, "min-h-11")} value={agendaFilter.sort}
                        onChange={(ev) => setAgendaFilter({ sort: ev.target.value })}>
                  {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              {filtered ? (
                <Button size="sm" variant="ghost" className="min-h-11" onClick={() => setAgendaFilter({ kind: null, subject: null })}>
                  Zrušit filtr
                </Button>
              ) : null}
            </div>

            {openAgenda.length > 0 ? (
              <EntityList label="Otevřené úkoly a zkoušky">{openAgenda.map(renderAgendaRow)}</EntityList>
            ) : staleAgenda.length === 0 ? (
              <EmptyState compact>
                {filtered
                  ? "Výběru neodpovídá žádný otevřený termín."
                  : assignments.length === 0 && exams.length === 0
                  ? "Zatím žádné úkoly ani zkoušky."
                  : "Žádné otevřené úkoly ani zkoušky."}
              </EmptyState>
            ) : null}
            {staleAgenda.length > 0 ? (
              <CollapsibleGroup id="school-stale" label={`Starší po termínu (${staleAgenda.length})`} hint={`Po termínu víc než ${STALE_DAYS} dní`}>
                <EntityList label="Starší po termínu">{staleAgenda.map(renderAgendaRow)}</EntityList>
              </CollapsibleGroup>
            ) : null}
          </PageSection>

          {/* ===== HOTOVÉ A UZAVŘENÉ ===== */}
          {closedAgenda.length > 0 && (
            <PageSection
              labelledBy="school-closed"
              title="Hotové a uzavřené"
              description="Dokončené úkoly a zkoušky s výsledkem, nejnovější nahoře."
            >
              <CollapsibleGroup id="school-closed-list" label={`Zobrazit (${closedAgenda.length})`}>
                <EntityList label="Hotové úkoly a uzavřené zkoušky">{closedAgenda.map(renderAgendaRow)}</EntityList>
              </CollapsibleGroup>
            </PageSection>
          )}

          {/* ===== ROZVRH (MRK-41) – data jsou opakované události Kalendáře, bez Kalendáře se sekce neukáže ===== */}
          {access.allows("calendar", "nav") ? (
            <PageSection
              labelledBy="school-timetable"
              title="Rozvrh"
              description="Týdenní hodiny zadané jednou za semestr. Objeví se v Kalendáři, na denní ose i v Dnes."
            >
              <Timetable subjects={offeredSubjects(subjects).map((s) => ({ id: s.id, name: s.name }))} />
            </PageSection>
          ) : null}

          {/* ===== ZÁPOČTY A DOCHÁZKA (MRK-86) ===== */}
          <PageSection
            labelledBy="school-progress"
            title="Zápočty a docházka"
            description="Stav zápočtu, výsledky zkoušek a docházka po týdnech. Byl / Nebyl jedním klepnutím, druhé klepnutí zápis zruší."
          >
            <ProgressPanel reloadKey={subjects} />
          </PageSection>

          {/* ===== PŘEDMĚTY ===== */}
          <PageSection
            labelledBy="school-subjects"
            title="Předměty"
            actions={
              <Button
                size="sm"
                variant="secondary"
                aria-expanded={formKind === "subject"}
                aria-controls={FORM_IDS.subject}
                onClick={() => toggleForm("subject")}
              >
                Přidat předmět
              </Button>
            }
          >
            {formKind === "subject" && (
              <Card as="div" id={FORM_IDS.subject}>
                <CardHeader as="h3" title="Nový předmět" />
                <form onSubmit={handleSubjectSubmit} className="space-y-4">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <FormField label="Název *">
                      {(p) => (
                        <input
                          {...p}
                          type="text"
                          value={subjectDraft.name}
                          onChange={(e) => setSubjectDraft((d) => ({ ...d, name: e.target.value }))}
                          className={fieldClass}
                          placeholder="např. English in IT"
                        />
                      )}
                    </FormField>
                    <FormField label="Kód" hint="Nepovinné">
                      {(p) => (
                        <input
                          {...p}
                          type="text"
                          value={subjectDraft.code}
                          onChange={(e) => setSubjectDraft((d) => ({ ...d, code: e.target.value }))}
                          className={fieldClass}
                        />
                      )}
                    </FormField>
                    <FormField label="Semestr">
                      {(p) => (
                        <input
                          {...p}
                          type="text"
                          value={subjectDraft.semester}
                          onChange={(e) => setSubjectDraft((d) => ({ ...d, semester: e.target.value }))}
                          className={fieldClass}
                          placeholder="např. LS 2026/27"
                        />
                      )}
                    </FormField>
                    <FormField label="Kredity">
                      {(p) => (
                        <input
                          {...p}
                          type="number"
                          min="0"
                          inputMode="numeric"
                          value={subjectDraft.credits}
                          onChange={(e) => setSubjectDraft((d) => ({ ...d, credits: e.target.value }))}
                          className={fieldClass}
                          placeholder="0"
                        />
                      )}
                    </FormField>
                    <label className="flex min-h-10 cursor-pointer select-none items-center gap-2 text-sm text-ink-2 md:col-span-2">
                      <input
                        type="checkbox"
                        checked={subjectDraft.active}
                        onChange={(e) => setSubjectDraft((d) => ({ ...d, active: e.target.checked }))}
                        className="h-4 w-4 accent-[var(--color-accent)]"
                      />
                      Aktivní předmět
                    </label>
                  </div>
                  {formActions("Uložit předmět")}
                </form>
              </Card>
            )}

            <SubjectList subjects={subjects} onChanged={loadData} />
          </PageSection>
        </>
      )}

      <ConfirmDialog
        open={completingAssignment != null}
        title={`Splnit úkol ${completingAssignment?.title ?? ""}?`}
        message="Úkol se přesune do Hotové a uzavřené. Záznam zůstane a půjde znovu otevřít."
        confirmLabel="Splnit"
        busyLabel="Ukládám…"
        danger={false}
        onConfirm={confirmCompleteAssignment}
        onCancel={() => setCompletingAssignment(null)}
      />

      <ConfirmDialog
        open={closingExam != null}
        title={`Uzavřít zkoušku ${closingExam?.title ?? ""}?`}
        message={
          <div className="space-y-3 text-left" data-testid="exam-close-form">
            <p>Zkouška se přesune do Hotové a uzavřené. Výsledek je nepovinný.</p>
            <FormField label="Výsledek zkoušky">
              {(p) => (
                <select {...p} value={closeDraft.outcome} onChange={(ev) => updateClose({ outcome: ev.target.value })} className={fieldClass}>
                  {EXAM_OUTCOMES.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="Hodnocení">
                {(p) => (
                  <select {...p} value={closeDraft.result_type} onChange={(ev) => updateClose({ result_type: ev.target.value })} className={fieldClass}>
                    {RESULT_TYPES.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                )}
              </FormField>
              {closeDraft.result_type && closeDraft.result_type !== "pass_fail" ? (
                <FormField label="Hodnota">
                  {(p) => (
                    <input
                      {...p}
                      value={closeDraft.result_value}
                      onChange={(ev) => updateClose({ result_value: ev.target.value })}
                      className={fieldClass}
                      placeholder={RESULT_TYPES.find((o) => o.value === closeDraft.result_type)?.placeholder}
                      maxLength={20}
                    />
                  )}
                </FormField>
              ) : null}
            </div>
            {closeError ? (
              <p role="alert" className="text-sm text-danger">
                {closeError}
              </p>
            ) : null}
          </div>
        }
        confirmLabel="Uzavřít"
        busyLabel="Ukládám…"
        danger={false}
        onConfirm={confirmCloseExam}
        onCancel={() => setClosingExam(null)}
      />

      <ConfirmDialog
        open={deletingAssignment != null}
        title={`Smazat úkol ${deletingAssignment?.title ?? ""}?`}
        message="Tato akce je nevratná. Úkol bude odstraněn ze Standa Hubu."
        confirmLabel="Smazat úkol"
        busyLabel="Mažu…"
        onConfirm={confirmDeleteAssignment}
        onCancel={() => setDeletingAssignment(null)}
      />

      <ConfirmDialog
        open={deletingExam != null}
        title={`Smazat zkoušku ${deletingExam?.title ?? ""}?`}
        message="Tato akce je nevratná. Zkouška bude odstraněna ze Standa Hubu."
        confirmLabel="Smazat zkoušku"
        busyLabel="Mažu…"
        onConfirm={confirmDeleteExam}
        onCancel={() => setDeletingExam(null)}
      />
      <AskJarvis surface="school" />
    </ContentContainer>
  );
}
