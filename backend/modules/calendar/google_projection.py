"""MRK-144: projekce rozvrhu (MRK-41) do Google kalendáře „Standa Hub“ (docs/google-calendar-write.md §5, §10).

Jednosměrně Hub → Google. Hub je zdroj pravdy, Google jen zobrazuje.

- Hodina rozvrhu = opakovaná událost (`RRULE` včetně `INTERVAL=2`). Zrušený výskyt = zrušená instance, přesunutý =
  upravená instance. Bez upozornění (`reminders.useDefault=false`). Soukromé vlastnosti `hub_kind` / `hub_id`.
- ID události je deterministické z (kind, hub_id): opakovaný pokus po výpadku nevytvoří duplikát (`409` → update).
- Fronta = doménové události `calendar.event.*` zdroje rozvrhu od `cursor_event_id`. Pozice se posune až po úspěchu
  všech zápisů; při chybě zůstane a scheduler to zkusí znovu s rostoucí prodlevou (`next_attempt_at`).
- Zapisuje se jen při změně `content_hash`. Jednou denně úplné porovnání: jiný `etag` v Googlu (ruční úprava) nebo
  chybějící událost → přepsání podle Hubu + řádek „přepsáno“ v Aktivitě; události Hubu bez hodiny v rozvrhu se smažou.
- Zapnutí i vypnutí je potvrzená akce s Aktivitou; vypnutí smaže události rozvrhu (zbytek po výpadku smaže další běh).
- Každý běh, který něco změnil, zapíše do Aktivity jeden souhrnný řádek. Výpadek = „Google nedostupný“ jen
  s kategorií chyby (Aktivita jen při prvním selhání v řadě, ať 5minutový scheduler nezaplaví historii).
- `projected_uids` → ICS import (`service.import_ics`) nepřevezme události, které Hub sám zapsal (skutečné iCalUID).
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

import integration_status
from activity_service import log_activity
from integration_models import IntegrationSyncState
from models import DomainEvent
from modules.calendar import google_write as gw
from modules.calendar import timetable
from modules.calendar.models import CalendarEvent, CalendarGoogleLink, CalendarGoogleSyncState, CalendarSource, now_utc
from time_utils import APP_TZ

log = logging.getLogger("standa_hub.google_calendar")

KIND = "timetable"
STATUS_KEY = "google_calendar_timetable"
SYNC_INTERVAL_SECONDS = 300
FULL_EVERY = timedelta(hours=24)
BACKOFF_BASE = timedelta(minutes=5)
BACKOFF_MAX = timedelta(hours=6)
AREA = "calendar"


ProjectionError = gw.GoogleWriteError  # stejná kategorie chyb a texty jako připojení (router je zpracuje stejně)


# ---------- deterministické mapování ----------


def google_event_id(kind: str, hub_id: int) -> str:
    """Google dovoluje vlastní ID ze znaků a–v a 0–9 (base32hex). Stejný vstup = stejné ID."""
    digest = hashlib.sha256(f"standa-hub:{kind}:{hub_id}".encode()).digest()
    return "hub" + base64.b32hexencode(digest).decode().rstrip("=").lower()[:40]


def instance_suffix(key: str) -> str:
    """Klíč výskytu rozvrhu (UTC isoformat původního začátku) → přípona ID instance v Googlu."""
    return datetime.fromisoformat(key).astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _when(value: datetime) -> dict:
    return {"dateTime": value.astimezone(APP_TZ).isoformat(), "timeZone": APP_TZ.key}


def _masters_all(db: Session) -> list[CalendarEvent]:
    source = db.query(CalendarSource).filter_by(config_key=timetable.SOURCE_KEY).one_or_none()
    if source is None:
        return []
    return (db.query(CalendarEvent).filter(CalendarEvent.source_id == source.id, CalendarEvent.recurrence_id == "")
            .order_by(CalendarEvent.id).all())


def desired(db: Session, row: CalendarEvent) -> tuple[dict, dict[str, dict]] | None:
    """(tělo opakované události, {klíč výskytu: tělo instance}) podle Hubu; None = v Googlu nemá být."""
    if row.status != "active" or row.recurrence_id != "":
        return None
    body = {
        "id": google_event_id(KIND, row.id),
        "summary": row.title,
        "description": f"{row.description or 'Výuka'} · z rozvrhu Standa Hub",
        "location": row.location or "",
        "start": _when(row.starts_at),
        "end": _when(row.ends_at),
        "recurrence": [f"RRULE:{row.rrule}"] if row.rrule else [],
        "status": "confirmed",
        "reminders": {"useDefault": False, "overrides": []},
        "extendedProperties": {"private": {"hub_kind": KIND, "hub_id": str(row.id)}},
    }
    duration = row.ends_at - row.starts_at
    instances: dict[str, dict] = {}
    for o in timetable._overrides(db, row):
        original = datetime.fromisoformat(o.recurrence_id)
        base = {"originalStartTime": _when(original), "recurringEventId": body["id"]}
        if o.status == "cancelled":
            instances[o.recurrence_id] = {**base, "status": "cancelled", "start": _when(original),
                                          "end": _when(original + duration)}
        else:
            instances[o.recurrence_id] = {**base, "status": "confirmed", "start": _when(o.starts_at),
                                          "end": _when(o.ends_at), "summary": row.title}
    return body, instances


def content_hash(body: dict, instances: dict[str, dict]) -> str:
    raw = json.dumps({"event": body, "instances": instances}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


# ---------- stav ----------


def _state(db: Session) -> CalendarGoogleSyncState:
    st = db.get(CalendarGoogleSyncState, KIND)
    if st is None:
        st = CalendarGoogleSyncState(kind=KIND, enabled=False, cursor_event_id=0, updated_at=now_utc())
        db.add(st)
        db.flush()
    return st


def _max_event_id(db: Session) -> int:
    row = db.query(DomainEvent.id).order_by(DomainEvent.id.desc()).first()
    return int(row[0]) if row else 0


def projected_uids(db: Session) -> set[str]:
    """Skutečná iCalUID událostí, které Hub zapsal do Googlu – ICS import je nepřevezme."""
    return {uid for (uid,) in db.query(CalendarGoogleLink.ical_uid).filter(CalendarGoogleLink.ical_uid.isnot(None))}


def _links(db: Session) -> dict[int, CalendarGoogleLink]:
    return {link.hub_id: link for link in db.query(CalendarGoogleLink).filter_by(kind=KIND).all()}


def next_attempt_at(db: Session) -> datetime | None:
    """Po chybě: 5 min, 10, 20 … nejvýš 6 h od posledního selhání."""
    row = db.get(IntegrationSyncState, STATUS_KEY)
    if row is None or not row.consecutive_failures or row.last_failure_at is None:
        return None
    delay = min(BACKOFF_MAX, BACKOFF_BASE * (2 ** min(row.consecutive_failures - 1, 10)))
    return row.last_failure_at.replace(tzinfo=timezone.utc) + delay


def status(db: Session) -> dict:
    st = db.get(CalendarGoogleSyncState, KIND)
    row = db.get(IntegrationSyncState, STATUS_KEY)
    error = row.last_error if row is not None and row.consecutive_failures else None
    pending = 0
    if st is not None and st.enabled:
        pending = len(_dirty_masters(db, st.cursor_event_id)[0])
    nxt = next_attempt_at(db) if error else None
    return {
        "enabled": bool(st and st.enabled),
        "linked": db.query(CalendarGoogleLink).filter_by(kind=KIND, status="active").count(),
        "pending": pending,
        "last_sync_at": st.last_sync_at.isoformat() if st and st.last_sync_at else None,
        "last_full_at": st.last_full_at.isoformat() if st and st.last_full_at else None,
        "error": error,
        "error_text": gw.ERROR_TEXT.get(error, gw.ERROR_TEXT["unavailable"]) if error else None,
        "next_attempt_at": nxt.isoformat() if nxt else None,
    }


# ---------- fronta z doménových událostí ----------


def _dirty_masters(db: Session, cursor: int) -> tuple[set[int], int]:
    """Hodiny rozvrhu dotčené událostmi `calendar.event.*` po `cursor` → (id hodin, nejvyšší přečtené id)."""
    source = db.query(CalendarSource).filter_by(config_key=timetable.SOURCE_KEY).one_or_none()
    events = (db.query(DomainEvent).filter(DomainEvent.id > cursor, DomainEvent.event_type.like("calendar.event.%"))
              .order_by(DomainEvent.id).all())
    top = max((int(e.id) for e in events), default=cursor)
    if source is None:
        return set(), top
    out: set[int] = set()
    for e in events:
        if (e.payload or {}).get("source_id") != source.id or not str(e.aggregate_id or "").isdigit():
            continue
        row = db.get(CalendarEvent, int(e.aggregate_id))
        if row is None:
            continue
        if row.recurrence_id:  # výjimka výskytu → její série
            row = db.query(CalendarEvent).filter_by(source_id=row.source_id, external_uid=row.external_uid,
                                                    recurrence_id="").one_or_none()
        if row is not None:
            out.add(row.id)
    return out, top


# ---------- zápis jedné hodiny ----------


class _Run:
    def __init__(self, db: Session, token: str, cal_id: str):
        self.db, self.token, self.cal_id = db, token, cal_id
        self.counts = {"created": 0, "updated": 0, "deleted": 0, "overwritten": 0}

    def _client(self):
        return gw.client()

    def _write_event(self, body: dict) -> dict:
        try:
            return self._client().insert_event(self.token, self.cal_id, body)
        except gw.GoogleError as err:
            if err.category != "conflict":
                raise
            return self._client().update_event(self.token, self.cal_id, body["id"], body)  # retry po výpadku

    def upsert(self, row: CalendarEvent, link: CalendarGoogleLink | None, *, force: bool = False) -> None:
        want = desired(self.db, row)
        if want is None:
            if link is not None and link.status == "active":
                self.delete(link)
            return
        body, instances = want
        digest = content_hash(body, instances)
        if link is not None and link.status == "active" and link.content_hash == digest and not force:
            return
        # bez otisku = zápis se nikdy nepotvrdil (výpadek uprostřed) → jako nová (insert, při 409 update)
        created = link is None or link.status != "active" or link.content_hash is None
        if link is None:
            link = CalendarGoogleLink(kind=KIND, hub_id=row.id, google_event_id=body["id"], status="active")
            self.db.add(link)
        if created:
            result = self._write_event(body)
        else:
            try:
                result = self._client().update_event(self.token, self.cal_id, link.google_event_id, body)
            except gw.GoogleError as err:
                if err.category != "not_found":
                    raise
                result = self._write_event(body)  # v Googlu úplně zmizela → znovu založit
        previous = set(json.loads(link.exception_keys or "[]"))
        for key, inst in sorted(instances.items()):
            self._client().update_instance(self.token, self.cal_id, body["id"], instance_suffix(key), inst)
        duration = row.ends_at - row.starts_at
        for key in sorted(previous - set(instances)):  # obnovený výskyt → zpět podle série
            original = datetime.fromisoformat(key)
            try:
                self._client().update_instance(self.token, self.cal_id, body["id"], instance_suffix(key), {
                    "status": "confirmed", "start": _when(original), "end": _when(original + duration),
                    "originalStartTime": _when(original), "recurringEventId": body["id"]})
            except gw.GoogleError as err:
                if err.category != "not_found":  # výskyt už do série nepatří (změna dne / času)
                    raise
        # etag série až po zápisu výjimek (podle něj se pozná ruční úprava)
        final = self._client().get_event(self.token, self.cal_id, body["id"]) if instances or previous else result
        link.google_event_id = body["id"]
        final = final or {}
        link.ical_uid = final.get("iCalUID") or link.ical_uid
        link.etag = final.get("etag")
        link.content_hash = digest
        link.exception_keys = json.dumps(sorted(instances)) if instances else None
        link.status = "active"
        link.synced_at = now_utc()
        self.db.flush()
        if force and not created:
            self.counts["overwritten"] += 1
        else:
            self.counts["created" if created else "updated"] += 1

    def delete(self, link: CalendarGoogleLink) -> None:
        self._client().delete_event(self.token, self.cal_id, link.google_event_id)
        link.status = "deleted"
        link.content_hash = None
        link.etag = None
        link.exception_keys = None
        link.synced_at = now_utc()
        self.db.flush()
        self.counts["deleted"] += 1


# ---------- běh synchronizace ----------


def _summary(counts: dict) -> str:
    parts = [f"{label} {counts[k]}" for k, label in (("created", "vytvořeno"), ("updated", "upraveno"),
                                                      ("deleted", "smazáno"), ("overwritten", "přepsáno"))
             if counts[k]]
    return "Google Kalendář – rozvrh: " + ", ".join(parts)


def _full_compare(run: _Run, links: dict[int, CalendarGoogleLink]) -> None:
    """Úplné porovnání: ruční úpravy v Googlu přepsat, chybějící doplnit, cizí události rozvrhu smazat."""
    # upravené výskyty (`recurringEventId`) nesou stejné soukromé vlastnosti – patří k sérii, ne samostatně
    remote = {e["id"]: e for e in gw.client().list_events(run.token, run.cal_id, KIND) if not e.get("recurringEventId")}
    masters = {m.id: m for m in _masters_all(run.db)}
    for hub_id, row in masters.items():
        link = links.get(hub_id)
        want = desired(run.db, row)
        if want is None:
            if link is not None and (link.status == "active" or link.google_event_id in remote):
                run.delete(link)
            continue
        if link is None or link.status != "active":
            run.upsert(row, link)
            continue
        current = remote.get(link.google_event_id)
        tampered = current is None or (link.etag and current.get("etag") != link.etag)
        run.upsert(row, link, force=bool(tampered))
    known = {link.google_event_id for link in links.values() if link.status == "active"}
    for event_id, event in remote.items():
        hub_id = ((event.get("extendedProperties") or {}).get("private") or {}).get("hub_id")
        if event_id in known or (hub_id and hub_id.isdigit() and int(hub_id) in masters
                                 and masters[int(hub_id)].status == "active"):
            continue
        gw.client().delete_event(run.token, run.cal_id, event_id)
        run.counts["deleted"] += 1


def sync(db: Session, *, manual: bool = False, now: datetime | None = None, full: bool | None = None) -> dict:
    """Jeden běh projekce. Scheduler: respektuje prodlevu po chybě; ruční běh ji přeskočí. Chyba → pozice ve frontě
    zůstane, stav integrace s kategorií, `ProjectionError`. Volající commituje (i při chybě – stav se uloží)."""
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
            top = st.cursor_event_id
        else:
            dirty, top = _dirty_masters(db, st.cursor_event_id)
            do_full = full if full is not None else (st.last_full_at is None or now - st.last_full_at >= FULL_EVERY)
            if do_full:
                _full_compare(run, links)
                st.last_full_at = now
            else:
                for hub_id in sorted(dirty):
                    row = db.get(CalendarEvent, hub_id)
                    if row is not None:
                        run.upsert(row, links.get(hub_id))
    except gw.GoogleError as err:
        category = "unavailable" if err.category in ("conflict", "not_found") else err.category
        _failed(db, category, now)
        if any(run.counts.values()):
            _log_summary(db, run.counts)
        raise ProjectionError(503, category) from None
    st.cursor_event_id = max(st.cursor_event_id, top)
    st.last_sync_at = now
    st.updated_at = now
    integration_status.note(db, STATUS_KEY, True, now=now.replace(tzinfo=None))
    if any(run.counts.values()):
        _log_summary(db, run.counts)
    return {"ran": True, **run.counts, **status(db)}


def _log_summary(db: Session, counts: dict) -> None:
    log_activity(db, AREA, "google_sync", _summary(counts), entity_type="google_calendar",
                 delta={k: {"old": None, "new": v} for k, v in counts.items() if v}, user_context="system",
                 dedupe_key=f"{AREA}:google_sync:{secrets.token_hex(8)}")


def _failed(db: Session, category: str, now: datetime) -> None:
    row = db.get(IntegrationSyncState, STATUS_KEY)
    first = row is None or not row.consecutive_failures
    integration_status.note(db, STATUS_KEY, False, category, now=now.replace(tzinfo=None))
    log.warning("google calendar projection failed: %s", category)
    if first:
        log_activity(db, AREA, "google_sync_failed",
                     f"Google Kalendář – rozvrh: {'Google nedostupný' if category in ('unavailable', 'rate_limited') else 'synchronizace selhala'} ({category})",
                     entity_type="google_calendar", delta={"error": {"old": None, "new": category}},
                     user_context="system", dedupe_key=f"{AREA}:google_sync_failed:{secrets.token_hex(8)}")


# ---------- zapnutí / vypnutí (potvrzené akce) ----------


def enable(db: Session, *, user_context: str | None = "manual") -> dict:
    if not gw.load_state().get("refresh_token"):
        raise gw.GoogleWriteError(409, "not_connected")
    st = _state(db)
    if st.enabled:
        return status(db)
    st.enabled = True
    st.cursor_event_id = _max_event_id(db)
    st.last_full_at = None  # první běh = úplné porovnání (zapíše celý rozvrh)
    st.updated_at = now_utc()
    db.flush()
    log_activity(db, AREA, "google_projection_on", "Projekce rozvrhu do Google Kalendáře zapnuta",
                 entity_type="google_calendar", delta={"enabled": {"old": False, "new": True}},
                 user_context=user_context, dedupe_key=f"{AREA}:google_projection_on:{secrets.token_hex(8)}")
    return status(db)


def disable(db: Session, *, user_context: str | None = "manual") -> dict:
    """Vypne projekci; události rozvrhu v kalendáři „Standa Hub“ smaže hned následující běh (volá router)."""
    st = _state(db)
    if not st.enabled:
        return status(db)
    linked = db.query(CalendarGoogleLink).filter_by(kind=KIND, status="active").count()
    st.enabled = False
    st.updated_at = now_utc()
    db.flush()
    log_activity(db, AREA, "google_projection_off",
                 f"Projekce rozvrhu do Google Kalendáře vypnuta – mažu {linked} událostí", entity_type="google_calendar",
                 delta={"enabled": {"old": True, "new": False}, "linked": {"old": linked, "new": 0}},
                 user_context=user_context, dedupe_key=f"{AREA}:google_projection_off:{secrets.token_hex(8)}")
    return status(db)


def run_scheduled(session_factory=None) -> None:
    """Job scheduleru (cca 5 min). Bez připojení / vypnuto = nic; chyba se jen zaznamená (prodleva)."""
    import database

    db = (session_factory or database.SessionLocal)()
    try:
        try:
            sync(db)
        except ProjectionError:
            pass
        db.commit()
    except Exception:
        db.rollback()
        log.exception("google calendar projection job crashed")
    finally:
        db.close()
