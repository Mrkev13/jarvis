"""Přehledy (MRK-224, vyčleněno z `main.py`): Řídicí centrum, „Co se změnilo", denní osa a Aktivita; Téma napříč
Hubem (`GET /topic`, topic_service).

Jen čtení a deterministické skládání (bez LLM). Cesty a tvary odpovědí jsou stejné jako dřív v `main.py` (P17).
Session se bere z `database.SessionLocal` v okamžiku volání (testy ji nahrazují).
"""
from __future__ import annotations

import json
import logging
from datetime import date, datetime, timezone

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import and_

import change_feed as cf
import database
from domain_events import now_utc
from models import ActivityLog
from module_registry import all_contributions, current_access
from modules.school.exam_prep import PrepError
from modules.school.exam_summary import build_summary as build_exam_summary
from notifications_service import list_notifications, notifications_summary
from planner_service import generate_plan
from time_utils import today_local
from timeline_service import get_day_timeline
import load_map_service
import topic_service

router = APIRouter()


def get_notifications_preview(db, limit: int = 3, now: datetime | None = None):
    rows = list_notifications(db, unread_only=True, include_resolved=False, now=now)
    sev_rank = {"important": 0, "warning": 1, "info": 2}
    rows.sort(key=lambda n: (
        sev_rank.get((n.get("severity") or "info").lower(), 3),
        -(n.get("created_at_ts") or 0),
    ))
    return rows[:max(0, int(limit))]


@router.get("/dashboard")
def dashboard_get():
    access = current_access()
    db = database.SessionLocal()
    try:
        today_plan = generate_plan(db, mode="daily")
        db.commit()
        # Roadmap 6C: položky vypnutého modulu se vynechají.
        today_actions = [a for a in (today_plan.get("actions") or []) if access.allows_ref(a.get("ref"), "dashboard")]
        summary_text = today_plan.get("summary") or ""

        today_deadline = None
        for a in today_actions:
            reason = a.get("reason") or ""
            if "dnes" in reason.lower():
                today_deadline = a
                break

        today = {
            "summary": summary_text,
            "actions": today_actions[:3],
            "today_deadline": today_deadline,
        }

        notif_summary = notifications_summary(db)
        notif_preview = get_notifications_preview(db, limit=3)

        notifications = {
            "unread": int(notif_summary.get("unread") or 0),
            "important": int(notif_summary.get("important") or 0),
            "warning": int(notif_summary.get("warning") or 0),
            "info": int(notif_summary.get("info") or 0),
            "preview": notif_preview,
        }

        # MRK-20: sekce modulů. Klíč je v odpovědi vždy (tvar stálý); vypnutý modul = `empty` a nic se nepočítá.
        sections = {sec.key: sec.empty for _owner, sec in all_contributions("dashboard", access.modules)}
        for owner, sec in access.contributions("dashboard"):
            try:
                sections[sec.key] = sec.build(db, access)
            except Exception:  # noqa: BLE001 – jeden modul nesmí shodit Řídicí centrum (widget ukáže prázdný stav)
                logging.getLogger(__name__).exception("dashboard: section %s (%s) failed", sec.key, owner)
                db.rollback()

        # MRK-78: „recent_activity" odstraněno – frontend ho nečetl; změny ukazuje widget „Od včera" (GET /changes).
        return {
            "today": today,
            "notifications": notifications,
            **sections,
        }
    finally:
        db.close()


