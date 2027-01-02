"use client";

import { GameImage } from "@/components/games/GameImage";
import { medalRank } from "@/lib/wotHangar";
import type { masterySummary } from "@/lib/wot";

/** MRK-138: síň slávy – každý tank s Mkem jako medaile (bronz / stříbro / zlato podle počtu). Vyčleněno z app/wot/page.tsx. */
export function MasteryHall({ byTank }: { byTank: ReturnType<typeof masterySummary>["byTank"] }) {
  return byTank.length > 0 ? (
    <ul className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4" aria-label="Mka podle tanků">
      {byTank.slice(0, 12).map((t, i) => (
        <li
          key={t.tank}
          data-medal={medalRank(t.count)}
          className="wot-medal flex min-w-0 items-center gap-2 rounded-[var(--radius-control)] border border-line-subtle bg-surface-2 py-1.5 pl-1.5 pr-2.5 text-sm text-ink"
          style={{ ["--i" as string]: Math.min(i, 11) } as React.CSSProperties}
        >
          <MedalIcon rank={medalRank(t.count)} />
          <GameImage kind="tank" name={t.tank} size="xs" />
          <span className="min-w-0 flex-1 truncate">{t.tank}</span>
          {t.count > 1 ? <span className="font-semibold tabular-nums text-ink-muted">×{t.count}</span> : null}
        </li>
      ))}
      {byTank.length > 12 ? (
        <li className="self-center text-sm text-ink-muted">+{byTank.length - 12} dalších</li>
      ) : null}
    </ul>
  ) : (
    <p className="mt-3 text-sm text-ink-muted">Zatím žádné Mko. Přidej první tlačítkem Přidat Mko níže.</p>
  );
}

/** MRK-138: medaile síně slávy – vlastní SVG (hvězda ve věnci), ne grafika Wargamingu. */
function MedalIcon({ rank }: { rank: "bronze" | "silver" | "gold" }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" className={`wot-medal-icon wot-medal-${rank} shrink-0`}>
      <path d="M8 1h8l-2 6h-4z" className="wot-medal-ribbon" />
      <circle cx="12" cy="14.5" r="8" className="wot-medal-disc" />
      <path d="M12 9.5l1.5 3.1 3.4.5-2.5 2.4.6 3.4-3-1.6-3 1.6.6-3.4-2.5-2.4 3.4-.5z" className="wot-medal-star" />
    </svg>
  );
}
