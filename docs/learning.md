# Vzdělávání mimo školu – dovednosti a certifikace (MRK-253)

Evidence samostatného učení (IT kurzy, certifikace, dovednosti) **bez zakládání fiktivních školních předmětů**.
Modul `learning` (balíček `backend/modules/learning/`, `frontend/modules/learning/`), stránka `/learning` v menu
„Další" jako **Vzdělávání**. Migrace `0055_learning` (jen nové tabulky).

## Data

| tabulka | pole | poznámka |
|---|---|---|
| `learning_items` | druh (`skill` / `course` / `certification`), název, poskytovatel, stav (`planned`, `in_progress`, `paused`, `completed`, `dropped` – `statuses.LEARNING_*`), odkaz (doklad / kurz), číslo certifikátu, `goal_id`, začátek, dokončení, platnost, poznámka | archivace `archived_at`, nic se nemaže |
| `learning_milestones` | položka, název, `evidence_url`, `done_on` (splněno = vyplněný den), pořadí | ověřitelné kroky (modul, test, projekt) |
| `learning_time_entries` | položka, pražský den, minuty (1–1440), poznámka | čas se zapisuje ručně, nikdy do budoucnosti |

Každý zápis jde do Aktivity ve stejné transakci (`entity_type = learning_item`). Milník a zápis času jde smazat
(s auditem), položka jen archivovat.

## Chování

- **Postup** počítá kód: splněné milníky / všechny (bez milníků žádná procenta – nic se neodhaduje), součet minut
  celkem a za posledních 30 dní, počet dokončených letos, platnost certifikátu (`valid_days`, `expired`).
- **Stav** se mění jen akcí `POST /learning/items/{id}/status` s `expected_status` (stav, který uživatel viděl;
  jinak 409). Dokončení je fakt `learning.item.completed`, splnění milníku `learning.milestone.completed`
  ([domain-events.md](domain-events.md)); Aktivita je jejich projekce. Vrácení (znovu otevřít) je jen Aktivita.
  Založení položky rovnou jako „dokončeno" = zápis dřívějšího kurzu, bez události.
- **Cíl**: položka se může navázat na existující otevřený cíl (ne finanční – MRK-60). Postup cíle se nepřepisuje.
- **Vyhledávání**: název, poskytovatel, číslo certifikátu i názvy milníků → `/learning?item=…` (otevře detail).
- **Export** (MRK-241): `learning_items`, `learning_milestones`, `learning_time` (období podle `day`). Odkazy
  (`url`, `evidence_url`) export podle kontraktu nevypisuje (žádné URL v exportu).

## Hranice

- **Škola (ČZU)**: modul nečte ani nepřepisuje předměty, zkoušky ani kredity.
- **Osobní projekty (MRK-234)** zatím v `main` nejsou – propojení s projektem přibude, až modul projektů vznikne
  (sloupec + migrace v navazujícím issue). Do té doby se kurz propojuje s cílem.
- **AI**: modul nemá `ai_context` ani AI tooly (navazující krok s pending action a potvrzením). Žádná placená API.
- **Dnes / Denní přehled**: zatím ne (končící platnost certifikátu jako upozornění = možný navazující krok).

## Testy

`backend/tests/test_learning.py` (služba, validace, stale check, události + rollback, milníky, čas, cíl, škola
nedotčena, vyhledávání, export, REST, vypnutí modulu, auth), `frontend/modules/learning/lib.test.mjs`
(čas, odkazy, formulář, texty, manifest).
