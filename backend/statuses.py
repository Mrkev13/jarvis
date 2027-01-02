"""Kanonické stavy záznamů – jediné místo pravdy (Roadmap 3.5).

Stavy jsou volné řetězce (UI, AI i starší data používají české i anglické hodnoty), proto se porovnávají
vždy po `norm()` (ořez + malá písmena). Nové moduly importují odsud; nedefinují vlastní seznamy.
"""
from __future__ import annotations

# Úkol je hotový (vše ostatní = otevřený).
ASSIGNMENT_DONE_STATUSES = frozenset({"done", "completed", "hotovo", "closed", "finished"})
# Zkouška je ještě před námi (passed/failed/… = uzavřená).
EXAM_OPEN_STATUSES = frozenset({"upcoming", "scheduled", ""})
# Zkouška je složená (automatické cíle „složené zkoušky").
EXAM_PASSED_STATUSES = frozenset({"passed", "hotovo", "done", "completed", "splneno", "prospel"})
# Cíl neběží: nepočítá se do plánu, upozornění, přehledů ani stagnace.
GOAL_INACTIVE_STATUSES = frozenset({"completed", "cancelled", "paused"})
# AI čtení „otevřených" cílů: pozastavené se ukazují (uživatel se na ně může ptát), skryté jsou jen uzavřené.
GOAL_OPEN_EXCLUDED = frozenset({"completed", "cancelled"})
# Připomínka čeká nebo zazněla a není vyřízená.
REMINDER_ACTIVE_STATUSES = ("scheduled", "fired")
# MRK-221: WoT grind – jen „active“ se počítá do AI kontextu; uzavřený grind se nikde neukazuje jako rozjetý.
GRIND_ACTIVE = "active"
GRIND_COMPLETED = "completed"
GRIND_CLOSED_STATUSES = frozenset({"completed", "done", "cancelled"})
# MFF postava je postavená (automatické cíle).
MFF_BUILT_STATUSES = frozenset({"built", "hotovo", "done", "completed"})


def norm(status) -> str:
    return (status or "").strip().lower()


def is_assignment_done(status) -> bool:
    return norm(status) in ASSIGNMENT_DONE_STATUSES


def is_exam_open(status) -> bool:
    return norm(status) in EXAM_OPEN_STATUSES


def is_goal_inactive(status) -> bool:
    return norm(status) in GOAL_INACTIVE_STATUSES


def is_grind_closed(status) -> bool:
    return norm(status) in GRIND_CLOSED_STATUSES

# MRK-84: druh vzpomínky (Memory.kind). temporary = s datem platnosti (expires_at), po něm se nepoužije.
MEMORY_KINDS = ("fact", "temporary", "decision")
# MRK-111: stav platnosti vzpomínky (Memory.status). considered = zvažovaná možnost (do promptu se štítkem „zvažováno“),
# confirmed = potvrzená dohoda/fakt, cancelled = zrušená, superseded = nahrazená novější vzpomínkou (nastaví jen
# potvrzené nahrazení, ručně ne). cancelled a superseded se do promptu ani do vyhledávání nedostanou.
MEMORY_STATUSES = ("considered", "confirmed", "cancelled", "superseded")
MEMORY_SETTABLE_STATUSES = ("considered", "confirmed", "cancelled")
MEMORY_INVALID_STATUSES = ("cancelled", "superseded")
# MRK-111: odkud vzpomínka je (Memory.source); NULL = vznikla před MRK-111 (neznámý zdroj)
MEMORY_SOURCES = ("chat", "manual", "import")
# MRK-233: osobní úkol (PersonalTask.status). Archivace je zvlášť (`archived_at`), ne stav. Úkol s navázanou
# připomínkou, která je hotová, je hotový i bez vlastního `done` (stav se odvozuje, nikdy nekopíruje).
TASK_OPEN = "open"
TASK_DONE = "done"
TASK_STATUSES = (TASK_OPEN, TASK_DONE)
TASK_PRIORITIES = ("low", "normal", "high")
# MRK-235: položka Inboxu (InboxItem.status). new = nezpracovaná; processed = převedená na záznam (odkaz
# result_type/result_id) nebo ručně vyřízená; archived = odložená bez výsledku (jde vrátit mezi nezpracované).
INBOX_NEW = "new"
INBOX_PROCESSED = "processed"
INBOX_ARCHIVED = "archived"
INBOX_STATUSES = (INBOX_NEW, INBOX_PROCESSED, INBOX_ARCHIVED)
# MRK-234: osobní projekt (PersonalProject.status). Archivace je zvlášť (`archived_at`), ne stav; nic se nemaže.
PROJECT_ACTIVE = "active"
PROJECT_DONE = "done"
PROJECT_STATUSES = (PROJECT_ACTIVE, PROJECT_DONE)

# MRK-254: Hry – stav hry v osobní knihovně (modules/games)
GAME_WISHLIST = "wishlist"
GAME_PLAYING = "playing"
GAME_FINISHED = "finished"
GAME_SHELVED = "shelved"
GAME_STATUSES = (GAME_WISHLIST, GAME_PLAYING, GAME_FINISHED, GAME_SHELVED)
# MRK-252: 3D tisk – stav modelu (Print3dModel.status; archivace zvlášť přes `archived_at`) a pokusu o tisk
# (PrintAttempt.status). Úspěšný pokus udělá z modelu „printed" ve stejné transakci (odvozeno z historie pokusů).
PRINT_MODEL_IDEA = "idea"
PRINT_MODEL_READY = "ready"
PRINT_MODEL_PRINTED = "printed"
PRINT_MODEL_STATUSES = (PRINT_MODEL_IDEA, PRINT_MODEL_READY, PRINT_MODEL_PRINTED)
PRINT_ATTEMPT_PLANNED = "planned"
PRINT_ATTEMPT_PRINTING = "printing"
PRINT_ATTEMPT_SUCCESS = "success"
PRINT_ATTEMPT_FAILED = "failed"
PRINT_ATTEMPT_CANCELLED = "cancelled"
PRINT_ATTEMPT_STATUSES = (PRINT_ATTEMPT_PLANNED, PRINT_ATTEMPT_PRINTING, PRINT_ATTEMPT_SUCCESS, PRINT_ATTEMPT_FAILED,
                          PRINT_ATTEMPT_CANCELLED)
PRINT_ATTEMPT_FINISHED = (PRINT_ATTEMPT_SUCCESS, PRINT_ATTEMPT_FAILED, PRINT_ATTEMPT_CANCELLED)
