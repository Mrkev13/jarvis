"""MRK-265: bezpečný náhled použitého kontextu odpovědi Jarvise – jen metadata, žádný obsah.

Z existujících údajů jednoho požadavku (souhrn rozhodnutí `ai_feedback.AnswerTrace` + názvy read toolů a to, zda
vrátily data) sestaví, které moduly a nástroje byly pro odpověď opravdu použité a kde data chyběla:

- moduly = sekce CURRENT STATE, které model dostal, + oblasti zavolaných read toolů (lidské názvy z registru),
- nástroje = read tooly, které model v tomto požadavku skutečně zavolal (pořadí volání), s příznakem „bez dat",
- **nikdy** raw prompt, argumenty toolů, výsledky, systémové instrukce, reasoning ani secrets – jen názvy z
  vlastních registrů (neznámý název se zahodí, nic od modelu se nepropíše),
- **Finance nikdy** (MRK-60): oblast Finance se vynechá i kdyby se v souhrnu objevila.

Neukládá se nic navíc: náhled existuje jen v odpovědi /chat (v historii konverzace k dispozici není – UI to řekne).
"""
from __future__ import annotations

import json

from finance_ai_policy import AI_EXCLUDED_AREAS

# Oblasti jádra / sekce kontextu bez vlastního modulu → lidský název.
CORE_LABELS = {
    "date": "Datum a čas", "memory": "Paměť Jarvise", "activity": "Aktivita", "notifications": "Notifikace",
    "reminders": "Připomínky", "goals": "Cíle", "planner": "Plán dne",
}
TOOL_LABELS = {
    "get_memories": "paměť", "get_recent_activity": "nedávná aktivita", "get_notifications": "notifikace",
    "get_notification_summary": "přehled notifikací", "get_reminders": "připomínky", "get_goals": "cíle",
    "get_goals_summary": "přehled cílů", "get_goal_progress_history": "historie postupu cíle",
    "get_school_assignments": "školní úkoly", "get_school_exams": "zkoušky", "get_school_subjects": "předměty",
    "get_work_summary": "přehled práce", "get_work_sessions": "pracovní směny",
}
MAX_ITEMS = 20


def _area_labels() -> dict[str, str]:
    from module_registry import MODULES

    out = dict(CORE_LABELS)
    for m in MODULES:
        for area in (*getattr(m, "context_areas", ()), m.id):
            out.setdefault(area, m.label)
    return out


def is_empty_result(text: str) -> bool:
    """Read tool vrátil prázdný výsledek nebo chybu (stejné pravidlo jako „Hub k tomu nemá data" v MRK-257)."""
    try:
        data = json.loads(text)
    except (TypeError, ValueError):
        return False
    if isinstance(data, list):
        return not data
    if isinstance(data, dict):
        items = data.get("items")
        return "error" in data or (isinstance(items, list) and not items and not data.get("total"))
    return False


def summarize(trace: dict | None, tools: list[tuple[str, str]] | None = None) -> dict | None:
    """`{"modules": [...], "tools": [{"name", "label", "empty"}]}` nebo None, když souhrn chybí."""
    if not isinstance(trace, dict):
        return None
    from tool_registry import TOOLS_BY_NAME

    labels = _area_labels()
    empty = {name for name, text in (tools or []) if name and is_empty_result(text)}
    used: list[str] = []
    for rnd in trace.get("rounds") or []:
        for name in rnd if isinstance(rnd, list) else []:
            spec = TOOLS_BY_NAME.get(name) if isinstance(name, str) else None
            if spec is None or spec.is_write or name in used or any(a in AI_EXCLUDED_AREAS for a in spec.areas):
                continue
            used.append(name)
    areas: list[str] = []
    for area in [*(trace.get("context") or []), *(a for n in used for a in TOOLS_BY_NAME[n].areas)]:
        if isinstance(area, str) and area not in AI_EXCLUDED_AREAS and area in labels and labels[area] not in areas:
            areas.append(labels[area])
    tool_items = [{"name": n, "label": TOOL_LABELS.get(n) or labels.get(TOOLS_BY_NAME[n].areas[0], n) if TOOLS_BY_NAME[n].areas
                   else TOOL_LABELS.get(n, n), "empty": n in empty} for n in used]
    return {"modules": areas[:MAX_ITEMS], "tools": tool_items[:MAX_ITEMS]}
