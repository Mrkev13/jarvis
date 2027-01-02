# Testy – procvičování z materiálů (MRK-239)

Modul `quizzes` (`backend/modules/quizzes/`, stránka `/quizzes`). Navazuje na materiály z Moodle (MRK-44) a Study
Planner (MRK-172). Vše funguje bez modelu; skóre i slabá témata počítá kód.

## Data (migrace 0051)

| Tabulka | Obsah |
|---|---|
| `quiz_questions` | otázka (`open` / `choice`), vzorová odpověď, 2–6 možností + index správné, předmět, téma, odkaz na existující `study_materials` + poznámka (slajd, kapitola), `revision`, archivace |
| `quiz_attempts` | pokus: filtr (předmět, téma), počet otázek, `in_progress` → `finished`, správně, skóre v % |
| `quiz_attempt_items` | **kopie otázky v okamžiku testu** (text, odpověď, možnosti, téma, zdroj, revize) + odpověď uživatele a `is_correct` |

- Oprava otázky zvýší `revision`, dřívější pokusy čtou svou kopii → historický výsledek se nemění.
- Nic se nemaže: otázky se archivují, pokusy zůstávají.
- Odkaz na materiál jen na existující řádek (`422` jinak) – žádné vymyšlené zdroje.

## Průběh testu

1. `POST /quizzes/attempts {subject_id?, topic?, size}` – výběr je deterministický: naposledy chybně → nikdy neřešené →
   naposledy správně, pak méně odpovědí a id. Uloží kopie otázek.
2. Odpovědi drží klient; `POST /quizzes/attempts/{id}/finish {answers: [{item_id, choice | text + self_correct}]}`
   zapíše všechno najednou. Výběr vyhodnotí kód, otevřenou otázku uživatel po odhalení vzorové odpovědi označí sám.
   Bez odpovědi = špatně. Druhé dokončení → `409`.
3. Událost `quizzes.attempt.finished` (Aktivita je její projekce); založení testu a změny otázek jdou do Aktivity.

## Slabá témata

`GET /quizzes` → `topics`: pro každé téma (ze snapshotu položky) úspěšnost **poslední odpovědi na každou otázku**
(`recent_pct`) a celkové součty. Slabé = `recent_pct` < 70 %. `to_review` = aktivní otázky, které byly naposledy špatně.

## Mimo rozsah (navazující krok)

AI návrhy otázek ze zdrojů (pending action → potvrzení uživatelem). Modul nemá `ai_context`.
