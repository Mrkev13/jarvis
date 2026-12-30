"""Export osobních dat po modulech – CSV (ZIP) / JSON se schématem (MRK-241, docs/data-export.md).

Není to záloha (ta je celá DB, docs/backups.md): export je čitelná kopie vybraného modulu a období pro vlastní
analýzu. Tabulky dodávají moduly (`ModuleIntegrations.exports`, gating jako ostatní příspěvky); jádro drží formát,
limity a bezpečnost:

- jen sloupce z allowlistu datasetu (žádné tokeny, PIN, hashe ani interní klíče);
- časy jako UTC ISO 8601 se `Z`, dny jako pražské kalendářní dny – obojí uvedené v hlavičce/manifestu;
- UTF-8 (CSV s BOM kvůli Excelu, CRLF), počty řádků a SHA-256 souborů v `manifest.json`;
- CSV formula injection: textová buňka začínající `= + - @` (nebo tab/CR) dostane prefix `'`;
- strop řádků a času – překročení = chyba, nikdy useknutý soubor, který by vypadal úplný;
- Finance jen samostatně (`POST /exports/finance/authorized`) po znovuzadání PINu; běžný export ji nikdy nevrátí
  (MRK-60). Export není AI nástroj a nic z něj nejde do LLM.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import time
import zipfile
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any, Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from activity_service import log_activity
from auth_service import client_ip, verify_pin_step_up
import database
from module_contracts import ExportDataset, ExportRequest
from time_utils import local_day_bounds_utc, utc_now

SCHEMA = "standa-hub.export"
SCHEMA_VERSION = 1
FORMATS = ("json", "csv")
MAX_ROWS = 50_000          # celkem za export; víc = zkrať období
MAX_SECONDS = 30.0         # doba sestavení; víc = zkrať období
MAX_PERIOD_DAYS = 3700     # ~10 let
CHECK_EVERY = 500          # po kolika řádcích kontrolovat čas
CORE_ID = "core"
CORE_LABEL = "Připomínky a paměť"
FINANCE_ID = "finance"
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
SLOW_DOWN = "Zkrať období nebo exportuj méně najednou."


class ExportError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True)
class ExportFile:
    filename: str
    media_type: str
    content: bytes
    counts: dict[str, int]


# ---------- hodnoty ----------

def format_value(value: Any) -> Any:
    """Hodnota pro JSON: datetime → UTC ISO se `Z` (naive = UTC), date → ISO den, ostatní beze změny."""
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            value = value.astimezone(timezone.utc).replace(tzinfo=None)
        return value.replace(microsecond=0).isoformat() + "Z"
    if isinstance(value, date):
        return value.isoformat()
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    return str(value)


def csv_cell(value: Any) -> str:
    """Buňka CSV. Text začínající znakem vzorce se neutralizuje prefixem `'` (OWASP CSV injection);
    čísla zůstávají čísly (záporná částka je hodnota, ne vzorec)."""
    v = format_value(value)
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v) if isinstance(v, float) else str(v)
    text = str(v)
    if text.startswith(FORMULA_PREFIXES):
        return "'" + text
    return text


# ---------- sestavení ----------

def parse_period(start: str | None, end: str | None) -> tuple[date | None, date | None]:
    try:
        d_from = date.fromisoformat(start) if start else None
        d_to = date.fromisoformat(end) if end else None
    except ValueError as exc:
        raise ExportError("invalid_period", "Období musí být ve tvaru RRRR-MM-DD.") from exc
    if d_from and d_to and d_from > d_to:
        raise ExportError("invalid_period", "Začátek období je po jeho konci.")
    if d_from and d_to and (d_to - d_from).days + 1 > MAX_PERIOD_DAYS:
        raise ExportError("period_too_long", f"Období může mít nejvýš {MAX_PERIOD_DAYS} dní.")
    return d_from, d_to


def make_request(db, d_from: date | None, d_to: date | None) -> ExportRequest:
    start_utc = local_day_bounds_utc(d_from)[0] if d_from else None
    end_utc = local_day_bounds_utc(d_to)[1] if d_to else None
    return ExportRequest(db=db, start=d_from, end=d_to, start_utc=start_utc, end_utc=end_utc)


def collect(datasets: list[ExportDataset], req: ExportRequest, *, max_rows: int | None = None,
            max_seconds: float | None = None, clock: Callable[[], float] = time.monotonic
            ) -> list[tuple[ExportDataset, list[list[Any]]]]:
    """Řádky všech datasetů jako seznamy hodnot v pořadí `columns` (jen allowlist). Strop řádků/času → ExportError."""
    max_rows = MAX_ROWS if max_rows is None else max_rows
    max_seconds = MAX_SECONDS if max_seconds is None else max_seconds
    started = clock()
    total = 0
    out = []
    for ds in datasets:
        rows: list[list[Any]] = []
        for row in ds.rows(req):
            total += 1
            if total > max_rows:
                raise ExportError("too_large", f"Export by měl víc než {max_rows} záznamů. {SLOW_DOWN}", 413)
            rows.append([row.get(c) for c in ds.columns])
            if total % CHECK_EVERY == 0 and clock() - started > max_seconds:
                raise ExportError("timeout", f"Export trval příliš dlouho. {SLOW_DOWN}", 503)
        if clock() - started > max_seconds:
            raise ExportError("timeout", f"Export trval příliš dlouho. {SLOW_DOWN}", 503)
        out.append((ds, rows))
    return out


def header(module_id: str, label: str, req: ExportRequest, now: datetime) -> dict:
    return {
        "schema": SCHEMA,
        "schema_version": SCHEMA_VERSION,
        "module": module_id,
        "module_label": label,
        "exported_at": format_value(now),
        "period": {"from": req.start.isoformat() if req.start else None,
                   "to": req.end.isoformat() if req.end else None,
                   "timezone": "Europe/Prague"},
        "timestamps": "UTC, ISO 8601 se Z",
        "dates": "kalendářní dny v Europe/Prague",
        "encoding": "UTF-8",
    }


def dataset_meta(ds: ExportDataset, count: int) -> dict:
    return {"key": ds.key, "label": ds.label, "period_field": ds.period_field, "columns": list(ds.columns),
            "count": count}


def render_json(head: dict, data) -> bytes:
    doc = dict(head)
    doc["datasets"] = [
        {**dataset_meta(ds, len(rows)), "rows": [{c: format_value(v) for c, v in zip(ds.columns, r)} for r in rows]}
        for ds, rows in data
    ]
    return json.dumps(doc, ensure_ascii=False, indent=1).encode("utf-8")


def render_csv(ds: ExportDataset, rows: list[list[Any]]) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(ds.columns)
    for r in rows:
        writer.writerow([csv_cell(v) for v in r])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def render_zip(head: dict, data) -> bytes:
    files = []
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for ds, rows in data:
            blob = render_csv(ds, rows)
            name = f"{ds.key}.csv"
            zf.writestr(name, blob)
            files.append({**dataset_meta(ds, len(rows)), "file": name,
                          "sha256": hashlib.sha256(blob).hexdigest()})
        manifest = {**head, "csv": {"encoding": "UTF-8 s BOM", "delimiter": ",", "line_terminator": "CRLF",
                                    "header_row": True, "formula_prefix": "'"},
                    "files": files}
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=1).encode("utf-8"))
    return out.getvalue()


def build(module_id: str, label: str, datasets: list[ExportDataset], req: ExportRequest, fmt: str,
          now: datetime, **limits) -> ExportFile:
    if fmt not in FORMATS:
        raise ExportError("invalid_format", "Formát musí být json nebo csv.")
    if not datasets:
        raise ExportError("not_exportable", "Tento modul nemá co exportovat.", 404)
    data = collect(datasets, req, **limits)
    head = header(module_id, label, req, now)
    stamp = now.strftime("%Y%m%d-%H%M%S")
    period = "" if not (req.start or req.end) else \
        f"-{req.start.isoformat() if req.start else 'start'}_{req.end.isoformat() if req.end else 'dnes'}"
    base = f"standa-hub-{module_id}{period}-{stamp}"
    counts = {ds.key: len(rows) for ds, rows in data}
    if fmt == "json":
        return ExportFile(base + ".json", "application/json; charset=utf-8", render_json(head, data), counts)
    return ExportFile(base + ".zip", "application/zip", render_zip(head, data), counts)


# ---------- katalog ----------

def _access(access=None):
    if access is not None:
        return access
    from module_registry import current_access  # líně: module_registry → core_integrations → tento modul
    return current_access()


def catalog(access=None) -> dict[str, tuple[str, list[ExportDataset]]]:
    """module_id → (název, datasety) pro dostupné moduly; jádro pod `core`. Finance zvlášť (finance=True)."""
    access = _access(access)
    out: dict[str, tuple[str, list[ExportDataset]]] = {}
    for owner, ds in access.contributions("exports"):
        mid = owner or CORE_ID
        label = CORE_LABEL if owner is None else (access.get(owner).label if access.get(owner) else owner)
        out.setdefault(mid, (label, []))[1].append(ds)
    return out


def general_datasets(module_id: str, access=None) -> tuple[str, list[ExportDataset]]:
    label, items = catalog(access).get(module_id, (module_id, []))
    return label, [ds for ds in items if not ds.finance]


def finance_datasets(access=None) -> tuple[str, list[ExportDataset]]:
    label, items = catalog(access).get(FINANCE_ID, ("Finance", []))
    return label, [ds for ds in items if ds.finance]


def catalog_view(access=None) -> dict:
    modules = []
    finance = None
    for mid, (label, items) in catalog(access).items():
        general = [ds for ds in items if not ds.finance]
        fin = [ds for ds in items if ds.finance]
        if general:
            modules.append({"id": mid, "label": label, "datasets": [_ds_view(ds) for ds in general]})
        if fin:
            finance = {"id": mid, "label": label, "datasets": [_ds_view(ds) for ds in fin]}
    return {"schema_version": SCHEMA_VERSION, "formats": list(FORMATS),
            "limits": {"max_rows": MAX_ROWS, "max_seconds": int(MAX_SECONDS), "max_period_days": MAX_PERIOD_DAYS},
            "modules": modules, "finance": finance}


def _ds_view(ds: ExportDataset) -> dict:
    return {"key": ds.key, "label": ds.label, "period_field": ds.period_field, "columns": list(ds.columns)}


# ---------- REST ----------

router = APIRouter()


class ExportBody(BaseModel):
    format: str = "json"
    date_from: str | None = None
    date_to: str | None = None


class FinanceExportBody(ExportBody):
    pin: str = ""


def _error(exc: ExportError) -> JSONResponse:
    return JSONResponse({"ok": False, "error": exc.code, "message": exc.message}, status_code=exc.status)


def _respond(db, area: str, module_id: str, label: str, datasets, body: ExportBody) -> Response:
    now = utc_now()
    d_from, d_to = parse_period(body.date_from, body.date_to)
    file = build(module_id, label, datasets, make_request(db, d_from, d_to), body.format, now)
    total = sum(file.counts.values())
    # Audit: kdo/kdy exportoval co (jen čísla a období, žádný obsah) – vlastní commit, export sám nic nemění.
    log_activity(db, area, "export", f"Export dat: {label} ({total} záznamů, {body.format.upper()})"[:250],
                 entity_type="DataExport",
                 delta={"module": module_id, "format": body.format, "counts": file.counts,
                        "from": body.date_from, "to": body.date_to},
                 dedupe_key=f"export:{module_id}:{now.isoformat()}")
    db.commit()
    return Response(file.content, media_type=file.media_type, headers={
        "Content-Disposition": f'attachment; filename="{file.filename}"',
        "Cache-Control": "no-store",
        "X-Export-Schema-Version": str(SCHEMA_VERSION),
        "X-Export-Rows": str(total),
    })


@router.get("/exports")
def exports_catalog():
    return JSONResponse(catalog_view(), headers={"Cache-Control": "no-store"})


@router.post("/exports/finance/authorized")
def export_finance(body: FinanceExportBody, request: Request):
    """Samostatný export Finance: jen po znovuzadání PINu (sdílí limit pokusů s přihlášením)."""
    label, datasets = finance_datasets()
    if not datasets:
        return _error(ExportError("not_exportable", "Finance teď nejde exportovat (modul je vypnutý).", 404))
    peer = getattr(request.client, "host", None) if request.client else None
    err = verify_pin_step_up(body.pin, client_ip(peer, request.headers.get("x-forwarded-for")))
    if err == "locked":
        return _error(ExportError("locked", "Příliš mnoho chybných pokusů. Zkus to později.", 429))
    if err == "invalid_pin":
        return _error(ExportError("invalid_pin", "Nesprávný PIN.", 403))
    return _run("finance", FINANCE_ID, label, datasets, body)


@router.post("/exports/{module_id}")
def export_module(module_id: str, body: ExportBody):
    if module_id == FINANCE_ID:
        return _error(ExportError("finance_separate", "Finance má samostatný autorizovaný export.", 403))
    label, datasets = general_datasets(module_id)
    return _run("system", module_id, label, datasets, body)


def _run(area: str, module_id: str, label: str, datasets, body: ExportBody) -> Response:
    db = database.SessionLocal()
    try:
        return _respond(db, area, module_id, label, datasets, body)
    except ExportError as exc:
        db.rollback()
        return _error(exc)
    finally:
        db.close()
