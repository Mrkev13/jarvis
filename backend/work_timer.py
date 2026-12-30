"""MRK-240: časovač směny pro modul Práce – start, pauza, pokračování, náhled a uložení / zahození.

Zdroj pravdy = doménové události `work.timer.*` (docs/domain-events.md). Stav časovače je jejich fold, žádná vlastní
tabulka ani druhé hodiny:

    started → (paused ↔ resumed)* → saved | discarded

- **Jediný aktivní časovač v Hubu.** Aktivní je časovač posledního `work.timer.started`, dokud nemá `saved`
  nebo `discarded`. Další start vrátí běžící časovač (nic nového nezaloží).
- **Obnovitelný po restartu.** Stav se pokaždé počítá z uložených událostí (časy `occurred_at` v UTC).
- **Přes půlnoc a pauzy.** Odpracovaná doba = součet úseků běhu v UTC (pauzy se nepočítají, letní/zimní čas
  nevadí). Datum směny = pražský den startu.
- **Opakovaný příkaz nevytvoří druhou směnu.** Pauza/pokračování/uložení nesou `timer_id`; uložení už uloženého
  časovače vrátí tutéž směnu. Příkazy se serializují zámkem (jeden worker uvicornu, stejně jako dispatcher událostí).
- **Uložení** jde přes `work_service.stage_work_session` (stejná služba jako ruční zápis a AI) ve stejné transakci
  s událostí `saved`; ruční korekce hodin se zapíše do Aktivity s naměřenou i uloženou hodnotou.
- **Neaktivuje se samovolně.** Start je jen výslovný příkaz uživatele (Hub, telefon, drak) – žádný plánovač ani AI.

Payload událostí nese jen id, časy a čísla (žádný projekt ani popis). Práce do Finance nezapisuje (MRK-60).
Commit dělá tato služba (jeden commit na příkaz), automatické cíle se přepočítají po uložení směny.
"""
from __future__ import annotations

import secrets
import threading
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta

from domain_events import ActivityProjection, append_domain_event, as_utc, iso
from text_utils import format_hours_cz
from time_utils import to_local, utc_now

STARTED = "work.timer.started"
PAUSED = "work.timer.paused"
RESUMED = "work.timer.resumed"
SAVED = "work.timer.saved"
DISCARDED = "work.timer.discarded"
EVENT_TYPES = frozenset({STARTED, PAUSED, RESUMED, SAVED, DISCARDED})
AGGREGATE = "timer"
ENTITY_TYPE = "WorkTimer"

MAX_HOURS = 24  # stejný strop jako ruční zápis (work_integrations.MAX_HOURS)
MAX_RATE = 100_000
MIN_HOURS = 0.01
PROJECT_MAX = 150
DESCRIPTION_MAX = 500

_lock = threading.Lock()


