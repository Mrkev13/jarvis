"""Doménová logika 3D tisku (MRK-252) – jediná cesta zápisu pro REST.

- Model / projekt: název, zdrojový odkaz (jen http/https), výchozí materiál, poznámka, stav (nápad / připraveno /
  vytištěno) a volitelný soubor modelu (`storage`). Nic se nemaže – archivace (`archived_at`).
- Pokus o tisk: den (Praha), materiál, počet kusů, odhad a skutečná doba, stav a výsledek. Dokončení pokusu
  (úspěch / nezdar / zrušeno) je fakt `printing.attempt.finished` (Aktivita je jeho projekce); úspěch udělá z modelu
  „vytištěno" ve stejné transakci. Ostatní zápisy jdou do Aktivity přímo.
- Ruční náklad pokusu (`cost_czk`) je jen lokální údaj: nejde do Aktivity, událostí, hledání ani AI (MRK-60).
- Stale check: úprava modelu i pokusu může poslat `expected_updated_at`; když se mezitím změnil → 409.

Commit dělá volající (router). Žádné AI, žádné řízení tiskárny.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, InvalidOperation
from urllib.parse import urlparse

from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from modules.printing import storage
from modules.printing.models import Print3dModel, PrintAttempt
from statuses import (
    PRINT_ATTEMPT_FINISHED, PRINT_ATTEMPT_PLANNED, PRINT_ATTEMPT_STATUSES, PRINT_ATTEMPT_SUCCESS, PRINT_MODEL_IDEA,
    PRINT_MODEL_PRINTED, PRINT_MODEL_STATUSES,
)
from text_utils import fold_text
from time_utils import today_local, utc_now

AREA = "printing"
MODEL_ENTITY = "print_model"
ATTEMPT_ENTITY = "print_attempt"
EVENTS = ("printing.attempt.finished",)
MAX_NAME = 200
MAX_URL = 500
MAX_MATERIAL = 40
MAX_NOTE = 2000
MAX_QUANTITY = 1000
MAX_MINUTES = 60 * 24 * 14  # dva týdny
MAX_COST = Decimal("1000000")
MODEL_STATUS_LABELS = {"idea": "nápad", "ready": "připraveno k tisku", "printed": "vytištěno"}
ATTEMPT_STATUS_LABELS = {"planned": "naplánováno", "printing": "tiskne se", "success": "povedlo se",
                         "failed": "nepovedlo se", "cancelled": "zrušeno"}
VIEWS = ("active", "archived")
MODEL_FIELDS = ("name", "source_url", "material", "note", "status")
ATTEMPT_FIELDS = ("printed_on", "material", "quantity", "estimated_minutes", "actual_minutes", "status", "result_note")


class PrintError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- čisté pomocníky ----------


def stamp(row) -> str:
    """Verze řádku pro stale check (ISO `updated_at`)."""
    return (row.updated_at or row.created_at).isoformat()


def minutes_label(minutes: int | None) -> str | None:
    """90 → „1 h 30 min", 45 → „45 min"."""
    if not minutes:
        return None
    h, m = divmod(int(minutes), 60)
    if not h:
        return f"{m} min"
    return f"{h} h" if not m else f"{h} h {m} min"


def _cost_out(value) -> str | None:
    return None if value is None else f"{Decimal(value):.2f}"


def attempt_dict(a: PrintAttempt) -> dict:
    return {
        "id": a.id, "model_id": a.model_id, "printed_on": a.printed_on.isoformat(), "material": a.material,
        "quantity": a.quantity, "estimated_minutes": a.estimated_minutes, "actual_minutes": a.actual_minutes,
        "estimated_label": minutes_label(a.estimated_minutes), "actual_label": minutes_label(a.actual_minutes),
        "status": a.status, "status_label": ATTEMPT_STATUS_LABELS[a.status],
        "finished": a.status in PRINT_ATTEMPT_FINISHED, "result_note": a.result_note,
        "cost_czk": _cost_out(a.cost_czk), "version": stamp(a),
    }


def summary_of(attempts: list[PrintAttempt]) -> dict:
    """Souhrn historie pokusů jednoho modelu – počty, úspěšnost, čas a náklad (jen ruční údaje)."""
    finished = [a for a in attempts if a.status in PRINT_ATTEMPT_FINISHED and a.status != "cancelled"]
    success = [a for a in finished if a.status == PRINT_ATTEMPT_SUCCESS]
    costs = [Decimal(a.cost_czk) for a in attempts if a.cost_czk is not None]
    last = max(attempts, key=lambda a: (a.printed_on, a.id)) if attempts else None
    return {
        "attempts": len(attempts), "success": len(success), "failed": len(finished) - len(success),
        "success_pct": round(100 * len(success) / len(finished)) if finished else None,
        "printed_pieces": sum(a.quantity for a in success),
        "actual_minutes": sum(a.actual_minutes or 0 for a in attempts) or None,
        "cost_czk": _cost_out(sum(costs, Decimal(0))) if costs else None,
        "last_on": last.printed_on.isoformat() if last else None,
        "last_status": last.status if last else None,
    }


def model_dict(m: Print3dModel, attempts: list[PrintAttempt] | None = None) -> dict:
    attempts = attempts or []
    return {
        "id": m.id, "name": m.name, "source_url": m.source_url, "material": m.material, "note": m.note,
        "status": m.status, "status_label": MODEL_STATUS_LABELS[m.status], "archived": m.archived_at is not None,
        "file": None if not m.file_stored else {
            "name": m.file_name or f"model.{m.file_type}", "type": m.file_type, "size": m.file_size,
            "href": f"/printing/models/{m.id}/file",
        },
        "summary": summary_of(attempts), "version": stamp(m),
    }


# ---------- validace ----------


def _text(value, limit: int, label: str, *, required: bool = False, multiline: bool = False) -> str | None:
    text = str(value or "").strip() if multiline else " ".join(str(value or "").split())
    if not text:
        if required:
            raise PrintError(422, f"{label} je povinný.")
        return None
    if len(text) > limit:
        raise PrintError(422, f"{label} může mít nejvýš {limit} znaků.")
    return text


def _url(value) -> str | None:
    url = str(value or "").strip()
    if not url:
        return None
    if len(url) > MAX_URL:
        raise PrintError(422, f"Odkaz může mít nejvýš {MAX_URL} znaků.")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or any(ch.isspace() for ch in url):
        raise PrintError(422, "Odkaz musí začínat http:// nebo https://.")
    return url


def _choice(value, allowed: tuple, label: str, default: str) -> str:
    value = value or default
    if value not in allowed:
        raise PrintError(422, f"Neznámý {label}.")
    return value


def _int(value, label: str, *, minimum: int = 1, maximum: int, required: bool = False) -> int | None:
    if value in (None, ""):
        if required:
            raise PrintError(422, f"{label} je povinný údaj.")
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise PrintError(422, f"{label} musí být celé číslo.") from None
    if number < minimum or number > maximum:
        raise PrintError(422, f"{label} musí být mezi {minimum} a {maximum}.")
    return number


def _cost(value) -> Decimal | None:
    if value in (None, ""):
        return None
    try:
        amount = Decimal(str(value).replace(",", ".").replace(" ", ""))
    except InvalidOperation:
        raise PrintError(422, "Náklad musí být číslo.") from None
    if not amount.is_finite() or amount < 0 or amount >= MAX_COST:
        raise PrintError(422, "Náklad musí být nezáporné číslo.")
    return amount.quantize(Decimal("0.01"))


def _day(value) -> date:
    if value in (None, ""):
        return today_local()
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise PrintError(422, "Datum musí být ve tvaru RRRR-MM-DD.") from None


@dataclass(frozen=True)
class ModelValues:
    name: str
    source_url: str | None
    material: str | None
    note: str | None
    status: str


@dataclass(frozen=True)
class AttemptValues:
    printed_on: date
    material: str | None
    quantity: int
    estimated_minutes: int | None
    actual_minutes: int | None
    status: str
    result_note: str | None
    cost_czk: Decimal | None


def clean_model(*, name, source_url=None, material=None, note=None, status=None) -> ModelValues:
    return ModelValues(
        name=_text(name, MAX_NAME, "Název", required=True), source_url=_url(source_url),
        material=_text(material, MAX_MATERIAL, "Materiál"), note=_text(note, MAX_NOTE, "Poznámka", multiline=True),
        status=_choice(status, PRINT_MODEL_STATUSES, "stav modelu", PRINT_MODEL_IDEA),
    )


def clean_attempt(*, printed_on=None, material=None, quantity=None, estimated_minutes=None, actual_minutes=None,
                  status=None, result_note=None, cost_czk=None) -> AttemptValues:
    return AttemptValues(
        printed_on=_day(printed_on), material=_text(material, MAX_MATERIAL, "Materiál"),
        quantity=_int(quantity if quantity not in (None, "") else 1, "Počet kusů", maximum=MAX_QUANTITY),
        estimated_minutes=_int(estimated_minutes, "Odhad doby", maximum=MAX_MINUTES),
        actual_minutes=_int(actual_minutes, "Skutečná doba", maximum=MAX_MINUTES),
        status=_choice(status, PRINT_ATTEMPT_STATUSES, "stav pokusu", PRINT_ATTEMPT_PLANNED),
        result_note=_text(result_note, MAX_NOTE, "Výsledek", multiline=True), cost_czk=_cost(cost_czk),
    )


def _check_version(row, expected: str | None, what: str) -> None:
    if expected and expected != stamp(row):
        raise PrintError(409, f"{what} se mezitím změnil – načti ho znovu.")


def _delta(old: dict, new: dict) -> dict:
    return {k: {"old": old[k], "new": new[k]} for k in new if old.get(k) != new[k]}


def _model_values(m: Print3dModel) -> dict:
    return {k: getattr(m, k) for k in MODEL_FIELDS}


def _attempt_values(a: PrintAttempt) -> dict:
    # bez nákladu: Aktivita (a cokoli, co ji čte) částky nedostane
    return {k: (getattr(a, k).isoformat() if k == "printed_on" else getattr(a, k)) for k in ATTEMPT_FIELDS}


# ---------- čtení ----------


def get_model(db: Session, model_id: int) -> Print3dModel:
    m = db.get(Print3dModel, model_id)
    if m is None:
        raise PrintError(404, "Model neexistuje.")
    return m


def attempts_of(db: Session, model_ids) -> dict[int, list[PrintAttempt]]:
    ids = list(model_ids)
    out: dict[int, list[PrintAttempt]] = {i: [] for i in ids}
    if not ids:
        return out
    rows = (db.query(PrintAttempt).filter(PrintAttempt.model_id.in_(ids))
            .order_by(PrintAttempt.printed_on.desc(), PrintAttempt.id.desc()).all())
    for a in rows:
        out[a.model_id].append(a)
    return out


def matches(m: Print3dModel, *, status: str | None, material: str | None, q: str | None, has_file: bool | None) -> bool:
    """Filtr seznamu (čistá funkce): stav, materiál (bez diakritiky a velikosti písmen), text a soubor."""
    if status and m.status != status:
        return False
    if material and fold_text(m.material or "") != fold_text(material):
        return False
    if has_file is not None and bool(m.file_stored) != has_file:
        return False
    if q:
        hay = fold_text(" ".join(filter(None, (m.name, m.material, m.note, m.source_url, m.file_name))))
        if not all(word in hay for word in fold_text(q).split()):
            return False
    return True


def list_models(db: Session, *, view: str = "active", status: str | None = None, material: str | None = None,
                q: str | None = None, has_file: bool | None = None) -> dict:
    if view not in VIEWS:
        raise PrintError(422, "Neznámý pohled.")
    if status and status not in PRINT_MODEL_STATUSES:
        raise PrintError(422, "Neznámý stav modelu.")
    rows = db.query(Print3dModel).order_by(Print3dModel.updated_at.desc(), Print3dModel.id.desc()).all()
    in_view = [m for m in rows if (m.archived_at is not None) == (view == "archived")]
    picked = [m for m in in_view if matches(m, status=status, material=material, q=q, has_file=has_file)]
    attempts = attempts_of(db, [m.id for m in picked])
    seen: dict[str, str] = {}
    for m in sorted(rows, key=lambda r: r.id):  # první zapsaný tvar vyhrává („PLA" i „pla" = jeden materiál)
        if m.material:
            seen.setdefault(fold_text(m.material), m.material)
    materials = sorted(seen.values(), key=fold_text)
    counts = {"active": sum(1 for m in rows if m.archived_at is None),
              "archived": sum(1 for m in rows if m.archived_at is not None)}
    counts.update({s: sum(1 for m in in_view if m.status == s) for s in PRINT_MODEL_STATUSES})
    return {"view": view, "models": [model_dict(m, attempts[m.id]) for m in picked], "counts": counts,
            "materials": materials, "statuses": [{"key": k, "label": v} for k, v in MODEL_STATUS_LABELS.items()],
            "attempt_statuses": [{"key": k, "label": v} for k, v in ATTEMPT_STATUS_LABELS.items()],
            "max_file_mb": storage.MAX_BYTES // (1024 * 1024)}


def model_detail(db: Session, model_id: int) -> dict:
    m = get_model(db, model_id)
    attempts = attempts_of(db, [m.id])[m.id]
    return {**model_dict(m, attempts), "attempts": [attempt_dict(a) for a in attempts]}


# ---------- zápis: model ----------


def create_model(db: Session, values: ModelValues, *, user_context: str | None = "manual") -> Print3dModel:
    m = Print3dModel(**values.__dict__)
    db.add(m)
    db.flush()
    log_activity(db, AREA, "create", f"Nový 3D model: {m.name}", entity_type=MODEL_ENTITY, entity_id=m.id,
                 user_context=user_context)
    return m


def update_model(db: Session, model_id: int, values: ModelValues, *, expected_updated_at: str | None = None,
                 user_context: str | None = "manual") -> Print3dModel:
    m = get_model(db, model_id)
    _check_version(m, expected_updated_at, "Model")
    old = _model_values(m)
    for k, v in values.__dict__.items():
        setattr(m, k, v)
    delta = _delta(old, _model_values(m))
    if delta:
        m.updated_at = utc_now()
        # souhrn je pro všechny úpravy modelu stejný → vlastní klíč, jinak by výchozí dedupe zahodil další úpravu
        log_activity(db, AREA, "update", f"Upraven 3D model: {m.name}", entity_type=MODEL_ENTITY, entity_id=m.id,
                     delta=delta, user_context=user_context, dedupe_key=f"printing:model:{m.id}:update:{uuid.uuid4().hex}")
    return m


def set_archived(db: Session, model_id: int, archived: bool, *, expected_updated_at: str | None = None) -> Print3dModel:
    m = get_model(db, model_id)
    _check_version(m, expected_updated_at, "Model")
    if (m.archived_at is not None) == archived:
        raise PrintError(409, "Model už je v archivu." if archived else "Model není v archivu.")
    now = utc_now()
    m.archived_at = now if archived else None
    m.updated_at = now
    log_activity(db, AREA, "archive" if archived else "restore",
                 f"{'Archivován' if archived else 'Obnoven'} 3D model: {m.name}", entity_type=MODEL_ENTITY,
                 entity_id=m.id, dedupe_key=f"printing:model:{m.id}:{'archive' if archived else 'restore'}:{uuid.uuid4().hex}")
    return m


def attach_file(db: Session, model_id: int, data: bytes, filename: str | None) -> tuple[Print3dModel, str, str | None]:
    """Ověří a uloží soubor modelu. Vrací (model, nový uložený název, starý uložený název). Volající po commitu smaže
    starý soubor, při chybě commitu nový (žádný osiřelý soubor, žádná ztráta starého při chybě)."""
    m = get_model(db, model_id)
    try:
        kind = storage.validate(data, filename)
    except storage.FileError as err:
        raise PrintError(err.status, str(err)) from None
    stored = storage.save(data, kind)
    old = m.file_stored
    try:
        m.file_stored, m.file_type, m.file_size = stored, kind, len(data)
        m.file_name = storage.clean_original_name(filename) or f"model.{kind}"
        m.updated_at = utc_now()
        log_activity(db, AREA, "update", f"Soubor modelu {m.name}: {m.file_name}", entity_type=MODEL_ENTITY,
                     entity_id=m.id, delta={"file": {"old": bool(old), "new": m.file_name}},
                     dedupe_key=f"printing:file:{stored}")
    except Exception:
        storage.delete(stored)  # zápis selhal dřív, než soubor patří záznamu
        raise
    return m, stored, old


def remove_file(db: Session, model_id: int) -> tuple[Print3dModel, str]:
    m = get_model(db, model_id)
    if not m.file_stored:
        raise PrintError(409, "Model nemá soubor.")
    old = m.file_stored
    name = m.file_name
    m.file_stored = m.file_name = m.file_type = m.file_size = None
    m.updated_at = utc_now()
    log_activity(db, AREA, "update", f"Odebrán soubor modelu {m.name}: {name}", entity_type=MODEL_ENTITY,
                 entity_id=m.id, dedupe_key=f"printing:file-removed:{old}")
    return m, old


# ---------- zápis: pokusy ----------


def get_attempt(db: Session, attempt_id: int) -> PrintAttempt:
    a = db.get(PrintAttempt, attempt_id)
    if a is None:
        raise PrintError(404, "Pokus o tisk neexistuje.")
    return a


def _finished(db: Session, m: Print3dModel, a: PrintAttempt, *, previous: str | None, user_context) -> None:
    """Fakt dokončení pokusu (jen při přechodu do konečného stavu); úspěch udělá model „vytištěný"."""
    label = ATTEMPT_STATUS_LABELS[a.status]
    append_domain_event(
        db, event_type="printing.attempt.finished", aggregate_type=ATTEMPT_ENTITY, aggregate_id=a.id,
        payload={"attempt_id": a.id, "model_id": m.id, "status": a.status, "previous_status": previous,
                 "printed_on": a.printed_on.isoformat(), "quantity": a.quantity},
        activity=ActivityProjection(AREA, "complete", f"3D tisk {m.name}: {label}", entity_type=ATTEMPT_ENTITY,
                                    entity_id=a.id, user_context=user_context),
    )
    if a.status == PRINT_ATTEMPT_SUCCESS and m.status != PRINT_MODEL_PRINTED:
        m.status = PRINT_MODEL_PRINTED
        m.updated_at = utc_now()


