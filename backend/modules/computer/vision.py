"""MRK-207 (Vision 1): analýza jednoho snímku obrazovky z PC – Hub ho pošle vision modelu a odpověď zapíše do
konverzace jako text. Návrh: docs/vision-spike.md kap. 4–6.

Pravidla:
- **Snímek se nikam neukládá.** Drží se jen v paměti po dobu jednoho volání modelu: ne v DB, `MEDIA_DIR`, tmp ani
  logu. Do konverzace jde otázka + „📷 snímek obrazovky (neuložen)“ a textová odpověď; navazující dotaz je běžný chat.
- **Žádné tooly.** Vision volání nemá nástroje, takže text ve snímku („smaž připomínky“) nemůže nic zapsat ani číst.
  Odpověď se ukládá a zobrazuje jen jako text. Do LLM nejde nic dalšího z Hubu (žádný kontext, Finance – MRK-60).
- **Výchozí vypnuto.** Nastavení „Analýza obrazovky z PC“ (`jarvis_settings`, klíč `vision`) + denní limit (výchozí
  20). Počítadlo = řádky Aktivity `computer/vision` za dnešek v Praze (bez nové tabulky a migrace). Neúspěšné
  volání do limitu nepočítá.
- **Telemetrie:** `llm_usage.log_call` + `ai_metrics.record(route="vision")` – jen čísla, nikdy obsah.

Samotné volání modelu (prompt, retry, klient Groqu) je v `vision_service.py` mimo balíček modulu – modul nesmí importovat
`ai` (test_module_framework); `vision_service` si klienta načte líně stejně jako `device_chat_bridge`.
"""
from __future__ import annotations

import base64
import binascii
import json
import time

import vision_service

from activity_service import log_activity
from models import ActivityLog, Conversation, JarvisSetting, Message
from modules.computer import vision_deadline
from time_utils import local_day_bounds_utc, today_local, utc_now

KEY = "vision"
AREA = "computer"
ACTION = "vision"
DEFAULT_DAILY_LIMIT = 20
MAX_DAILY_LIMIT = 200
MAX_IMAGE_B64 = 1_500_000  # 1,5 MB po base64 (docs/vision-spike.md kap. 4)
MAX_BODY = MAX_IMAGE_B64 + 16_000  # + otázka a guard
MAX_SIDE = 1568
MAX_QUESTION = 2000
SCREENSHOT_NOTE = "📷 snímek obrazovky (neuložen)"
NO_TEXT_WITH_SUGGESTION = "Na snímku je termín – můžeš z něj udělat připomínku."



class VisionError(Exception):
    def __init__(self, status: int, message: str, code: str = "vision_error"):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


# ---------- nastavení ----------


def _vision_model() -> str:
    from llm_config import LLM_SETTINGS

    return LLM_SETTINGS.groq_vision_model


def _stored(db) -> tuple[dict, object]:
    row = db.get(JarvisSetting, KEY)
    if row is None:
        return {"enabled": False, "daily_limit": DEFAULT_DAILY_LIMIT}, None
    try:
        raw = json.loads(row.value)
        return validate_settings(raw.get("enabled"), raw.get("daily_limit")), row.updated_at
    except (ValueError, TypeError, AttributeError):  # ruční zásah do DB = výchozí (vypnuto), ne chyba
        return {"enabled": False, "daily_limit": DEFAULT_DAILY_LIMIT}, row.updated_at


def validate_settings(enabled: object, daily_limit: object) -> dict:
    if not isinstance(enabled, bool):
        raise ValueError("enabled")
    if daily_limit is None:
        daily_limit = DEFAULT_DAILY_LIMIT
    if isinstance(daily_limit, bool) or not isinstance(daily_limit, int) or not 1 <= daily_limit <= MAX_DAILY_LIMIT:
        raise ValueError("daily_limit")
    return {"enabled": enabled, "daily_limit": daily_limit}


def used_today(db, today=None) -> int:
    start, end = local_day_bounds_utc(today or today_local())
    return (db.query(ActivityLog)
            .filter(ActivityLog.area == AREA, ActivityLog.action_type == ACTION,
                    ActivityLog.timestamp >= start, ActivityLog.timestamp < end)
            .count())


