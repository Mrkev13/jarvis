"""MRK-145: školní termíny z Moodlu (MRK-76) do Google kalendáře „Standa Hub“ (docs/google-calendar-write.md §3, §11).

Most patří Škole (jako `school_moodle.py`): modul Kalendář o předmětech neví, tenhle soubor spojí jeho události
z Moodlu s předměty a zapisuje je přes připojení z MRK-143 (`google_write`). Jednosměrně Hub → Google.

- Termín = aktivní jednorázová událost zdroje `moodle` spárovaná s předmětem (`school_moodle.event_subjects`).
  Opakované události z Moodlu (RRULE) se nezapisují – zápis je jen pro jednorázové termíny.
- V Googlu: celodenní (`date`) nebo s časem podle zdroje, název = název termínu, popis jen název předmětu a odkaz do
  Hubu (žádný obsah zadání ani místo), bez upozornění. Soukromé vlastnosti `hub_kind` / `hub_id`.
- Allowlist: jediná kategorie `school_deadline`. Finance, práce, připomínky ani jiné moduly sem nevedou – zdrojem je
  výhradně dotaz níže (Moodle + předmět).
- Co se má zapsat, se každý běh spočítá z DB a porovná s `content_hash` odkazu – bez fronty událostí, takže se projeví
  i změna párování kurzu s předmětem. Google se volá jen při rozdílu. Zrušení, zmizení ze zdroje (`source_missing_at`)
  nebo ztráta předmětu → smazání v Googlu. Jednou za 24 h úplné porovnání se seznamem z Googlu (ruční úprava → přepsání,
  cizí událost s `hub_kind=school_deadline` → smazání).
- Zapnutí i vypnutí je potvrzená akce s Aktivitou; vypnutí smaže termíny z kalendáře (zbytek po výpadku další běh).
- Chyby jen jako kategorie (`integration_sync_states`, klíč `google_calendar_school`), prodleva 5 min → nejvýš 6 h.
  Token, ID kalendáře ani odpovědi Googlu nejdou ven ani do logu.
"""
from __future__ import annotations

import hashlib
import json
import logging
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException
from sqlalchemy.orm import Session

import database
import integration_status
import school_moodle
from activity_service import log_activity
from env_config import env_str
from integration_models import IntegrationSyncState
from modules.calendar import google_write as gw
from modules.calendar.google_projection import google_event_id
from modules.calendar.models import CalendarEvent, CalendarGoogleLink, CalendarGoogleSyncState, CalendarSource, now_utc
from time_utils import APP_TZ

log = logging.getLogger("standa_hub.google_calendar_school")

KIND = "school_deadline"
CATEGORIES = (KIND,)  # allowlist kategorií zápisu ze Školy (docs/google-calendar-write.md §3)
STATUS_KEY = "google_calendar_school"
SYNC_INTERVAL_SECONDS = 300
FULL_EVERY = timedelta(hours=24)
BACKOFF_BASE = timedelta(minutes=5)
BACKOFF_MAX = timedelta(hours=6)
AREA = "school"
LABEL = "Google Kalendář – školní termíny"

ProjectionError = gw.GoogleWriteError


# ---------- co má být v Googlu ----------


def hub_link(event_id: int) -> str:
    """Odkaz do Hubu. `GOOGLE_CALENDAR_HUB_URL` (adresa frontendu) je volitelná; bez ní jen cesta."""
    path = f"/calendar?event={event_id}"
    base = env_str("GOOGLE_CALENDAR_HUB_URL").rstrip("/")
    return f"{base}{path}" if base.startswith(("https://", "http://")) else path


def _deadline_rows(db: Session) -> list[CalendarEvent]:
    return (db.query(CalendarEvent).join(CalendarSource, CalendarSource.id == CalendarEvent.source_id)
            .filter(CalendarSource.config_key == "moodle", CalendarEvent.recurrence_id == "",
                    CalendarEvent.course_ref.isnot(None))
            .order_by(CalendarEvent.id).all())


def _when(row: CalendarEvent) -> tuple[dict, dict]:
    if row.all_day:
        return {"date": row.starts_on.isoformat()}, {"date": row.ends_on.isoformat()}
    return ({"dateTime": row.starts_at.astimezone(APP_TZ).isoformat(), "timeZone": APP_TZ.key},
            {"dateTime": row.ends_at.astimezone(APP_TZ).isoformat(), "timeZone": APP_TZ.key})


