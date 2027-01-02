"""Model propojení záznamů napříč moduly (MRK-237). Migrace 0052 (číslo se před PR srovná s head v main).

Jeden řádek = jeden neorientovaný odkaz mezi dvěma existujícími záznamy (typ + id) – žádný nový obsahový sklad,
jen ID. Dvojice se ukládá v kanonickém pořadí (menší „typ:id" vlevo), takže A↔B je v DB právě jednou a navigace je
obousměrná. Finance se propojit nedají (record_links.ALLOWED_TYPES).
"""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, DateTime, Index, Integer, String, UniqueConstraint

from database import Base
from time_utils import utc_now


class RecordLink(Base):
    __tablename__ = "record_links"
    __table_args__ = (
        UniqueConstraint("a_type", "a_id", "b_type", "b_id", name="uq_record_links_pair"),
        CheckConstraint("NOT (a_type = b_type AND a_id = b_id)", name="ck_record_links_not_self"),
        Index("ix_record_links_a", "a_type", "a_id"),
        Index("ix_record_links_b", "b_type", "b_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    a_type = Column(String(40), nullable=False)
    a_id = Column(Integer, nullable=False)
    b_type = Column(String(40), nullable=False)
    b_id = Column(Integer, nullable=False)
    created_at = Column(DateTime, nullable=False, default=utc_now)
