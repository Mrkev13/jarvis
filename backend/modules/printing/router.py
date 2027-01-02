"""REST 3D tisku (MRK-252) – `/printing/*`. Auth a brána vypnutého modulu (404) platí automaticky: router se připojuje
přes `ModuleIntegrations.routers` a dědí globální dependencies aplikace."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

import database
from modules.printing import service, storage
from upload_limits import read_body_limited

router = APIRouter(prefix="/printing", tags=["printing"])


class ModelWrite(BaseModel):
    name: str
    source_url: str | None = None
    material: str | None = None
    note: str | None = None
    status: str | None = None
    expected_updated_at: str | None = None  # jen při úpravě: stale check


class AttemptWrite(BaseModel):
    printed_on: dt.date | None = None
    material: str | None = None
    quantity: int | None = None
    estimated_minutes: int | None = None
    actual_minutes: int | None = None
    status: str | None = None
    result_note: str | None = None
    cost_czk: str | float | None = None  # ruční náklad – jen lokálně
    expected_updated_at: str | None = None


class VersionBody(BaseModel):
    expected_updated_at: str | None = None


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.PrintError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


def _model_values(body: ModelWrite) -> service.ModelValues:
    return service.clean_model(name=body.name, source_url=body.source_url, material=body.material, note=body.note,
                               status=body.status)


def _attempt_values(body: AttemptWrite) -> service.AttemptValues:
    return service.clean_attempt(printed_on=body.printed_on, material=body.material, quantity=body.quantity,
                                 estimated_minutes=body.estimated_minutes, actual_minutes=body.actual_minutes,
                                 status=body.status, result_note=body.result_note, cost_czk=body.cost_czk)


def _detail(db, model_id: int) -> dict:
    db.flush()
    return {"ok": True, "model": service.model_detail(db, model_id)}


@router.get("/models")
def models_list(view: str = "active", status: str | None = None, material: str | None = None, q: str | None = None,
                has_file: bool | None = None):
    """Seznam modelů s filtrem (stav, materiál, text, se souborem) a souhrnem pokusů."""
    return _run(lambda db: service.list_models(db, view=view, status=status or None, material=material or None,
                                               q=q or None, has_file=has_file))


@router.get("/models/{model_id}")
def model_get(model_id: int):
    """Detail modelu i s historií pokusů – cíl odkazu `/printing?model={id}` z hledání."""
    return _run(lambda db: _detail(db, model_id))


@router.post("/models")
def model_create(body: ModelWrite):
    return _run(lambda db: _detail(db, service.create_model(db, _model_values(body)).id))


@router.put("/models/{model_id}")
def model_update(model_id: int, body: ModelWrite):
    return _run(lambda db: _detail(db, service.update_model(db, model_id, _model_values(body),
                                                            expected_updated_at=body.expected_updated_at).id))


@router.post("/models/{model_id}/archive")
def model_archive(model_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: _detail(db, service.set_archived(db, model_id, True, expected_updated_at=expected).id))


@router.post("/models/{model_id}/restore")
def model_restore(model_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: _detail(db, service.set_archived(db, model_id, False, expected_updated_at=expected).id))


@router.put("/models/{model_id}/file")
async def model_file_upload(model_id: int, request: Request, filename: str | None = None):
    """Soubor modelu jako surové tělo požadavku; `filename` je jen metadata. Typ podle obsahu, limit před i po
    načtení, název generuje server. Starý soubor se smaže až po úspěšném commitu, nový při chybě."""
    body = await read_body_limited(request, storage.MAX_BYTES,
                                   f"Soubor je větší než {storage.MAX_BYTES // (1024 * 1024)} MB.")
    db = database.SessionLocal()
    stored = None
    try:
        m, stored, old = service.attach_file(db, model_id, body, filename)
        db.commit()
        stored = None  # patří záznamu
        storage.delete(old)
        return _detail(db, m.id)
    except service.PrintError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        if stored:
            db.rollback()
            storage.delete(stored)
        db.close()


@router.delete("/models/{model_id}/file")
def model_file_remove(model_id: int):
    db = database.SessionLocal()
    try:
        m, old = service.remove_file(db, model_id)
        db.commit()
        storage.delete(old)
        return _detail(db, m.id)
    except service.PrintError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


@router.get("/models/{model_id}/file")
def model_file(model_id: int):
    """Jen soubor patřící existujícímu modelu (žádné cesty od klienta); vždy jako příloha, nic se nezobrazuje."""
    db = database.SessionLocal()
    try:
        m = db.get(service.Print3dModel, model_id)
        if m is None or not m.file_stored:
            raise HTTPException(status_code=404, detail="Soubor neexistuje.")
        try:
            path = storage.path_for(m.file_stored)
        except storage.FileError:
            raise HTTPException(status_code=404, detail="Soubor neexistuje.") from None
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Soubor neexistuje.")
        return FileResponse(path, media_type="application/octet-stream", filename=m.file_name or path.name,
                            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
                                     "Content-Security-Policy": "default-src 'none'"})
    finally:
        db.close()


@router.post("/models/{model_id}/attempts")
def attempt_create(model_id: int, body: AttemptWrite):
    return _run(lambda db: _detail(db, service.create_attempt(db, model_id, _attempt_values(body)).model_id))


@router.put("/attempts/{attempt_id}")
def attempt_update(attempt_id: int, body: AttemptWrite):
    return _run(lambda db: _detail(db, service.update_attempt(db, attempt_id, _attempt_values(body),
                                                              expected_updated_at=body.expected_updated_at).model_id))


@router.delete("/attempts/{attempt_id}")
def attempt_delete(attempt_id: int, expected_updated_at: str | None = None):
    return _run(lambda db: _detail(db, service.delete_attempt(db, attempt_id, expected_updated_at=expected_updated_at)))
