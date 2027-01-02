# Počítač – Jarvis na PC (MRK-154)

Agent Jarvise na Windows PC: spustí aplikaci, vypne / uspí / zamkne PC (i s časovačem), hlásí stav a nahrává WoT
replaye. Tenhle dokument popisuje backendový základ (MRK-155): párování, token zařízení, stav a frontu příkazů.
Aplikace pro Windows je MRK-156, stránka Počítač a Jarvis MRK-157, replaye MRK-158 (níže), postavička MRK-17,
ranní pozdrav MRK-163.
Analýza obrazovky na vyžádání (Vision) je zatím jen návrh: [vision-spike.md](vision-spike.md) (MRK-190).

## Principy bezpečnosti

- **Agent se připojuje sám ven** k Hubu (přes Tailscale, stejná adresa API jako frontend). Na PC se neotevírá port.
- **Token zařízení** (`secrets.token_urlsafe(32)`) vidí jen agent v odpovědi na párování; v DB je jen SHA-256 hash
  (`devices.token_hash`). Platí **jen** pro `/device/agent/*`:
  - `main.require_auth` tuhle cestu propouští bez session cookie (`DEVICE_AGENT_PREFIX`) a `router.require_device`
    tam vyžaduje `Authorization: Bearer <token>` – session cookie na endpointy agenta nestačí;
  - jinde token neplatí, protože `require_auth` čte jen session cookie.
  - Pozor: když je přihlašování vypnuté (prázdný `AUTH_PIN_HASH`, jen vývoj), uživatelské `/devices/*` jsou otevřené
    jako celé API; endpointy agenta token chtějí vždy.
- **Párovací kód** – 8 znaků bez zaměnitelných (`ABCD-EFGH`), v DB hash, platí 10 min, jednou; nový kód zneplatní
  předchozí. Neplatné pokusy: max 5 za 10 min z jedné adresy (pak 429). Max 5 aktivních zařízení.
- **Odvolání** (`POST /devices/{id}/revoke`) nastaví `revoked_at`: token přestane platit okamžitě, čekající příkazy
  propadnou. Řádek se nemaže (historie příkazů).
- **Jen allowlist příkazů** (`modules/computer/models.COMMAND_KINDS`), payload se přepíše jen na povolená pole:

  | kind | payload | poznámka |
  |---|---|---|
  | `launch_app` | `app_id` | jen aplikace, kterou agent sám nahlásil v heartbeatu; Hub nikdy neposílá cestu ani argumenty |
  | `power` | `action` (`shutdown` / `sleep` / `lock`), `delay_seconds` 0–14400 | časovač drží agent |
  | `power_cancel` | – | zruší časovač |

- **Krátká platnost** – příkaz platí 2 min (`COMMAND_TTL`); nevyzvednutý propadne (`expired`), vypnuté PC ho nikdy
  neprovede pozdě. Vyzvednutý bez výsledku do 10 min taky propadne. Příkaz pro PC, které není online (heartbeat
  starší než 90 s), se vůbec nevytvoří (409). Propadání je líné (při čtení / vyzvednutí), bez scheduleru.
- Tlačítko v Hubu = potvrzení. Jarvis bude příkazy zakládat až po potvrzení pending akce (MRK-157), nikdy přímo.

## API

Uživatel (session):

| | |
|---|---|
| `GET /devices` | aktivní zařízení: `online`, `last_seen_at`, `status`, `apps` (nikdy token ani hash); `app_time` = čas v aplikacích (MRK-164) |
| `POST /devices/pairing-code` | `{code, expires_at}` |
| `PATCH /devices/{id}` | přejmenování `{name}` |
| `POST /devices/{id}/revoke` | odvolání |
| `GET /devices/{id}/commands?limit=` | posledních N příkazů se stavem a výsledkem |
| `POST /devices/{id}/commands` | `{kind, payload}` → zařazený příkaz |

Agent (token zařízení, kromě párování):

