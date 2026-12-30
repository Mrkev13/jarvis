"""Doménová logika Life Admin (MRK-34) – jediná cesta zápisu (REST i akce z Dnes) a čtení pro poskytovatele.

Předplatné: částka v haléřích + měna (jako Finance v1, nikdy Float), interval a den další platby. „Zaplaceno"
posune další platbu o jeden interval (fakt `life_admin.subscription.charged`, Aktivita je jeho projekce).
Doklad: konec platnosti a kolik dní předem připomínat. Nic se nemaže – jen archivace (`active` = False).

Finance se nedotýká (žádný zápis do transakcí) a částky nejdou do AI ani do Denního přehledu (MRK-60).
"""
from __future__ import annotations

import calendar
from datetime import date, timedelta

from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from modules.life_admin.models import DOCUMENT_KINDS, INTERVALS, LifeDocument, LifeSubscription
from text_utils import format_date_cz, format_num_cz
from time_utils import today_local, utc_now

AREA = "life_admin"
MAX_NAME = 120
MAX_NOTE = 500
MAX_CATEGORY = 60
MAX_AMOUNT_MINOR = 100_000_000  # 1 000 000 Kč
MAX_REMIND_DAYS = 365
DEFAULT_REMIND_DAYS = 30
CURRENCIES = ("CZK", "EUR", "USD")
SOON_DAYS = 7  # předplatné: kolik dní dopředu ukazovat platbu v Dnes

INTERVAL_LABELS = {"weekly": "týdně", "monthly": "měsíčně", "quarterly": "čtvrtletně", "yearly": "ročně"}
KIND_LABELS = {
    "id_card": "Občanský průkaz", "passport": "Cestovní pas", "driving_licence": "Řidičský průkaz",
    "insurance": "Pojištění", "car_inspection": "STK", "warranty": "Záruka", "other": "Doklad",
}
# kolikrát za rok – pro orientační měsíční náklady
_PER_YEAR = {"weekly": 52, "monthly": 12, "quarterly": 4, "yearly": 1}
_MONTHS = {"monthly": 1, "quarterly": 3, "yearly": 12}


class LifeAdminError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- čisté pomocníky ----------


def add_interval(day: date, interval: str) -> date:
    """Další platba o jeden interval později; konec měsíce se zarovná (31. 1. → 28./29. 2.)."""
    if interval == "weekly":
        return day + timedelta(days=7)
    months = _MONTHS[interval]
    m = day.month - 1 + months
    year, month = day.year + m // 12, m % 12 + 1
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def format_amount(amount_minor: int, currency: str = "CZK") -> str:
    """„199 Kč", „1 299,50 Kč", „9,99 EUR"."""
    whole, cents = divmod(int(amount_minor), 100)
    num = format_num_cz(whole, 0) if cents == 0 else f"{format_num_cz(whole, 0)},{cents:02d}"
    return f"{num} {'Kč' if currency == 'CZK' else currency}"


def monthly_minor(s: LifeSubscription) -> int:
    """Orientační měsíční náklad v haléřích (roční přepočet / 12, zaokrouhleno)."""
    return round(s.amount_minor * _PER_YEAR[s.interval] / 12)


def days_label(days: int) -> str:
    if days == 0:
        return "dnes"
    if days == 1:
        return "zítra"
    if days < 0:
        n = -days
        return f"před {n} {'dnem' if n == 1 else 'dny'}"
    return f"za {days} {'dny' if days < 5 else 'dní'}"


# ---------- čtení ----------


def subscription_dict(s: LifeSubscription, today: date) -> dict:
    return {
        "id": s.id, "name": s.name, "amount_minor": s.amount_minor, "currency": s.currency,
        "amount_label": format_amount(s.amount_minor, s.currency), "interval": s.interval,
        "interval_label": INTERVAL_LABELS[s.interval], "next_charge": s.next_charge.isoformat(),
        "days_until": (s.next_charge - today).days, "category": s.category,
        "cancel_by": s.cancel_by.isoformat() if s.cancel_by else None, "note": s.note, "active": bool(s.active),
        "monthly_minor": monthly_minor(s),
    }


