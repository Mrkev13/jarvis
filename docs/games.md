# Hry (MRK-254)

Osobní knihovna her mimo statistické moduly WoT a WoW. Modul `games` (`backend/modules/games/`,
`frontend/modules/games/`), stránka `/games`, výchozí zapnutý (Nastavení → Moduly; vypnutí data nemaže).

## Data (migrace `0058_games`)

Tabulka `games`:
- název, platforma;
- stav: chci hrát / hraju / dohráno / odloženo (`statuses.GAME_*`);
- den začátku a dohrání (pražský den);
- vlastní hodnocení 1–10 a poznámka;
- volitelné spojení s aplikací PC agenta (`app_id`).

Archivace = `archived_at` (nic se nemaže, jde obnovit).

- Přechod do „hraju“ doplní chybějící začátek (dnes) a přechod do „dohráno“ doplní chybějící den dohrání.
- Dohrání je fakt `games.game.finished` (docs/domain-events.md, Aktivita je jeho projekce). Ostatní zápisy jdou do
  Aktivity přímo.
- Stale check: úprava a archivace posílají `expected_updated_at`, změněná hra = 409.

## Čas hraní – bez duplikace

- Čas se **neukládá**: `backend/game_time_bridge.py` (jádro – moduly se navzájem neimportují) ho při každém čtení spočítá z intervalů `device_app_sessions`
  modulu Počítač (MRK-164), jen pro `app_id` spojené hry a jen z neodvolaných PC.
- Ukazuje celkem, posledních 7 dní a kdy se hrálo naposledy.
- Vypnutý modul Počítač nebo hra bez spojení = hra čas nemá. Stav, hodnocení a poznámka fungují bez PC agenta.
- Na výběr spojení nabízí `GET /games/apps` aplikace, které PC agent zná, bez launcherů a chatu
  (`NON_GAME_APP_IDS`, MRK-171).
- Žádný scraping ani povinné API (Steam a podobně).

## REST

`GET /games?view=active|archived&status=&platform=&q=&sort=recent|name|rating|playtime`, `POST /games`,
`GET/PUT /games/{id}`, `POST /games/{id}/archive|restore`, `GET /games/apps`. Vypnutý modul = 404.

## Integrace

| Kam | Co |
| --- | --- |
| Hledání | hry (název, stav, platforma, hodnocení), odkaz `/games?game={id}` |
| Co se změnilo | fakt dohrání + změny z Aktivity |
| Export | `games` (bez času – ten exportuje modul Počítač) |

Záměrně bez AI, Dnes a hlídání. Hlídání hraní před zkouškou zůstává v modulu Počítač (MRK-171).

Testy: `backend/tests/test_games.py`, `frontend/modules/games/lib.test.mjs`, `frontend/modules/games/browser-check.mjs`.
