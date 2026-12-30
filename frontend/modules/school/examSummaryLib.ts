// MRK-266: souhrn přípravy na zkoušku – typy a čisté funkce (GET /school/exam-prep/{id}/summary).
// Čísla počítá backend z existujících záznamů; tady jen popisky. Žádné odhady šance na úspěch.

export type SummaryMetric = { label: string; value: string };
export type SummarySource = {
  key: string;
  label: string;
  href: string;
  metrics: SummaryMetric[];
  untopiced: string | null;
  history: SummaryMetric[];
};
export type SummaryTopicEntry = { source: string; label: string; text: string; weak: boolean };
export type SummaryTopic = {
  topic: string;
  in_plan: boolean | null; // null = plán nemá témata (nic se neoznačuje jako „mimo plán“)
  matched: boolean;
  plan_text: string | null;
  entries: SummaryTopicEntry[];
};
export type ExamSummary = {
  exam: { id: number; title: string; exam_date: string | null; open: boolean; subject_id: number | null };
  days_left: number | null;
  days_left_label: string | null;
  plan: null | {
    state: string; label: string; blocks_done: number; blocks_total: number; behind: number;
    hours_needed: number; done_hours: number; remaining_hours: number; text: string;
  };
  sources: SummarySource[];
  topics: SummaryTopic[];
  unavailable: string[];
};

export const summaryPath = (examId: number) => `/school/exam-prep/${examId}/summary`;

const SOURCE_NAME: Record<string, string> = { flashcards: "Kartičky", quizzes: "Testy" };

/** Štítek tématu: v plánu bez kartiček i otázek / jen mimo plán / nic. */
export function topicFlag(t: SummaryTopic): { text: string; tone: "warning" | "neutral" } | null {
  if (t.in_plan && !t.matched) return { text: "Bez kartiček a otázek", tone: "warning" };
  if (t.in_plan === false) return { text: "Mimo témata plánu", tone: "neutral" };
  return null;
}

/** Proč něco chybí: vypnutý / rozbitý zdroj, nebo k předmětu nic není. */
export function summaryNotes(s: ExamSummary): string[] {
  const notes: string[] = [];
  if (s.unavailable.length) {
    notes.push(`Nedostupné: ${s.unavailable.map((k) => SOURCE_NAME[k] ?? k).join(", ")}.`);
  }
  if (!s.plan && !s.sources.length) notes.push("K předmětu zatím není plán přípravy, kartičky ani testy.");
  return notes;
}

/** Je co ukázat po tématech? (Jen témata, která něco mají nebo jsou v plánu.) */
export function hasTopics(s: ExamSummary): boolean {
  return s.topics.length > 0;
}
