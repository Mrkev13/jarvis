"use client";

import { ButtonLink, Card, CardHeader, LoadingState, MetricCard, StatGrid, TextLink } from "@/components/ui";
import type { ApiResource } from "@/hooks/useApiResource";
import { compactNumber, pct, type WotStats } from "@/lib/wotStats";

/** MRK-153: karta „Dnes ve WoT“ – souhrn dne, grafy a období na /wot/stats. Vyčleněno z app/wot/page.tsx. */
export function TodayStatsCard({ todayStats }: { todayStats: ApiResource<WotStats> }) {
  return (
    <Card as="section" aria-labelledby="wot-today-stats" data-section="wot-today-stats">
      <CardHeader
        title={<span id="wot-today-stats">Dnes ve WoT</span>}
        description="Automaticky z Wargaming API – bitvy, hodnocení a zdroje v čase."
        actions={<ButtonLink href="/wot/stats" size="sm" variant="secondary">Statistiky a grafy</ButtonLink>}
      />
      {todayStats.data ? (
        todayStats.data.summary.battles > 0 ? (
          <StatGrid cols={4}>
            <MetricCard label="Bitvy" value={todayStats.data.summary.battles.toLocaleString("cs-CZ")} />
            <MetricCard label="Výhry" value={pct(todayStats.data.summary.win_rate)} />
            <MetricCard label="Ø damage" value={compactNumber(todayStats.data.summary.avg_damage)} />
            <MetricCard label="Hodnocení" value={todayStats.data.rating_now?.toLocaleString("cs-CZ") ?? "–"}
              hint={todayStats.data.rating_change ? `${todayStats.data.rating_change > 0 ? "+" : ""}${todayStats.data.rating_change} dnes` : undefined} />
          </StatGrid>
        ) : (
          <p className="text-sm text-ink-muted">Dnes zatím žádné bitvy{todayStats.data.rating_now ? ` · hodnocení ${todayStats.data.rating_now.toLocaleString("cs-CZ")}` : ""}.</p>
        )
      ) : todayStats.status === "error" ? (
        <p className="text-sm text-ink-muted">Statistiky se nepodařilo načíst.</p>
      ) : (
        <LoadingState lines={1} label="Načítám dnešní statistiky…" />
      )}
      {/* další účty (druhý účet hráče) – jen ty, které dnes hrály */}
      {todayStats.data?.other_accounts?.some((o) => o.battles > 0) ? (
        <ul className="mt-3 space-y-1 text-sm" data-wot-other-accounts>
          {todayStats.data.other_accounts.filter((o) => o.battles > 0).map((o) => (
            <li key={o.id} className="flex flex-wrap items-baseline gap-x-2 text-ink-2">
              <TextLink href={`/wot/stats?period=today&account=${o.id}`}>{o.label}</TextLink>
              <span className="tabular-nums">{o.battles.toLocaleString("cs-CZ")} bitev · výhry {pct(o.win_rate)} · Ø damage {compactNumber(o.avg_damage)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}
