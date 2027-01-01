"""MRK-266: souhrn přípravy na zkoušku – read-only spojení plánu přípravy (MRK-172) s kartičkami (MRK-238)
a testy (MRK-239) podle existujících vazeb na předmět a téma.

Kód jen sčítá existující záznamy: splněné bloky a hodiny z plánu, kartičky k opakování a výsledky testů
dodají moduly přes příspěvek `study_progress` (vypnutý modul = jeho část chybí). Žádný nový model znalostí,
žádné odhady šance na úspěch, žádné zápisy a nic do AI. Témata se párují bez ohledu na velikost písmen a mezery;
téma z plánu bez kartiček i otázek je označené, stejně jako téma zdroje, které v plánu není.
"""
from __future__ import annotations

import logging
from datetime import datetime

from module_contracts import StudyProgressRequest
from modules.school import exam_prep
from text_utils import days_left_cz, format_num_cz, plural_cz
from time_utils import now_local, utc_now

log = logging.getLogger(__name__)


def topic_key(topic: str | None) -> str:
    return " ".join((topic or "").split()).casefold()


def _hours(h: float) -> str:
    return f"{format_num_cz(h)} h"


def _plan(view: dict) -> dict | None:
    settings = view["settings"]
    if settings is None:
        return None
    status = view["status"]
    needed = float(settings["hours_needed"])
    done = float(status["done_hours"])
    return {
        "state": status["state"], "label": status["label"],
        "blocks_done": status["done"], "blocks_total": status["total"], "behind": status["behind"],
        "hours_needed": needed, "done_hours": done, "remaining_hours": max(0.0, round(needed - done, 2)),
        "text": f"{_hours(done)} z {_hours(needed)} odučeno, zbývá {_hours(max(0.0, round(needed - done, 2)))}",
    }


def _plan_topic_text(blocks: list[dict], key: str) -> str | None:
    mine = [b for b in blocks if topic_key(b["topic"]) == key]
    if not mine:
        return None
    done = sum(1 for b in mine if b["done"])
    return f"{done}/{len(mine)} {plural_cz(len(mine), 'blok', 'bloky', 'bloků')} splněno"


def build_summary(db, access, exam_id: int, now: datetime | None = None) -> dict:
    """`access` = ModuleAccess (registr dodá jádro – modul ho sám neimportuje). PrepError 404 = zkouška neexistuje."""
    now = now or utc_now()
    view = exam_prep.view(db, exam_id, now)  # PrepError(404), když zkouška neexistuje
    exam = view["exam"]
    today = now_local(now).date()
    plan_topics = list(view["settings"]["topics"]) if view["settings"] else []
    req = StudyProgressRequest(db=db, subject_id=exam["subject_id"], topics=tuple(plan_topics), today=today)

    parts, unavailable = [], []
    sources = sorted((src for _owner, src in access.contributions("study_progress")), key=lambda s: s.order)
    for src in sources:
        try:
            part = src.build(req)
        except Exception:  # jeden rozbitý zdroj nesmí shodit celý souhrn – označí se jako nedostupný
            log.exception("study_progress source %s failed", src.name)
            unavailable.append(src.name)
            continue
        if part is not None:
            parts.append(part)

    # Témata: nejdřív v pořadí plánu, pak ta, která má jen některý zdroj (abecedně).
    rows: dict[str, dict] = {}
    for t in plan_topics:
        rows.setdefault(topic_key(t), {"topic": t, "in_plan": True, "entries": []})
    extra: dict[str, dict] = {}
    for part in parts:
        for t in part.topics:
            key = topic_key(t.topic)
            if not key:
                continue
            row = rows.get(key) or extra.setdefault(key, {"topic": t.topic, "in_plan": False if plan_topics else None,
                                                         "entries": []})
            row["entries"].append({"source": part.key, "label": part.label, "text": t.text, "weak": t.weak})
    topics = []
    for key, row in [*rows.items(), *sorted(extra.items())]:
        topics.append({**row, "plan_text": _plan_topic_text(view["blocks"], key), "matched": bool(row["entries"])})

    exam_date = exam["exam_date"]
    days_left = (datetime.fromisoformat(exam_date).date() - today).days if exam_date else None
    return {
        "exam": exam,
        "days_left": days_left,
        "days_left_label": days_left_cz(days_left) if days_left is not None and days_left >= 0 else None,
        "plan": _plan(view),
        "sources": [{"key": p.key, "label": p.label, "href": p.href,
                     "metrics": [{"label": m.label, "value": m.value} for m in p.metrics],
                     "untopiced": p.untopiced,
                     "history": [{"label": m.label, "value": m.value} for m in p.history]} for p in parts],
        "topics": topics,
        "unavailable": unavailable,
    }
