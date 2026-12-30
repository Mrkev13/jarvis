# Jarvis – identita a nastavení asistenta

Jarvis je **jeden asistent** dostupný přes různá rozhraní: drak na PC (Jarvis pro PC), chat v Hubu a později hlas.
Má jednu osobnost; liší se jen způsob, jak se v daném rozhraní projeví.

Stránka: **Hub → Systém → Jarvis** (`/jarvis/settings`). Sekce Osobnost, Vzhled, Chování, Hlas – funkční je zatím
jen Osobnost (MRK-184), ostatní jsou připravené pro navazující issues.

## Osobnost (MRK-184)

Šest vlastností 0–100 %. Výchozí hodnoty, popisy a hotové profily jsou v `backend/jarvis_personality.py` (jediný
zdroj pravdy, frontend je dostává z API).

| Vlastnost | Výchozí | Projev | Platí pro |
| --- | --- | --- | --- |
| Zvědavost | 70 | zkoumání okolí a pozorování | drak |
| Hravost | 65 | hravé animace a reakce | drak, chat, hlas |
| Sarkasmus | 45 | intenzita ironického humoru | drak, chat, hlas |
| Upovídanost | 30 | četnost nevyžádaných komentářů | drak, chat, hlas |
| Samostatnost | 85 | spontánní animace a projevy | drak |
| Expresivita | 45 | výraznost pohybů a emocí | drak, hlas |

Hotové profily: Výchozí, Profesionální, Hravý, Tichý; cokoli jiného je „Vlastní“ (počítá se, neukládá).

### Pravidla

- Osobnost mění **jen styl projevu**. Nikdy fakta, bezpečnost, oprávnění, potvrzování akcí ani rozhodovací
  pravomoci AI.
- **Chat (MRK-187):** z profilu se do AI chatu promítne jen hravost, sarkasmus a upovídanost. `jarvis_chat_style.py`
  je deterministicky (tři pásma: < 35 / 35–69 / ≥ 70, u sarkasmu < 25 / 25–59 / ≥ 60) převede na krátký blok STYLE
  na konci systémového promptu (≤ 80 tokenů). Blok modelu říká, že mění jen formulaci – nikdy fakta, bezpečnost,
  potvrzování ani oprávnění; ve varováních a chybách žádný humor ani ironie. Pravidla zápisu, dat a Financí v
  `SYSTEM_PROMPT` zůstávají beze změny, nástroje se podle osobnosti nemění. Bez uloženého profilu nebo při chybě čtení
  platí výchozí profil.
- **Kritická upozornění** se nízkou upovídaností nikdy nepotlačí; při závažné chybě systému se sarkasmus nepoužije
  (MRK-186).
- **Osobnost ≠ nálada:** osobnost je dlouhodobá (z Hubu), nálada a systémové stavy draka (idle, thinking, warning,
  error, sleep…) jsou dočasné a mají přednost (MRK-185).
- Animace a hlášky draka nepoužívají Groq.

### Uložení a API

- Tabulka `jarvis_settings` (klíč → ověřený JSON, migrace `0041_jarvis_settings`), klíč `personality`.
  Bez řádku platí výchozí hodnoty z kódu; poškozený řádek = výchozí hodnoty, ne chyba.
- `GET /jarvis/personality` – profil + popisy vlastností a hotové profily pro stránku.
- `PUT /jarvis/personality` `{traits}` – úplný profil, celá čísla 0–100, neznámé klíče = 422. Zápis do Aktivity
  ve stejné transakci (nejvýš jeden řádek za minutu – posuvníky).
- `DELETE /jarvis/personality` – obnovit výchozí (řádek zmizí, zapíše se do Aktivity).
- `GET /device/agent/personality` – profil pro agenta na PC (token zařízení). Agent si ho drží v lokální cache;
  když Hub nejde, platí poslední známý profil, bez něj výchozí (MRK-185).

## Osobnost v chování draka (MRK-185)

Drak na PC se podle profilu chová jinak – jen řečí těla, bez textu. Logika je v `desktop/ui/dragon-behavior.js`
(čisté funkce, testy v `desktop/scripts/dragon/dragon.test.mjs`), runtime v `desktop/ui/mascot3d.js`.

