"""MRK-162: oznámení z hlídače serveru (výpadek sítě / Hubu, plný disk, místní záloha).

Hlídač na serveru (`deploy/v3/lib/watchdog-v3.py`, produkční větev) běží každou minutu, sám obnovuje Wi-Fi a zapisuje
stavový soubor bez tajemství do adresáře, který backend vidí (`WATCHDOG_STATUS_FILE`, výchozí
`/data/backups/ops/watchdog-status.json`). Formát:

    {"at": ISO UTC, "network": "ok"|"down", "hub": "ok"|"down", "disk_percent": int|null,
     "backup": "ok"|"failed"|"stale"|"missing",
     "events": [{"id": "net-<epoch>", "kind": "network_restored", "at", "down_minutes", "fixed_by", "actions"},
                {"id": "hub-<epoch>", "kind": "hub_restored", "at", "down_minutes"}]}

`check_watchdog_status` (volá ho minutový job připomínek, před externím doručením → push v tomtéž cyklu) z něj vytvoří
systémová oznámení `ops_alert` (zvoneček + Web Push přes `OPS_ALERT_PUSH`):

- každá událost nejvýš jednou (klíč `watchdog:<id>`) – „Server byl 12 min offline – pomohlo obnovení Wi-Fi.“; soubor drží
  události i během výpadku, takže zpráva dorazí, až je Hub zase online;
- disk ≥ 90 % → varování, vyřeší se pod 85 %;
- záloha failed / stale / missing → varování, vyřeší se při `ok`.

Všechny texty jsou pevné, ze souboru se berou jen kódy z allowlistu a čísla. Soubor starší než 15 minut (hlídač neběží)
nebo neplatný = nic se nehlásí ani neřeší. Nic necommituje.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

from env_config import env_str
from models import Notification
from time_utils import utc_now

EVENT_SOURCE = "server_watchdog"
DISK_SOURCE = "server_disk"
BACKUP_SOURCE = "server_backup"
STATUS_MAX_BYTES = 16384
STATUS_MAX_AGE = timedelta(minutes=15)
DISK_WARN, DISK_OK = 90, 85
EVENT_ID_RE = re.compile(r"^(net|hub)-\d{1,12}$")
FIXED_BY = {
    "wifi_reconfigure": "pomohlo obnovení Wi-Fi",
    "netplan_apply": "pomohlo znovunačtení síťového nastavení",
    "self": "síť se vrátila sama",
}
BACKUP_TEXTS = {
    "failed": "Poslední místní záloha se nepovedla.",
    "stale": "Místní záloha je starší než 26 hodin.",
    "missing": "Na serveru není žádná místní záloha.",
}


def _status_path() -> str:
    return env_str("WATCHDOG_STATUS_FILE", "/data/backups/ops/watchdog-status.json")


def _parse_at(value) -> datetime | None:
    try:
        at = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return at.astimezone(timezone.utc).replace(tzinfo=None) if at.tzinfo is not None else at


def _minutes(value) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 525600 else None


def read_watchdog_status(path: str | None = None, now: datetime | None = None) -> dict | None:
    """Ověřený stav nebo None (chybí, je starý > 15 min, nebo neplatný). Jen hodnoty z allowlistu."""
    path = path or _status_path()
    now = now or utc_now()
    try:
        if os.path.getsize(path) > STATUS_MAX_BYTES:
            return None
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    at = _parse_at(data.get("at"))
    if at is None or now - at > STATUS_MAX_AGE:
        return None
    disk = data.get("disk_percent")
    events = []
    for e in data.get("events") or []:
        if not isinstance(e, dict) or not EVENT_ID_RE.match(str(e.get("id", ""))):
            continue
        minutes = _minutes(e.get("down_minutes"))
        kind = e.get("kind")
        if minutes is None or kind not in ("network_restored", "hub_restored") or e["id"][:3] != kind[:3]:
            continue
        event_at = _parse_at(e.get("at")) or at
        fixed_by = e.get("fixed_by") if e.get("fixed_by") in FIXED_BY else "self"
        events.append({"id": e["id"], "kind": kind, "at": event_at, "down_minutes": minutes, "fixed_by": fixed_by})
    return {
        "at": at,
        "disk_percent": disk if isinstance(disk, int) and not isinstance(disk, bool) and 0 <= disk <= 100 else None,
        "backup": data.get("backup") if data.get("backup") in ("ok", *BACKUP_TEXTS) else None,
        "events": events,
    }


def _event_text(event: dict) -> tuple[str, str]:
    minutes = event["down_minutes"]
    if event["kind"] == "network_restored":
        return "Server byl offline", f"Síť serveru nefungovala {minutes} min – {FIXED_BY[event['fixed_by']]}."
    return "Hub byl nedostupný", f"Hub neodpovídal {minutes} min, teď už zase běží."


def _notify(db: Session, source: str, key: str, title: str, message: str, severity: str, at: datetime) -> None:
    db.add(Notification(area="system", title=title, message=message, severity=severity, read=False, created_at=at,
                        notification_type="ops_alert", source_type=source, source_id=None, dedupe_key=key,
                        last_triggered_at=at, resolved=False, action_url=None))


def _open(db: Session, source: str) -> list[Notification]:
    return db.query(Notification).filter(Notification.source_type == source,
                                         Notification.resolved == False).all()  # noqa: E712


def check_watchdog_status(db: Session, path: str | None = None, now: datetime | None = None) -> dict:
    """→ {'events': nově oznámené, 'disk': 'warned'|'resolved'|None, 'backup': 'warned'|'resolved'|None}."""
    result = {"events": 0, "disk": None, "backup": None}
    status = read_watchdog_status(path, now)
    if status is None:
        return result
    stamp = now or utc_now()

    for event in status["events"]:
        key = f"watchdog:{event['id']}"
        if db.query(Notification.id).filter(Notification.dedupe_key == key).first():
            continue
        title, message = _event_text(event)
        _notify(db, EVENT_SOURCE, key, title, message, "warning", stamp)
        result["events"] += 1

    disk = status["disk_percent"]
    open_disk = _open(db, DISK_SOURCE)
    if disk is not None and disk >= DISK_WARN and not open_disk:
        _notify(db, DISK_SOURCE, f"watchdog-disk:{stamp.isoformat()}", "Na serveru dochází místo",
                f"Disk serveru je plný z {disk} %. Uvolni místo, jinak se zastaví zálohy a nasazení.", "warning",
                stamp)
        result["disk"] = "warned"
    elif disk is not None and disk < DISK_OK and open_disk:
        for n in open_disk:
            n.resolved = True
        result["disk"] = "resolved"

    backup = status["backup"]
    open_backup = _open(db, BACKUP_SOURCE)
    if backup in BACKUP_TEXTS:
        key = f"watchdog-backup:{backup}"
        current = [n for n in open_backup if n.dedupe_key.startswith(key + ":")]
        if not current:
            for n in open_backup:  # jiný problém zálohy → starší varování nahradit
                n.resolved = True
            _notify(db, BACKUP_SOURCE, f"{key}:{stamp.isoformat()}", "Problém se zálohou serveru",
                    BACKUP_TEXTS[backup], "warning", stamp)
            result["backup"] = "warned"
    elif backup == "ok" and open_backup:
        for n in open_backup:
            n.resolved = True
        result["backup"] = "resolved"

    db.flush()
    return result
