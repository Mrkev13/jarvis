"use client";

import { Suspense, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Button,
  ButtonLink,
  ContentContainer,
  Drawer,
  EmptyState,
  ErrorState,
  FilterBar,
  FilterSelect,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  StatusBadge,
  TextLink,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { cx } from "@/lib/ui";
import {
  ACCOUNTS_PATH,
  CATEGORIES_PATH,
  EMPTY_FILTERS,
  LEDGER_PATH,
  SOURCE_LABEL,
  activeFilterCount,
  categoryOptions,
  fallbackText,
  filtersFromSearch,
  formatMinor,
  ledgerQuery,
  originText,
  type Account,
  type Category,
  type LedgerDetail,
  type LedgerFilters,
  type LedgerPage,
  type LedgerRow,
} from "@/modules/finance/ledgerLib";

/**
 * MRK-65: transakce Financí – filtry (účet, období, kategorie, směr, kontrola, import), hledání, ruční kategorie
 * přímo v řádku a detail s původem kategorie (ruční / pravidlo / Nezařazeno). Bez AI (MRK-60).
 */
export default function FinanceTransactionsPage() {
  return (
    <Suspense fallback={null}>
      <FinanceTransactionsFromUrl />
    </Suspense>
  );
}

/** Filtry z adresy (odkazy z přehledu, importu, hledání a „Co se změnilo“). `useSearchParams` místo
 *  `window.location`: při klientské navigaci (Link) se adresa mění až po vykreslení nové stránky. Jiný odkaz na
 *  stejnou stránku (jiné parametry) ji vykreslí znovu s novými filtry; stránka sama adresu nepřepisuje. */
function FinanceTransactionsFromUrl() {
  const search = useSearchParams().toString();
  return <FinanceTransactionsView key={search} search={search} />;
}

function FinanceTransactionsView({ search }: { search: string }) {
  const [initial] = useState(() => filtersFromSearch(search));
  const [filters, setFilters] = useState<LedgerFilters>(initial.filters);
  const [openId, setOpenId] = useState<number | null>(initial.transaction);
  const query = ledgerQuery(filters);
  const first = useApiResource<LedgerPage>(`${LEDGER_PATH}?${query}`, { debounceMs: 300 });
  const accounts = useApiResource<Account[]>(`${ACCOUNTS_PATH}?include_archived=true`);
  const categories = useApiResource<Category[]>(`${CATEGORIES_PATH}?include_archived=true`);

  // další stránky patří jen k aktuálnímu dotazu; úpravy řádků (kategorie) se drží zvlášť podle id
  const [more, setMore] = useState<{ query: string; rows: LedgerRow[]; cursor: string | null } | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [patched, setPatched] = useState<Record<number, LedgerRow>>({});
  const extra = more && more.query === query ? more : null;
  const rows = useMemo(
    () => [...(first.data?.transactions ?? []), ...(extra?.rows ?? [])].map((r) => patched[r.id] ?? r),
    [first.data, extra, patched],
  );
  const cursor = extra ? extra.cursor : (first.data?.next_cursor ?? null);

  const update = (patch: Partial<LedgerFilters>) => {
    setMoreError(null);
    setFilters((f) => ({ ...f, ...patch }));
  };

  async function loadMore() {
    if (moreBusy || !cursor) return;
    setMoreBusy(true);
    setMoreError(null);
    try {
      const page = await apiJson<LedgerPage>(`${LEDGER_PATH}?${ledgerQuery(filters, cursor)}`);
      setMore({ query, rows: [...(extra?.rows ?? []), ...page.transactions], cursor: page.next_cursor });
    } catch (err) {
      setMoreError(errorMessage(err, "Nepodařilo se načíst další transakce."));
    } finally {
      setMoreBusy(false);
    }
  }

  const accountList = accounts.data ?? [];
  const categoryList = categories.data ?? [];
  const accountName = (id: number) => accountList.find((a) => a.id === id)?.name ?? `Účet #${id}`;
  const onSaved = (row: LedgerRow) => setPatched((p) => ({ ...p, [row.id]: row }));

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · finance</HudLabel>}
        title="Transakce"
        subtitle="Všechny pohyby na účtech. Kategorii změníš přímo v řádku – pravidla ani další import ji pak nepřepíšou."
        actions={
          <div className="flex flex-wrap gap-2">
            <TextLink href="/finance">← Finance</TextLink>
            <ButtonLink href="/finance/settings" variant="secondary" size="sm">
              Nastavení
            </ButtonLink>
          </div>
        }
      />

      <FilterBar
        label="Filtry transakcí"
        className="mb-4"
        search={{ value: filters.q, onChange: (q) => update({ q }), placeholder: "Hledat v popisu a protistraně…", label: "Hledat transakce" }}
        activeCount={activeFilterCount(filters)}
        onReset={() => update(EMPTY_FILTERS)}
        result={first.data ? `${rows.length}${cursor ? "+" : ""} transakcí` : null}
      >
        <FilterSelect
          label="Účet"
          value={filters.account}
          onChange={(account) => update({ account })}
          options={[{ value: "", label: "Všechny" }, ...accountList.map((a) => ({ value: String(a.id), label: a.name }))]}
        />
        <FilterSelect
          label="Kategorie"
          value={filters.category}
          onChange={(category) => update({ category })}
          options={[{ value: "", label: "Všechny" }, ...categoryOptions(categoryList, Number(filters.category) || null)]}
        />
        <FilterSelect
          label="Směr"
          value={filters.direction}
          onChange={(direction) => update({ direction: direction as LedgerFilters["direction"] })}
          options={[
            { value: "", label: "Příjmy i výdaje" },
            { value: "out", label: "Výdaje" },
            { value: "in", label: "Příjmy" },
          ]}
        />
        <FilterSelect
          label="Ke kontrole"
          value={filters.review}
          onChange={(review) => update({ review: review as LedgerFilters["review"] })}
          options={[
            { value: "", label: "Vše" },
            { value: "uncategorized", label: "Nezařazené" },
            { value: "possible_duplicate", label: "Možná duplicita" },
          ]}
        />
        <DateField label="Od" value={filters.from} onChange={(from) => update({ from })} />
        <DateField label="Do" value={filters.to} onChange={(to) => update({ to })} />
        <label className="flex min-h-9 items-center gap-2 text-sm text-ink-2 pointer-coarse:min-h-11">
          <input type="checkbox" checked={filters.showVoided} onChange={(e) => update({ showVoided: e.target.checked })} />
          Zobrazit zrušené
        </label>
        {filters.importId ? (
          <Button size="sm" variant="ghost" onClick={() => update({ importId: "" })}>
            Jen import #{filters.importId} ✕
          </Button>
        ) : null}
      </FilterBar>

      {first.status === "loading" && !first.data ? (
        <LoadingState lines={5} label="Načítám transakce…" />
      ) : first.status === "error" && !first.data ? (
        <ErrorState message={first.error ?? "Transakce se nepodařilo načíst."} onRetry={() => void first.reload()} />
      ) : rows.length === 0 ? (
        <EmptyState>
          {activeFilterCount(filters) ? "Filtrům nic neodpovídá." : "Zatím tu nejsou žádné transakce. Nahraj výpis v Importu."}
        </EmptyState>
      ) : (
        <>
          <ul aria-label="Transakce" className="space-y-2">
            {rows.map((row) => (
              <TransactionRow
                key={row.id}
                row={row}
                accountName={accountName(row.account_id)}
                categories={categoryList}
                onOpen={() => setOpenId(row.id)}
                onSaved={onSaved}
              />
            ))}
          </ul>
          {moreError ? <ErrorState message={moreError} onRetry={() => void loadMore()} /> : null}
          {cursor ? (
            <div className="mt-4 flex justify-center">
              <Button onClick={() => void loadMore()} busy={moreBusy} busyLabel="Načítám…">
                Načíst další
              </Button>
            </div>
          ) : null}
        </>
      )}

      <TransactionDrawer key={openId ?? "closed"} id={openId} categories={categoryList} onClose={() => setOpenId(null)} onSaved={onSaved} />
    </ContentContainer>
  );
}