| | |
|---|---|
| `POST /device/agent/pair` | `{code, name, platform: "windows", agent_version}` → `{device_id, name, token}` |
| `POST /device/agent/heartbeat` | `{status, apps, agent_version}` každých ~30 s |
| `GET /device/agent/commands?wait=0..25` | long-poll; vrací a označí `delivered` čekající platné příkazy |
| `POST /device/agent/commands/{id}/result` | `{ok, message}` → `succeeded` / `failed` |
| `GET /device/agent/greeting` | ranní pozdrav (MRK-163): `{date, text}`; `text` = null před 5:00 |
| `GET /device/agent/personality` | profil osobnosti Jarvise (MRK-184): `{version, traits, preset, is_default, updated_at}` – jen styl projevu draka; agent se ptá jednou za minutu (po chybě za 3 min) a drží ho v cache (MRK-185, `docs/jarvis.md`) |
| `GET /device/agent/events` | události pro draka (MRK-181): `{date, events: [{id, kind, mood, text, priority}]}` – bez stavu na serveru, agent se ptá jednou za minutu (po chybě za 3 min) a každé `id` ukáže jen jednou |
| `GET` / `POST /device/agent/work-timer` | časovač směny (MRK-240): stav `{status: idle/running/paused, timer, preview}` a příkaz `{action: start/pause/resume/finish/discard, timer_id, project?, hourly_rate?, description?, hours?}` – stejná služba `work_timer` jako Hub (`/work/timer`), audit se zdrojem „desktop“; vypnutý modul Práce = 404. Okno draka s časovačem = MRK-244 |

Heartbeat ukládá jen známá pole s mezemi (`service.sanitize_status`): `cpu_percent`, `ram_percent`,
`uptime_minutes`, `disks` [`name`, `free_gb`, `total_gb`] (max 12) a `running` (jen id z nahlášených aplikací).
Aplikace: `[{id, name}]`, `id` = `[a-z0-9][a-z0-9_-]{0,39}`, max 50.

## Audit a události

Do Aktivity (oblast `computer`) ve stejné transakci: vytvoření párovacího kódu, spárování, přejmenování, odvolání,
zařazení příkazu, výsledek a propadnutí. Fakta jsou doménové události (`docs/domain-events.md`):
`computer.device.paired`, `computer.device.revoked`, `computer.command.completed` / `.failed` / `.expired`.
Heartbeat (`last_seen_at`, `status`, `apps`) a čas vyzvednutí (`delivered_at`) jsou provozní telemetrie bez Aktivity
(jako `last_seen_at` přihlašovací session).

## Aplikace pro Windows (MRK-156)

`desktop/` – Tauri 2 aplikace „Jarvis pro PC“ (návod: [desktop/README.md](../desktop/README.md)). Token ve Správci
pověření Windows, nastavení (bez tokenu) v `%APPDATA%\StandaHub\jarvis-agent.json`. Heartbeat každých 30 s,
long-poll 15 s, po chybě backoff 5–60 s; odmítnutý token (odvoláno) agenta zastaví, dokud se znovu nespáruje.
Napájení běží přes časovač v aplikaci (okamžitá akce počká 3 s na nahlášení výsledku). CI: workflow
`.github/workflows/desktop.yml` (jádro na Linuxu, build + instalátor NSIS na Windows → artefakt
`jarvis-pro-pc-windows`).

### Automatické aktualizace (MRK-174)

- **Vydání:** push do `main`, který mění `desktop/`, spustí workflow Desktop agent. Ten nastaví verzi
  `0.2.<číslo běhu>` (jen v CI, v gitu zůstává 0.1.0), postaví podepsaný instalátor a vydá GitHub Release
  `desktop-v<verze>`. Pak do release `desktop-latest` nahraje `latest.json` a stálý `Jarvis-pro-PC-setup.exe`
  (`desktop/scripts/release-manifest.mjs`, `publish-release.sh`). PR buildy jsou bez podpisu a nic nevydávají.
- **Podpis:** soukromý klíč je jen v GitHub Secrets `TAURI_SIGNING_PRIVATE_KEY` a
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Bez nich vydání selže. Veřejný klíč je v `desktop/src-tauri/tauri.conf.json`.
  Aplikace ověří podpis instalátoru před instalací. Výměna klíče = nová verze s novým veřejným klíčem podepsaná
  ještě starým klíčem (jinak je potřeba ruční reinstalace).
- **Aplikace** (`agent-core/src/update.rs`, vlákno `update` v `main.rs`): první kontrola 2 min po startu, pak
  každých 6 h, po chybě za hodinu. Během hry (`fullscreen_busy`) nebo časovače napájení instalaci odloží o 5 min.
  Instaluje NSIS v režimu passive a aplikace se po restartu spustí na pozadí (`resume_hidden`). Hub v tom roli nemá:
  aplikace stahuje jen z GitHub Releases a Hub jí nemůže podstrčit adresu ani soubor.

## Zapnutí na dálku – Wake-on-LAN (MRK-161)

