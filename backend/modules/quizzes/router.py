"""REST procvičovacích testů (MRK-239) – `/quizzes/*`. Auth a brána vypnutého modulu (404) platí automaticky:
router se připojuje přes `ModuleIntegrations.routers` a dědí globální dependencies aplikace."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from modules.quizzes import service

router = APIRouter(prefix="/quizzes", tags=["quizzes"])


class QuestionWrite(BaseModel):
    kind: str = "open"
    prompt: str
    answer: str | None = None
    choices: list[str] | None = None
    correct_choice: int | None = None
    subject_id: int | None = None
    topic: str | None = None
    material_id: int | None = None
    source_note: str | None = None


class AttemptStart(BaseModel):
    subject_id: int | None = None
    topic: str | None = None
    size: int | None = None


class AnswerWrite(BaseModel):
    item_id: int
    choice: int | None = None
    text: str | None = None
    self_correct: bool | None = None


class AttemptFinish(BaseModel):
    answers: list[AnswerWrite] = []


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.QuizError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


@router.get("")
def quizzes_overview():
    return _run(service.overview)


@router.post("/questions")
def create_question(body: QuestionWrite):
    return _run(lambda db: {"id": service.save_question(db, None, **body.model_dump(), user_context="manual").id})


@router.put("/questions/{question_id}")
def update_question(question_id: int, body: QuestionWrite):
    def run(db):
        q = service.save_question(db, question_id, **body.model_dump(), user_context="manual")
        return {"id": q.id, "revision": q.revision}
    return _run(run)


@router.post("/questions/{question_id}/archive")
def archive_question(question_id: int):
    return _run(lambda db: {"id": service.set_question_active(db, question_id, False, user_context="manual").id})


@router.post("/questions/{question_id}/restore")
def restore_question(question_id: int):
    return _run(lambda db: {"id": service.set_question_active(db, question_id, True, user_context="manual").id})


@router.post("/attempts")
def start_attempt(body: AttemptStart):
    def run(db):
        a = service.start_attempt(db, **body.model_dump(), user_context="manual")
        db.flush()
        return service.attempt_detail(db, a.id)
    return _run(run)


@router.get("/attempts/{attempt_id}")
def attempt_detail(attempt_id: int):
    return _run(lambda db: service.attempt_detail(db, attempt_id))


@router.post("/attempts/{attempt_id}/finish")
def finish_attempt(attempt_id: int, body: AttemptFinish):
    def run(db):
        service.finish_attempt(db, attempt_id, [a.model_dump() for a in body.answers], user_context="manual")
        db.flush()
        return service.attempt_detail(db, attempt_id)
    return _run(run)
