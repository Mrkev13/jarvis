"""Export knihovny her (MRK-254). Allowlist sloupců, viz docs/data-export.md. Čas hraní je v exportu modulu Počítač
(zdroj pravdy), tady jen spojení `app_id`."""
from __future__ import annotations

from export_datasets import pick
from module_contracts import ExportDataset, ExportRequest
from modules.games.models import Game

COLUMNS = ("id", "name", "platform", "status", "started_on", "finished_on", "rating", "note", "app_id",
           "created_at", "updated_at", "archived_at")


def game_rows(req: ExportRequest):
    return (pick(g, COLUMNS) for g in req.db.query(Game).order_by(Game.id).all())


EXPORTS = (ExportDataset("games", "Hry", COLUMNS, game_rows),)
