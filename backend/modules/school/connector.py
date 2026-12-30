"""MRK-247: stav synchronizace studijních materiálů z Moodlu (Web Services). Synchronizace je ruční a vlastní své
transakce (commit po kurzech), proto tady žádné automatické opakování – jen stav a odkaz na stránku materiálů."""
from __future__ import annotations

from datetime import timedelta

import integration_status
from module_contracts import Connector
from modules.school.moodle import load_config

KEY = 'moodle_materials'


def _status(db, now):
    return integration_status.stored_status(db, KEY, load_config() is not None)


def record_sync(stats: dict | None, failed_category: str | None = None) -> None:
    """Router `/school/materials/sync` po skončení: úspěch, pokud prošel aspoň jeden kurz nebo žádný nespadl."""
    if failed_category == 'not_configured':
        return
    if failed_category is not None:
        integration_status.record(KEY, False, failed_category)
        return
    stats = stats or {}
    if not stats.get('courses') and stats.get('courses_failed'):
        integration_status.record(KEY, False, 'courses_failed')
    else:
        integration_status.record(KEY, True)


CONNECTOR = Connector(key=KEY, label='Moodle – studijní materiály', schedule='manual', max_age=timedelta(days=14),
                      status=_status, href='/school/materials')
