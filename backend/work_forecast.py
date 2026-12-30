"""MRK-269: Práce – skutečný výdělek v měsíci odděleně od orientačního odhadu do konce měsíce.

Deterministický výpočet nad uloženými směnami (`work_sessions`), bez AI a bez Finance (MRK-60):

- **Skutečnost** = směny s datem v měsíci do dneška (pražský den) včetně; výdělek je součet `hodiny × sazba` po
  směnách, takže rozdílné sazby se nikdy neprůměrují do minulosti.
- **Zapsáno dopředu** = směny už uložené v evidenci s datem po dnešku (ty nikdo nevymýšlí) – ukazují se zvlášť.
- **Odhad – průměr:** podle tempa dosavadních odpracovaných dnů (podíl dní se směnou z uplynulých dní × průměr hodin
  na odpracovaný den × zbývající dny); sazba = poslední použitá kladná sazba (změna sazby platí dopředu).
- **Odhad – scénář:** výslovně zadané hodiny do konce měsíce × zadaná nebo poslední sazba.

Datum směny určuje měsíc: směna přes půlnoc (časovač) patří ke dni startu (`work_timer.session_date`), i když
končí v dalším měsíci. Odhad se nikam neukládá, nevytváří budoucí směny a do AI nejde (žádný tool ani kontext).
"""
from __future__ import annotations

import calendar
from dataclasses import dataclass
from datetime import date

from fastapi import APIRouter, HTTPException, Query

import database
from models import WorkSession
from time_utils import today_local

MAX_SCENARIO_HOURS = 744  # 31 × 24
MAX_RATE = 100_000

router = APIRouter(prefix="/work", tags=["work"])


@dataclass(frozen=True)
class Shift:
    day: date
    hours: float
    rate: float


def _money(value: float) -> float:
    return round(value + 0.0, 2)


def _parse_month(value: str | None, today: date) -> tuple[int, int]:
    if not value:
        return today.year, today.month
    try:
        y, m = value.split("-")
        year, month = int(y), int(m)
        date(year, month, 1)
    except (ValueError, TypeError):
        raise HTTPException(status_code=422, detail="Měsíc ve tvaru RRRR-MM.")
    return year, month


def forecast(shifts: list[Shift], today: date, *, year: int | None = None, month: int | None = None,
             scenario_hours: float | None = None, scenario_rate: float | None = None) -> dict:
    """Čistý výpočet (testovatelný bez DB). `today` = pražský dnešek."""
    year, month = year or today.year, month or today.month
    days_in_month = calendar.monthrange(year, month)[1]
    first, last = date(year, month, 1), date(year, month, days_in_month)
    in_month = [s for s in shifts if first <= s.day <= last and s.hours > 0]

    if today < first:
        status, elapsed = "future", 0
    elif today > last:
        status, elapsed = "closed", days_in_month
    else:
        status, elapsed = "current", today.day
    remaining = days_in_month - elapsed

    done = [s for s in in_month if s.day <= today]
    ahead = [s for s in in_month if s.day > today]
    actual_hours = sum(s.hours for s in done)
    actual_earnings = sum(s.hours * s.rate for s in done)
    worked_days = len({s.day for s in done})
    rated = sorted((s for s in shifts if s.rate > 0 and s.day <= max(today, first)), key=lambda s: s.day)
    last_rate = rated[-1].rate if rated else 0.0
    rates = sorted({s.rate for s in done})

    ahead_hours = sum(s.hours for s in ahead)
    ahead_earnings = sum(s.hours * s.rate for s in ahead)

    projection = None
    if status == "current" and remaining > 0 and worked_days > 0:
        avg_hours = actual_hours / worked_days
        day_share = worked_days / elapsed
        # zbývající dny bez těch, na které už je směna zapsaná dopředu (ty se nepočítají dvakrát)
        free_days = remaining - len({s.day for s in ahead})
        hours = max(0.0, day_share * free_days * avg_hours)
        projection = {
            "basis": "average",
            "worked_days": worked_days, "elapsed_days": elapsed, "remaining_days": remaining,
            "free_days": free_days, "avg_hours_per_worked_day": round(avg_hours, 2),
            "worked_day_share": round(day_share, 3),
            "hours": round(hours, 2), "rate": last_rate, "earnings": _money(hours * last_rate),
        }

    scenario = None
    if scenario_hours is not None and status != "closed":
        rate = scenario_rate if scenario_rate is not None else last_rate
        scenario = {"basis": "scenario", "hours": round(scenario_hours, 2), "rate": rate,
                    "earnings": _money(scenario_hours * rate)}

    # Scénář = všechny hodiny, které ještě odpracuješ do konce měsíce, včetně směn zapsaných dopředu – nahrazuje
    # je i projekci (jinak by se zapsané budoucí směny započetly dvakrát). Průměr = zapsané dopředu + volné dny.
    total = None
    if scenario is not None:
        total = {"hours": round(actual_hours + scenario["hours"], 2),
                 "earnings": _money(actual_earnings + scenario["earnings"]), "basis": "scenario"}
    elif projection is not None:
        total = {"hours": round(actual_hours + ahead_hours + projection["hours"], 2),
                 "earnings": _money(actual_earnings + ahead_earnings + projection["earnings"]), "basis": "average"}

    return {
        "month": f"{year:04d}-{month:02d}", "status": status, "today": today.isoformat(),
        "days_in_month": days_in_month,
        "actual": {"hours": round(actual_hours, 2), "earnings": _money(actual_earnings), "shifts": len(done),
                   "worked_days": worked_days, "rates": rates},
        "scheduled_ahead": {"hours": round(ahead_hours, 2), "earnings": _money(ahead_earnings), "shifts": len(ahead)},
        "last_rate": last_rate,
        "projection": projection,
        "scenario": scenario,
        "estimate_total": total,
        "is_estimate": total is not None,
    }


@router.get("/forecast")
def work_forecast(month: str | None = None,
                  scenario_hours: float | None = Query(None, ge=0, le=MAX_SCENARIO_HOURS),
                  scenario_rate: float | None = Query(None, ge=0, le=MAX_RATE)):
    """Read-only: nic nezapisuje, nevytváří směny ani auditní záznam."""
    today = today_local()
    year, mon = _parse_month(month, today)
    db = database.SessionLocal()
    try:
        rows = db.query(WorkSession.date, WorkSession.hours, WorkSession.hourly_rate).all()
    finally:
        db.close()
    shifts = [Shift(d, float(h or 0), float(r or 0)) for d, h, r in rows if d is not None]
    return forecast(shifts, today, year=year, month=mon, scenario_hours=scenario_hours, scenario_rate=scenario_rate)