def desired(db: Session) -> dict[int, dict]:
    """{id události Hubu: tělo události v Googlu} pro všechny termíny, které mají v Googlu být."""
    rows = [r for r in _deadline_rows(db)
            if r.status == "active" and r.source_missing_at is None and not r.rrule and not r.recurrence_metadata]
    subjects = school_moodle.event_subjects(db, (r.id for r in rows))
    out: dict[int, dict] = {}
    for row in rows:
        subject = subjects.get(row.id)
        if subject is None:
            continue
        start, end = _when(row)
        out[row.id] = {
            "id": google_event_id(KIND, row.id),
            "summary": row.title,
            "description": f"{subject.name} · Standa Hub: {hub_link(row.id)}",
            "start": start,
            "end": end,
            "status": "confirmed",
            "transparency": "transparent",  # termín neblokuje čas
            "reminders": {"useDefault": False, "overrides": []},
            "extendedProperties": {"private": {"hub_kind": KIND, "hub_id": str(row.id)}},
        }
    return out


def content_hash(body: dict) -> str:
    return hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


# ---------- stav ----------


def _state(db: Session) -> CalendarGoogleSyncState:
    st = db.get(CalendarGoogleSyncState, KIND)
    if st is None:
        st = CalendarGoogleSyncState(kind=KIND, enabled=False, cursor_event_id=0, updated_at=now_utc())
        db.add(st)
        db.flush()
    return st


def _links(db: Session) -> dict[int, CalendarGoogleLink]:
    return {link.hub_id: link for link in db.query(CalendarGoogleLink).filter_by(kind=KIND).all()}


def _pending(db: Session, want: dict[int, dict], links: dict[int, CalendarGoogleLink]) -> int:
    changed = sum(1 for hub_id, body in want.items()
                  if (link := links.get(hub_id)) is None or link.status != "active"
                  or link.content_hash != content_hash(body))
    gone = sum(1 for hub_id, link in links.items() if link.status == "active" and hub_id not in want)
    return changed + gone


def next_attempt_at(db: Session) -> datetime | None:
    row = db.get(IntegrationSyncState, STATUS_KEY)
    if row is None or not row.consecutive_failures or row.last_failure_at is None:
        return None
    delay = min(BACKOFF_MAX, BACKOFF_BASE * (2 ** min(row.consecutive_failures - 1, 10)))
    return row.last_failure_at.replace(tzinfo=timezone.utc) + delay


def status(db: Session) -> dict:
    """Jediné, co jde ven: zapnuto, počty, čas, kategorie chyby. Nikdy token ani ID kalendáře."""
    st = db.get(CalendarGoogleSyncState, KIND)
    row = db.get(IntegrationSyncState, STATUS_KEY)
    error = row.last_error if row is not None and row.consecutive_failures else None
    enabled = bool(st and st.enabled)
    want = desired(db) if enabled else {}
    nxt = next_attempt_at(db) if error else None
    return {
        "enabled": enabled,
        "connected": bool(gw.load_state().get("refresh_token")) if gw.configured() else False,
        "linked": db.query(CalendarGoogleLink).filter_by(kind=KIND, status="active").count(),
        "deadlines": len(want),
        "pending": _pending(db, want, _links(db)) if enabled else 0,
        "last_sync_at": st.last_sync_at.isoformat() if st and st.last_sync_at else None,
        "last_full_at": st.last_full_at.isoformat() if st and st.last_full_at else None,
        "error": error,
        "error_text": gw.ERROR_TEXT.get(error, gw.ERROR_TEXT["unavailable"]) if error else None,
        "next_attempt_at": nxt.isoformat() if nxt else None,
    }


# ---------- zápis ----------


