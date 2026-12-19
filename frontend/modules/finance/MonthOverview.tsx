"use client";

// MRK-66: měsíční přehled Financí nad ledgerem – deterministická čísla z GET /finance/overview, žádné rady.
import Link from "next/link";
import { useImperativeHandle, useState } from "react";

import { Button, Card, ErrorState, LoadingState, MetricCard, PageSection, StatGrid, TextLink } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { formatDate } from "@/lib/format";
import { formatMinor } from "./ledgerLib";
import { barPercent, categoryHref, differenceText, monthLabel, overviewPath, shiftMonth, type MonthOverview as Overview } from "./overviewLib";

export type MonthOverviewHandle = { reload: () => Promise<void> };

/** `ref.reload()` = načíst znovu po zápisu na stránce (přidání/smazání transakce), vybraný měsíc zůstává. */
export function MonthOverview({ ref }: { ref?: React.Ref<MonthOverviewHandle> }) {
  const [month, setMonth] = useState<string | null>(null); // null = aktuální měsíc (podle serveru, Praha)
  const res = useApiResource<Overview>(overviewPath(month));
  const o = res.data;
  const { reload } = res;
  useImperativeHandle(ref, () => ({ reload }), [reload]);

  return (
    <PageSection
      labelledBy="finance-overview"
      title={o ? `Přehled · ${monthLabel(o.month)}` : "Přehled měsíce"}
      actions={
        o ? (
          <span className="flex items-center gap-1">
            <Button size="sm" variant="ghost" aria-label="Předchozí měsíc" onClick={() => setMonth(shiftMonth(o.month, -1))}>
              ‹
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Další měsíc"
              disabled={o.is_current}
              onClick={() => setMonth(shiftMonth(o.month, 1))}
            >
              ›
            </Button>
          </span>
        ) : null
      }
    >
      {res.loading && !o ? (
        <LoadingState lines={3} label="Načítám přehled…" />
      ) : res.status === "error" || !o ? (
        <ErrorState message="Přehled měsíce se nepodařilo načíst." onRetry={() => void res.reload()} retrying={res.refreshing} />
      ) : (
        <div className="space-y-4" aria-busy={res.refreshing || undefined}>
          <StatGrid cols={3}>
            <MetricCard
              label="Příjmy"
              tone="success"
              value={formatMinor(o.totals.income_minor, o.currency)}
              hint={differenceText(o.difference.income_minor, o.currency, o.previous.month)}
            />
            <MetricCard
              label="Výdaje"
              value={formatMinor(o.totals.expenses_minor, o.currency)}
              hint={differenceText(o.difference.expenses_minor, o.currency, o.previous.month)}
            />
            <MetricCard
              className="col-span-2 md:col-span-1"
              label="Cashflow"
              tone={o.totals.net_minor > 0 ? "success" : o.totals.net_minor < 0 ? "danger" : "neutral"}
              value={formatMinor(o.totals.net_minor, o.currency, true)}
              hint={differenceText(o.difference.net_minor, o.currency, o.previous.month)}
            />
          </StatGrid>
          {o.totals.transfers_in_minor || o.totals.transfers_out_minor ? (
            <p className="text-xs text-ink-muted">
              Převody mezi účty se do příjmů ani výdajů nepočítají: dovnitř {formatMinor(o.totals.transfers_in_minor, o.currency)}, ven{" "}
              {formatMinor(o.totals.transfers_out_minor, o.currency)}.
            </p>
          ) : null}

          {o.review.uncategorized || o.review.possible_duplicate ? (
            <ul aria-label="Ke kontrole" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {o.review.uncategorized ? (
                <li>
                  <TextLink href="/finance/transactions?review=uncategorized">Nezařazené: {o.review.uncategorized}</TextLink>
                </li>
              ) : null}
              {o.review.possible_duplicate ? (
                <li>
                  <TextLink href="/finance/transactions?review=possible_duplicate">Možné duplicity: {o.review.possible_duplicate}</TextLink>
                </li>
              ) : null}
            </ul>
          ) : null}

          <div className="grid gap-4 md:grid-cols-2">
            <Card as="section" aria-labelledby="finance-by-category">
              <h3 id="finance-by-category" className="mb-3 text-sm font-semibold text-ink">
                Výdaje podle kategorií
              </h3>
              {o.by_category.length === 0 ? (
                <p className="text-sm text-ink-muted">V tomhle měsíci žádné výdaje.</p>
              ) : (
                <ul className="space-y-1" aria-label="Výdaje podle kategorií">
                  {o.by_category.map((c) => (
                    <li key={c.category_id ?? "rest"}>
                      <Link href={categoryHref(o, c.category_id)} className="group flex min-h-10 flex-col justify-center rounded-sm py-1 focus-visible:outline-2">
                        <span className="flex items-baseline justify-between gap-3 text-sm">
                          <span className="min-w-0 truncate text-ink group-hover:underline">{c.name}</span>
                          <span className="shrink-0 tabular-nums text-ink">{formatMinor(c.amount_minor, o.currency)}</span>
                        </span>
                        <span className="mt-1 block h-1.5 rounded-full bg-surface-2" aria-hidden="true">
                          <span
                            className="block h-full rounded-full bg-accent"
                            style={{ width: `${barPercent(c.amount_minor, o.by_category[0].amount_minor)}%` }}
                          />
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card as="section" aria-labelledby="finance-largest">
              <h3 id="finance-largest" className="mb-3 text-sm font-semibold text-ink">
                Největší výdaje
              </h3>
              {o.largest_expenses.length === 0 ? (
                <p className="text-sm text-ink-muted">Žádné výdaje.</p>
              ) : (
                <ol className="space-y-1" aria-label="Největší výdaje">
                  {o.largest_expenses.map((t) => (
                    <li key={t.id}>
                      <Link
                        href={`/finance/transactions?transaction=${t.id}`}
                        className="group flex min-h-10 items-center justify-between gap-3 rounded-sm py-1 text-sm focus-visible:outline-2"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-ink group-hover:underline">{t.title}</span>
                          <span className="text-xs text-ink-muted">
                            {formatDate(t.booked_on)} · {t.category_name}
                          </span>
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
            <ul aria-label="Jiné měny" className="space-y-1 text-xs text-ink-muted">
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
    </PageSection>
  );
}
