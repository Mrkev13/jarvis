"""Paměť (MRK-84): co se smí použít, odhalení duplicit a jednotné vyhledávání.

- Použitelná vzpomínka = aktivní a nevypršená (`expires_at` je NULL nebo v budoucnosti, naive UTC). Jen takové jdou do
  AI kontextu (prefetch), do planneru, do read toolu `get_memories` a do globálního vyhledávání.
- Duplicita = použitelná (aktivní a nevypršená) vzpomínka se stejným textem po sjednocení mezer a velikosti písmen (bez ohledu na oblast):
  uložení duplicity nevytvoří nový řádek a vrátí existující (bez zápisu, tedy bez Aktivity). Vypršená vzpomínka
  duplicitou není: uložení stejného textu s novou platností vytvoří novou použitelnou vzpomínku.
- Druhy: statuses.MEMORY_KINDS (fact | temporary | decision); `temporary` vyžaduje `expires_at`.

Stav platnosti a zdroj (MRK-111):
- `status` (statuses.MEMORY_STATUSES): zrušená (`cancelled`) a nahrazená (`superseded`) vzpomínka není použitelná –
  nejde do promptu, planneru, `get_memories` ani do hledání. Zvažovaná (`considered`) použitelná je, ale prompt ji
  označí „zvažováno“, aby ji model nepodal jako dohodu.
- Nahrazení „X nahrazuje Y“ jen po potvrzení pending akce (modify_records, akce `supersede`): nová vzpomínka dostane
  `supersedes_id`, stará `status=superseded` – jedna transakce, událost `system.memory.superseded` + Aktivita, undo.
- Ruční změna stavu (UI) jen mezi considered / confirmed / cancelled; nahrazenou vzpomínku ručně oživit nejde
  (vrací se přes undo nahrazení).
- `source` (chat / manual / import) + `source_at`; NULL = vzpomínka z doby před MRK-111.
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import or_

from models import Memory
from statuses import MEMORY_INVALID_STATUSES, MEMORY_KINDS, MEMORY_SETTABLE_STATUSES, MEMORY_SOURCES
from time_utils import utc_now

_STATUS_ADJ = {"considered": "zvažovaná", "confirmed": "potvrzená", "cancelled": "zrušená"}


class MemoryError(ValueError):
    pass


def _naive_utc(now: datetime | None) -> datetime:
    """DB drží naive UTC (time_utils.utc_now); časová zóna z volajícího se převede."""
    now = now or utc_now()
    return now.astimezone(timezone.utc).replace(tzinfo=None) if now.tzinfo else now


def usable(query, now: datetime | None = None):
    """Filtr na dotaz nad Memory: aktivní, nevypršené, ani zrušené či nahrazené (MRK-111)."""
    now = _naive_utc(now)
    return query.filter(Memory.active.is_(True), or_(Memory.expires_at.is_(None), Memory.expires_at > now),
                        Memory.status.notin_(MEMORY_INVALID_STATUSES))


def status_of(m: Memory) -> str:
    """Stav vzpomínky; nový objekt ještě bez flush (kontrolní sada MRK-110) = confirmed jako výchozí sloupce."""
    return m.status or "confirmed"


def is_usable(m: Memory, now: datetime | None = None) -> bool:
    now = _naive_utc(now)
    return (bool(m.active) and (m.expires_at is None or m.expires_at > now)
            and status_of(m) not in MEMORY_INVALID_STATUSES)


def prompt_label(m: Memory) -> str:
    """Štítek do RELEVANT MEMORY: jen zvažovaná vzpomínka ho má (potvrzená je výchozí)."""
    return " (zvažováno)" if status_of(m) == "considered" else ""


def normalize_content(text: str | None) -> str:
    return " ".join((text or "").split()).casefold()


def find_duplicate(db, content: str, now: datetime | None = None) -> Memory | None:
    """Použitelná (aktivní a nevypršená) vzpomínka se stejným (normalizovaným) textem."""
    key = normalize_content(content)
    if not key:
        return None
    # jen id + text (zápisová cesta, ne vyhledávání); SQL LIKE neumí casefold mimo ASCII, proto porovnání tady
    for mid, text in usable(db.query(Memory.id, Memory.content), now).all():
        if normalize_content(text) == key:
            return db.get(Memory, mid)
    return None


def validate_kind(kind: str | None, expires_at: datetime | None) -> str:
    kind = (kind or "fact").strip().lower()
    if kind not in MEMORY_KINDS:
        raise MemoryError(f"Druh vzpomínky musí být jeden z: {', '.join(MEMORY_KINDS)}.")
    if kind == "temporary" and expires_at is None:
        raise MemoryError("Dočasná vzpomínka potřebuje datum platnosti (expires_at).")
    return kind


def validate_status(status: str | None, *, default: str = "confirmed") -> str:
    """Stav, který smí nastavit člověk nebo AI při vytvoření (superseded jen přes potvrzené nahrazení)."""
    status = (status or default).strip().lower()
    if status not in MEMORY_SETTABLE_STATUSES:
        raise MemoryError(f"Stav vzpomínky musí být jeden z: {', '.join(MEMORY_SETTABLE_STATUSES)}.")
    return status


def validate_source(source: str | None) -> str | None:
    if source is None:
        return None
    if source not in MEMORY_SOURCES:
        raise MemoryError(f"Zdroj vzpomínky musí být jeden z: {', '.join(MEMORY_SOURCES)}.")
    return source


def _preview(text: str | None, limit: int = 50) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit].rstrip() + "…"


def set_status(db, m: Memory, status: str, *, user_context: str = "manual") -> bool:
    """Ruční změna stavu (bez commitu – volající commituje). Vrací True, když se stav změnil.

    Událost `system.memory.status_changed` + Aktivita ve stejné transakci. Nahrazenou vzpomínku nejde změnit."""
    from domain_events import ActivityProjection, append_domain_event

    new = validate_status(status)
    old = status_of(m)
    if old == "superseded":
        raise MemoryError("Nahrazenou vzpomínku nejde změnit ručně – vrať nahrazení, nebo uprav tu novou.")
    if new == old:
        return False
    m.status = new
    append_domain_event(
        db, event_type="system.memory.status_changed", aggregate_type="memory", aggregate_id=m.id,
        payload={"memory_id": m.id, "status": new, "previous_status": old},
        activity=ActivityProjection(
            "memory", "update", f"Vzpomínka označena jako {_STATUS_ADJ[new]}: {_preview(m.content)}", entity_type="Memory",
            entity_id=m.id, delta={"status": {"old": old, "new": new}}, user_context=user_context),
    )
    return True


def supersede(db, old: Memory, *, content: str, area: str | None = None, category: str | None = None,
              importance: int | None = None, user_context: str = "manual") -> Memory:
    """Potvrzené nahrazení (bez commitu): nová vzpomínka s `supersedes_id`, stará `superseded`.

    Volá se jen z potvrzené pending akce (mutation_service) – stale check dělá volající. Nová vzpomínka převezme
    oblast, kategorii, důležitost, druh a platnost staré, pokud nejsou zadané jinak."""
    from domain_events import ActivityProjection, append_domain_event
    from activity_service import log_activity

    if status_of(old) in MEMORY_INVALID_STATUSES or not old.active:
        raise MemoryError("Nahradit jde jen platnou vzpomínku.")
    now = utc_now()
    new = Memory(
        area=area or old.area, category=category or old.category, content=content,
        importance=max(1, min(10, int(importance if importance is not None else (old.importance or 5)))),
        active=True, kind=old.kind or "fact", expires_at=old.expires_at, supersedes_id=old.id,
        status="confirmed", source="chat" if user_context != "manual" else "manual", source_at=now,
    )
    db.add(new)
    db.flush()
    log_activity(
        db, "memory", "create", f"Poznámka přidána do paměti: {_preview(content, 60)}",
        entity_type="Memory", entity_id=new.id,
        delta={"content": {"old": None, "new": content}, "supersedes_id": {"old": None, "new": old.id}},
        user_context=user_context,
    )
    previous = status_of(old)
    old.status = "superseded"
    append_domain_event(
        db, event_type="system.memory.superseded", aggregate_type="memory", aggregate_id=old.id,
        payload={"memory_id": old.id, "superseded_by_id": new.id, "previous_status": previous},
        activity=ActivityProjection(
            "memory", "update", f"Vzpomínka nahrazena: {_preview(old.content)}", entity_type="Memory",
            entity_id=old.id, delta={"status": {"old": previous, "new": "superseded"},
                                     "superseded_by_id": {"old": None, "new": new.id}},
            user_context=user_context),
    )
    return new


def public_dicts(db, items: list[Memory]) -> list[dict]:
    """Tvar pro GET /memories: stav, zdroj a odkazy na nahrazenou / nahrazující vzpomínku (MRK-111)."""
    ids = [m.id for m in items]
    linked_ids = {m.supersedes_id for m in items if m.supersedes_id}
    successors: dict[int, Memory] = {}
    if ids:
        for row in db.query(Memory).filter(Memory.supersedes_id.in_(ids)).order_by(Memory.id).all():
            successors.setdefault(row.supersedes_id, row)
    predecessors = {m.id: m for m in db.query(Memory).filter(Memory.id.in_(linked_ids)).all()} if linked_ids else {}

    def link(m: Memory | None):
        return {"id": m.id, "content": _preview(m.content, 80)} if m is not None else None

    return [
        {
            "id": it.id,
            "area": it.area,
            "category": it.category,
            "content": it.content,
            "importance": it.importance,
            "active": it.active,
            "kind": it.kind or "fact",
            "expires_at": it.expires_at.isoformat() if it.expires_at else None,
            "status": status_of(it),
            "source": it.source,
            "source_at": it.source_at.isoformat() if it.source_at else None,
            "supersedes": link(predecessors.get(it.supersedes_id)) if it.supersedes_id else None,
            "superseded_by": link(successors.get(it.id)),
            "created_at": it.created_at.isoformat() if it.created_at else None,
            "updated_at": it.updated_at.isoformat() if it.updated_at else None,
        }
        for it in items
    ]
