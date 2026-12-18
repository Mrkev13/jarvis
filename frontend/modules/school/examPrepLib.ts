// MRK-172: Study Planner – čisté pomocné funkce panelu přípravy na zkoušku (bez Reactu, testované node --test).
// Bloky, stav i návrh počítá backend (GET /school/exam-prep/{id}); tady jen formulář a popisky.

export type PrepState = "none" | "on_track" | "behind" | "done";

export type PrepStatus = {
  state: PrepState;
  label: string;
  total: number;
  done: number;
  due: number;
  behind: number;
  done_hours: number;
};

export type PrepSettings = {
  hours_needed: number;
  max_hours_per_day: number;
  block_hours: number;
  topics: string[];
  reminder_time: string;
};

export type PrepBlock = {
  id: number;
  day: string;
  day_label: string;
  hours: number;
  topic: string | null;
  done: boolean;
  reminder_id: number | null;
};

export type ProposedBlock = { day: string; day_label: string; hours: number; topic: string | null };

export type PrepProposal = {
  key: string;
  blocks: ProposedBlock[];
  hours: number;
  shortfall_hours: number;
  free_days: number;
  replaces: number;
  /** Hodiny, které zbývá naplánovat (požadavek minus splněné bloky); 0 = odučeno. */
  remaining_hours: number;
};

export type PrepMaterial = { id: number; title: string; type: string; href: string };

export type PrepView = {
  exam: { id: number; title: string; exam_date: string | null; open: boolean; subject_id: number };
  settings: PrepSettings | null;
  blocks: PrepBlock[];
  status: PrepStatus;
  proposal: PrepProposal | null;
  materials: PrepMaterial[];
};

export type PrepSummaries = Record<string, PrepStatus>;

export type PrepDraft = {
  hours_needed: string;
  max_hours_per_day: string;
  block_hours: string;
  topics: string;
  reminder_time: string;
};

const TONES: Record<PrepState, "neutral" | "success" | "warning" | "info"> = {
  none: "neutral",
  on_track: "info",
  behind: "warning",
  done: "success",
};

export function prepTone(state: PrepState): "neutral" | "success" | "warning" | "info" {
  return TONES[state] ?? "neutral";
}

/** „1,5 h" – desetinná čárka, bez zbytečných nul. */
export function hoursLabel(h: number): string {
  return `${String(Math.round(h * 100) / 100).replace(".", ",")} h`;
}

export function blocksLabel(n: number): string {
  const word = n === 1 ? "blok" : n >= 2 && n <= 4 ? "bloky" : "bloků";
  return `${n} ${word}`;
}

export function emptyDraft(): PrepDraft {
  return { hours_needed: "", max_hours_per_day: "2", block_hours: "1", topics: "", reminder_time: "17:00" };
}

export function draftFrom(settings: PrepSettings | null): PrepDraft {
  if (!settings) return emptyDraft();
  const num = (v: number) => String(v).replace(".", ",");
  return {
    hours_needed: num(settings.hours_needed),
    max_hours_per_day: num(settings.max_hours_per_day),
    block_hours: num(settings.block_hours),
    topics: settings.topics.join("\n"),
    reminder_time: settings.reminder_time,
  };
}

function parseNum(value: string): number {
  const v = value.trim().replace(",", ".");
  return v === "" || !/^\d+(\.\d+)?$/.test(v) ? NaN : Number(v);
}

/** Stejná pravidla jako backend (clean_settings) – chyba hned u formuláře, backend kontroluje znovu. */
export function validateDraft(d: PrepDraft): string | null {
  const hours = parseNum(d.hours_needed);
  const perDay = parseNum(d.max_hours_per_day);
  const block = parseNum(d.block_hours);
  if (!(hours > 0 && hours <= 200)) return "Hodiny přípravy: víc než 0 a nejvýš 200.";
  if (!(perDay > 0 && perDay <= 12)) return "Nejvýš hodin denně: víc než 0 a nejvýš 12.";
  if (!(block >= 0.25 && block <= 12)) return "Délka bloku: 0,25 až 12 h.";
  if (block > perDay) return "Blok nemůže být delší než maximum hodin denně.";
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(d.reminder_time.trim())) return "Čas připomínky ve tvaru HH:MM.";
  if (topicsOf(d.topics).length > 30) return "Nejvýš 30 témat.";
  return null;
}

export function topicsOf(text: string): string[] {
  return text
    .split("\n")
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export function draftPayload(d: PrepDraft) {
  return {
    hours_needed: parseNum(d.hours_needed),
    max_hours_per_day: parseNum(d.max_hours_per_day),
    block_hours: parseNum(d.block_hours),
    topics: topicsOf(d.topics),
    reminder_time: d.reminder_time.trim(),
  };
}

/** Prázdný návrh, jehož potvrzení jen odebere nesplněný zbytek plánu (požadavek je už odučený). */
export function proposalClearsRest(p: PrepProposal): boolean {
  return !p.blocks.length && p.remaining_hours <= 0 && p.replaces > 0;
}

/** Shrnutí návrhu nad seznamem bloků; `warning` = co se nevejde / proč nejde nic naplánovat. */
export function proposalSummary(p: PrepProposal): { text: string; warning: string | null } {
  if (proposalClearsRest(p)) {
    return { text: `Hodiny přípravy jsou splněné. Odebere ${blocksLabel(p.replaces)} dosavadního plánu.`, warning: null };
  }
  if (!p.blocks.length) {
    return {
      text: "Není co naplánovat.",
      warning: p.remaining_hours > 0 ? "Do zkoušky už nezbývá volný čas na učení." : "Hodiny přípravy jsou splněné.",
    };
  }
  const first = p.blocks[0].day_label;
  const last = p.blocks[p.blocks.length - 1].day_label;
  const range = first === last ? first : `${first} – ${last}`;
  const replaces = p.replaces ? ` Nahradí ${blocksLabel(p.replaces)} dosavadního plánu.` : "";
  const text = `${blocksLabel(p.blocks.length)} · ${hoursLabel(p.hours)} · ${range}.${replaces}`;
  const warning = p.shortfall_hours > 0
    ? `Nevejde se ${hoursLabel(p.shortfall_hours)} – zvyš maximum hodin denně nebo uber hodiny.`
    : null;
  return { text, warning };
}
