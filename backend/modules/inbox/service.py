"""Doménová logika Inboxu (MRK-235) – jediná cesta zápisu pro REST, Rychlé přidání i potvrzenou akci AI.

- Uložení (`capture`) bez klasifikace a bez AI. `client_key` = idempotence: opakované odeslání (dvojklik, retry,
  sdílení z telefonu) vrátí tutéž položku, nezaloží druhou.
- Převod na úkol / připomínku dělá kořenový most `inbox_conversions` (modul nesmí importovat jiný modul):
  výsledný záznam vznikne a položka se označí `processed` s odkazem na něj VE STEJNÉ transakci (`mark_processed`).
  Zpracovanou položku nejde převést znovu (409) → opakovaný pokus nevytvoří duplicitu. Položka zůstává dohledatelná.
- Ručně vyřízeno (`mark_processed` bez výsledku), archivace a vrácení mezi nezpracované jsou fakta `inbox.item.*`.
- Stale check: `expected_updated_at` (verze `updated_at`) – změněná položka → 409.

Commit dělá volající. Žádné AI ani Finance.
"""
from __future__ import annotations

import re
from datetime import datetime

from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from modules.inbox.models import InboxItem
from statuses import INBOX_ARCHIVED, INBOX_NEW, INBOX_PROCESSED
from time_utils import utc_now

AREA = "inbox"
ENTITY = "inbox_item"
MAX_TEXT = 2000
MAX_KEY = 64
SOURCES = ("manual", "quick_add", "share")
VIEWS = (INBOX_NEW, INBOX_PROCESSED, INBOX_ARCHIVED)
RESULT_TYPES = ("personal_task", "reminder")
EVENTS = ("inbox.item.processed", "inbox.item.archived", "inbox.item.restored")
_URL_RE = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{8,64}$")


class InboxError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- čisté pomocníky ----------


def clean_text(value) -> str:
    text = str(value or "").replace("\r\n", "\n").strip()
    if len(text) < 2:
        raise InboxError(422, "Napiš aspoň pár znaků.")
    if len(text) > MAX_TEXT:
        raise InboxError(422, "Text je moc dlouhý (nejvýš 2000 znaků).")
    return text


def first_url(text: str) -> str | None:
    m = _URL_RE.search(text or "")
    return m.group(0).rstrip(".,;:)!?")[:1000] if m else None


def title_of(text: str, limit: int = 200) -> str:
    """Název pro převod: první řádek bez nadbytečných mezer, zkrácený (odkaz zůstává v poznámce)."""
    line = " ".join((text or "").strip().splitlines()[0].split()) if (text or "").strip() else ""
    return line if len(line) <= limit else line[: limit - 1].rstrip() + "…"


def stamp(item: InboxItem) -> str:
    return (item.updated_at or item.created_at).isoformat()


def item_dict(item: InboxItem, result: dict | None = None) -> dict:
    return {
        "id": item.id, "text": item.text, "url": item.url, "source": item.source, "status": item.status,
        "result_type": item.result_type, "result_id": item.result_id, "result": result,
        "created_at": item.created_at.isoformat() + "Z", "processed_at": item.processed_at.isoformat() + "Z"
        if item.processed_at else None, "version": stamp(item),
    }


# ---------- čtení ----------


def get_item(db: Session, item_id: int) -> InboxItem:
    item = db.get(InboxItem, item_id)
    if item is None:
        raise InboxError(404, "Položka Inboxu neexistuje.")
    return item


def counts(db: Session) -> dict:
    out = {v: 0 for v in VIEWS}
    for (status,) in db.query(InboxItem.status).all():
        out[status] = out.get(status, 0) + 1
    return out


def items_in(db: Session, view: str, limit: int = 200) -> list[InboxItem]:
    if view not in VIEWS:
        raise InboxError(422, "Neznámý filtr.")
    q = db.query(InboxItem).filter(InboxItem.status == view)
    order = InboxItem.id.asc() if view == INBOX_NEW else InboxItem.updated_at.desc()
    return q.order_by(order, InboxItem.id.desc()).limit(limit).all()


def new_items(db: Session, limit: int = 50) -> list[InboxItem]:
    return items_in(db, INBOX_NEW, limit)


# ---------- zápis ----------


def _check(item: InboxItem, expected: str | None) -> None:
    if expected and expected != stamp(item):
        raise InboxError(409, "Položka se mezitím změnila – načti ji znovu.")


def capture(db: Session, text, *, source: str = "manual", client_key: str | None = None,
            user_context: str | None = "manual", now: datetime | None = None) -> tuple[InboxItem, bool]:
    """Uloží položku (bez klasifikace). Vrací (položka, nově_založena). Stejný `client_key` = tatáž položka."""
    if source not in SOURCES:
        raise InboxError(422, "Neznámý zdroj.")
    key = (client_key or "").strip() or None
    if key is not None and not _KEY_RE.match(key):
        raise InboxError(422, "Neplatný klíč požadavku.")
    if key is not None:
        existing = db.query(InboxItem).filter(InboxItem.client_key == key).first()
        if existing is not None:
            return existing, False
    body = clean_text(text)
    now = now or utc_now()
    item = InboxItem(text=body, url=first_url(body), source=source, status=INBOX_NEW, client_key=key,
                     created_at=now, updated_at=now)
    db.add(item)
    db.flush()
    log_activity(db, AREA, "create", f"Do Inboxu: {title_of(body, 80)}", entity_type=ENTITY, entity_id=item.id,
                 delta={"source": {"old": None, "new": source}}, user_context=user_context)
    return item, True


