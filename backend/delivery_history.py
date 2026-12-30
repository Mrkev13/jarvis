"""Historie doručení upozornění podle zařízení (MRK-248, docs/https-pwa-push.md → Historie doručení).

Odlišuje fáze, které se dřív slévaly do jednoho „odesláno“:

1. **vzniklo** – upozornění v Hubu (`notifications.created_at`);
2. **předáno push službě** – služba (FCM, Mozilla, Apple) zprávu přijala (`deliveries.sent_at`, pokus `sent`);
3. **zobrazeno na zařízení** – service worker potvrdil přijetí (`shown`, POST /push/receipt);
4. **otevřeno** – klik na oznámení nebo jeho akci (`clicked`);
5. **přečteno v aplikaci** – `notifications.read` (jedno pro všechna zařízení).

Každý pokus (první, automatické a ruční opakování) je řádek `delivery_events` s kategorií chyby. Diagnostika nikdy
nevrací titulek ani text upozornění, endpoint, klíče ani odpověď služby – jen typ, oblast, časy a kódy. Potvrzení
ze zařízení jen zapisuje čas (idempotentně) – nic neodesílá, takže nevznikne duplicitní notifikace. Retence:
`delivery_service.EVENT_RETENTION` (30 dní), přehled ukazuje posledních HISTORY_DAYS dní.
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel

import database
from delivery_models import DeliveryEvent
from delivery_service import CHANNEL_WEBPUSH, EVENT_RETENTION
from models import Delivery, Notification, PushSubscription
from ops_contracts import iso, safe_code
from time_utils import utc_now

HISTORY_DAYS = 14
PER_DEVICE = 30
RECEIPT_KINDS = ("shown", "clicked")
RECEIPT_WINDOW = timedelta(days=2)  # potvrzení starší zprávy už nezapisovat (zastaralý / cizí požadavek)

router = APIRouter()


def device_label(user_agent: str | None) -> str:
    """„Chrome · Android“ z User-Agentu – jen prohlížeč a systém, nic dalšího z hlavičky."""
    ua = user_agent or ""
    system = next((name for pattern, name in (
        (r"Android", "Android"), (r"iPhone|iPad|iOS", "iOS"), (r"Windows", "Windows"),
        (r"Mac OS X|Macintosh", "macOS"), (r"CrOS", "ChromeOS"), (r"Linux", "Linux"),
    ) if re.search(pattern, ua)), None)
    browser = next((name for pattern, name in (
        (r"Edg/", "Edge"), (r"OPR/|Opera", "Opera"), (r"SamsungBrowser", "Samsung Internet"),
        (r"Firefox/", "Firefox"), (r"Chrome/|CriOS/", "Chrome"), (r"Safari/", "Safari"),
    ) if re.search(pattern, ua)), None)
    parts = [p for p in (browser, system) if p]
    return " · ".join(parts) if parts else "Neznámé zařízení"


def stage(d: Delivery, received_at, opened_at) -> str:
    """Nejdál dosažená fáze jednoho doručení."""
    if opened_at:
        return "opened"
    if received_at:
        return "received"
    if d.status == "sent":
        return "handed"
    if d.status == "failed":
        return "failed"
    if d.status == "skipped":
        return "skipped"
    if d.attempts:
        return "retrying"
    return "pending"


def _event_view(e: DeliveryEvent) -> dict:
    return {"kind": e.kind, "at": iso(e.at), "attempt": e.attempt, "trigger": e.trigger, "outcome": e.outcome,
            "error": safe_code(e.error)}


def history(db, now: datetime | None = None, days: int = HISTORY_DAYS) -> dict:
    now = now or utc_now()
    since = now - timedelta(days=days)
    subs = db.query(PushSubscription).order_by(PushSubscription.id).all()
    devices = []
    for sub in subs:
        rows = (db.query(Delivery, Notification.notification_type, Notification.area, Notification.created_at,
                         Notification.read)
                .outerjoin(Notification, Notification.id == Delivery.notification_id)
                .filter(Delivery.channel == CHANNEL_WEBPUSH, Delivery.target_id == sub.id,
                        Delivery.created_at >= since)
                .order_by(Delivery.id.desc()).limit(PER_DEVICE).all())
        ids = [d.id for d, *_ in rows]
        events: dict[int, list[DeliveryEvent]] = {}
        if ids:
            for e in (db.query(DeliveryEvent).filter(DeliveryEvent.delivery_id.in_(ids))
                      .order_by(DeliveryEvent.delivery_id, DeliveryEvent.id).all()):
                events.setdefault(e.delivery_id, []).append(e)
        items = []
        for d, ntype, area, created, read in rows:
            evs = events.get(d.id, [])
            received = next((e.at for e in evs if e.kind == "shown"), None)
            opened = next((e.at for e in evs if e.kind == "clicked"), None)
            items.append({
                "id": d.id,
                "notification_type": safe_code(ntype), "area": safe_code(area),
                "raised_at": iso(created), "queued_at": iso(d.created_at),
                "status": d.status, "stage": stage(d, received, opened), "attempts": int(d.attempts or 0),
                "handed_at": iso(d.sent_at), "received_at": iso(received), "opened_at": iso(opened),
                "read_in_app": bool(read),
                "error": safe_code(d.last_error) if d.status != "sent" else None,
                "retries": sum(1 for e in evs if e.kind == "attempt" and e.trigger != "first"),
                "events": [_event_view(e) for e in evs],
            })
        devices.append({
            "id": sub.id, "label": device_label(sub.user_agent),
            "created_at": iso(sub.created_at), "last_success_at": iso(sub.last_success_at),
            "disabled": sub.disabled_at is not None, "failure_count": int(sub.failure_count or 0),
            "deliveries": items,
        })
    return {"checked_at": iso(now), "days": days, "retention_days": EVENT_RETENTION.days, "devices": devices}


def record_receipt(db, delivery_id: int, kind: str, now: datetime | None = None) -> str:
    """Potvrzení ze zařízení. Vrací „recorded“, „duplicate“, „unknown“ nebo „invalid“. Necommituje.

    `delivery_id` dostane zařízení jen ve zprávě z pokusu o odeslání, takže platí pro každé doručení s aspoň jedním
    pokusem – i ve stavu `sending`: push služba může zprávu předat telefonu dřív, než `provider.send` vrátí odpověď,
    a potvrzení by se jinak ztratilo (review MRK-248). Stejně tak po pokusu, který skončil chybou (timeout), ač zpráva
    dorazila. Okno RECEIPT_WINDOW se počítá od posledního pokusu; každá fáze nejvýš jednou. Klik bez dřívějšího
    `shown` (prohlížeč push událost nenahlásil) zapíše i `shown` – zpráva na zařízení evidentně byla."""
    if kind not in RECEIPT_KINDS:
        return "invalid"
    now = now or utc_now()
    d = db.get(Delivery, delivery_id) if isinstance(delivery_id, int) and delivery_id > 0 else None
    attempted_at = (d.last_attempt_at or d.sent_at) if d is not None else None
    if (d is None or d.status == "skipped" or not d.attempts or attempted_at is None
            or now - attempted_at > RECEIPT_WINDOW):
        return "unknown"
    have = {k for (k,) in db.query(DeliveryEvent.kind).filter(DeliveryEvent.delivery_id == d.id,
                                                                DeliveryEvent.kind.in_(RECEIPT_KINDS))}
    wanted = ["shown", "clicked"] if kind == "clicked" else ["shown"]
    new = [k for k in wanted if k not in have]
    if not new:
        return "duplicate"
    for k in new:
        db.add(DeliveryEvent(delivery_id=d.id, kind=k, at=now))
    return "recorded"


class ReceiptBody(BaseModel):
    delivery_id: int
    event: str


@router.get("/push/history")
def push_history():
    db = database.SessionLocal()
    try:
        return JSONResponse(history(db), headers={"Cache-Control": "no-store"})
    finally:
        db.close()


@router.post("/push/receipt")
def push_receipt(body: ReceiptBody):
    """Service worker hlásí zobrazení / kliknutí (cookie relace jako akce Hotovo z oznámení)."""
    db = database.SessionLocal()
    try:
        result = record_receipt(db, body.delivery_id, body.event)
        db.commit()
        return {"ok": result in ("recorded", "duplicate"), "result": result}
    finally:
        db.close()
