"""REST měsíčního archivu – `/archive/monthly*`. Připojuje ho `overview_router` (main.py neroste, P16).

- `GET /archive/monthly?month=RRRR-MM` – JSON pro stránku `/archive` (bez měsíce = minulý měsíc);
- `GET /archive/monthly/{RRRR-MM}.md` – Markdown ke stažení (příloha);
- `GET /archive/monthly/{RRRR-MM}/print` – samostatná HTML stránka k tisku (bez skriptů, CSP `default-src 'none'`).

Auth platí globálně (dependencies aplikace). Nic se neukládá, nic nejde do AI.
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import HTMLResponse, Response

import database
import monthly_archive as ma
from module_registry import current_access
from time_utils import today_local, utc_now

router = APIRouter(prefix="/archive", tags=["archive"])
SAFE_HEADERS = {"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"}


def _build(month: str | None) -> dict:
    now = utc_now()
    try:
        first = ma.parse_month(month, today_local(now))
    except ma.ArchiveError as err:
        raise HTTPException(status_code=err.status, detail=err.message)
    db = database.SessionLocal()
    try:
        return ma.build_archive(db, first, access=current_access(), now=now)
    finally:
        db.close()


@router.get("/monthly")
def monthly_archive(month: str | None = None):
    """Měsíční archiv „co se stalo" (škola, práce, cíle, návyky, úkoly, Aktivita; Finance jen čísla)."""
    return _build(month)


@router.get("/monthly/{month}.md")
def monthly_archive_markdown(month: str):
    archive = _build(month)
    return Response(ma.to_markdown(archive), media_type="text/markdown; charset=utf-8", headers={
        **SAFE_HEADERS, "Content-Disposition": f'attachment; filename="archiv-{archive["month"]}.md"'})


@router.get("/monthly/{month}/print", response_class=HTMLResponse)
def monthly_archive_print(month: str):
    return HTMLResponse(ma.to_html(_build(month)), headers={
        **SAFE_HEADERS, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'"})
