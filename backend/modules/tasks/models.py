"""Model osobních úkolů (MRK-233). Migrace 0049.

Úkol mimo školu: název, stav (open/done), priorita, termín (pražský den), poznámka, odhad v minutách, volitelný cíl
a volitelná připomínka. Připomínka je jen navázaná (`reminder_id`) – žádná kopie seznamu; když je hotová, úkol je
hotový (odvozeno v `service.is_done`). Nic se nemaže – jen archivace (`archived_at`).
"""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, String, Text

from database import Base
from time_utils import utc_now


class PersonalTask(Base):
    __tablename__ = "personal_tasks"
    __table_args__ = (
        CheckConstraint("status IN ('open', 'done')", name="ck_personal_tasks_status"),
        CheckConstraint("priority IN ('low', 'normal', 'high')", name="ck_personal_tasks_priority"),
        CheckConstraint("estimate_minutes IS NULL OR estimate_minutes > 0", name="ck_personal_tasks_estimate"),
    )

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String(200), nullable=False)
    status = Column(String(20), nullable=False, default="open")
    priority = Column(String(20), nullable=False, default="normal")
    due_on = Column(Date, nullable=True, index=True)          # pražský den termínu
    note = Column(Text, nullable=True)
    estimate_minutes = Column(Integer, nullable=True)
    goal_id = Column(Integer, ForeignKey("goals.id", ondelete="SET NULL"), nullable=True, index=True)
    reminder_id = Column(Integer, ForeignKey("reminders.id", ondelete="SET NULL"), nullable=True, index=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
    completed_at = Column(DateTime, nullable=True)
    archived_at = Column(DateTime, nullable=True)
