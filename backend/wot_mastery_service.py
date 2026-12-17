"""MRK-106: tabulka M-ek všech tanků z Wargaming API, automatické první M a párování s replayem. Bez LLM.

- Synchronizace (hodinový krok, nejvýš jednou za 50 min – MRK-146; ručně hned) uloží u každého odehraného tanku nejvyšší odznak
  (`wot_vehicle_mastery`). API dává jen NEJVYŠŠÍ odznak – kolikrát má tank M, neví; opakovaná M zůstávají ruční.
- První synchronizace je jen výchozí stav (stará M nemají datum, žádné milníky nevznikají). Každá další, která uvidí
  přechod tanku na 4 (Ace), založí milník `source="api"` (cíl „M-ka celkem“ ho započítá) a doménovou událost
  `wot.mastery.ace_detected` („Mise splněna“). Podmíněný update = při souběhu jen jeden milník.
- Takový milník „čeká na replay“: nahraný replay se stejným tankem a odznakem M (bitva nejpozději den po detekci) se
  s ním spáruje sám a doplní statistiky bitvy (mapa, datum, poškození…).
"""
from __future__ import annotations

import re
import uuid
from datetime import datetime, timedelta

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import wot_stats_service
import wot_wargaming
from activity_service import log_activity
from domain_events import append_domain_event
from models import WotAccount, WotAccountMastery, WotMilestone, WotReplay, WotVehicleMastery
from time_utils import to_local, today_local, utc_now

AREA = "wot"
PRIMARY = 0  # account_ref hlavního účtu (env WOT_NICKNAME); další účty = wot_accounts.id
MASTERY_MODELS = (WotVehicleMastery, WotAccountMastery)
Mastery = WotVehicleMastery | WotAccountMastery


def mastery_model(ref: int) -> type[Mastery]:
    """Tabulka odznaků účtu: hlavní účet `wot_vehicle_mastery`, další účty `wot_account_mastery` (MRK-173)."""
    return WotVehicleMastery if ref == PRIMARY else WotAccountMastery
SYNC_EVERY = timedelta(minutes=50)  # MRK-146: každý hodinový běh (dřív 6 h), rezerva na posun scheduleru
PAIR_AFTER_DETECTION = timedelta(days=1)   # replay bitvy odehrané po detekci + 1 den = jiné (opakované) M
ACE = 4
MARK_LABELS = {4: "M", 3: "I", 2: "II", 1: "III", 0: "–"}
MARK_NAMES = {4: "Mistr (M)", 3: "1. třída", 2: "2. třída", 1: "3. třída", 0: "bez odznaku"}
ACE_EVENT = "wot.mastery.ace_detected"
NATION_LABELS = {"ussr": "SSSR", "germany": "Německo", "usa": "USA", "france": "Francie", "uk": "Británie",
                 "china": "Čína", "japan": "Japonsko", "czech": "Československo", "sweden": "Švédsko",
                 "poland": "Polsko", "italy": "Itálie", "intunion": "Mezinárodní"}
TYPE_LABELS = {"heavyTank": "TT", "mediumTank": "ST", "lightTank": "LT", "AT-SPG": "TD", "SPG": "SPG"}
PENDING_NOTE = "Zjištěno z Wargaming API – nahraj replay bitvy a statistiky se doplní samy."
ERROR_TEXT = {
    "not_configured": "Wargaming API není na serveru nastavené.",
    "not_found": "Účet s touhle přezdívkou Wargaming nenašel – zkontroluj WOT_NICKNAME a region.",
    "private": "Statistiky účtu jsou skryté – ve hře je zveřejni (Nastavení → Ostatní).",
    "unauthorized": "Wargaming API odmítlo application_id serveru.",
    "rate_limited": "Wargaming API teď omezuje počet požadavků, zkus to za chvíli.",
    "unavailable": "Wargaming API teď neodpovídá.",
    "invalid_response": "Wargaming API vrátilo nečekanou odpověď.",
}


class MasteryError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def norm_name(text: str | None) -> str:
    return re.sub(r"\s+", " ", (text or "").replace("’", "'")).strip().lower()


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() + "Z" if dt else None


# ---------- čtení ----------


