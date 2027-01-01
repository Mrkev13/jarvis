"""Durable calendar identity; aware UTC instants plus date-only all-day boundaries."""
from datetime import datetime, timezone

from sqlalchemy import Boolean, CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.types import TypeDecorator

from database import Base


def now_utc():
    return datetime.now(timezone.utc)


class UTCDateTime(TypeDecorator):
    """Postgres timestamptz; SQLite stores UTC and restores its missing timezone on read."""
    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        if value.tzinfo is None:
            raise ValueError('Calendar timestamps must be timezone-aware')
        utc = value.astimezone(timezone.utc)
        return utc.replace(tzinfo=None) if dialect.name == 'sqlite' else utc

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


class CalendarSource(Base):
    __tablename__ = 'calendar_sources'
    __table_args__ = (CheckConstraint("kind = 'ics'", name='ck_calendar_sources_kind'),)
    id = Column(Integer, primary_key=True)
    kind = Column(String(20), nullable=False, default='ics')
    name = Column(String(120), nullable=False)
    enabled = Column(Boolean, nullable=False, default=True)
    # An allowlisted configuration alias, never a URL, token or arbitrary env key.
    config_key = Column(String(20), unique=True, nullable=True)
    timezone = Column(String(80), nullable=False, default='Europe/Prague')
    created_at = Column(UTCDateTime(), nullable=False, default=now_utc)


class CalendarEvent(Base):
    __tablename__ = 'calendar_events'
    __table_args__ = (
        UniqueConstraint('source_id', 'external_uid', 'recurrence_id', name='uq_calendar_event_source_identity'),
        CheckConstraint("status IN ('active', 'cancelled')", name='ck_calendar_events_status'),
        CheckConstraint('ends_at >= starts_at', name='ck_calendar_events_interval'),
        CheckConstraint('(all_day = false AND starts_on IS NULL AND ends_on IS NULL) OR '
                        '(all_day = true AND starts_on IS NOT NULL AND ends_on > starts_on)',
                        name='ck_calendar_events_all_day'),
    )
    id = Column(Integer, primary_key=True)
    source_id = Column(Integer, ForeignKey('calendar_sources.id', ondelete='RESTRICT'), nullable=False, index=True)
    external_uid = Column(String(512), nullable=False)
    recurrence_id = Column(String(100), nullable=False, default='')  # empty master identity, never SQL NULL
    title = Column(String(300), nullable=False)
    description = Column(Text, nullable=True)
    location = Column(String(500), nullable=True)
    starts_at = Column(UTCDateTime(), nullable=False, index=True)
    ends_at = Column(UTCDateTime(), nullable=False)
    all_day = Column(Boolean, nullable=False, default=False)
    starts_on = Column(Date, nullable=True)
    ends_on = Column(Date, nullable=True)  # ICS exclusive end
    timezone = Column(String(80), nullable=False)
    status = Column(String(20), nullable=False, default='active')
    rrule = Column(Text, nullable=True)
    recurrence_metadata = Column(Text, nullable=True)  # RDATE/EXDATE preserved, not expanded
    sequence = Column(Integer, nullable=False, default=0)
    source_updated_at = Column(UTCDateTime(), nullable=True)
    imported_at = Column(UTCDateTime(), nullable=False, default=now_utc)
    created_at = Column(UTCDateTime(), nullable=False, default=now_utc)
    updated_at = Column(UTCDateTime(), nullable=False, default=now_utc)
    cancelled_at = Column(UTCDateTime(), nullable=True)
    # MRK-40: NULL = present in the source's latest complete snapshot. Set when a complete snapshot no longer
    # contains the identity (never a deletion); cleared when it reappears. Distinct from STATUS:CANCELLED.
    source_missing_at = Column(UTCDateTime(), nullable=True)
    # MRK-76: ICS CATEGORIES (Moodle: course short name). Metadata only – matched to a subject at read time.
    course_ref = Column(String(100), nullable=True)


class CalendarGoogleLink(Base):
    """MRK-144: co Hub zapsal do kalendáře „Standa Hub“ v Googlu. Jeden řádek na (druh, záznam Hubu).

    `google_event_id` je deterministický z (kind, hub_id) → opakovaný pokus nevytvoří duplikát. `ical_uid` = UID, které
    Google skutečně vrátil – ICS import takové UID nepřevezme (ochrana proti zpětnému importu). `content_hash` = otisk
    toho, co Hub naposledy zapsal; `etag` = verze v Googlu po zápisu (jiný etag při stejném hashi = ruční úprava).
    `exception_keys` = JSON seznam výskytů, které Hub zapsal jako výjimky (aby šlo obnovit zrušenou hodinu)."""
    __tablename__ = 'calendar_google_links'
    __table_args__ = (
        UniqueConstraint('kind', 'hub_id', name='uq_calendar_google_links_kind_hub'),
        CheckConstraint("status IN ('active', 'deleted', 'error')", name='ck_calendar_google_links_status'),
    )

    id = Column(Integer, primary_key=True)
    kind = Column(String(20), nullable=False)
    hub_id = Column(Integer, nullable=False)
    google_event_id = Column(String(100), nullable=False)
    ical_uid = Column(String(300), nullable=True, index=True)
    content_hash = Column(String(64), nullable=True)
    etag = Column(String(100), nullable=True)
    exception_keys = Column(Text, nullable=True)
    synced_at = Column(UTCDateTime(), nullable=True)
    status = Column(String(10), nullable=False, default='active')


class CalendarGoogleSyncState(Base):
    """MRK-144: stav projekce jednoho druhu (zatím jen `timetable`): zapnuto, pozice ve frontě doménových událostí
    (`cursor_event_id`), poslední běh a poslední úplné porovnání. Chyby a prodleva jsou v `integration_sync_states`."""
    __tablename__ = 'calendar_google_sync_state'

    kind = Column(String(20), primary_key=True)
    enabled = Column(Boolean, nullable=False, default=False)
    cursor_event_id = Column(Integer, nullable=False, default=0)
    last_sync_at = Column(UTCDateTime(), nullable=True)
    last_full_at = Column(UTCDateTime(), nullable=True)
    updated_at = Column(UTCDateTime(), nullable=False, default=now_utc)
