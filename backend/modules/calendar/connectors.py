"""MRK-247: stav synchronizace kalendářů ICS (jeden zdroj = jeden konektor). Stav zapisuje router `/calendar/sync`
a bezpečné obnovení (`retry`) do `integration_status`. Nikdy URL feedu ani text odpovědi – jen kód kategorie."""
from __future__ import annotations

from datetime import timedelta, timezone

import integration_status
from module_contracts import Connector
from modules.calendar import service

MAX_AGE = timedelta(days=7)
CHANGE_STATS = ('created', 'updated', 'cancelled', 'missing', 'restored')


def state_key(key: str) -> str:
    return f'calendar:{key}'


def _status(key):
    def status(db, now):
        return integration_status.stored_status(db, state_key(key), bool(service.feed_url(key)))
    return status


def _retry(key):
    def retry(db, now):
        """Read-only vůči zdroji: stáhne feed a srovná jen vlastní události tohoto zdroje (idempotentní import)."""
        try:
            # import kalendáře chce aware čas; stav integrací drží naive UTC
            stats = service.sync_source(db, key, now=now.replace(tzinfo=timezone.utc) if now.tzinfo is None else now)
        except service.CalendarSyncError as error:
            integration_status.note(db, state_key(key), False, error.category, now)
            return 0
        integration_status.note(db, state_key(key), True, now=now)
        return sum(int(stats.get(s, 0)) for s in CHANGE_STATS)
    return retry


def record_sync(result: dict | None, failed_category: str | None = None) -> None:
    """Router: výsledek `sync_all` / `sync_source` (po commitu / rollbacku hlavní transakce)."""
    if failed_category == 'feed_not_configured':
        return
    if failed_category is not None:
        for key in service.configured_sources():
            integration_status.record(state_key(key), False, failed_category)
        return
    for key, res in (result or {}).get('sources', {}).items():
        integration_status.record(state_key(key), 'error' not in res, res.get('error'))


CONNECTORS = tuple(
    Connector(key=state_key(key), label=f'Kalendář – {name}', schedule='manual', max_age=MAX_AGE,
              status=_status(key), href='/calendar', retry=_retry(key))
    for key, (name, _envs) in service.SOURCES.items()
)
