"""Soubory modelů 3D tisku (MRK-252) – MEDIA_DIR/printing/<uuid4 hex>.<stl|3mf|obj>.

Bezpečnost souborů:
- limit velikosti `PRINTING_FILE_MAX_MB` (výchozí 50 MB, strop 200 MB) – kontroluje se před načtením i po něm;
- typ se pozná z obsahu (binární / textové STL, 3MF = ZIP s `3D/3dmodel.model`, OBJ = text s vrcholy a plochami),
  hlavičce ani příponě se nevěří; přípona původního názvu musí obsahu odpovídat;
- název souboru generuje server, původní název je jen metadata (bez cesty a řídicích znaků);
- čtení a mazání jen přes uložený název, který znovu projde regexem a musí ležet uvnitř složky (žádný traversal);
- nic se nespouští ani nerozbaluje na disk; stahuje se vždy jako příloha (`application/octet-stream`).
"""
from __future__ import annotations

import io
import re
import struct
import uuid
import zipfile
from pathlib import Path

from env_config import env_int, media_dir

FOLDER = "printing"
MAX_BYTES = min(env_int("PRINTING_FILE_MAX_MB", 50, minimum=1), 200) * 1024 * 1024
TYPES = ("stl", "3mf", "obj")
STORED_NAME_RE = re.compile(r"^[0-9a-f]{32}\.(stl|3mf|obj)$")
MAX_ZIP_ENTRIES = 5000
_TEXT_SAMPLE = 64 * 1024


class FileError(ValueError):
    """Neplatný soubor (typ, velikost, název) – API vrací 400/413 s českým textem."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _text(data: bytes) -> str | None:
    sample = data[:_TEXT_SAMPLE]
    if b"\x00" in sample:
        return None
    try:
        return sample.decode("utf-8")
    except UnicodeDecodeError as err:
        # vzorek mohl useknout vícebajtový znak na konci
        if err.start >= len(sample) - 3:
            return sample[:err.start].decode("utf-8", errors="strict")
        return None


def sniff(data: bytes) -> str | None:
    """Typ modelu podle obsahu (stl / 3mf / obj), jinak None."""
    if len(data) >= 84:
        (count,) = struct.unpack_from("<I", data, 80)
        if len(data) == 84 + 50 * count and count > 0:
            return "stl"  # binární STL (hlavička smí začínat i „solid")
    if data[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                names = archive.namelist()
        except Exception:  # noqa: BLE001 – poškozený archiv prostě není 3MF
            return None
        if len(names) <= MAX_ZIP_ENTRIES and any(n.lower() == "3d/3dmodel.model" for n in names):
            return "3mf"
        return None
    text = _text(data)
    if text is None:
        return None
    stripped = text.lstrip()
    if stripped.lower().startswith("solid") and "facet" in text.lower():
        return "stl"
    lines = [ln.strip() for ln in text.splitlines()]
    if any(ln.startswith("v ") for ln in lines) and any(ln.startswith("f ") for ln in lines):
        return "obj"
    return None


def clean_original_name(name: str | None) -> str | None:
    """Původní název jen pro zobrazení: bez cesty a řídicích znaků, max. 255 znaků."""
    if not name:
        return None
    base = re.split(r"[\\/]", str(name))[-1]
    base = "".join(ch for ch in base if ch.isprintable()).strip()
    return base[:255] or None


def validate(data: bytes, original_name: str | None) -> str:
    if not data:
        raise FileError("Soubor je prázdný.")
    if len(data) > MAX_BYTES:
        raise FileError(f"Soubor je větší než {MAX_BYTES // (1024 * 1024)} MB.", status=413)
    kind = sniff(data)
    if kind is None:
        raise FileError("Podporované jsou jen modely STL, 3MF a OBJ.")
    name = clean_original_name(original_name)
    if name and "." in name:
        ext = name.rsplit(".", 1)[1].lower()
        if ext != kind:
            raise FileError(f"Přípona .{ext} neodpovídá obsahu souboru ({kind.upper()}).")
    return kind


def _folder() -> Path:
    path = (Path(media_dir()) / FOLDER).resolve()
    path.mkdir(parents=True, exist_ok=True)
    return path


def path_for(stored_name: str) -> Path:
    if not STORED_NAME_RE.fullmatch(stored_name or ""):
        raise FileError("Neplatný název souboru.")
    folder = _folder()
    path = (folder / stored_name).resolve()
    if path.parent != folder:
        raise FileError("Neplatná cesta.")
    return path


def save(data: bytes, kind: str) -> str:
    """Zapíše už ověřený obsah pod nový serverový název; nikdy nepřepíše existující soubor."""
    stored = f"{uuid.uuid4().hex}.{kind}"
    with open(path_for(stored), "xb") as fh:
        fh.write(data)
    return stored


def delete(stored_name: str | None) -> bool:
    """Smaže uložený soubor (chybějící nebo neplatný název = nic). Vrací, zda soubor existoval."""
    if not stored_name:
        return False
    try:
        path_for(stored_name).unlink()
        return True
    except (FileError, FileNotFoundError):
        return False
