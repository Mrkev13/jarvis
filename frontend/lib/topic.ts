/**
 * Téma napříč Hubem („vše k předmětu / projektu X") – čistá logika bez Reactu (testy: topic.test.mjs).
 * Data skládá backend (GET /topic, topic_service.py): stejné zdroje a skóre jako Ctrl+K, bez Finance, vyšší limity,
 * přesné shody zvlášť. Tady jen skupiny po oblastech se stejnými popisky a pořadím jako paleta (lib/search.ts).
 */
import { filterAvailable, groupResults, MIN_REMOTE_QUERY, type SearchGroup, type SearchResult } from "./search.ts";
import type { ModuleAccess } from "./modules.ts";

export type TopicPayload = {
  query: string;
  exact: SearchResult[];
  related: SearchResult[];
  total: number;
  shown: number;
  hidden_by_type: Record<string, number>;
};

/** Stejný strop jako backend topic_service.PER_TYPE – skupina oblasti ukáže všechno, co přišlo. */
export const TOPIC_PER_GROUP = 25;

export function topicHref(query: string): string {
  return `/topic?q=${encodeURIComponent(query.trim())}`;
}

export function topicQuery(raw: string | null | undefined): string {
  return String(raw ?? "").trim().slice(0, 100);
}

export const canSearchTopic = (query: string): boolean => query.trim().length >= MIN_REMOTE_QUERY;

/** Přesné shody (předmět, cíl, kurz…) bez záznamů vypnutých modulů. */
export function topicExact(payload: TopicPayload, access?: ModuleAccess): SearchResult[] {
  return access ? filterAvailable(payload.exact, access) : payload.exact;
}

/** Související záznamy po oblastech (pořadí jako v paletě), záznamy vypnutých modulů pryč. */
export function topicGroups(payload: TopicPayload, access?: ModuleAccess): SearchGroup[] {
  const related = access ? filterAvailable(payload.related, access) : payload.related;
  // oblast může mít víc typů (škola: předměty, zkoušky, úkoly, materiály) – strop na skupinu = součet typů
  return groupResults(related, TOPIC_PER_GROUP * 4);
}

/** „Dalších 6 záznamů se nevešlo – upřesni téma." nebo "" – nic se nezamlčí potichu. */
export function hiddenNote(payload: TopicPayload): string {
  const n = Object.values(payload.hidden_by_type).reduce((a, b) => a + b, 0);
  if (!n) return "";
  if (n === 1) return "Další záznam se nevešel – upřesni téma.";
  if (n < 5) return `Další ${n} záznamy se nevešly – upřesni téma.`;
  return `Dalších ${n} záznamů se nevešlo – upřesni téma.`;
}

/** „12 záznamů" pro souhrn pod nadpisem. */
export function countLabel(n: number): string {
  return `${n} ${n === 1 ? "záznam" : n >= 2 && n <= 4 ? "záznamy" : "záznamů"}`;
}
