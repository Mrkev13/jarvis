"use client";

import Link from "next/link";
import { Card, CardHeader, ErrorState, LoadingState, MetricCard, StatGrid } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { normalizeStats, trendLabel, trendTone } from "@/lib/weeklyStats";

/**
 * Týdenní statistiky: hodiny práce / studia / her, splněné návyky a termíny, trend proti minulému týdnu ve stejném
 * rozsahu. Všechno spočítal Hub (bez AI); Jarvis v přehledu dostává tatáž hotová čísla. Finance tu nejsou (MRK-60).
 */
export function WeeklyStatsCard({ weekStart }: { weekStart: string | null }) {
  const resource = useApiResource<unknown>(weekStart ? `/weekly-review/stats?week_start=${weekStart}` : "/weekly-review/stats");
  const data = resource.data ? normalizeStats(resource.data) : null;

  if (resource.loading) return <LoadingState lines={2} label="Načítám statistiky týdne…" />;
  if (resource.status === "error" || !data) {
    return <ErrorState message={resource.error ?? "Statistiky se nepodařilo načíst."} onRetry={() => void resource.reload()} />;
  }
  if (!data.stats.length) return null; // prázdný týden – přehled sám říká, že je málo dat

  return (
    <Card aria-labelledby="weekly-stats-title" data-weekly-stats>
      <CardHeader
        title={<span id="weekly-stats-title">Statistiky týdne</span>}
        icon="target"
        description={data.partial ? "Týden ještě běží – srovnání s minulým týdnem ve stejném rozsahu." : "Srovnání s předchozím týdnem."}
      />
      <StatGrid cols={3}>
        {data.stats.map((s) => (
          <Link
            key={s.key}
            href={s.href}
            data-weekly-stat={s.key}
            data-trend={s.trend}
            className="block rounded-[var(--radius-control)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          >
            <MetricCard
              className="h-full transition-colors hover:border-accent/40"
              label={s.label}
              value={s.value}
              unit={s.unit || undefined}
              trend={trendLabel(s) || undefined}
              trendTone={trendTone(s.trend)}
              hint={[s.prev !== null ? `minule ${s.prev}` : "", s.note].filter(Boolean).join(" · ") || undefined}
            />
          </Link>
        ))}
      </StatGrid>
    </Card>
  );
}
