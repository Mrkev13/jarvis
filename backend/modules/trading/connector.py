"""MRK-247: stav read-only API standa-trading. Data se čtou při otevření stránky (`GET /trading`) – výsledek se
zapíše do `integration_status`; „Obnovit“ = jedno čtení přehledu (nic nezapisuje do standa-trading). Finance /
trading do AI nejdou (MRK-60) – tady jen časy a kód kategorie, žádná čísla z portfolia."""
from __future__ import annotations

from datetime import timedelta

import integration_status
import trading_notifications as tn
from module_contracts import Connector

KEY = 'trading'
ERRORS = {'unavailable': 'unavailable', 'invalid': 'response_invalid'}


def record_overview(out: dict, *, db=None, now=None) -> None:
    """Výsledek `service.overview` → stav. `db` = zapsat do session (obnovení), jinak vlastní transakce."""
    status = out.get('status') if isinstance(out, dict) else None
    if status not in ('ok', *ERRORS):
        return  # not_configured – nic se nehlásí
    ok, error = status == 'ok', ERRORS.get(status)
    if db is not None:
        integration_status.note(db, KEY, ok, error, now)
    else:
        integration_status.record(KEY, ok, error, now)


def _status(db, now):
    return integration_status.stored_status(db, KEY, tn.is_configured())


def _retry(db, now):
    from modules.trading import service
    out = service.overview()
    record_overview(out, db=db, now=now)
    return 1 if out.get('status') == 'ok' else 0


CONNECTOR = Connector(key=KEY, label='Trading (standa-trading)', schedule='on_view', max_age=timedelta(days=2),
                      status=_status, href='/trading', retry=_retry)
