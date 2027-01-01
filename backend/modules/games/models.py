"""Tabulka osobní knihovny her (MRK-254). Migrace 0055_games."""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, Date, DateTime, Integer, String, Text

from database import Base
from time_utils import utc_now


class Game(Base):
    __tablename__ = "games"
    __table_args__ = (
        CheckConstraint("status IN ('wishlist','playing','finished','shelved')", name="ck_games_status"),
        CheckConstraint("rating IS NULL OR (rating >= 1 AND rating <= 10)", name="ck_games_rating"),
    )

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False)
    platform = Column(String(40), nullable=True)
    status = Column(String(20), nullable=False, default="wishlist")
    started_on = Column(Date, nullable=True)
    finished_on = Column(Date, nullable=True)
    rating = Column(Integer, nullable=True)       # vlastní hodnocení 1–10
    note = Column(Text, nullable=True)
    app_id = Column(String(40), nullable=True)    # volitelné spojení s aplikací PC agenta (čas z device_app_sessions)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
    archived_at = Column(DateTime, nullable=True)