def document_dict(d: LifeDocument, today: date) -> dict:
    days = (d.expires_on - today).days
    state = "expired" if days < 0 else ("soon" if days <= d.remind_days else "ok")
    return {
        "id": d.id, "name": d.name, "kind": d.kind, "kind_label": KIND_LABELS[d.kind],
        "expires_on": d.expires_on.isoformat(), "days_until": days, "remind_days": d.remind_days,
        "state": state, "note": d.note, "active": bool(d.active),
    }


def active_subscriptions(db: Session) -> list[LifeSubscription]:
    return (db.query(LifeSubscription).filter(LifeSubscription.active.is_(True))
            .order_by(LifeSubscription.next_charge, LifeSubscription.name, LifeSubscription.id).all())


def active_documents(db: Session) -> list[LifeDocument]:
    return (db.query(LifeDocument).filter(LifeDocument.active.is_(True))
            .order_by(LifeDocument.expires_on, LifeDocument.name, LifeDocument.id).all())


def monthly_totals(subs: list[LifeSubscription]) -> list[dict]:
    """Orientační měsíční náklady po měnách (nesčítá CZK s EUR)."""
    totals: dict[str, int] = {}
    for s in subs:
        totals[s.currency] = totals.get(s.currency, 0) + monthly_minor(s)
    return [{"currency": c, "amount_minor": v, "label": format_amount(v, c)} for c, v in sorted(totals.items())]


def overview(db: Session, today: date | None = None) -> dict:
    today = today or today_local()
    subs = db.query(LifeSubscription).order_by(LifeSubscription.next_charge, LifeSubscription.name).all()
    docs = db.query(LifeDocument).order_by(LifeDocument.expires_on, LifeDocument.name).all()
    active_subs = [s for s in subs if s.active]
    return {
        "date": today.isoformat(),
        "subscriptions": [subscription_dict(s, today) for s in active_subs],
        "archived_subscriptions": [subscription_dict(s, today) for s in subs if not s.active],
        "documents": [document_dict(d, today) for d in docs if d.active],
        "archived_documents": [document_dict(d, today) for d in docs if not d.active],
        "monthly_totals": monthly_totals(active_subs),
    }


def get_subscription(db: Session, sub_id: int) -> LifeSubscription:
    s = db.get(LifeSubscription, sub_id)
    if s is None:
        raise LifeAdminError(404, "Předplatné neexistuje.")
    return s


def get_document(db: Session, doc_id: int) -> LifeDocument:
    d = db.get(LifeDocument, doc_id)
    if d is None:
        raise LifeAdminError(404, "Doklad neexistuje.")
    return d


# ---------- validace ----------


def _name(value) -> str:
    text = " ".join(str(value or "").split())
    if not text:
        raise LifeAdminError(422, "Doplň název.")
    if len(text) > MAX_NAME:
        raise LifeAdminError(422, "Název je moc dlouhý.")
    return text


def _note(value) -> str | None:
    return (str(value).strip()[:MAX_NOTE] or None) if value else None


def _amount(value) -> int:
    try:
        minor = int(value)
    except (TypeError, ValueError):
        raise LifeAdminError(422, "Částka musí být číslo.")
    if not 0 <= minor <= MAX_AMOUNT_MINOR:
        raise LifeAdminError(422, "Částka je mimo rozsah.")
    return minor


def _choice(value, allowed, message: str) -> str:
    if value not in allowed:
        raise LifeAdminError(422, message)
    return value


def _remind(value) -> int:
    if value in (None, ""):
        return DEFAULT_REMIND_DAYS
    try:
        days = int(value)
    except (TypeError, ValueError):
        raise LifeAdminError(422, "Připomenutí musí být počet dní.")
    if not 0 <= days <= MAX_REMIND_DAYS:
        raise LifeAdminError(422, "Připomenutí je mimo rozsah (0–365 dní).")
    return days