def _ace_counts(db: Session) -> dict[str, int]:
    """Počet M milníků podle tanku (normalizovaný název) – tabulka ukáže „M ×3“ i s opakovanými ručními M."""
    out: dict[str, int] = {}
    for (tank,) in db.query(WotMilestone.tank).filter(WotMilestone.milestone_type == "mastery",
                                                       WotMilestone.mastery == "ace"):
        out[norm_name(tank)] = out.get(norm_name(tank), 0) + 1
    return out


def _pending_ids(db: Session) -> set[int]:
    """Milníky z API bez propojeného replaye."""
    linked = {mid for (mid,) in db.query(WotReplay.linked_milestone_id).filter(WotReplay.linked_milestone_id.isnot(None))}
    return {mid for (mid,) in db.query(WotMilestone.id).filter(WotMilestone.source == "api") if mid not in linked}


def row_dict(r: Mastery, aces: dict[str, int], pending: set[int]) -> dict:
    name = r.name or f"Tank {r.tank_id}"
    return {
        "tank_id": r.tank_id, "name": name, "short_name": r.short_name, "tag": r.tag, "tier": r.tier,
        "nation": r.nation, "nation_label": NATION_LABELS.get(r.nation or "", r.nation),
        "type": r.vehicle_type, "type_label": TYPE_LABELS.get(r.vehicle_type or "", r.vehicle_type),
        "mark": r.mark_of_mastery, "mark_label": MARK_LABELS.get(r.mark_of_mastery, "–"),
        "battles": r.battles, "ace_count": aces.get(norm_name(name), 0),
        "ace_detected_at": _iso(r.ace_detected_at), "ace_milestone_id": r.ace_milestone_id,
        "pending_replay": r.ace_milestone_id is not None and r.ace_milestone_id in pending,
    }


def all_rows(db: Session, account: int = PRIMARY) -> list[Mastery]:
    model = mastery_model(account)
    rows = db.query(model).filter(model.account_ref == account).all()
    # nejvyšší tier a odznak nahoře, pak název – „co mám nejdál“ na první pohled
    return sorted(rows, key=lambda r: (-(r.tier or 0), -r.mark_of_mastery, norm_name(r.name), r.tank_id))


def summary(db: Session, rows: list[Mastery] | None = None, account: int = PRIMARY) -> dict:
    rows = all_rows(db, account) if rows is None else rows
    by_mark = {label: 0 for label in ("M", "I", "II", "III", "–")}
    for r in rows:
        by_mark[MARK_LABELS.get(r.mark_of_mastery, "–")] += 1
    last = max((r.updated_at for r in rows), default=None)
    return {"tanks": len(rows), "with_ace": by_mark["M"], "by_mark": by_mark, "last_synced_at": _iso(last),
            "pending_replays": len(_pending_ids(db))}


def accounts(db: Session) -> list[dict]:
    """Účty pro přepínač: hlavní (env) a další z `wot_accounts`. Přezdívku hlavního účtu API nevrací (je v env)."""
    out = [{"id": PRIMARY, "label": "Hlavní účet", "nickname": None, "primary": True,
            "last_sync_at": None, "last_result": None}]
    for a in db.query(WotAccount).order_by(WotAccount.id).all():
        out.append({"id": a.id, "label": a.nickname, "nickname": a.nickname, "primary": False,
                    "last_sync_at": _iso(a.last_sync_at), "last_result": a.last_result,
                    "message": ERROR_TEXT.get(a.last_result or "")})
    return out


def account_ref(db: Session, raw) -> int:
    """`?account=` z adresy → existující account_ref; neznámý / neplatný → hlavní účet."""
    try:
        ref = int(raw)
    except (TypeError, ValueError):
        return PRIMARY
    return ref if ref != PRIMARY and db.get(WotAccount, ref) is not None else PRIMARY


def overview(db: Session, account: int = PRIMARY) -> dict:
    rows = all_rows(db, account)
    aces, pending = _ace_counts(db), _pending_ids(db)
    return {"config": wot_wargaming.config_status(), "summary": summary(db, rows, account),
            "account": account, "accounts": accounts(db),
            "tanks": [row_dict(r, aces, pending) for r in rows]}