Vypnuté nebo uspané PC jde zapnout z Hubu: stránka Počítač → **Zapnout** (s potvrzením), nebo Jarvis
(„zapni počítač“ → `manage_computer` `wake` → pending akce → potvrzení).
- **MAC:** aplikace Jarvis pro PC posílá v heartbeatu `status.wol_mac` – MAC kabelové síťovky (rozhraní „Ethernet…“,
  bez virtuálních a Wi-Fi; `agent-core/src/protocol.rs` `wired_mac`). Hub ji jen ověří (`wol.normalize_mac`) a uloží
  se stavem. Uživatel ani AI ji nezadávají. `wake_ready` v `GET /devices` = PC jde zapnout.
- **Budíček:** `POST /devices/{id}/wake` (`service.wake_device`) – jen spárované, neodvolané a offline PC se známou MAC,
  nejvýš jednou za minutu. Do Aktivity jde `wake_sent` ve stejné transakci; když paket neodejde, transakce se vrátí
  (502). Není to příkaz ve frontě: vypnuté PC nic nevyzvedává, o výsledku svědčí až první heartbeat.
- **Síť:** `modules/computer/wol.py` pošle magický paket (102 B) na `WOL_TARGET` (`host:port`, prázdné = broadcast
  `255.255.255.255:9`). V produkci backend běží v Docker bridge síti, odkud broadcast do LAN sám neprojde. Dvě cesty:
  1. **Směrovaný broadcast** (bez dalšího kontejneru): `WOL_TARGET=<broadcast LAN, např. 192.168.1.255>:9` a na serveru
     `net.ipv4.conf.all.bc_forwarding=1` + totéž pro LAN rozhraní (trvale v `/etc/sysctl.d/`). Linux pak paket
     z kontejneru do LAN pustí jako broadcast.
  2. **Relay** `backend/scripts/wol_relay.py` v síti hostitele: přijme jen přesně tvarovaný magický paket (volitelně jen
     MAC z `WOL_RELAY_ALLOWED_MACS`; neplatná položka = relay nenastartuje, `WOL_RELAY_CONFIG_INVALID`) a rozešle ho do LAN, nejvýš jednou za 10 s na MAC. Nemá DB ani tajemství.
     `WOL_TARGET` pak míří na relay. Nasazení relay jako služby patří do produkční větve (`deploy/`).
- **Předpoklady na PC:** Wake-on-LAN zapnuté v BIOSu/UEFI a ve Windows (Správce zařízení → síťová karta → Řízení
  spotřeby: „Povolit tomuto zařízení probudit počítač“ + „Jen magický paket“; Upřesnit: „Wake on Magic Packet“).
  U vypnutí (ne uspání) bývá potřeba vypnout Rychlé spuštění Windows. PC na kabelu, server ve stejné domácí síti.

## Stránka Počítač a Jarvis (MRK-157)

- **Stránka `/devices`** (navigace „Počítač“ ve skupině Další, `frontend/modules/computer/`). Ukazuje:
  - online / offline, kdy se PC naposledy ohlásilo, procesor, paměť, jak dlouho je zapnuté, co běží a disky;
  - tlačítka aplikací z místního seznamu PC;
  - **Napájení**: časovač Hned / 15 min / 30 min / hodina / 2 h / 4 h. Vypnout a uspat jen přes potvrzovací dialog,
    zamknout hned. K tomu **Zrušit časovač**;
  - posledních 5 příkazů se stavem (Čeká na PC → Hotovo / Selhalo / Propadlo);
  - **Spárovat počítač**: kód a adresa Hubu pro aplikaci;
  - **Odvolat počítač**.

  Klik na tlačítko je potvrzení. Dokud čeká nějaký příkaz, stránka se obnovuje každé 3 s, jinak každých 15 s.
- **Jarvis**:
  - jeden write tool `manage_computer`: `launch_app` (aplikace podle názvu nebo id ze seznamu PC), `shutdown` /
    `sleep` / `lock` (volitelně `delay_minutes` ≤ 240) a `cancel_timer`;
  - resolver (`modules/computer/ai_actions.py`) ověří PC (jedno, nebo podle názvu), aplikaci (nejednoznačná nebo
    neznámá → `not_prepared` s kandidáty) a online stav. Do plánu uloží přesný příkaz;
  - potvrzení pending akce ho zařadí do fronty (`user_context=ai_confirm`). PC mezitím offline, odvolané nebo bez
    aplikace → `StaleTarget`, nic se neodešle;
  - stav PC dostává Jarvis v CURRENT STATE sekci modulu (`integrations.context_computer`: online, co běží, co umí
    spustit, poslední příkaz). Samostatný read tool není, ušetří tokeny.
