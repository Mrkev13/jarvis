// MRK-241: Export osobních dat – katalog modulů, validace období, název souboru a české hlášky chyb.
// Čistá logika bez Reactu (testy: dataExport.test.mjs). Backend: backend/export_service.py.

export type ExportFormat = "json" | "csv";

export type ExportDatasetInfo = { key: string; label: string; period_field: string | null; columns: string[] };
export type ExportModuleInfo = { id: string; label: string; datasets: ExportDatasetInfo[] };
export type ExportCatalog = {
  schema_version: number;
  formats: ExportFormat[];
  limits: { max_rows: number; max_seconds: number; max_period_days: number };
  modules: ExportModuleInfo[];
  finance: ExportModuleInfo | null;
};

export const FINANCE_ID = "finance";

export const FORMAT_LABELS: Record<ExportFormat, string> = {
  json: "JSON (jeden soubor)",
  csv: "CSV (ZIP, tabulka na soubor + manifest)",
};

const ERRORS: Record<string, string> = {
  invalid_pin: "Nesprávný PIN.",
  locked: "Příliš mnoho chybných pokusů. Zkus to později.",
  too_large: "Export je příliš velký – zkrať období.",
  timeout: "Export trval příliš dlouho – zkrať období.",
  invalid_period: "Zkontroluj období (od musí být před do).",
  period_too_long: "Období je příliš dlouhé.",
  not_exportable: "Tento modul teď nejde exportovat.",
  finance_separate: "Finance má samostatný export s PINem.",
  invalid_format: "Neznámý formát.",
};

/** Endpoint exportu: Finance jen samostatně (PIN), ostatní moduly obecně. */
export function exportPath(moduleId: string): string {
  return moduleId === FINANCE_ID ? "/exports/finance/authorized" : `/exports/${encodeURIComponent(moduleId)}`;
}

/** Tělo požadavku – prázdné datum = bez omezení; PIN jen pro Finance. */
export function exportBody(moduleId: string, format: ExportFormat, from: string, to: string, pin = ""): Record<string, string> {
  const body: Record<string, string> = { format };
  if (from) body.date_from = from;
  if (to) body.date_to = to;
  if (moduleId === FINANCE_ID) body.pin = pin;
  return body;
}

/** Česká chyba období, nebo null. Data ve tvaru RRRR-MM-DD (input type=date). */
export function periodError(from: string, to: string, maxDays: number): string | null {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !iso.test(from)) || (to && !iso.test(to))) return "Datum musí být ve tvaru RRRR-MM-DD.";
  if (from && to) {
    if (from > to) return "Začátek období je po jeho konci.";
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
    if (days > maxDays) return `Období může mít nejvýš ${maxDays} dní.`;
  }
  return null;
}

/** Název souboru z Content-Disposition (jen bezpečné znaky), jinak záložní. */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  const match = /filename="?([^";]+)"?/i.exec(header ?? "");
  const name = match?.[1]?.trim() ?? "";
  return /^[\w.-]+$/.test(name) ? name : fallback;
}

/** Hláška z chybové odpovědi `{error, message}` – známý kód má přednost před textem serveru. */
export function exportErrorMessage(status: number, body: unknown): string {
  const code = typeof body === "object" && body ? (body as { error?: unknown }).error : undefined;
  if (typeof code === "string" && ERRORS[code]) return ERRORS[code];
  const message = typeof body === "object" && body ? (body as { message?: unknown }).message : undefined;
  if (typeof message === "string" && message.trim()) return message;
  if (status === 401) return "Přihlášení vypršelo – přihlas se znovu.";
  return `Export se nepodařil (HTTP ${status}).`;
}

/** Seznam tabulek modulu pro popisek („Úkoly, Zkoušky a testy · 3 tabulky"). */
export function datasetSummary(module: ExportModuleInfo | null | undefined): string {
  if (!module || !module.datasets.length) return "";
  const n = module.datasets.length;
  const word = n === 1 ? "tabulka" : n < 5 ? "tabulky" : "tabulek";
  return `${module.datasets.map((d) => d.label).join(", ")} · ${n} ${word}`;
}

/** Moduly do výběru: obecné + Finance na konci (jen pokud je dostupná). */
export function exportChoices(catalog: ExportCatalog | null | undefined): ExportModuleInfo[] {
  if (!catalog) return [];
  return catalog.finance ? [...catalog.modules, catalog.finance] : [...catalog.modules];
}
