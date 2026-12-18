// MRK-64: Finance – import výpisu (/finance/import). Čistá logika bez Reactu: chyby z allowlistu kategorií,
// popisky náhledu, stavový automat a upload. Z výpisu se nikdy nezobrazuje ani neukládá žádná hodnota řádku –
// jen počty, data a čísla řádků (backend jiné nevrací; tady se to jen nepokazí).

export type FinanceAccount = {
  id: number;
  name: string;
  institution: string | null;
  kind: string;
  currency: string;
  masked_identifier: string | null;
  builtin: boolean;
  archived: boolean;
};

export type ImportFormat = { id: string; version: string; label: string };
export type ImportLimits = { max_bytes: number; formats: ImportFormat[] };

export type ImportCounts = {
  new: number;
  duplicate: number;
  changed: number;
  pending_skipped: number;
  invalid: number;
  possible_duplicate: number;
};

export type ImportIssue = { row: number; code: string; field: string | null };

export type ImportPreview = {
  preview_token: string;
  import_id: number;
  account_id: number;
  status: string;
  already_imported: boolean;
  adapter: string;
  adapter_version: string;
  date_from: string | null;
  date_to: string | null;
  counts: ImportCounts;
  issues: ImportIssue[];
  issues_total: number;
  expires_at: string | null;
};

export type ImportRecord = {
  import_id: number;
  account_id: number;
  status: string;
  adapter: string;
  counts: ImportCounts;
  created_at: string;
  finished_at: string | null;
  date_from: string | null;
  date_to: string | null;
};

export const IMPORTS_PATH = "/finance/imports";
export const ACCOUNTS_PATH = "/finance/accounts";
/** Přípony, které nabídne výběr souboru; o formátu rozhoduje backend podle obsahu (ne podle přípony). */
export const STATEMENT_ACCEPT = ".gpc,.abo,.txt,.csv";

// ---------- chyby: jen kategorie z backendu → český text (nikdy tělo odpovědi) ----------

const ERRORS: Record<string, string> = {
  unsupported_media_type: "Tenhle typ souboru neumím – nahraj výpis jako CSV nebo GPC (ABO).",
  file_too_large: "Soubor je příliš velký.",
  file_empty: "Soubor je prázdný.",
  unknown_format: "Formát výpisu se nepodařilo rozpoznat. Podporované formáty jsou uvedené nahoře.",
  account_not_found: "Vybraný účet neexistuje – načti stránku znovu.",
  statement_account_missing: "Výpis neuvádí číslo účtu, takže ho nejde bezpečně přiřadit.",
  account_mismatch: "Výpis patří k jinému účtu, než jsi vybral.",
  already_imported: "Tenhle výpis už je importovaný.",
  preview_not_found: "Náhled už neexistuje – nahraj soubor znovu.",
  preview_not_active: "Náhled už není aktivní – nahraj soubor znovu.",
  preview_expired: "Náhled vypršel (platí 30 minut) – nahraj soubor znovu.",
  adapter_changed: "Mezitím se změnil import formátu – nahraj soubor znovu.",
  file_changed: "Dočasný soubor se změnil – nahraj výpis znovu.",
  invalid_rows_need_consent: "Výpis má neplatné řádky – potvrď, že je chceš přeskočit.",
  commit_failed: "Import se nepovedl. Nic se nezapsalo.",
  import_operation_failed: "Operace se nepovedla. Nic se nezapsalo.",
  network: "Server je nedostupný – zkus to znovu.",
  // potvrzení importu bez čitelné odpovědi: server mohl transakce zapsat i tak (MRK-64 review)
  unverified:
    "Spojení se přerušilo a výsledek importu není ověřený – mohl se zapsat. Zkontroluj historii importů níže, než to zkusíš znovu.",
};
// obecná hláška nic netvrdí o zápisu: bez kategorie z backendu výsledek neznáme
const GENERIC = "Import se nepovedl.";

export function importErrorMessage(category: unknown): string {
  return typeof category === "string" && Object.hasOwn(ERRORS, category) ? ERRORS[category] : GENERIC;
}

const ISSUE_CODES: Record<string, string> = {
  date_invalid: "neplatné datum",
  amount_invalid: "neplatná částka",
  currency_unsupported: "nepodporovaná měna",
  currency_mismatch: "jiná měna než účet",
  status_invalid: "neznámý stav",
  bank_id_invalid: "neplatné ID transakce",
  text_too_long: "příliš dlouhý text",
  symbol_invalid: "neplatný symbol",
  row_invalid: "neplatný řádek",
};
const FIELDS: Record<string, string> = {
  booked_on: "datum zaúčtování",
  value_on: "datum valuty",
  amount: "částka",
  currency: "měna",
  status: "stav",
  bank_txn_id: "ID transakce",
  counterparty_name: "protistrana",
  vs: "variabilní symbol",
  ks: "konstantní symbol",
  ss: "specifický symbol",
};

