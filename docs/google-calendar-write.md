# Zápis z Hubu do Google Kalendáře – rozhodnutí a návrh (MRK-88)

Stav: rozhodnuto (MRK-88). Připojení účtu (MRK-143, §9), projekce rozvrhu (MRK-144, §10) a školní termíny
(MRK-145, §11) jsou implementované.

## 1. Výchozí stav

- Google Kalendář Hub dnes jen čte, a to přes tajnou ICS adresu (`GOOGLE_ICS_URL`, MRK-77). Adresa je jen pro čtení.
- Hub vlastní data, která v Googlu chybí: ruční rozvrh (MRK-41) a školní termíny z Moodlu (MRK-76).
- Standa chce vidět, co má Hub, i v Google Kalendáři v telefonu. Proto „bylo by dobrý i zapisovat“.

## 2. Rozhodnutí

1. **Směr: jen Hub → Google, do jednoho vyhrazeného kalendáře.** Hub si v Google účtu vytvoří vedlejší kalendář
   „Standa Hub“ a zapisuje jen do něj. Do primárního kalendáře ani do jiných kalendářů Hub nezapisuje.
2. **Rozdělení zdrojů pravdy:**
   - Vlastní události v Googlu (primární a další Standovy kalendáře) mají zdroj pravdy **Google**. Hub je dál
     čte přes ICS a nemění je.
   - Pro data Hubu (rozvrh, školní termíny) je zdrojem pravdy **Hub**. Kalendář „Standa Hub“ v Googlu
     je jen jejich **projekce**: kopie pro zobrazení, ne druhý zdroj.
3. **Úpravy přímo v Googlu se nepřebírají.** Když Standa v Googlu upraví nebo smaže událost v kalendáři
   „Standa Hub“, další synchronizace ji vrátí podle Hubu. Hub to zapíše do Aktivity („přepsáno podle Hubu“). Upravovat
   se má v Hubu. Obousměrná synchronizace se slučováním změn se **nezavádí**, protože by vytvořila dva konkurenční
   zdroje pravdy (`home-server.md` §4 bod 1).
4. **Žádná smyčka.** ICS import čte jen kalendáře, jejichž tajnou adresu má v env souboru. Adresa kalendáře
   „Standa Hub“ se do `SOURCES` nikdy nepřidává, takže se projekce do Hubu nevrátí jako duplicitní události.
   Implementace to hlídá testem: zdroj `google` nesmí obsahovat UID s doménou Hubu (viz §5).
5. **Nejužší oprávnění.** OAuth scope `https://www.googleapis.com/auth/calendar.app.created`. Aplikace s ním smí
   vytvořit vlastní vedlejší kalendáře a spravovat události jen v nich. Primární kalendář ani ostatní kalendáře
   nevidí a nemůže je změnit. Širší scope (`calendar.events`, `calendar`) se nepoužívá.

## 3. Co se zapisuje

| Data Hubu | Jak v Googlu | Fáze |
| --- | --- | --- |
| Ruční rozvrh (MRK-41, zdroj `timetable`) | Opakovaná událost s `RRULE` až do „Platí do“. Zrušená hodina se zruší jen v daném výskytu (instance `cancelled`), přesunutá hodina se uloží jako upravený výskyt. Název = předmět + druh, místo = místnost. | 1 |
| Školní termíny z Moodlu (odevzdání, zkoušky) | Jednorázová událost (celodenní nebo s časem podle zdroje). Popis jen název předmětu a odkaz do Hubu, ne obsah zadání. | 2 |
| Připomínky | **Nezapisují se** (rozhodnutí Standy, 2026-11-27). | – |
| Finance, práce, cíle, zdraví, hry | **Nezapisují se.** Finance mimo Hub nejdou (MRK-60). U ostatních to zatím není potřeba. | – |

Co se zapisuje, určuje allowlist kategorií v kódu (stejně jako `SOURCES` pro čtení). Klient posílá jen klíč
kategorie, nikdy Google ID kalendáře ani obecné API volání.

## 4. Potvrzení a audit

Zápis vždy prochází potvrzovacím tokem Hubu. Obecný nástroj „zavolej Google API“ neexistuje.

