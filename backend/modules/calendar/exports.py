"""Export Kalendáře (MRK-241): události podle začátku. Allowlist sloupců – bez URL a konfigurace zdrojů
(adresa ICS feedu je tajemství schopnosti), viz docs/data-export.md."""
from __future__ import annotations

from datetime import timezone

from export_datasets import pick
from module_contracts import ExportDataset, ExportRequest
from modules.calendar.models import CalendarEvent, CalendarSource

EVENT_COLUMNS = ("id", "source", "title", "description", "location", "starts_at", "ends_at", "all_day",
                 "starts_on", "ends_on", "timezone", "status", "rrule", "cancelled_at", "created_at", "updated_at")


def _aware(dt):
    return dt.replace(tzinfo=timezone.utc)


def event_rows(req: ExportRequest):
    q = req.db.query(CalendarEvent, CalendarSource.name).join(CalendarSource, CalendarEvent.source_id == CalendarSource.id)
    if req.start_utc:
        q = q.filter(CalendarEvent.starts_at >= _aware(req.start_utc))
    if req.end_utc:
        q = q.filter(CalendarEvent.starts_at < _aware(req.end_utc))
    own = tuple(c for c in EVENT_COLUMNS if c != "source")
    for e, source in q.order_by(CalendarEvent.starts_at, CalendarEvent.id).yield_per(500):
        yield {**pick(e, own), "source": source}


EXPORTS = (ExportDataset("events", "Události", EVENT_COLUMNS, event_rows, period_field="starts_at"),)
