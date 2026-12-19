// MRK-65: transakce, kategorie, účty a pravidla Financí – čisté funkce (testy v ledgerLib.test.mjs).
// Částky jsou vždy celé haléře (`amount_minor`) + měna; žádné floaty v logice (jen při formátování).

export const LEDGER_PATH = "/finance/ledger";
export const CATEGORIES_PATH = "/finance/categories";
export const RULES_PATH = "/finance/rules";
export const ACCOUNTS_PATH = "/finance/accounts";
export const LEDGER_PAGE = 50;

export type Direction = "in" | "out";

export type LedgerRow = {
  id: number;
  booked_on: string | null;
  amount_minor: number;
  currency: string;
  direction: Direction;
  description: string;
  counterparty_name: string | null;
  counterparty_account_masked: string | null;
  vs: string | null;
  account_id: number;
  import_id: number | null;
  source: "manual" | "work_sync" | "import" | string;
  category_id: number | null;
  category_name: string;
  overridden: boolean;
  possible_duplicate: boolean;
  voided: boolean;
};

export type CategoryOrigin = {
  kind: "manual" | "legacy" | "rule" | "none";
  rule: { id: number; description: string | null; rule_label: string; archived: boolean } | null;
  system: { category_id: number; category_name: string | null } | null;
};

export type LedgerDetail = LedgerRow & {
  account_name: string | null;
  value_on: string | null;
  ks: string | null;
  ss: string | null;
  import: { id: number; created_at: string } | null;
  category_origin: CategoryOrigin;
  void_reason: string | null;
};

export type LedgerPage = { transactions: LedgerRow[]; next_cursor: string | null };

export type Category = {
  id: number;
  key: string | null;
  name: string;
  kind: "expense" | "income" | "transfer" | "system";
  parent_id: number | null;
  builtin: boolean;
  archived: boolean;
};

export type Account = {
  id: number;
  name: string;
  institution: string | null;
  kind: string;
  currency: string;
  masked_identifier: string | null;
  builtin: boolean;
  archived: boolean;
};

export type RuleType = "merchant_exact" | "merchant_contains" | "description_contains" | "counterparty_account" | "vs";

export type Rule = {
  id: number;
  rule_type: RuleType;
  rule_label: string;
  pattern: string | null;
  description: string | null;
  priority: number;
  direction: Direction | null;
  amount_min_minor: number | null;
  amount_max_minor: number | null;
  account_id: number | null;
  category_id: number;
  active: boolean;
  archived: boolean;
  specificity: number;
};

// ---------- filtry seznamu ----------

export type LedgerFilters = {
  q: string;
  account: string; // "" = všechny
  category: string;
  direction: "" | Direction;
  review: "" | "possible_duplicate" | "uncategorized";
  from: string; // YYYY-MM-DD
  to: string;
  importId: string;
  showVoided: boolean;
};