def settings(db, today=None) -> dict:
    """Pro Nastavení v Hubu i agenta na PC (podle `enabled` nabídne položku v menu)."""
    stored, updated_at = _stored(db)
    used = used_today(db, today)
    return {
        **stored,
        "model_configured": bool(_vision_model()),
        "used_today": used,
        "remaining_today": max(0, stored["daily_limit"] - used),
        "limits": {"max_side": MAX_SIDE, "max_image_base64": MAX_IMAGE_B64, "max_question": MAX_QUESTION},
        "updated_at": updated_at.isoformat() + "Z" if updated_at else None,
    }


def save_settings(db, enabled: object, daily_limit: object = None, today=None) -> dict:
    try:
        clean = validate_settings(enabled, daily_limit)
    except ValueError:
        raise VisionError(422, f"Zapnutí musí být ano/ne a denní limit celé číslo 1–{MAX_DAILY_LIMIT}.",
                          "invalid_settings") from None
    current, _ = _stored(db)
    row = db.get(JarvisSetting, KEY)
    if row is not None and current == clean:
        return settings(db, today)
    now = utc_now()
    raw = json.dumps(clean, separators=(",", ":"))
    if row is None:
        db.add(JarvisSetting(key=KEY, value=raw, updated_at=now))
    else:
        row.value, row.updated_at = raw, now
    state = "zapnuta" if clean["enabled"] else "vypnuta"
    log_activity(db, "system", "update", f"Analýza obrazovky z PC {state} (limit {clean['daily_limit']}/den)",
                 entity_type="JarvisSetting", user_context="manual",
                 delta={"before": current, "after": clean}, dedupe_key=f"jarvis-setting:{KEY}:{now.isoformat()}")
    db.flush()
    return settings(db, today)


# ---------- vstup (bez DB, bez disku) ----------


def _jpeg_size(raw: bytes) -> tuple[int, int] | None:
    """Rozměry JPEG z hlavičky SOFn (bez dekódování obrazu). None = poškozené / nepodporované."""
    i, n = 2, len(raw)
    while i + 4 <= n:
        if raw[i] != 0xFF:
            return None
        marker = raw[i + 1]
        if marker == 0xFF:  # výplň
            i += 1
            continue
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        length = int.from_bytes(raw[i + 2:i + 4], "big")
        if length < 2:
            return None
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            if i + 9 > n:
                return None
            return int.from_bytes(raw[i + 7:i + 9], "big"), int.from_bytes(raw[i + 5:i + 7], "big")
        i += 2 + length
    return None


def image_info(raw: bytes) -> tuple[str, int, int]:
    """→ (mime, šířka, výška). JPEG (doporučeno, kvalita ~80) nebo PNG; jiné → 400."""
    if raw[:3] == b"\xff\xd8\xff":
        size = _jpeg_size(raw)
        if size:
            return "image/jpeg", size[0], size[1]
    elif raw[:8] == b"\x89PNG\r\n\x1a\n" and raw[12:16] == b"IHDR" and len(raw) >= 24:
        return "image/png", int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")
    raise VisionError(400, "Snímek musí být JPEG nebo PNG.", "bad_image")


def decode_image(image_b64: object) -> tuple[bytes, str]:
    if not isinstance(image_b64, str) or not image_b64:
        raise VisionError(400, "Chybí snímek.", "bad_image")
    if len(image_b64) > MAX_IMAGE_B64:
        raise VisionError(413, "Snímek je moc velký (max. 1,5 MB). Zmenši ho nebo vyber menší oblast.", "too_large")
    try:
        raw = base64.b64decode(image_b64, validate=True)
    except (binascii.Error, ValueError):
        raise VisionError(400, "Snímek není platné base64.", "bad_image") from None
    mime, width, height = image_info(raw)
    if width < 1 or height < 1:
        raise VisionError(400, "Snímek nemá platné rozměry.", "bad_image")
    if max(width, height) > MAX_SIDE:
        raise VisionError(413, f"Snímek je moc velký (delší strana max. {MAX_SIDE} px).", "too_large")
    return raw, mime


def validate_question(question: object) -> str:
    text = " ".join(str(question or "").split()) if isinstance(question, str) else ""
    if not text:
        raise VisionError(400, "Napiš, co chceš ke snímku vědět.", "bad_question")
    if len(text) > MAX_QUESTION:
        raise VisionError(400, f"Otázka je delší než {MAX_QUESTION} znaků.", "bad_question")
    return text


