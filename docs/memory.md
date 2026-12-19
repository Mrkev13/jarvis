# Paměť a její vyhledávání (MRK-84)

Paměť (`Memory`) je dlouhodobý kontext pro Jarvise: preference, plány, rozhodnutí, rutiny. Aktuální čísla a termíny
v ní nejsou zdrojem pravdy, ty patří do modulů (`ai.py`, pravidlo „module data wins"). Logika: `backend/memory_service.py`.

## Druh a platnost (migrace `0030_memory_lifecycle`)

| Sloupec | Význam |
| --- | --- |
| `kind` | `fact` (výchozí; existující řádky dostaly `fact`), `temporary`, `decision` – `statuses.MEMORY_KINDS` |
| `expires_at` | naive UTC; `temporary` ho vyžaduje. Po vypršení se vzpomínka nikde nepoužije |
| `supersedes_id` | vzpomínka, kterou tahle nahrazuje (chování: MRK-111 níže) |

**Použitelná vzpomínka** = aktivní, nevypršená a ani zrušená, ani nahrazená (`memory_service.usable`, MRK-111). Jen ty jdou do AI kontextu (prefetch
`context_service.build_current_context`), do planneru, do read toolu `get_memories` a do globálního vyhledávání.
Stránka Paměť (`GET /memories`) ukazuje i vypršené, s polem `expires_at`.

`POST /memory` přijímá `kind` a `expires_at` (s časovou zónou se převede na UTC); neplatný druh nebo dočasná vzpomínka
bez data = 422.

### Zadání druhu a platnosti (MRK-117)

- **Jarvis:** `save_memory` má volitelné `kind` a `expires_at` v pražském čase (`YYYY-MM-DD` = do konce dne, nebo
  `YYYY-MM-DDTHH:MM`). Resolver (`memory_ai_tool.prepare_save_memory`) ověří druh, budoucí platnost a že `temporary`
  platnost má – jinak žádná pending akce a model se má doptat. Executor po potvrzení převede čas na naive UTC
  (`time_utils.local_to_utc`). Náhled potvrzení ukáže „dočasná · platí do …“.
- **Stránka Paměť:** odznak druhu (Dočasná / Rozhodnutí) a platnosti („Platí do …“ / „Vypršela …“, vypršelá je
  ztlumená), filtr *Platnost* (vše / platné / vypršelé) a při přidání výběr druhu a pole *Platí do*. Úprava druh ani
  platnost nemění.

## Stav platnosti, zdroj a nahrazení (MRK-111, migrace `0045_memory_status_source`)

| Sloupec | Význam |
| --- | --- |
| `status` | `considered` (zvažováno), `confirmed` (výchozí; existující řádky dostaly `confirmed`), `cancelled` (zrušeno), `superseded` (nahrazeno) – `statuses.MEMORY_STATUSES`, CHECK v DB |
| `source` | `chat` (Jarvis po potvrzení), `manual` (stránka Paměť, Rychlé přidání, Dnes), `import`; `NULL` = vzpomínka z doby před MRK-111 |
| `source_at` | kdy vzpomínka ze zdroje vznikla (naive UTC); bez něj UI ukazuje `created_at` |

- **Prompt:** `cancelled` a `superseded` se nedostanou do promptu, planneru, `get_memories` ani do hledání
  (`usable`; `context_service.rank_memories` je navíc přeskočí i bez filtru). `considered` jde do RELEVANT MEMORY se
  štítkem `(zvažováno)` a pravidlo v system promptu říká, že to není dohoda. `get_memories` a planner vrací `status`.
- **Nahrazení „X nahrazuje Y“** jen přes potvrzení: `modify_records` s `entity=memory`, `action=supersede`, cílem Y a
  `changes.content` = text X (volitelně `importance`, `category`, `area`; jinak se převezmou z Y, stejně jako druh a
  platnost). Resolver najde právě jednu platnou vzpomínku a uloží snímek (včetně `status`); potvrzení znovu porovná
  snímek (stale = nic se nezmění), vytvoří X se `supersedes_id = Y`, `status=confirmed`, `source=chat` a Y přepne na
  `superseded` – v jedné transakci s Aktivitou a událostí `system.memory.superseded`. **Undo** (24 h, `undo_change`)
  X smaže a Y vrátí původní stav, jen když se X ani Y od nahrazení nezměnily a X mezitím nic nenahradilo.
- **Ruční stav:** `PATCH /memory/{id}` s `status` (`considered` / `confirmed` / `cancelled`) → událost
  `system.memory.status_changed` + Aktivita ve stejné transakci; nahrazenou vzpomínku ručně změnit nejde (422 – vrací
  se přes undo nahrazení). `POST /memory` přijímá `status` (výchozí `confirmed`) a ukládá `source=manual`. Jarvis smí
  v `save_memory` uložit jen `confirmed` nebo `considered`.
- **Stránka Paměť:** štítek stavu (kromě potvrzené), řádek „Zdroj: … · datum“, odkazy *Nahrazuje* / *Nahrazeno
  vzpomínkou* (`/memory?memory=id`), filtr *Stav* (vše / platné pro AI / jednotlivé stavy) a výběr stavu při přidání
  i úpravě (u nahrazené ne). Zrušená a nahrazená vzpomínka je ztlumená. `GET /memories` vrací `status`, `source`,
  `source_at`, `supersedes` a `superseded_by` (`{id, content}`).
- Kontrolní sada MRK-110 má v `holdout` případy na nahrazený, zrušený a zvažovaný plán (`memory_selection_cases.json`).

## Duplicity

Uložení textu, který už má použitelná (aktivní a nevypršená) vzpomínka (po sjednocení mezer a velikosti písmen, bez
ohledu na oblast), nový řádek nevytvoří: vrátí existující s `"deduplicated": true` a nic nezapíše (tedy ani do Aktivity).
Vypršená vzpomínka duplicitou není – stejný text s novou platností se uloží jako nová vzpomínka. Totéž platí pro
zrušenou a nahrazenou (MRK-111).

## Vyhledávání

- Paměť se hledá v celém textu (titulek výsledku zůstává zkrácený na 80 znaků).
- Každý zdroj globálního vyhledávání čte nanejvýš `ROW_LIMIT` řádků s deterministickým pořadím (`ORDER BY` … `id`).
- Studijní materiály: z DB jde jen úryvek extrahovaného textu (`substr(..., 1, SEARCH_TEXT_CHARS)`, sloupec je
  `defer`), kurzy jen pro nalezené materiály.
- Předfiltr v SQL (`ILIKE`) záměrně není: porovnání bez diakritiky dělá Python (`search_service.normalize`), PostgreSQL
  bez rozšíření `unaccent` by „zkouska" na „Zkouška" nenašel. Fulltext v PostgreSQL je Later.

Testy: `backend/tests/test_memory_lifecycle.py`, `backend/tests/test_memory_validity.py` (MRK-111),
`backend/tests/test_memory_selection.py` (MRK-110).
