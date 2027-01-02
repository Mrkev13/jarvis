"""Export vzdělávání mimo školu (MRK-253). Allowlist sloupců, viz docs/data-export.md.

Položky a milníky celé (evidence, ne časová řada), zápisy času podle dne. Odkazy (`url`, `evidence_url`) se podle
kontraktu exportu (žádné URL) nevypisují – doklad zůstává v Hubu, export nese číslo certifikátu."""
from __future__ import annotations

from export_datasets import by_dates, pick
from module_contracts import ExportDataset, ExportRequest
from modules.learning.models import LearningItem, LearningMilestone, LearningTimeEntry

ITEM_COLUMNS = ("id", "kind", "title", "provider", "status", "credential_id", "goal_id", "started_on",
                "completed_on", "valid_until", "note", "created_at", "updated_at", "archived_at")
MILESTONE_COLUMNS = ("id", "item_id", "title", "done_on", "position", "created_at")
TIME_COLUMNS = ("id", "item_id", "day", "minutes", "note", "created_at")


def item_rows(req: ExportRequest):
    return (pick(i, ITEM_COLUMNS) for i in req.db.query(LearningItem).order_by(LearningItem.id).all())


def milestone_rows(req: ExportRequest):
    return (pick(m, MILESTONE_COLUMNS) for m in req.db.query(LearningMilestone).order_by(LearningMilestone.id).all())


def time_rows(req: ExportRequest):
    q = by_dates(req.db.query(LearningTimeEntry), LearningTimeEntry.day, req)
    return (pick(e, TIME_COLUMNS) for e in q.order_by(LearningTimeEntry.day, LearningTimeEntry.id).all())


EXPORTS = (
    ExportDataset("learning_items", "Vzdělávání", ITEM_COLUMNS, item_rows),
    ExportDataset("learning_milestones", "Milníky vzdělávání", MILESTONE_COLUMNS, milestone_rows),
    ExportDataset("learning_time", "Čas vzdělávání", TIME_COLUMNS, time_rows, period_field="day"),
)