- **Routing** (`tool_router.py`):
  - slovesa `spusť / pusť / vypni / uspi / zamkni / zapni` znamenají write záměr;
  - s oblastí Počítač a příkazovým slovesem (nebo „zruš“) se nabídne jen `manage_computer`, takže „hodinu“
    není práce a „WoT“ není grind;
  - „připomeň mi za hodinu vypnout PC“ zůstává připomínka;
  - „zapiš 2 hodiny práce na počítači“ zůstává práce.

### Rychlé akce z telefonu (MRK-167)

Zkratky nainstalované aplikace Hubu (dlouhé podržení ikony na Androidu) otevřou `/devices?akce=zamknout` nebo
`/devices?akce=wot`.
- Stránka vybere první online PC (u WoT aplikaci `wot`, jinak podle názvu) a ukáže **potvrzovací dialog**.
- Příkaz se pošle až po potvrzení, stejnou cestou jako tlačítko na stránce (`POST /devices/{id}/commands`).
- Po potvrzení i zrušení se `?akce=` z adresy smaže. Offline PC nebo chybějící WoT stránka jen oznámí.
- Logika: `quickAction` v `frontend/modules/computer/lib.ts`.

Třetí zkratka **Stav serveru** (`/server`) čte veřejné `GET /health`: server, databáze, migrace, plánovač
a poslední záloha.

## Replaye z PC (MRK-158)

- Agent hlídá složku `replays` klienta WoT každých 20 s. Cestu bere z nastavení, jinak ze složky vedle
  `WorldOfTanks.exe` ze seznamu aplikací (`agent-core/src/replays.rs`).
- Při prvním zapnutí nebo změně složky se existující replaye jen označí jako hotové. Nahrávají se jen nové bitvy, ne
  historie. `temp.wotreplay` (rozehraná bitva) se přeskočí. Soubor se nahraje, až je dopsaný: 10 s bez změny
  a stejná velikost jako při minulém prohledání. Nejvýš 3 soubory na jedno prohledání.
- `POST /device/agent/replays?filename=…` (token zařízení, surové tělo):
  - jádrový most `device_replay_bridge.py` ověří, že je modul World of Tanks dostupný (jinak 409
    `module_unavailable`), a zavolá stejné `wot_replay_service.upload_replay` jako ruční upload: validace,
    duplicita podle SHA-256 (409 `duplicate`), parser, párování s čekajícím M-kem;
  - Aktivita: „Replay nahrán: … (z počítače „…“)“, `user_context=device`.
- Agent bere nahráno, duplicitu i trvalé odmítnutí (není to replay, moc velký) jako hotové. Síťová chyba a vypnutý
  modul WoT se zkusí znovu. Odvolaný token nebo jiná relace nenahraje nic.
- Stav (zapnuto, počet nahraných) jde v heartbeatu, takže ho stránka Počítač ukáže s odkazem na knihovnu replayů.
  Zapnout, vypnout a změnit složku jde v okně aplikace. Přepínač v Hubu by potřeboval nový druh příkazu (migrace
  CHECK constraintu), proto není.

## Čas v aplikacích (MRK-164)

Kolik času na PC běžely aplikace ze seznamu (hlavně hry). Počítá se deterministicky z heartbeatu, bez AI.
- `modules/computer/app_time.py`: heartbeat (`service.heartbeat`) promítne `running` do intervalů
  `device_app_sessions` (migrace `0039_device_app_sessions`).
  - Nový řádek vzniká jen při spuštění aplikace. Dokud běží, posouvá se `last_seen_at`. Po zavření se nastaví
    `ended_at`.
  - Výpadek heartbeatu delší než 2 min (PC vypnuté, uspané, offline) interval ukončí v čase posledního heartbeatu.
    Mezera se nepočítá.
- `app_time.summary`: dnes, tento týden (po–ne) a posledních 7 dní, po pražských dnech (interval přes půlnoc se
  rozdělí), jen z aktivních (neodvolaných) PC. Na stránce Počítač je karta **Čas v aplikacích**.
- Jarvis dostane v kontextu modulu Počítač řádek „Čas v aplikacích na PC dnes / tento týden: …“, takže umí
  odpovědět na „kolik jsem dnes hrál“.
- Hlídání **Hraní před zkouškou** (MRK-171, `modules/computer/watch.py`): blíží-li se zkouška a hry dnes běžely
  déle než limit, Hub upozorní (zvonek, Dnes u zkoušky, push). Launchery a chat (`app_time.NON_GAME_APP_IDS`:
  Discord, Steam, Game Center…) se do času her nepočítají. Dny a limit hodin jdou nastavit v Nastavení →
  Hlídání ([proactive-engine.md](proactive-engine.md)).