def _date(value, message: str) -> date:
    if not isinstance(value, date):
        raise LifeAdminError(422, message)
    return value


def _delta(old: dict, new: dict, keys) -> dict:
    return {k: {"old": old.get(k), "new": new.get(k)} for k in keys if old.get(k) != new.get(k)}


_SUB_FIELDS = ("name", "amount_minor", "currency", "interval", "next_charge", "category", "cancel_by", "note")
_DOC_FIELDS = ("name", "kind", "expires_on", "remind_days", "note")


def _sub_values(s: LifeSubscription) -> dict:
    return {k: (getattr(s, k).isoformat() if isinstance(getattr(s, k), date) else getattr(s, k)) for k in _SUB_FIELDS}


def _doc_values(d: LifeDocument) -> dict:
    return {k: (getattr(d, k).isoformat() if isinstance(getattr(d, k), date) else getattr(d, k)) for k in _DOC_FIELDS}


# ---------- zápis: předplatné ----------


def save_subscription(db: Session, sub_id: int | None, *, name, amount_minor, next_charge, currency="CZK",
                      interval="monthly", category=None, cancel_by=None, note=None,
                      user_context: str | None = None) -> LifeSubscription:
    """Založí (sub_id None) nebo upraví předplatné. Úprava jde do Aktivity s deltou."""
    values = {
        "name": _name(name), "amount_minor": _amount(amount_minor),
        "currency": _choice(currency or "CZK", CURRENCIES, "Neznámá měna."),
        "interval": _choice(interval or "monthly", INTERVALS, "Neznámý interval."),
        "next_charge": _date(next_charge, "Doplň den další platby."),
        "category": (" ".join(str(category).split())[:MAX_CATEGORY] or None) if category else None,
        "cancel_by": _date(cancel_by, "Neplatné datum zrušení.") if cancel_by else None, "note": _note(note),
    }
    if sub_id is None:
        s = LifeSubscription(active=True, **values)
        db.add(s)
        db.flush()
        log_activity(db, AREA, "create", f"Nové předplatné: {s.name}", entity_type="life_subscription",
                     entity_id=s.id, delta={"name": {"old": None, "new": s.name}}, user_context=user_context)
        return s
    s = get_subscription(db, sub_id)
    old = _sub_values(s)
    for k, v in values.items():
        setattr(s, k, v)
    db.flush()
    delta = _delta(old, _sub_values(s), _SUB_FIELDS)
    if delta:
        log_activity(db, AREA, "update", f"Upraveno předplatné: {s.name}", entity_type="life_subscription",
                     entity_id=s.id, delta=delta, user_context=user_context)
    return s


def mark_charged(db: Session, sub_id: int, *, expected_next: date | None, user_context: str | None = None,
                 today: date | None = None) -> LifeSubscription:
    """„Zaplaceno": posune další platbu o interval. `expected_next` = den platby, který uživatel viděl – povinný
    (stale check i idempotence: opakovaná / zastaralá akce ze stránky nebo z Dnes vrátí 409, nepřeskočí období)."""
    today = today or today_local()
    if expected_next is None:
        raise LifeAdminError(422, "Chybí den platby, kterou potvrzuješ (expected_next).")
    s = get_subscription(db, sub_id)
    if not s.active:
        raise LifeAdminError(409, "Předplatné je archivované.")
    if s.next_charge != expected_next:
        raise LifeAdminError(409, "Platba se mezitím změnila – načti stránku znovu.")
    if s.next_charge > today + timedelta(days=SOON_DAYS):
        raise LifeAdminError(409, "Platba ještě není na řadě.")
    previous = s.next_charge
    s.next_charge = add_interval(previous, s.interval)
    db.flush()
    append_domain_event(
        db, event_type="life_admin.subscription.charged", aggregate_type="subscription", aggregate_id=s.id,
        payload={"subscription_id": s.id, "charged_on": previous.isoformat(), "next_charge": s.next_charge.isoformat()},
        activity=ActivityProjection(
            AREA, "charged", f"{s.name}: zaplaceno ({format_date_cz(previous)}), další {format_date_cz(s.next_charge)}",
            entity_type="life_subscription", entity_id=s.id,
            delta={"next_charge": {"old": previous.isoformat(), "new": s.next_charge.isoformat()}},
            user_context=user_context),
    )
    return s


