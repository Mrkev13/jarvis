"""Příspěvky 3D tisku (MRK-252) do globálních agregátorů – hledání modelů, Co se změnilo, export a REST.

Záměrně bez AI kontextu, AI toolů, Dnes a hlídání: modul je evidence (tiskárna zatím nemusí být k dispozici) a ruční
náklad pokusů zůstává jen na stránce modulu (MRK-60). Hledání ukazuje jen název, stav a materiál – bez nákladu.
"""
from __future__ import annotations

from module_contracts import ChangeSource, EntityRef, ModuleIntegrations, SearchSource, activity_changes, event_changes
from modules.printing import service
from modules.printing.exports import EXPORTS
from modules.printing.models import Print3dModel
from modules.printing.router import router
from text_utils import join_parts

ROW_LIMIT = 500
EVENTS = service.EVENTS
HREF = "/printing?model={id}"


def search_printing(db, q):
    rows = db.query(Print3dModel).order_by(Print3dModel.id.desc()).limit(ROW_LIMIT).all()
    for m in rows:
        sub = join_parts("3D model", service.MODEL_STATUS_LABELS[m.status], m.material or "",
                         "archivovaný" if m.archived_at else "")
        hay = f"{m.note or ''} {m.file_name or ''} 3d tisk tiskarna model stl"
        yield "print_model", m.id, m.name, sub, hay, "printing", HREF.format(id=m.id)


INTEGRATIONS = ModuleIntegrations(
    exports=EXPORTS,
    changes=(ChangeSource(
        "printing", areas=frozenset({"printing"}),
        from_event=event_changes({"print_attempt": "/printing"}, {"printing.attempt.finished": "3D tisk dokončen"}),
        from_activity=activity_changes({"print_model": HREF, "print_attempt": "/printing"}, "/printing"),
    ),),
    search=(SearchSource("printing", 97, search_printing),),
    entity_refs=(EntityRef("print_model", HREF),),
    routers=(router,),
)
