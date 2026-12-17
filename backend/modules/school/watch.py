"""MRK-170: hlídací pravidla Školy pro Proactive Engine (docs/proactive-engine.md). Deterministická, bez AI.

- `school.absence_limit`: zbývá poslední povolená absence / vyčerpáno / překročeno (stejný výpočet jako karta
  předmětu a Dnes – `progress.warnings`, splněný zápočet se nehlídá)
- `school.deadline_collision`: ve stejný den víc zkoušek, nebo zkouška a odevzdání úkolu (horizont v parametrech)
"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, time, timedelta

from models import Assignment, Exam
from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.school import progress
from statuses import ASSIGNMENT_DONE_STATUSES, EXAM_OPEN_STATUSES
from text_utils import days_left_cz, format_date_cz

ABSENCE_SEVERITY = {"last": "warning", "exhausted": "important", "exceeded": "important"}
ABSENCE_TITLES = {"last": "Zbývá poslední absence", "exhausted": "Vyčerpané absence",
                  "exceeded": "Překročený limit absencí"}


def absence_alerts(ctx: WatchContext) -> list[WatchAlert]:
    out = []
    for s, a in progress.warnings(ctx.db, ctx.today):
        out.append(WatchAlert(
            # úroveň v klíči: zhoršení (last → exhausted) je nový problém s novým pushem, staré se samo vyřeší
            dedupe_key=f"school_absence:{s.id}:{a.level}", area="school",
            title=f"{ABSENCE_TITLES[a.level]}: {s.name}",
            message=progress.warning_text(s.name, a) or "",
            severity=ABSENCE_SEVERITY[a.level], notification_type="absence_limit",
            source_type="subject", source_id=s.id, action_url=f"/school?subject={s.id}", expires_at=None,
        ))
    return out


def _open_exam(e: Exam) -> bool:
    return (e.status or "").strip().lower() in EXAM_OPEN_STATUSES


def _open_assignment(a: Assignment) -> bool:
    return (a.status or "").strip().lower() not in ASSIGNMENT_DONE_STATUSES


def collision_alerts(ctx: WatchContext) -> list[WatchAlert]:
    horizon = min(180, max(1, int(ctx.params.get("horizon_days", 21))))  # stejný rozsah jako Nastavení
    last = ctx.today + timedelta(days=horizon)
    exams: dict = defaultdict(list)
    assignments: dict = defaultdict(list)
    for e in (ctx.db.query(Exam).filter(Exam.exam_date.isnot(None), Exam.exam_date >= ctx.today,
                                        Exam.exam_date <= last).order_by(Exam.exam_date, Exam.id).all()):
        if _open_exam(e):
            exams[e.exam_date].append(e)
    if exams:
        for a in (ctx.db.query(Assignment).filter(Assignment.due_date.in_(list(exams)))
                  .order_by(Assignment.due_date, Assignment.id).all()):
            if _open_assignment(a):
                assignments[a.due_date].append(a)
    out = []
    for day, day_exams in sorted(exams.items()):
        day_assignments = assignments.get(day, [])
        if len(day_exams) < 2 and not day_assignments:
            continue
        days_left = (day - ctx.today).days
        names = [e.title for e in day_exams] + [f"odevzdání: {a.title}" for a in day_assignments]
        if len(day_exams) >= 2:
            title = f"{len(day_exams)} zkoušky ve stejný den" if len(day_exams) < 5 else f"{len(day_exams)} zkoušek ve stejný den"
            severity = "important" if days_left <= 7 else "warning"
        else:
            title = "Zkouška a odevzdání ve stejný den"
            severity = "warning"
        out.append(WatchAlert(
            dedupe_key=f"school_collision:{day.isoformat()}", area="school",
            title=f"{title} ({format_date_cz(day)})",
            message=f"{format_date_cz(day)} ({days_left_cz(days_left)}): {', '.join(names)}. "
                    "Rozvrhni si přípravu dopředu.",
            severity=severity, notification_type="deadline_collision",
            source_type="exam", source_id=day_exams[0].id, action_url=f"/school?exam={day_exams[0].id}",
            expires_at=datetime.combine(day + timedelta(days=1), time(0, 0)),
        ))
    return out


ABSENCE_RULE = WatchRule(
    id="school.absence_limit", label="Limit absencí",
    description="Předmět s limitem absencí: zbývá poslední, žádná nezbývá nebo je limit překročený.",
    area="school", evaluate=absence_alerts, severity="important", interval_minutes=60, cooldown_hours=72,
    push=True,
)
COLLISION_RULE = WatchRule(
    id="school.deadline_collision", label="Kolize termínů",
    description="Ve stejný den víc zkoušek, nebo zkouška a odevzdání úkolu.",
    area="school", evaluate=collision_alerts, severity="important", interval_minutes=60, cooldown_hours=72,
    push=True, params={"horizon_days": 21},
)