def query(db: Session, *, tier: int | None = None, nation: str | None = None, mastery: str | None = None,
          limit: int = 50, account: str | None = None) -> dict:
    """AI read tool „M-ka po tancích“: spočítaný výsledek z uloženého snapshotu (žádné API, žádné LLM).
    `mastery`: ace | first | second | third | none | without_ace. `account` = přezdívka dalšího účtu (jinak hlavní)."""
    ref, label = PRIMARY, "hlavní účet"
    if account and account.strip():
        a = db.query(WotAccount).filter(func.lower(WotAccount.nickname) == account.strip().lower()).first()
        if a is None:
            return {"error": "unknown_account", "accounts": [x["label"] for x in accounts(db)]}
        ref, label = a.id, a.nickname
    want = {"ace": {4}, "first": {3}, "second": {2}, "third": {1}, "none": {0}, "without_ace": {0, 1, 2, 3}}.get(
        (mastery or "").strip().lower())
    nation_key = (nation or "").strip().lower()
    nation_keys = {k for k, v in NATION_LABELS.items() if nation_key in (k, v.lower())} if nation_key else None
    rows = [r for r in all_rows(db, ref)
            if (tier is None or r.tier == tier)
            and (nation_keys is None or (r.nation or "") in nation_keys)
            and (want is None or r.mark_of_mastery in want)]
    aces, pending = _ace_counts(db), _pending_ids(db)
    limit = max(1, min(int(limit or 50), 200))
    items = [{k: d[k] for k in ("name", "tier", "nation_label", "type_label", "mark_label", "battles", "ace_count")}
             for d in (row_dict(r, aces, pending) for r in rows[:limit])]
    s = summary(db, account=ref)
    return {"source": "Wargaming API (nejvyšší odznak na tank)", "account": label, "last_synced_at": s["last_synced_at"],
            "matching": len(rows), "returned": len(items), "items": items,
            "note": "API zná jen nejvyšší odznak; ace_count = M milníky v Hubu (včetně opakovaných ručních)."}


# ---------- synchronizace ----------


def sync_all(db: Session, client: wot_wargaming.Client | None, *, now: datetime | None = None, force: bool = False,
             user_context: str = "system") -> dict:
    """Hlavní účet a pak každý další (každý s vlastním omezením 1× za 50 min). Výsledek hlavního + `accounts`."""
    out = sync(db, client, now=now, force=force, user_context=user_context)
    out["accounts"] = {a.nickname: sync(db, client, account=a, now=now, force=force, user_context=user_context)["result"]
                       for a in db.query(WotAccount).order_by(WotAccount.id).all()}
    return out


