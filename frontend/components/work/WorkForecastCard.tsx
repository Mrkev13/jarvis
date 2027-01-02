"use client";

/**
 * MRK-269: Práce → Odhad výdělku tento měsíc. Skutečnost (uložené směny do dneška) je oddělená od orientačního
 * odhadu do konce měsíce – podle tempa nebo podle zadaného scénáře hodin. Odhad se nikam neukládá.
 */
import { useEffect, useState } from "react";
import { Card, CardHeader, ErrorState, FormField, fieldClass, LoadingState, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { formatCzkExact, formatHours } from "@/lib/format";
import { basisText, forecastPath, MAX_SCENARIO_HOURS, parseScenarioHours, type WorkForecast } from "@/lib/workForecast";

export function WorkForecastCard({ version }: { version?: unknown }) {
  const [raw, setRaw] = useState("");
  const scenario = parseScenarioHours(raw);
  const res = useApiResource<WorkForecast>(forecastPath(scenario), { debounceMs: 300 });
  const f = res.data;
  const { reload } = res;

  useEffect(() => {
    if (version !== undefined) void reload();
    // jen při změně uložených směn (version), ne při každém renderu
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  const invalid = raw.trim() !== "" && scenario === null;

  return (
    <Card as="section" aria-labelledby="work-forecast-title" data-work-forecast="">
      <CardHeader
        title={<span id="work-forecast-title">Výdělek tento měsíc</span>}
        description="Skutečnost z uložených směn. Odhad do konce měsíce je jen orientační – nic se neukládá."
      />
      {res.loading && !f ? (
        <LoadingState lines={2} className="mt-3" />
      ) : res.error && !f ? (
        <ErrorState message={res.error} onRetry={() => void reload()} className="mt-3" />
      ) : f ? (
        <div className="mt-3 space-y-3">
          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-line bg-surface-2 px-3 py-2" data-forecast-actual="">
              <dt className="text-xs text-ink-muted">Skutečně · do dneška</dt>
              <dd className="text-lg font-semibold text-ink">{formatCzkExact(f.actual.earnings)}</dd>
              <dd className="text-xs text-ink-muted">
                {formatHours(f.actual.hours)} · {f.actual.shifts} {f.actual.shifts === 1 ? "směna" : f.actual.shifts >= 2 && f.actual.shifts <= 4 ? "směny" : "směn"}
                {f.actual.rates.length > 1 ? ` · sazby ${f.actual.rates.join(" / ")} Kč/h` : ""}
              </dd>
            </div>
            <div className="rounded-lg border border-dashed border-line px-3 py-2" data-forecast-estimate="">
              <dt className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                Odhad · celý měsíc <StatusBadge tone="info">Orientační</StatusBadge>
              </dt>
              <dd className="text-lg font-semibold text-ink">
                {f.estimate_total ? `≈ ${formatCzkExact(f.estimate_total.earnings)}` : "—"}
              </dd>
              <dd className="text-xs text-ink-muted">
                {f.estimate_total ? `≈ ${formatHours(f.estimate_total.hours)} celkem` : "bez odhadu"}
              </dd>
            </div>
          </dl>
          {f.scheduled_ahead.shifts ? (
            <p className="text-xs text-ink-2" data-forecast-ahead="">
              Zapsáno dopředu: {formatHours(f.scheduled_ahead.hours)} ({formatCzkExact(f.scheduled_ahead.earnings)}) –{" "}
              {f.scenario ? "zahrnuto ve scénáři." : "v odhadu započteno jednou."}
            </p>
          ) : null}
          <p className="text-xs text-ink-muted" data-forecast-basis="">{basisText(f)}</p>
          {f.status === "current" ? (
            <FormField
              label="Scénář: kolik hodin ještě odpracuješ do konce měsíce"
              hint="Včetně směn zapsaných dopředu. Nech prázdné pro odhad podle dosavadního tempa."
              error={invalid ? `Zadej číslo 0–${MAX_SCENARIO_HOURS}.` : undefined}
            >
              {(props) => (
                <input
                  {...props}
                  inputMode="decimal"
                  className={fieldClass}
                  value={raw}
                  placeholder="např. 24"
                  onChange={(e) => setRaw(e.target.value)}
                  data-forecast-scenario=""
                />
              )}
            </FormField>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
