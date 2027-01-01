/**
 * Čistá logika stránky Kartičky (MRK-238) – typy API, formuláře a texty. Plán opakování počítá backend
 * (deterministicky); tady se jen zobrazuje.
 */

export type Grade = "again" | "hard" | "good" | "easy";
export type CardState = "new" | "due" | "learning" | "mastered";

export type DeckSummary = {
  id: number;
  name: string;
  subject_id: number | null;
  subject_name: string | null;
  topic: string | null;
  active: boolean;
  total: number;
  due: number;
  new: number;
  mastered: number;
};

export type FlashcardsPayload = {
  date: string;
  decks: DeckSummary[];
  archived_decks: DeckSummary[];
  totals: { total: number; due: number; new: number; mastered: number };
  subjects: { id: number; name: string }[];
  materials: { id: number; title: string }[];
};

export type Card = {
  id: number;
  deck_id: number;
  front: string;
  back: string;
  topic: string | null;
  material_id: number | null;
  material_title: string | null;
  source_note: string | null;
  interval_days: number;
  repetitions: number;
  reviews_total: number;
  due_on: string;
  days_until: number;
  state: CardState;
  mastered: boolean;
  active: boolean;
};

export type TopicRow = { topic: string | null; label: string; total: number; due: number; new: number; mastered: number; mastered_pct: number };

export type DeckDetail = {
  date: string;
  deck: DeckSummary;
  cards: Card[];
  archived_cards: Card[];
  topics: TopicRow[];
};

export type SessionPayload = { date: string; deck_id: number; deck_name: string; cards: Card[] };

export const GRADE_OPTIONS: { value: Grade; label: string; hint: string; variant: "secondary" | "ghost" | "primary" }[] = [
  { value: "again", label: "Nevím", hint: "znovu dnes", variant: "ghost" },
  { value: "hard", label: "Těžké", hint: "o něco později", variant: "secondary" },
  { value: "good", label: "Vím", hint: "podle plánu", variant: "primary" },
  { value: "easy", label: "Snadné", hint: "výrazně později", variant: "secondary" },
];

export const STATE_META: Record<CardState, { label: string; tone: "neutral" | "warning" | "success" | "info" }> = {
  new: { label: "nová", tone: "info" },
  due: { label: "k opakování", tone: "warning" },
  learning: { label: "učím se", tone: "neutral" },
  mastered: { label: "zvládnutá", tone: "success" },
};

export function cardsLabel(n: number): string {
  return `${n} ${n === 1 ? "kartička" : n >= 2 && n <= 4 ? "kartičky" : "kartiček"}`;
}

export function daysLabel(days: number): string {
  if (days <= 0) return "dnes";
  if (days === 1) return "zítra";
  return `za ${days} ${days < 5 ? "dny" : "dní"}`;
}

export function deckMeta(d: DeckSummary): string {
  const parts = [cardsLabel(d.total)];
  if (d.subject_name) parts.push(d.subject_name);
  if (d.topic) parts.push(d.topic);
  parts.push(`zvládnuto ${d.mastered}/${d.total}`);
  return parts.join(" · ");
}

export function cardMeta(c: Card): string {
  const parts: string[] = [];
  if (c.topic) parts.push(c.topic);
  parts.push(c.state === "new" ? "zatím neopakovaná" : `další opakování ${daysLabel(c.days_until)}`);
  if (c.reviews_total) parts.push(`${c.reviews_total}× opakováno`);
  return parts.join(" · ");
}

export function sourceLabel(c: Pick<Card, "material_title" | "source_note">): string | null {
  const parts = [c.material_title, c.source_note].filter((p): p is string => Boolean(p && p.trim()));
  return parts.length ? parts.join(", ") : null;
}

export type DeckForm = { name: string; subjectId: string; topic: string };
export type CardForm = { front: string; back: string; topic: string; materialId: string; sourceNote: string };

export const emptyDeckForm = (): DeckForm => ({ name: "", subjectId: "", topic: "" });
export const emptyCardForm = (topic = ""): CardForm => ({ front: "", back: "", topic, materialId: "", sourceNote: "" });

export function deckForm(d: DeckSummary): DeckForm {
  return { name: d.name, subjectId: d.subject_id ? String(d.subject_id) : "", topic: d.topic ?? "" };
}

export function cardForm(c: Card): CardForm {
  return { front: c.front, back: c.back, topic: c.topic ?? "", materialId: c.material_id ? String(c.material_id) : "", sourceNote: c.source_note ?? "" };
}

const optId = (v: string) => (v.trim() ? Number(v) : null);
const optText = (v: string) => v.trim() || null;

export function deckBody(f: DeckForm): Record<string, unknown> {
  if (!f.name.trim()) throw new Error("Doplň název sady.");
  return { name: f.name.trim(), subject_id: optId(f.subjectId), topic: optText(f.topic) };
}

export function cardBody(f: CardForm, deckId?: number): Record<string, unknown> {
  if (!f.front.trim()) throw new Error("Doplň otázku.");
  if (!f.back.trim()) throw new Error("Doplň odpověď.");
  const body: Record<string, unknown> = {
    front: f.front.trim(), back: f.back.trim(), topic: optText(f.topic),
    material_id: optId(f.materialId), source_note: optText(f.sourceNote),
  };
  if (deckId !== undefined) body.deck_id = deckId;
  return body;
}

/** Další kartička relace: po odpovědi se odebere ta zodpovězená; „Nevím“ ji vrátí na konec (opakuje se ještě dnes). */
export function advanceQueue(queue: Card[], answered: Card, grade: Grade, updated?: Pick<Card, "reviews_total">): Card[] {
  const rest = queue.filter((c) => c.id !== answered.id);
  if (grade !== "again") return rest;
  return [...rest, { ...answered, reviews_total: updated?.reviews_total ?? answered.reviews_total + 1, state: "due", days_until: 0 }];
}

/** Sada z cílového odkazu na kartičku (`?card=`) platí jen pro ten odkaz – po návratu na seznam (bez `card`)
 *  nebo při jiné kartičce se zahodí. Explicitní `?deck=` má přednost. */
export interface ResolvedCardDeck { card: string; deck: number }

export function activeDeckId(deckParam: string | null, cardParam: string | null, resolved: ResolvedCardDeck | null): number | null {
  if (deckParam) return Number(deckParam) || null;
  return cardParam && resolved && resolved.card === cardParam ? resolved.deck : null;
}
