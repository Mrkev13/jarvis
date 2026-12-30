"""MRK-249: společný tvar provozních signálů pro Systém → Provozní chyby (a navazující MRK-247 / MRK-248).

Leaf modul (importuje jen standardní knihovnu): adaptéry v `ops_sources.py` (a později integrační zdroje modulů)
vracejí `OpsIssue`, agregátor `ops_center.py` je seskupí, seřadí a vystaví přes REST.

Bezpečnost: všechny texty (`label`, `impact`) jsou pevné české věty z kódu. Z dat se berou jen čísla, časy a kódy
kategorií, které projdou `safe_code` (krátký identifikátor bez mezer) – nikdy text výjimky, obsah záznamu, URL,
cesta ani hostname.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable

SEVERITIES = ("warning", "critical")
_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9_.:-]{0,59}$")

# Zdroje (skupiny) v pořadí, v jakém je UI ukazuje.
SOURCE_LABELS = {
    "server": "Server",
    "integration": "Integrace",  # MRK-247
    "backup": "Zálohy",
    "scheduler": "Plánovač",
    "delivery": "Doručování upozornění",
    "watch": "Hlídání",
    "ai": "AI",
}


def safe_code(value) -> str | None:
    """Kategorie chyby jen jako krátký kód (`http_503`, `exhausted:network`); jinak None (nic se nevypíše)."""
    if not isinstance(value, str):
        return None
    value = value.strip().lower()
    return value if _CODE_RE.match(value) else None


def naive_utc(value) -> datetime | None:
    """datetime (naive = UTC) nebo ISO řetězec → naive UTC; nic jiného."""
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if not isinstance(value, datetime):
        return None
    return value.astimezone(timezone.utc).replace(tzinfo=None) if value.tzinfo else value


def iso(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value else None


@dataclass(frozen=True)
class OpsIssue:
    """Jedna aktivní provozní chyba (jeden zdroj, jedna věc). Zmizí, jakmile se zdroj zotaví.

    key            stabilní id (`delivery:webpush`, `scheduler:standa_hub_hourly`, `watch:<rule_id>` …)
    source         skupina ze `SOURCE_LABELS`
    label          pevný název věci („Web Push“, „Hodinová údržba“)
    impact         pevná věta, co selhání znamená pro uživatele
    severity       warning | critical
    detail         kód kategorie (`safe_code`) nebo None
    first_seen_at  první výskyt současné série selhání (None = neznámý)
    last_seen_at   poslední výskyt
    last_ok_at     poslední úspěch (None = neznámý / nikdy)
    next_attempt_at  kdy to systém zkusí sám znovu (None = nezkusí / neznámo)
    count          počet selhání v sérii / okně (None = neznámý)
    href           odkaz v aplikaci, kde jde věc řešit
    retry          id povolené akce z `ops_center.RETRY_ACTIONS` nebo None (jen diagnostika)
    """
    key: str
    source: str
    label: str
    impact: str
    severity: str = "warning"
    detail: str | None = None
    first_seen_at: datetime | None = None
    last_seen_at: datetime | None = None
    last_ok_at: datetime | None = None
    next_attempt_at: datetime | None = None
    count: int | None = None
    href: str | None = None
    retry: str | None = None

    def view(self) -> dict:
        return {
            "key": self.key, "source": self.source, "label": self.label, "impact": self.impact,
            "severity": self.severity if self.severity in SEVERITIES else "warning",
            "detail": safe_code(self.detail),
            "first_seen_at": iso(self.first_seen_at), "last_seen_at": iso(self.last_seen_at),
            "last_ok_at": iso(self.last_ok_at), "next_attempt_at": iso(self.next_attempt_at),
            "count": self.count if isinstance(self.count, int) and self.count >= 0 else None,
            "href": self.href if isinstance(self.href, str) and self.href.startswith("/") else None,
            "retry": self.retry,
        }


@dataclass(frozen=True)
class OpsRecovery:
    """Nedávno vyřešený výpadek (např. hlídač serveru obnovil síť) – jen pevný text a čas."""
    key: str
    source: str
    label: str
    at: datetime | None
    minutes: int | None = None

    def view(self) -> dict:
        return {"key": self.key, "source": self.source, "label": self.label, "at": iso(self.at),
                "minutes": self.minutes}


@dataclass(frozen=True)
class OpsRequest:
    db: object
    now: datetime  # naive UTC
    scheduler: dict | None = None  # snímek plánovače (scheduler_service.scheduler_snapshot); None = nezjišťovat
    access: object = None  # ModuleAccess; None = aktuální stav modulů


@dataclass(frozen=True)
class OpsSource:
    name: str
    collect: Callable[[OpsRequest], list]


@dataclass(frozen=True)
class RetryAction:
    """Explicitně povolená idempotentní operace. `run(db, now, access) -> int` jen zapisuje do session (commit dělá
    agregátor spolu s Aktivitou) a vrací počet dotčených položek."""
    id: str
    label: str
    run: Callable[[object, datetime, object], int]
