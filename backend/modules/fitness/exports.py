"""Export Fitness (MRK-241): tréninky, série, rehabilitace. Allowlist sloupců, viz docs/data-export.md."""
from __future__ import annotations

from export_datasets import by_dates, pick
from module_contracts import ExportDataset, ExportRequest
from modules.fitness.models import FootballEntry, RehabEntry, RehabSession, WorkoutSession, WorkoutSet

WORKOUT_COLUMNS = ("id", "performed_on", "title", "notes", "duration_minutes", "source", "created_at",
                   "updated_at")
SET_COLUMNS = ("id", "workout_id", "performed_on", "order_index", "exercise_name", "exercise_type", "reps",
               "weight_kg", "duration_seconds", "distance_m", "rir", "completed", "notes")
REHAB_SESSION_COLUMNS = ("id", "performed_on", "notes", "created_at", "updated_at")
REHAB_ENTRY_COLUMNS = ("id", "rehab_session_id", "performed_on", "order_index", "exercise_name", "exercise_type",
                       "sets", "reps", "weight_kg", "duration_seconds", "distance_m", "pain_before", "pain_after",
                       "notes")


def workout_rows(req: ExportRequest):
    q = by_dates(req.db.query(WorkoutSession), WorkoutSession.performed_on, req)
    return (pick(w, WORKOUT_COLUMNS) for w in q.order_by(WorkoutSession.performed_on, WorkoutSession.id).all())


def set_rows(req: ExportRequest):
    q = by_dates(req.db.query(WorkoutSet, WorkoutSession.performed_on)
                 .join(WorkoutSession, WorkoutSet.workout_session_id == WorkoutSession.id),
                 WorkoutSession.performed_on, req)
    q = q.order_by(WorkoutSession.performed_on, WorkoutSet.workout_session_id, WorkoutSet.order_index, WorkoutSet.id)
    own = tuple(c for c in SET_COLUMNS if c not in ("workout_id", "performed_on"))
    for s, day in q.yield_per(500):
        yield {**pick(s, own), "workout_id": s.workout_session_id, "performed_on": day}


def rehab_session_rows(req: ExportRequest):
    q = by_dates(req.db.query(RehabSession), RehabSession.performed_on, req)
    return (pick(r, REHAB_SESSION_COLUMNS) for r in q.order_by(RehabSession.performed_on, RehabSession.id).all())


def rehab_entry_rows(req: ExportRequest):
    q = by_dates(req.db.query(RehabEntry, RehabSession.performed_on)
                 .join(RehabSession, RehabEntry.rehab_session_id == RehabSession.id),
                 RehabSession.performed_on, req)
    q = q.order_by(RehabSession.performed_on, RehabEntry.rehab_session_id, RehabEntry.order_index, RehabEntry.id)
    own = tuple(c for c in REHAB_ENTRY_COLUMNS if c != "performed_on")
    for e, day in q.yield_per(500):
        yield {**pick(e, own), "performed_on": day}

FOOTBALL_COLUMNS = ("id", "kind", "played_on", "attended", "position", "minutes", "opponent", "notes", "workout_id",
                    "rehab_session_id", "created_at", "updated_at", "archived_at")  # MRK-251


def football_rows(req: ExportRequest):
    q = by_dates(req.db.query(FootballEntry), FootballEntry.played_on, req)
    return (pick(r, FOOTBALL_COLUMNS) for r in q.order_by(FootballEntry.played_on, FootballEntry.id).all())


EXPORTS = (
    ExportDataset("workouts", "Tréninky", WORKOUT_COLUMNS, workout_rows, period_field="performed_on"),
    ExportDataset("workout_sets", "Série tréninků", SET_COLUMNS, set_rows, period_field="performed_on"),
    ExportDataset("rehab_sessions", "Rehabilitace", REHAB_SESSION_COLUMNS, rehab_session_rows,
                  period_field="performed_on"),
    ExportDataset("rehab_entries", "Cviky rehabilitace", REHAB_ENTRY_COLUMNS, rehab_entry_rows,
                  period_field="performed_on"),
    ExportDataset("football", "Fotbal – zápasy a tréninky", FOOTBALL_COLUMNS, football_rows, period_field="played_on"),
)
