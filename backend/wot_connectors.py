"""MRK-247: stav Wargaming API pro World of Tanks.

- `wot` – hlavní účet (odznaky / statistiky, hodinový krok `hourly_mastery`); stav zapisuje krok a obnovení sem do
  `integration_status` (hlavní účet jinak výsledek neukládá). Obnovení = jedno čtení veřejného API (read-only).
- `wot_account` – propojený účet (soukromé zdroje, OpenID). Stav už je v `wot_account_links` (jen se čte). Bez
  automatického opakování: obnova může prodloužit token, to není read-only.
Nikdy token, klíč ani odpověď API – jen kód chyby Wargamingu.
"""
from __future__ import annotations

from datetime import timedelta

import integration_status
import wot_mastery_service
import wot_wargaming
from models import WotAccountLink
from module_contracts import Connector, ConnectorStatus

PRIMARY_KEY = "wot"
HOUR = timedelta(hours=1)
QUIET = ("skipped", "not_configured")


def note_primary(db, result: str | None, now=None) -> None:
    """Výsledek `wot_mastery_service.sync` hlavního účtu (ok / skipped / not_configured / kód chyby) → stav."""
    if result in QUIET or result is None:
        return
    integration_status.note(db, PRIMARY_KEY, result == "ok", None if result == "ok" else result, now)


def _primary_status(db, now):
    return integration_status.stored_status(db, PRIMARY_KEY, wot_wargaming.client() is not None, interval=HOUR)


def _primary_retry(db, now):
    out = wot_mastery_service.sync(db, wot_wargaming.client(), now=now, force=True, user_context="manual")
    note_primary(db, out.get("result"), now)
    return 1 if out.get("result") == "ok" else 0


def _link_status(db, now):
    link = db.query(WotAccountLink).order_by(WotAccountLink.id.desc()).first()
    if link is None:
        return ConnectorStatus(configured=False)
    error = "expired" if link.status != "connected" else link.last_error
    nxt = link.last_sync_at + HOUR if link.last_sync_at and link.status == "connected" else None
    return ConnectorStatus(configured=True, last_success_at=link.last_sync_at, last_error=error, next_run_at=nxt)


CONNECTORS = (
    Connector(key=PRIMARY_KEY, label="World of Tanks – hlavní účet", schedule="hourly", max_age=timedelta(hours=3),
              status=_primary_status, href="/wot", retry=_primary_retry),
    Connector(key="wot_account", label="World of Tanks – propojený účet", schedule="hourly",
              max_age=timedelta(hours=3), status=_link_status, href="/wot"),
)
