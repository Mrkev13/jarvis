"""Hlídací pravidlo Školy `school.exam_unpracticed`: zkouška brzy a nic neprocvičeno (Proactive Engine, bez AI).

Otevřená zkouška zítra až za `days_before` dní (výchozí 3; v den zkoušky už ne) a za posledních `lookback_days` dní (výchozí 7) žádné procvičení:
- žádný splněný blok přípravy na tuto zkoušku (den bloku v okně; splněno tady nebo hotová připomínka bloku),
- žádné opakování kartiček z balíčku předmětu ani dokončený test z předmětu (core bridge `practice_bridge` – jen
  zapnuté moduly Kartičky / Testy).
Jedno upozornění na zkoušku; jakmile se procvičí (nebo zkouška proběhne / uzavře se), engine ho sám vyřeší.
"""
from __future__ import annotations

from datetime import timedelta

import reminder_service
from models import Exam, Reminder
from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.school.models import ExamPrep, ExamPrepBlock
from practice_bridge import practiced_subject_ids
from statuses import EXAM_OPEN_STATUSES
from text_utils import days_left_cz, format_date_cz, plural_cz
from time_utils import local_day_bounds_utc

DAYS_RANGE = (1, 30)
LOOKBACK_RANGE = (1, 30)


def _when(days_left: int) -> str:
    """„zítra“, „za 3 dny“, „za 5 dní“."""
    return days_left_cz(days_left) if days_left <= 1 else f"za {days_left} {plural_cz(days_left, 'den', 'dny', 'dní')}"


def _clamp(value, lo, hi) -> int:
    return int(min(hi, max(lo, value)))


def _prep_done_exam_ids(db, exam_ids: list[int], first_day, last_day) -> set[int]:
    rows = (db.query(ExamPrep.exam_id, ExamPrepBlock.done_at, Reminder.status)
            .join(ExamPrepBlock, ExamPrepBlock.prep_id == ExamPrep.id)
            .outerjoin(Reminder, Reminder.id == ExamPrepBlock.reminder_id)
            .filter(ExamPrep.exam_id.in_(exam_ids), ExamPrepBlock.day >= first_day, ExamPrepBlock.day <= last_day))
    return {eid for eid, done_at, r_status in rows if done_at is not None or r_status == reminder_service.STATUS_DONE}


def unpracticed_alerts(ctx: WatchContext) -> list[WatchAlert]:
    days = _clamp(ctx.params.get("days_before", 3), *DAYS_RANGE)
    lookback = _clamp(ctx.params.get("lookback_days", 7), *LOOKBACK_RANGE)
    exams = [e for e in (ctx.db.query(Exam)
                         .filter(Exam.exam_date.isnot(None), Exam.exam_date > ctx.today,  # v den zkoušky už pozdě
                                 Exam.exam_date <= ctx.today + timedelta(days=days))
                         .order_by(Exam.exam_date, Exam.id).all())
             if (e.status or "").strip().lower() in EXAM_OPEN_STATUSES]
    if not exams:
        return []
    first_day = ctx.today - timedelta(days=lookback)
    prepped = _prep_done_exam_ids(ctx.db, [e.id for e in exams], first_day, ctx.today)
    practiced = practiced_subject_ids(ctx.db, local_day_bounds_utc(first_day)[0])
    out = []
    for e in exams:
        if e.id in prepped or e.subject_id in practiced:
            continue
        left = (e.exam_date - ctx.today).days
        subject = e.subject.name if e.subject else ""
        name = f"{subject}: {e.title}" if subject and subject not in e.title else e.title
        out.append(WatchAlert(
            dedupe_key=f"exam_unpracticed:{e.id}", area="school",
            title=f"Zkouška {_when(left)}, nic neprocvičeno: {name}",
            message=(f"{name} – {format_date_cz(e.exam_date)} ({_when(left)}). Za posledních {lookback} dní "
                     "žádný splněný blok přípravy, kartičky ani test z předmětu. Zkus aspoň krátké opakování."),
            severity="important" if left == 1 else "warning", notification_type="exam_unpracticed",
            source_type="exam", source_id=e.id, action_url=f"/school?exam={e.id}",
            expires_at=local_day_bounds_utc(e.exam_date)[1],
        ))
    return out


UNPRACTICED_RULE = WatchRule(
    id="school.exam_unpracticed", label="Zkouška brzy a nic neprocvičeno",
    description="Blíží se zkouška a poslední dny žádný blok přípravy, kartičky ani test z předmětu.",
    area="school", evaluate=unpracticed_alerts, severity="warning", interval_minutes=60, cooldown_hours=24,
    push=True, params={"days_before": 3, "lookback_days": 7},
)
