"""MRK-158: most Počítač → knihovna replayů WoT (stejný vzor jako `class_weeks_service`).

Modul `modules/computer` neimportuje WoT ani registr modulů (MRK-21). Agent na PC posílá nový replay sem: jádro
ověří, že je modul World of Tanks dostupný, a zavolá stejné nahrání jako ruční upload (`wot_replay_service`) –
stejná validace, duplicita podle SHA-256, parser, párování s čekajícím M-kem. Importy jsou líné (registr importuje
integrace modulů → cyklus).
"""
from __future__ import annotations


class ReplayRejected(Exception):
    """Replay nejde přijmout (`status` = HTTP kód, `code` pro agenta, `message` česky)."""

    def __init__(self, status: int, code: str, message: str, replay_id: int | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.replay_id = replay_id


def max_bytes() -> int:
    import wot_replay_service
    return wot_replay_service.MAX_BYTES


def upload_from_device(db, data: bytes, filename: str | None, device_name: str) -> dict:
    """Nahraje replay z PC; vrací {replay_id, label}. Volající commitne (soubor po chybě commitu smaže `discard`)."""
    from module_registry import current_access
    if not current_access().is_available("wot"):
        raise ReplayRejected(409, "module_unavailable", "Modul World of Tanks je vypnutý.")
    import wot_replay_service
    from wot_service import WotError
    try:
        r = wot_replay_service.upload_replay(db, data, filename, user_context="device",
                                             source_label=f"z počítače „{device_name}“")
    except wot_replay_service.DuplicateReplay as exc:
        raise ReplayRejected(409, "duplicate", str(exc), replay_id=exc.replay_id) from None
    except WotError as exc:
        raise ReplayRejected(getattr(exc, "status", 422) or 422, getattr(exc, "code", "invalid_file") or "invalid_file",
                             str(exc)) from None
    return {"replay_id": r.id, "stored_filename": r.stored_filename, "sha256": r.sha256}


def discard(stored_filename: str) -> None:
    """Commit selhal → uložený soubor pryč (žádný osiřelý soubor v MEDIA_DIR)."""
    import media_storage
    import wot_replay_service
    media_storage.delete_file(wot_replay_service.REPLAY_FOLDER, stored_filename)


def find_by_sha(db, sha256: str) -> int | None:
    from models import WotReplay
    row = db.query(WotReplay).filter(WotReplay.sha256 == sha256).first()
    return row.id if row else None
