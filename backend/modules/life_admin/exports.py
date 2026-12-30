"""Export Předplatných a dokladů (MRK-241). Allowlist sloupců, viz docs/data-export.md.

Celé seznamy (bez období) – jde o evidenci, ne o časovou řadu. Částky předplatných nejsou bankovní data Finance."""
from __future__ import annotations

from export_datasets import pick
from module_contracts import ExportDataset, ExportRequest
from modules.life_admin.models import LifeDocument, LifeSubscription

SUBSCRIPTION_COLUMNS = ("id", "name", "amount_minor", "currency", "interval", "next_charge", "category",
                        "cancel_by", "note", "active", "created_at", "archived_at")
DOCUMENT_COLUMNS = ("id", "name", "kind", "expires_on", "remind_days", "note", "active", "created_at",
                    "archived_at")


def subscription_rows(req: ExportRequest):
    return (pick(s, SUBSCRIPTION_COLUMNS) for s in req.db.query(LifeSubscription).order_by(LifeSubscription.id).all())


def document_rows(req: ExportRequest):
    return (pick(d, DOCUMENT_COLUMNS) for d in req.db.query(LifeDocument).order_by(LifeDocument.id).all())


EXPORTS = (
    ExportDataset("subscriptions", "Předplatné", SUBSCRIPTION_COLUMNS, subscription_rows),
    ExportDataset("documents", "Doklady", DOCUMENT_COLUMNS, document_rows),
)
