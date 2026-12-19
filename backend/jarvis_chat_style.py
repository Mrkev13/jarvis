"""MRK-187: tón odpovědí AI chatu podle osobnosti Jarvise (MRK-184).

Z profilu se do chatu promítnou jen tři vlastnosti s kanálem `chat`: hravost, sarkasmus a upovídanost. Kód je
deterministicky převede na krátký blok STYLE na konec systémového promptu (tři pásma na vlastnost, pevné věty).
Osobnost mění **jen formulaci**: blok to modelu výslovně říká a pravidla zápisu, potvrzování, dat a Financí
v SYSTEM_PROMPT zůstávají beze změny a mají přednost. Žádné volání Groq, žádný zápis.
"""
from __future__ import annotations

import jarvis_personality

CHAT_TRAITS = tuple(t["key"] for t in jarvis_personality.TRAITS if "chat" in t["applies"])

# (horní hranice pásma, věta) – první pásmo, kam hodnota spadne
_BANDS: dict[str, tuple[tuple[int, str], ...]] = {
    "playfulness": ((34, "Neutral tone, no jokes."), (69, "An occasional light remark is fine."),
                    (100, "Playful tone, light humour welcome.")),
    "sarcasm": ((24, "No irony."), (59, "Rare dry irony, never at the user's expense."),
                (100, "Dry ironic wit is welcome, never mocking.")),
    "talkativeness": ((34, "Keep answers short, no unsolicited comments."),
                      (69, "Brief; add a short extra remark only when useful."),
                      (100, "You may add one short friendly comment.")),
}

HEADER = ("STYLE (Jarvis personality; wording only - never changes facts, safety, confirmations or what you may do; "
          "no humour or irony in warnings, errors or bad news)")


def _sentence(trait: str, value: int) -> str:
    return next(text for limit, text in _BANDS[trait] if value <= limit)


def style_block(traits: dict[str, int]) -> str:
    """Blok STYLE pro systémový prompt. `traits` = ověřený profil (jarvis_personality.validate)."""
    return "\n".join([HEADER, *(f"- {_sentence(t, traits[t])}" for t in CHAT_TRAITS)]) + "\n"


def chat_style_block(db) -> str:
    """Styl z uloženého profilu (bez řádku / poškozený řádek = výchozí). Chyba čtení = výchozí styl, nikdy pád chatu."""
    try:
        traits = jarvis_personality.profile(db)["traits"]
    except Exception:  # noqa: BLE001 - styl je kosmetika, chat musí běžet dál
        traits = dict(jarvis_personality.DEFAULTS)
    return style_block(traits)
