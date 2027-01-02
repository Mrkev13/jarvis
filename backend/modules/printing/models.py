"""Modely 3D tisku (MRK-252). Migrace 0059_printing.

- `Print3dModel`: model / projekt k tisku – název, zdrojový odkaz, materiál, poznámka, stav (nápad / připraveno /
  vytištěno) a volitelný soubor modelu (STL / 3MF / OBJ). Soubor leží v MEDIA_DIR/printing pod názvem od serveru,
  původní název je jen metadata. Nic se nemaže – jen archivace (`archived_at`).
- `PrintAttempt`: jeden pokus o tisk – den (Praha), materiál, počet kusů, odhad a skutečná doba, stav a výsledek.
  Volitelný ruční náklad (`cost_czk`) zůstává jen v modulu: žádné AI, žádné hledání, žádný export do AI (MRK-60).
Bez řízení tiskárny a bez hardwarové závislosti.
"""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, Numeric, String, Text

from database import Base
from time_utils import utc_now


class Print3dModel(Base):
    __tablename__ = "print_models"
    __table_args__ = (
        CheckConstraint("status IN ('idea', 'ready', 'printed')", name="ck_print_models_status"),
        CheckConstraint("file_size IS NULL OR file_size > 0", name="ck_print_models_file_size"),
    )

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False)
    source_url = Column(String(500), nullable=True)
    material = Column(String(40), nullable=True)      # výchozí materiál (PLA, PETG…)
    note = Column(Text, nullable=True)
    status = Column(String(20), nullable=False, default="idea")
    file_stored = Column(String(80), nullable=True)   # název od serveru (uuid4 hex + přípona)
    file_name = Column(String(255), nullable=True)    # původní název – jen pro zobrazení
    file_type = Column(String(10), nullable=True)     # stl / 3mf / obj
    file_size = Column(Integer, nullable=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
    archived_at = Column(DateTime, nullable=True)


class PrintAttempt(Base):
    __tablename__ = "print_attempts"
    __table_args__ = (
        CheckConstraint("status IN ('planned', 'printing', 'success', 'failed', 'cancelled')",
                        name="ck_print_attempts_status"),
        CheckConstraint("quantity > 0", name="ck_print_attempts_quantity"),
        CheckConstraint("estimated_minutes IS NULL OR estimated_minutes > 0", name="ck_print_attempts_estimate"),
        CheckConstraint("actual_minutes IS NULL OR actual_minutes > 0", name="ck_print_attempts_actual"),
        CheckConstraint("cost_czk IS NULL OR cost_czk >= 0", name="ck_print_attempts_cost"),
    )

    id = Column(Integer, primary_key=True, index=True)
    model_id = Column(Integer, ForeignKey("print_models.id", ondelete="CASCADE"), nullable=False, index=True)
    printed_on = Column(Date, nullable=False, index=True)   # pražský den tisku
    material = Column(String(40), nullable=True)
    quantity = Column(Integer, nullable=False, default=1)
    estimated_minutes = Column(Integer, nullable=True)
    actual_minutes = Column(Integer, nullable=True)
    status = Column(String(20), nullable=False, default="planned")
    result_note = Column(Text, nullable=True)
    cost_czk = Column(Numeric(10, 2), nullable=True)         # ruční náklad – jen lokálně, nikdy do AI
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
