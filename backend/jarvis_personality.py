"""MRK-184: osobnost Jarvise – jeden profil pro celého asistenta (drak na PC, později chat a hlas).

Profil = šest vlastností 0–100 %. Mění jen *styl projevu* (animace, četnost a tón bublin). Nikdy fakta, bezpečnost,
oprávnění ani rozhodovací pravomoci AI – do chatu jde jen jako krátký blok STYLE (`jarvis_chat_style.py`, MRK-187) a žádný
kód nesmí podle profilu měnit, co Jarvis smí nebo co hlásí jako kritické.

Uložení: tabulka `jarvis_settings` (klíč → ověřený JSON), klíč `personality`. Bez řádku = výchozí profil, takže
změna výchozích hodnot v kódu se projeví všude. Každý zápis jde do Aktivity ve stejné transakci.
Agent na PC dostane profil přes `/device/agent/personality` (modules/computer) a drží si ho v lokální cache.
"""
from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from activity_service import log_activity
from models import JarvisSetting
from time_utils import utc_now

KEY = "personality"
VERSION = 1

# Vlastnosti v pořadí stránky. `applies` = kde se vlastnost projevuje (drak teď; chat a hlas až v navazujících
# issues) – data počítají s jednou osobností napříč rozhraními.
TRAITS: tuple[dict, ...] = (
    {"key": "curiosity", "label": "Zvědavost", "description": "Zkoumání okolí a pozorování.", "default": 70,
     "applies": ["dragon"]},
    {"key": "playfulness", "label": "Hravost", "description": "Hravé animace a reakce.", "default": 65,
     "applies": ["dragon", "chat", "voice"]},
    {"key": "sarcasm", "label": "Sarkasmus", "description": "Intenzita ironického humoru.", "default": 45,
     "applies": ["dragon", "chat", "voice"]},
    {"key": "talkativeness", "label": "Upovídanost", "description": "Četnost nevyžádaných komentářů.", "default": 30,
     "applies": ["dragon", "chat", "voice"]},
    {"key": "autonomy", "label": "Samostatnost", "description": "Spontánní animace a projevy.", "default": 85,
     "applies": ["dragon"]},
    {"key": "expressiveness", "label": "Expresivita", "description": "Výraznost pohybů a emocí.", "default": 45,
     "applies": ["dragon", "voice"]},
)
TRAIT_KEYS = tuple(t["key"] for t in TRAITS)
DEFAULTS = {t["key"]: t["default"] for t in TRAITS}

# Hotové profily. „custom" = cokoli, co neodpovídá žádnému z nich (počítá se, neukládá).
PRESETS: tuple[dict, ...] = (
    {"id": "default", "label": "Výchozí", "values": DEFAULTS},
    {"id": "professional", "label": "Profesionální", "values": {
        "curiosity": 45, "playfulness": 20, "sarcasm": 10, "talkativeness": 25, "autonomy": 40, "expressiveness": 30}},
    {"id": "playful", "label": "Hravý", "values": {
        "curiosity": 85, "playfulness": 90, "sarcasm": 60, "talkativeness": 50, "autonomy": 90, "expressiveness": 80}},
    {"id": "quiet", "label": "Tichý", "values": {
        "curiosity": 40, "playfulness": 30, "sarcasm": 20, "talkativeness": 5, "autonomy": 25, "expressiveness": 25}},
)
CUSTOM = "custom"

router = APIRouter(prefix="/jarvis/personality", tags=["jarvis"])


class PersonalityBody(BaseModel):
    traits: dict


def validate(traits: object) -> dict[str, int]:
    """Úplný profil: přesně známé klíče, celá čísla 0–100 (bool není číslo). Jinak ValueError."""
    if not isinstance(traits, dict) or set(traits) != set(TRAIT_KEYS):
        raise ValueError("keys")
    clean = {}
    for key in TRAIT_KEYS:
        v = traits[key]
        if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 100:
            raise ValueError(key)
        clean[key] = v
    return clean


def preset_of(traits: dict[str, int]) -> str:
    return next((p["id"] for p in PRESETS if p["values"] == traits), CUSTOM)


def _stored(db) -> tuple[dict[str, int], object]:
    """Uložený profil, nebo výchozí. Poškozený řádek (ruční zásah do DB) = výchozí, ne chyba stránky ani agenta."""
    row = db.get(JarvisSetting, KEY)
    if row is None:
        return dict(DEFAULTS), None
    try:
        return validate(json.loads(row.value).get("traits")), row.updated_at
    except (ValueError, TypeError, AttributeError):
        return dict(DEFAULTS), row.updated_at


def _payload(traits: dict[str, int], updated_at) -> dict:
    return {
        "traits": traits,
        "preset": preset_of(traits),
        "is_default": traits == DEFAULTS,
        "updated_at": updated_at.isoformat() + "Z" if updated_at else None,
    }


def profile(db) -> dict:
    """Profil pro agenta na PC: jen hodnoty a čas změny (agent podle něj pozná, že má obnovit cache)."""
    traits, updated_at = _stored(db)
    return {"version": VERSION, **_payload(traits, updated_at)}


@router.get("")
def get_personality():
    db = database.SessionLocal()
    try:
        traits, updated_at = _stored(db)
        return {**_payload(traits, updated_at), "traits_meta": list(TRAITS), "presets": list(PRESETS),
                "defaults": DEFAULTS}
    finally:
        db.close()


@router.put("")
def put_personality(body: PersonalityBody):
    try:
        traits = validate(body.traits)
    except ValueError:
        raise HTTPException(status_code=422, detail={
            "category": "invalid_personality",
            "message": "Osobnost musí mít všech šest vlastností jako celá čísla 0–100.",
        }) from None
    db = database.SessionLocal()
    try:
        current, updated_at = _stored(db)
        row = db.get(JarvisSetting, KEY)
        if row is not None and current == traits:
            return _payload(traits, updated_at)
        now = utc_now()
        raw = json.dumps({"version": VERSION, "traits": traits}, separators=(",", ":"))
        if row is None:
            db.add(JarvisSetting(key=KEY, value=raw, updated_at=now))
        else:
            row.value, row.updated_at = raw, now
        label = next((p["label"] for p in PRESETS if p["id"] == preset_of(traits)), "vlastní")
        # posuvníky = rychlá série změn → nejvýš jeden řádek Aktivity za minutu
        log_activity(db, "system", "update", f"Osobnost Jarvise upravena (profil: {label})",
                     entity_type="JarvisSetting", user_context="manual",
                     dedupe_key=f"jarvis-setting:{KEY}:{now:%Y-%m-%dT%H:%M}")
        db.commit()
        return _payload(traits, now)
    finally:
        db.close()


@router.delete("")
def reset_personality():
    """Obnovit výchozí: řádek zmizí, platí výchozí hodnoty z kódu."""
    db = database.SessionLocal()
    try:
        row = db.get(JarvisSetting, KEY)
        if row is not None:
            db.delete(row)
            log_activity(db, "system", "update", "Osobnost Jarvise obnovena na výchozí",
                         entity_type="JarvisSetting", user_context="manual",
                         dedupe_key=f"jarvis-setting:{KEY}:reset:{utc_now():%Y-%m-%dT%H:%M:%S}")
            db.commit()
        return _payload(dict(DEFAULTS), None)
    finally:
        db.close()
