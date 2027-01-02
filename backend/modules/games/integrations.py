"""Příspěvky knihovny her (MRK-254) do globálních agregátorů – hledání, Co se změnilo, export a REST.

Záměrně bez AI kontextu, AI toolů, Dnes a hlídání (hraní před zkouškou hlídá modul Počítač, MRK-171).
"""
from __future__ import annotations

from module_contracts import ChangeSource, EntityRef, ModuleIntegrations, SearchSource, activity_changes, event_changes
from modules.games import service
from modules.games.exports import EXPORTS
from modules.games.models import Game
from modules.games.router import router
from text_utils import join_parts

ROW_LIMIT = 500
EVENTS = service.EVENTS
HREF = "/games?game={id}"


def search_games(db, q):
    for g in db.query(Game).order_by(Game.id.desc()).limit(ROW_LIMIT).all():
        sub = join_parts("Hra", service.STATUS_LABELS[g.status], g.platform or "",
                         f"{g.rating}/10" if g.rating else "", "archivovaná" if g.archived_at else "")
        yield "game", g.id, g.name, sub, f"{g.note or ''} hra hry game", "games", HREF.format(id=g.id)


INTEGRATIONS = ModuleIntegrations(
    exports=EXPORTS,
    changes=(ChangeSource(
        "games", areas=frozenset({"games"}),
        from_event=event_changes({"game": HREF}, {"games.game.finished": "Hra dohrána"}),
        from_activity=activity_changes({"game": HREF}, "/games"),
    ),),
    search=(SearchSource("games", 94, search_games),),
    entity_refs=(EntityRef("game", HREF),),
    routers=(router,),
)
