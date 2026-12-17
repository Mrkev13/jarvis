"""MRK-171: most Škola → hlídání v jiných modulech (stejný vzor jako `device_greeting_bridge`).

Moduly se navzájem neimportují (MRK-21). Pravidlo „hraní před zkouškou“ patří modulu Počítač (čas ve hrách),
termíny zkoušek mu dává jádro přes tuhle funkci – jen když je Škola dostupná. Vrací jen to, co pravidlo potřebuje
(id, název, předmět, datum), bez AI. Import registru je líný (registr importuje integrace modulů → cyklus).
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta

from models import Exam
from statuses import EXAM_OPEN_STATUSES


@dataclass(frozen=True)
class UpcomingExam:
    id: int
    title: str
    subject: str
    exam_date: date


def upcoming_exams(db, today: date, days: int, access=None) -> list[UpcomingExam]:
    """Otevřené zkoušky od dneška do `today + days` (včetně), nejbližší první. Vypnutá Škola → []."""
    if access is None:
        from module_registry import current_access
        access = current_access()
    if not access.is_available("school"):
        return []
    rows = (db.query(Exam)
            .filter(Exam.exam_date.isnot(None), Exam.exam_date >= today,
                    Exam.exam_date <= today + timedelta(days=max(0, days)))
            .order_by(Exam.exam_date, Exam.id).all())
    return [UpcomingExam(e.id, e.title, e.subject.name if e.subject else "", e.exam_date)
            for e in rows if (e.status or "").strip().lower() in EXAM_OPEN_STATUSES]