| Vlastnost | Co dělá s drakem |
| --- | --- |
| Samostatnost | pauza mezi klidovými akcemi: výchozí 85 = 20–60 s, 0 = 80–240 s, 100 = 15–45 s |
| Zvědavost | častěji se rozhlíží a kontroluje křídlo; hlava ochotněji sleduje kurzor |
| Hravost | častěji vrtí ocasem, protahuje se a otřepe; po kliknutí občas ještě zavrtí ocasem (nad 50) |
| Expresivita | velikost pohybu klidových akcí – klip se míchá s klidovou smyčkou (0 = 55 %, 45 = 90 %, 100 = plný) |

- **Vzácné akce:** otřepání má malou váhu i strop, ve výchozím profilu < 12 % akcí.
- **Ochrana před opakováním:** žádná z posledních tří akcí se hned nezopakuje.
- **Náhled:** po změně profilu v Hubu (agent se ptá jednou za minutu) drak předvede akci, kterou nový profil
  zvýhodňuje nejvíc – jen v klidu, ne při omezeném pohybu.
- **Cache a fallback:** agent (`desktop/agent-core/src/personality.rs`) si poslední profil uloží do nastavení
  (`personality` v `jarvis-agent.json`). Bez Hubu platí cache, bez ní výchozí profil. Hodnoty mimo 0–100 se ořežou.
- **Přednost výrazu:** klidové akce běží jen ve výrazu „idle“. Přemýšlení, varování, chyba ani spánek se osobností
  nemění a změna výrazu přeruší i rozběhnutý náhled.
- Sarkasmus a upovídanost se týkají bublin (MRK-186), drak je zatím jen přenáší.
- **Život kolem PC (MRK-180):** denní doba a únava váhy akcí ještě násobí (ráno protahování, večer a v noci
  zívání, unavený míň dovádí) a prodlužují pauzy. Osobnost určuje povahu, život kolem PC náladu chvíle – popis v
  `docs/computer.md` → *Drak žije s PC*.

## Katalog hlášek (MRK-186)

Bubliny draka v jeho vlastním stylu, **bez AI**. Katalog je v `backend/jarvis_phrases.py`: situace → několik variant,
každá s úrovní sarkasmu (0 věcná, 1 lehká ironie, 2 výrazná). Testy: `backend/tests/test_jarvis_phrases.py`.

- **Sarkasmus** určuje nejvyšší povolenou úroveň: 0–24 jen věcně, 25–59 i lehká ironie, 60+ i výrazná.
  Ostřejší profil po ostřejších variantách sahá častěji.
- **Upovídanost** = pravděpodobnost (v %), že se k věcnému sdělení přidá nevyžádaný komentář. 0 nikdy, 100 vždy.
- **Bez opakování:** hláška se nezopakuje ve třech předchozích dnech. Výběr je deterministický podle situace, data
  a úrovně sarkasmu (jeden řetěz od 1. 1. 2026, cache jen v paměti), takže se nic neukládá a opakovaný dotaz ve
  stejný den vrátí stejný text. Po změně úrovně sarkasmu se v den změny může hláška zopakovat.
- **Fakta skládá kód:** časy, názvy a počty z Dneška jsou vždy celé. Komentář se přidá jen když se vejde do bubliny
  (150 znaků); když by se nevešel ani delší úvod, použije se krátký „Dobré ráno!“.
- **Kritická sdělení** (`alert.critical` – selhané nasazení, chyba systému; zatím připravené pro MRK-180/181) mají
  jen věcné varianty, sarkasmus se nepoužije a upovídanost je nepotlačí.
- **Finance** se v hláškách nikdy neobjeví (MRK-60); test hlídá, že katalog nemá finanční slova.

Zatím se katalog používá pro ranní pozdrav (`device_greeting_bridge.compose`): úvod podle části dne a komentář
podle dne (nabitý den, klidný den, věci čekající na pozornost). Agent na PC se nemění – text dostává hotový z Hubu.

## Nahlášení špatné odpovědi → regresní scénář (MRK-168)

Když Jarvis v chatu odpoví špatně (špatný nástroj, chybějící data, špatná akce), dá se to nahlásit a převést na test,
který hlídá, aby se chyba nevrátila. Logika: `backend/ai_feedback.py`, testy `backend/tests/test_ai_feedback.py`.

