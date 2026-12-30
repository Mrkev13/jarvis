"""Příspěvky procvičovacích testů (MRK-239) do globálních agregátorů – vyhledávání, změny a REST.

Bez AI kontextu a bez AI návrhů otázek (volitelná část issue – navazující krok s pending action a potvrzením).
"""
from __future__ import annotations

from module_contracts import ChangeSource, EntityRef, ModuleIntegrations, SearchSource, activity_changes, event_changes
from modules.quizzes.models import QuizQuestion
from modules.quizzes.router import router
from text_utils import join_parts

ROW_LIMIT = 500
EVENTS = ("quizzes.attempt.finished",)


def search_quizzes(db, q):
    for x in db.query(QuizQuestion).order_by(QuizQuestion.id).limit(ROW_LIMIT).all():
        title = x.prompt if len(x.prompt) <= 90 else x.prompt[:89] + "…"
        yield ("quiz_question", x.id, title, join_parts("Otázka k procvičení", x.topic or "",
                                                       "" if x.active else "archivovaná"),
               "test otazka procvicovani", "quizzes", f"/quizzes?question={x.id}")


INTEGRATIONS = ModuleIntegrations(
    changes=(ChangeSource(
        "quizzes", areas=frozenset({"quizzes"}),
        from_event=event_changes({"attempt": "/quizzes?attempt={id}"},
                                 {"quizzes.attempt.finished": "Procvičovací test dokončen"}),
        from_activity=activity_changes({"quiz_question": "/quizzes?question={id}",
                                        "quiz_attempt": "/quizzes?attempt={id}"}, "/quizzes"),
    ),),
    search=(SearchSource("quizzes", 35, search_quizzes),),
    entity_refs=(EntityRef("quiz_question", "/quizzes?question={id}"), EntityRef("quiz_attempt", "/quizzes?attempt={id}")),
    routers=(router,),
)
