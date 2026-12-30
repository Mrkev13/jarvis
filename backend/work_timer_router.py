"""MRK-240: REST časovače směny (`/work/timer`) pro Hub na PC i telefonu.

Session auth a brána vypnutého modulu Práce platí automaticky (globální dependencies v main.py). Drak volá
tutéž službu přes `/device/agent/work-timer` s tokenem zařízení (modules/computer/router.py).
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
import work_timer

router = APIRouter(prefix="/work/timer", tags=["work"])


class TimerRef(BaseModel):
    timer_id: str | None = None


class FinishBody(TimerRef):
    project: str = ""
    hourly_rate: float = 0.0
    description: str = ""
    hours: float | None = None  # ruční korekce naměřené doby


def _run(fn):
    db = database.SessionLocal()
    try:
        return fn(db)
    except work_timer.TimerError as err:
        raise HTTPException(status_code=err.status, detail=err.message) from None
    finally:
        db.close()


@router.get("")
def timer_state():
    return _run(lambda db: work_timer.view(db))


@router.post("/start")
def timer_start():
    return _run(lambda db: work_timer.start(db))


@router.post("/pause")
def timer_pause(body: TimerRef):
    return _run(lambda db: work_timer.pause(db, body.timer_id))


@router.post("/resume")
def timer_resume(body: TimerRef):
    return _run(lambda db: work_timer.resume(db, body.timer_id))


@router.post("/discard")
def timer_discard(body: TimerRef):
    return _run(lambda db: work_timer.discard(db, body.timer_id))


@router.post("/finish")
def timer_finish(body: FinishBody):
    return _run(lambda db: work_timer.finish(
        db, body.timer_id, project=body.project, hourly_rate=body.hourly_rate, description=body.description,
        hours=body.hours,
    ))
