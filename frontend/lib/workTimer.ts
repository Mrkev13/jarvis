/**
 * MRK-240: časovač směny – typy odpovědi `/work/timer` a čisté výpočty pro kartu na stránce Práce
 * (testy: workTimer.test.mjs). Stav i naměřenou dobu počítá server; klient jen přičte čas od `server_time`,
 * dokud časovač běží (žádné vlastní hodiny; ukládá se vždy doba spočítaná serverem).
 */

export type WorkTimerStatus = "idle" | "running" | "paused";

export type WorkTimerView = {
  status: WorkTimerStatus;
  server_time: string;
  timer: {
    id: string;
    started_at: string;
    running_since: string | null;
    paused_at: string | null;
    elapsed_seconds: number;
    pauses: number;
  } | null;
  preview?: {
    date: string;
    hours: number;
    too_long: boolean;
    project: string;
    hourly_rate: number;
  };
  changed?: boolean;
  work_session_id?: number | null;
};

/** Naměřené sekundy teď: server + čas od `server_time` (jen když běží; posun hodin dozadu nic neubere). */
export function liveElapsedSeconds(view: WorkTimerView | null, nowMs: number): number {
  const base = view?.timer?.elapsed_seconds;
  if (typeof base !== "number" || !Number.isFinite(base)) return 0;
  const serverMs = Date.parse(view?.server_time ?? "");
  if (view?.status !== "running" || !Number.isFinite(serverMs)) return Math.max(0, Math.floor(base));
  return Math.max(0, Math.floor(base + Math.max(0, nowMs - serverMs) / 1000));
}

/** „1:05:09" (hodiny bez úvodní nuly, minuty a sekundy dvoumístně). */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/** Hodiny z naměřených sekund zaokrouhlené na setiny (stejně jako server při uložení). */
export function secondsToHours(seconds: number): number {
  return Math.round((Math.max(0, seconds) / 3600) * 100) / 100;
}

/** Ruční korekce = zadané hodiny se liší od naměřených (server ji zapíše do Aktivity). */
export function isCorrection(inputHours: string, measuredHours: number): boolean {
  const v = Number.parseFloat(inputHours.replace(",", "."));
  return Number.isFinite(v) && Math.round(v * 100) / 100 !== Math.round(measuredHours * 100) / 100;
}

export function statusLabel(status: WorkTimerStatus): string {
  return status === "running" ? "Běží" : status === "paused" ? "Pauza" : "Neběží";
}

/** Doménové události, po kterých se má karta obnovit (časovač ovládaný z jiného zařízení nebo z draka). */
export function isTimerEvent(type: string): boolean {
  return type.startsWith("work.timer.");
}

/**
 * Otevřený náhled patří k časovači, se kterým byl otevřen. Když ho jiné zařízení (nebo drak) uloží, zahodí,
 * spustí nový nebo rozběhne, náhled i jeho rozepsaná data se zahodí – stará data se nikdy neodešlou k jinému
 * časovači (backend by `timer_id` nového časovače přijal).
 */
export function previewStillValid(previewTimerId: string | null, view: WorkTimerView | null): boolean {
  return previewTimerId !== null && view?.status === "paused" && view.timer?.id === previewTimerId;
}
