"""Externí doručení notifikací (Roadmap 3.0 Phase E) – oddělené od zazvonění připomínek.

Tok (vše bez LLM):
1. Phase D zazvoní připomínku → vznikne běžná notifikace (`notification_type="reminder"`). To se nemění;
   když externí doručení selže, interní notifikace i zvonek fungují dál.
2. `enqueue_deliveries` (idempotentní) z nedávných nevyřešených reminder notifikací vytvoří řádky `deliveries`
   = jedna notifikace × kanál × cíl (unikátní dedupe klíč) → výskyt připomínky nejvýš jednou na zařízení.
3. `process_deliveries` řádky odesílá: podmíněný claim pending → sending (žádné dvojí odeslání mezi
   procesy), odeslání mimo transakci, pak sent / další pokus (ohraničený backoff) / failed. Stav je v DB,
   takže restart nic neztratí; přerušené `sending` se po 10 min vrátí do pending (Topic hlavička zajistí,
   že push služba případný duplikát nahradí místo zobrazení dvakrát).

Kanály jsou pluginy (`DeliveryProvider`): teď Web Push (VAPID); další (ntfy, e-mail…) jen přidá provider.
Logují se jen id, kanál, pokus, stav a kategorie chyby – nikdy endpointy, klíče ani obsah.
"""
from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Protocol
from urllib.parse import urlsplit

from sqlalchemy import and_, or_
from sqlalchemy import delete as _sql_delete
from sqlalchemy import update as _sql_update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import webpush
from delivery_models import DeliveryEvent
from models import Delivery, Notification, PushSubscription
from time_utils import utc_now
from env_config import env_bool, env_str

