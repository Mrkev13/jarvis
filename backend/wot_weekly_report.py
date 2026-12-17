"""MRK-165: týdenní WoT report – v neděli večer jedno oznámení (zvoneček + Web Push) se shrnutím týdne.

Hodinový krok WoT (`ModuleIntegrations.hourly`). V neděli od `REPORT_HOUR` (Europe/Prague) založí oznámení typu
`wot_weekly_report`, nejvýš jedno na týden (klíč `wot_weekly:<pondělí>`). Obsah je jen spočítaný výsledek ze
Statistik (MRK-153), bez AI: bitvy a % výher po účtech (hlavní i další, MRK-149 PR), nejlepší tank týdne,
nová M-ka (milníky s odznakem M odehrané v týdnu) a změna kreditů/zlata/Free XP hlavního účtu. Týden bez jediné
bitvy nic nepošle. Push jde přes `delivery_service` (`WOT_WEEKLY_PUSH`, výchozí zapnuto).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

import wot_stats_service
from models import Notification, WotAccount, WotMilestone
from text_utils import format_num_cz, plural_cz
from time_utils import APP_TZ, to_local, utc_now

NOTIFICATION_TYPE = "wot_weekly_report"
SOURCE_TYPE = "wot_weekly"
REPORT_WEEKDAY = 6   # neděle
REPORT_HOUR = 20     # od 20:00 místního času (hodinový krok → přijde mezi 20 a 21)
TTL = timedelta(days=7)
RESOURCE_TEXT = (("credits", "kredity"), ("gold", "zlato"), ("free_xp", "Free XP"))


def report_key(monday) -> str:
    return f"{SOURCE_TYPE}:{monday.isoformat()}"


def _signed(v: float) -> str:
    return ("+" if v > 0 else "") + format_num_cz(v, 0)


def _battles(n: int) -> str:
    return f"{n} {plural_cz(n, 'bitva', 'bitvy', 'bitev')}"


def _account_line(label: str, s: dict) -> str:
    x = s["summary"]
    line = f"{label}: {_battles(x['battles'])}, výhry {format_num_cz(x['win_rate'], 1)} %, Ø {format_num_cz(x['avg_damage'], 0)} dmg"
    best = s.get("best_tank")
    if best and best.get("battles"):
        line += f", nejlepší {best['name']} (Ø {format_num_cz(best['avg_damage'], 0)})"
    return line


def build(db: Session, now: datetime) -> dict | None:
    """Obsah reportu za posledních 7 dní (období „Týden“ ze Statistik). None = týden bez bitev."""
    accounts = [(wot_stats_service.PRIMARY, "Hlavní účet")] + [
        (a.id, a.nickname) for a in db.query(WotAccount).order_by(WotAccount.id).all()]
    lines, battles = [], 0
    primary = None
    for ref, label in accounts:
        s = wot_stats_service.stats(db, "week", now, ref)
        if ref == wot_stats_service.PRIMARY:
            primary = s
        if s["summary"]["battles"]:
            battles += s["summary"]["battles"]
            lines.append(_account_line(label if len(accounts) > 1 else "Týden", s))
    if not battles:
        return None
    week_from = to_local(now).date() - timedelta(days=6)
    aces = [m.tank for m in db.query(WotMilestone).filter(
        WotMilestone.milestone_type == "mastery", WotMilestone.mastery == "ace",
        WotMilestone.played_on >= week_from).order_by(WotMilestone.played_on, WotMilestone.id).all()]
    if aces:
        lines.append(f"Nová M: {len(aces)} ({', '.join(aces[:4])}{'…' if len(aces) > 4 else ''})")
    changes = []
    for key, text in RESOURCE_TEXT:
        pts = (primary or {}).get("resources", {}).get(key) or []
        if len(pts) > 1 and pts[-1]["value"] != pts[0]["value"]:
            changes.append(f"{text} {_signed(pts[-1]['value'] - pts[0]['value'])}")
    if changes:
        lines.append("Zdroje: " + ", ".join(changes))
    return {"title": f"Týden ve WoT: {_battles(battles)}", "message": "\n".join(lines)}


def weekly_report(db: Session, now: datetime | None = None) -> int:
    """Hodinový krok → 1 = report založen, jinak 0. Nic necommituje. `now` = naive UTC."""
    now = now or utc_now()
    local = now.replace(tzinfo=timezone.utc).astimezone(APP_TZ)
    if local.weekday() != REPORT_WEEKDAY or local.hour < REPORT_HOUR:
        return 0
    key = report_key(local.date() - timedelta(days=6))
    if db.query(Notification.id).filter(Notification.dedupe_key == key).first():
        return 0
    content = build(db, now)
    if content is None:
        return 0
    db.add(Notification(
        area="wot", title=content["title"], message=content["message"], severity="info", read=False,
        created_at=now, expires_at=now + TTL, notification_type=NOTIFICATION_TYPE, source_type=SOURCE_TYPE,
        source_id=None, dedupe_key=key, last_triggered_at=now, resolved=False, action_url="/wot/stats?period=week"))
    db.flush()
    return 1
