// MRK-252: 3D tisk – čisté pomocníky stránky (formuláře → tělo požadavku, filtr → URL, texty řádků).

export type ModelStatus = "idea" | "ready" | "printed";
export type AttemptStatus = "planned" | "printing" | "success" | "failed" | "cancelled";
export type PrintView = "active" | "archived";

export interface PrintSummary {
  attempts: number; success: number; failed: number; success_pct: number | null; printed_pieces: number;
  actual_minutes: number | null; cost_czk: string | null; last_on: string | null; last_status: AttemptStatus | null;
}
export interface PrintFile { name: string; type: "stl" | "3mf" | "obj"; size: number; href: string }
export interface PrintAttempt {
  id: number; model_id: number; printed_on: string; material: string | null; quantity: number;
  estimated_minutes: number | null; actual_minutes: number | null; estimated_label: string | null;
  actual_label: string | null; status: AttemptStatus; status_label: string; finished: boolean;
  result_note: string | null; cost_czk: string | null; version: string;
}
export interface PrintModel {
  id: number; name: string; source_url: string | null; material: string | null; note: string | null;
  status: ModelStatus; status_label: string; archived: boolean; file: PrintFile | null; summary: PrintSummary;
  version: string; attempts?: PrintAttempt[];
}
export interface PrintPayload {
  view: PrintView; models: PrintModel[]; counts: Record<string, number>; materials: string[];
  statuses: { key: ModelStatus; label: string }[]; attempt_statuses: { key: AttemptStatus; label: string }[];
  max_file_mb: number;
}

export const VIEW_OPTIONS: { value: PrintView; label: string }[] = [
  { value: "active", label: "Modely" },
  { value: "archived", label: "Archiv" },
];
export const MODEL_STATUS_OPTIONS: { value: ModelStatus; label: string }[] = [
  { value: "idea", label: "Nápad" },
  { value: "ready", label: "Připraveno k tisku" },
  { value: "printed", label: "Vytištěno" },
];
export const ATTEMPT_STATUS_OPTIONS: { value: AttemptStatus; label: string }[] = [
  { value: "planned", label: "Naplánováno" },
  { value: "printing", label: "Tiskne se" },
  { value: "success", label: "Povedlo se" },
  { value: "failed", label: "Nepovedlo se" },
  { value: "cancelled", label: "Zrušeno" },
];

export interface PrintFilter { status: "" | ModelStatus; material: string; q: string; hasFile: "" | "yes" | "no" }
export const emptyFilter = (): PrintFilter => ({ status: "", material: "", q: "", hasFile: "" });

/** Seznam modelů s filtrem – jen vyplněné parametry. */
export function modelsUrl(view: PrintView, f: PrintFilter): string {
  const p = new URLSearchParams({ view });
  if (f.status) p.set("status", f.status);
  if (f.material.trim()) p.set("material", f.material.trim());
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.hasFile) p.set("has_file", f.hasFile === "yes" ? "true" : "false");
  return `/printing/models?${p.toString()}`;
}

export const filterActive = (f: PrintFilter) => Boolean(f.status || f.material.trim() || f.q.trim() || f.hasFile);

export interface ModelForm { name: string; sourceUrl: string; material: string; note: string; status: ModelStatus }
export const emptyModelForm = (): ModelForm => ({ name: "", sourceUrl: "", material: "", note: "", status: "idea" });
export const modelForm = (m: PrintModel): ModelForm => ({
  name: m.name, sourceUrl: m.source_url ?? "", material: m.material ?? "", note: m.note ?? "", status: m.status,
});

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

export function modelBody(f: ModelForm, version?: string): Record<string, unknown> {
  const name = clean(f.name);
  if (!name) throw new Error("Doplň název modelu.");
  const url = f.sourceUrl.trim();
  if (url && !/^https?:\/\/\S+$/i.test(url)) throw new Error("Odkaz musí začínat http:// nebo https://.");
  const body: Record<string, unknown> = {
    name, source_url: url || null, material: clean(f.material) || null, note: f.note.trim() || null, status: f.status,
  };
  if (version) body.expected_updated_at = version;
  return body;
}