logger = logging.getLogger("standa_hub.delivery")
if not logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s [delivery] %(message)s"))
    logger.addHandler(_handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False

CHANNEL_WEBPUSH = "webpush"
MAX_ATTEMPTS = 5
BACKOFF_SECONDS = (60, 300, 900, 3600)  # po 1., 2., 3., 4. neúspěchu
MAX_RETRY_AFTER = 3600
ENQUEUE_LOOKBACK = timedelta(hours=12)
MAX_AGE = timedelta(hours=12)  # starší připomínku už ven neposílat (zastaralá)
SENDING_STALE_AFTER = timedelta(minutes=10)
PUSH_TTL_SECONDS = 12 * 3600
BATCH = 50
MANUAL_RETRY = "manual_retry"
EVENT_RETENTION = timedelta(days=30)

DEFAULT_PUSH_HOSTS = (
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
    "web.push.apple.com",
    ".push.apple.com",
    ".notify.windows.com",
)


def deliverable_types() -> tuple[str, ...]:
    """Typy notifikací, které jdou i ven: připomínky (Phase D), Denní přehled (Phase F, DAILY_BRIEFING_PUSH)
    a Týdenní přehled (Phase G, WEEKLY_REVIEW_PUSH)."""
    types = ["reminder"]
    if env_bool("DAILY_BRIEFING_PUSH", True):
        types.append("daily_briefing")
    if env_bool("WEEKLY_REVIEW_PUSH", True):
        types.append("weekly_review")
    if env_bool("EVENING_REVIEW_PUSH", True):
        types.append("evening_review")  # MRK-256: Denní uzávěrka (nejvýš jednou denně, spočítané bez AI)
    if env_bool("OPS_ALERT_PUSH", True):
        types.append("ops_alert")  # MRK-57: off-machine backup/check failures (fixed text, no secrets)
    if env_bool("ATTENDANCE_PUSH", True):
        types.append("attendance_prompt")  # MRK-149: „Byl jsi na hodině?“ s akcemi Byl / Nebyl
    if env_bool("WOT_WEEKLY_PUSH", True):
        types.append("wot_weekly_report")  # MRK-165: týden ve WoT v neděli večer (spočítané, bez AI)
    return tuple(types)


def watch_push_rules(db: Session) -> set[str]:
    """MRK-170: pravidla Proactive Engine, jejichž důležitá upozornění jdou ven (WATCH_ALERT_PUSH vypne všechna)."""
    if not env_bool("WATCH_ALERT_PUSH", True):
        return set()
    import proactive_engine

    return proactive_engine.pushable_rule_ids(db)


def external_delivery_enabled() -> bool:
    return env_bool("EXTERNAL_DELIVERY_ENABLED", True)


@dataclass(frozen=True)
class DeliveryResult:
    ok: bool
    permanent: bool = False
    error: str | None = None  # kategorie (http_410, network:Timeout, …), nikdy obsah
    message_id: str | None = None
    retry_after: int | None = None
    target_gone: bool = False


class DeliveryProvider(Protocol):
    channel: str

    def is_configured(self) -> bool: ...

    def targets(self, db: Session) -> list[tuple[int, datetime]]: ...

    def send(self, db: Session, target_id: int, message: dict, dedupe_key: str) -> DeliveryResult: ...


# ===== Web Push provider =====

class WebPushProvider:
    channel = CHANNEL_WEBPUSH

    def __init__(self, private_key: str | None = None, public_key: str | None = None, contact: str | None = None,
                 http_post=None):
        self.private_key = (private_key if private_key is not None else env_str("WEB_PUSH_VAPID_PRIVATE_KEY")).strip()
        self.public_key = (public_key if public_key is not None else env_str("WEB_PUSH_VAPID_PUBLIC_KEY")).strip()
        self.contact = (contact if contact is not None else env_str("WEB_PUSH_CONTACT")).strip() \
            or "mailto:admin@localhost"
        self.http_post = http_post

    def config_problem(self) -> str | None:
        if not self.private_key or not self.public_key:
            return "not_configured"
        try:
            priv = webpush.private_key_from_b64u(self.private_key)
            if webpush.b64u_encode(webpush._public_bytes(priv.public_key())) != self.public_key:
                return "key_mismatch"
        except Exception:  # noqa: BLE001
            return "invalid_keys"
        return None

    def is_configured(self) -> bool:
        return self.config_problem() is None

    def targets(self, db: Session) -> list[tuple[int, datetime]]:
        rows = db.query(PushSubscription.id, PushSubscription.created_at).filter(PushSubscription.disabled_at.is_(None)).all()
        return [(sid, created) for sid, created in rows]

    def send(self, db: Session, target_id: int, message: dict, dedupe_key: str) -> DeliveryResult:
        sub = db.get(PushSubscription, target_id)
        if sub is None or sub.disabled_at is not None:
            return DeliveryResult(False, permanent=True, error="target_gone", target_gone=True)
        try:
            body = webpush.encrypt(json.dumps(message, ensure_ascii=False).encode("utf-8"), sub.p256dh, sub.auth)
            auth = webpush.vapid_authorization(sub.endpoint, self.private_key, self.public_key, self.contact)
        except ValueError:
            return DeliveryResult(False, permanent=True, error="invalid_subscription", target_gone=True)
        resp = webpush.send(sub.endpoint, body, auth, ttl=PUSH_TTL_SECONDS, topic=webpush.topic_for(dedupe_key),
                            http_post=self.http_post)
        return classify(resp)


def classify(resp: webpush.PushResponse) -> DeliveryResult:
    """Odpověď push služby → výsledek. 404/410 = odběr zanikl (vypne se); 401/403 = push služba odmítla ověření
    serveru (VAPID) – trvalá chyba, ale odběr se NEvypíná: podle RFC 8292 to může být i globální problém klíčů, času
    nebo hlaviček serveru a ten by jinak vypnul všechna platná zařízení (MRK-102). Odběr ke starým klíčům pozná
    `upsert_subscription` (409) podle klíče, se kterým ho prohlížeč vytvořil; jiné 4xx = trvalá chyba;
    429/5xx/síť = znovu."""
    if resp.status in (200, 201, 202):
        return DeliveryResult(True, message_id=resp.message_id)
    if resp.status is None:
        return DeliveryResult(False, error=resp.error or "network")
    if resp.status in (404, 410):
        return DeliveryResult(False, permanent=True, error=f"http_{resp.status}", target_gone=True)
    if resp.status == 429 or resp.status >= 500:
        return DeliveryResult(False, error=f"http_{resp.status}", retry_after=resp.retry_after)
    return DeliveryResult(False, permanent=True, error=f"http_{resp.status}")


def configured_providers() -> list[DeliveryProvider]:
    if not external_delivery_enabled():
        return []
    provider = WebPushProvider()
    return [provider] if provider.is_configured() else []


# ===== odběry =====

def _allowed_hosts() -> tuple[str, ...]:
    extra = tuple(h.strip().lower() for h in env_str("WEB_PUSH_EXTRA_HOSTS").split(",") if h.strip())
    return DEFAULT_PUSH_HOSTS + extra


def _host_allowed(host: str) -> bool:
    host = host.lower()
    for allowed in _allowed_hosts():
        if allowed.startswith(".") and host.endswith(allowed):
            return True
        if host == allowed:
            return True
    return False


def endpoint_hash(endpoint: str) -> str:
    return hashlib.sha256(endpoint.encode("utf-8")).hexdigest()


def validate_subscription(endpoint, keys) -> tuple[str, str, str]:
    """Odběr z prohlížeče → (endpoint, p256dh, auth). Backend na endpoint posílá POST, proto jen https
    a jen známé push služby (žádné SSRF na vnitřní síť); klíče musí být platný P-256 bod a 16 B auth."""
    if not isinstance(endpoint, str) or len(endpoint) > 2048:
        raise ValueError("Neplatný endpoint odběru.")
    parts = urlsplit(endpoint)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise ValueError("Endpoint odběru musí být https URL push služby.")
    if not _host_allowed(parts.hostname):
        raise ValueError("Endpoint nepatří známé push službě (WEB_PUSH_EXTRA_HOSTS pro další).")
    if not isinstance(keys, dict):
        raise ValueError("Chybí klíče odběru.")
    p256dh, auth = str(keys.get("p256dh") or ""), str(keys.get("auth") or "")
    try:
        raw_p = webpush.b64u_decode(p256dh)
        raw_a = webpush.b64u_decode(auth)
    except Exception:  # noqa: BLE001
        raise ValueError("Klíče odběru nejsou base64url.") from None
    if len(raw_p) != 65 or raw_p[0] != 0x04 or len(raw_a) != 16:
        raise ValueError("Neplatné klíče odběru.")
    try:
        from cryptography.hazmat.primitives.asymmetric import ec
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw_p)
    except ValueError:
        raise ValueError("Klíč p256dh není bod křivky P-256.") from None
    return endpoint, webpush.b64u_encode(raw_p), webpush.b64u_encode(raw_a)


