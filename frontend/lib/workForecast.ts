// MRK-269: Práce – skutečný výdělek vs. orientační odhad do konce měsíce (backend/work_forecast.py, GET /work/forecast).
// Odhad je jen zobrazení – nikam se neukládá a do AI nejde.

export type WorkForecastPart = { basis: "average" | "scenario"; hours: number; rate: number; earnings: number };

export type WorkForecast = {
  month: string;
  status: "current" | "closed" | "future";
  today: string;
  days_in_month: number;
  actual: { hours: number; earnings: number; shifts: number; worked_days: number; rates: number[] };
  scheduled_ahead: { hours: number; earnings: number; shifts: number };
  last_rate: number;
  projection:
    | (WorkForecastPart & {
        worked_days: number;
        elapsed_days: number;
        remaining_days: number;
        free_days: number;
        avg_hours_per_worked_day: number;
        worked_day_share: number;
      })
    | null;
  scenario: WorkForecastPart | null;
  estimate_total: { hours: number; earnings: number; basis: "average" | "scenario" } | null;
  is_estimate: boolean;
};

export const MAX_SCENARIO_HOURS = 744;

/** Platné hodiny scénáře (0–744, desetinná čárka i tečka), jinak null = bez scénáře. */
export function parseScenarioHours(raw: string): number | null {
  const text = raw.trim().replace(",", ".");
  if (!text) return null;
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= MAX_SCENARIO_HOURS ? value : null;
}

export function forecastPath(scenarioHours: number | null): string {
  return scenarioHours === null ? "/work/forecast" : `/work/forecast?scenario_hours=${scenarioHours}`;
}

/** Vysvětlení, z čeho odhad vychází (jedna věta, česky). */
export function basisText(f: WorkForecast): string {
  if (f.status === "closed") return "Měsíc je uzavřený – zobrazuje se jen skutečnost.";
  if (f.status === "future") return "Měsíc ještě nezačal.";
  if (f.scenario) return `Scénář: ještě ${formatH(f.scenario.hours)} h × ${f.scenario.rate} Kč/h.`;
  const p = f.projection;
  if (!p) return f.actual.worked_days ? "Konec měsíce – nic dalšího se neodhaduje." : "Zatím žádná odpracovaná směna – odhad nejde spočítat.";
  return `Podle tempa: ${p.worked_days} z ${p.elapsed_days} dní se směnou, průměr ${formatH(p.avg_hours_per_worked_day)} h, sazba ${p.rate} Kč/h, zbývá ${p.free_days} dní.`;
}

function formatH(value: number): string {
  return String(Math.round(value * 10) / 10).replace(".", ",");
}
