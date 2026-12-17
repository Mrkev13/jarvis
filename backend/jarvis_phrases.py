"""MRK-186: katalog hlášek Jarvise – bubliny draka v jeho vlastním stylu, bez AI.

Deterministický katalog šablon v kódu: situace → několik variant s úrovní sarkasmu. Výběr podle profilu osobnosti
(`jarvis_personality`, MRK-184):

- **Sarkasmus** určuje nejvyšší povolenou úroveň hlášky (0 věcná, 1 lehká ironie, 2 výrazná).
- **Upovídanost** určuje, jak často se k věcnému sdělení přidá nevyžádaný komentář; jinak zůstane jen fakt
  (a drak to vyjádří gestem).
- **Bez opakování:** hláška se nezopakuje v několika po sobě jdoucích dnech. Výběr je deterministický podle situace
  a data, takže opakovaný dotaz ve stejný den vrátí totéž a nic se nemusí ukládat.

Pravidla (docs/jarvis.md):

- Hlášky nemění fakta. Čísla, časy a názvy skládá kód, šablona mění jen formulaci kolem nich.
- **Kritické** sdělení (chyba systému, selhané nasazení, bezpečnost) se upovídaností nikdy nepotlačí
  a sarkasmus se u něj nepoužije – jen věcná varianta.
- Finance se v hláškách nikdy neobjeví (MRK-60) – katalog je statický text a test to hlídá.
"""
from __future__ import annotations

import hashlib
import threading
from dataclasses import dataclass
from datetime import date, timedelta

HISTORY_DAYS = 3  # hláška se nezopakuje v tolika předchozích dnech

NEUTRAL, LIGHT, SHARP = 0, 1, 2


@dataclass(frozen=True)
class Phrase:
    id: str
    text: str
    sarcasm: int = NEUTRAL


def _p(situation: str, *variants: tuple[str, int]) -> tuple[Phrase, ...]:
    return tuple(Phrase(f"{situation}.{i}", text, level) for i, (text, level) in enumerate(variants, 1))


CATALOG: dict[str, tuple[Phrase, ...]] = {
    # úvod pozdravu podle části dne (vždy se ukáže, nese jen pozdrav)
    "greeting.morning": _p(
        "greeting.morning",
        ("Dobré ráno!", NEUTRAL),
        ("Dobré ráno, Stando.", NEUTRAL),
        ("Ranní kontrola hotová. Dobré ráno!", NEUTRAL),
        ("Dobré ráno. Systémy připraveny.", LIGHT),
        ("Dobré ráno. Já už běžím, co ty?", LIGHT),
        ("Dobré ráno, Stando. Systémy připraveny. Uvidíme, jestli dnes i ty.", SHARP),
    ),
    "greeting.day": _p(
        "greeting.day",
        ("Dobrý den!", NEUTRAL),
        ("Ahoj, Stando.", NEUTRAL),
        ("Dobrý den. Jsem tady.", NEUTRAL),
        ("Dobrý den. Pozdní start, ale počítá se.", LIGHT),
        ("Dobré poledne. Ráno jsem tě postrádal.", SHARP),
    ),
    "greeting.evening": _p(
        "greeting.evening",
        ("Dobrý večer!", NEUTRAL),
        ("Dobrý večer, Stando.", NEUTRAL),
        ("Večerní směna hlásí připravenost.", LIGHT),
        ("Dobrý večer. Na ranní pozdrav už je trochu pozdě.", SHARP),
    ),
    # nevyžádaný komentář na konec pozdravu – podle toho, jak vypadá den
    "comment.busy": _p(
        "comment.busy",
        ("Nabitý den.", NEUTRAL),
        ("Hodně věcí, vezmeme to postupně.", NEUTRAL),
        ("Kalendář dnes nešetří.", LIGHT),
        ("Kafe bude potřeba.", LIGHT),
        ("Kdo to plánoval? Aha, ty.", SHARP),
    ),
    "comment.calm": _p(
        "comment.calm",
        ("Klidný den.", NEUTRAL),
        ("Prostor na vlastní věci.", NEUTRAL),
        ("Konečně den bez honičky.", LIGHT),
        ("Nic v plánu. Podezřelé.", SHARP),
    ),
    "comment.attention": _p(
        "comment.attention",
        # bez shody s číslem – před komentářem může být 1 věc i 5 věcí
        ("Stojí za to se podívat.", NEUTRAL),
        ("Nejdřív tohle, pak zbytek.", NEUTRAL),
        ("Samo se to nevyřeší, zkoušel jsem to.", LIGHT),
        ("Tváří se to nenápadně. Nevěř tomu.", SHARP),
    ),
    # kritická sdělení (připraveno pro selhané nasazení, chybu systému, MRK-180/181) – jen věcně, nikdy potlačit
    "alert.critical": _p(
        "alert.critical",
        ("Pozor: {what}", NEUTRAL),
        ("Problém: {what}", NEUTRAL),
    ),
}

