// MRK-265: náhled použitého kontextu odpovědi Jarvise. Sestavuje ho backend (answer_context.py) jen z názvů
// vlastních registrů; tady pojistka tvaru – nic jiného než krátké texty se nezobrazí.

export type AnswerContextTool = { name: string; label: string; empty: boolean };
export type AnswerContext = { modules: string[]; tools: AnswerContextTool[] };

const MAX = 20;
const text = (v: unknown, max = 60): string | null =>
  typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;

/** Z odpovědi `/chat` (`context`). Neplatný tvar → null (UI pak náhled neukáže). */
export function answerContextFrom(raw: unknown): AnswerContext | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { modules?: unknown; tools?: unknown };
  if (!Array.isArray(r.modules) || !Array.isArray(r.tools)) return null;
  const modules = r.modules.map((m) => text(m)).filter((m): m is string => m !== null).slice(0, MAX);
  const tools: AnswerContextTool[] = [];
  for (const t of r.tools.slice(0, MAX)) {
    if (!t || typeof t !== "object") continue;
    const o = t as { name?: unknown; label?: unknown; empty?: unknown };
    const name = text(o.name, 80);
    const label = text(o.label);
    if (name && label && /^[a-z0-9_]+$/.test(name)) tools.push({ name, label, empty: o.empty === true });
  }
  return { modules, tools };
}

/** Krátké shrnutí do souhrnu `<details>`. */
export function contextSummary(ctx: AnswerContext): string {
  const n = ctx.tools.length;
  const tools = n === 0 ? "bez nástrojů" : n === 1 ? "1 nástroj" : n < 5 ? `${n} nástroje` : `${n} nástrojů`;
  return ctx.modules.length ? `${ctx.modules.length} ${ctx.modules.length === 1 ? "oblast" : ctx.modules.length < 5 ? "oblasti" : "oblastí"} · ${tools}` : tools;
}

export const CONTEXT_UNAVAILABLE = "U starší odpovědi se přehled použitého kontextu neukládá – není k dispozici.";