def sync(db: Session, client: wot_wargaming.Client | None, *, account: WotAccount | None = None,
         now: datetime | None = None, force: bool = False, user_context: str = "system") -> dict:
    """Stáhne odznaky všech tanků účtu (bez `account` hlavní). Vrací {"result": ok | skipped | <kód chyby>, ...};
    kvůli API nikdy nevyhazuje. U dalšího účtu si výsledek a čas zapíše do `wot_accounts`."""
    now = now or utc_now()
    if client is None:
        return {"result": "not_configured"}
    ref = account.id if account is not None else PRIMARY
    model = mastery_model(ref)
    existing = {r.tank_id: r for r in db.query(model).filter(model.account_ref == ref).all()}
    newest = max((r.updated_at for r in existing.values()), default=None)
    if not force and newest is not None and newest > now - SYNC_EVERY:
        return {"result": "skipped"}
    try:
        if account is None:
            account_id = client.account_id()
        else:
            account_id = account.wg_account_id or client.account_id(account.nickname)
            account.wg_account_id = account_id
        stats = client.tank_stats(account_id)
        missing = [s["tank_id"] for s in stats if s["tank_id"] not in existing or not existing[s["tank_id"]].name]
        info = client.vehicles(missing) if missing else {}
    except wot_wargaming.WargamingError as err:
        if account is not None:
            account.last_result = err.code
            db.flush()
        return {"result": err.code}
    if account is not None:
        account.last_result, account.last_sync_at = "ok", now
    # MRK-153: statistiky po bitvách – snímek tanků (jen změněné) a osobní hodnocení; chyba hodnocení nic neblokuje
    wot_stats_service.record_tanks(db, stats, now, ref)
    try:
        rating = client.account_rating(account_id)
        wot_stats_service.record_rating(db, rating["global_rating"], rating["battles"], now, ref)
    except wot_wargaming.WargamingError:
        pass
    baseline = not existing  # první synchronizace: stará M bez data, žádné milníky
    changed, new_aces = 0, []
    # kdy tank naposledy viděla synchronizace (před tímto během) – M zapsané od té doby je tahle bitva (Codex #116)
    seen_before = {tid: r.updated_at for tid, r in existing.items()}
    for s in stats:
        row = existing.get(s["tank_id"])
        meta = info.get(s["tank_id"])
        if row is None:
            row = _insert(db, s, meta, now, ref)
            if row is None:
                continue  # souběžný sync tank právě vložil – další běh ho uvidí
            changed += 1
            if not baseline and s["mark_of_mastery"] == ACE:
                new_aces.append(row)
            continue
        if meta:
            _apply_meta(row, meta)
        old = row.mark_of_mastery
        if s["battles"] is not None:
            row.battles = s["battles"]
        row.updated_at = now
        if s["mark_of_mastery"] != old:
            # podmíněný update proti načtené hodnotě – souběžný sync přechod nezopakuje
            won = db.query(model).filter(model.id == row.id, model.mark_of_mastery == old).update(
                {model.mark_of_mastery: s["mark_of_mastery"]}, synchronize_session=False) == 1
            if not won:
                db.refresh(row)
                continue
            row.mark_of_mastery = s["mark_of_mastery"]
            changed += 1
            if s["mark_of_mastery"] == ACE and old < ACE:
                new_aces.append(row)
    db.flush()
    for row in new_aces:
        _record_ace(db, row, now, user_context, seen_before.get(row.tank_id), account)
    if changed:
        who = f" ({account.nickname})" if account is not None else ""
        log_activity(db, AREA, "sync", f"WoT odznaky z Wargaming API{who}: {changed} tanků změněno"
                     + (f", nová M: {len(new_aces)}" if new_aces else ""),
                     entity_type="wot_vehicle_mastery", delta={"changed": changed, "new_aces": len(new_aces),
                                                               "baseline": baseline},
                     user_context=user_context, dedupe_key=f"wot:mastery:sync:{uuid.uuid4().hex}")
    return {"result": "ok", "tanks": len(stats), "changed": changed, "new_aces": len(new_aces), "baseline": baseline}


def _apply_meta(row: Mastery, meta: dict) -> None:
    row.name, row.short_name, row.tag = meta["name"], meta["short_name"], meta["tag"]
    row.tier, row.nation, row.vehicle_type = meta["tier"], meta["nation"], meta["type"]


def _insert(db: Session, s: dict, meta: dict | None, now: datetime, ref: int = PRIMARY) -> Mastery | None:
    try:
        with db.begin_nested():
            row = mastery_model(ref)(account_ref=ref, tank_id=s["tank_id"], mark_of_mastery=s["mark_of_mastery"],
                                    battles=s["battles"], updated_at=now)
            if meta:
                _apply_meta(row, meta)
            db.add(row)
            db.flush()
        return row
    except IntegrityError:
        return None


def _milestone_account(db: Session, m: WotMilestone) -> int | None:
    """Čí je M: účet hráče z propojeného replaye. Bez replaye s hráčem (ruční zápis, starší replay) = hlavní účet –
    před dalšími účty patřilo všechno jemu. Replay cizího hráče → None (nepatří žádnému účtu)."""
    players = [p for (p,) in db.query(WotReplay.player_name).filter(WotReplay.linked_milestone_id == m.id,
                                                                    WotReplay.player_name.isnot(None))]
    if not players:
        return PRIMARY
    return account_for_player(db, players[0])


def _already_recorded(db: Session, row: Mastery, since: datetime | None) -> WotMilestone | None:
    """M tohoto tanku zapsané od minulé synchronizace (z replaye nebo ručně) = tatáž bitva, kterou API teď hlásí.

    API přešlo na Ace poprvé, takže dřív než minulá synchronizace (kdy ještě hlásila méně) M neexistovalo – starší
    záznam je jiná bitva. Bez data minulé synchronizace (nový tank) stačí jakýkoli den kolem detekce.
    Jen M stejného účtu (Codex review #149): M z replaye druhého účtu není M hlavního účtu.
    """
    names = {norm_name(row.name), norm_name(row.short_name)} - {""}
    if not names:
        return None
    since_day = to_local(since - PAIR_AFTER_DETECTION).date() if since else None
    taken = {mid for model in MASTERY_MODELS for (mid,) in db.query(model.ace_milestone_id).filter(
        model.ace_milestone_id.isnot(None))}
    rows = (db.query(WotMilestone).filter(WotMilestone.milestone_type == "mastery", WotMilestone.mastery == "ace")
            .order_by(WotMilestone.id.desc()).all())
    for m in rows:
        if m.id in taken or norm_name(m.tank) not in names:
            continue
        when = m.played_on or (to_local(m.created_at).date() if m.created_at else None)
        if since_day is not None and (when is None or when < since_day):
            continue
        if _milestone_account(db, m) == row.account_ref:
            return m
    return None