- Je to provozní telemetrie jako heartbeat, proto bez Aktivity. Odvolání PC jeho čas ze souhrnu vyřadí, smazání
  řádku PC (nikdy se neděje) by intervaly smazalo (`ON DELETE CASCADE`).
- Přesnost: aplikace se počítá od prvního heartbeatu, kdy běží (až 30 s rozdíl).

## Postavička na ploše (MRK-17)

Druhé okno aplikace Jarvis pro PC (`desktop/ui/mascot.*`): průhledné, vždy navrchu, bez tlačítka na hlavním panelu.
- Výraz a bublinu počítá `agent-core/src/mascot.rs` ze stavu agenta (čistá logika s testy). Okno si ho čte
  příkazem `mascot_state`.
- Klik otevře `<adresa Hubu>/ai` (`open_hub`). Adresa je jen z místního nastavení, Hub ji poslat nemůže.
- Ve hře a na celé obrazovce se postavička skryje (`system::fullscreen_busy`).
- **3D (MRK-175, model MRK-178):** malý kybernetický drak. Model se staví v kódu
  (`desktop/scripts/dragon/model.mjs`) a exportuje do GLB (`desktop/scripts/build-dragon.mjs`, součást `npm run vendor`).
  Okno ho dostane jako base64 modul a načte vendorovaným `GLTFLoader` – CSP nepovoluje fetch ani cizí skripty.
  - Vzhled: matný grafit #20262E, tmavý titan #46515D, klouby #101419, tyrkysová #00D9FF jen na očích, reaktoru
    a několika spárách. Reaktor je samostatný díl (objímka, vnější prstenec, vnitřní jádro).
  - Rig = pojmenované uzly: `Body`, `Chest`, `Reactor`/`_Ring`/`_Core`, `Neck`, `Head`, `Jaw`, `Eye_L/R` (+ výrazy
    `_Open/_Happy/_Closed`), `Wing_L/R` (+ `_Hand`), `Arm_L/R`, `Hips`, `Tail_01…10`.
  - Klipy v GLB (`desktop/scripts/dragon/animations.mjs`), každý stav má vlastní postoj:
    - `Idle`: sedí uvolněně, dýchá, pohupuje hlavou, líně vlní ocasem;
    - `Thinking`: hlava výrazně nakloněná na stranu, jedna tlapa zvednutá k hrudi a poklepává, ocas ťuká špičkou,
      reaktor pulzuje rychleji, tečky;
    - `Success`: narovná se, hruď ven, hlava nahoru, křídla se pootevřou, oči ^^, zeleně;
    - `Warning`: hlava vysoko, křídla napůl roztažená, ocas napjatý, vykřičník, žlutě;
    - `Error`: přikrčený, napjatý, hlava sklopená vpřed, ocas se cuká, oranžovo-červeně;
    - `Sleep` (Jarvis pozastavený): leží jako sfinga, hlava na předních tlapách, křídla složená na zádech, ocas
      stočený kolem těla, zavřené oči, tlumené světlo, pomalý dech, „z z“ stoupají od hlavy.
  - Usínání a probouzení (MRK-179, klipy `Sleep_Enter` / `Sleep_Exit`): místo prolnutí zívne a lehne si (oči zavře
    až v půlce ulehání); při probuzení zvedne hlavu, rozhlédne se, posadí se, protáhne s roztaženými křídly a otřepe.
  - Klik (MRK-179, `React_Click`): poskočí, zvědavě nakloní hlavu k divákovi a cukne křídly, pak se otevře Hub
    (`mascot.js` posílá událost `jarvis-poke`). Ve spánku a při „omezit pohyb“ bez reakce.
  - Varianty idle (MRK-179): v klidu jednou za 20–60 s krátká akce – rozhlédnutí, protažení, zívnutí, zavrtění
    ocasem, kontrola křídla, otřepání (klipy `Idle_*`, nikdy dvakrát stejná po sobě). Každá začíná i končí v póze
    Idle, takže navazuje bez skoku. Nehraje se pod kurzorem, 8 s po změně výrazu ani při „omezit pohyb“; během akce
    se kreslí 30 snímků/s, jinak platí klidových 15.
  - Výchozí velikost 160 × 160 px (okno 170 × 250 i s bublinou). Kamera se při startu zaostří na skutečné body
    modelu ve všech postojích (každý 4. vrchol), takže drak vyplní plátno a nahoře zbude místo na ukazatele.
  - Změna stavu = prolnutí postojů (0,9 s) a barvy. Mrkání, výraz očí a sledování kurzoru přidává runtime
    (`desktop/ui/mascot3d.js`). Ve hře se schová (viz výše).
  - Výkon: v klidu 15 snímků/s, ve spánku 8, při přechodu a pod kurzorem 30; smyčka se mezi snímky neprobouzí
    (časovač, ne 60× requestAnimationFrame). Skryté okno nekreslí. Při „omezit pohyb“ ve Windows jen jeden klidný
    snímek na změnu výrazu. ~26 tis. trojúhelníků, ~75 draw callů na snímek.
  - Když WebGL nebo model nejde (nebo se kontext ztratí), zůstane původní SVG postavička.
  - Testy: `node --test desktop/scripts/dragon/dragon.test.mjs` (rig, klipy, rozdílné postoje, smyčky, GLB).