/** „Řádek 12: neplatná částka (částka)“ – číslo řádku, kategorie a sloupec, nikdy hodnota. */
export function issueText(issue: ImportIssue): string {
  const code = Object.hasOwn(ISSUE_CODES, issue.code) ? ISSUE_CODES[issue.code] : "neplatný řádek";
  const field = issue.field ? (Object.hasOwn(FIELDS, issue.field) ? FIELDS[issue.field] : "jiný sloupec") : null;
  return `Řádek ${issue.row}: ${code}${field ? ` (${field})` : ""}`;
}

// ---------- popisky ----------

function plural(n: number, one: string, few: string, many: string): string {
  return n === 1 ? one : n >= 2 && n <= 4 ? few : many;
}

export function bytesLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`.replace(".", ",");
  return `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

export function formatLabel(adapter: string, version: string | null, formats: ImportFormat[]): string {
  const known = formats.find((f) => f.id === adapter);
  return known ? `${known.label}${version ? `, verze ${version}` : ""}` : "neznámý formát";
}

function czDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

export function dateRangeLabel(from: string | null, to: string | null): string {
  if (!from && !to) return "bez transakcí";
  if (!from || !to || from === to) return czDate((from ?? to) as string);
  return `${czDate(from)} – ${czDate(to)}`;
}

export const COUNT_ROWS: { key: keyof ImportCounts; label: string; hint: string }[] = [
  { key: "new", label: "Nové", hint: "zapíšou se" },
  { key: "duplicate", label: "Už zapsané", hint: "přeskočí se" },
  { key: "changed", label: "Opravené bankou", hint: "aktualizují se" },
  { key: "possible_duplicate", label: "Možná duplicita", hint: "zapíšou se ke kontrole" },
  { key: "pending_skipped", label: "Neuzavřené", hint: "přeskočí se" },
  { key: "invalid", label: "Neplatné", hint: "nejdou zapsat" },
];

/** Text hlavního tlačítka; `null` = není co zapsat (jen zrušit). */
export function confirmLabel(counts: ImportCounts): string | null {
  const write = counts.new + counts.changed + counts.possible_duplicate;
  if (counts.invalid > 0) {
    return `Importovat platné a přeskočit ${counts.invalid} ${plural(counts.invalid, "neplatný", "neplatné", "neplatných")}`;
  }
  if (!write) return null;
  const n = counts.new + counts.possible_duplicate;
  return n ? `Importovat ${n} ${plural(n, "nový", "nové", "nových")}` : `Uložit ${counts.changed} ${plural(counts.changed, "opravu", "opravy", "oprav")}`;
}

export function resultSummary(counts: ImportCounts): string {
  const parts = [
    `nové ${counts.new}`,
    counts.changed ? `opravené ${counts.changed}` : null,
    counts.possible_duplicate ? `ke kontrole ${counts.possible_duplicate}` : null,
    counts.duplicate ? `už zapsané ${counts.duplicate}` : null,
    counts.pending_skipped ? `neuzavřené ${counts.pending_skipped}` : null,
    counts.invalid ? `přeskočené neplatné ${counts.invalid}` : null,
  ].filter(Boolean);
  return `Import hotový: ${parts.join(", ")}.`;
}

const STATUS: Record<string, string> = {
  previewed: "Náhled",
  committed: "Importováno",
  cancelled: "Zrušeno",
  failed: "Selhalo",
};
export function statusLabel(status: string): string {
  return Object.hasOwn(STATUS, status) ? STATUS[status] : status;
}

export function accountLabel(a: Pick<FinanceAccount, "name" | "masked_identifier" | "currency">): string {
  return `${a.name}${a.masked_identifier ? ` (${a.masked_identifier})` : ""} · ${a.currency}`;
}

/** Účty, do kterých jde importovat: aktivní a ne vestavěný „Ruční / hotovost“. */
export function importableAccounts(accounts: FinanceAccount[]): FinanceAccount[] {
  return accounts.filter((a) => !a.archived && !a.builtin);
}

// ---------- kontrola souboru před odesláním ----------

export function fileProblem(file: { size: number }, maxBytes: number | null): string | null {
  if (file.size <= 0) return importErrorMessage("file_empty");
  if (maxBytes !== null && file.size > maxBytes) return `Soubor je příliš velký – nejvýš ${bytesLabel(maxBytes)}.`;
  return null;
}

// ---------- stavový automat ----------

export type ImportState =
  | { step: "pick" }
  | { step: "uploading" }
  | { step: "preview"; preview: ImportPreview; skipInvalid: boolean }
  | { step: "committing"; preview: ImportPreview; skipInvalid: boolean }
  | { step: "cancelling"; preview: ImportPreview; skipInvalid: boolean }
  | { step: "done"; result: ImportPreview }
  | { step: "already"; preview: ImportPreview };