- **Zapnutí projekce kategorie** (například „rozvrh → Google“) je potvrzená akce. V UI je to přepínač s potvrzením;
  Jarvis může zapnutí jen navrhnout jako pending action (návrh → potvrzení → stale check → provedení → audit → undo
  = vypnutí). Zapnutí, vypnutí i připojení účtu se zapisují do Aktivity.
- **Průběžná synchronizace zapnuté kategorie** už jednotlivé změny znovu nepotvrzuje. Standa je potvrdil úpravou
  v Hubu (rozvrh, termín) a projekce jen kopíruje potvrzený stav. Každý běh, který něco změní, zapíše do Aktivity
  jeden souhrnný řádek (počty vytvořeno / upraveno / smazáno / přepsáno), ne obsah událostí.
- **Jarvis nedostane Google token, ID kalendáře ani odpovědi Google API.** Do kontextu jde nanejvýš stav
  („projekce rozvrhu zapnutá, poslední synchronizace v 10:05, OK“).
- **Jednorázové události do primárního kalendáře** („dej mi to do kalendáře“) nejsou ve fázi 1 ani 2. Potřebovaly by
  širší scope. Pokud budou potřeba, vznikne samostatný issue: pending action pro každou jednotlivou událost a scope
  `calendar.events` jen pro primární kalendář.

## 5. Technický návrh (pro implementační issue)

**Připojení účtu a tokeny**

- OAuth klient (Google Cloud projekt na Standův účet, typ Desktop / loopback). `GOOGLE_OAUTH_CLIENT_ID` a
  `GOOGLE_OAUTH_CLIENT_SECRET` jsou jen v chráněném env souboru backendu.
- Jednorázová autorizace serverovým skriptem (`scripts/google_calendar_authorize.py`, loopback přes SSH tunel nebo
  zkopírování kódu). Refresh token se uloží do souboru s právy `0600` v datovém adresáři backendu, **mimo DB**, aby
  nebyl v zálohách DB ani v dumpech. Frontend ani API ho nikdy nevrací. `GET /calendar` vrací jen
  `google_write: {connected, calendar_ready, last_sync_at, error}`.
- OAuth aplikace musí být ve stavu „In production“, jinak refresh token po 7 dnech vyprší (Google omezuje
  aplikace v režimu Testing). Neověřená aplikace pro jednoho uživatele stačí, jen se při autorizaci zobrazí
  varování. Při implementaci to ověřit.
- `invalid_grant` (odvolaný nebo prošlý token) → stav „odpojeno“, synchronizace se zastaví, UI ukáže
  „Znovu připojit“. Nic se tiše nezahodí.

**Mapování a idempotence**

- Nová tabulka (migrace v implementačním issue, aditivní) `calendar_google_links`: `kind`, `hub_id`,
  `google_event_id`, `content_hash`, `etag`, `synced_at`, `status` (`active` / `deleted` / `error`). Unikátní
  `(kind, hub_id)`.
- Google dovoluje vlastní ID události (znaky `a–v0–9`, 5–1024 znaků). Hub ho odvodí deterministicky z `(kind, hub_id)`
  (base32hex hash). Opakovaný pokus po výpadku tak nevytvoří duplikát: druhý `insert` vrátí `409` a Hub přejde na
  `update`.
- Každá událost nese v `extendedProperties.private` `hub_kind` a `hub_id`. Podle toho se pozná, co patří Hubu.
- Zapisuje se jen při rozdílu `content_hash` (název, čas, místo, opakování, výjimky). Rozdílný `etag` při
  nezměněném hashi znamená úpravu v Googlu → přepsání podle Hubu a řádek „přepsáno“ v Aktivitě.

**Fronta a výpadky (outbox)**

- Změny v Hubu (vytvoření, úprava, výjimka, zrušení hodiny rozvrhu nebo termínu) jdou přes doménové události.
  Kde zatím chybí, doplní je implementační issue (deklarace v `docs/domain-events.md`). Projekce je čte z `domain_events` od posledního zpracovaného ID. Vlastní fronta ani druhý zápis v transakci tak
  nejsou potřeba a událost se neztratí ani při výpadku Googlu.
