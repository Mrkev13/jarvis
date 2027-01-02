"""Vše k jednomu tématu napříč Hubem („vše k předmětu / projektu X") – deterministicky, bez LLM, bez indexu.

Staví na globálním vyhledávání (`search_service.scored`: stejné zdroje modulů, normalizace a skóre), jen s jinou
politikou: víc záznamů na typ, výsledek rozdělený na přesné shody (samotný předmět / cíl / kurz) a související
záznamy (úkoly, materiály, termíny, testy, kartičky, poznámky…, které téma zmiňují v názvu, podtitulku nebo textu).
České tvary („matematiku", „fyziky") chytá druhý průchod s hrubým kmenem dotazu (`stem_query`), bez slovníku.
Skupiny po oblastech a jejich popisky skládá frontend (lib/topic.ts) ze stejných manifestů jako Ctrl+K.

Finance ne: zdroje modulu Finance se vůbec nevolají a finanční cíle / vzpomínky z oblasti Finance se vynechají
(MRK-60 – stránka je přehled pro čtení, ale pravidlo „Finance zvlášť" platí pro všechny souhrny napříč Hubem).
Propojení záznamů přes explicitní vazby (MRK-237) sem přibude, až bude v `main`.
"""
from __future__ import annotations

from dataclasses import asdict

from sqlalchemy.orm import Session

from finance_ai_policy import FINANCE_AREA, is_finance_goal
from module_registry import ModuleAccess, current_access
from search_service import MAX_QUERY, MIN_QUERY, normalize, scored

PER_TYPE = 25
MAX_RESULTS = 200
EXACT_SCORE = 100
EXCLUDED_OWNERS = frozenset({FINANCE_AREA})
MIN_STEM_WORD = 5   # kratší slova se neořezávají („test", „lab")
_ENDING_VOWELS = "aeiouy"


def stem_query(q: str) -> str:
    """Hrubý kmen pro české tvary bez slovníku: u slov od 5 písmen se uříznou koncové samohlásky (max. 2).
    „matematika" → „matematik" (najde „matematiku", „matematiky"), „fyzika" → „fyzik". Stejný text = bez kmene."""
    out = []
    for word in q.split():
        w = word
        if len(word) >= MIN_STEM_WORD:
            for _ in range(2):
                if w[-1] in _ENDING_VOWELS and len(w) > MIN_STEM_WORD - 1:
                    w = w[:-1]
        out.append(w)
    return " ".join(out)


def _finance_refs(db: Session) -> set[str]:
    """Id výsledků („goal:3", „memory:7"), které patří Financím, i když je vrací jiný zdroj (cíle, paměť)."""
    from models import Goal, Memory  # lazy: jádro, bez importu modulů
    goals = {f"goal:{gid}" for gid, source, area in db.query(Goal.id, Goal.source, Goal.area).all()
             if is_finance_goal(source) or (area or "").strip().lower() == FINANCE_AREA}
    memories = {f"memory:{mid}" for (mid,) in db.query(Memory.id).filter(Memory.area == FINANCE_AREA).all()}
    return goals | memories


def topic(db: Session, raw_query: str, *, access: ModuleAccess | None = None) -> dict:
    """Přesné shody + související záznamy k tématu, max. PER_TYPE na typ a MAX_RESULTS celkem (skryté se počítají)."""
    q = normalize(raw_query)[:MAX_QUERY]
    empty = {"query": q, "exact": [], "related": [], "total": 0, "shown": 0, "hidden_by_type": {}}
    if len(q) < MIN_QUERY:
        return empty
    access = access or current_access()
    hidden_finance = _finance_refs(db)
    best = {r.id: r for r in scored(db, q, access, exclude_owners=EXCLUDED_OWNERS)}
    stem = stem_query(q)
    if stem != q:  # druhý průchod s kmenem: jiné pády a tvary; skóre přesné shody dává jen původní dotaz
        for r in scored(db, stem, access, exclude_owners=EXCLUDED_OWNERS):
            if r.id not in best:
                r.score = min(r.score, EXACT_SCORE - 1)
                best[r.id] = r
    found = sorted((r for r in best.values() if r.area != FINANCE_AREA and r.id not in hidden_finance),
                   key=lambda r: (-r.score, normalize(r.title)))
    per_type: dict[str, int] = {}
    hidden: dict[str, int] = {}
    exact, related = [], []
    for r in found:
        n = per_type.get(r.type, 0)
        if n >= PER_TYPE or len(exact) + len(related) >= MAX_RESULTS:
            hidden[r.type] = hidden.get(r.type, 0) + 1
            continue
        per_type[r.type] = n + 1
        (exact if r.score >= EXACT_SCORE else related).append(asdict(r))
    return {"query": q, "exact": exact, "related": related, "total": len(found),
            "shown": len(exact) + len(related), "hidden_by_type": hidden}