def _record_ace(db: Session, row: Mastery, now: datetime, user_context: str,
                seen_before: datetime | None = None, account: WotAccount | None = None) -> None:
    """Nové M tanku → milník „čeká na replay“ (+ cíl M-ka celkem) a doménová událost pro „Mise splněna“.
    Když už stejné M zapsal replay / ručně (pořadí replay → API), API řádek se jen připojí (Codex review #116)."""
    import wot_service  # líně: wot_service → goal_history_service → … (bez cyklu při importu modulu)

    existing = _already_recorded(db, row, seen_before)
    if existing is not None:
        row.ace_detected_at = now
        row.ace_milestone_id = existing.id
        db.flush()
        return

    m = wot_service.create_milestone(db, {
        "tank": row.name or f"Tank {row.tank_id}", "mastery": "ace", "played_on": today_local(now).isoformat(),
        "notes": PENDING_NOTE + (f" Účet: {account.nickname}." if account is not None else ""),
    }, user_context=user_context)
    m.source = "api"
    row.ace_detected_at = now
    row.ace_milestone_id = m.id
    db.flush()
    append_domain_event(db, event_type=ACE_EVENT, aggregate_type="milestone", aggregate_id=m.id, now=now,
                        payload={"milestone_id": m.id, "tank_id": row.tank_id, "tier": row.tier,
                                 "account_ref": row.account_ref})


# ---------- lidský název tanku u replaye (MRK-159) ----------

NAMES_FETCH_EVERY = timedelta(hours=24)  # celá Tankopedie se pro neznámé tagy stahuje nejvýš 1× denně
_names_fetched_at: datetime | None = None  # v paměti procesu; po restartu se smí stáhnout hned


def _split_tag(tank_tag: str | None) -> tuple[str, str]:
    """„france:F147_AMX29_Belier" → („france", „f147_amx29_belier"); bez národa → („", tag)."""
    raw = (tank_tag or "").strip().lower()
    nation, _, tag = raw.rpartition(":")
    return nation, tag


def tank_name_for_tag(db: Session, tank_tag: str | None) -> str | None:
    """Název vozidla z tabulky tanků (Wargaming API) podle tagu z hlavičky replaye. Bez sítě; nejednoznačné → None."""
    nation, tag = _split_tag(tank_tag)
    if not tag:
        return None
    rows = [r for model in MASTERY_MODELS
            for r in db.query(model).filter(func.lower(model.tag) == tag, model.name.isnot(None)).all()]
    names = {r.name for r in rows if not nation or not r.nation or r.nation.lower() == nation}
    return names.pop() if len(names) == 1 else None


