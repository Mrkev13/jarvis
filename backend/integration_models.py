"""MRK-247: stav synchronizace externích integrací – jen časy, kód kategorie chyby a počet selhání po sobě.

Samostatný soubor, aby `models.py` nerostl (P16); `models` model re-exportuje (registrace tabulky pro Alembic).
Nikdy URL, klíč, token, hostname ani text odpovědi / výjimky. Zapisuje jen `integration_status.py`.
"""
from sqlalchemy import Column, DateTime, Integer, String

from database import Base


class IntegrationSyncState(Base):
    """Jeden řádek na klíč integrace (`calendar:moodle`, `moodle_materials`, `trading`, `wot` …).

    `last_success_at` se mění jen při úspěchu – selhání ho nikdy neposune, takže stará data nevypadají čerstvě."""
    __tablename__ = "integration_sync_states"

    key = Column(String(60), primary_key=True)
    last_attempt_at = Column(DateTime, nullable=True)   # naive UTC
    last_success_at = Column(DateTime, nullable=True)
    last_failure_at = Column(DateTime, nullable=True)
    last_error = Column(String(60), nullable=True)      # kód kategorie posledního selhání (None = poslední pokus OK)
    consecutive_failures = Column(Integer, nullable=False, default=0, server_default="0")
