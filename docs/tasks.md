# Úkoly (MRK-233)

Obecný seznam osobních úkolů mimo školu. Modul `tasks` (`backend/modules/tasks/`, `frontend/modules/tasks/`),
stránka `/tasks`, výchozí zapnutý (Nastavení → Moduly; vypnutí data nemaže).

## Data

Tabulka `personal_tasks` (migrace `0050_personal_tasks`): název, stav `open`/`done`, priorita `low`/`normal`/`high`,
termín (pražský den), poznámka, odhad v minutách, volitelný cíl (`goal_id`, jen nefinanční – MRK-60) a navázaná
připomínka (`reminder_id`). Archivace = `archived_at` (nic se nemaže, jde obnovit).

Pohledy stránky (počítá backend, `service.bucket`):

| Pohled | Co obsahuje |
| --- | --- |
| Dnes | otevřené úkoly po termínu, s termínem dnes a bez termínu |
| Nadcházející | otevřené úkoly s budoucím termínem |
| Hotovo | hotové (vlastním stavem nebo přes navázanou připomínku) |
| Archiv | archivované |

## Připomínka – bez druhého seznamu

Úkol jen odkazuje na běžnou připomínku (`reminder_service`), stav se nekopíruje:

- splnění úkolu dokončí jeho aktivní připomínku (jedna transakce);
- hotová připomínka (z Dnes, telefonu, draka) dělá úkol hotovým (`service.is_done`, „hotovo přes připomínku");
- znovuotevření hotovou připomínku odpojí, archivace aktivní připomínku zruší;
- Dnes a Denní přehled ukazují úkol s aktivní připomínkou jen jednou – jako připomínku.

## Integrace

- **Dnes:** úkoly s termínem (po termínu → Pozornost, dnes → Časová osa, do 7 dní → Nadcházející), akce Hotovo
  (`POST /tasks/{id}/complete?source=today`). Úkol bez termínu do Dnes nepatří.
- **Hledání:** typ `personal_task`, odkaz `/tasks?task={id}`.
- **Denní přehled:** sekce po termínu / dnes / brzy.
- **Hlídání:** pravidlo `tasks.overdue` (parametr `grace_days`, výchozí 1 den po termínu, bez pushe).
- **Co se změnilo / Aktivita:** události `tasks.task.*` (docs/domain-events.md) + založení a úpravy s deltou.
- **AI:** sekce CURRENT STATE „Osobní úkoly" (otevřené, s id) a write tooly `add_task` / `manage_task`
  (`modules/tasks/ai_actions.py`): návrh → náhled → potvrzení → stale check (verze `updated_at`) → stejná cesta
  jako REST. Slovo „úkol" je víceznačné (i Škola) – bez jiné oblasti dostane model tooly obou.

## REST

`GET /tasks?view=today|upcoming|done|archived`, `GET /tasks/goals`, `POST /tasks`, `PUT /tasks/{id}`,
`POST /tasks/{id}/complete|reopen|archive|restore` (tělo `expected_updated_at` = stale check, 409),
`PUT /tasks/{id}/reminder` (`remind_at_local` nebo `null`).

## Hromadné akce (MRK-268)

`POST /tasks/bulk` s `{action: "complete"|"archive", items: [{id, expected_updated_at}]}` (nejvýš 100 úkolů).
Každá položka jde přes stejnou službu jako jednotlivá akce (`complete_task` / `set_archived`) – audit, doménová
událost i zrušení připomínky jsou po úkolu, žádná nová historie ani migrace. Služby odmítají dřív, než cokoli
změní, takže odmítnutá položka nic nezapíše a ostatní pokračují; vše je jeden commit.
Výsledek je po položkách: `done`, `already` (úkol už v cílovém stavu – i když verze v požadavku je stará, takže
opakované odeslání nic nezapíše a nehlásí chybu) a `failed` (neexistuje, mezitím se změnil, archivovaný…),
`ok` = žádná chyba. UI (`/tasks`): zaškrtávátka v Dnes / Nadcházející / Hotovo (v Archivu ne – obnova po jednom),
lišta „Vybráno N · Dokončit vybrané · Archivovat vybrané“, archivace přes potvrzení s počtem, souhrn s názvy
a důvody nepovedených; nepovedené zůstanou vybrané. AI tool pro hromadné akce není (případně samostatný issue).

## Řazení podle naléhavosti (MRK-263)

`GET /tasks?view=today|upcoming&sort=urgency` (výchozí `sort=due` = termín, priorita, id). Deterministické skupiny,
nic se neukládá, každý otevřený úkol nese `urgency {key, rank, label}`:

1. `overdue` – po termínu · 2. `soon` – termín do `SOON_DAYS` (7) dní včetně · 3. `high` – vysoká priorita
4. `dated` – ostatní s termínem · 5. `undated` – bez termínu

Uvnitř skupiny termín (bez termínu na konec), priorita, id – stejné pořadí při každém dotazu, na PC i mobilu.
Odhad času do pořadí nevstupuje. Hotovo a Archiv se podle naléhavosti neřadí (`urgency = null`, vždy od nejnovějších).

## Ověření

Backend `backend/tests/test_tasks.py`, frontend `frontend/modules/tasks/lib.test.mjs`, prohlížeč proti skutečnému
backendu `node frontend/modules/tasks/browser-check.mjs` (postup v hlavičce skriptu).
