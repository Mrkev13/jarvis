"""Export Návyků (MRK-241): návyky a jejich denní záznamy. Allowlist sloupců, viz docs/data-export.md."""
from __future__ import annotations

from export_datasets import by_dates, pick
from module_contracts import ExportDataset, ExportRequest
from modules.habits.models import Habit, HabitEntry

HABIT_COLUMNS = ("id", "name", "kind", "target_value", "unit", "active", "tracked_since", "created_at",
                 "archived_at")
ENTRY_COLUMNS = ("id", "habit_id", "habit", "date", "state", "value", "duration_minutes", "note", "created_at",
                 "updated_at")


def habit_rows(req: ExportRequest):
    return (pick(h, HABIT_COLUMNS) for h in req.db.query(Habit).order_by(Habit.id).all())


def entry_rows(req: ExportRequest):
    q = by_dates(req.db.query(HabitEntry, Habit.name).join(Habit, HabitEntry.habit_id == Habit.id),
                 HabitEntry.date, req).order_by(HabitEntry.date, HabitEntry.id)
    for e, name in q.yield_per(500):
        yield {**pick(e, tuple(c for c in ENTRY_COLUMNS if c != "habit")), "habit": name}


EXPORTS = (
    ExportDataset("habits", "Návyky", HABIT_COLUMNS, habit_rows),
    ExportDataset("habit_entries", "Záznamy návyků", ENTRY_COLUMNS, entry_rows, period_field="date"),
)
