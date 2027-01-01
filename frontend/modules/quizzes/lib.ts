/** Procvičovací testy (MRK-239) – typy a čisté pomocné funkce stránky. Skóre počítá backend, tady jen zobrazení. */

export type QuestionKind = "open" | "choice";

export interface Question {
  id: number;
  kind: QuestionKind;
  prompt: string;
  answer: string;
  choices: string[] | null;
  correct_choice: number | null;
  subject_id: number | null;
  subject_name: string | null;
  topic: string | null;
  material_id: number | null;
  material_title: string | null;
  source_note: string | null;
  revision: number;
  active: boolean;
  answered: number;
  correct: number;
  last_correct: boolean | null;
}

export interface AttemptSummary {
  id: number;
  status: "in_progress" | "finished";
  subject_id: number | null;
  subject_name: string | null;
  topic: string | null;
  question_count: number;
  correct_count: number | null;
  score_pct: number | null;
  started_at: string;
  finished_at: string | null;
}

export interface AttemptItem {
  id: number;
  question_id: number | null;
  question_revision: number;
  position: number;
  kind: QuestionKind;
  prompt: string;
  answer: string;
  choices: string[] | null;
  correct_choice: number | null;
  topic: string | null;
  material_id: number | null;
  material_title: string | null;
  source_note: string | null;
  given_choice: number | null;
  given_text: string | null;
  is_correct: boolean | null;
}

export interface AttemptDetail extends AttemptSummary {
  items: AttemptItem[];
}

export interface TopicStat {
  topic: string | null;
  label: string;
  answered: number;
  correct: number;
  questions: number;
  recent_correct: number;
  recent_pct: number;
  weak: boolean;
}

export interface QuizzesPayload {
  questions: Question[];
  archived_questions: Question[];
  attempts: AttemptSummary[];
  topics: TopicStat[];
  to_review: number[];
  subjects: { id: number; name: string }[];
  materials: { id: number; title: string }[];
}

export interface QuestionForm {
  kind: QuestionKind;
  prompt: string;
  answer: string;
  choicesText: string;
  correct: string;
  subjectId: string;
  topic: string;
  materialId: string;
  sourceNote: string;
}

export const emptyQuestionForm = (): QuestionForm => ({
  kind: "open", prompt: "", answer: "", choicesText: "", correct: "0", subjectId: "", topic: "", materialId: "", sourceNote: "",
});

export function questionForm(q: Question): QuestionForm {
  return {
    kind: q.kind, prompt: q.prompt, answer: q.kind === "choice" && q.choices && q.answer === q.choices[q.correct_choice ?? 0] ? "" : q.answer,
    choicesText: (q.choices ?? []).join("\n"), correct: String(q.correct_choice ?? 0),
    subjectId: q.subject_id ? String(q.subject_id) : "", topic: q.topic ?? "",
    materialId: q.material_id ? String(q.material_id) : "", sourceNote: q.source_note ?? "",
  };
}

/** Možnosti z textového pole – jedna na řádek, prázdné řádky pryč. */
export function parseChoices(text: string): string[] {
  return text.split("\n").map((s) => s.trim()).filter(Boolean);
}

export function questionBody(f: QuestionForm) {
  const choice = f.kind === "choice";
  return {
    kind: f.kind,
    prompt: f.prompt,
    answer: f.answer.trim() || null,
    choices: choice ? parseChoices(f.choicesText) : null,
    correct_choice: choice ? Number(f.correct) : null,
    subject_id: f.subjectId ? Number(f.subjectId) : null,
    topic: f.topic || null,
    material_id: f.materialId ? Number(f.materialId) : null,
    source_note: f.sourceNote || null,
  };
}

/** Rozpracovaná odpověď v běžícím testu (drží jen klient, na server jde najednou při vyhodnocení). */
export interface Draft {
  choice?: number;
  text?: string;
  revealed?: boolean;
  selfCorrect?: boolean;
}

export function isAnswered(item: AttemptItem, d: Draft | undefined): boolean {
  if (!d) return false;
  return item.kind === "choice" ? d.choice !== undefined : d.selfCorrect !== undefined;
}

export function finishBody(items: AttemptItem[], drafts: Record<number, Draft>) {
  return {
    answers: items.filter((i) => drafts[i.id]).map((i) => {
      const d = drafts[i.id];
      return i.kind === "choice"
        ? { item_id: i.id, choice: d.choice ?? null }
        : { item_id: i.id, text: d.text ?? null, self_correct: d.selfCorrect ?? null };
    }),
  };
}

export function questionsLabel(n: number): string {
  return `${n} ${n === 1 ? "otázka" : n >= 2 && n <= 4 ? "otázky" : "otázek"}`;
}

export function scoreLabel(a: Pick<AttemptSummary, "status" | "correct_count" | "question_count" | "score_pct">): string {
  if (a.status !== "finished") return "nedokončený";
  return `${a.correct_count}/${a.question_count} · ${a.score_pct} %`;
}

export function scoreTone(pct: number | null): "success" | "warning" | "danger" | "neutral" {
  if (pct === null) return "neutral";
  return pct >= 80 ? "success" : pct >= 50 ? "warning" : "danger";
}

export function sourceLabel(x: { material_title: string | null; source_note: string | null }): string {
  return [x.material_title, x.source_note].filter(Boolean).join(" · ");
}

export function questionMeta(q: Question): string {
  const stat = q.answered ? `${q.correct}/${q.answered} správně` : "zatím neřešeno";
  return [q.kind === "choice" ? "výběr" : "otevřená", q.subject_name, q.topic, stat].filter(Boolean).join(" · ");
}

/** Témata z otázek pro filtr testu (bez duplicit, abecedně). */
export function topicOptions(questions: Question[]): string[] {
  const seen = new Map<string, string>();
  for (const q of questions) if (q.topic && !seen.has(q.topic.toLowerCase())) seen.set(q.topic.toLowerCase(), q.topic);
  return [...seen.values()].sort((a, b) => a.localeCompare(b, "cs"));
}
