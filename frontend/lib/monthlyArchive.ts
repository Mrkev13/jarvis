// Měsíční archiv „co se stalo" – čisté pomocníky stránky /archive (výběr měsíce, odkazy na Markdown a tisk).

export interface ArchiveNumber { label: string; value: string }
export interface ArchiveSection { key: string; title: string; numbers: ArchiveNumber[]; items: string[]; note: string }
export interface MonthlyArchive { month: string; label: string; partial: boolean; generated_at: string; sections: ArchiveSection[] }

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** „RRRR-MM“ předchozího měsíce k pražskému dni `todayIso` (výchozí archiv = uzavřený měsíc). */
export function previousMonth(todayIso: string): string {
  const [y, m] = todayIso.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** Posun měsíce o `delta`; nikdy za aktuální měsíc (`maxMonth`). */
export function shiftMonth(month: string, delta: number, maxMonth: string): string {
  const [y, m] = month.split("-").map(Number);
  const total = y * 12 + (m - 1) + delta;
  const next = `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
  return next > maxMonth ? maxMonth : next;
}

export const validMonth = (raw: string | null): raw is string => Boolean(raw && MONTH_RE.test(raw));

export const archiveUrl = (month: string) => `/archive/monthly?month=${month}`;
export const markdownUrl = (month: string) => `/archive/monthly/${month}.md`;
export const printUrl = (month: string) => `/archive/monthly/${month}/print`;
