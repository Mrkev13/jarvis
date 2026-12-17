"""Další WoT účty (druhý účet hráče) – přidání a odebrání. Bez LLM, jen veřejná data Wargaming API.

Hlavní účet zůstává v env `WOT_NICKNAME` (`account_ref = 0`). Další účet se přidá přezdívkou: Wargaming ji ověří
(`account/list`, přesná shoda), uloží se `wg_account_id` a první synchronizace proběhne hned (výchozí stav – stará M
nezakládají milníky). Odznaky, statistiky a hodnocení se pak synchronizují každou hodinu jako u hlavního účtu.
Odebrání smaže jen kopie dat z API (odznaky, snímky); milníky, replaye a cíle zůstanou.
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import func
from sqlalchemy.orm import Session

import wot_mastery_service
import wot_wargaming
from activity_service import log_activity
from models import WotAccount, WotAccountMastery, WotAccountSnapshot, WotTankSnapshot
from time_utils import utc_now

MAX_EXTRA_ACCOUNTS = 3


class AccountsError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def add(db: Session, nickname: str, client: wot_wargaming.Client | None, *, now: datetime | None = None,
        user_context: str = "manual") -> WotAccount:
    now = now or utc_now()
    nickname = (nickname or "").strip()
    if not wot_wargaming.NICKNAME_RE.match(nickname):
        raise AccountsError(400, "invalid_nickname", "Přezdívka má 3–24 znaků (písmena, číslice, podtržítko).")
    if client is None:
        raise AccountsError(409, "not_configured", wot_mastery_service.ERROR_TEXT["not_configured"])
    if client.cfg.nickname.lower() == nickname.lower():
        raise AccountsError(409, "duplicate", "Tohle je hlavní účet.")
    if db.query(WotAccount).filter(func.lower(WotAccount.nickname) == nickname.lower()).first() is not None:
        raise AccountsError(409, "duplicate", "Tenhle účet už v Hubu je.")
    if db.query(WotAccount).count() >= MAX_EXTRA_ACCOUNTS:
        raise AccountsError(409, "limit", f"Nejvýš {MAX_EXTRA_ACCOUNTS} další účty.")
    try:
        wg_id = client.account_id(nickname)
    except wot_wargaming.WargamingError as err:
        msg = ("Účet s touhle přezdívkou Wargaming nenašel." if err.code == "not_found"
               else wot_mastery_service.ERROR_TEXT.get(err.code, "Wargaming API teď neodpovídá."))
        raise AccountsError(404 if err.code == "not_found" else 502, err.code, msg) from None
    a = WotAccount(nickname=nickname, wg_account_id=wg_id, created_at=now)
    db.add(a)
    db.flush()
    log_activity(db, "wot", "create", f"WoT: přidán další účet {nickname}", entity_type="wot_account", entity_id=a.id,
                 user_context=user_context, dedupe_key=f"wot:account:add:{a.id}")
    wot_mastery_service.sync(db, client, account=a, now=now, force=True, user_context=user_context)
    return a


def remove(db: Session, account_id: int, *, user_context: str = "manual") -> None:
    a = db.get(WotAccount, account_id)
    if a is None:
        raise AccountsError(404, "not_found", "Účet nenalezen.")
    for model in (WotAccountMastery, WotTankSnapshot, WotAccountSnapshot):
        db.query(model).filter(model.account_ref == a.id).delete(synchronize_session=False)
    nickname = a.nickname
    db.delete(a)
    db.flush()
    log_activity(db, "wot", "delete", f"WoT: odebrán další účet {nickname}", entity_type="wot_account",
                 entity_id=account_id, user_context=user_context, dedupe_key=f"wot:account:remove:{account_id}")
