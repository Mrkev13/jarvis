/**
 * MRK-247: Systém → Integrace (stránka /server). Čte `GET /system/integrations` (backend/integration_status.py):
 * stav a čerstvost dat z externích služeb – jen časy, kód chyby a počty. Čerstvost je z posledního ÚSPĚCHU, takže
 * selhání nikdy neukáže stará data jako čerstvá. Obnovení přes `POST /system/errors/retry` (`connector:<key>`).
 * Čisté funkce, testy: integrations.test.mjs.
 */
import type { Tone } from "./ui.ts";

export type IntegrationState = "fresh" | "stale" | "failing" | "never" | "not_configured";
export type Integration = {
  key: string;
  module: string | null;
  label: string;
  schedule: "manual" | "hourly" | "on_view" | string;
  state: IntegrationState;
  max_age_seconds: number;
  last_success_at: string | null;
  last_attempt_at: string | null;
  next_run_at: string | null;
  age_seconds: number | null;
  error: string | null;
  consecutive_failures: number;
  href: string | null;
  retry: string | null;
};
export type Integrations = {
  checked_at: string;
  counts: Record<IntegrationState, number>;
  integrations: Integration[];
};

const STATES: Record<string, { label: string; tone: Tone }> = {
  fresh: { label: "Aktuální", tone: "success" },
  stale: { label: "Zastaralé", tone: "warning" },
  failing: { label: "Selhává", tone: "danger" },
  never: { label: "Zatím nenačteno", tone: "neutral" },
  not_configured: { label: "Nenastaveno", tone: "neutral" },
};

export function stateBadge(state: string): { label: string; tone: Tone } {
  return STATES[state] ?? { label: "Neznámý stav", tone: "neutral" };
}

const SCHEDULES: Record<string, string> = {
  manual: "ručně",
  hourly: "automaticky",
  on_view: "při otevření stránky",
};

export function scheduleLabel(schedule: string): string {
  return SCHEDULES[schedule] ?? schedule;
}

/** Stáří dat: „před 5 min“, „před 3 h“, „před 2 dny“; bez úspěchu „–“. */
export function ageLabel(seconds: number | null): string {
  if (seconds == null) return "–";
  if (seconds < 60) return "právě teď";
  const min = Math.floor(seconds / 60);
  if (min < 60) return `před ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `před ${h} h`;
  return `před ${Math.floor(h / 24)} dny`; // od 48 h výš je to vždy ≥ 2 dny
}

/** Řádek detailu: „data před 3 h · poslední pokus … · další běh … · chyba http_503 (2× po sobě)“. */
export function integrationDetail(i: Integration, fmt: (iso: string | null) => string): string {
  if (i.state === "not_configured") return "Služba není nastavená na serveru.";
  const parts: string[] = [];
  parts.push(i.last_success_at ? `data ${ageLabel(i.age_seconds)}` : "zatím žádná načtená data");
  if (i.last_attempt_at) parts.push(`poslední pokus ${fmt(i.last_attempt_at)}`);
  if (i.next_run_at) parts.push(`další běh ${fmt(i.next_run_at)}`);
  else parts.push(`obnovuje se ${scheduleLabel(i.schedule)}`);
  if (i.error) parts.push(`chyba ${i.error}${i.consecutive_failures > 1 ? ` (${i.consecutive_failures}× po sobě)` : ""}`);
  return parts.join(" · ");
}