- Kromě stavu a událostí agenta (příkazy, replaye, časovač) ukazuje ranní pozdrav a události z Hubu (níže).

### Drak žije s PC (MRK-180)

Drak reaguje na to, co agent ví sám o PC – bez nových dat z Hubu a bez AI.
- **Přítomnost** (`agent-core/src/life.rs`, čistá logika s testy): agent každou sekundu čte nečinnost vstupu
  (`GetLastInputInfo`), zamčení relace (`OpenInputDesktop`) a místní hodinu PC (`GetLocalTime`) –
  `src-tauri/src/system.rs`. 10 min bez vstupu nebo zamčeno = uživatel je pryč.
- **Návrat k PC:** drak po probuzení zvedne hlavu a zamává křídlem (`Idle_WingCheck`, do 20 s od návratu, jednou na
  návrat podle `life.return_rev`) a agent se hned zeptá Hubu na ranní pozdrav (pořád jen jednou za den).
- **Denní doba** (5–10 ráno, 10–18 den, 18–23 večer, jinak noc): ráno se víc protahuje, večer víc zívá, v noci je
  ospalý – víc zívá, míň dovádí, delší pauzy, pomalejší pohyby a tlumenější reaktor.
- **Únava:** první hodinu práce bez pauzy nic, pak roste až do 100 % po 5 h. Unavený drak víc zívá, míň vrtí ocasem,
  má delší pauzy a pomalejší klidové pohyby (nejvýš o 25 %). Pauza aspoň 15 min únavu vynuluje.
- **Bez uživatele u PC** dělá klidové akce 4× méně často.
- **Kurzor:** když stojí nad drakem 2 s, drak zvědavě nakloní hlavu; pomalé přejíždění (aspoň 0,6 s) je „hlazení“ –
  blaženě přivře oči a reaktor „přede“ (jemně pulzuje). Rychlý přejezd nic nedělá.
- Přednost má výraz: všechno výše platí jen ve výrazu „idle“, ve hře je drak schovaný a při „omezit pohyb“ zůstává
  jen klidný snímek. Stav jde v `mascot_state` jako `life: {daypart, fatigue, away, return_rev}`; logika v
  `desktop/ui/dragon-behavior.js`, testy v `desktop/scripts/dragon/dragon.test.mjs`.

### Vrstvené reakce – jeden tvor, ne nezávislé klipy (MRK-246)

Jeden řadič (`desktop/ui/dragon-behavior.js`, čisté funkce s testy) vybírá hlavní pózu a k ní jen slučitelné jemné
vrstvy. `mascot3d.js` dál jen hraje klipy, nevzniká žádný druhý engine.
- **Priorita hlavní pózy:** přechod (ulehnutí, vstávání, vzlet, přistání) > pohyb po ploše > reakce (úspěch, pozor,
  chyba, klik) > spánek > klid.
- **Přechody výrazu (`moodTransition`):**
  - upozornění ve spánku: drak nejdřív zvedne hlavu a posadí se (`Sleep_Exit`), teprve pak zaujme postoj výrazu;
  - nový výraz během vstávání nebo přistání: přechod se dohraje a skončí rovnou v novém postoji, nic se neutne v půlce.
- **Jemné vrstvy (`poseLayers`):**
  - sledování kurzoru hlavou a zornicemi: plně v klidu, zlehka v reakci a za cesty, vůbec při přechodu a ve spánku;
  - nad klidovou akcí, která sama hýbe hlavou (rozhlédnutí, zívnutí…), se sledování stáhne;
  - mrkání: jen u otevřených očí a mimo přechod;
  - naklonění hlavy a hlazení: jen v čistém klidu.
  
  Váhy vrstev dojíždějí plynule.
- **Přerušení klidové akce** (nový výraz, klik, začátek cesty): akce doběhne z aktuální váhy k nule (`releaseStep`) a
  nezastaví se naráz. Měřeno na snímcích (Chromium, SwiftShader): největší změna mezi dvěma snímky při přerušení klesla z ~3,7 na ~1,5.
