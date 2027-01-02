"""Export 3D tisku (MRK-252). Allowlist sloupců, viz docs/data-export.md.

Modely = celý seznam (zdrojový odkaz, uložený název souboru ani cesta do exportu nejdou – jen původní název a typ).
Pokusy = časová řada podle dne tisku. Ruční náklad je uživatelův údaj, ne bankovní data Finance; do AI nejde nikdy."""
from __future__ import annotations

from export_datasets import pick
from module_contracts import ExportDataset, ExportRequest
from modules.printing.models import Print3dModel, PrintAttempt

MODEL_COLUMNS = ("id", "name", "material", "note", "status", "file_name", "file_type", "file_size",
                 "created_at", "updated_at", "archived_at")
ATTEMPT_COLUMNS = ("id", "model_id", "printed_on", "material", "quantity", "estimated_minutes", "actual_minutes",
                   "status", "result_note", "cost_czk", "created_at")


def model_rows(req: ExportRequest):
    return (pick(m, MODEL_COLUMNS) for m in req.db.query(Print3dModel).order_by(Print3dModel.id).all())


def attempt_rows(req: ExportRequest):
    q = req.db.query(PrintAttempt)
    if req.start is not None:
        q = q.filter(PrintAttempt.printed_on >= req.start, PrintAttempt.printed_on <= req.end)
    for a in q.order_by(PrintAttempt.printed_on, PrintAttempt.id).all():
        row = pick(a, ATTEMPT_COLUMNS)
        row["cost_czk"] = None if a.cost_czk is None else float(a.cost_czk)
        yield row


EXPORTS = (
    ExportDataset("models", "3D modely", MODEL_COLUMNS, model_rows),
    ExportDataset("attempts", "Pokusy o 3D tisk", ATTEMPT_COLUMNS, attempt_rows, period_field="printed_on"),
)
