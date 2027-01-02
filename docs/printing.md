# 3D tisk (MRK-252)

Evidence 3D modelů a pokusů o tisk. Modul `printing` (`backend/modules/printing/`, `frontend/modules/printing/`),
stránka `/printing`. **Ve výchozím stavu je vypnutý** – zapíná se v Nastavení → Moduly, až bude tiskárna k dispozici.
Vypnutí data nemaže. Žádné řízení tiskárny, žádná hardwarová závislost a žádná duplicita se slicerem.

## Data (migrace `0059_printing`)

- `print_models` – model / projekt:
  - název, zdrojový odkaz (jen `http(s)://`), výchozí materiál, poznámka;
  - stav: nápad / připraveno k tisku / vytištěno;
  - volitelný soubor modelu, archivace `archived_at` (nic se nemaže).
- `print_attempts` – pokus o tisk:
  - den (Praha), materiál (výchozí z modelu), počet kusů, odhad a skutečná doba v minutách;
  - stav: naplánováno / tiskne se / povedlo se / nepovedlo se / zrušeno;
  - výsledek (poznámka) a volitelný ruční náklad v Kč.

Stavy jsou v `statuses.py` (`PRINT_MODEL_*`, `PRINT_ATTEMPT_*`).

## Historie pokusů

- Detail modelu ukazuje všechny pokusy (nejnovější nahoře). Souhrn počítá kód (`service.summary_of`):
  - počet pokusů, úspěšné a nepovedené, úspěšnost v % (bez zrušených);
  - vytištěné kusy, součet skutečné doby a ručních nákladů.
- Přechod pokusu do konečného stavu je fakt `printing.attempt.finished` (docs/domain-events.md, Aktivita je jeho
  projekce). Úspěch udělá model „vytištěno“ ve stejné transakci. Stejný konečný stav podruhé nový fakt nevytvoří.
- Založení, úprava a smazání pokusu jdou do Aktivity přímo (smazání s původními hodnotami, bez nákladu).
- Stale check: úprava modelu i pokusu posílá `expected_updated_at`, změněný záznam = 409.

## Filtrování

`GET /printing/models?view=active|archived&status=&material=&q=&has_file=`:
- materiál se porovnává bez diakritiky a velikosti písmen („PLA“ = „pla“);
- text hledá v názvu, materiálu, poznámce, odkazu a názvu souboru.

## Soubory modelů – bezpečnost

`PUT /printing/models/{id}/file?filename=…` (surové tělo), `GET` stáhne, `DELETE` odebere.

- Limit `PRINTING_FILE_MAX_MB` (výchozí 50 MB, strop 200 MB) se kontroluje před načtením těla i po něm → 413.
- Typ se pozná **z obsahu**; hlavička `Content-Type` ani přípona se neberou v úvahu:
  - binární STL: velikost přesně odpovídá počtu trojúhelníků;
  - textové STL: `solid` … `facet`;
  - 3MF: ZIP s `3D/3dmodel.model`, nejvýš 5000 položek, nic se nerozbaluje;
  - OBJ: text s řádky `v` a `f`.
  
  Přípona původního názvu musí obsahu odpovídat.
- Soubor leží v `MEDIA_DIR/printing/<uuid4 hex>.<stl|3mf|obj>`. Název generuje server a soubor se vytváří
  exkluzivně (nic nepřepíše). Původní název je jen metadata, bez cesty a řídicích znaků.
- Čtení a mazání jen přes uložený název: znovu se ověří regexem a musí ležet uvnitř složky.
- Stahuje se vždy jako příloha: `application/octet-stream`, `nosniff`, `Content-Security-Policy: default-src 'none'`.
- Náhrada souboru: starý se smaže až po úspěšném commitu, nový při chybě (žádný osiřelý soubor).
- Zálohy: soubory jsou v `MEDIA_DIR`, takže je záloha médií vezme s sebou.

## Ruční náklad – jen lokálně

Ruční náklad pokusu (`cost_czk`) je vidět jen na stránce modulu. Nejde do:
- Aktivity (změna je jen označená „změněn“) ani událostí;
- hledání;
- AI – modul nemá AI kontext ani tooly, MRK-60.

Osobní export (docs/data-export.md) ho obsahuje, protože jde o uživatelův údaj. Zdrojové odkazy a uložené názvy
souborů se do exportu nedostanou.

## Integrace

| Kam | Co |
| --- | --- |
| Hledání | modely (název, stav, materiál; bez nákladu), odkaz `/printing?model={id}` |
| Co se změnilo | fakt dokončení pokusu + změny z Aktivity |
| Export | `models`, `attempts` (období podle dne tisku) |
| REST | `/printing/*`, vypnutý modul = 404 |

Záměrně bez Dnes, hlídání a AI. Navazující kroky (samostatná issue): náhled modelu, napojení na tiskárnu
(OctoPrint / Moonraker), spotřeba materiálu v gramech.

Testy: `backend/tests/test_printing.py`, `frontend/modules/printing/lib.test.mjs`,
`frontend/modules/printing/browser-check.mjs`.
