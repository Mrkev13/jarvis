// MRK-255: rozpočty kategorií pro ui-check-sections/mrk-255-finance-budgets.mjs; /__mock/finance-budgets/reset je vrátí.
// Tvar `GET/PUT /finance/budgets` (backend/modules/finance/budgets.py). Čerpání je pevné syntetické (bez ledgeru).
const CATEGORIES = [
  { id: 1, name: "Bydlení" }, { id: 2, name: "Doprava" }, { id: 3, name: "Nákupy" }, { id: 4, name: "Potraviny" },
];
const SPENT = { 4: [123457, 3], 2: [45000, 2] }; // category_id → [haléře, počet] – stejné pro každý měsíc
let limits = []; // { category_id, valid_from: "RRRR-MM", limit_minor | null }

function monthBudgets(month) {
  const effective = new Map();
  for (const b of [...limits].sort((a, c) => a.valid_from.localeCompare(c.valid_from))) {
    if (b.valid_from <= month) effective.set(b.category_id, b);
  }
  const budgets = [];
  for (const [cid, b] of effective) {
    if (b.limit_minor === null) continue;
    const [spent, count] = SPENT[cid] ?? [0, 0];
    budgets.push({ budget_id: cid, category_id: cid, name: CATEGORIES.find((c) => c.id === cid).name, valid_from: b.valid_from,
      limit_minor: b.limit_minor, spent_minor: spent, remaining_minor: b.limit_minor - spent, count,
      pct: Math.round((100 * spent) / b.limit_minor),
      status: spent > b.limit_minor ? "over" : spent * 100 >= b.limit_minor * 80 ? "warning" : "ok" });
  }
  budgets.sort((a, c) => c.pct - a.pct || a.name.localeCompare(c.name));
  const unbudgeted = Object.entries(SPENT).filter(([cid]) => !budgets.some((b) => b.category_id === Number(cid)))
    .map(([cid, [spent, count]]) => ({ category_id: Number(cid), name: CATEGORIES.find((c) => c.id === Number(cid)).name, spent_minor: spent, count }))
    .sort((a, c) => c.spent_minor - a.spent_minor);
  return { month, currency: "CZK", budgets, unbudgeted,
    totals: { limit_minor: budgets.reduce((a, b) => a + b.limit_minor, 0), spent_minor: budgets.reduce((a, b) => a + b.spent_minor, 0) },
    other_currency_count: 1, categories: CATEGORIES };
}

export default function financeBudgetsRoutes({ url, req, body, respond, ACTION_DELAY_MS }) {
  if (url.pathname === "/__mock/finance-budgets/reset") { limits = []; return respond(200, { ok: true }, 0), true; }
  if (url.pathname !== "/finance/budgets") return;
  if (req.method === "GET") {
    const month = url.searchParams.get("month") ?? "2026-10";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return respond(422, { detail: "Neplatný měsíc (čekám RRRR-MM)." }, 60), true;
    return respond(200, monthBudgets(month), 100), true;
  }
  if (req.method === "PUT") {
    if (!CATEGORIES.some((c) => c.id === body?.category_id)) return respond(422, { detail: "Rozpočet jde nastavit jen výdajové kategorii nejvyšší úrovně." }, 60), true;
    if (body.limit_minor !== null && !(Number.isInteger(body.limit_minor) && body.limit_minor > 0)) return respond(422, { detail: "Limit musí být kladná částka." }, 60), true;
    const row = limits.find((b) => b.category_id === body.category_id && b.valid_from === body.month);
    if (row) row.limit_minor = body.limit_minor;
    else limits.push({ category_id: body.category_id, valid_from: body.month, limit_minor: body.limit_minor });
    return respond(200, monthBudgets(body.month), ACTION_DELAY_MS), true;
  }
}