def fill_replay_tank_names(db: Session, client: wot_wargaming.Client | None, *, now: datetime | None = None,
                           user_context: str = "system") -> dict:
    """Doplní název tanku replayům, které mají jen technický tag (nahrané z PC, MRK-158). Nejdřív z tabulky tanků,
    zbytek z celé Tankopedie (nejvýš 1× denně). Ručně zadaný název nikdy nepřepíše (podmíněný update na NULL)."""
    global _names_fetched_at
    now = now or utc_now()
    rows = db.query(WotReplay).filter(WotReplay.tank_name.is_(None), WotReplay.tank_tag.isnot(None)).all()
    if not rows:
        return {"result": "ok", "filled": 0}
    names = {r.id: tank_name_for_tag(db, r.tank_tag) for r in rows}
    missing = [r for r in rows if not names[r.id]]
    fetched = False
    if missing and client is not None and (_names_fetched_at is None or now - _names_fetched_at >= NAMES_FETCH_EVERY):
        _names_fetched_at = now
        try:
            catalog = client.all_vehicle_names()
        except wot_wargaming.WargamingError:
            catalog = {}
        fetched = True
        for r in missing:
            nation, tag = _split_tag(r.tank_tag)
            names[r.id] = catalog.get(f"{nation}:{tag}")
    filled = []
    for r in rows:
        name = names.get(r.id)
        if not name:
            continue
        won = db.query(WotReplay).filter(WotReplay.id == r.id, WotReplay.tank_name.is_(None)).update(
            {WotReplay.tank_name: name}, synchronize_session=False) == 1
        if won:
            filled.append(r.id)
    if filled:
        db.expire_all()
        log_activity(db, AREA, "update", f"WoT replaye: doplněn název tanku u {len(filled)}",
                     entity_type="WotReplay", delta={"filled": len(filled), "replay_ids": filled[:50]},
                     user_context=user_context, dedupe_key=f"wot:replay:tank_names:{uuid.uuid4().hex}")
    return {"result": "ok", "filled": len(filled), "catalog_fetched": fetched}


# ---------- párování replaye ----------


def _replay_tag(r: WotReplay) -> str:
    return (r.tank_tag or "").split(":", 1)[-1].strip().lower()


def account_for_player(db: Session, player_name: str | None) -> int | None:
    """Hráč z hlavičky replaye → account_ref (hlavní = 0, další účet = id). None = cizí hráč / neznámý účet."""
    name = (player_name or "").strip().lower()
    if not name:
        return None
    cfg = wot_wargaming.load_config()
    if cfg is not None and cfg.nickname.lower() == name:
        return PRIMARY
    a = db.query(WotAccount).filter(func.lower(WotAccount.nickname) == name).first()
    return a.id if a is not None else None


def pending_match(db: Session, r: WotReplay, player_name: str | None = None) -> WotMilestone | None:
    """Čekající M milník z API pro tenhle replay: stejný tank (tag z hlavičky, jinak název), odznak M a bitva
    nejpozději den po detekci (pozdější bitva = opakované M, to se nepáruje). Jinak None.
    Se známým hráčem z hlavičky (`player_name`, jinak uložený `r.player_name`) jen milník jeho účtu; replay cizího
    hráče se nepáruje vůbec."""
    player_name = player_name or r.player_name
    if r.mastery != "ace" or r.linked_milestone_id is not None:
        return None
    pending = _pending_ids(db)
    if not pending:
        return None
    if player_name:
        ref = account_for_player(db, player_name)
        if ref is None:
            return None
        model = mastery_model(ref)
        candidates = db.query(model).filter(model.ace_milestone_id.in_(pending), model.account_ref == ref).all()
    else:
        candidates = [row for model in MASTERY_MODELS
                      for row in db.query(model).filter(model.ace_milestone_id.in_(pending)).all()]
    tag, name = _replay_tag(r), norm_name(r.tank_name)
    for row in candidates:
        same = (tag and (row.tag or "").lower() == tag) or (name and name in {norm_name(row.name), norm_name(row.short_name)})
        if not same:
            continue
        if r.played_at and row.ace_detected_at and r.played_at > row.ace_detected_at + PAIR_AFTER_DETECTION:
            continue
        return db.get(WotMilestone, row.ace_milestone_id)
    return None


def fill_from_replay(db: Session, m: WotMilestone, r: WotReplay, *, user_context: str = "manual") -> WotMilestone:
    """Doplní čekající milník údaji z replaye a propojí je (v transakci volajícího)."""
    if r.map_name:
        m.map_name = r.map_name
    if r.played_at:
        m.played_on = to_local(r.played_at).date()
    for field in ("damage", "assist", "kills", "base_xp"):
        if getattr(r, field) is not None:
            setattr(m, field, getattr(r, field))
    if m.notes == PENDING_NOTE:
        m.notes = None
    m.updated_at = utc_now()
    r.linked_milestone_id = m.id
    db.flush()
    log_activity(db, AREA, "update", f"M na {m.tank} doplněno z replaye", entity_type="WotMilestone", entity_id=m.id,
                 delta={"event": "wot_mastery_replay_paired", "replay_id": r.id}, user_context=user_context,
                 dedupe_key=f"wot:mastery:paired:{m.id}:{r.id}")
    return m
