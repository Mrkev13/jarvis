"""Modely Life Admin (MRK-34): předplatná / pravidelné platby a doklady s platností. Migrace 0047.

Částky jako Finance v1: celé číslo v nejmenších jednotkách (`amount_minor`, haléře) + měna, nikdy Float.
S Finance se nic nepropojuje (kontrola „čekaná vs. skutečná platba" až po přijetí Finance v1, MRK-68).
Nic se nemaže: zrušené předplatné / neplatný doklad se jen archivuje (`active` = False, `archived_at`).
"""
from __future__ import annotations

from sqlalchemy import Boolean, CheckConstraint, Column, Date, DateTime, Integer, String, Text

from database import Base
from time_utils import utc_now

INTERVALS = ("weekly", "monthly", "quarterly", "yearly")
DOCUMENT_KINDS = ("id_card", "passport", "driving_licence", "insurance", "car_inspection", "warranty", "other")


class LifeSubscription(Base):
    __tablename__ = "life_subscriptions"
    __table_args__ = (
        CheckConstraint("interval IN ('weekly', 'monthly', 'quarterly', 'yearly')", name="ck_life_subscriptions_interval"),
        CheckConstraint("amount_minor >= 0", name="ck_life_subscriptions_amount"),
    )

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(120), nullable=False)
    amount_minor = Column(Integer, nullable=False)          # haléře (CZK) / centy
    currency = Column(String(3), nullable=False, default="CZK")
    interval = Column(String(20), nullable=False, default="monthly")
    next_charge = Column(Date, nullable=False)              # pražský den další platby
    category = Column(String(60), nullable=True)
    cancel_by = Column(Date, nullable=True)                 # do kdy zrušit (konec zkušební doby, výpovědní lhůta)
    note = Column(Text, nullable=True)
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    archived_at = Column(DateTime, nullable=True)


class LifeDocument(Base):
    __tablename__ = "life_documents"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('id_card', 'passport', 'driving_licence', 'insurance', 'car_inspection', 'warranty', 'other')",
            name="ck_life_documents_kind"),
        CheckConstraint("remind_days >= 0", name="ck_life_documents_remind_days"),
    )

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(120), nullable=False)
    kind = Column(String(30), nullable=False, default="other")
    expires_on = Column(Date, nullable=False)               # pražský den konce platnosti
    remind_days = Column(Integer, nullable=False, default=30)  # kolik dní předem se ukáže v Dnes
    note = Column(Text, nullable=True)
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    archived_at = Column(DateTime, nullable=True)