CRITICAL = frozenset({"alert.critical"})


def max_level(sarcasm: int) -> int:
    """Nejvyšší povolená úroveň sarkasmu pro profil (0–24 věcně, 25–59 lehce, 60+ výrazně)."""
    return NEUTRAL if sarcasm < 25 else LIGHT if sarcasm < 60 else SHARP


def _hash(*parts: object) -> int:
    return int.from_bytes(hashlib.sha256("|".join(map(str, parts)).encode()).digest()[:8], "big")


def _pool(situation: str, level: int) -> tuple[Phrase, ...]:
    return tuple(p for p in CATALOG[situation] if p.sarcasm <= level)


def _choose(situation: str, level: int, day: date, recent: list[str]) -> Phrase:
    pool = _pool(situation, level)
    # z posledních hlášek vynechá co nejvíc; u malého výběru (věcný profil) aspoň tu včerejší
    fresh = list(pool)
    for k in range(len(recent), 0, -1):
        left = [p for p in pool if p.id not in recent[-k:]]
        if left:
            fresh = left
            break
    # profil s vyšším sarkasmem sahá častěji po ostřejších variantách: váha = 1 + úroveň
    weights = [1 + p.sarcasm for p in fresh]
    r = _hash(situation, day.isoformat()) % sum(weights)
    for p, w in zip(fresh, weights):
        if r < w:
            return p
        r -= w
    return fresh[-1]


# Jeden řetěz výběrů od pevného data pro každou situaci a úroveň sarkasmu: den X tak vždy vidí stejnou historii
# jako den X-1 (ochrana před opakováním drží i mezi dny) a nic se neukládá do DB. Cache je jen v paměti procesu.
EPOCH = date(2026, 1, 1)
_chains: dict[tuple[str, int], list[Phrase]] = {}
# Pozdrav běží v synchronním handleru (víc PC = víc vláken): doplnění řetězu musí být atomické, jinak dvě vlákna
# připíšou stejný den dvakrát a řetěz přestane odpovídat kalendáři (review #172).
_chains_lock = threading.Lock()


def pick(situation: str, traits: dict, day: date) -> Phrase:
    """Hláška pro situaci a den. Bez opakování v `HISTORY_DAYS` předchozích dnech; stejný den = stejná hláška.

    Změna profilu (jiná úroveň sarkasmu) přepne na jiný řetěz – v den změny se proto hláška opakovat může."""
    level = NEUTRAL if situation in CRITICAL else max_level(int(traits.get("sarcasm", 0)))
    if day < EPOCH:
        return _choose(situation, level, day, [])
    index = (day - EPOCH).days
    with _chains_lock:
        chain = _chains.setdefault((situation, level), [])
        while len(chain) <= index:
            recent = [p.id for p in chain[-HISTORY_DAYS:]]
            chain.append(_choose(situation, level, EPOCH + timedelta(days=len(chain)), recent))
        return chain[index]


def wants_comment(situation: str, traits: dict, day: date) -> bool:
    """Přidat nevyžádaný komentář? Upovídanost = pravděpodobnost v % (0 nikdy, 100 vždy), deterministicky podle dne.

    Kritická sdělení se touto cestou nikdy neřídí – ukážou se vždy (viz `CRITICAL`)."""
    if situation in CRITICAL:
        return True
    talk = int(traits.get("talkativeness", 0))
    return _hash("comment", situation, day.isoformat()) % 100 < talk


def render(phrase: Phrase, **facts: str) -> str:
    """Doplní fakta z kódu do šablony (šablona je nemění)."""
    return phrase.text.format(**facts) if facts else phrase.text
