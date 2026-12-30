# Osobní projekty – milníky a úkoly (MRK-234)

Větší osobní věci (řidičák, vlastní projekt) rozdělené na milníky a existující osobní úkoly. Nenahrazuje Linear
pro vývoj. Modul `projects` (`backend/modules/projects/`, stránka `/projects`, skupina „Další“), výchozí zapnutý.

## Data (migrace `0056_personal_projects` – číslo se před PR srovná s head v main)

- `personal_projects` – název, stav `active`/`done` (`statuses.py`), termín, poznámka, volitelný cíl (ne finanční),
  `archived_at` (archivace ≠ stav, nic se nemaže).
- `project_milestones` – milníky projektu (název, termín, pořadí, `done_at`).
- `project_task_links` – odkaz na existující osobní úkol; úkol patří nejvýš jednomu projektu (unikátní `task_id`).

## Výpočty (deterministicky, nic se neukládá)

- **Postup** = hotové / celkem z milníků a navázaných úkolů (archivovaný úkol se nepočítá).
- **Nejbližší krok** = nehotový milník s nejbližším termínem (pak pořadí), jinak otevřený úkol s nejbližším termínem.
- Stav úkolu se čte čerstvě přes kořenový most `backend/project_links.py` (`tasks.is_done` včetně hotové
  připomínky) – změna úkolu se v projektu projeví hned. Modul nesmí importovat modul Úkoly (MRK-21).
- Vypnutý modul Úkoly: navázané úkoly se nezobrazí ani nepočítají, nové navázat nejde; odkazy zůstanou.

## Zápis a audit

REST `/projects/*` (založení, úprava se stale checkem, dokončení / znovu otevření, archivace / obnovení, milníky,
navázání / odpojení úkolu). Každý zápis má řádek Aktivity; fakta jdou jako události `projects.*`
(docs/domain-events.md). Archivace ani odpojení úkol nemění ani nemaže.

## Jarvis

Jen čtení: aktivní projekty s počtem hotových milníků a dalším milníkem v CURRENT STATE (oblast `projects`).
Zápis přes AI zatím ne (navazující issue).
