"""Explicit, caller-owned import transaction; no scheduler, secret logging or hard deletion."""
from dataclasses import fields
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, Request, build_opener

from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from domain_events import ActivityProjection, append_domain_event
from env_config import env_str
from modules.calendar.models import CalendarEvent, CalendarSource, now_utc
from modules.calendar.occurrences import CalendarWindowError, MAX_OCCURRENCES, get_calendar_occurrences, local_window
from modules.calendar.parser import MAX_FEED_BYTES, ParsedEvent, parse_ics
from time_utils import APP_TZ, today_local

BUSINESS_FIELDS = ('title', 'description', 'location', 'starts_at', 'ends_at', 'all_day', 'starts_on', 'ends_on',
                   'timezone', 'status', 'rrule', 'recurrence_metadata')
AUDIT_FIELDS = ('title', 'location', 'starts_at', 'ends_at', 'all_day', 'starts_on', 'ends_on', 'status')


class CalendarSyncError(ValueError):
    def __init__(self, category='feed_unavailable'):
        allowed = {'feed_unavailable', 'feed_redirect_rejected', 'invalid_feed_configuration', 'feed_size_limit',
                   'source_disabled', 'feed_not_configured'}
        self.category = category if category in allowed else 'feed_unavailable'
        super().__init__(self.category)


# MRK-77: allowlisted read-only ICS sources. key = CalendarSource.config_key (≤ 20 chars) → (display name, env
# names; the first set one wins). Clients only ever name a key, never a URL or an env variable.
SOURCES = {
    'moodle': ('Moodle', ('MOODLE_ICS_URL', 'CALENDAR_MOODLE_ICS_URL')),
    'google': ('Google Kalendář', ('GOOGLE_ICS_URL',)),
}
STAT_KEYS = ('created', 'updated', 'unchanged', 'cancelled', 'errors', 'missing', 'restored')


def _unquote(value: str) -> str:
    """MRK-103: one pair of matching outer quotes is not part of the URL. On Windows python-dotenv stripped them
    (`production.load_production_environment`); Docker Compose `env_file` with `format: raw` keeps them literally,
    so `GOOGLE_ICS_URL="https://…"` used to become an invalid `"https…` URL."""
    if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
        return value[1:-1].strip()
    return value


def feed_url(key='moodle'):
    # Moodle keeps its locally established name plus an optional alias for installations without it.
    _name, names = SOURCES[key]
    return next((value for value in (_unquote(env_str(name)) for name in names) if value), '')


def configured_sources():
    return [key for key in SOURCES if feed_url(key)]


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise CalendarSyncError('feed_redirect_rejected')


def fetch_feed(url: str) -> bytes:
    """Only server-configured HTTPS, TLS verified, no redirects or URL-bearing logging."""
    try:
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
            raise CalendarSyncError('invalid_feed_configuration')
        opener = build_opener(_NoRedirect(), HTTPSHandler(debuglevel=0))
        with opener.open(Request(url, headers={'Accept': 'text/calendar'}), timeout=15) as response:
            data = response.read(MAX_FEED_BYTES + 1)
        if not data or len(data) > MAX_FEED_BYTES:
            raise CalendarSyncError('feed_size_limit')
        return data
    except CalendarSyncError:
        raise
    except Exception:
        # urllib exceptions may contain the entire bearer URL; discard them.
        raise CalendarSyncError() from None


def _iso(value):
    return value.isoformat() if isinstance(value, (date, datetime)) else value


def _rank(sequence, updated):
    return sequence, updated or datetime.min.replace(tzinfo=timezone.utc)


def _payload(row, source_id):
    return {'event_id': row.id, 'source_id': source_id, 'status': row.status,
            'starts_at': row.starts_at.isoformat(), 'ends_at': row.ends_at.isoformat(), 'all_day': row.all_day}


