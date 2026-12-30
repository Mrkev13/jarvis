# Kartičky (MRK-238)

Studijní kartičky a opakování – modul `flashcards` (`backend/modules/flashcards/`, stránka `/flashcards`).

## Data (migrace `0050_flashcards`)

- `flashcard_decks` – sada: název, volitelně předmět (`subjects`) a téma. Archivace místo mazání.
- `flashcards` – otázka / odpověď, téma, volitelný odkaz na **existující** materiál z Moodle (`study_materials`,
  validace 422 na neexistující id – žádný vymyšlený zdroj) a poznámka „kde v materiálu“. Stav plánu:
  `interval_days`, `ease_permille` (celé číslo, 2500 = 2,5), `repetitions`, `reviews_total`, `due_on` (pražský den).
- `flashcard_reviews` – neměnná historie opakování (hodnocení, interval a ease před/po, nový termín).

## Plán opakování (deterministický, bez modelu)

`service.schedule(interval, ease, repetitions, grade)`:

| hodnocení | interval | ease | řada |
|---|---|---|---|
| `again` (Nevím) | 0 → znovu dnes | −200 | 0 |
| `hard` (Těžké) | ×1,2 (min. 1) | −150 | +1 |
| `good` (Vím) | 1, 3, pak × ease | beze změny | +1 |
| `easy` (Snadné) | 4, pak × ease × 1,3 | +150 | +1 |

Ease 1300–3500, interval nejvýš 365 dní. Zvládnutá kartička = interval ≥ 21 dní. Úprava textu plán nemění.

## Zápis a audit

- Opakování: `POST /flashcards/cards/{id}/review {grade, expected_reviews}` – `expected_reviews` je povinný stale
  check (dvojklik / zastaralá karta → 409, opakování se nezapíše dvakrát). Fakt `flashcards.card.reviewed`
  (Aktivita je jeho projekce) + řádek historie ve stejné transakci.
- Sady a kartičky: create / update / archive / restore přes `log_activity` (úpravy s časem v dedupe klíči).

## Napojení

- Dnes: sada s kartičkami k opakování → „Opakovat: <sada>“ (odkaz rovnou do procvičování).
- Vyhledávání: sady a kartičky. Změny: opakování a úpravy.
- Bez `ai_context` a bez AI návrhů kartiček (volitelná část issue – samostatný krok s pending action a potvrzením).