export interface AttemptForm {
  printedOn: string; material: string; quantity: string; estimated: string; actual: string; status: AttemptStatus;
  resultNote: string; cost: string;
}
export const emptyAttemptForm = (today: string): AttemptForm => ({
  printedOn: today, material: "", quantity: "1", estimated: "", actual: "", status: "planned", resultNote: "", cost: "",
});
export const attemptForm = (a: PrintAttempt): AttemptForm => ({
  printedOn: a.printed_on, material: a.material ?? "", quantity: String(a.quantity),
  estimated: a.estimated_minutes ? String(a.estimated_minutes) : "", actual: a.actual_minutes ? String(a.actual_minutes) : "",
  status: a.status, resultNote: a.result_note ?? "", cost: a.cost_czk ?? "",
});

function minutes(raw: string, label: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  // „1:30" = 1 h 30 min, jinak celé minuty
  const hm = /^(\d{1,3}):([0-5]\d)$/.exec(s);
  const n = hm ? Number(hm[1]) * 60 + Number(hm[2]) : /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${label}: zadej minuty (např. 95) nebo h:mm (1:35).`);
  return n;
}

export function attemptBody(f: AttemptForm, version?: string): Record<string, unknown> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.printedOn)) throw new Error("Vyber den tisku.");
  const quantity = /^\d+$/.test(f.quantity.trim()) ? Number(f.quantity.trim()) : NaN;
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("Počet kusů musí být aspoň 1.");
  const cost = f.cost.trim().replace(/\s/g, "").replace(",", ".");
  if (cost && !/^\d+(\.\d{1,2})?$/.test(cost)) throw new Error("Náklad: zadej částku v Kč (např. 12,50).");
  const body: Record<string, unknown> = {
    printed_on: f.printedOn, material: clean(f.material) || null, quantity,
    estimated_minutes: minutes(f.estimated, "Odhad"), actual_minutes: minutes(f.actual, "Skutečná doba"),
    status: f.status, result_note: f.resultNote.trim() || null, cost_czk: cost || null,
  };
  if (version) body.expected_updated_at = version;
  return body;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

export function minutesLabel(m: number | null): string | null {
  if (!m) return null;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? (r ? `${h} h ${r} min` : `${h} h`) : `${r} min`;
}

export const czk = (v: string | null) => (v == null ? null : `${v.replace(".", ",")} Kč`);

/** Řádek modelu: materiál · pokusy a úspěšnost · poslední tisk · soubor. */
export function modelMeta(m: PrintModel): string {
  const s = m.summary;
  const parts = [m.material ?? ""];
  if (s.attempts) {
    parts.push(`${s.attempts} ${s.attempts === 1 ? "pokus" : s.attempts < 5 ? "pokusy" : "pokusů"}`);
    if (s.success_pct !== null) parts.push(`úspěšnost ${s.success_pct} %`);
    if (s.last_on) parts.push(`naposledy ${formatDay(s.last_on)}`);
  } else {
    parts.push("zatím bez tisku");
  }
  if (m.file) parts.push(`${m.file.type.toUpperCase()} ${fileSize(m.file.size)}`);
  return parts.filter(Boolean).join(" · ");
}

/** Řádek pokusu: počet kusů · doba (skutečná, jinak odhad) · materiál. */
export function attemptMeta(a: PrintAttempt): string {
  const time = a.actual_label ? `trvalo ${a.actual_label}` : a.estimated_label ? `odhad ${a.estimated_label}` : "";
  return [`${a.quantity} ks`, time, a.material ?? ""].filter(Boolean).join(" · ");
}

export function formatDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

export const statusTone = (s: AttemptStatus | ModelStatus) =>
  s === "success" || s === "printed" ? "success" : s === "failed" ? "danger" : s === "printing" || s === "ready" ? "warning" : "neutral";

/** Cílový odkaz z hledání `/printing?model={id}`. */
export function targetModelId(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

export function emptyText(view: PrintView, filtered: boolean): string {
  if (filtered) return "Filtru neodpovídá žádný model.";
  return view === "archived" ? "V archivu nic není." : "Zatím žádný model. Přidej první vpravo.";
}

/** Upload souboru: jen povolené přípony a velikost (server to ověří znovu podle obsahu). */
export function checkFile(file: { name: string; size: number }, maxMb: number): string | null {
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  if (!["stl", "3mf", "obj"].includes(ext)) return "Nahraj model STL, 3MF nebo OBJ.";
  if (file.size > maxMb * 1024 * 1024) return `Soubor je větší než ${maxMb} MB.`;
  if (file.size === 0) return "Soubor je prázdný.";
  return null;
}
