"""Calendar inherits application auth and module gating. No URL is accepted from clients."""
import datetime as dt

from fastapi import APIRouter, Body, HTTPException, Query

import database
from modules.calendar import free_blocks, google_projection, google_write, service, timetable

router = APIRouter(prefix='/calendar', tags=['calendar'])


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.CalendarSyncError as error:
        db.rollback()
        raise HTTPException(status_code=503, detail={'category': error.category}) from None
    except timetable.TimetableError as error:
        db.rollback()
        raise HTTPException(status_code=error.status, detail=error.message) from None
    except Exception:
        db.rollback()
        raise HTTPException(status_code=500, detail={'category': 'calendar_operation_failed'}) from None
    finally:
        db.close()


@router.get('')
def calendar_list(event: int | None = Query(default=None, ge=1)):
    # MRK-143: jen stav zápisu do Googlu (nikdy token ani ID kalendáře)
    return _run(lambda db: {**service.list_calendar(db, event_id=event), 'google_write': _google_status(db)})


def _google_status(db):
    projection = google_projection.status(db)
    return {**google_write.status(db), 'last_sync_at': projection['last_sync_at'], 'projection': projection}


def _run_google(fn):
    """MRK-143: chyba Google = stav a záznam v Aktivitě (odpojení po invalid_grant) se uloží, pak HTTP chyba."""
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except google_write.GoogleWriteError as error:
        db.commit()
        raise HTTPException(status_code=error.status,
                            detail={'category': error.category, 'message': error.message}) from None
    except Exception:
        db.rollback()
        raise HTTPException(status_code=500, detail={'category': 'calendar_operation_failed'}) from None
    finally:
        db.close()


@router.post('/google/authorize')
def google_authorize():
    return _run_google(lambda db: google_write.authorize_url())


@router.post('/google/connect')
def google_connect(response: str = Body(..., embed=True, max_length=4096)):
    return _run_google(lambda db: google_write.connect(db, response))


@router.post('/google/check')
def google_check():
    return _run_google(lambda db: google_write.check(db))


@router.post('/google/disconnect')
def google_disconnect():
    return _run_google(lambda db: google_write.disconnect(db))


# ---------- MRK-144: projekce rozvrhu do kalendáře „Standa Hub“ ----------


def _then_sync():
    """Po zapnutí / vypnutí hned jeden běh (vlastní transakce): výpadek Googlu přepnutí nevrátí, jen se ukáže chyba."""
    try:
        _run_google(lambda db: google_projection.sync(db, manual=True))
    except HTTPException:
        pass
    return _run(_google_status)


@router.post('/google/timetable/enable')
def google_timetable_enable():
    _run_google(lambda db: google_projection.enable(db))
    return _then_sync()


@router.post('/google/timetable/disable')
def google_timetable_disable():
    _run_google(lambda db: google_projection.disable(db))
    return _then_sync()


@router.post('/google/sync')
def google_sync():
    def go(db):
        result = google_projection.sync(db, manual=True)
        return {**_google_status(db), 'result': {k: result.get(k, 0) for k in ('created', 'updated', 'deleted', 'overwritten')}}
    return _run_google(go)


@router.get('/occurrences')
def calendar_occurrences(start: dt.date, end: dt.date):
    """MRK-40: bounded active occurrences for local days [start, end), max 92 days."""
    db = database.SessionLocal()
    try:
        return service.occurrences_between(db, start, end)
    except service.CalendarWindowError:
        raise HTTPException(status_code=422, detail={'category': 'invalid_window'}) from None
    finally:
        db.close()


_CLOCK = r'^([01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$'


def _clock(value: str):
    """'HH:MM' → time; '24:00' → None (= next local midnight)."""
    return None if value == '24:00' else dt.time(int(value[:2]), int(value[3:]))


@router.get('/free-blocks')
def calendar_free_blocks(start: dt.date, end: dt.date,
                         min_minutes: int = Query(default=30, ge=free_blocks.MIN_MINUTES_RANGE[0], le=free_blocks.MIN_MINUTES_RANGE[1]),
                         buffer_minutes: int = Query(default=0, ge=free_blocks.BUFFER_RANGE[0], le=free_blocks.BUFFER_RANGE[1]),
                         day_start: str = Query(default='07:00', pattern=_CLOCK),
                         day_end: str = Query(default='22:00', pattern=_CLOCK),
                         all_day_busy: bool = False):
    """MRK-32: free blocks for local days [start, end) (max 31) between daily bounds; derived, never stored."""
    if day_start == '24:00':
        raise HTTPException(status_code=422, detail={'category': 'invalid_window'})
    db = database.SessionLocal()
    try:
        return free_blocks.free_blocks_between(db, start, end, min_minutes=min_minutes, buffer_minutes=buffer_minutes,
                                               day_start=_clock(day_start), day_end=_clock(day_end),
                                               all_day_busy=all_day_busy)
    except free_blocks.FreeBlockError:
        raise HTTPException(status_code=422, detail={'category': 'invalid_window'}) from None
    finally:
        db.close()


def _category(exc: HTTPException) -> str:
    return exc.detail.get('category', 'feed_unavailable') if isinstance(exc.detail, dict) else 'feed_unavailable'


@router.post('/sync')
def calendar_sync():
    """MRK-77: all configured sources; one failing feed does not stop or undo the others. MRK-247: the outcome per
    source goes to the integration status (own short transaction, after this one)."""
    from modules.calendar.connectors import record_sync
    try:
        result = _run(service.sync_all)
    except HTTPException as exc:
        record_sync(None, _category(exc))
        raise
    record_sync(result)
    return result


@router.post('/sync/{key}')
def calendar_sync_source(key: str):
    if key not in service.SOURCES:
        raise HTTPException(status_code=404, detail={'category': 'unknown_source'})
    from modules.calendar.connectors import record_sync
    try:
        result = _run(lambda db: service.sync_source(db, key))
    except HTTPException as exc:
        record_sync({'sources': {key: {'error': _category(exc)}}} if _category(exc) != 'feed_not_configured' else None)
        raise
    record_sync({'sources': {key: result}})
    return result


# ---------- MRK-41: ruční rozvrh školy (opakované události zdroje „Rozvrh“) ----------


@router.get('/timetable')
def timetable_list():
    return _run(timetable.list_entries)


@router.post('/timetable')
def timetable_create(body: dict = Body(...)):
    return _run(lambda db: timetable.create_entry(db, body))


@router.post('/timetable/validity')
def timetable_validity(body: dict = Body(...)):
    """MRK-229: {entry_ids, valid_until, valid_from?} – nová platnost víc hodin najednou (všechno, nebo nic)."""
    return _run(lambda db: timetable.set_validity(db, body))


@router.put('/timetable/{entry_id}')
def timetable_update(entry_id: int, body: dict = Body(...)):
    return _run(lambda db: timetable.update_entry(db, entry_id, body))


@router.delete('/timetable/{entry_id}')
def timetable_delete(entry_id: int):
    def go(db):
        timetable.delete_entry(db, entry_id)
        return {'ok': True}
    return _run(go)


@router.post('/timetable/{entry_id}/exceptions')
def timetable_exception(entry_id: int, body: dict = Body(...)):
    """Zrušení nebo přesun jednoho výskytu: {date, action: cancel|move, new_date?, start?, end?}."""
    return _run(lambda db: timetable.set_exception(db, entry_id, body))


@router.delete('/timetable/{entry_id}/exceptions/{day}')
def timetable_exception_clear(entry_id: int, day: str):
    return _run(lambda db: timetable.clear_exception(db, entry_id, day))
