"""Finance import REST (MRK-62). Inherits app auth and the Finance module gate (`/finance` prefix).

The statement is the raw request body (no multipart, no filename), streamed with a hard cap into a temporary file
outside MEDIA_DIR. Responses and errors carry counts, row numbers and allowlisted codes only – never row values.

MRK-64 (import UI): `GET /finance/imports/limits` (size cap and formats shown before upload) and a minimal
`/finance/accounts` (list + quick create, so the import has an account to land in).

MRK-65: account edit/archive, `/finance/categories`, `/finance/rules` and `/finance/ledger` (transactions page:
filters, keyset paging, detail with the category origin, manual category override). User errors are a Czech
`detail` string without statement values.
"""
from datetime import date

from fastapi import APIRouter, Body, HTTPException, Query, Request
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

import database
from modules.finance import ledger, overview, rules, service
from modules.finance.importing import core, storage
from modules.finance.importing.adapters import REGISTRY
from modules.finance.importing.rows import ImportFailure

# lidský název formátu pro náhled importu (id adaptéru → text); neznámé id ukáže UI jako „neznámý formát“
FORMAT_LABELS = {"mbank_gpc": "mBank – GPC (ABO)"}

STATEMENT_MEDIA_TYPES = frozenset({"text/csv", "text/plain", "application/csv", "application/vnd.ms-excel",
                                   "application/octet-stream"})

router = APIRouter(prefix="/finance/imports", tags=["finance"])


def _run(fn):
    db = database.SessionLocal()
    try:
        return fn(db)
    except ImportFailure as failure:
        db.rollback()
        raise HTTPException(status_code=failure.status, detail={"category": failure.code}) from None
    except Exception:
        db.rollback()
        raise HTTPException(status_code=500, detail={"category": "import_operation_failed"}) from None
    finally:
        db.close()


@router.get("")
def imports_list():
    return _run(core.list_imports)


@router.get("/limits")
def imports_limits():
    """Co UI ukáže před nahráním: strop velikosti a podporované formáty (registrované adaptéry)."""
    return {"max_bytes": storage.max_upload_bytes(),
            "formats": [{"id": a.id, "version": a.version, "label": FORMAT_LABELS.get(a.id, a.id)}
                        for a in REGISTRY.all()]}


@router.post("/preview")
async def imports_preview(request: Request, account_id: int = Query(ge=1)):
    """Nahrání výpisu + dry run. Nic se nezapíše do transakcí; vrací preview_token pro commit (platí 30 min)."""
    media_type = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if media_type not in STATEMENT_MEDIA_TYPES:
        raise HTTPException(status_code=415, detail={"category": "unsupported_media_type"})
    limit = storage.max_upload_bytes()
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail={"category": "file_too_large"})
    upload = storage.new_upload_path()
    try:
        size = 0
        with open(upload, "wb") as fh:
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    raise HTTPException(status_code=413, detail={"category": "file_too_large"})
                fh.write(chunk)
        if size == 0:
            raise HTTPException(status_code=400, detail={"category": "file_empty"})
        return await run_in_threadpool(_run, lambda db: core.preview_import(db, account_id=account_id, upload=upload))
    finally:
        storage.discard(upload)  # po úspěchu už je přesunutý pod id importu; jinak ho tady smažeme


@router.post("/{token}/commit")
def imports_commit(token: str, skip_invalid: bool = False):
    return _run(lambda db: core.commit_import(db, token, skip_invalid=skip_invalid))


@router.post("/{token}/cancel")
def imports_cancel(token: str):
    return _run(lambda db: core.cancel_import(db, token))


# ---------- účty (MRK-64: seznam + rychlé založení pro import; MRK-65: úprava a archivace) ----------

accounts_router = APIRouter(prefix="/finance/accounts", tags=["finance"])


class AccountCreate(BaseModel):
    name: str
    institution: str | None = None
    kind: str = "current"
    currency: str = "CZK"
    identifier: str | None = None  # číslo účtu → uloží se jen maska + otisk


class AccountUpdate(BaseModel):
    name: str | None = None
    institution: str | None = None
    kind: str | None = None


def _service(fn):
    """Zápis přes službu: commit jen po úspěchu (data + Aktivita + událost v jedné transakci)."""
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.FinanceError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message) from None
    finally:
        db.close()


def _read(fn):
    db = database.SessionLocal()
    try:
        return fn(db)
    except service.FinanceError as err:
        raise HTTPException(status_code=err.status, detail=err.message) from None
    finally:
        db.close()


@accounts_router.get("")
def accounts_list(include_archived: bool = False):
    db = database.SessionLocal()
    try:
        return service.list_accounts(db, include_archived=include_archived)
    finally:
        db.close()


@accounts_router.post("")
def accounts_create(body: AccountCreate):
    return _service(lambda db: service.account_dict(service.create_account(
        db, name=body.name, institution=body.institution, kind=body.kind, currency=body.currency,
        identifier=body.identifier)))