- Omezený pohyb a skrytí okna se nemění: jeden klidný snímek bez prolínání.

### Historie s drakem (MRK-191)

Drak si pamatuje, jak dlouho jste spolu a jak spolu vycházíte – jen pár souhrnných čísel v nastavení agenta
(`dragon_history` v `config.json`), nic se neposílá do Hubu ani do AI. Logika: `agent-core/src/history.rs` (testy).
- **Co se ukládá:** datum prvního spuštění, počet kliknutí a pohlazení (pohlazení = jedno souvislé „hlazení“
  kurzorem, s hysterezí), kolik minut drak odpočíval v které z 9 oblastí obrazovky (3×3), kolikrát hrál které
  klidové animace (jen názvy klipů, nejvýš 24) a id už ukázaných milníků (nejvýš 64). Žádný obsah obrazovky,
  žádné klávesy, žádné časy jednotlivých interakcí.
- **Milníky:** 100, 500, 1 000, 5 000 a 10 000 interakcí a výročí prvního dne. Drak ukáže radostnou bublinu
  („Už 100 společných chvilek…“, „Dneska jsme spolu přesně rok!“) a oslaví ji (reakce na klik + vzácné
  oklepání `Idle_Shake`). Jen když je postavička vidět, bublina je volná a PC není ve hře ani na celé obrazovce –
  jinak milník počká. Víc milníků najednou (po resetu, dlouhé pauze) = jen ten nejvyšší, ostatní se tiše označí.
- **Nic se nevynucuje:** za nečinnost se nic neubírá, drak nic nepožaduje a historie nemění žádná oprávnění.
- **Přehled a reset:** v okně nastavení karta *Drak* (spolu od, interakce, oblíbené místo, nejčastější animace,
  počet milníků) a tlačítko *Smazat historii draka* (s potvrzením) – dnešek se pak stane novým prvním dnem.
- Poškozená historie v `config.json` se zahodí (začne od nuly), zbytek nastavení zůstane. Zápis na disk nejvýš
  jednou za minutu (kliky a hlazení se sčítají v paměti).
- Agent drží v `mascot_state` `milestone_rev`; `mascot.js` při jeho změně pošle `jarvis-milestone` 3D drakovi a
  události `jarvis-record` (pohlazení, přehrané animace) předá příkazem `dragon_record`.

Testy: Rust `history::tests` a `config::tests`, `desktop/scripts/dragon/dragon.test.mjs` (oslava, hystereze hlazení).

### Ranní pozdrav (MRK-163)

Jednou denně (po prvním zapnutí PC od 5:00) postavička ukáže na 40 s bublinu s přehledem dne, např.
„Dobré ráno. Dnes: 08:00 Matematika, 14:00 Trénink a 2 další. 1 věc čeká na pozornost.“
- Text skládá Hub deterministicky z Dneška (`device_greeting_bridge.compose` nad `today_service.build_today`), bez AI.
  Úvod a případný komentář vybírá podle osobnosti z katalogu hlášek (MRK-186, `docs/jarvis.md`); fakta zůstávají.
  Volné bloky kalendáře se nepočítají, nejvýš 3 položky a 150 znaků (víc se do bubliny nevejde).
- Endpoint `GET /device/agent/greeting` vyžaduje token zařízení (stejně jako ostatní agentní endpointy). Text
  obsahuje jen názvy dnešních položek. Finance v Dnešku nejsou, takže ani v pozdravu.
- Agent (`agent-core/src/greeting.rs`) se ptá nejvýš jednou za 30 min, po chybě za 5 min. Datum posledního
  pozdravu si uloží do nastavení (`last_greeting_date`), takže ani po restartu nezdraví dvakrát.
- Jen když je postavička zapnutá. Ve hře se schová i s bublinou. Přednost má čerstvý příkaz a časovač napájení.

Testy: `backend/tests/test_device_greeting.py`, Rust `greeting::tests` a `mascot::tests`.

### Události z Hubu (MRK-181)

Drak nenápadně hlásí, co se děje v Hubu. Co a kdy, počítá Hub deterministicky (`backend/device_mascot_bridge.py`),
bez AI a bez stavu na serveru; agent (`agent-core/src/events.rs`) si pamatuje, co už ukázal.