def _event(db: Session, item: InboxItem, action: str, summary: str, *, user_context, payload: dict | None = None):
    append_domain_event(
        db, event_type=f"inbox.item.{action}", aggregate_type="inbox_item", aggregate_id=item.id,
        payload={"item_id": item.id, **(payload or {})},
        activity=ActivityProjection(AREA, {"processed": "process", "archived": "archive", "restored": "restore"}[action],
                                    summary, entity_type=ENTITY, entity_id=item.id, user_context=user_context),
    )


def require_new(db: Session, item_id: int, expected_updated_at: str | None = None) -> InboxItem:
    """Položka k převodu: existuje, verze sedí a je pořád nezpracovaná (jinak 409 – žádná duplicita)."""
    item = get_item(db, item_id)
    _check(item, expected_updated_at)
    if item.status == INBOX_PROCESSED:
        raise InboxError(409, "Položka už je zpracovaná.")
    if item.status == INBOX_ARCHIVED:
        raise InboxError(409, "Položka je archivovaná – nejdřív ji vrať mezi nezpracované.")
    _claim(db, item, INBOX_NEW, INBOX_PROCESSED)
    return item


def _claim(db: Session, item: InboxItem, from_status: str, to_status: str) -> None:
    """Podmíněná rezervace v DB (stav + verze z načtení) PŘED vytvořením výsledku. Kontrola nad ORM objektem
    nestačí: dvě okna se stejnou verzí by obě vytvořila úkol. Prohraný souběh = 409, nic nevznikne. Při chybě
    převodu se rezervace vrátí rollbackem celé transakce (commit dělá volající)."""
    claimed = (db.query(InboxItem)
               .filter(InboxItem.id == item.id, InboxItem.status == from_status, InboxItem.updated_at == item.updated_at)
               .update({InboxItem.status: to_status}, synchronize_session=False))
    if claimed != 1:
        raise InboxError(409, "Položku mezitím změnilo jiné okno – načti ji znovu.")


def mark_processed(db: Session, item: InboxItem, *, result_type: str | None = None, result_id: int | None = None,
                   user_context: str | None = "manual", now: datetime | None = None) -> InboxItem:
    """Označí (už ověřenou `require_new`) položku jako zpracovanou – v transakci volajícího, spolu s výsledkem."""
    if result_type is not None and result_type not in RESULT_TYPES:
        raise InboxError(422, "Neznámý typ výsledku.")
    now = now or utc_now()
    item.status, item.processed_at, item.updated_at = INBOX_PROCESSED, now, now
    item.result_type, item.result_id = result_type, result_id
    db.flush()
    label = {"personal_task": "na úkol", "reminder": "na připomínku"}.get(result_type or "", "ručně vyřízeno")
    _event(db, item, "processed", f"Inbox zpracován ({label}): {title_of(item.text, 80)}", user_context=user_context,
           payload={"result_type": result_type, "result_id": result_id})
    return item


def mark_done(db: Session, item_id: int, *, expected_updated_at: str | None = None,
              user_context: str | None = "manual", now: datetime | None = None) -> InboxItem:
    """Ručně vyřízeno – bez výsledného záznamu (třeba po zařazení přes Rychlé přidání nebo když už není potřeba)."""
    return mark_processed(db, require_new(db, item_id, expected_updated_at), user_context=user_context, now=now)


def set_archived(db: Session, item_id: int, archived: bool, *, expected_updated_at: str | None = None,
                 user_context: str | None = "manual", now: datetime | None = None) -> InboxItem:
    """Archivace nezpracované položky / vrácení archivované mezi nezpracované. Zpracovaná zůstává zpracovaná."""
    item = get_item(db, item_id)
    _check(item, expected_updated_at)
    if archived and item.status != INBOX_NEW:
        raise InboxError(409, "Archivovat jde jen nezpracovanou položku.")
    if not archived and item.status != INBOX_ARCHIVED:
        raise InboxError(409, "Položka není archivovaná.")
    _claim(db, item, item.status, INBOX_ARCHIVED if archived else INBOX_NEW)
    now = now or utc_now()
    item.status = INBOX_ARCHIVED if archived else INBOX_NEW
    item.archived_at = now if archived else None
    item.updated_at = now
    db.flush()
    _event(db, item, "archived" if archived else "restored",
           f"{'Archivováno' if archived else 'Vráceno'} z Inboxu: {title_of(item.text, 80)}", user_context=user_context)
    return item