def _presence_fact(db, row, source_id, action, now):
    """MRK-40: one domain event + its Activity projection for leaving/returning to the source snapshot."""
    missing = action == 'source_missing'
    append_domain_event(db, event_type=f'calendar.event.{action}', aggregate_type='calendar_event', aggregate_id=row.id,
                        payload=_payload(row, source_id), now=now,
                        activity=ActivityProjection('calendar', 'source_missing' if missing else 'restore',
                                                    f"{'Událost zmizela ze zdroje' if missing else 'Událost je zpět ve zdroji'}: {row.title}",
                                                    'calendar_event', row.id,
                                                    {'source': {'old': 'present' if missing else 'missing',
                                                                'new': 'missing' if missing else 'present'}},
                                                    'ics_import'))


def _restore(db, row, source_id, now, stats):
    row.source_missing_at = None
    row.imported_at = row.updated_at = now
    db.flush()
    stats['restored'] += 1
    _presence_fact(db, row, source_id, 'restored', now)


def import_ics(db, source: CalendarSource, data: bytes, *, now=None) -> dict:
    """Idempotent source/UID/recurrence upsert. A complete snapshot marks absent identities source-missing
    (never deleted) and restores the same row when an identity reappears; an incomplete one changes no presence."""
    stats = dict(created=0, updated=0, unchanged=0, cancelled=0, errors=0, missing=0, restored=0)
    # PostgreSQL row lock serializes every import for this source until caller commit.
    # Refresh identity-map values too: a cached ORM row is not current source truth.
    db.flush()
    source = (db.query(CalendarSource).filter_by(id=source.id).populate_existing().with_for_update().one())
    if not source.enabled:
        raise CalendarSyncError('source_disabled')
    now = now or now_utc()
    if now.tzinfo is None:
        raise ValueError('Calendar import time must be aware')
    parsed = parse_ics(data, source.timezone)
    stats['errors'] = parsed.errors
    from modules.calendar.google_projection import projected_uids
    echoes = projected_uids(db)  # MRK-144: co Hub sám zapsal do Googlu, se zpět nepřevezme (skutečné iCalUID)
    for incoming in parsed.events:
        if incoming.external_uid in echoes:
            continue
        row = db.query(CalendarEvent).filter_by(source_id=source.id, external_uid=incoming.external_uid,
                                               recurrence_id=incoming.recurrence_id).populate_existing().one_or_none()
        created = row is None
        restoring = row is not None and row.source_missing_at is not None
        sequence = incoming.sequence if incoming.sequence is not None else (row.sequence if row else 0)
        source_updated = incoming.source_updated_at or (row.source_updated_at if row else None)
        if row is not None and _rank(sequence, source_updated) < _rank(row.sequence, row.source_updated_at):
            if restoring:
                _restore(db, row, source.id, now, stats)  # present again; stale content is still rejected
            else:
                stats['unchanged'] += 1
            continue
        if created and incoming.starts_at is None:
            stats['errors'] += 1  # identity-only cancellation needs an existing historical record
            continue
        values = {f.name: getattr(incoming, f.name) for f in fields(ParsedEvent) if f.name in BUSINESS_FIELDS}
        if incoming.starts_at is None:
            for name in BUSINESS_FIELDS:
                if name != 'status' and (name != 'title' or incoming.title is None):
                    values[name] = getattr(row, name)
        if values['title'] is None:
            # A cancellation without SUMMARY keeps the known name (history); placeholder only for unseen events.
            values['title'] = row.title if row is not None else 'Zrušená událost'
        before = {name: _iso(getattr(row, name)) for name in AUDIT_FIELDS} if row is not None else {}
        changed = [name for name in BUSINESS_FIELDS if row is None or getattr(row, name) != values[name]]
        if not changed:
            # A newer revision watermark prevents later stale source data rolling back facts.
            # It is not a business change and emits no activity/domain event.
            if _rank(sequence, source_updated) > _rank(row.sequence, row.source_updated_at):
                row.sequence, row.source_updated_at = sequence, source_updated
            if incoming.starts_at is not None and row.course_ref != incoming.course_ref:
                row.course_ref = incoming.course_ref  # MRK-76: link metadata, no activity (first sync fills old rows)
            if restoring:
                _restore(db, row, source.id, now, stats)
            else:
                stats['unchanged'] += 1
            continue
        if created:
            row = CalendarEvent(source_id=source.id, external_uid=incoming.external_uid,
                                recurrence_id=incoming.recurrence_id, created_at=now)
            db.add(row)
        for name, value in values.items():
            setattr(row, name, value)
        if incoming.starts_at is not None:  # an identity-only cancellation keeps the known course
            row.course_ref = incoming.course_ref
        row.sequence = sequence
        row.source_updated_at = source_updated
        row.imported_at = row.updated_at = now
        row.cancelled_at = (row.cancelled_at or now) if row.status == 'cancelled' else None
        row.source_missing_at = None
        db.flush()
        action = 'cancelled' if row.status == 'cancelled' and (created or before['status'] != 'cancelled') else (
            'created' if created else ('restored' if restoring else 'updated'))
        stats[action] += 1
        after = {name: _iso(getattr(row, name)) for name in AUDIT_FIELDS}
        delta = {name: {'old': before.get(name), 'new': after[name]} for name in AUDIT_FIELDS if before.get(name) != after[name]}
        if restoring and action != 'restored':
            stats['restored'] += 1  # the content change carries the presence change too
            delta['source'] = {'old': 'missing', 'new': 'present'}
        label = {'created': 'Přidána událost', 'cancelled': 'Zrušena událost', 'updated': 'Změněna událost',
                 'restored': 'Událost je zpět ve zdroji'}[action]
        if action == 'updated' and any(name in changed for name in ('starts_at', 'ends_at', 'starts_on', 'ends_on')):
            label = 'Změněn čas události'
        if action == 'restored':
            delta['source'] = {'old': 'missing', 'new': 'present'}
        activity_action = {'cancelled': 'cancel', 'created': 'create', 'restored': 'restore'}.get(action, 'update')
        append_domain_event(db, event_type=f'calendar.event.{action}', aggregate_type='calendar_event', aggregate_id=row.id,
                            payload=_payload(row, source.id), now=now,
                            activity=ActivityProjection('calendar', activity_action, f"{label}: {row.title}",
                                                        'calendar_event', row.id, delta, 'ics_import'))
    if parsed.complete:
        _reconcile(db, source, parsed, now, stats)
    return stats


