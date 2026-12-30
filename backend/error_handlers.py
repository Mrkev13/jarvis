"""Převod doménových výjimek na HTTP odpovědi (MRK-222, P4).

Doménový kód (`pending_actions`, `upload_limits`) nezná FastAPI `HTTPException`; tvar odpovědi je stejný jako
dřív (`{"detail": …}` se stejným stavovým kódem), takže klienti nic nepoznají.
"""
from __future__ import annotations

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from pending_actions import PendingActionError
from upload_limits import UploadTooLarge


def _detail_response(status_code: int, detail) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": detail})


def install(app: FastAPI) -> None:
    @app.exception_handler(PendingActionError)
    async def _pending(_request: Request, exc: PendingActionError):
        return _detail_response(exc.status_code, exc.detail)

    @app.exception_handler(UploadTooLarge)
    async def _too_large(_request: Request, exc: UploadTooLarge):
        return _detail_response(413, exc.detail)
