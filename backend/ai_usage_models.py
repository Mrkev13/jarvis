"""Modely telemetrie a rozpočtu AI (MRK-85, MRK-258) – jen čísla, nikdy obsah dotazu, odpovědi ani klíče.

Samostatný soubor, aby `models.py` nerostl (P16); `models` oba modely re-exportuje (`from models import …` platí dál).
"""
from datetime import datetime

from sqlalchemy import BigInteger, Boolean, Column, DateTime, Index, Integer, String

from database import Base


class AiCallMetric(Base):
    """MRK-85: jeden požadavek na AI chat – jen čísla (latence, počty volání, tokeny, chyby) a kód trasy nástrojů.
    Nikdy dotaz, odpověď, argumenty ani text chyby. Retence 30 dní (ai_metrics.prune, hodinový job)."""
    __tablename__ = "ai_call_metrics"

    id = Column(Integer, primary_key=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    latency_ms = Column(Integer, nullable=False)
    llm_calls = Column(Integer, nullable=False, default=0)
    tool_rounds = Column(Integer, nullable=False, default=0)
    prompt_tokens = Column(Integer, nullable=False, default=0)
    completion_tokens = Column(Integer, nullable=False, default=0)
    rate_limited = Column(Integer, nullable=False, default=0)  # počet odpovědí 429
    api_errors = Column(Integer, nullable=False, default=0)    # počet jiných chyb API
    failed = Column(Boolean, nullable=False, default=False)    # požadavek skončil výjimkou
    route = Column(String(30), nullable=True)                  # kód trasy nástrojů (tool_router), ne text


Index("ix_ai_call_metrics_created_at", AiCallMetric.created_at)


class AiUsageCounter(Base):
    """MRK-258: lokální počítadlo volání modelu a tokenů za období (pražský den „d:2026-12-30", měsíc „m:2026-12").

    Před každým pokusem o volání se atomicky rezervuje 1 volání + odhad tokenů (`llm_guard.reserve` – podmíněný
    UPDATE, takže souběžné požadavky limit nepřekročí); po odpovědi se odhad nahradí skutečnou spotřebou.
    Je to **odhad Hubu, ne faktura poskytovatele.** Bez řádku = nic nespotřebováno."""
    __tablename__ = "ai_usage_counters"

    period = Column(String(12), primary_key=True)
    calls = Column(Integer, nullable=False, default=0)
    tokens = Column(BigInteger, nullable=False, default=0)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow)
