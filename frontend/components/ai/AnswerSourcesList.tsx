import Link from "next/link";
import { sourceAgeLabel, type AnswerSources } from "@/lib/answerSources";
import { cx } from "@/lib/ui";

/**
 * MRK-257: ověřené zdroje pod odpovědí Jarvise. Odkazy skládá a ověřuje server (záznam existuje a model ho v tomto
 * požadavku opravdu dostal) – text modelu nic nepřidá. Fakt (záznam) vs. výpočet Hubu vs. chybějící data.
 */
export function AnswerSourcesList({ data }: { data: AnswerSources }) {
  return (
    <div className="space-y-1.5" data-answer-sources="">
      {data.sources.length ? (
        <>
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-faint">Zdroje v Hubu</p>
          <ul className="flex flex-wrap gap-1.5" aria-label="Zdroje odpovědi">
            {data.sources.map((s) => (
              <li key={`${s.kind}-${s.id}`} className="min-w-0 max-w-full">
                <Link
                  href={s.href}
                  className={cx(
                    "inline-flex min-h-9 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border px-2.5 py-1 text-xs transition-colors",
                    "border-line-subtle bg-surface-2/60 text-ink hover:border-accent/50 hover:text-accent",
                    s.stale && "border-warning/50",
                  )}
                  data-source-kind={s.kind}
                  data-source-stale={s.stale ? "" : undefined}
                  title={s.subtitle || undefined}
                >
                  <span className="shrink-0 text-ink-muted">{s.kindLabel}{s.basis === "computed" ? " · výpočet" : ""}</span>
                  <span className="min-w-0 break-words font-medium">{s.title}</span>
                  <span className={cx("shrink-0", s.stale ? "text-warning" : "text-ink-faint")}>{sourceAgeLabel(s)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {data.missing.length ? (
        <p className="text-xs text-ink-muted" data-answer-missing="">
          V Hubu se nenašla data: {data.missing.join(", ")}.
        </p>
      ) : null}
    </div>
  );
}
