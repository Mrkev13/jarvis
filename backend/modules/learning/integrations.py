"""Příspěvky vzdělávání mimo školu (MRK-253) do globálních agregátorů – vyhledávání, změny, export a REST.

Bez AI kontextu a bez Dnes: evidence postupu, ne termíny. Školní data ČZU se nečtou ani nepřepisují.
"""
from __future__ import annotations

from module_contracts import (
    ChangeSource, EntityRef, ModuleIntegrations, SearchSource, activity_changes, event_changes,
)
from modules.learning import service
from modules.learning.exports import EXPORTS
from modules.learning.models import LearningItem
from modules.learning.router import router
from text_utils import format_date_cz, join_parts

ROW_LIMIT = 500
EVENTS = ("learning.item.completed", "learning.milestone.completed")


def search_learning(db, q):
    items = db.query(LearningItem).order_by(LearningItem.title, LearningItem.id).limit(ROW_LIMIT).all()
    milestones = service.milestones_of(db, [i.id for i in items])
    for i in items:
        done, total, _ = service.progress(milestones[i.id])
        sub = join_parts(service.KIND_LABELS[i.kind], i.provider or "", service.STATUS_LABELS[i.status],
                         f"dokončeno {format_date_cz(i.completed_on)}" if i.completed_on else "",
                         f"milníky {done}/{total}" if total else "", "archivováno" if i.archived_at else "")
        extra = " ".join(["vzdelavani kurz certifikace dovednost", i.credential_id or "",
                          *(m.title for m in milestones[i.id])])
        yield ("learning_item", i.id, i.title, sub, extra, "learning", f"/learning?item={i.id}")


INTEGRATIONS = ModuleIntegrations(
    exports=EXPORTS,
    changes=(ChangeSource(
        "learning", areas=frozenset({"learning"}),
        from_event=event_changes({"item": "/learning?item={id}"},
                                 {"learning.item.completed": "Vzdělávání dokončeno",
                                  "learning.milestone.completed": "Milník splněn"}),
        from_activity=activity_changes({"learning_item": "/learning?item={id}"}, "/learning"),
    ),),
    search=(SearchSource("learning", 36, search_learning),),
    entity_refs=(EntityRef("learning_item", "/learning?item={id}"),),
    routers=(router,),
)
