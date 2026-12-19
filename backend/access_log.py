"""MRK-85: access log uvicornu bez query stringu.

Uvicorn loguje `GET /search?q=<dotaz> HTTP/1.1` – dotazy, filtry i případné tokeny by tak skončily v logu kontejneru.
Filtr na loggeru `uvicorn.access` z cesty odřízne vše od `?`, takže v logu zůstane jen metoda, cesta a status.
Instaluje se při importu routeru diagnostiky (`diagnostics.py`), stejně jako `wot_account_service.redact_access_log`.
"""
from __future__ import annotations

import logging


def strip_query(path: str) -> str:
    head, sep, _ = path.partition("?")
    return head + "?…" if sep else head


class StripQueryFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn: msg '%s - "%s %s HTTP/%s" %d', args (client, method, full_path, http_version, status)
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            record.args = (*args[:2], strip_query(args[2]), *args[3:])
        return True


def install() -> None:
    logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, StripQueryFilter) for f in logger.filters):
        logger.addFilter(StripQueryFilter())