| Událost | Kdy | Drak |
| --- | --- | --- |
| Termín (připomínka, událost kalendáře, plán, zkouška, úkol s časem) | 15 min předem, pak znovu 5 min předem | „V 10:12: …“ klidně; od 5 min „Už v 10:12: …“ ve střehu (warning) – čím blíž, tím neklidnější |
| Návyky | od 19:00, když některý ještě není splněný | „Ještě dnes: …“ |
| Návyky splněné | všechny dnešní hotové | radost (success) |
| Nové M-ko | milník WoT za posledních 6 h (jen se zapnutým modulem WoT) | radost: „Nové M-ko: Tiger I!“ (víc M-ek = jedna bublina) |
| Čas ve hrách | od 2 h za den, jednou za každou celou hodinu (bez launcherů a chatu) | „Dnes už 2 h 15 min ve hrách.“ |
| Provoz | nevyřešené provozní oznámení (zastavené nasazení, selhaná záloha mimo server) | ve střehu (warning), pevný titulek nejnovějšího oznámení (+ počet dalších) |
| Časovač vypnutí / uspání | posledních 30 s | zívne a lehne si, bublina dál odpočítává (agent sám) |

- Ukazuje se po jedné (nejvyšší priorita první: provoz, termín za ≤ 5 min, termín, M-ko, návyky, hry) na 20 s, jen
  když je bublina volná (žádný čerstvý příkaz, časovač, aktualizace ani pozdrav) a PC není ve hře ani na celé
  obrazovce – událost počká. Co Hub mezitím přestal posílat (termín prošel), se už neukáže. Odpověď Hubu
  starší než 2 min (výpadek Hubu) se neukazuje vůbec.
- Hub neomezuje počet událostí (nezná, co agent už ukázal – limit by mohl trvale schovat další). Provozní oznámení
  i čerstvá M-ka jsou vždy jedna událost; nové id dostane, jen když přibude novější záznam.
- Každé `id` jen jednou: ukázaná id si agent uloží do nastavení (`seen_events`, nejvýš 100), takže se nic
  neopakuje ani po restartu. Id nesou datum, termín má zvlášť id pro 15 a 5 min.
- Hub posílá jen časy, názvy a počty. Finance sem nejdou (MRK-60): Dnešek je nepřidává a jiný zdroj se nečte.
  Brány vypnutých modulů platí (Dnešek; M-ko jen se zapnutým WoT).
- Zatím ne: hodnocení hry z replaye (radost / útěcha) a nastavitelná hranice času ve hrách – navazující krok.

Testy: `backend/tests/test_device_mascot_events.py`, Rust `events::tests` a `mascot::tests`.

### Časovač u draka (MRK-244)

Malé okno „Časovač…“ (rychlé menu draka i lišta) se stopkami, odpočtem a časovačem směny. Bez AI a bez nových dat
v Hubu.
- **Stopky a odpočet** běží v agentovi (`agent-core/src/minitimer.rs`, čistá logika s testy). Okno je jen ukazuje
  a mezi dotazy si čas dopočítá (`ui/timer.js`), takže zavřené okno ani schovaný drak nic nezastaví.
  - Odpočet jde nastavit předvolbou (5 / 15 / 25 / 50 min) nebo zápisem `10` (min), `1:30` (h:mm) či `90s`, nejvýš
    na 24 h.
  - Po restartu aplikace se stopky i odpočet vynulují; nic se neukládá.
- **Konec odpočtu** drak ohlásí jednou bublinou „Odpočet 25 min doběhl.“ Hlášení počká, dokud je bublina
  obsazená, drak je skrytý, běží soustředění nebo něco přes celou obrazovku, nebo když Windows chce ticho
  (Nerušit). Okno ukazuje
  „Doběhl.“ hned.
- **Směna** je stav Hubu (`/device/agent/work-timer`, MRK-240), takže okno ukazuje totéž co web a telefon. Z okna
  jde jen začít, pauza a pokračovat; zápis a audit dělá Hub se zdrojem „desktop“.
  - Ukončení s projektem, sazbou a náhledem i zahození zůstávají v Hubu, na stránce Práce → Časovač směny.
  - Vypnutý modul Práce = česká hláška z Hubu.
  - Ztracená odpověď Hubu se neopakuje: okno jen znovu načte stav.
- Poznámky (z původního zadání) zatím ne – Hub nemá Inbox, kam by šly; otevřená otázka v PR.

Testy: Rust `minitimer::tests`, JS `scripts/dragon/dragon.test.mjs` (formát, vstup odpočtu, stav směny, zapojení).

Migrace `0037_computer_devices` (tabulky `devices`, `device_pairing_codes`, `device_commands`) a
`0039_device_app_sessions` (MRK-164), testy `backend/tests/test_computer_devices.py`,
`backend/tests/test_computer_ai.py`, `backend/tests/test_computer_app_time.py`.
