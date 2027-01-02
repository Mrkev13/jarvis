import { CONTEXT_UNAVAILABLE, contextSummary, type AnswerContext } from "@/lib/answerContext";

/**
 * MRK-265: které oblasti a read nástroje Jarvis pro odpověď opravdu použil a kde data chyběla. Jen názvy
 * z registrů Hubu (žádný prompt, obsah ani výsledky nástrojů). U odpovědi z historie metadata nejsou → řekne to.
 */
export function AnswerContextDetails({ context, fromHistory }: { context?: AnswerContext | null; fromHistory: boolean }) {
  if (!context && !fromHistory) return null;
  return (
    <details className="group text-xs text-ink-muted" data-answer-context="">
      <summary className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70">
        <span aria-hidden="true" className="transition-transform group-open:rotate-90">›</span>
        Použitý kontext{context ? <span className="text-ink-faint">· {contextSummary(context)}</span> : null}
      </summary>
      {context ? (
        <div className="mt-1 space-y-1 pl-4">
          <p>
            <span className="text-ink-faint">Oblasti: </span>
            {context.modules.length ? context.modules.join(", ") : "žádná data modulů"}
          </p>
          <p>
            <span className="text-ink-faint">Nástroje: </span>
            {context.tools.length
              ? context.tools.map((t, i) => (
                <span key={t.name} data-context-tool={t.name}>
                  {i ? ", " : ""}{t.label}{t.empty ? <span className="text-warning"> (bez dat)</span> : null}
                </span>
              ))
              : "žádné – stačil aktuální stav Hubu"}
          </p>
        </div>
      ) : (
        <p className="mt-1 pl-4" data-answer-context-unavailable="">{CONTEXT_UNAVAILABLE}</p>
      )}
    </details>
  );
}