function DateField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <FormField label={label} className="min-w-[9rem] flex-1 sm:flex-none">
      {(props) => (
        <input {...props} type="date" value={value} onChange={(e) => onChange(e.target.value)} className={cx(fieldClass, "pointer-coarse:min-h-11")} />
      )}
    </FormField>
  );
}

async function saveCategory(id: number, categoryId: number | null): Promise<LedgerDetail> {
  return apiJson<LedgerDetail>(`${LEDGER_PATH}/${id}/category`, jsonBody("PUT", { category_id: categoryId }));
}

function TransactionRow({
  row,
  accountName,
  categories,
  onOpen,
  onSaved,
}: {
  row: LedgerRow;
  accountName: string;
  categories: Category[];
  onOpen: () => void;
  onSaved: (row: LedgerRow) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = row.counterparty_name || row.description || (row.direction === "in" ? "Příjem" : "Výdaj");

  async function change(value: string) {
    setBusy(true);
    setError(null);
    try {
      onSaved(await saveCategory(row.id, Number(value)));
    } catch (err) {
      setError(errorMessage(err, "Kategorii se nepodařilo uložit."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      className={cx(
        "rounded-card border border-line bg-surface p-3 md:p-4",
        row.voided && "opacity-60",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpen}
            className="max-w-full truncate text-left text-sm font-medium text-ink hover:text-accent-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          >
            {title}
          </button>
          <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-ink-muted">
            <span>{row.booked_on ? formatDate(row.booked_on) : "—"}</span>
            <span>{accountName}</span>
            {row.counterparty_name && row.description ? <span className="truncate">{row.description}</span> : null}
          </p>
        </div>
        <span
          className={cx("shrink-0 text-sm font-semibold tabular-nums", row.direction === "in" ? "text-success" : "text-ink")}
        >
          {formatMinor(row.amount_minor, row.currency, true)}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor={`tx-cat-${row.id}`}>
          Kategorie transakce {title}
        </label>
        <select
          id={`tx-cat-${row.id}`}
          value={row.category_id === null ? "" : String(row.category_id)}
          disabled={busy || row.voided}
          onChange={(e) => void change(e.target.value)}
          className={cx(fieldClass, "w-auto min-w-[10rem] max-w-full flex-1 sm:flex-none pointer-coarse:min-h-11")}
        >
          {row.category_id === null ? <option value="">Nezařazeno</option> : null}
          {categoryOptions(categories, row.category_id).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {row.overridden ? <StatusBadge tone="info">ruční</StatusBadge> : null}
        {row.possible_duplicate ? <StatusBadge tone="warning">možná duplicita</StatusBadge> : null}
        {row.voided ? <StatusBadge tone="neutral">zrušeno</StatusBadge> : null}
        {busy ? <span className="text-xs text-ink-muted">Ukládám…</span> : null}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-danger">
          {error}
        </p>
      ) : null}
    </li>
  );
}

function TransactionDrawer({
  id,
  categories,
  onClose,
  onSaved,
}: {
  id: number | null;
  categories: Category[];
  onClose: () => void;
  onSaved: (row: LedgerRow) => void;
}) {
  const detail = useApiResource<LedgerDetail>(id === null ? null : `${LEDGER_PATH}/${id}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const d = detail.data && detail.data.id === id ? detail.data : null;

  async function clearOverride() {
    if (!d) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveCategory(d.id, null);
      detail.setData(saved);
      onSaved(saved);
    } catch (err) {
      setError(errorMessage(err, "Nepodařilo se zrušit ruční volbu."));
    } finally {
      setBusy(false);
    }
  }

  const category = d ? categories.find((c) => c.id === d.category_id) : undefined;
  const rows: [string, React.ReactNode][] = d
    ? [
        ["Částka", formatMinor(d.amount_minor, d.currency, true)],
        ["Zaúčtováno", d.booked_on ? formatDate(d.booked_on) : "—"],
        ...(d.value_on && d.value_on !== d.booked_on ? ([["Valuta", formatDate(d.value_on)]] as [string, string][]) : []),
        ["Účet", d.account_name ?? "—"],
        ["Protistrana", [d.counterparty_name, d.counterparty_account_masked].filter(Boolean).join(" · ") || "—"],
        ["Popis", d.description || "—"],
        ["Symboly", [d.vs && `VS ${d.vs}`, d.ks && `KS ${d.ks}`, d.ss && `SS ${d.ss}`].filter(Boolean).join(" · ") || "—"],
        ["Zdroj", d.import ? `Import #${d.import.id}` : (SOURCE_LABEL[d.source] ?? d.source)],
        ["Kategorie", `${d.category_name}${category?.archived ? " (archivovaná)" : ""}`],
        ["Odkud kategorie je", originText(d.category_origin)],
      ]
    : [];
  const fallback = d ? fallbackText(d.category_origin) : null;

  return (
    <Drawer open={id !== null} onClose={onClose} title="Detail transakce" description={d?.counterparty_name || d?.description || undefined}>
      {detail.status === "loading" && !d ? (
        <LoadingState lines={4} label="Načítám detail…" />
      ) : detail.status === "error" && !d ? (
        <ErrorState message={detail.error ?? "Detail se nepodařilo načíst."} onRetry={() => void detail.reload()} />
      ) : d ? (
        <div className="space-y-4">
          <dl className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
            {rows.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-ink-muted">{k}</dt>
                <dd className="min-w-0 break-words text-ink">{v}</dd>
              </div>
            ))}
          </dl>
          {d.possible_duplicate ? (
            <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-ink-2">
              Možná duplicita: podobná platba (stejná částka, ±3 dny) už je zapsaná. Nic se nesloučilo – zkontroluj ji.
            </p>
          ) : null}
          {d.voided ? <p className="text-xs text-ink-muted">Transakce je zrušená a nepočítá se do součtů.</p> : null}
          {fallback ? (
            <div className="space-y-2 rounded-lg border border-line p-3">
              <p className="text-xs text-ink-muted">{fallback}</p>
              <Button size="sm" variant="secondary" busy={busy} busyLabel="Ruším…" onClick={() => void clearOverride()}>
                Zrušit ruční volbu
              </Button>
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Drawer>
  );
}
