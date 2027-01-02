"use client";

// MRK-255: kategoriální měsíční rozpočty – limit nastaví uživatel, čerpání a zůstatek spočítá Hub z ledgeru.
// Upozornění (blízko / přes limit) jen tady ve Finance UI; nic z toho nejde do AI ani draka (MRK-60).
import { useImperativeHandle, useState } from "react";

import { Button, Card, ErrorState, FormField, LoadingState, PageSection, Progress, StatusBadge, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatMinor, minorToInput, parseMinor } from "./ledgerLib";
import { monthLabel, shiftMonth } from "./overviewLib";
import { STATUS_TONE, alertText, budgetsPath, remainingText, type MonthBudgets } from "./budgetLib";

export type BudgetsHandle = { reload: () => Promise<void> };

const STATUS_LABEL = { ok: "V limitu", warning: "Blízko limitu", over: "Přes limit" } as const;

export function Budgets({ ref }: { ref?: React.Ref<BudgetsHandle> }) {
  const [month, setMonth] = useState<string | null>(null);
  const res = useApiResource<MonthBudgets>(budgetsPath(month));
  const data = res.data;
  const { reload, setData } = res;
  useImperativeHandle(ref, () => ({ reload }), [reload]);
  const [categoryId, setCategoryId] = useState<string>("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(limit: number | null, catId: number) {
    if (!data) return;
    setSaving(true);
    setError(null);
    try {
      const next = await apiJson<MonthBudgets>("/finance/budgets", jsonBody("PUT", { category_id: catId, month: data.month, limit_minor: limit }));
      setData(next);
      setCategoryId("");
      setAmount("");
    } catch (err) {
      setError(errorMessage(err, "Rozpočet se nepodařilo uložit."));
    } finally {
      setSaving(false);
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const limit = parseMinor(amount);
    if (!categoryId) return setError("Vyber kategorii.");
    if (limit === null || Number.isNaN(limit) || limit <= 0) return setError("Zadej kladnou částku, např. 5000 nebo 1 250,50.");
    void save(limit, Number(categoryId));
  }

  const alert = data ? alertText(data.budgets) : null;
  return (
    <PageSection
      labelledBy="finance-budgets"
      title={data ? `Rozpočty · ${monthLabel(data.month)}` : "Rozpočty"}
      actions={
        data ? (
          <span className="flex items-center gap-1">
            <Button size="sm" variant="ghost" aria-label="Rozpočty o měsíc zpět" onClick={() => setMonth(shiftMonth(data.month, -1))}>
              ‹
            </Button>
            <Button size="sm" variant="ghost" aria-label="Rozpočty o měsíc dopředu" onClick={() => setMonth(shiftMonth(data.month, 1))}>
              ›
            </Button>
          </span>
        ) : null
      }
    >
      {res.loading && !data ? (
        <LoadingState lines={2} label="Načítám rozpočty…" />
      ) : res.status === "error" || !data ? (
        <ErrorState message="Rozpočty se nepodařilo načíst." onRetry={() => void res.reload()} retrying={res.refreshing} />
      ) : (
        <div className="space-y-4" aria-busy={res.refreshing || saving || undefined}>
          {alert ? (
            <p role="status" className="rounded-sm border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-ink">
              {alert}
            </p>
          ) : null}
          {data.budgets.length === 0 ? (
            <p className="text-sm text-ink-muted">Pro tenhle měsíc nemáš nastavený žádný limit.</p>
          ) : (
            <ul className="grid gap-3 md:grid-cols-2" aria-label="Rozpočty kategorií">
              {data.budgets.map((b) => (
                <li key={b.category_id}>
                  <Card className="space-y-2">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate text-sm font-semibold text-ink">{b.name}</span>
                      <StatusBadge tone={STATUS_TONE[b.status]}>{STATUS_LABEL[b.status]}</StatusBadge>
                    </div>
                    <Progress value={b.pct} label={`Čerpání ${b.name}`} tone={STATUS_TONE[b.status]} />
                    <p className="flex flex-wrap justify-between gap-x-3 text-xs text-ink-muted">
                      <span className="tabular-nums">
                        {formatMinor(b.spent_minor, data.currency)} z {formatMinor(b.limit_minor, data.currency)} ({b.pct} %)
                      </span>
                      <span>{remainingText(b, data.currency)}</span>
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setCategoryId(String(b.category_id));
                          setAmount(minorToInput(b.limit_minor));
                        }}
                      >
                        Upravit
                      </Button>
                      <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(null, b.category_id)}>
                        Zrušit od {monthLabel(data.month).toLowerCase()}
                      </Button>
                    </div>
                  </Card>
                </li>
              ))}
            </ul>
          )}
          {data.unbudgeted.length ? (
            <p className="text-xs text-ink-muted">
              Bez limitu: {data.unbudgeted.map((u) => `${u.name} ${formatMinor(u.spent_minor, data.currency)}`).join(" · ")}
            </p>
          ) : null}
          {data.other_currency_count ? (
            <p className="text-xs text-ink-muted">Výdaje v jiné měně se do rozpočtů v Kč nepočítají: {data.other_currency_count}.</p>
          ) : null}
          <form onSubmit={submit} className="flex flex-col gap-2 sm:flex-row sm:items-end" aria-label="Nastavit rozpočet">
            <FormField label="Výdajová oblast" className="flex-1">
              {(p) => (
                <select {...p} value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className={fieldClass}>
                  <option value="">Vyber…</option>
                  {data.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField label={`Měsíční limit (Kč) od ${monthLabel(data.month).toLowerCase()}`} className="flex-1" error={error ?? undefined}>
              {(p) => <input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={fieldClass} />}
            </FormField>
            <Button type="submit" size="sm" busy={saving} busyLabel="Ukládám…">
              Uložit limit
            </Button>
          </form>
        </div>
      )}
    </PageSection>
  );
}