- Synchronizaci spouští scheduler (např. každých 5 minut) a ruční tlačítko „Synchronizovat do Googlu“. Při chybě se
  pozice ve frontě neposune a další běh to zkusí znovu s rostoucí prodlevou. `429` / `5xx` jsou dočasné chyby.
- Výpadek Googlu = „Google nedostupný“ v UI a v Aktivitě (jen kategorie chyby, nikdy text odpovědi). Žádný falešný
  úspěch, žádné hádání.
- Jednou denně proběhne úplné porovnání (list událostí kalendáře „Standa Hub“ proti Hubu). Opraví ruční zásahy
  v Googlu a smaže události, které v Hubu už nejsou.

**Mazání**

- Zrušení nebo smazání v Hubu → `events.delete` v Googlu, odkaz `status=deleted`.
- Vypnutí kategorie → smažou se všechny její události v kalendáři „Standa Hub“ (potvrzená akce s počtem v textu
  potvrzení). Kalendář jako celek se nemaže.
- Odpojení účtu → Hub zapomene token. Kalendář „Standa Hub“ v Googlu zůstane a Standa ho může smazat ručně.

**Testy**

- Fake Google klient v `tests/fakes.py`. Žádná síť (pytest-socket), fake hodiny.
- Testy pokrývají: idempotentní ID, retry po výpadku bez duplikátů, přepsání ruční úpravy, výjimky rozvrhu jako
  instance, smazání, `invalid_grant`, absenci tokenu v odpovědích API i v logu, a že ICS import nepřevezme
  události s doménou Hubu.

## 6. Úprava tabulky zdrojů pravdy

Řádek „Kalendář a školní plánování“ v `docs/home-server.md` §3 se mění tímto PR (architektonické rozhodnutí,
review). Viz diff v `home-server.md`.

## 7. Navazující issues (založit po schválení tohoto PR)

1. **Google Calendar: připojení účtu a vyhrazený kalendář.** OAuth skript, uložení tokenu mimo DB, vytvoření
   kalendáře „Standa Hub“, stav v `GET /calendar` a v UI, odpojení. Bez zápisu událostí.
2. **Google Calendar: projekce rozvrhu (fáze 1).** Migrace `calendar_google_links`, synchronizace z doménových
   událostí, scheduler, denní porovnání, potvrzené zapnutí a vypnutí, Aktivita.
3. **Google Calendar: školní termíny (fáze 2).**
4. *(Jen pokud bude potřeba)* Jednorázová událost do primárního kalendáře přes pending action a širší scope.

## 8. Rozhodnutí Standy (2026-11-27)

- Název kalendáře: na názvu nezáleží, zůstává „Standa Hub“ (barva výchozí).
- Do Googlu jde **jen rozvrh a školní termíny**. Připomínky ne.
- Upozornění v Googlu: **žádná** (události se zakládají bez `reminders`, `useDefault: false`).

## 9. Připojení účtu (MRK-143) – nastavení a provoz

Implementace: `backend/modules/calendar/google_write.py`, karta „Zápis do Google Kalendáře“ na `/calendar`,
skript `backend/scripts/google_calendar_authorize.py`. Zápis událostí je v §10.

**Jednorázové nastavení (Standa, Google Cloud Console)**

1. Projekt → *APIs & Services* → povolit **Google Calendar API**.
2. *OAuth consent screen*: typ *External*, jediný scope `…/auth/calendar.app.created`, stav publikování
   **In production** (v režimu *Testing* refresh token po 7 dnech vyprší). Ověření aplikace Googlem není potřeba –
   při souhlasu se jen zobrazí varování „Google tuto aplikaci neověřil“ → *Pokračovat*.
3. *Credentials* → *OAuth client ID* typu **Desktop app**. ID a secret jen do chráněného env souboru backendu:
   `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`.
4. `GOOGLE_CALENDAR_STATE_FILE` = cesta k souboru na **trvalém** úložišti backendu, mimo DB i `MEDIA_DIR` (není
   v zálohách). Soubor vznikne s právy 0600. Úprava produkčního nasazení (připojení adresáře do kontejneru) jde
   samostatným PR do produkční větve (`deploy/`).