- **Souhrn rozhodnutí:** `ask_ai` ke každé odpovědi sestaví `AnswerTrace` – důvod a oblasti routeru, nabídnuté
  nástroje, záměr zápisu, rozšíření, názvy zavolaných nástrojů po kolech a navržené akce. Žádný prompt, argumenty ani
  výsledky nástrojů. `/chat` ho uloží k odpovědi (`messages.ai_trace`, migrace `0043_ai_feedback`), klientovi ho
  neposílá a vrací jen `message_id`. Odpovědi Planneru mají souhrn `{"path": "planner"}`.
- **Nahlášení:** u uložené odpovědi v chatu tlačítko *Špatná odpověď* s nepovinnou poznámkou (nejvýš 1 000 znaků),
  na desktopu i mobilu. `POST /ai/feedback {message_id, note}` uloží dotaz (předchozí zprávu uživatele), odpověď,
  souhrn a poznámku do `ai_feedback_reports`; každou odpověď jen jednou (409 `already_reported`).
  Zápis jde do Aktivity ve stejné transakci, jen s číslem nahlášení, bez obsahu.
- **Bez Finance a secrets:** dotaz, jehož oblasti (router nebo klasifikace textu) patří do `AI_EXCLUDED_AREAS`
  (MRK-60), se uloží bez dotazu a odpovědi (`redacted`), takže z něj nejde udělat scénář. Klíče, tokeny, hesla
  a dlouhé náhodné řetězce se před uložením nahradí `[skryto]`. Nahlášení se nikdy neposílají do AI.
- **Přehled:** Nastavení → Jarvis → *Nahlášené odpovědi* (stavy *nové*, *převedeno na test*, *vyřešeno*). U nahlášení
  je dotaz, odpověď, poznámka a čitelný souhrn rozhodnutí. Vybereš, jaké nástroje měl Jarvis použít (nejvýš 5,
  jen z registru), převedeš na test a stáhneš scénář. `GET/PATCH /ai/feedback`, `GET /ai/feedback/{id}/scenario`.
- **Scénář:** JSON `{v, id, note, messages, observed, expected: {tools}}` patří do `backend/tests/ai_scenarios/<id>.json`.
  `test_ai_regression_scenarios.py` ho přehraje bez LLM: (1) router musí pro dotaz nabídnout očekávané nástroje,
  (2) fake LLM je od místa chyby zavolá a `ask_ai` je nesmí zablokovat (`tool_not_routed`, `write_not_available`,
  `module_unavailable`). Bez opravy má scénář padat, s opravou projít. Router se tu ověřuje jen z textu dotazu;
  CURRENT STATE z DB do scénáře nepatří.
- Ukázka: `feedback-1` – „co jsem dneska udělal?“ nedostalo `get_recent_activity`. Oprava: nové výrazy oblasti
  Aktivita v `tool_router._INTENT_WORDS`.

## Zdroje a stáří dat v odpovědích (MRK-257)

Pod odpovědí Jarvise se ukážou **ověřené zdroje**: klikatelné záznamy Hubu, ze kterých odpověď vychází. Zdroje
dohledává server (`backend/answer_sources.py`) až po dokončení odpovědi. LLM je nevybírá a odkazy neskládá.

- **Kandidáti:** záznamy z registru globálního vyhledávání (`SearchSource` modulů), takže zdroje mají stejné bezpečné
  odkazy jako hledání (`/school?exam=12`, `/reminders?reminder=3`, `/goals?goal=5`…). Vypnutý modul ani oblast mimo
  AI kontext nic nedodá.
- **Ověření:** záznam se ukáže, jen když se jeho název (aspoň 4 znaky, celé slovo, bez ohledu na diakritiku)
  objeví v textu odpovědi **a** zároveň v datech, která model v tomto požadavku opravdu dostal. Těmi daty je
  CURRENT STATE, výsledky read toolů a otázka. Systémový prompt a dřívější odpovědi se nepočítají. Neexistující
  záznam nemá kandidáta, takže se nezobrazí. Odkaz napsaný modelem v textu se ignoruje.
- **Finance nikdy** (MRK-60): vynechá se oblast `finance` i cíle počítané z Financí (`finance_goal_ids`). Paměť se
  jako zdroj nenabízí, protože má vlastní původ a štítky (MRK-111).
- **Stáří dat:** poslední změna záznamu podle Aktivity (`ActivityLog`). Když v Aktivitě nic není, UI napíše „stáří
  neznámé“. Záznam beze změny déle než `STALE_DAYS` (60 dní) se označí jako „možná zastaralé“.