export const EMPTY_FILTERS: LedgerFilters = {
  q: "", account: "", category: "", direction: "", review: "", from: "", to: "", importId: "", showVoided: false,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[1-9]\d{0,9}$/;

/** Dotaz pro GET /finance/ledger. Neplatné hodnoty se vynechají (nikdy se neposílají dál). */
export function ledgerQuery(f: LedgerFilters, cursor: string | null = null, limit = LEDGER_PAGE): string {
  const p = new URLSearchParams();
  const q = f.q.trim().slice(0, 100);
  if (q) p.set("q", q);
  if (ID_RE.test(f.account)) p.set("account_id", f.account);
  if (ID_RE.test(f.category)) p.set("category_id", f.category);
  if (f.direction === "in" || f.direction === "out") p.set("direction", f.direction);
  if (f.review === "possible_duplicate" || f.review === "uncategorized") p.set("review", f.review);
  if (DATE_RE.test(f.from)) p.set("date_from", f.from);
  if (DATE_RE.test(f.to)) p.set("date_to", f.to);
  if (ID_RE.test(f.importId)) p.set("import_id", f.importId);
  if (f.showVoided) p.set("show_voided", "true");
  if (cursor) p.set("cursor", cursor);
  p.set("limit", String(limit));
  return p.toString();
}

export function activeFilterCount(f: LedgerFilters): number {
  return (Object.keys(EMPTY_FILTERS) as (keyof LedgerFilters)[]).filter((k) => f[k] !== EMPTY_FILTERS[k]).length;
}

/** Filtry z adresy (?import_id=…&review=…&transaction=…; MRK-66 i category, direction, from, to) – odkazy
 *  z importu, z „Co se změnilo“ a z měsíčního přehledu. */
export function filtersFromSearch(search: string): { filters: LedgerFilters; transaction: number | null } {
  const p = new URLSearchParams(search);
  const review = p.get("review");
  const tx = p.get("transaction") ?? "";
  return {
    filters: {
      ...EMPTY_FILTERS,
      importId: ID_RE.test(p.get("import_id") ?? "") ? (p.get("import_id") as string) : "",
      review: review === "possible_duplicate" || review === "uncategorized" ? review : "",
      category: ID_RE.test(p.get("category") ?? "") ? (p.get("category") as string) : "",
      direction: p.get("direction") === "in" || p.get("direction") === "out" ? (p.get("direction") as Direction) : "",
      from: DATE_RE.test(p.get("from") ?? "") ? (p.get("from") as string) : "",
      to: DATE_RE.test(p.get("to") ?? "") ? (p.get("to") as string) : "",
    },
    transaction: ID_RE.test(tx) ? Number(tx) : null,
  };
}

// ---------- částky ----------

/** 12345 CZK → „123,45 Kč“; jiná měna „12,30 EUR“. Znaménko: příjem „+“, výdaj „−“ (skutečné minus). */
export function formatMinor(minor: number, currency: string, signed = false): string {
  const abs = Math.abs(minor);
  const whole = abs % 100 === 0;
  const text = new Intl.NumberFormat("cs-CZ", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(abs / 100);
  const unit = currency === "CZK" ? "Kč" : currency;
  const sign = signed ? (minor < 0 ? "−" : minor > 0 ? "+" : "") : minor < 0 ? "−" : "";
  return `${sign}${text}\u00a0${unit}`;
}

/** „100“, „100,5“, „1 250,90“ → haléře (celé číslo). Prázdné → null; nesmysl → NaN. */
export function parseMinor(text: string): number | null {
  const clean = text.replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (!clean) return null;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(clean)) return Number.NaN;
  const [whole, frac = ""] = clean.split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

export function minorToInput(minor: number | null): string {
  if (minor === null) return "";
  const whole = Math.floor(minor / 100);
  const frac = minor % 100;
  return frac ? `${whole},${String(frac).padStart(2, "0")}` : String(whole);
}

// ---------- kategorie ----------

/** Volby výběru kategorie: nadřazené abecedně, pod každou její podkategorie („Příjmy › Výplata“).
 *  Archivované jen když jsou právě vybrané (aby šly historicky přečíst). */
export function categoryOptions(categories: Category[], keepId: number | null = null): { value: string; label: string }[] {
  const visible = categories.filter((c) => !c.archived || c.id === keepId);
  const byName = (a: Category, b: Category) => a.name.localeCompare(b.name, "cs");
  const parents = visible.filter((c) => c.parent_id === null).sort(byName);
  const out: { value: string; label: string }[] = [];
  for (const parent of parents) {
    out.push({ value: String(parent.id), label: parent.archived ? `${parent.name} (archiv)` : parent.name });
    for (const child of visible.filter((c) => c.parent_id === parent.id).sort(byName)) {
      out.push({ value: String(child.id), label: `${parent.name} › ${child.name}${child.archived ? " (archiv)" : ""}` });
    }
  }
  // podkategorie s archivovaným rodičem, který není vidět
  for (const orphan of visible.filter((c) => c.parent_id !== null && !parents.some((p) => p.id === c.parent_id))) {
    out.push({ value: String(orphan.id), label: orphan.name });
  }
  return out;
}

export const CATEGORY_KIND_LABEL: Record<Category["kind"], string> = {
  expense: "Výdaje",
  income: "Příjmy",
  transfer: "Převody",
  system: "Systém",
};

// ---------- původ kategorie ----------

export function originText(origin: CategoryOrigin): string {
  if (origin.kind === "manual") return "Ruční volba";
  if (origin.kind === "legacy") return "Ruční volba (ze starého zápisu)";
  if (origin.kind === "rule" && origin.rule) {
    const what = origin.rule.description || origin.rule.rule_label;
    return `Pravidlo #${origin.rule.id} – ${what}${origin.rule.archived ? " (archivované)" : ""}`;
  }
  return "Nezařazeno – žádné pravidlo nesedí";
}

/** Co by platilo bez ruční volby (pro „Zrušit ruční volbu“). */
export function fallbackText(origin: CategoryOrigin): string | null {
  if (origin.kind !== "manual" && origin.kind !== "legacy") return null;
  const name = origin.system?.category_name;
  if (origin.rule) return `Bez ruční volby: ${name ?? "Nezařazeno"} (pravidlo #${origin.rule.id})`;
  return `Bez ruční volby: ${name ?? "Nezařazeno"}`;
}

export const SOURCE_LABEL: Record<string, string> = { manual: "Ruční", work_sync: "Z práce", import: "Import" };

// ---------- pravidla ----------

export const RULE_TYPES: { value: RuleType; label: string; hint: string }[] = [
  { value: "merchant_contains", label: "Obchodník obsahuje", hint: "Část názvu obchodníka (nebo textu platby, když banka jméno nedává)." },
  { value: "merchant_exact", label: "Obchodník přesně", hint: "Celý název obchodníka – velikost písmen a diakritika nevadí." },
  { value: "description_contains", label: "Popis obsahuje", hint: "Část textu platby." },
  { value: "counterparty_account", label: "Účet protistrany", hint: "Číslo účtu (uloží se jen otisk, ne číslo)." },
  { value: "vs", label: "Variabilní symbol", hint: "1–10 číslic, úvodní nuly nevadí." },
];

export type RuleForm = {
  rule_type: RuleType;
  pattern: string;
  description: string;
  category_id: string;
  priority: string;
  direction: "" | Direction;
  account_id: string;
  amount_min: string;
  amount_max: string;
};

export const EMPTY_RULE: RuleForm = {
  rule_type: "merchant_contains", pattern: "", description: "", category_id: "", priority: "100",
  direction: "", account_id: "", amount_min: "", amount_max: "",
};

export function ruleToForm(rule: Rule): RuleForm {
  return {
    rule_type: rule.rule_type,
    pattern: rule.pattern ?? "", // u účtu protistrany se číslo neukládá → prázdné = beze změny
    description: rule.description ?? "",
    category_id: String(rule.category_id),
    priority: String(rule.priority),
    direction: rule.direction ?? "",
    account_id: rule.account_id === null ? "" : String(rule.account_id),
    amount_min: minorToInput(rule.amount_min_minor),
    amount_max: minorToInput(rule.amount_max_minor),
  };
}

export type RuleFormErrors = Partial<Record<"pattern" | "category_id" | "priority" | "amount", string>>;

/** Formulář → tělo POST/PATCH. U úpravy pravidla podle účtu protistrany prázdné číslo = beze změny vzoru. */
export function ruleBody(form: RuleForm, editing: Rule | null): { body: Record<string, unknown> | null; errors: RuleFormErrors } {
  const errors: RuleFormErrors = {};
  const keepPattern = editing !== null && form.rule_type === editing.rule_type && form.rule_type === "counterparty_account" && !form.pattern.trim();
  if (!form.pattern.trim() && !keepPattern) errors.pattern = "Vyplň, podle čeho se má pravidlo řídit.";
  if (form.rule_type === "vs" && form.pattern.trim() && !/^\d{1,10}$/.test(form.pattern.trim())) {
    errors.pattern = "Variabilní symbol má 1–10 číslic.";
  }
  if (!ID_RE.test(form.category_id)) errors.category_id = "Vyber kategorii.";
  const priority = Number(form.priority);
  if (!/^\d{1,5}$/.test(form.priority.trim()) || priority > 10000) errors.priority = "Priorita 0–10000.";
  const min = parseMinor(form.amount_min);
  const max = parseMinor(form.amount_max);
  if (Number.isNaN(min) || Number.isNaN(max)) errors.amount = "Částka jako 100 nebo 99,90.";
  else if (min !== null && max !== null && min > max) errors.amount = "„Od“ je větší než „do“.";
  if (Object.keys(errors).length) return { body: null, errors };
  const body: Record<string, unknown> = {
    rule_type: form.rule_type,
    description: form.description.trim() || null,
    category_id: Number(form.category_id),
    priority,
    direction: form.direction || null,
    account_id: form.account_id ? Number(form.account_id) : null,
    amount_min_minor: min,
    amount_max_minor: max,
  };
  if (!keepPattern) body.pattern = form.pattern.trim();
  return { body, errors };
}

/** Krátký popis omezení pravidla („jen výdaje · 100–500 Kč · účet Běžný“). */
export function ruleConstraints(rule: Rule, accounts: Account[]): string {
  const parts: string[] = [];
  if (rule.direction) parts.push(rule.direction === "in" ? "jen příjmy" : "jen výdaje");
  const lo = rule.amount_min_minor;
  const hi = rule.amount_max_minor;
  if (lo !== null && hi !== null) parts.push(`${formatMinor(lo, "CZK")}–${formatMinor(hi, "CZK")}`);
  else if (lo !== null) parts.push(`od ${formatMinor(lo, "CZK")}`);
  else if (hi !== null) parts.push(`do ${formatMinor(hi, "CZK")}`);
  if (rule.account_id !== null) {
    const account = accounts.find((a) => a.id === rule.account_id);
    parts.push(`účet ${account?.name ?? `#${rule.account_id}`}`);
  }
  return parts.join(" · ");
}

export const ACCOUNT_KIND_LABEL: Record<string, string> = {
  current: "Běžný účet",
  savings: "Spořicí účet",
  card: "Karta",
  cash: "Hotovost",
  other: "Jiný",
};
