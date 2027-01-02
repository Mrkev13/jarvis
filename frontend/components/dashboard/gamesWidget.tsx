"use client";

/** Widget „Hry“ Řídicího centra (WoT, MFF, WoW) – vyčleněný beze změny z widgets.tsx (P16). */
import { Card, CardHeader, LoadingState, Progress, TextLink } from "@/components/ui";
import { formatNumber } from "@/lib/format";
import { cx } from "@/lib/ui";
import { useShows } from "./useShows";
import type { WidgetProps } from "./widgets";

const fmt0 = (v: number) => formatNumber(v, 0);

export function GamesWidget({ data, loading, index }: WidgetProps) {
  const shows = useShows();
  const wot = data?.wot;
  const mff = data?.mff;
  const wow = data?.wow;
  const gameCount = ["wot", "mff", "wow"].filter((m) => shows(m)).length;
  return (
    <Card index={index} aria-labelledby="games-title">
      <CardHeader
        title={<span id="games-title">Hry</span>}
        icon="gamepad"
        actions={
          <>
            {shows("wot") ? <TextLink href="/wot">WoT →</TextLink> : null}
            {shows("mff") ? <TextLink href="/mff">MFF →</TextLink> : null}
            {shows("wow") ? <TextLink href="/wow">WoW →</TextLink> : null}
          </>
        }
      />
      {loading ? (
        <LoadingState lines={2} />
      ) : (
        <div className={cx("grid gap-3 text-sm", gameCount === 2 ? "md:grid-cols-2" : gameCount === 3 ? "md:grid-cols-3" : null)}>
          {shows("wot") ? (
            <div className="rounded-[var(--radius-control)] border border-line-subtle bg-surface-2 p-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-medium text-ink">World of Tanks</span>
                {wot?.credits !== undefined && wot.credits !== null ? (
                  <span className="text-xs tabular-nums text-ink-muted">{formatNumber(wot.credits, 0)} kreditů</span>
                ) : null}
              </div>
              {wot?.top_grinds?.length ? (
                wot.top_grinds.slice(0, 2).map((g) => (
                  <div key={g.id} className="flex justify-between gap-2">
                    <span className="min-w-0 truncate text-ink-2">{g.tank}</span>
                    <span className="shrink-0 tabular-nums text-ink-muted">{formatNumber(g.xp_remaining, 0)} XP</span>
                  </div>
                ))
              ) : (
                <p className="text-xs text-ink-muted">Žádné aktivní grindy.</p>
              )}
            </div>
          ) : null}
          {shows("mff") ? (
            <div className="rounded-[var(--radius-control)] border border-line-subtle bg-surface-2 p-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-medium text-ink">Marvel Future Fight</span>
                {mff ? <span className="text-xs text-ink-muted">{mff.tracked_characters} sledovaných</span> : null}
              </div>
              {mff ? (
                <>
                  <div className="flex justify-between gap-2">
                    <span className="text-ink-muted">T4 postavy</span>
                    <span className="tabular-nums text-ink">{mff.t4_count}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-ink-muted">Vysoká priorita</span>
                    <span className="tabular-nums text-ink">{mff.priority_count}</span>
                  </div>
                  <div className="mt-2 flex items-center gap-3">
                    <Progress
                      size="sm"
                      value={mff.average_build_completeness}
                      label={`Průměrná rozpracovanost buildů ${mff.average_build_completeness} %`}
                      className="flex-1"
                    />
                    <span className="text-xs tabular-nums text-ink-muted">{mff.average_build_completeness} %</span>
                  </div>
                </>
              ) : (
                <p className="text-xs text-ink-muted">Žádné postavy.</p>
              )}
            </div>
          ) : null}
          {shows("wow") ? (
            <div className="rounded-[var(--radius-control)] border border-line-subtle bg-surface-2 p-3" data-dashboard-wow="">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-medium text-ink">World of Warcraft</span>
                {wow ? <span className="text-xs text-ink-muted">{wow.summary.characters} postav</span> : null}
              </div>
              {wow?.collection ? (
                <>
                  <WowStat label="Mounti" value={wow.collection.mounts} delta={wow.week.mounts} />
                  <WowStat label="Achievement body" value={wow.collection.achievement_points} delta={wow.week.achievement_points} />
                  <div className="flex justify-between gap-2">
                    <span className="text-ink-muted">Chci získat</span>
                    <span className="tabular-nums text-ink">{wow.open_wishes}</span>
                  </div>
                </>
              ) : wow && wow.summary.characters ? (
                <div className="flex justify-between gap-2">
                  <span className="text-ink-muted">Nejvyšší level</span>
                  <span className="tabular-nums text-ink">{wow.summary.max_level}</span>
                </div>
              ) : (
                <p className="text-xs text-ink-muted">Žádné postavy.</p>
              )}
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}

/** MRK-128: řádek WoW sbírky – počet a změna za týden. */
function WowStat({ label, value, delta }: { label: string; value: number | null; delta: number | null }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-ink-muted">{label}</span>
      <span className="tabular-nums text-ink">
        {value == null ? "–" : fmt0(value)}
        {delta ? <span className={cx("ml-1.5 text-xs", delta > 0 ? "text-success" : "text-warning")}>{delta > 0 ? `+${delta}` : `−${Math.abs(delta)}`}</span> : null}
      </span>
    </div>
  );
}