export type ImportAction =
  | { type: "upload" }
  | { type: "previewed"; preview: ImportPreview }
  | { type: "skip_invalid"; value: boolean }
  | { type: "commit" }
  | { type: "committed"; result: ImportPreview }
  | { type: "cancel" }
  | { type: "failed"; restart: boolean }
  | { type: "reset" };

export const INITIAL_STATE: ImportState = { step: "pick" };

export function importReducer(state: ImportState, action: ImportAction): ImportState {
  switch (action.type) {
    case "upload":
      return state.step === "pick" ? { step: "uploading" } : state;
    case "previewed":
      if (state.step !== "uploading") return state;
      return action.preview.already_imported
        ? { step: "already", preview: action.preview }
        : { step: "preview", preview: action.preview, skipInvalid: false };
    case "skip_invalid":
      return state.step === "preview" ? { ...state, skipInvalid: action.value } : state;
    case "commit":
      if (state.step !== "preview") return state;
      if (state.preview.counts.invalid > 0 && !state.skipInvalid) return state; // bez výslovného souhlasu nic
      return { ...state, step: "committing" };
    case "committed":
      return state.step === "committing" ? { step: "done", result: action.result } : state;
    case "cancel":
      return state.step === "preview" ? { ...state, step: "cancelling" } : state;
    case "failed":
      // chyba nahrání nebo konečná chyba náhledu (vypršel, už importováno…) → znovu výběr souboru;
      // jinak zpět na náhled (např. síť při potvrzení – náhled platí dál)
      if (action.restart || state.step === "uploading") return INITIAL_STATE;
      return state.step === "committing" || state.step === "cancelling" ? { ...state, step: "preview" } : state;
    case "reset":
      return INITIAL_STATE;
  }
}

/** Chyby, po kterých náhled už nejde potvrdit ani zrušit → začít znovu od výběru souboru. */
export function isTerminal(category: string | null): boolean {
  return ["preview_not_found", "preview_not_active", "preview_expired", "already_imported", "adapter_changed",
    "file_changed", "commit_failed"].includes(category ?? "");
}

// ---------- volání API (syrové tělo, jen bezpečné kategorie) ----------

export type Outcome<T> = { ok: true; data: T } | { ok: false; category: string | null; message: string };
type Fetcher = (path: string, init: RequestInit) => Promise<Response>;

/**
 * `uncertain`: operace, která na serveru zapisuje (potvrzení importu). Když odpověď nedorazí nebo nejde přečíst
 * a backend neřekl kategorii chyby, výsledek je neověřený – klient nesmí tvrdit, že se nic nezapsalo.
 */
async function call<T>(fetcher: Fetcher, path: string, init: RequestInit, uncertain = false): Promise<Outcome<T>> {
  const unknown = (fallback: string | null): Outcome<T> => {
    const category = uncertain ? "unverified" : fallback;
    return { ok: false, category, message: importErrorMessage(category) };
  };
  let res: Response;
  try {
    res = await fetcher(path, init);
  } catch {
    return unknown("network");
  }
  if (res.ok) {
    try {
      return { ok: true, data: (await res.json()) as T };
    } catch {
      return unknown(null);
    }
  }
  let category: string | null = null;
  try {
    const body = (await res.json()) as { detail?: { category?: unknown } };
    category = typeof body?.detail?.category === "string" ? body.detail.category : null;
  } catch {
    // ne-JSON tělo (proxy/HTML) – obecná hláška
  }
  if (!category && res.status === 413) category = "file_too_large";
  if (!category) return unknown(null); // proxy / výpadek uprostřed: backend o výsledku nic neřekl
  return { ok: false, category, message: importErrorMessage(category) };
}

/** Výpis jde jako syrové tělo (bez názvu souboru); typ obsahu jen obecný – formát pozná backend. */
export function uploadStatement(file: Blob, accountId: number, fetcher: Fetcher): Promise<Outcome<ImportPreview>> {
  const type = /^text\/(csv|plain)$/.test(file.type) ? file.type : "application/octet-stream";
  return call(fetcher, `${IMPORTS_PATH}/preview?account_id=${accountId}`, {
    method: "POST",
    headers: { "Content-Type": type },
    body: file,
  });
}

export function commitImport(token: string, skipInvalid: boolean, fetcher: Fetcher): Promise<Outcome<ImportPreview>> {
  const q = skipInvalid ? "?skip_invalid=true" : "";
  return call(fetcher, `${IMPORTS_PATH}/${encodeURIComponent(token)}/commit${q}`, { method: "POST" }, true);
}

export function cancelImport(token: string, fetcher: Fetcher): Promise<Outcome<unknown>> {
  return call(fetcher, `${IMPORTS_PATH}/${encodeURIComponent(token)}/cancel`, { method: "POST" });
}

export function transactionsHref(importId: number): string {
  return `/finance?import_id=${importId}`;
}
