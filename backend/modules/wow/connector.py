"""MRK-247: stav Blizzard (Battle.net) API pro postavy WoW. Stav už je v `wow_characters` (`sync_status`,
`last_synced_at` = poslední ÚSPĚCH, `last_attempt_at`) – jen se čte, nic se neduplikuje. Obnovení = `sync_due`
s `force` (čtení API do vlastní cache, nejvýš SYNC_BATCH postav)."""
from __future__ import annotations

from datetime import datetime, timedelta

from module_contracts import Connector, ConnectorStatus
from modules.wow import battlenet, service
from modules.wow.models import WowCharacter

ERRORS = ("error", "not_found")


def _status(db, now):
    if battlenet.client() is None:
        return ConnectorStatus(configured=False)
    rows = db.query(WowCharacter.sync_status, WowCharacter.last_synced_at, WowCharacter.last_attempt_at).all()
    if not rows:
        return ConnectorStatus(configured=True)
    attempted = [r for r in rows if r.last_attempt_at]
    latest = max(attempted, key=lambda r: r.last_attempt_at) if attempted else None
    # Review #269: chyba jedné postavy se nesmí schovat za novější úspěch jiné. Chyba = nejnovější z SELHÁVAJÍCÍCH
    # postav; čerstvost = postava s nejstaršími daty (nezaktualizovaná postava drží celek jako zastaralý).
    failing = [r for r in rows if r.sync_status in ERRORS]
    worst = max(failing, key=lambda r: r.last_attempt_at or datetime.min) if failing else None
    return ConnectorStatus(
        configured=True,
        last_success_at=min((r.last_synced_at for r in rows if r.last_synced_at), default=None),
        last_attempt_at=latest.last_attempt_at if latest else None,
        last_error=worst.sync_status if worst is not None else None,
        consecutive_failures=len(failing),
        next_run_at=min((r.last_attempt_at for r in attempted), default=None) + service.SYNC_EVERY
        if attempted else None,
    )


def _retry(db, now):
    return int(service.sync_due(db, now=now, force=True, user_context="manual").get("synced", 0))


CONNECTOR = Connector(key="wow", label="World of Warcraft – postavy", schedule="hourly", max_age=timedelta(hours=12),
                      status=_status, href="/wow", retry=_retry)
