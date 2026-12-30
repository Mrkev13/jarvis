"""MRK-87: čtení surového těla uploadu s tvrdým limitem.

`await request.body()` načte celé tělo do paměti; limit podle `Content-Length` nestačí (chunked upload ho nemá
nebo může lhát). Tady se tělo čte po částech a při překročení limitu se čtení hned ukončí odpovědí 413.
Výjimku `UploadTooLarge` převádí na 413 `error_handlers` (MRK-222) – tvar odpovědi beze změny.
"""
from __future__ import annotations

from fastapi import Request


class UploadTooLarge(Exception):
    status_code = 413

    def __init__(self, message: str):
        super().__init__(message)
        self.detail = {"error": "invalid_file", "message": message}


def too_large(message: str) -> UploadTooLarge:
    return UploadTooLarge(message)


async def read_body_limited(request: Request, max_bytes: int, message: str) -> bytes:
    """Tělo požadavku nejvýš `max_bytes`; víc (deklarované i skutečně poslané) → 413 bez načtení zbytku."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes:
        raise too_large(message)
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise too_large(message)
    return bytes(buf)