def parse_iso_dt(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        parsed = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None
    # Sloupce jsou naive UTC. Aware hodnotu by PostgreSQL porovnal přes časovou zónu session (Europe/Prague),
    # takže by se filtr Aktivity posunul o 1–2 h – proto převod na naive UTC.
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed


@router.get("/changes")
def changes_get(since: str | None = None, module: str | None = None, limit: int = 50):
    """MRK-28: „Co se změnilo" – změny za období z doménových událostí a Aktivity (bez LLM).
    Kontrakt: docs/what-changed.md."""
    try:
        since_dt = cf.parse_since(since, now_utc())
        modules = cf.parse_modules(module)
    except cf.ChangeFeedError as err:
        raise HTTPException(status_code=422, detail=str(err))
    db = database.SessionLocal()
    try:
        return cf.build(db, current_access(), since=since_dt, modules=modules, limit=cf.clamp_limit(limit))
    finally:
        db.close()


@router.get("/timeline/day")
def timeline_day(day: date = Query(alias="date"), free_blocks: bool = True,
                 min_minutes: int = Query(default=30, ge=5, le=720)):
    """MRK-13: denní osa – termíny/celodenní, časové položky a odvozené volné bloky (bez LLM, nic neukládá).
    Kontrakt: docs/calendar.md (Day timeline)."""
    db = database.SessionLocal()
    try:
        return get_day_timeline(db, current_access(), day=day, include_free_blocks=free_blocks, min_minutes=min_minutes)
    finally:
        db.close()


@router.get("/timeline/load-map")
def timeline_load_map(start: date | None = None, days: int = Query(default=load_map_service.DEFAULT_DAYS, ge=1,
                                                                   le=load_map_service.MAX_DAYS)):
    """MRK-264: mapa vytíženosti – obsazeno, volno, termíny a odhad práce po dnech (bez LLM, nic neukládá).
    Výchozí start = dnes (Praha). Kontrakt: docs/calendar.md (Load map)."""
    db = database.SessionLocal()
    try:
        return load_map_service.build_load_map(db, current_access(), start=start or today_local(), days=days)
    finally:
        db.close()


@router.get("/activity")
def activity_list(
    area: str | None = None,
    action_type: str | None = None,
    limit: int = 50,
    offset: int = 0,
    from_date: str | None = None,
    to_date: str | None = None,
    q: str | None = None,
):
    limit_val = max(1, min(int(limit or 50), 500))
    offset_val = max(0, int(offset or 0))

    db = database.SessionLocal()
    try:
        query = db.query(ActivityLog)
        conditions = []

        if area:
            # více oblastí čárkou („finance,work") – filtr Aktivity umožňuje vybrat několik najednou
            areas = [a.strip() for a in area.split(",") if a.strip()]
            if areas:
                conditions.append(ActivityLog.area.in_(areas))
        if action_type:
            conditions.append(ActivityLog.action_type == action_type)
        if q:
            qpat = f"%{q}%"
            conditions.append(ActivityLog.summary.ilike(qpat))
        from_dt = parse_iso_dt(from_date)
        if from_dt:
            conditions.append(ActivityLog.timestamp >= from_dt)
        to_dt = parse_iso_dt(to_date)
        if to_dt:
            conditions.append(ActivityLog.timestamp <= to_dt)

        if conditions:
            query = query.filter(and_(*conditions))

        total = query.count()
        items = (
            query.order_by(ActivityLog.timestamp.desc(), ActivityLog.id.desc())
            .limit(limit_val)
            .offset(offset_val)
            .all()
        )
        return {
            "items": [
                {
                    "id": r.id,
                    "timestamp": r.timestamp.isoformat() if r.timestamp else None,
                    "area": r.area,
                    "action_type": r.action_type,
                    "entity_type": r.entity_type,
                    "entity_id": r.entity_id,
                    "summary": r.summary,
                    "user_context": r.user_context,
                }
                for r in items
            ],
            "total": total,
            "limit": limit_val,
            "offset": offset_val,
        }
    finally:
        db.close()


@router.get("/activity/{item_id}")
def activity_detail(item_id: int):
    db = database.SessionLocal()
    try:
        r = db.query(ActivityLog).filter(ActivityLog.id == item_id).first()
        if r is None:
            raise HTTPException(status_code=404, detail="ActivityLog not found")
        delta_obj = None
        if r.delta_json:
            try:
                delta_obj = json.loads(r.delta_json)
            except Exception:
                delta_obj = {"_raw": r.delta_json}
        return {
            "id": r.id,
            "timestamp": r.timestamp.isoformat() if r.timestamp else None,
            "area": r.area,
            "action_type": r.action_type,
            "entity_type": r.entity_type,
            "entity_id": r.entity_id,
            "summary": r.summary,
            "delta": delta_obj,
            "user_context": r.user_context,
            "dedupe_key": r.dedupe_key,
        }
    finally:
        db.close()


# MRK-266: souhrn přípravy na zkoušku – skládá příspěvky `study_progress` víc modulů přes registr (modul Škola
# registr importovat nesmí), proto žije v jádře. Cesta pod /school → vypnutá Škola = 404 (`require_module_available`).
@router.get("/school/exam-prep/{exam_id}/summary")
def exam_prep_summary(exam_id: int):
    db = database.SessionLocal()
    try:
        return build_exam_summary(db, current_access(), exam_id)
    except PrepError as error:
        raise HTTPException(status_code=error.status, detail={"code": error.code, "message": str(error)}) from None
    finally:
        db.close()


@router.get("/topic")
def topic_get(q: str = ""):
    """Vše k jednomu tématu napříč Hubem (bez Finance). Chráněné globální auth dependency; dotaz se neloguje."""
    db = database.SessionLocal()
    try:
        return topic_service.topic(db, q)
    finally:
        db.close()


# Měsíční archiv „co se stalo" (Markdown + tisk) – vlastní soubor, připojený sem, aby main.py nerostl (P16)
from monthly_archive_router import router as monthly_archive_router  # noqa: E402

router.include_router(monthly_archive_router)