def create_attempt(db: Session, model_id: int, values: AttemptValues, *,
                   user_context: str | None = "manual") -> PrintAttempt:
    m = get_model(db, model_id)
    if m.archived_at is not None:
        raise PrintError(409, "Model je v archivu – nejdřív ho obnov.")
    a = PrintAttempt(model_id=m.id, **values.__dict__)
    if a.material is None:
        a.material = m.material
    db.add(a)
    db.flush()
    log_activity(db, AREA, "create", f"Pokus o 3D tisk: {m.name} ({a.printed_on.isoformat()})",
                 entity_type=ATTEMPT_ENTITY, entity_id=a.id, user_context=user_context)
    if a.status in PRINT_ATTEMPT_FINISHED:
        _finished(db, m, a, previous=None, user_context=user_context)
    return a


def update_attempt(db: Session, attempt_id: int, values: AttemptValues, *, expected_updated_at: str | None = None,
                   user_context: str | None = "manual") -> PrintAttempt:
    a = get_attempt(db, attempt_id)
    _check_version(a, expected_updated_at, "Pokus o tisk")
    m = get_model(db, a.model_id)
    old = _attempt_values(a)
    old_cost = a.cost_czk
    for k, v in values.__dict__.items():
        setattr(a, k, v)
    delta = _delta(old, _attempt_values(a))
    cost_changed = (Decimal(old_cost) if old_cost is not None else None) != a.cost_czk
    if delta or cost_changed:
        a.updated_at = utc_now()
        # náklad se jen označí jako změněný – částka do Aktivity nejde
        log_activity(db, AREA, "update", f"Upraven pokus o 3D tisk: {m.name}", entity_type=ATTEMPT_ENTITY,
                     entity_id=a.id, delta={**delta, **({"cost": "změněn"} if cost_changed else {})},
                     user_context=user_context, dedupe_key=f"printing:attempt:{a.id}:update:{uuid.uuid4().hex}")
    if a.status in PRINT_ATTEMPT_FINISHED and old["status"] != a.status:
        _finished(db, m, a, previous=old["status"], user_context=user_context)
    return a


def delete_attempt(db: Session, attempt_id: int, *, expected_updated_at: str | None = None) -> int:
    a = get_attempt(db, attempt_id)
    _check_version(a, expected_updated_at, "Pokus o tisk")
    m = get_model(db, a.model_id)
    log_activity(db, AREA, "delete", f"Smazán pokus o 3D tisk: {m.name} ({a.printed_on.isoformat()})",
                 entity_type=ATTEMPT_ENTITY, entity_id=a.id, delta={"deleted": _attempt_values(a)})
    model_id = a.model_id
    db.delete(a)
    return model_id