def _same_key(a: str, b: str) -> bool:
    """Porovná dva base64url klíče po dekódování (padding a zápis nehrají roli); nečitelný klíč = jiný klíč."""
    try:
        return webpush.b64u_decode(a) == webpush.b64u_decode(b)
    except (ValueError, TypeError):
        return False


class StaleServerKey(ValueError):
    """MRK-102: prohlížeč posílá odběr vytvořený pro jiný (starý) VAPID veřejný klíč, než má server teď."""


def upsert_subscription(db: Session, endpoint, keys, user_agent: str | None = None, now: datetime | None = None,
                        server_key: str | None = None, current_key: str | None = None) -> PushSubscription:
    """`server_key` = veřejný klíč, pro který prohlížeč odběr vytvořil (posílá ho novější frontend). Když se liší
    od aktuálního klíče serveru, odběr se neuloží ani neoživí: push služba by každou zprávu odmítla (401/403)."""
    if server_key is not None and current_key and not _same_key(server_key, current_key):
        raise StaleServerKey("Odběr patří ke starým klíčům serveru, je potřeba se znovu připojit.")
    endpoint, p256dh, auth = validate_subscription(endpoint, keys)
    now = now or utc_now()
    h = endpoint_hash(endpoint)
    sub = db.query(PushSubscription).filter(PushSubscription.endpoint_hash == h).first()
    if sub is None:
        sub = PushSubscription(endpoint_hash=h, endpoint=endpoint, created_at=now, failure_count=0)
        db.add(sub)
    sub.p256dh, sub.auth = p256dh, auth
    sub.user_agent = (user_agent or "")[:255] or None
    sub.disabled_at = None
    sub.failure_count = 0
    db.flush()
    logger.info("subscription upserted id=%s", sub.id)
    return sub


