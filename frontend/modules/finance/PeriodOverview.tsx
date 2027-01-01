"use client";

// MRK-270: roční přehled / vlastní období Financí nad ledgerem – GET /finance/overview/period. Jen Finance UI:
// žádné AI ani drak; čísla počítá backend (stejná pravidla jako měsíc: bez zrušených řádků, převody zvlášť,
// měny odděleně), tady se jen zobrazují.
import Link from "next/link";
import { useImperativeHandle, useState } from "react";

import { Button, Card, ErrorState, FormField, fieldClass, LoadingState, MetricCard, PageSection, StatGrid } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { formatDate } from "@/lib/format";
import { formatMinor } from "./ledgerLib";
import { barPercent } from "./overviewLib";
import {
  customPeriodError, monthRowLabel, periodCategoryHref, periodPath, periodTitle,
  type PeriodOverview as Period, type PeriodSelection,
} from "./periodLib";

export type PeriodOverviewHandle = { reload: () => Promise<void> };

export function PeriodOverview({ ref }: { ref?: React.Ref<PeriodOverviewHandle> }) {
  const [sel, setSel] = useState<PeriodSelection>({ kind: "year", year: null }); // null = aktuální rok (Praha)
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const path = periodPath(sel);
  const res = useApiResource<Period>(path);
  const o = res.data;
  const { reload } = res;
  useImperativeHandle(ref, () => ({ reload }), [reload]);
  const customError = sel.kind === "custom" ? customPeriodError(from, to) : null;
  const year = o?.kind === "year" && o.year !== null ? o.year : null;

  function applyCustom(event: React.FormEvent) {
    event.preventDefault();
    if (!customPeriodError(from, to)) setSel({ kind: "custom", from, to });
  }

  return (
    <PageSection
      labelledBy="finance-period"
      title={o && path ? `Období · ${periodTitle(o)}` : "Roční přehled a období"}
      description="Příjmy, výdaje a cashflow po měsících. Převody a zrušené řádky se nepočítají, měny zvlášť."
      actions={
        sel.kind === "year" && year !== null ? (
          <span className="flex items-center gap-1">
            <Button size="sm" variant="ghost" aria-label="Předchozí rok" onClick={() => setSel({ kind: "year", year: year - 1 })}>
              ‹
            </Button>
            <Button size="sm" variant="ghost" aria-label="Další rok" onClick={() => setSel({ kind: "year", year: year + 1 })}>
              ›
            </Button>
          </span>
        ) : null
      }
    >
      <div className="space-y-4" data-finance-period="">
        <div className="flex flex-wrap items-end gap-3">
          <div role="radiogroup" aria-label="Druh období" className="flex gap-1">
            <Button size="sm" variant={sel.kind === "year" ? "primary" : "secondary"} role="radio" aria-checked={sel.kind === "year"}
              onClick={() => setSel({ kind: "year", year })}>
              Rok
            </Button>
            <Button size="sm" variant={sel.kind === "custom" ? "primary" : "secondary"} role="radio" aria-checked={sel.kind === "custom"}
              onClick={() => { if (sel.kind !== "custom") { setSel({ kind: "custom", from, to }); } }}>
              Vlastní období
            </Button>
          </div>
          {sel.kind === "custom" ? (
            <form className="flex flex-wrap items-end gap-2" onSubmit={applyCustom} aria-label="Vlastní období">
              <FormField label="Od">
                {(p) => <input {...p} type="date" className={fieldClass} value={from} onChange={(e) => setFrom(e.target.value)} data-period-from="" />}
              </FormField>
              <FormField label="Do">
                {(p) => <input {...p} type="date" className={fieldClass} value={to} onChange={(e) => setTo(e.target.value)} data-period-to="" />}
              </FormField>
              <Button type="submit" size="sm" disabled={Boolean(customError)}>Zobrazit</Button>
            </form>
          ) : null}
        </div>
        {sel.kind === "custom" && customError && (from || to) ? (
          <p className="text-xs text-warning" role="status">{customError}</p>
        ) : null}

        {!path ? (
          <p className="text-sm text-ink-muted">Vyber období od–do (nejvýš 36 měsíců).</p>
        ) : res.loading && !o ? (
          <LoadingState lines={3} label="Načítám přehled období…" />
        ) : res.status === "error" || !o ? (
          <ErrorState message={res.error || "Přehled období se nepodařilo načíst."} onRetry={() => void reload()} retrying={res.refreshing} />
        ) : (
          <div className="space-y-4" aria-busy={res.refreshing || undefined}>
            <StatGrid cols={3}>
              <MetricCard label="Příjmy" tone="success" value={formatMinor(o.totals.income_minor, o.currency)} />
              <MetricCard label="Výdaje" value={formatMinor(o.totals.expenses_minor, o.currency)} />
              <MetricCard
                className="col-span-2 md:col-span-1"
                label="Cashflow"
                tone={o.totals.net_minor > 0 ? "success" : o.totals.net_minor < 0 ? "danger" : "neutral"}
                value={formatMinor(o.totals.net_minor, o.currency, true)}
              />
            </StatGrid>
            {o.is_empty ? <p className="text-sm text-ink-muted" data-period-empty="">V tomhle období žádné transakce.</p> : null}

            <Card as="section" aria-labelledby="finance-period-months">
              <h3 id="finance-period-months" className="mb-3 text-sm font-semibold text-ink">Po měsících</h3>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[22rem] text-sm tabular-nums" data-period-months="">
                  <thead>
                    <tr className="text-left text-xs text-ink-muted">
                      <th scope="col" className="py-1 pr-2 font-medium">Měsíc</th>
                      <th scope="col" className="py-1 pr-2 text-right font-medium">Příjmy</th>
                      <th scope="col" className="py-1 pr-2 text-right font-medium">Výdaje</th>
                      <th scope="col" className="py-1 text-right font-medium">Cashflow</th>
                    </tr>
                  </thead>
                  <tbody>
                    {o.months.map((m) => (
                      <tr key={m.month} className={m.future ? "text-ink-faint" : "text-ink"} data-period-month={m.month}>
                        <th scope="row" className="py-1 pr-2 text-left font-normal">{monthRowLabel(m)}</th>
                        <td className="py-1 pr-2 text-right">{formatMinor(m.totals.income_minor, o.currency)}</td>
                        <td className="py-1 pr-2 text-right">{formatMinor(m.totals.expenses_minor, o.currency)}</td>
                        <td className="py-1 text-right">{formatMinor(m.totals.net_minor, o.currency, true)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-line font-semibold text-ink" data-period-total="">
                      <th scope="row" className="py-1 pr-2 text-left">Celkem</th>
                      <td className="py-1 pr-2 text-right">{formatMinor(o.totals.income_minor, o.currency)}</td>
                      <td className="py-1 pr-2 text-right">{formatMinor(o.totals.expenses_minor, o.currency)}</td>
                      <td className="py-1 text-right">{formatMinor(o.totals.net_minor, o.currency, true)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              {o.totals.transfers_in_minor || o.totals.transfers_out_minor ? (
                <p className="mt-2 text-xs text-ink-muted">
                  Převody mezi účty (mimo příjmy a výdaje): dovnitř {formatMinor(o.totals.transfers_in_minor, o.currency)}, ven{" "}
                  {formatMinor(o.totals.transfers_out_minor, o.currency)}.
                </p>
              ) : null}
            </Card>

            <div className="grid gap-4 md:grid-cols-2">
              <Card as="section" aria-labelledby="finance-period-categories">
                <h3 id="finance-period-categories" className="mb-3 text-sm font-semibold text-ink">Výdaje podle kategorií</h3>
                {o.by_category.length === 0 ? (
                  <p className="text-sm text-ink-muted">V tomhle období žádné výdaje.</p>
                ) : (
                  <ul className="space-y-1" aria-label="Výdaje za období podle kategorií">
                    {o.by_category.map((c) => (
                      <li key={c.category_id ?? "rest"}>
                        <Link href={periodCategoryHref(o, c.category_id)} className="group flex min-h-10 flex-col justify-center rounded-sm py-1 focus-visible:outline-2">
                          <span className="flex items-baseline justify-between gap-3 text-sm">
                            <span className="min-w-0 truncate text-ink group-hover:underline">{c.name}</span>
                            <span className="shrink-0 tabular-nums text-ink">{formatMinor(c.amount_minor, o.currency)}</span>
                          </span>
                          <span className="mt-1 block h-1.5 rounded-full bg-surface-2" aria-hidden="true">
                            <span className="block h-full rounded-full bg-accent"
                              style={{ width: `${barPercent(c.amount_minor, o.by_category[0].amount_minor)}%` }} />
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <Card as="section" aria-labelledby="finance-period-largest">
                <h3 id="finance-period-largest" className="mb-3 text-sm font-semibold text-ink">Největší výdaje</h3>
                {o.largest_expenses.length === 0 ? (
                  <p className="text-sm text-ink-muted">Žádné výdaje.</p>
                ) : (
                  <ol className="space-y-1" aria-label="Nejvyšší výdaje za období">
                    {o.largest_expenses.map((t) => (
                      <li key={t.id}>
                        <Link href={`/finance/transactions?transaction=${t.id}`}
                          className="group flex min-h-10 items-center justify-between gap-3 rounded-sm py-1 text-sm focus-visible:outline-2">
                          <span className="min-w-0">
                            <span className="block truncate text-ink group-hover:underline">{t.title}</span>
                            <span className="text-xs text-ink-muted">{formatDate(t.booked_on)} · {t.category_name}</span>
                          </span>
                          <span className="shrink-0 tabular-nums text-ink">{formatMinor(t.amount_minor, o.currency)}</span>
                        </Link>
                      </li>
                    ))}
                  </ol>
                )}
              </Card>
            </div>

            {o.other_currencies.length ? (
              <ul aria-label="Ostatní měny za období" className="space-y-1 text-xs text-ink-muted" data-period-currencies="">
                {o.other_currencies.map((c) => (
                  <li key={c.currency}>
                    {c.currency} (bez převodu): příjmy {formatMinor(c.income_minor, c.currency)}, výdaje{" "}
                    {formatMinor(c.expenses_minor, c.currency)}, cashflow {formatMinor(c.net_minor, c.currency, true)}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </div>
    </PageSection>
  );
}