- **Fakt, výpočet, chybějící data:**
  - Uložené záznamy mají `basis: "record"`.
  - Cíle mají `basis: "computed"`, protože jejich progres počítá Hub. UI k nim napíše „výpočet“.
  - Read tool, který vrátil prázdný výsledek nebo chybu, se ohlásí v `missing`. UI pak ukáže „V Hubu se nenašla
    data: …“.
- **API:** `/chat` vrací navíc `sources[]` (`kind, id, title, subtitle, href, kind_label, basis, updated_at, stale`)
  a `missing[]`. U návrhu změny (pending akce) se zdroje nepočítají. Chyba při dohledání odpověď nikdy neshodí,
  zdroje jsou pak prázdné.
- **Frontend:** `lib/answerSources.ts` jako pojistka tvaru propustí jen interní cesty (`/…`, ne `//`, schéma ani
  mezery). Komponenta je `components/ai/AnswerSourcesList.tsx`.
- **Omezení:** zdroje se neukládají do historie konverzace, ukazují se jen u čerstvé odpovědi (bez migrace).
  Záznam, který odpověď popíše jinými slovy, než je jeho název, se nenajde. Nikdy se tak neukáže špatný zdroj,
  nanejvýš žádný.
- **Stejné názvy:** má-li víc záznamů stejný název (dvě zkoušky „Zápočtový test“), odkáže se jen ten jediný,
  který model v tomto požadavku dostal z read toolu i s ID (a druhem podle toolu). Když identitu data neurčí
  (jen text kontextu, víc kandidátů), neodkáže se žádný z nich.

## Limity AI a povolené modely (MRK-258)

Pojistka proti nechtěným nákladům: Hub kontroluje **každý pokus** o volání modelu dřív, než odejde požadavek. To platí pro chat, shrnutí konverzace, Denní a Týdenní přehled i Obrazovku z PC. Kód: `backend/llm_guard.py`, tabulka `ai_usage_counters` (migrace `0048_ai_usage_counters`), API `GET/PUT /ai/budget`, UI **Nastavení Jarvise → Limity AI**.

1. **Poskytovatel:** host `GROQ_BASE_URL` musí být `api.groq.com`. Loopback je povolený jen pro lokální mock a CI. Jakýkoli jiný host = žádné volání.
2. **Modely:** volat se smí jen modely ze seznamu `allowed_models`.
   - Výchozí seznam tvoří modely chatu a shrnutí z konfigurace (`GROQ_MODEL`, `GROQ_SUMMARY_MODEL`).
   - Vision model (`GROQ_VISION_MODEL`) se musí povolit ručně.
   - Na jiný model se nic automaticky nepřepíná.
3. **Limity:** denní a měsíční počet volání a tokenů, počítané podle pražského dne a měsíce.
   - Výchozí: 500 volání a 300 000 tokenů za den, 10 000 volání a 6 000 000 tokenů za měsíc.
   - 0 = AI vypnutá.
   - Rezervace je atomická: podmíněný `UPDATE … WHERE calls + 1 <= limit AND tokens + odhad <= limit` pro den i měsíc najednou, takže limit nepřekročí ani souběžné požadavky.
   - Každý retry je nový pokus a rezervuje se znovu.
   - Po odpovědi se odhad nahradí skutečným `usage.total_tokens`. Neúspěšný pokus se počítá jako volání s 0 tokeny.
4. **Fail closed:** když počítadlo nejde přečíst nebo zapsat (DB nedostupná, chybí tabulka, poškozené nastavení), model se nevolá.

Co uživatel uvidí po zablokování:
- **Chat:** text o vyčerpaném limitu, stejný typ chyby jako denní limit u Groqu (`DailyLimitError` s atributem `budget_code`).
- **Přehledy:** kategorie `budget`, nový pokus za 3 h. Deterministický náhled se zobrazuje dál.
- **Vision:** 429 (limit) nebo 403 (nepovolený model nebo poskytovatel). Snímek se nezapočítá do denního limitu Vision.

Počítadla jsou **lokální odhad Hubu, ne faktura poskytovatele**. Tokeny se odhadují deterministicky ze zpráv, schémat nástrojů a stropu výstupu, u Vision paušálem za snímek. Skutečné náklady a podmínky bezplatného použití ověřuj v konzoli poskytovatele. Ukládají se jen čísla: žádný obsah promptu, odpovědi ani klíče.