def find_subscription(db: Session, endpoint) -> PushSubscription | None:
    if not isinstance(endpoint, str) or not endpoint:
        return None
    return db.query(PushSubscription).filter(PushSubscription.endpoint_hash == endpoint_hash(endpoint)).first()


def remove_subscription(db: Session, endpoint) -> bool:
    """Odhlášení: smaže odběr a jeho nevyřízená doručení přepne na skipped (nic se už nepošle)."""
    sub = find_subscription(db, endpoint)
    if sub is None:
        return False
    db.execute(
        _sql_update(Delivery)
        .where(Delivery.channel == CHANNEL_WEBPUSH, Delivery.target_id == sub.id,
               Delivery.status.in_(("pending", "sending")))
        .values(status="skipped", last_error="unsubscribed")
    )
    logger.info("subscription removed id=%s", sub.id)
    db.delete(sub)
    return True


def subscription_view(sub: PushSubscription) -> dict:
    return {
        "id": sub.id,
        "host": urlsplit(sub.endpoint).hostname,
        "endpoint_hash": sub.endpoint_hash[:16],
        "user_agent": (sub.user_agent or "")[:80],
        "created_at": sub.created_at.isoformat() + "Z" if sub.created_at else None,
        "last_success_at": sub.last_success_at.isoformat() + "Z" if sub.last_success_at else None,
        "disabled": sub.disabled_at is not None,
        "failure_count": int(sub.failure_count or 0),
    }


# ===== fronta a odesílání =====

def notification_message(n: Notification) -> dict:
    msg = {"title": n.title, "body": (n.message or "")[:300], "url": n.action_url or "/reminders",
           "tag": f"standa-{n.source_type}-{n.source_id}", "ts": n.created_at.isoformat() + "Z" if n.created_at else None}
    if n.source_type == "reminder" and n.source_id is not None:
        # MRK-80: service worker připomínku nechá viset, zavibruje, znovu upozorní při stejném tagu (renotify)
        # a nabídne akce Hotovo / Odložit 10 min (POST na existující endpointy připomínek).
        msg.update(kind="reminder", reminder_id=int(n.source_id))
    elif n.source_type == "attendance" and n.notification_type == "attendance_prompt":
        # MRK-149: akce Byl / Nebyl → PUT /school/subject/{id}/attendance (týden z klíče attendance:<id>:<pondělí>)
        parsed = (n.dedupe_key or "").split(":")
        if len(parsed) == 3 and parsed[1].isdigit() and len(parsed[2]) == 10:
            msg.update(kind="attendance", subject_id=int(parsed[1]), week_start=parsed[2])
    return msg


def push_since(n: Notification) -> datetime:
    """Od kdy je upozornění „čerstvé“ pro push: vznik, eskalace závažnosti (`raised_at`, MRK-170) nebo konec
    odložení – podle toho, co nastalo nejpozději. Stáří pro ENQUEUE_LOOKBACK i MAX_AGE se počítá odsud."""
    since = max(n.created_at, n.raised_at or n.created_at)
    if n.snoozed_until is not None and n.snoozed_until > since:
        since = n.snoozed_until
    return since