class TimerError(Exception):
    """Příkaz nejde provést (`status` = HTTP kód, `message` česky pro uživatele i draka)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass
class TimerState:
    timer_id: str
    started_at: datetime  # aware UTC
    running_since: datetime | None = None
    paused_at: datetime | None = None
    worked: timedelta = timedelta(0)
    closed: str | None = None  # "saved" / "discarded"
    work_session_id: int | None = None
    pauses: int = 0
    events: list = field(default_factory=list)

    def elapsed(self, now: datetime) -> timedelta:
        if self.running_since is None:
            return self.worked
        return self.worked + max(timedelta(0), now - self.running_since)


def _aware(now: datetime | None) -> datetime:
    return as_utc(now or utc_now())


def _fold(timer_id: str, rows) -> TimerState | None:
    state: TimerState | None = None
    for row in rows:
        at = as_utc(row.occurred_at)
        if row.event_type == STARTED:
            state = TimerState(timer_id=timer_id, started_at=at, running_since=at)
        elif state is None or state.closed:
            continue
        elif row.event_type == PAUSED and state.running_since is not None:
            state.worked += max(timedelta(0), at - state.running_since)
            state.running_since, state.paused_at = None, at
            state.pauses += 1
        elif row.event_type == RESUMED and state.running_since is None:
            state.running_since, state.paused_at = at, None
        elif row.event_type in (SAVED, DISCARDED):
            if state.running_since is not None:  # uložení běžícího časovače = konec v tu chvíli
                state.worked += max(timedelta(0), at - state.running_since)
                state.running_since = None
            state.closed = "saved" if row.event_type == SAVED else "discarded"
            payload = row.payload if isinstance(row.payload, dict) else {}
            state.work_session_id = payload.get("work_session_id")
    return state


def load(db, timer_id: str) -> TimerState | None:
    from models import DomainEvent
    rows = (
        db.query(DomainEvent)
        .filter(DomainEvent.event_type.in_(EVENT_TYPES), DomainEvent.aggregate_type == AGGREGATE,
                DomainEvent.aggregate_id == timer_id)
        .order_by(DomainEvent.id.asc())
        .all()
    )
    return _fold(timer_id, rows)


def active(db) -> TimerState | None:
    """Aktivní (neuložený a nezahozený) časovač, nebo None."""
    from models import DomainEvent
    last = (
        db.query(DomainEvent.aggregate_id)
        .filter(DomainEvent.event_type == STARTED)
        .order_by(DomainEvent.id.desc())
        .first()
    )
    if last is None or not last[0]:
        return None
    state = load(db, last[0])
    return None if state is None or state.closed else state


def round_hours(delta: timedelta) -> float:
    return round(delta.total_seconds() / 3600, 2)


def session_date(state: TimerState) -> date:
    """Datum směny = pražský den startu (směna přes půlnoc patří ke dni, kdy začala)."""
    return to_local(state.started_at).date()


def defaults(db) -> dict:
    """Návrh projektu a sazby do náhledu = poslední zapsaná směna (žádné AI)."""
    from models import WorkSession
    last = db.query(WorkSession).order_by(WorkSession.date.desc(), WorkSession.id.desc()).first()
    if last is None:
        return {"project": "", "hourly_rate": 0.0}
    return {"project": last.project or "", "hourly_rate": float(last.hourly_rate or 0.0)}


def view(db, now: datetime | None = None) -> dict:
    """Stav pro Hub, telefon i draka: běží / pauza / nic, naměřená doba a náhled směny před uložením."""
    now = _aware(now)
    state = active(db)
    base = {"server_time": iso(now)}
    if state is None:
        return {**base, "status": "idle", "timer": None}
    elapsed = state.elapsed(now)
    hours = round_hours(elapsed)
    return {
        **base,
        "status": "running" if state.running_since is not None else "paused",
        "timer": {
            "id": state.timer_id,
            "started_at": iso(state.started_at),
            "running_since": iso(state.running_since),
            "paused_at": iso(state.paused_at),
            "elapsed_seconds": int(elapsed.total_seconds()),
            "pauses": state.pauses,
        },
        "preview": {"date": session_date(state).isoformat(), "hours": hours,
                    "too_long": hours > MAX_HOURS, **defaults(db)},
    }


def _event(db, event_type: str, state_or_id, *, summary: str, action: str, user_context: str, now: datetime,
           payload: dict | None = None, delta: dict | None = None):
    timer_id = state_or_id if isinstance(state_or_id, str) else state_or_id.timer_id
    return append_domain_event(
        db, event_type=event_type, aggregate_type=AGGREGATE, aggregate_id=timer_id,
        payload={"timer_id": timer_id, "at": iso(now), **(payload or {})},
        activity=ActivityProjection(area="work", action_type=action, summary=summary, entity_type=ENTITY_TYPE,
                                    delta=delta, user_context=user_context),
        now=now,
    )


def _require(db, timer_id: str | None) -> TimerState:
    state = active(db)
    if state is None:
        raise TimerError(409, "Žádný časovač směny neběží.")
    if not timer_id or timer_id != state.timer_id:
        raise TimerError(409, "Časovač se mezitím změnil – načti stav znovu.")
    return state


def _commit(db, fn):
    with _lock:
        try:
            result = fn()
            db.commit()
            return result
        except Exception:
            db.rollback()
            raise


def start(db, *, user_context: str = "manual", now: datetime | None = None) -> dict:
    """Spustí časovač. Když už jeden běží nebo je v pauze, vrátí ho beze změny (žádný druhý)."""
    now = _aware(now)

    def go():
        if active(db) is not None:
            return False
        _event(db, STARTED, secrets.token_hex(8), summary="Časovač směny spuštěn", action="timer_start",
               user_context=user_context, now=now)
        return True

    created = _commit(db, go)
    return {**view(db, now), "changed": created}


def pause(db, timer_id: str | None, *, user_context: str = "manual", now: datetime | None = None) -> dict:
    now = _aware(now)

    def go():
        state = _require(db, timer_id)
        if state.running_since is None:
            return False
        worked = format_hours_cz(round_hours(state.elapsed(now)))
        _event(db, PAUSED, state, summary=f"Časovač směny pozastaven ({worked})", action="timer_pause",
               user_context=user_context, now=now)
        return True

    changed = _commit(db, go)
    return {**view(db, now), "changed": changed}


def resume(db, timer_id: str | None, *, user_context: str = "manual", now: datetime | None = None) -> dict:
    now = _aware(now)

    def go():
        state = _require(db, timer_id)
        if state.running_since is not None:
            return False
        _event(db, RESUMED, state, summary="Časovač směny pokračuje", action="timer_resume",
               user_context=user_context, now=now)
        return True

    changed = _commit(db, go)
    return {**view(db, now), "changed": changed}


def discard(db, timer_id: str | None, *, user_context: str = "manual", now: datetime | None = None) -> dict:
    """Zahodí časovač bez zápisu směny."""
    now = _aware(now)

    def go():
        state = _require(db, timer_id)
        worked = format_hours_cz(round_hours(state.elapsed(now)))
        _event(db, DISCARDED, state, summary=f"Časovač směny zahozen ({worked}, nic se neuložilo)",
               action="timer_discard", user_context=user_context, now=now)

    _commit(db, go)
    return {**view(db, now), "changed": True}


def _clean_text(value, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _validate(hours: float, rate: float) -> None:
    if not isinstance(hours, (int, float)) or hours != hours or hours < MIN_HOURS:
        raise TimerError(400, "Směna je moc krátká – zadej kladný počet hodin.")
    if hours > MAX_HOURS:
        raise TimerError(400, f"Směna nemůže mít víc než {MAX_HOURS} h – oprav hodiny ručně.")
    if not isinstance(rate, (int, float)) or rate != rate or rate < 0 or rate > MAX_RATE:
        raise TimerError(400, "Neplatná hodinová sazba.")


def finish(db, timer_id: str | None, *, project: str = "", hourly_rate: float = 0.0, description: str = "",
           hours: float | None = None, user_context: str = "manual", now: datetime | None = None) -> dict:
    """Ukončí časovač a uloží směnu přes `work_service` (jeden commit se událostí). `hours` = ruční korekce
    naměřené doby (auditovaná). Opakované uložení téhož časovače vrátí už uloženou směnu."""
    import work_service

    now = _aware(now)
    project = _clean_text(project, PROJECT_MAX)
    description = _clean_text(description, DESCRIPTION_MAX)
    rate = float(hourly_rate or 0.0)

    def go():
        if timer_id:
            existing = load(db, timer_id)
            if existing is not None and existing.closed == "saved":
                return existing.work_session_id, False, None
        state = _require(db, timer_id)
        measured = round_hours(state.elapsed(now))
        final = measured if hours is None else round(float(hours), 2)
        _validate(final, rate)
        corrected = hours is not None and final != measured
        item = work_service.stage_work_session(
            db, day=session_date(state), hours=final, project=project, hourly_rate=rate,
            description=description, user_context=user_context,
        )
        summary = f"Časovač směny uložen: {format_hours_cz(final)}"
        if corrected:
            summary += f" (ručně upraveno, naměřeno {format_hours_cz(measured)})"
        _event(db, SAVED, state, summary=summary, action="timer_save", user_context=user_context, now=now,
               payload={"work_session_id": item.id, "hours": final, "measured_hours": measured,
                        "corrected": corrected},
               delta={"measured_hours": measured, "hours": final, "corrected": corrected,
                      "work_session_id": item.id, "pauses": state.pauses})
        return item.id, True, final

    session_id, created, _ = _commit(db, go)
    if created:
        work_service.refresh_automatic_goals(db, user_context)
    return {**view(db, now), "changed": created, "work_session_id": session_id}


ACTIONS = ("start", "pause", "resume", "discard", "finish")


def command(db, action: str, timer_id: str | None = None, *, user_context: str = "manual",
            now: datetime | None = None, **finish_args) -> dict:
    """Jeden vstup pro draka (`/device/agent/work-timer`): akce podle názvu, stejné služby jako Hub."""
    if action == "start":
        return start(db, user_context=user_context, now=now)
    if action == "pause":
        return pause(db, timer_id, user_context=user_context, now=now)
    if action == "resume":
        return resume(db, timer_id, user_context=user_context, now=now)
    if action == "discard":
        return discard(db, timer_id, user_context=user_context, now=now)
    if action == "finish":
        return finish(db, timer_id, user_context=user_context, now=now, **finish_args)
    raise TimerError(400, "Neznámý příkaz časovače.")
