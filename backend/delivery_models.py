"""MRK-248: historie doručení podle zařízení – pokusy o doručení a potvrzení ze zařízení.

Samostatný soubor, aby `models.py` nerostl (P16); `models` model re-exportuje (registrace tabulky pro Alembic).
Jen čísla, časy a kategorie chyb – nikdy titulek ani text upozornění, endpoint, klíče ani odpověď push služby.
Zapisuje jen `delivery_service` / `delivery_history`; retence `delivery_history.RETENTION`.
"""
from sqlalchemy import Column, DateTime, Index, Integer, String

from database import Base


class DeliveryEvent(Base):
    """Jedna událost doručení (`deliveries.id`):

    - `attempt` – pokus o předání push službě: `attempt` (pořadí), `trigger` first / auto_retry / manual_retry,
      `outcome` sent (služba přijala) / retry (přechodná chyba, další pokus) / failed (trvalá nebo vyčerpané pokusy);
    - `shown` – service worker na zařízení zprávu přijal a zobrazil (potvrzené přijetí);
    - `clicked` – uživatel na oznámení klikl / použil akci (otevřeno na zařízení).
    „Přečteno“ v aplikaci je `notifications.read` (ne podle zařízení)."""
    __tablename__ = "delivery_events"

    id = Column(Integer, primary_key=True)
    delivery_id = Column(Integer, nullable=False)
    kind = Column(String(20), nullable=False)        # attempt | shown | clicked
    at = Column(DateTime, nullable=False)            # naive UTC
    attempt = Column(Integer, nullable=True)
    trigger = Column(String(20), nullable=True)      # first | auto_retry | manual_retry
    outcome = Column(String(20), nullable=True)      # sent | retry | failed
    error = Column(String(120), nullable=True)       # kategorie (http_503, network:Timeout …), nikdy obsah


Index("ix_delivery_events_delivery", DeliveryEvent.delivery_id, DeliveryEvent.id)
Index("ix_delivery_events_at", DeliveryEvent.at)