def enqueue_deliveries(db: Session, providers: list[DeliveryProvider], now: datetime | None = None) -> int:
    """Pro nedávné nevyřešené reminder notifikace založí chybějící doručení. Idempotentní (unikátní klíč)."""
    if not providers:
        return 0
    now = now or utc_now()
    wanted = Notification.notification_type.in_(deliverable_types())
    watch_rules = watch_push_rules(db)
    if watch_rules:
        # MRK-170: důležitá upozornění pravidel Proactive Engine se zapnutým pushem
        wanted = or_(wanted, and_(Notification.rule_id.in_(sorted(watch_rules)), Notification.severity == "important"))
    lookback = now - ENQUEUE_LOOKBACK
    notes = [
        n for n in (
            db.query(Notification)
            .filter(wanted, Notification.resolved == False,  # noqa: E712
                    or_(Notification.snoozed_until.is_(None), Notification.snoozed_until <= now),
                    or_(Notification.expires_at.is_(None), Notification.expires_at > now),
                    # hrubé síto v SQL, přesně podle push_since níže (eskalace / konec odložení)
                    or_(Notification.created_at >= lookback, Notification.raised_at >= lookback,
                        Notification.snoozed_until >= lookback))
            .order_by(Notification.id)
            .all()
        )
        if push_since(n) >= lookback
    ]
    created = 0
    for provider in providers:
        targets = provider.targets(db)
        for n in notes:
            for target_id, since in targets:
                if since is not None and push_since(n) < since:
                    continue  # zařízení se přihlásilo až po zaznění → staré připomínky na něj neposílat
                key = f"{n.dedupe_key}|{provider.channel}|{target_id}"[:250]
                if db.query(Delivery.id).filter(Delivery.dedupe_key == key).first():
                    continue
                try:
                    with db.begin_nested():
                        db.add(Delivery(notification_id=n.id, channel=provider.channel, target_id=target_id,
                                        dedupe_key=key, status="pending", attempts=0, next_attempt_at=now,
                                        created_at=now))
                    created += 1
                except IntegrityError:
                    pass  # souběžný proces ho založil dřív
    db.commit()
    return created


def _recover_stale_sending(db: Session, now: datetime) -> int:
    res = db.execute(
        _sql_update(Delivery)
        .where(Delivery.status == "sending", Delivery.last_attempt_at < now - SENDING_STALE_AFTER)
        .values(status="pending", next_attempt_at=now, last_error="interrupted")
    )
    db.commit()
    return int(res.rowcount or 0)


def _finish(db: Session, d: Delivery, status: str, now: datetime, *, error: str | None = None,
            message_id: str | None = None, next_at: datetime | None = None) -> None:
    d.status = status
    d.last_error = error[:120] if error else None
    if message_id:
        d.provider_message_id = message_id[:200]
    if status == "sent":
        d.sent_at = now
    if next_at is not None:
        d.next_attempt_at = next_at
    db.commit()
    logger.info("delivery id=%s channel=%s attempt=%s status=%s error=%s",
                d.id, d.channel, d.attempts, status, error or "-")