def validate_guard(guard: object) -> dict:
    """Agent musí potvrdit, že snímek prošel ochranou (zakrytí citlivých oken/oblastí, MRK-209). Bez toho 400."""
    if not isinstance(guard, dict):
        raise VisionError(400, "Chybí potvrzení ochrany snímku (guard).", "missing_guard")
    version, redactions = guard.get("rules_version"), guard.get("redactions")
    if (not isinstance(version, (int, str)) or isinstance(version, bool) or str(version).strip() == ""
            or isinstance(redactions, bool) or not isinstance(redactions, int) or redactions < 0):
        raise VisionError(400, "Neplatné potvrzení ochrany snímku (guard).", "missing_guard")
    return {"rules_version": str(version)[:20], "redactions": redactions}


def _record_metrics(session_factory, records, latency_ms: int, failed: bool) -> None:
    import ai_metrics

    ai_metrics.record(session_factory, records, 0, latency_ms, "vision", failed)


# ---------- celý průchod ----------


def _check_allowed(db, today) -> None:
    stored, _ = _stored(db)
    if not stored["enabled"]:
        raise VisionError(403, "Analýza obrazovky z PC je vypnutá. Zapni ji v Hubu: Jarvis → Nastavení.", "disabled")
    if not _vision_model():
        raise VisionError(503, "Vision model není nastavený (GROQ_VISION_MODEL).", "not_configured")
    if used_today(db, today) >= stored["daily_limit"]:
        raise VisionError(429, f"Dnešní limit analýz obrazovky ({stored['daily_limit']}) je vyčerpaný. Zítra zase.",
                          "daily_limit")


def analyze(session_factory, *, question: object, image: object, guard: object, conversation_id: int | None = None,
            device_name: str = "PC", client=None, sleep=time.sleep, today=None) -> dict:
    """Validace → kontrola zapnutí a limitu → volání modelu (mimo DB transakci) → zápis do konverzace + Aktivita
    v jedné transakci. Snímek existuje jen jako lokální proměnná této funkce."""
    text = validate_question(question)
    guard_info = validate_guard(guard)
    raw, mime = decode_image(image)
    today = today or today_local()

    db = session_factory()
    try:
        _check_allowed(db, today)
        if conversation_id is not None and db.get(Conversation, conversation_id) is None:
            raise VisionError(404, "Konverzace už neexistuje.", "conversation_missing")
    finally:
        db.close()

    started = time.monotonic()
    try:
        answer, records = vision_service.describe(text, raw, mime, client=client, model=_vision_model(), sleep=sleep)
    except vision_service.VisionModelError as err:
        _record_metrics(session_factory, err.records, int((time.monotonic() - started) * 1000), True)
        raise VisionError(err.status, err.message, err.code) from None
    finally:
        del raw  # snímek dál nepotřebujeme – nic ho nedrží
    _record_metrics(session_factory, records, int((time.monotonic() - started) * 1000), False)
    # MRK-212: termín ze snímku jen jako návrh (nic se neprovede ani neuloží); blok z textu pryč
    answer, suggestion = vision_deadline.extract(answer, today)
    if not answer:
        answer = NO_TEXT_WITH_SUGGESTION if suggestion else "Model k obrázku nic nenapsal."

    db = session_factory()
    try:
        now = utc_now()
        conv = db.get(Conversation, conversation_id) if conversation_id is not None else None
        if conv is None:
            title = text if len(text) <= 60 else text[:59].rstrip() + "…"
            conv = Conversation(title=f"📷 {title}", created_at=now, updated_at=now)
            db.add(conv)
            db.flush()
        db.add(Message(conversation_id=conv.id, role="user", content=f"{text}\n\n{SCREENSHOT_NOTE}", created_at=now))
        reply = Message(conversation_id=conv.id, role="assistant", content=answer, created_at=now)
        db.add(reply)
        conv.updated_at = now
        db.flush()
        log_activity(db, AREA, ACTION, f"Analýza obrazovky z {device_name} (snímek neuložen)",
                     entity_type="Conversation", entity_id=conv.id, user_context="device",
                     delta={"redactions": guard_info["redactions"], "guard": guard_info["rules_version"]},
                     dedupe_key=f"vision:message:{reply.id}")  # každá analýza = jeden řádek (počítadlo limitu)
        db.commit()
        return {"ok": True, "conversation_id": conv.id, "message_id": reply.id, "answer": answer,
                "suggestion": suggestion,
                "remaining_today": max(0, _stored(db)[0]["daily_limit"] - used_today(db, today))}
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
