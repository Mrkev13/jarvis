"""Hlídací pravidlo Předplatného `life_admin.renewal_soon`: obnova předplatného zítra (Proactive Engine, bez AI).

Aktivní předplatné, jehož další platba je za 1 až `days_ahead` dní (výchozí 1 = zítra). Upozornění nese jen název,
datum a případné „zrušit do“ – **bez částky**: upozornění čte i AI kontext a částky předplatných do LLM nejdou
(MRK-60). Dnešní a prošlou platbu ukazuje Dnes (odškrtnutí), proto je pravidlo nehlásí. Po posunu `next_charge`
(zaplaceno) nebo archivaci engine upozornění sám vyřeší.
"""
from __future__ import annotations

from datetime import timedelta

from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.life_admin.models import LifeSubscription
from text_utils import format_date_cz, plural_cz
from time_utils import local_day_bounds_utc

DAYS_RANGE = (1, 14)


def _when(days: int) -> str:
    return "zítra" if days == 1 else f"za {days} {plural_cz(days, 'den', 'dny', 'dní')}"


def renewal_alerts(ctx: WatchContext) -> list[WatchAlert]:
    days = int(min(DAYS_RANGE[1], max(DAYS_RANGE[0], ctx.params.get("days_ahead", 1))))
    rows = (ctx.db.query(LifeSubscription)
            .filter(LifeSubscription.active.is_(True), LifeSubscription.archived_at.is_(None),
                    LifeSubscription.next_charge >= ctx.today + timedelta(days=1),
                    LifeSubscription.next_charge <= ctx.today + timedelta(days=days))
            .order_by(LifeSubscription.next_charge, LifeSubscription.id).all())
    out = []
    for s in rows:
        left = (s.next_charge - ctx.today).days
        cancel = (f" Zrušit jde do {format_date_cz(s.cancel_by)}." if s.cancel_by and s.cancel_by >= ctx.today else "")
        out.append(WatchAlert(
            dedupe_key=f"subscription_renewal:{s.id}:{s.next_charge.isoformat()}", area="life_admin",
            title=f"Předplatné se obnoví {_when(left)}: {s.name}",
            message=f"Další platba {format_date_cz(s.next_charge)}. Chceš ho dál?{cancel}",
            severity="info", notification_type="subscription_renewal", source_type="life_subscription",
            source_id=s.id, action_url=f"/life-admin?subscription={s.id}",
            expires_at=local_day_bounds_utc(s.next_charge)[0],  # v den platby přebírá Dnes
        ))
    return out


RENEWAL_RULE = WatchRule(
    id="life_admin.renewal_soon", label="Obnova předplatného",
    description="Předplatné se brzy obnoví (výchozí zítra) – čas rozhodnout, jestli ho chceš dál.",
    area="life_admin", evaluate=renewal_alerts, severity="info", interval_minutes=60, cooldown_hours=24,
    push=False, params={"days_ahead": 1},
)
