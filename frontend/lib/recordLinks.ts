// MRK-237: propojování záznamů – typy a pomocné texty (čisté funkce, testované v lib.test.mjs).

export type LinkedRecord = {
  link_id: number;
  type: string;
  id: number;
  type_label: string;
  title: string;
  state: string | null; // „archivovaný", „hotový"… – jasně označené, nic se neskrývá
  href: string;
};
export type LinksPayload = { type: string; id: number; links: LinkedRecord[]; hidden: number };
export type LinkType = { type: string; label: string };
export type Candidate = { type: string; id: number; title: string; type_label: string };

export function linksQuery(type: string, id: number): string {
  return `/links?type=${encodeURIComponent(type)}&id=${id}`;
}

export function hiddenText(n: number): string | null {
  if (n <= 0) return null;
  const word = n === 1 ? "propojení není dostupné" : n < 5 ? "propojení nejsou dostupná" : "propojení není dostupných";
  return `${n} ${word} (vypnutý modul nebo smazaný záznam).`;
}

/** Kandidáti bez sebe sama a bez už propojených. */
export function freshCandidates(items: Candidate[], self: { type: string; id: number }, links: LinkedRecord[]): Candidate[] {
  const taken = new Set(links.map((l) => `${l.type}:${l.id}`));
  taken.add(`${self.type}:${self.id}`);
  return items.filter((c) => !taken.has(`${c.type}:${c.id}`));
}
