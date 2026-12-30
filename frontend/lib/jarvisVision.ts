// MRK-207: Analýza obrazovky z PC – typy a čisté funkce pro Nastavení Jarvise (backend: modules/computer/vision.py).

export type VisionSettings = {
  enabled: boolean;
  daily_limit: number;
  model_configured: boolean;
  used_today: number;
  remaining_today: number;
  limits: { max_side: number; max_image_base64: number; max_question: number };
  updated_at: string | null;
};

export const MAX_DAILY_LIMIT = 200;

/** Denní limit z políčka: celé číslo 1–200, jinak null (tlačítko Uložit zůstane vypnuté). */
export function parseDailyLimit(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d{1,3}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= MAX_DAILY_LIMIT ? n : null;
}

export function usageLabel(s: Pick<VisionSettings, "used_today" | "daily_limit">): string {
  return `Dnes ${s.used_today} z ${s.daily_limit} snímků`;
}

export function statusText(s: Pick<VisionSettings, "enabled" | "model_configured">): { tone: "success" | "neutral" | "warning"; label: string } {
  if (s.enabled && !s.model_configured) return { tone: "warning", label: "zapnuto, ale chybí model" };
  return s.enabled ? { tone: "success", label: "zapnuto" } : { tone: "neutral", label: "vypnuto" };
}
