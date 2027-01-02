"""Příspěvky procvičovacích testů (MRK-239) do globálních agregátorů – vyhledávání, změny a REST.

Bez AI kontextu a bez AI návrhů otázek (volitelná část issue – navazující krok s pending action a potvrzením).
"""
from __future__ import annotations

from module_contracts import (
    ChangeSource, EntityRef, ModuleIntegrations, SearchSource, StudyProgressMetric, StudyProgressPart,
    StudyProgressRequest, StudyProgressSource, StudyProgressTopic, activity_changes, event_changes,
)
from modules.quizzes.models import QuizAttempt, QuizAttemptItem, QuizQuestion
from modules.quizzes.service import weak_topics
from text_utils import format_date_cz
from time_utils import to_local
from modules.quizzes.router import router
from text_utils import join_parts, plural_cz

ROW_LIMIT = 500
EVENTS = ("quizzes.attempt.finished",)


def search_quizzes(db, q):
    for x in db.query(QuizQuestion).order_by(QuizQuestion.id).limit(ROW_LIMIT).all():
        title = x.prompt if len(x.prompt) <= 90 else x.prompt[:89] + "…"
        yield ("quiz_question", x.id, title, join_parts("Otázka k procvičení", x.topic or "",
                                                       "" if x.active else "archivovaná"),
               "test otazka procvicovani", "quizzes", f"/quizzes?question={x.id}")


HISTORY_MAX = 5


def study_progress(req: StudyProgressRequest) -> StudyProgressPart | None:
    """MRK-266: otázky předmětu zkoušky a dokončené pokusy s nimi. Existence materiálu = aktivní otázky v bance
    (i bez pokusu – „dosud neprocvičeno“); výsledky z dokončených pokusů jsou nezávislé (předmět položky = předmět
    její otázky, smazaná otázka → předmět pokusu). Témata a „slabé“ podle `weak_topics` (stejné jako na /quizzes);
    starší pokusy se jen vypíšou, nic se nepřepočítává ani nemaže."""
    if req.subject_id is None:
        return None
    bank = (req.db.query(QuizQuestion.topic)
            .filter(QuizQuestion.subject_id == req.subject_id, QuizQuestion.active.is_(True)).all())
    rows = (req.db.query(QuizAttemptItem, QuizAttempt, QuizQuestion.subject_id)
            .join(QuizAttempt, QuizAttempt.id == QuizAttemptItem.attempt_id)
            .outerjoin(QuizQuestion, QuizQuestion.id == QuizAttemptItem.question_id)
            .filter(QuizAttempt.status == "finished", QuizAttemptItem.is_correct.isnot(None))
            .order_by(QuizAttemptItem.answered_at, QuizAttemptItem.id).all())
    items, attempts = [], {}
    for it, a, q_subject in rows:
        if (q_subject if it.question_id is not None and q_subject is not None else a.subject_id) == req.subject_id:
            items.append(it)
            attempts[a.id] = a
    if not items and not bank:
        return None
    ordered = sorted(attempts.values(), key=lambda a: (a.finished_at, a.id), reverse=True)
    practiced = weak_topics(items)

    def text(t: dict) -> str:
        return f"{t['recent_correct']}/{t['questions']} naposledy správně ({t['recent_pct']} %)"

    def fresh(n: int) -> str:
        return f"{n} {plural_cz(n, 'otázka', 'otázky', 'otázek')}, dosud neprocvičeno"

    # Témata z banky, ke kterým ještě není žádná odpověď (párování jako v souhrnu: velikost písmen a mezery).
    seen = {" ".join((t["topic"] or "").split()).casefold() for t in practiced}
    unpracticed: dict[str, list[str]] = {}
    for (topic,) in bank:
        name = (topic or "").strip()
        if " ".join(name.split()).casefold() not in seen:
            unpracticed.setdefault(" ".join(name.split()).casefold(), []).append(name)
    untopiced = next((text(t) for t in practiced if t["topic"] is None), None)
    if untopiced is None and "" in unpracticed:
        untopiced = fresh(len(unpracticed[""]))

    metrics = [StudyProgressMetric("Otázky v bance", str(len(bank))),
               StudyProgressMetric("Dokončené testy", str(len(ordered)))]
    if ordered:
        last = ordered[0]
        metrics += [StudyProgressMetric("Poslední test", f"{last.correct_count}/{last.question_count} ({last.score_pct} %)"),
                    StudyProgressMetric("Odpovědi k předmětu",
                                        f"{sum(1 for i in items if i.is_correct)}/{len(items)} správně")]
    return StudyProgressPart(
        key="quizzes", label="Testy", href="/quizzes",
        metrics=tuple(metrics),
        topics=(*(StudyProgressTopic(t["topic"], text(t), weak=t["weak"]) for t in practiced if t["topic"]),
                *(StudyProgressTopic(names[0], fresh(len(names))) for key, names in sorted(unpracticed.items()) if key)),
        untopiced=untopiced,
        history=tuple(StudyProgressMetric(format_date_cz(to_local(a.finished_at).date()),
                                          f"{a.correct_count}/{a.question_count} ({a.score_pct} %)")
                      for a in ordered[:HISTORY_MAX]),
    )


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
    study_progress=(StudyProgressSource("quizzes", 30, study_progress),),
    routers=(router,),
)