class _Run:
    def __init__(self, db: Session, token: str, cal_id: str):
        self.db, self.token, self.cal_id = db, token, cal_id
        self.counts = {"created": 0, "updated": 0, "deleted": 0, "overwritten": 0}

    def _insert(self, body: dict) -> dict:
        try:
            return gw.client().insert_event(self.token, self.cal_id, body)
        except gw.GoogleError as err:
            if err.category != "conflict":
                raise
            return gw.client().update_event(self.token, self.cal_id, body["id"], body)  # retry po výpadku

    def upsert(self, hub_id: int, body: dict, link: CalendarGoogleLink | None, *, force: bool = False) -> None:
        digest = content_hash(body)
        if link is not None and link.status == "active" and link.content_hash == digest and not force:
            return
        created = link is None or link.status != "active" or link.content_hash is None
        if link is None:
            link = CalendarGoogleLink(kind=KIND, hub_id=hub_id, google_event_id=body["id"], status="active")
            self.db.add(link)
        if created:
            result = self._insert(body)
        else:
            try:
                result = gw.client().update_event(self.token, self.cal_id, link.google_event_id, body)
            except gw.GoogleError as err:
                if err.category != "not_found":
                    raise
                result = self._insert(body)
        result = result or {}
        link.google_event_id = body["id"]
        link.ical_uid = result.get("iCalUID") or link.ical_uid
        link.etag = result.get("etag")
        link.content_hash = digest
        link.status = "active"
        link.synced_at = now_utc()
        self.db.flush()
        self.counts["overwritten" if force and not created else "created" if created else "updated"] += 1

    def delete(self, link: CalendarGoogleLink) -> None:
        gw.client().delete_event(self.token, self.cal_id, link.google_event_id)
        link.status = "deleted"
        link.content_hash = None
        link.etag = None
        link.synced_at = now_utc()
        self.db.flush()
        self.counts["deleted"] += 1


def _apply(run: _Run, want: dict[int, dict], links: dict[int, CalendarGoogleLink], *, full: bool) -> None:
    remote: dict[str, dict] = {}
    if full:
        remote = {e["id"]: e for e in gw.client().list_events(run.token, run.cal_id, KIND) if not e.get("recurringEventId")}
    for hub_id, body in want.items():
        link = links.get(hub_id)
        tampered = False
        if full and link is not None and link.status == "active":
            current = remote.get(link.google_event_id)
            tampered = current is None or bool(link.etag and current.get("etag") != link.etag)
        run.upsert(hub_id, body, link, force=tampered)
    for hub_id, link in links.items():
        if hub_id not in want and (link.status == "active" or link.google_event_id in remote):
            run.delete(link)
    if full:
        known = {body["id"] for body in want.values()} | {link.google_event_id for link in links.values()}
        for event_id in remote:
            if event_id not in known:  # událost Hubu bez záznamu (např. smazaná DB) → pryč
                gw.client().delete_event(run.token, run.cal_id, event_id)
                run.counts["deleted"] += 1


def sync(db: Session, *, manual: bool = False, now: datetime | None = None, full: bool | None = None) -> dict:
    """Jeden běh. Scheduler respektuje prodlevu po chybě, ruční běh ji přeskočí. Volající commituje (i při chybě)."""
    now = now or now_utc()
    st = _state(db)
    links = _links(db)
    leftovers = [link for link in links.values() if link.status == "active"]
    if not st.enabled and not leftovers:
        return {"ran": False, "reason": "disabled", **status(db)}
    if not manual:
        nxt = next_attempt_at(db)
        if nxt is not None and now < nxt:
            return {"ran": False, "reason": "backoff", **status(db)}
    try:
        token, cal_id = gw.access(db)
    except gw.GoogleWriteError as err:
        if err.category == "not_connected":
            return {"ran": False, "reason": "not_connected", **status(db)}
        _failed(db, err.category, now)
        raise ProjectionError(err.status, err.category) from None
    run = _Run(db, token, cal_id)
    try:
        if not st.enabled:  # vypnuto: dosmazat, co po výpadku zůstalo
            for link in leftovers:
                run.delete(link)
        else:
            do_full = full if full is not None else (st.last_full_at is None or now - st.last_full_at >= FULL_EVERY)
            _apply(run, desired(db), links, full=do_full)
            if do_full:
                st.last_full_at = now
    except gw.GoogleError as err:
        category = "unavailable" if err.category in ("conflict", "not_found") else err.category
        _failed(db, category, now)
        if any(run.counts.values()):
            _log_summary(db, run.counts)
        raise ProjectionError(503, category) from None
    st.last_sync_at = now
    st.updated_at = now
    integration_status.note(db, STATUS_KEY, True, now=now.replace(tzinfo=None))
    if any(run.counts.values()):
        _log_summary(db, run.counts)
    return {"ran": True, **run.counts, **status(db)}


def _summary(counts: dict) -> str:
    parts = [f"{label} {counts[k]}" for k, label in (("created", "vytvořeno"), ("updated", "upraveno"),
                                                      ("deleted", "smazáno"), ("overwritten", "přepsáno"))
             if counts[k]]
    return f"{LABEL}: " + ", ".join(parts)


def _log_summary(db: Session, counts: dict) -> None:
    log_activity(db, AREA, "google_sync", _summary(counts), entity_type="google_calendar",
                 delta={k: {"old": None, "new": v} for k, v in counts.items() if v}, user_context="system",
                 dedupe_key=f"{AREA}:google_sync:{secrets.token_hex(8)}")


