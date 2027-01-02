/** Týdenní statistiky – normalizace GET /weekly-review/stats (čísla i trend spočítal backend, bez AI). */
import type { Tone } from "./ui";

export type WeeklyStat = {
  key: string;
  label: string;
  value: string;
  unit: string;
  prev: string | null;
  delta: string;
  trend: "better" | "worse" | "same" | "up" | "down" | "n/a";
  note: string;
  href: string;
};

export type WeeklyStats = { weekStart: string; partial: boolean; stats: WeeklyStat[] };

const TRENDS = new Set(["better", "worse", "same", "up", "down", "n/a"]);

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Hodnota bez jednotky (jednotku ukazuje karta zvlášť): „6 h“ → „6“. */
function bare(text: string, unit: string): string {
  return unit && text.endsWith(` ${unit}`) ? text.slice(0, -unit.length - 1) : text;
}

export function normalizeStats(raw: unknown): WeeklyStats {
  const r = obj(raw);
  // peníze sem nepatří (MRK-60) – pojistka i ve frontendu
  const stats = (Array.isArray(r.stats) ? r.stats : []).map(obj)
    .filter((s) => str(s.key) && str(s.label) && str(s.unit) !== "Kč")
    .map((s) => {
    const unit = str(s.unit);
    const href = str(s.url);
    return {
      key: str(s.key),
      label: str(s.label),
      value: bare(str(s.cur_text), unit),
      unit,
      prev: s.prev_text == null ? null : str(s.prev_text),
      delta: str(s.delta_text),
      trend: (TRENDS.has(str(s.trend)) ? str(s.trend) : "n/a") as WeeklyStat["trend"],
      note: str(s.note),
      href: href.startsWith("/") && !href.startsWith("//") ? href : "/",
    };
  });
  return { weekStart: str(r.week_start), partial: r.partial === true, stats };
}

export const TREND_TEXT: Record<WeeklyStat["trend"], string> = {
  better: "lepší", worse: "horší", same: "beze změny", up: "víc", down: "méně", "n/a": "",
};

export function trendTone(trend: WeeklyStat["trend"]): Tone {
  return trend === "better" ? "success" : trend === "worse" ? "warning" : "neutral";
}

/** „+4 h · lepší“; beze změny jen slovně. */
export function trendLabel(s: WeeklyStat): string {
  if (s.trend === "same") return TREND_TEXT.same;
  return [s.delta, TREND_TEXT[s.trend]].filter(Boolean).join(" · ");
}