@accounts_router.patch("/{account_id}")
def accounts_update(account_id: int, body: AccountUpdate):
    return _service(lambda db: service.account_dict(service.update_account(
        db, account_id, name=body.name, institution=body.institution, kind=body.kind)))


@accounts_router.post("/{account_id}/archive")
def accounts_archive(account_id: int):
    return _service(lambda db: service.account_dict(service.archive_account(db, account_id)))


# ---------- kategorie (MRK-65) ----------

categories_router = APIRouter(prefix="/finance/categories", tags=["finance"])


class CategoryCreate(BaseModel):
    name: str
    kind: str
    parent_id: int | None = None


class CategoryUpdate(BaseModel):
    name: str


@categories_router.get("")
def categories_list(include_archived: bool = False):
    return _read(lambda db: service.list_categories(db, include_archived=include_archived))


@categories_router.post("")
def categories_create(body: CategoryCreate):
    return _service(lambda db: service.category_dict(service.create_category(
        db, name=body.name, kind=body.kind, parent_id=body.parent_id)))


@categories_router.patch("/{category_id}")
def categories_rename(category_id: int, body: CategoryUpdate):
    return _service(lambda db: service.category_dict(service.rename_category(db, category_id, body.name)))


@categories_router.post("/{category_id}/archive")
def categories_archive(category_id: int):
    return _service(lambda db: service.category_dict(service.archive_category(db, category_id)))


# ---------- pravidla (MRK-65) ----------

rules_router = APIRouter(prefix="/finance/rules", tags=["finance"])

_RULE_FIELDS = ("rule_type", "pattern", "description", "priority", "direction", "amount_min_minor",
                "amount_max_minor", "account_id", "category_id", "active")


def _rule_body(body: dict) -> dict:
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="Neplatná data pravidla.")
    return {k: body[k] for k in _RULE_FIELDS if k in body}


@rules_router.get("")
def rules_list(include_archived: bool = False):
    return _read(lambda db: rules.list_rules(db, include_archived=include_archived))


@rules_router.post("")
def rules_create(body: dict = Body(default_factory=dict)):
    data = _rule_body(body)
    return _service(lambda db: rules.rule_dict(rules.create_rule(db, data)))


@rules_router.patch("/{rule_id}")
def rules_update(rule_id: int, body: dict = Body(default_factory=dict)):
    data = _rule_body(body)
    return _service(lambda db: rules.rule_dict(rules.update_rule(db, rule_id, data)))


@rules_router.post("/{rule_id}/archive")
def rules_archive(rule_id: int):
    return _service(lambda db: rules.rule_dict(rules.archive_rule(db, rule_id)))


# ---------- transakce (MRK-65: stránka /finance/transactions) ----------

ledger_router = APIRouter(prefix="/finance/ledger", tags=["finance"])


class CategoryOverride(BaseModel):
    category_id: int | None = None  # None = zrušit ruční volbu


@ledger_router.get("")
def ledger_list(account_id: int | None = None, date_from: date | None = None, date_to: date | None = None,
                category_id: int | None = None, direction: str | None = None, review: str | None = None,
                import_id: int | None = None, q: str | None = Query(default=None, max_length=200),
                show_voided: bool = False, cursor: str | None = Query(default=None, max_length=200),
                limit: int = Query(default=ledger.PAGE_DEFAULT, ge=1, le=ledger.PAGE_MAX)):
    return _read(lambda db: ledger.list_ledger(
        db, account_id=account_id, date_from=date_from, date_to=date_to, category_id=category_id,
        direction=direction, review=review, import_id=import_id, q=q, show_voided=show_voided, cursor=cursor,
        limit=limit))


@ledger_router.get("/{tx_id}")
def ledger_get(tx_id: int):
    return _read(lambda db: ledger.ledger_detail(db, tx_id))


@ledger_router.put("/{tx_id}/category")
def ledger_set_category(tx_id: int, body: CategoryOverride):
    def run(db):
        ledger.set_category(db, tx_id, body.category_id)
        return ledger.ledger_detail(db, tx_id)
    return _service(run)


# ---------- měsíční přehled (MRK-66) ----------

overview_router = APIRouter(prefix="/finance/overview", tags=["finance"])


@overview_router.get("")
def overview_get(month: str | None = Query(default=None, max_length=7)):
    return _read(lambda db: overview.month_overview(db, overview.parse_month(month)))


@overview_router.get("/period")
def overview_period(year: str | None = Query(default=None, max_length=4),
                    date_from: str | None = Query(default=None, alias="from", max_length=10),
                    date_to: str | None = Query(default=None, alias="to", max_length=10)):
    """MRK-270: rok nebo vlastní období (od–do včetně), jen Finance UI – nikdy AI ani drak."""
    def run(db):
        start, last, kind = overview.parse_period(year, date_from, date_to)
        return overview.period_overview(db, start, last, kind)
    return _read(run)