**Připojení** – v Hubu (Kalendář → *Připojit Google účet*) nebo skriptem na serveru:

```bash
docker exec -it standa-hub-backend python scripts/google_calendar_authorize.py
```

Google po souhlasu přesměruje na `http://127.0.0.1:8765/?state=…&code=…`. Stránka se nenačte (to je v pořádku) –
celou adresu z adresního řádku vlož do Hubu / skriptu. Hub získá refresh token (PKCE, `access_type=offline`),
vytvoří vedlejší kalendář „Standa Hub“ (při opětovném připojení použije existující) a zapíše připojení do Aktivity.
Rozpracovaná žádost žije jen v paměti procesu backendu 15 minut.

**Stav a chyby** – `GET /calendar` → `google_write: {configured, connected, calendar_ready, calendar_name,
last_sync_at, last_check_at, error, error_text}`; nikdy token ani ID kalendáře. `invalid_grant` → token se zapomene,
stav „odpojeno“, řádek v Aktivitě, v UI *Znovu připojit*. Výpadek Googlu (`unavailable`, `rate_limited`) připojení
nezahodí, jen se ukáže kategorie chyby. Stav ověření je i v Systém → Integrace (`google_calendar_write`).

**Ověřit při prvním nasazení:** že token přežije > 7 dní (aplikace opravdu *In production*) – *Ověřit* na kartě po
týdnu musí skončit „připojeno“.

## 10. Projekce rozvrhu (MRK-144) – jak funguje

Implementace: `backend/modules/calendar/google_projection.py`, migrace `calendar_google_links` +
`calendar_google_sync_state`, karta „Zápis do Google Kalendáře“ → „Rozvrh v Googlu“.

- **Zapnutí / vypnutí** = potvrzená akce na kartě (`POST /calendar/google/timetable/enable|disable`), řádek
  v Aktivitě. Zapnutí hned zapíše celý rozvrh (úplné porovnání). Vypnutí smaže události rozvrhu z kalendáře
  „Standa Hub“ – co se kvůli výpadku nesmaže, dosmaže další běh. Rozvrh v Hubu se nemění.
- **Hodina = opakovaná událost**: `RRULE` z Hubu (včetně `INTERVAL=2`), čas v `Europe/Prague`, bez upozornění,
  `extendedProperties.private` = `hub_kind`, `hub_id`. Zrušený výskyt = zrušená instance, přesunutý = upravená
  instance (`<eventId>_<YYYYMMDDTHHMMSSZ>`), obnovený výskyt se vrátí podle série.
- **ID události** = `hub` + base32hex(sha256(`standa-hub:timetable:<id>`)) – stejné při každém pokusu. Insert,
  který Google přijal, ale odpověď se ztratila, skončí při dalším pokusu `409` → update (žádný duplikát).
- **Fronta** = `domain_events` `calendar.event.*` zdroje rozvrhu od `cursor_event_id`. Pozice se posune jen po
  úspěchu. Scheduler (`standa_hub_google_calendar`, každých 5 min, jen se `SCHEDULER_ENABLED`) po chybě čeká
  5 → 10 → 20 min … nejvýš 6 h; ruční „Synchronizovat do Googlu“ prodlevu přeskočí.
- **Úplné porovnání** jednou za 24 h: jiný `etag` série v Googlu (ruční úprava) nebo smazaná událost → přepsání
  podle Hubu („přepsáno“ v souhrnném řádku Aktivity); události s `hub_kind=timetable` bez hodiny v Hubu se smažou.
  Ruční úpravu jednoho výskytu (ne série) porovnání nepozná – přepíše ji až další změna té hodiny v Hubu.
- **Aktivita**: jeden souhrnný řádek za běh, který něco změnil („vytvořeno / upraveno / smazáno / přepsáno“).
  Výpadek = „Google nedostupný (kategorie)“ jen u prvního selhání v řadě; stav a další pokus jsou na kartě
  a v `integration_sync_states` (`google_calendar_timetable`). Žádný text odpovědi Googlu, žádný token.
- **Ochrana proti zpětnému importu**: Hub ukládá `iCalUID`, které Google vrátil (`…@google.com`, ne `event.id`).
  `service.import_ics` události s takovým UID nepřevezme (regresní test na tvaru exportu Google ICS).
