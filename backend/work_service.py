"""Zápis odpracované směny – jediná cesta pro REST (`POST /work/session`) i potvrzenou akci AI (MRK-225).

Dřív měly `main.add_work_session` a `tools.add_work_session` vlastní kopii stejné logiky (validace, audit,
přepočet automatických cílů). MRK-60: práce do Finance nezapisuje – `sync_to_finance` je vždy False.
"""
from __future__ import annotations

from datetime import date

from activity_service import delta_dict, log_activity
from goal_history_service import compute_goal_progress_and_value, ensure_goal_progress_snapshot
from models import Goal, WorkSession
from text_utils import format_hours_cz

# Automatické cíle, které odpracované hodiny ovlivní.
AFFECTED_GOAL_SOURCES = ("work_month_hours", "finance_balance")
_DELTA_FIELDS = ["date", "hours", "project", "description", "hourly_rate", "sync_to_finance"]


def _summary(hours: float, project: str | None, description: str | None) -> str:
    text = f"Práce {format_hours_cz(hours)}"
    if project:
        text = f"{text} – {project}"
    if description:
        text = f"{text} ({description})"
    return text


def stage_work_session(db, *, day: date, hours: float, project: str, hourly_rate: float,
                       description: str = "", user_context: str = "manual") -> WorkSession:
    """Přidá směnu + audit do transakce volajícího (bez commitu). MRK-240: časovač ji tak uloží v jedné transakci
    se svou událostí; volající po commitu zavolá `refresh_automatic_goals`."""
    item = WorkSession(
        date=day,
        hours=hours,
        project=project,
        hourly_rate=hourly_rate,
        description=description,
        sync_to_finance=False,
    )
    db.add(item)
    db.flush()
    log_activity(
        db, "work", "create", _summary(hours, project, description),
        entity_type="WorkSession", entity_id=item.id,
        delta=delta_dict(None, item, _DELTA_FIELDS),
        user_context=user_context,
    )
    return item


def create_work_session(db, *, day: date, hours: float, project: str, hourly_rate: float,
                        description: str = "", user_context: str = "manual") -> WorkSession:
    """Založí směnu a zaloguje ji (jeden commit), pak přepočítá dotčené automatické cíle."""
    item = stage_work_session(db, day=day, hours=hours, project=project, hourly_rate=hourly_rate,
                              description=description, user_context=user_context)
    db.commit()
    db.refresh(item)
    refresh_automatic_goals(db, user_context)
    return item


def refresh_automatic_goals(db, user_context: str) -> int:
    """Snapshot průběhu automatických cílů z práce; změnu procent zaloguje. Vrací počet nových snapshotů."""
    goals = (
        db.query(Goal)
        .filter((Goal.tracking_type == "automatic") | (Goal.tracking_type == "Automatic"))
        .filter(Goal.source.in_(AFFECTED_GOAL_SOURCES))
        .all()
    )
    changed = 0
    for g in goals:
        before_pct, _ = compute_goal_progress_and_value(db, g)
        if ensure_goal_progress_snapshot(db, g):
            after_pct, _ = compute_goal_progress_and_value(db, g)
            if before_pct != after_pct:
                log_activity(
                    db, "goals", "snapshot",
                    f"Cíl '{g.title}' {before_pct}% → {after_pct}%",
                    entity_type="Goal", entity_id=g.id,
                    user_context=user_context,
                )
            changed += 1
    if changed:
        db.commit()
    return changed


def earnings(item: WorkSession) -> float:
    return round(item.hours * item.hourly_rate, 2)