def _deliver_one(db: Session, delivery_id: int, providers: dict[str, DeliveryProvider], now: datetime) -> str:
    d = db.get(Delivery, delivery_id)
    if d is None or d.status != "pending":
        return "skipped"
    n = db.get(Notification, d.notification_id)
    if n is None or n.resolved:
        _finish(db, d, "skipped", now, error="notification_resolved")  # uživatel už vyřídil v aplikaci
        return "skipped"
    if n.snoozed_until is not None and n.snoozed_until > now:
        # MRK-170: odloženo až po založení doručení → pokus posunout na konec odložení (pak se znovu ověří)
        d.next_attempt_at = n.snoozed_until
        db.commit()
        return "postponed"
    if n.expires_at is not None and n.expires_at <= now:
        # platnost upozornění odložení neprodlužuje (review #158) – nezávisle na čerstvosti pro push
        _finish(db, d, "skipped", now, error="expired")
        return "skipped"
    if n.created_at and now - push_since(n) > MAX_AGE:
        _finish(db, d, "skipped", now, error="expired")
        return "skipped"
    provider = providers.get(d.channel)
    if provider is None:
        _finish(db, d, "skipped", now, error="channel_disabled")
        return "skipped"
    manual = d.last_error == MANUAL_RETRY  # MRK-248: pokus po ručním opakování (requeue_failed)
    claimed = db.execute(
        _sql_update(Delivery)
        .where(Delivery.id == d.id, Delivery.status == "pending")
        .values(status="sending", attempts=Delivery.attempts + 1, last_attempt_at=now)
    )
    db.commit()
    if claimed.rowcount != 1:
        return "skipped"  # jiný proces byl rychlejší
    db.refresh(d)
    trigger = "first" if d.attempts <= 1 else ("manual_retry" if manual else "auto_retry")
    try:
        # MRK-248: id doručení → service worker potvrdí zobrazení / kliknutí (POST /push/receipt)
        result = provider.send(db, d.target_id, {**notification_message(n), "delivery_id": d.id}, d.dedupe_key)
    except Exception as exc:  # noqa: BLE001 - chyba providera = přechodná, zkusí se znovu
        db.rollback()
        result = DeliveryResult(False, error=f"exception:{type(exc).__name__}")
    db.refresh(d)
    sub = db.get(PushSubscription, d.target_id) if d.channel == CHANNEL_WEBPUSH and d.target_id else None
    if result.ok:
        if sub is not None:
            sub.last_success_at, sub.failure_count = now, 0
        _record_attempt(db, d, now, trigger, "sent")
        _finish(db, d, "sent", now, message_id=result.message_id)
        return "sent"
    if sub is not None:
        sub.failure_count = int(sub.failure_count or 0) + 1
    if result.permanent:
        if result.target_gone and sub is not None:
            sub.disabled_at = now
        _record_attempt(db, d, now, trigger, "failed", result.error or "permanent")
        _finish(db, d, "failed", now, error=result.error or "permanent")
        return "failed"
    if d.attempts >= MAX_ATTEMPTS:
        _record_attempt(db, d, now, trigger, "failed", f"exhausted:{result.error or 'transient'}")
        _finish(db, d, "failed", now, error=f"exhausted:{result.error or 'transient'}")
        return "failed"
    delay = BACKOFF_SECONDS[min(d.attempts, len(BACKOFF_SECONDS)) - 1]
    if result.retry_after:
        delay = max(delay, min(int(result.retry_after), MAX_RETRY_AFTER))
    _record_attempt(db, d, now, trigger, "retry", result.error or "transient")
    _finish(db, d, "pending", now, error=result.error or "transient", next_at=now + timedelta(seconds=delay))
    return "retry"


def _record_attempt(db: Session, d: Delivery, now: datetime, trigger: str, outcome: str,
                    error: str | None = None) -> None:
    """MRK-248: řádek historie pokusu – commitne ho `_finish` spolu se stavem doručení (jedna transakce)."""
    db.add(DeliveryEvent(delivery_id=d.id, kind="attempt", at=now, attempt=d.attempts, trigger=trigger,
                         outcome=outcome, error=error[:120] if error else None))


def process_deliveries(db: Session, providers: list[DeliveryProvider], now: datetime | None = None) -> dict:
    now = now or utc_now()
    stats = {"recovered": _recover_stale_sending(db, now), "sent": 0, "retry": 0, "failed": 0, "skipped": 0,
             "postponed": 0, "errors": 0}
    by_channel = {p.channel: p for p in providers}
    ids = [
        did for (did,) in db.query(Delivery.id)
        .filter(Delivery.status == "pending", Delivery.next_attempt_at <= now)
        .order_by(Delivery.next_attempt_at, Delivery.id)
        .limit(BATCH)
        .all()
    ]
    for did in ids:
        try:
            stats[_deliver_one(db, did, by_channel, now)] += 1
        except Exception as exc:  # noqa: BLE001 - jedno doručení nesmí zastavit ostatní
            db.rollback()
            stats["errors"] += 1
            logger.warning("delivery id=%s bookkeeping failed: %s", did, type(exc).__name__)
    return stats


