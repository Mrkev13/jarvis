"""Modely vzdělávání mimo školu (MRK-253): dovednosti, kurzy a certifikace. Migrace 0055.

Samostatná evidence – nic nezapisuje do školních tabulek (ČZU předměty, zkoušky, kredity). Položka se může navázat
na existující cíl (`goal_id`), žádný druhý úkolovník: postup tvoří ověřitelné milníky (s odkazem na doklad) a ručně
zapsaný čas. Nic se nemaže – položka se jen archivuje (`archived_at`); milník / zápis času jde smazat s auditem.
"""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, String, Text

from database import Base
from time_utils import utc_now


class LearningItem(Base):
    __tablename__ = "learning_items"
    __table_args__ = (
        # statuses.LEARNING_KINDS / LEARNING_STATUSES
        CheckConstraint("kind IN ('skill', 'course', 'certification')", name="ck_learning_items_kind"),
        CheckConstraint("status IN ('planned', 'in_progress', 'paused', 'completed', 'dropped')",
                        name="ck_learning_items_status"),
    )

    id = Column(Integer, primary_key=True, index=True)
    kind = Column(String(20), nullable=False, default="course")
    title = Column(String(200), nullable=False)
    provider = Column(String(120), nullable=True)              # Coursera, Cisco NetAcad, YouTube, kniha…
    status = Column(String(20), nullable=False, default="planned")
    url = Column(String(500), nullable=True)                   # odkaz na kurz / certifikát (doklad)
    credential_id = Column(String(120), nullable=True)         # číslo certifikátu pro ověření
    goal_id = Column(Integer, ForeignKey("goals.id", ondelete="SET NULL"), nullable=True, index=True)
    started_on = Column(Date, nullable=True)                   # pražské dny
    completed_on = Column(Date, nullable=True)
    valid_until = Column(Date, nullable=True)                  # platnost certifikátu
    note = Column(Text, nullable=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
    archived_at = Column(DateTime, nullable=True)


class LearningMilestone(Base):
    __tablename__ = "learning_milestones"

    id = Column(Integer, primary_key=True, index=True)
    item_id = Column(Integer, ForeignKey("learning_items.id", ondelete="CASCADE"), nullable=False, index=True)
    title = Column(String(200), nullable=False)
    evidence_url = Column(String(500), nullable=True)          # čím je splnění ověřitelné (odkaz, repo, certifikát)
    done_on = Column(Date, nullable=True)                      # splněno = vyplněný den
    position = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, nullable=False, default=utc_now)


class LearningTimeEntry(Base):
    __tablename__ = "learning_time_entries"
    __table_args__ = (
        CheckConstraint("minutes > 0 AND minutes <= 1440", name="ck_learning_time_entries_minutes"),
    )

    id = Column(Integer, primary_key=True, index=True)
    item_id = Column(Integer, ForeignKey("learning_items.id", ondelete="CASCADE"), nullable=False, index=True)
    day = Column(Date, nullable=False)                         # pražský den
    minutes = Column(Integer, nullable=False)
    note = Column(String(200), nullable=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