- `invalid_grant` → odpojeno (§9), projekce se zastaví a po novém připojení pokračuje od uložené pozice.
- Vypnutý modul Kalendář (Nastavení / `MODULE_CALENDAR_ENABLED=false`) = scheduler Google nevolá (kontrola při každém běhu);
  po zapnutí modulu projekce dožene frontu od uložené pozice.

## 11. Školní termíny (MRK-145) – jak funguje

Implementace: `backend/school_google_calendar.py` (most Školy jako `school_moodle.py` – modul Kalendář o předmětech
neví), sekce „Školní termíny v Googlu“ na kartě „Zápis do Google Kalendáře“ (`/calendar`). Migrace není potřeba:
odkazy jsou v `calendar_google_links` s `kind = school_deadline`, stav v `calendar_google_sync_state`.

- **Co se zapisuje (allowlist `CATEGORIES = ("school_deadline",)`)**: jen aktivní jednorázové události zdroje `moodle`,
  jejichž kurz (CATEGORIES) je spárovaný s předmětem (MRK-76). Ne Google ani jiné zdroje, ne ruční zkoušky a úkoly,
  ne opakované události z Moodlu, ne připomínky, Finance, práce ani nic jiného.
- **Tvar v Googlu**: celodenní (`date`) nebo s časem podle zdroje (`Europe/Prague`), název = název termínu, popis =
  „<předmět> · Standa Hub: <odkaz>“. Žádný popis zadání ani místo z Moodlu, bez upozornění, `transparency =
  transparent` (termín neblokuje čas). ID = `hub` + base32hex(sha256(`standa-hub:school_deadline:<id>`)).
- **Odkaz do Hubu**: s volitelným `GOOGLE_CALENDAR_HUB_URL` (adresa frontendu) plná adresa, jinak jen cesta
  `/calendar?event=N`. Pozor: adresa Hubu se tím dostane do Googlu – nastav ji jen, pokud ti to nevadí.
- **Bez fronty událostí**: každý běh spočítá z DB, co v Googlu má být, a zapíše jen rozdíl podle `content_hash`.
  Proto se projeví i změna párování kurzu s předmětem. Změna času → update; zrušení (`STATUS:CANCELLED`), zmizení ze
  zdroje (`source_missing_at`) nebo ztráta předmětu → smazání; návrat termínu → znovu stejné ID (žádný duplikát).
- **Úplné porovnání** jednou za 24 h (a při zapnutí): ruční úprava v Googlu (jiný `etag`) nebo chybějící událost →
  přepsání podle Hubu, cizí událost s `hub_kind=school_deadline` → smazání.
- **Zapnutí / vypnutí** = potvrzená akce (`POST /school/google-calendar/enable|disable`), řádek v Aktivitě (oblast
  Škola). Vypnutí smaže termíny z kalendáře „Standa Hub“, rozvrh zůstane; co se kvůli výpadku nesmaže, dosmaže další běh.
- **Scheduler**: `standa_hub_google_calendar_school` každých 5 min (job Školy; vypnutý Kalendář = nic), prodleva po
  chybě 5 → 10 → 20 min … nejvýš 6 h, stav v `integration_sync_states` (`google_calendar_school`). Ruční
  „Synchronizovat termíny“ prodlevu přeskočí. Aktivita: souhrnný řádek za běh, výpadek jen u prvního selhání v řadě.
- **Stav** `GET /school/google-calendar` → `{enabled, connected, linked, deadlines, pending, last_sync_at,
  last_full_at, error, error_text, next_attempt_at}` – nikdy token ani ID kalendáře.

**Co musí ověřit Standa (vyžaduje reálné přihlášení, v testech jen fake klient):** připojený účet (§9) → na `/calendar`
zapnout „Zapisovat školní termíny do Googlu“ → v Google Kalendáři v telefonu zkontrolovat, že se termíny z Moodlu
objevily v kalendáři „Standa Hub“ ve správný čas (celodenní jako celodenní), bez upozornění a bez textu zadání.
Pak vypnout a ověřit, že zmizely a rozvrh zůstal.