def run_delivery_cycle(db: Session, providers: list[DeliveryProvider] | None = None, now: datetime | None = None) -> dict:
    """Scheduler: založ chybějící doručení a odešli splatná. Bez providerů nic nedělá."""
    providers = configured_providers() if providers is None else providers
    if not providers:
        return {"enqueued": 0, "sent": 0}
    now = now or utc_now()
    enqueued = enqueue_deliveries(db, providers, now)
    stats = process_deliveries(db, providers, now)
    return {"enqueued": enqueued, **stats, "pruned": prune_events(db, now)}


def prune_events(db: Session, now: datetime | None = None) -> int:
    """MRK-248: omezená retence historie doručení – starší než EVENT_RETENTION se maže."""
    now = now or utc_now()
    res = db.execute(_sql_delete(DeliveryEvent).where(DeliveryEvent.at < now - EVENT_RETENTION))
    db.commit()
    return int(res.rowcount or 0)


def retryable_failed(db: Session, now: datetime | None = None) -> list[Delivery]:
    """MRK-249: selhaná doručení, která má smysl zkusit znovu – jen vyčerpané PŘECHODNÉ chyby (`exhausted:*`,
    síť / 429 / 5xx) u nevyřešeného, neprošlého a stále čerstvého upozornění. Trvalé chyby (zaniklý odběr,
    odmítnuté ověření) se neopakují."""
    now = now or utc_now()
    cutoff = now - MAX_AGE
    # Platnost i čerstvost (push_since = nejpozději z created_at / raised_at / snoozed_until) už v SQL PŘED limitem –
    # jinak by staré prošlé řádky zaplnily dávku a platná doručení by se nikdy neopakovala (review #265).
    rows = (db.query(Delivery, Notification)
            .join(Notification, Notification.id == Delivery.notification_id)
            .filter(Delivery.status == "failed", Delivery.last_error.like("exhausted:%"),
                    Notification.resolved == False,  # noqa: E712
                    or_(Notification.expires_at.is_(None), Notification.expires_at > now),
                    or_(Notification.created_at >= cutoff, Notification.raised_at >= cutoff,
                        Notification.snoozed_until >= cutoff))
            .order_by(Delivery.id.desc()).limit(BATCH).all())
    return [d for d, n in rows
            if (n.expires_at is None or n.expires_at > now) and now - push_since(n) <= MAX_AGE]


def requeue_failed(db: Session, now: datetime | None = None) -> int:
    """MRK-249: vrátí `retryable_failed` do fronty (stejný řádek → žádné nové doručení ani duplicitní záznam).
    Počet pokusů se nemaže, takže proběhne právě jeden další pokus (pak znovu `failed`). Podmíněný UPDATE –
    souběžné opakování nic nezdvojí. Necommituje."""
    now = now or utc_now()
    ids = [d.id for d in retryable_failed(db, now)]
    if not ids:
        return 0
    result = db.execute(
        _sql_update(Delivery)
        .where(Delivery.id.in_(ids), Delivery.status == "failed")
        # MRK-248: značka pro historii – další pokus se zapíše jako „ruční opakování“
        .values(status="pending", next_attempt_at=now, last_error=MANUAL_RETRY)
        .execution_options(synchronize_session=False)
    )
    return int(result.rowcount or 0)


def delivery_summary(db: Session, limit: int = 10) -> list[dict]:
    rows = db.query(Delivery).order_by(Delivery.id.desc()).limit(limit).all()
    return [{"id": d.id, "channel": d.channel, "status": d.status, "attempts": d.attempts,
             "last_error": d.last_error, "created_at": d.created_at.isoformat() + "Z" if d.created_at else None,
             "sent_at": d.sent_at.isoformat() + "Z" if d.sent_at else None} for d in rows]