def _reconcile(db, source, parsed, now, stats):
    """Complete snapshot: present identities absent from it become source-missing (history kept, no deletion).
    Runs in the caller's transaction under the source row lock taken by `import_ics`."""
    seen = {(e.external_uid, e.recurrence_id) for e in parsed.events}
    rows = (db.query(CalendarEvent).filter(CalendarEvent.source_id == source.id, CalendarEvent.source_missing_at.is_(None))
            .order_by(CalendarEvent.id).all())
    for row in rows:
        if (row.external_uid, row.recurrence_id) in seen or row.external_uid in parsed.uncertain_uids:
            continue
        row.source_missing_at = now
        row.updated_at = now
        db.flush()
        stats['missing'] += 1
        _presence_fact(db, row, source.id, 'source_missing', now)


def sync_moodle(db, *, fetch=None, now=None):
    return sync_source(db, 'moodle', fetch=fetch, now=now)


def sync_source(db, key, *, fetch=None, now=None):
    """One allowlisted source: fetch its own feed and reconcile only its own events (`import_ics` is per source)."""
    if key not in SOURCES:
        raise CalendarSyncError('invalid_feed_configuration')
    name, _names = SOURCES[key]
    url = feed_url(key)
    if not url:
        raise CalendarSyncError('feed_not_configured')
    source = db.query(CalendarSource).filter_by(config_key=key).one_or_none()
    if source is not None and not source.enabled:
        raise CalendarSyncError('source_disabled')
    try:
        data = (fetch or fetch_feed)(url)
    except CalendarSyncError:
        raise
    except Exception:
        raise CalendarSyncError() from None
    if source is None:
        # Conflict-safe bootstrap: concurrent first syncs converge on one source.
        insert = postgres_insert if db.get_bind().dialect.name == 'postgresql' else sqlite_insert
        db.execute(insert(CalendarSource).values(kind='ics', name=name, config_key=key, enabled=True,
                   timezone=APP_TZ.key).on_conflict_do_nothing(index_elements=['config_key']))
        source = db.query(CalendarSource).filter_by(config_key=key).one()
    return import_ics(db, source, data, now=now)


