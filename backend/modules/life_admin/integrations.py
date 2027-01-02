"""Příspěvky Life Admin (MRK-34) do globálních agregátorů – vyhledávání, Dnes, změny a REST.

Bez AI kontextu a bez Rychlého přidání: předplatná nesou částky a ty do LLM nejdou (MRK-60). Denní přehled dostává
jen termíny bez částek (`briefing_items`, MRK-232).
"""
from __future__ import annotations

from module_contracts import (
    BriefingItem, BriefingSource, ChangeSource, activity_changes, event_changes,
    EntityRef, ModuleIntegrations, SearchSource, TodaySource,
)
from modules.life_admin import service
from modules.life_admin.exports import EXPORTS
from modules.life_admin.models import LifeDocument, LifeSubscription
from modules.life_admin.router import router
from modules.life_admin.watch import RENEWAL_RULE
from text_utils import format_date_cz, join_parts
from today_types import TodayItem

ROW_LIMIT = 500
EVENTS = ("life_admin.subscription.charged",)

# ---------- vyhledávání ----------


def search_life_admin(db, q):
    for s in db.query(LifeSubscription).order_by(LifeSubscription.name, LifeSubscription.id).limit(ROW_LIMIT).all():
        sub = join_parts("Předplatné", service.INTERVAL_LABELS[s.interval], s.category or "",
                         f"platba {format_date_cz(s.next_charge)}" if s.active else "archivované")
        yield ("life_subscription", s.id, s.name, sub, "predplatne platba subscription", "life_admin",
               f"/life-admin?subscription={s.id}")
    for d in db.query(LifeDocument).order_by(LifeDocument.name, LifeDocument.id).limit(ROW_LIMIT).all():
        sub = join_parts(service.KIND_LABELS[d.kind], f"platí do {format_date_cz(d.expires_on)}",
                         "" if d.active else "archivovaný")
        yield ("life_document", d.id, d.name, sub, "doklad platnost expirace", "life_admin",
               f"/life-admin?document={d.id}")


# ---------- Dnes ----------


def _sub_item(s: LifeSubscription, today, status: str) -> TodayItem:
    days = (s.next_charge - today).days
    actions = ["complete"] if days <= 0 else []
    subtitle = join_parts("Předplatné", service.format_amount(s.amount_minor, s.currency),
                          f"platba {service.days_label(days)}")
    return TodayItem(id=f"life_subscription:{s.id}", type="life_subscription", title=s.name, subtitle=subtitle,
                     area="life_admin", date=s.next_charge.isoformat(), status=status,
                     href=f"/life-admin?subscription={s.id}", source_id=s.id, actions=actions)


def _doc_item(d: LifeDocument, today, status: str) -> TodayItem:
    days = (d.expires_on - today).days
    verb = "platnost skončila" if days < 0 else "platnost končí"
    return TodayItem(id=f"life_document:{d.id}", type="life_document", title=d.name,
                     subtitle=join_parts(service.KIND_LABELS[d.kind], f"{verb} {service.days_label(days)}"),
                     area="life_admin", date=d.expires_on.isoformat(), status=status,
                     href=f"/life-admin?document={d.id}", source_id=d.id)


def today_timeline(c) -> list[TodayItem]:
    return [_sub_item(s, c.today, "due") for s in service.due_subscriptions(c.db, c.today) if s.next_charge == c.today]


def today_overdue(c) -> list[TodayItem]:
    subs = [_sub_item(s, c.today, "overdue") for s in service.due_subscriptions(c.db, c.today) if s.next_charge < c.today]
    docs = [_doc_item(d, c.today, "overdue") for d in service.due_documents(c.db, c.today) if d.expires_on < c.today]
    return subs + docs


def today_upcoming(c) -> list[TodayItem]:
    subs = [_sub_item(s, c.today, "upcoming") for s in service.due_subscriptions(c.db, c.today) if s.next_charge > c.today]
    docs = [_doc_item(d, c.today, "upcoming") for d in service.due_documents(c.db, c.today) if d.expires_on >= c.today]
    return subs + docs


# ---------- Denní přehled (MRK-232) ----------
# Jen název a termín – žádné částky ani měny (přehled jde do LLM, MRK-60).


def _section(days: int, soon_days: int) -> str | None:
    if days < 0:
        return "overdue"
    if days == 0:
        return "today"
    return "soon" if days <= soon_days else None


def briefing_items(req) -> list[BriefingItem]:
    out = []
    for s in service.due_subscriptions(req.db, req.today):
        days = (s.next_charge - req.today).days
        section = _section(days, service.SOON_DAYS)
        if section is None:
            continue
        when = (f"platba po termínu ({format_date_cz(s.next_charge)})" if days < 0
                else f"platba {service.days_label(days)} ({format_date_cz(s.next_charge)})")
        out.append(BriefingItem(section, f"life_subscription:{s.id}", f"Předplatné {s.name}", when, s.next_charge,
                                f"/life-admin?subscription={s.id}"))
    for d in service.due_documents(req.db, req.today):
        days = (d.expires_on - req.today).days
        verb = "platnost skončila" if days < 0 else "platnost končí"
        # doklad v okně připomenutí patří do „brzy" (okno bývá delší než týden)
        section = "overdue" if days < 0 else ("today" if days == 0 else "soon")
        out.append(BriefingItem(section, f"life_document:{d.id}", f"{d.name} ({service.KIND_LABELS[d.kind]})",
                                f"{verb} {service.days_label(days)} ({format_date_cz(d.expires_on)})", d.expires_on,
                                f"/life-admin?document={d.id}"))
    return out


INTEGRATIONS = ModuleIntegrations(
    exports=EXPORTS,  # MRK-241
    briefing=(BriefingSource("life_admin", order=50, kinds=("life_subscription", "life_document"),
                             build=briefing_items),),
    changes=(ChangeSource(
        "life_admin", areas=frozenset({"life_admin"}),
        from_event=event_changes({"subscription": "/life-admin?subscription={id}"},
                                 {"life_admin.subscription.charged": "Předplatné zaplaceno"}),
        from_activity=activity_changes({"life_subscription": "/life-admin?subscription={id}",
                                        "life_document": "/life-admin?document={id}"}, "/life-admin"),
    ),),
    search=(SearchSource("life_admin", 87, search_life_admin),),
    today=(TodaySource("life_admin", 45, timeline=today_timeline, overdue=today_overdue, upcoming=today_upcoming),),
    entity_refs=(EntityRef("life_subscription", "/life-admin?subscription={id}"),
                 EntityRef("life_document", "/life-admin?document={id}")),
    routers=(router,),
    watch_rules=(RENEWAL_RULE,),  # obnova předplatného brzy (bez částky – upozornění čte i AI kontext)
)
