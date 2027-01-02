"""Model Inboxu (MRK-235). Migrace 0051.

Jedno odkladiště pro nápady, text a odkazy bez cílového modulu. Položka se uloží bez klasifikace a bez AI;
převodem vznikne úkol / připomínka a položka zůstane dohledatelná jako `processed` s odkazem na výsledek
(`result_type`, `result_id`). `client_key` = idempotence uložení (opakované odeslání nezaloží druhou položku).
Nic se nemaže.
"""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, DateTime, Integer, String, Text

from database import Base
from time_utils import utc_now


class InboxItem(Base):
    __tablename__ = "inbox_items"
    __table_args__ = (
        CheckConstraint("status IN ('new', 'processed', 'archived')", name="ck_inbox_items_status"),
    )

    id = Column(Integer, primary_key=True, index=True)
    text = Column(Text, nullable=False)
    url = Column(String(1000), nullable=True)                 # první odkaz z textu (jen pro zobrazení / otevření)
    source = Column(String(30), nullable=False, default="manual")  # manual | quick_add | share
    status = Column(String(20), nullable=False, default="new", index=True)
    client_key = Column(String(64), nullable=True, unique=True)
    result_type = Column(String(50), nullable=True)           # personal_task | reminder | None (ručně vyřízeno)
    result_id = Column(Integer, nullable=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
    processed_at = Column(DateTime, nullable=True)
    archived_at = Column(DateTime, nullable=True)