def sync_all(db, *, fetch=None, now=None):
    """MRK-77: every configured source in its own savepoint – one failing feed never undoes or blocks another.
    Returns summed counts (the page's notice) plus a per-source result: counts or an allowlisted error category."""
    keys = configured_sources()
    if not keys:
        raise CalendarSyncError('feed_not_configured')
    results, failures = {}, 0
    for key in keys:
        savepoint = db.begin_nested()
        try:
            results[key] = sync_source(db, key, fetch=fetch, now=now)
            savepoint.commit()
        except CalendarSyncError as error:
            savepoint.rollback()
            results[key] = {'error': error.category}
            failures += 1
    if failures == len(keys):
        raise CalendarSyncError(next(iter(results.values()))['error'] if failures == 1 else 'feed_unavailable')
    totals = {stat: sum(r.get(stat, 0) for r in results.values()) for stat in STAT_KEYS}
    return {**totals, 'sources': results}


def event_dict(row):
    # No configuration, raw UID/ICS, description or private feed URL in page/list payloads.
    out = {name: _iso(getattr(row, name)) for name in
           ('id', 'source_id', 'title', 'location', 'starts_at', 'ends_at', 'all_day', 'starts_on', 'ends_on',
            'timezone', 'status', 'cancelled_at', 'source_missing_at')}
    out['recurring'] = bool(row.rrule)
    out['state'] = 'source_missing' if row.source_missing_at else row.status
    return out


def occurrence_dict(occurrence):
    """Active occurrence for the page/API: the event id plus a stable per-instance key (no recurrence internals)."""
    data = occurrence.as_dict()
    return {'key': data['key'], 'id': data['event_id'], 'source_id': data['source_id'], 'title': data['title'],
            'location': data['location'], 'starts_at': data['starts_at'], 'ends_at': data['ends_at'],
            'all_day': data['all_day'], 'starts_on': data['starts_on'], 'ends_on': data['ends_on'],
            'timezone': data['timezone'], 'status': 'active', 'state': 'active', 'recurring': data['recurring']}


MAX_API_DAYS = 92


def occurrences_between(db, start: date, end: date) -> dict:
    """GET /calendar/occurrences: local Prague days [start, end), at most MAX_API_DAYS."""
    if end <= start or (end - start).days > MAX_API_DAYS:
        raise CalendarWindowError('window must be 1–92 days')
    lower, upper = local_window(start, end)
    occurrences = get_calendar_occurrences(db, lower, upper)
    return {'start': start.isoformat(), 'end': end.isoformat(),
            'truncated': len(occurrences) >= MAX_OCCURRENCES,
            'occurrences': [occurrence_dict(o) for o in occurrences]}


def list_calendar(db, *, today=None, event_id=None):
    today = today or today_local()
    lower, upper = local_window(today - timedelta(days=7), today + timedelta(days=60))
    occurrences = [occurrence_dict(o) for o in get_calendar_occurrences(db, lower, upper)]
    # Small bounded history: cancelled or source-missing records in the same window (never in the active list).
    history_rows = (db.query(CalendarEvent)
                    .filter(CalendarEvent.ends_at >= lower, CalendarEvent.starts_at < upper,
                            (CalendarEvent.status == 'cancelled') | CalendarEvent.source_missing_at.isnot(None))
                    .order_by(CalendarEvent.starts_at, CalendarEvent.id).limit(100).all())
    selected = None
    if event_id is not None and not any(o['id'] == event_id for o in occurrences):
        row = db.get(CalendarEvent, event_id)
        selected = event_dict(row) if row is not None else None
    configured = set(configured_sources())
    sources = [{'id': s.id, 'kind': s.kind, 'name': s.name, 'enabled': s.enabled, 'key': s.config_key,
                'configured': s.config_key in configured}
               for s in db.query(CalendarSource).order_by(CalendarSource.id).all()]
    return {'today': today.isoformat(), 'events': occurrences, 'history': [event_dict(e) for e in history_rows],
            'selected': selected, 'sources': sources, 'moodle_configured': 'moodle' in configured,
            # MRK-77: every allowlisted source and whether it is set up (names only, never a URL)
            'available_sources': [{'key': k, 'name': SOURCES[k][0], 'configured': k in configured} for k in SOURCES],
            'configured': bool(configured)}
