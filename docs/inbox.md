# Inbox – rychlý sběr a třídění (MRK-235)

Jedno odkladiště pro nápady, text a odkazy, které ještě nemají cílový modul. Modul `inbox`
(`backend/modules/inbox/`, stránka `/inbox`), výchozí zapnutý, v navigaci ve skupině „Další“.

## Data

Tabulka `inbox_items` (migrace `0051_inbox_items`, jen nová tabulka):

| Sloupec | Význam |
| --- | --- |
| `text` | uložený text (2–2000 znaků), beze změny |
| `url` | první odkaz z textu (jen pro zobrazení) |
| `source` | `manual` (stránka) · `quick_add` (Rychlé přidání) · `share` (sdílení, MRK-236) |
| `status` | `new` nezpracovaná · `processed` zpracovaná · `archived` archivovaná (`statuses.py`) |
| `client_key` | unikátní klíč idempotence uložení (opakované odeslání vrátí tutéž položku) |
| `result_type`, `result_id` | výsledný záznam (`personal_task` / `reminder`); prázdné = vyřízeno ručně |

Nic se nemaže. Zpracovaná položka zůstává dohledatelná (filtr Zpracované, hledání) s odkazem na výsledek.

## Toky

- **Uložení** (`POST /inbox`) – bez klasifikace a bez AI. Na stránce Inbox i tlačítkem **Do Inboxu**
  v Rychlém přidání (u textu, kterému rozbor nerozumí, je to hlavní tlačítko).
- **Převod** (`POST /inbox/{id}/convert`, `target` = `personal_task` | `reminder`) – kořenový most
  `backend/inbox_conversions.py` (modul nesmí importovat jiný modul). Výsledný záznam a označení položky
  jako `processed` jsou v **jedné transakci**; zpracovanou nebo archivovanou položku převést nejde (409), takže
  opakovaný pokus nevytvoří duplicitu. Název = první řádek, celý text jde do poznámky (když se do názvu nevešel).
  Převod na úkol vyžaduje zapnutý modul Úkoly.
- **Ostatní typy** (finance, práce, škola) – položka nabídne Rychlé přidání s předvyplněným textem;
  po uložení ji uživatel označí **Vyřízeno**.
- **Vyřízeno / Archivovat / Vrátit** – `POST /inbox/{id}/done|archive|restore`, stale check
  `expected_updated_at`.

## Návrh zařazení a Jarvis

`GET /inbox` u nezpracovaných vrací `suggestion` – deterministicky přes `quick_add_service.parse`
(připomínka s časem → připomínka; jiný druh Rychlého přidání → Rychlé přidání; jinak úkol). Je to jen
předvyplnění formuláře, nic se neprovede samo.

Jarvis vidí nezpracované položky v CURRENT STATE (oblast `inbox`) a může navrhnout zařazení toolem
`manage_inbox` (`to_task` / `to_reminder` / `done` / `archive`) – pending akce s náhledem, potvrzuje uživatel,
při změně položky mezi návrhem a potvrzením se nic neprovede (stale).

## Události

`inbox.item.processed`, `inbox.item.archived`, `inbox.item.restored` (docs/domain-events.md). Uložení je jen
řádek Aktivity (`create`).

## Sdílení z telefonu (MRK-236)

- **Android (Chrome, nainstalovaná PWA):** manifest má `share_target` (GET `/inbox/share?title=&text=&url=`), Hub se
  objeví v nabídce Sdílet. Soubory se zatím nepřijímají (až po ověření limitů).
- **iPhone / desktop:** Web Share Target nepodporují → stejná stránka `/inbox/share` bez parametrů je ruční
  alternativa (vložit text, tlačítko „Vložit ze schránky“, kde to prohlížeč dovolí).
- Stránka ukáže náhled (název, text a odkaz – každý jen jednou), uloží se až tlačítkem se zdrojem `share`.
  Nic nejde do AI.
- **Právě jednou:** klíč sdílení (`client_key`) je v `sessionStorage` vázaný na query – obnovení stránky ani
  dvojklik nezaloží druhou položku, server drží unikátní `client_key`.
- **Bezpečnost:** odkaz jen `http(s)` bez přihlašovacích údajů a do 1000 znaků (jinak se zahodí s varováním),
  řídicí a směrové znaky se odstraní, text max. 2000 znaků (delší se zkrátí s varováním), vše se vykresluje jako
  text. Bez přihlášení proxy přesměruje na `/login?next=…` a po přihlášení vrátí na sdílení i s parametry.