def set_subscription_active(db: Session, sub_id: int, active: bool, *, user_context: str | None = None) -> LifeSubscription:
    s = get_subscription(db, sub_id)
    if bool(s.active) == active:
        return s
    s.active = active
    s.archived_at = None if active else utc_now()
    log_activity(db, AREA, "restore" if active else "archive",
                 f"{'Obnoveno' if active else 'Archivováno'} předplatné: {s.name}", entity_type="life_subscription",
                 entity_id=s.id, delta={"active": {"old": not active, "new": active}}, user_context=user_context)
    return s


# ---------- zápis: doklady ----------


def save_document(db: Session, doc_id: int | None, *, name, expires_on, kind="other", remind_days=None, note=None,
                  user_context: str | None = None) -> LifeDocument:
    values = {
        "name": _name(name), "kind": _choice(kind or "other", DOCUMENT_KINDS, "Neznámý druh dokladu."),
        "expires_on": _date(expires_on, "Doplň konec platnosti."), "remind_days": _remind(remind_days),
        "note": _note(note),
    }
    if doc_id is None:
        d = LifeDocument(active=True, **values)
        db.add(d)
        db.flush()
        log_activity(db, AREA, "create", f"Nový doklad: {d.name}", entity_type="life_document", entity_id=d.id,
                     delta={"name": {"old": None, "new": d.name}}, user_context=user_context)
        return d
    d = get_document(db, doc_id)
    old = _doc_values(d)
    for k, v in values.items():
        setattr(d, k, v)
    db.flush()
    delta = _delta(old, _doc_values(d), _DOC_FIELDS)
    if delta:
        log_activity(db, AREA, "update", f"Upraven doklad: {d.name}", entity_type="life_document", entity_id=d.id,
                     delta=delta, user_context=user_context)
    return d


def set_document_active(db: Session, doc_id: int, active: bool, *, user_context: str | None = None) -> LifeDocument:
    d = get_document(db, doc_id)
    if bool(d.active) == active:
        return d
    d.active = active
    d.archived_at = None if active else utc_now()
    log_activity(db, AREA, "restore" if active else "archive",
                 f"{'Obnoven' if active else 'Archivován'} doklad: {d.name}", entity_type="life_document",
                 entity_id=d.id, delta={"active": {"old": not active, "new": active}}, user_context=user_context)
    return d


# ---------- termíny pro Dnes a Denní přehled (bez částek) ----------


def due_subscriptions(db: Session, today: date) -> list[LifeSubscription]:
    """Aktivní předplatná s platbou po termínu nebo do SOON_DAYS dní."""
    return [s for s in active_subscriptions(db) if s.next_charge <= today + timedelta(days=SOON_DAYS)]


def due_documents(db: Session, today: date) -> list[LifeDocument]:
    """Aktivní doklady propadlé nebo v okně připomenutí (`remind_days` před koncem platnosti)."""
    return [d for d in active_documents(db) if (d.expires_on - today).days <= d.remind_days]


def subscription_line(s: LifeSubscription, today: date) -> str:
    """Text bez částky (Denní přehled jde do LLM – MRK-60)."""
    return f"{s.name} – platba {days_label((s.next_charge - today).days)} ({format_date_cz(s.next_charge)})"


def document_line(d: LifeDocument, today: date) -> str:
    days = (d.expires_on - today).days
    verb = "platnost skončila" if days < 0 else "platnost končí"
    return f"{d.name} ({KIND_LABELS[d.kind]}) – {verb} {days_label(days)} ({format_date_cz(d.expires_on)})"