def _failed(db: Session, category: str, now: datetime) -> None:
    row = db.get(IntegrationSyncState, STATUS_KEY)
    first = row is None or not row.consecutive_failures
    integration_status.note(db, STATUS_KEY, False, category, now=now.replace(tzinfo=None))
    log.warning("google calendar school projection failed: %s", category)
    if first:
        text = "Google nedostupný" if category in ("unavailable", "rate_limited") else "synchronizace selhala"
        log_activity(db, AREA, "google_sync_failed", f"{LABEL}: {text} ({category})", entity_type="google_calendar",
                     delta={"error": {"old": None, "new": category}}, user_context="system",
                     dedupe_key=f"{AREA}:google_sync_failed:{secrets.token_hex(8)}")


# ---------- zapnutí / vypnutí (potvrzené akce) ----------


def enable(db: Session, *, user_context: str | None = "manual") -> dict:
    if not gw.load_state().get("refresh_token"):
        raise gw.GoogleWriteError(409, "not_connected")
    st = _state(db)
    if st.enabled:
        return status(db)
    st.enabled = True
    st.last_full_at = None  # první běh = úplné porovnání
    st.updated_at = now_utc()
    db.flush()
    log_activity(db, AREA, "google_projection_on", "Školní termíny do Google Kalendáře zapnuty",
                 entity_type="google_calendar", delta={"enabled": {"old": False, "new": True}},
                 user_context=user_context, dedupe_key=f"{AREA}:google_projection_on:{secrets.token_hex(8)}")
    return status(db)


def disable(db: Session, *, user_context: str | None = "manual") -> dict:
    """Vypne kategorii; její události v kalendáři „Standa Hub“ smaže hned následující běh (volá router)."""
    st = _state(db)
    if not st.enabled:
        return status(db)
    linked = db.query(CalendarGoogleLink).filter_by(kind=KIND, status="active").count()
    st.enabled = False
    st.updated_at = now_utc()
    db.flush()
    log_activity(db, AREA, "google_projection_off", f"Školní termíny do Google Kalendáře vypnuty – mažu {linked} událostí",
                 entity_type="google_calendar", delta={"enabled": {"old": True, "new": False},
                                                       "linked": {"old": linked, "new": 0}},
                 user_context=user_context, dedupe_key=f"{AREA}:google_projection_off:{secrets.token_hex(8)}")
    return status(db)


def run_scheduled(session_factory=None) -> None:
    """Job scheduleru (cca 5 min). Vypnutý Kalendář, bez připojení nebo vypnuto = nic; chyba jen zaznamenaná."""
    if not school_moodle.calendar_enabled():
        return
    db = (session_factory or database.SessionLocal)()
    try:
        try:
            sync(db)
        except ProjectionError:
            pass
        db.commit()
    except Exception:
        db.rollback()
        log.exception("google calendar school projection job crashed")
    finally:
        db.close()


# ---------- REST ----------

router = APIRouter(prefix="/school/google-calendar", tags=["school"])


def _call(fn):
    """Chyba Google = stav a Aktivita se uloží, pak HTTP chyba s kategorií (stejně jako /calendar/google/*)."""
    if not school_moodle.calendar_enabled():
        raise HTTPException(status_code=409, detail={"category": "calendar_disabled",
                                                     "message": "Modul Kalendář je vypnutý."})
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except gw.GoogleWriteError as error:
        db.commit()
        raise HTTPException(status_code=error.status,
                            detail={"category": error.category, "message": error.message}) from None
    except Exception:
        db.rollback()
        raise HTTPException(status_code=500, detail={"category": "calendar_operation_failed"}) from None
    finally:
        db.close()


def _then_sync() -> dict:
    """Po zapnutí / vypnutí hned jeden běh: výpadek Googlu přepnutí nevrátí, jen se ukáže chyba ve stavu."""
    try:
        _call(lambda db: sync(db, manual=True))
    except HTTPException:
        pass
    return _call(status)


@router.get("")
def google_school_status():
    return _call(status)


@router.post("/enable")
def google_school_enable():
    _call(enable)
    return _then_sync()


@router.post("/disable")
def google_school_disable():
    _call(disable)
    return _then_sync()


@router.post("/sync")
def google_school_sync():
    def go(db):
        result = sync(db, manual=True)
        return {**status(db), "result": {k: result.get(k, 0) for k in ("created", "updated", "deleted", "overwritten")}}
    return _call(go)
