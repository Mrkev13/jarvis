"""MRK-273: read-only kontrola konzistence osobních dat (Systém → Diagnostika). Navazuje na MRK-249.

Každá kontrola hlídá jeden jasný doménový invariant, který databáze sama nevynutí (chybí cizí klíč, jde o stav
napříč sloupci nebo o duplicitu, kterou kód předpokládá vyloučenou). Pravidla:

- **Jen na požádání** (`GET /system/consistency`), nic se neukládá, neopravuje ani neplánuje; žádný zápis do DB.
- **Omezené dotazy:** každá kontrola vrátí počet a nejvýš SAMPLE_LIMIT ukázkových id (čísla, nikdy obsah).
- **Izolace:** výpadek jedné kontroly (výjimka) se ukáže jako `error` s kódem typu výjimky a ostatní běží dál
  (po chybě rollback, aby PostgreSQL neodmítl další dotazy v přerušené transakci).
- **Finance odděleně:** finanční kontroly jsou jen na `GET /system/consistency/finance`, jen při zapnutém modulu
  Finance, nikdy v souhrnném přehledu, Provozních chybách ani v AI (MRK-60).
- Výstup: pevné české popisky z kódu, klíč kontroly, stav, počet, ukázková id, doba běhu – žádné secrets ani texty.
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import exists, func, literal, not_, or_, select
from sqlalchemy.orm import Session, aliased

import database
from delivery_models import DeliveryEvent
from module_registry import current_access
from models import Delivery, FinanceTransaction, Goal, Memory, Notification, PushSubscription, Reminder, WorkSession
from time_utils import utc_now

SAMPLE_LIMIT = 10
REMINDER_STATUSES = ("scheduled", "fired", "done", "cancelled")  # reminder_service.STATUS_*
WEBPUSH = "webpush"  # delivery_service.CHANNEL_WEBPUSH

router = APIRouter(prefix="/system/consistency", tags=["system"])


@dataclass(frozen=True)
class Check:
    key: str
    area: str
    label: str      # co je špatně (pevná věta)
    hint: str       # co s tím (pevná věta)
    query: Callable[[Session], object]  # vrací select(id) nekonzistentních řádků


def _ids(db: Session, stmt) -> tuple[int, list[int]]:
    sub = stmt.subquery()
    count = db.execute(select(func.count()).select_from(sub)).scalar() or 0
    sample = [r[0] for r in db.execute(select(sub.c[0]).order_by(sub.c[0]).limit(SAMPLE_LIMIT)).all()]
    return int(count), sample


# ---------- invarianty mimo Finance ----------

def _notifications_duplicate_open(db):
    """Proactive engine a služby předpokládají nejvýš jedno nevyřešené upozornění na dedupe klíč."""
    other = aliased(Notification)
    return select(Notification.id).where(
        Notification.resolved.is_(False),
        exists().where(other.dedupe_key == Notification.dedupe_key, other.resolved.is_(False), other.id < Notification.id))


def _notifications_orphan_reminder(db):
    return select(Notification.id).where(
        Notification.source_type == "reminder", Notification.source_id.isnot(None),
        ~exists().where(Reminder.id == Notification.source_id))


def _deliveries_orphan_notification(db):
    return select(Delivery.id).where(~exists().where(Notification.id == Delivery.notification_id))


def _deliveries_orphan_subscription(db):
    return select(Delivery.id).where(
        Delivery.channel == WEBPUSH, Delivery.target_id.isnot(None),
        ~exists().where(PushSubscription.id == Delivery.target_id))


def _deliveries_sent_without_time(db):
    return select(Delivery.id).where(Delivery.status == "sent", Delivery.sent_at.is_(None))


def _delivery_events_orphan(db):
    return select(DeliveryEvent.id).where(~exists().where(Delivery.id == DeliveryEvent.delivery_id))


def _reminders_unknown_status(db):
    return select(Reminder.id).where(not_(Reminder.status.in_(REMINDER_STATUSES)))


SUPERSEDE_MAX_DEPTH = 500  # pojistka rekurze: delší řetězec nahrazení osobní paměť nemá


def _memories_self_supersede(db):
    """Vzpomínka, ze které se po vazbách `supersedes_id` dojde zpět k ní samé (cyklus libovolné délky ≤ limit).
    Rekurzivní CTE: každý krok jde po jediné vazbě, končí návratem na start, koncem řetězce nebo limitem hloubky."""
    m = aliased(Memory)
    walk = (select(Memory.id.label("start"), Memory.supersedes_id.label("cur"), literal(1).label("depth"))
            .where(Memory.supersedes_id.isnot(None))
            .cte("supersede_walk", recursive=True))
    walk = walk.union_all(
        select(walk.c.start, m.supersedes_id, walk.c.depth + 1)
        .join(m, m.id == walk.c.cur)
        .where(m.supersedes_id.isnot(None), walk.c.cur != walk.c.start, walk.c.depth < SUPERSEDE_MAX_DEPTH))
    return select(walk.c.start).where(walk.c.cur == walk.c.start).distinct()


def _goals_progress_range(db):
    return select(Goal.id).where(or_(Goal.progress < 0, Goal.progress > 100))


def _work_sessions_invalid(db):
    return select(WorkSession.id).where(or_(WorkSession.hours <= 0, WorkSession.hours > 24,
                                            WorkSession.hourly_rate < 0))


CORE_CHECKS: tuple[Check, ...] = (
    Check("notifications_duplicate_open", "notifications", "Víc nevyřešených upozornění se stejným klíčem",
          "Starší duplicitu vyřeš v Upozorněních; hlídání pak pracuje jen s jedním.", _notifications_duplicate_open),
    Check("notifications_orphan_reminder", "notifications", "Upozornění odkazuje na smazanou připomínku",
          "Upozornění označ jako vyřízené.", _notifications_orphan_reminder),
    Check("deliveries_orphan_notification", "delivery", "Doručení bez upozornění",
          "Neškodí, doručení se už neodešle; vyčistí ho údržba fronty.", _deliveries_orphan_notification),
    Check("deliveries_orphan_subscription", "delivery", "Doručení na zařízení, které už neodebírá",
          "Zapni upozornění na zařízení znovu, nebo doručení nech dojít.", _deliveries_orphan_subscription),
    Check("deliveries_sent_without_time", "delivery", "Doručení „odesláno“ bez času odeslání",
          "Nahlas chybu – stav vznikl mimo frontu doručování.", _deliveries_sent_without_time),
    Check("delivery_events_orphan", "delivery", "Historie doručení bez doručení",
          "Neškodí; zmizí s retencí historie (30 dní).", _delivery_events_orphan),
    Check("reminders_unknown_status", "reminders", "Připomínka v neznámém stavu",
          "Připomínku uprav nebo smaž v Připomínkách.", _reminders_unknown_status),
    Check("memories_supersede_cycle", "memory", "Vzpomínka nahrazuje sama sebe (cyklus)",
          "Uprav vzpomínku v Paměti – nahrazení musí vést jedním směrem.", _memories_self_supersede),
    Check("goals_progress_range", "goals", "Cíl s průběhem mimo 0–100 %",
          "Oprav průběh cíle v Cílech.", _goals_progress_range),
    Check("work_sessions_invalid", "work", "Směna s neplatnými hodinami nebo sazbou",
          "Oprav nebo smaž směnu v Práci (hodiny 0–24, sazba ≥ 0).", _work_sessions_invalid),
)


# ---------- Finance (jen odděleně, MRK-60) ----------

def _finance_effective_category(db):
    expected = func.coalesce(FinanceTransaction.override_category_id, FinanceTransaction.system_category_id)
    return select(FinanceTransaction.id).where(
        FinanceTransaction.effective_category_id.is_distinct_from(expected))


def _work_sessions_missing_finance_tx(db):
    return select(WorkSession.id).where(
        WorkSession.finance_transaction_id.isnot(None),
        ~exists().where(FinanceTransaction.id == WorkSession.finance_transaction_id))


FINANCE_CHECKS: tuple[Check, ...] = (
    Check("finance_effective_category", "finance", "Transakce s účinnou kategorií jinou než ruční / pravidlová",
          "Kategorii transakce nastav znovu v Transakcích.", _finance_effective_category),
    Check("work_sessions_missing_finance_tx", "finance", "Směna odkazuje na smazanou transakci",
          "Jen historická vazba (MRK-60) – směna i výdělek zůstávají platné.", _work_sessions_missing_finance_tx),
)


def run_checks(db: Session, checks: tuple[Check, ...]) -> dict:
    """Spustí kontroly izolovaně; nic nezapisuje (na konci rollback)."""
    results = []
    for check in checks:
        started = time.monotonic()
        try:
            count, sample = _ids(db, check.query(db))
            status = "ok" if count == 0 else "issues"
            error = None
        except Exception as exc:  # noqa: BLE001 - jedna kontrola nesmí shodit ostatní
            db.rollback()
            count, sample, status, error = 0, [], "error", type(exc).__name__[:60]
        results.append({"key": check.key, "area": check.area, "label": check.label, "hint": check.hint,
                        "status": status, "count": count, "sample_ids": sample, "error": error,
                        "duration_ms": round((time.monotonic() - started) * 1000)})
    db.rollback()  # read-only: nic nezůstane rozpracované
    summary = {s: sum(1 for r in results if r["status"] == s) for s in ("ok", "issues", "error")}
    return {"checked_at": utc_now().isoformat() + "Z", "sample_limit": SAMPLE_LIMIT, "summary": summary,
            "checks": results}


def _finance_enabled() -> bool:
    return current_access().is_available("finance")


def _respond(checks: tuple[Check, ...]):
    db = database.SessionLocal()
    try:
        return JSONResponse(run_checks(db, checks), headers={"Cache-Control": "no-store"})
    finally:
        db.close()


@router.get("")
def consistency():
    return _respond(CORE_CHECKS)


@router.get("/finance")
def consistency_finance():
    if not _finance_enabled():
        raise HTTPException(status_code=404, detail="Modul Finance je vypnutý.")
    return _respond(FINANCE_CHECKS)
