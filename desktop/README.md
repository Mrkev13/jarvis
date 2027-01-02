# Jarvis pro PC (MRK-156, MRK-17)

Malá aplikace pro Windows. Běží na pozadí s ikonou v oznamovací oblasti a provádí potvrzené příkazy ze
Standa Hubu:

- spustit aplikaci ze seznamu;
- vypnout, uspat nebo zamknout PC, i s časovačem a možností zrušit;
- posílat stav PC: online, vytížení, disky a co běží.

Backend a bezpečnost: [docs/computer.md](../docs/computer.md).

## Instalace

1. Stáhni nejnovější instalátor:
   [Jarvis-pro-PC-setup.exe](https://github.com/Mrkev13/jarvis/releases/download/desktop-latest/Jarvis-pro-PC-setup.exe)
   (release `desktop-latest`). Testovací build z PR je v GitHub Actions: workflow **Desktop agent** → běh →
   artefakt `jarvis-pro-pc-windows`.
2. Spusť ho. Instaluje se jen pro tvůj účet a nepotřebuje práva správce.
   Instalátor zatím není podepsaný, takže Windows SmartScreen ukáže varování: **Další informace → Přesto spustit**.
3. Aplikace potřebuje WebView2. Windows 10 a 11 ho obvykle mají, jinak ho instalátor doinstaluje.

## Aktualizace (MRK-174)

Aplikace se aktualizuje sama. Chvíli po startu a pak každých 6 hodin se podívá do release `desktop-latest`
(`latest.json`). Novou verzi nainstaluje, jen když neběží hra ani nic přes celou obrazovku a neběží časovač
napájení. Postavička mezitím ukáže „Aktualizuji se na verzi …“, aplikace se na pár sekund zavře a znovu spustí na
pozadí. Instalátor musí mít platný podpis (veřejný klíč je v `tauri.conf.json`), jinak se nenainstaluje.

V okně → Nastavení jde automatické aktualizace vypnout nebo je zkontrolovat hned.

## Spárování

1. V Hubu vytvoř párovací kód. Zatím jen přes API `POST /devices/pairing-code`, stránka Počítač přijde s MRK-157.
2. V okně Jarvise vyplň:
   - **Adresa Hubu** – stejná jako adresa API v prohlížeči, `https://…:8443`;
   - **kód** – platí 10 minut a jen jednou;
   - **název počítače**.
3. Token zařízení se uloží do **Správce pověření Windows**, nikam jinam. Odvolat ho jde v Hubu. Odpárování
   v aplikaci token smaže jen z PC, v Hubu zařízení ještě odvolej.

## Aplikace

- Při prvním spuštění Jarvis sám najde World of Tanks (běžná umístění klienta), Wargaming Game Center, Steam a
  Discord. **Najít znovu** hledání zopakuje a ručně přidané položky přitom zachová.
- Další aplikaci přidáš pod **Přidat aplikaci**: název, cesta k `.exe`, zástupce `.lnk` nebo odkaz (`steam://…`).
  Volitelně přidáš argumenty a název procesu, podle kterého Hub pozná, že aplikace běží.
- Hub zná jen id a název aplikace. Cestu a argumenty má jen tohle PC a Hub je poslat nemůže.

## Replaye z World of Tanks (MRK-158)

- Po bitvě Jarvis sám nahraje nový replay do knihovny replayů v Hubu (World of Tanks → Replaye). Ruční upload
  není potřeba.
- Nahrávají se jen nové bitvy. Starší replaye, které už ve složce jsou, se při zapnutí přeskočí.
- Složku najde sám (`replays` vedle `WorldOfTanks.exe`). Jinou nastavíš v okně pod **Replaye z World of Tanks**.
- Stejný replay se do Hubu nenahraje dvakrát.
- Když je v Hubu modul World of Tanks vypnutý, replaye počkají.

## Jarvis na ploše (MRK-17)

- Malá postavička Jarvise vpravo dole nad hlavním panelem. Tažením ji přesuneš a pozici si pamatuje.
- **Klik** otevře chat s Jarvisem v Hubu (`/ai`) ve výchozím prohlížeči. Adresa Hubu pro prohlížeč je
  automaticky adresa API bez portu (`https://…:8443` → `https://…`). Jinou nastavíš v okně pod **Jarvis na ploše**.
- **Výraz:**
  - klid = připojeno;
  - zelený úsměv = příkaz se povedl nebo se nahrál replay (s bublinou na 8 s);
  - červené křížky = příkaz selhal;
  - tečky nad hlavou = běží časovač napájení (bublina „Vypnutí za … min“);
  - žlutý vykřičník = Hub nedostupný, PC nespárované nebo odvolané.
- **Ranní pozdrav:** jednou denně (první zapnutí od 5:00) ukáže na 40 s bublinu s přehledem dne z Hubu, třeba
  „Dobré ráno. Dnes: 08:00 Matematika a 2 další.“ Skládá ho Hub z Dneška, bez AI. Zdraví, jen když je postavička
  zapnutá.
- **Hotovo / Odložit z bubliny (MRK-203):** u připomínky nebo školního úkolu, na který drak upozorňuje, má bublina
  tlačítka. **Hotovo** připomínku odškrtne (úkol splní), **Odložit** nabídne stejné volby jako Dnešek (+15 min,
  +1 h, +3 h, zítra 8:00). Zapisuje Hub se svým auditem (v Aktivitě zdroj „drak na PC“), oznámení na telefonu se
  tím zavře. Bublina s tlačítky drží 60 s; když položku mezitím vyřídíš na telefonu nebo v Hubu, u draka do minuty
  zmizí. Když Hub akci odmítne, drak řekne proč („nic se neuložilo“); když neodpoví (výpadek, timeout), řekne, že
  neví, jestli se to uložilo, a pošle tě to ověřit do Hubu – nic se tiše neztratí ani se omylem neodloží dvakrát.
  Tlačítko patří ke konkrétní bublině: když ji mezitím vystřídá jiná, starší kliknutí se neprovede. Finance
  v bublinách nikdy nejsou.
- **Chat s Jarvisem u draka (MRK-204):** pravé tlačítko na drakovi (nebo ikona v liště) → **Napsat Jarvisovi…**
  otevře malé okno vedle draka. Je to tentýž Jarvis jako v Hubu – stejná konverzace (naposledy použitá, nebo
  **Nový chat**), paměť i osobnost; co napíšeš drakovi, je vidět v Hubu a naopak. Agent žádnou AI nemá, jen předá
  zprávu chatu Hubu. Návrh změny (např. nová připomínka) přijde jako karta s náhledem a zapíše se až po
  **Potvrdit** – stejnou cestou jako v Hubu (kontrola aktuálnosti, audit, vrácení). Během odpovědi drak přemýšlí,
  po ní se krátce zaraduje; okno ani drak práci neblokují. Když Hub zprávu odmítne, zůstane v políčku. Když
  se jen ztratí odpověď (timeout, výpadek), okno nic netvrdí: načte historii z Hubu a podle ní řekne, jestli zpráva
  dorazila (pak ji znovu neposílá), nebo ji můžeš poslat znovu. U potvrzení návrhu se ztracenou odpovědí kartu
  zavře a pošle tě ověřit výsledek do Hubu – změna se nikdy neprovede dvakrát.
- **Ve hře** a v jiné aplikaci přes celou obrazovku se sama schová – jen na monitoru, kde celá obrazovka běží
  (MRK-196: monitor okna v popředí); na ostatních monitorech zůstává. V režimu prezentace, nebo když monitor nejde
  zjistit, se schová všude (`SHQueryUserNotificationState`). Po návratu na plochu se zase ukáže.
- Vypnout jde v okně (**Jarvis na ploše**), z ikony v liště (**Jarvis na ploše: zobrazit / skrýt**) nebo Alt+F4 na
  postavičce.
- Omezený pohyb (Windows: Nastavení → Usnadnění → Efekty animace) vypne vznášení a mrkání.
- **Vzhled (MRK-199):** oči mají výraz podle stavu – klid otevřené, přemýšlení soustředěně přimhouřené, úspěch
  úsměv, upozornění vykulené, chyba zamračené, spánek zavřené. Zornice sledují kurzor, unavený drak má těžší víčka.
  Reaktor nasvěcuje pancíř kolem sebe. **Barvu reaktoru a očí v klidu** zvolíš v okně (**Jarvis na ploše → Vzhled**);
  úspěch, upozornění a chyba mají dál svou barvu. Nové části modelu jsou jen přidané – kostra a animace se nemění
  (hlídá test otisku kostry).

### Pohyb po ploše (MRK-188)

- **Bidýlko** je místo, kam draka přetáhneš (výchozí vpravo dole nad hlavním panelem). Občas se z něj sám
  projde po horní hraně hlavního panelu nebo přeletí kousek dál, chvíli tam posedí a vrátí se.
- **Jak často:** podle samostatnosti a hravosti v osobnosti Jarvise v Hubu. Výchozí profil zhruba jednou za
  10 minut, hravější častěji a víc létá. Pod samostatností 15 sám nikam nechodí.
- **Nikam nechodí:** když je pohyb vypnutý, drak je ukotvený, Windows mají omezený pohyb, drak přemýšlí, ukazuje
  bublinu nebo spí, nejsi u PC, nebo běží hra / něco přes celou obrazovku. Během hry se výlet hned ukončí.
- **Ruční přesun má přednost:** chytíš-li draka během cesty, cesta skončí a místo, kam ho pustíš, je nové bidýlko.
- **Zpět na bidýlko:** menu v liště, tlačítko v okně nebo zkratka (výchozí `Ctrl+Alt+Shift+H`). Okamžitě, i
  uprostřed letu. Bidýlko na odpojeném monitoru se nahradí nejbližším bezpečným místem na dostupné ploše.
- **Nouzové skrytí:** menu v liště nebo zkratka (výchozí `Ctrl+Alt+Shift+J`) draka hned schová, stejná zkratka ho
  vrátí.
- **Rychlé menu** (MRK-202): pravé tlačítko na drakovi (nebo klávesa Menu / Shift+F10, když má drak fokus) –
  zpět na bidýlko, ukotvit, průchozí pro myš, skrýt draka, otevřít Hub, nastavení draka. Stejné akce jako v liště.
  V plně průchozím režimu drak pravé tlačítko nedostane, menu je pak jen v liště.
- **Ukotvení** (menu v liště, okno) dočasně vypne procházky. **Průchozí pro myš** (menu v liště, okno): drak
  nezachytává klik ani tažení, kliky jdou do okna pod ním. Zpátky jde jen z lišty nebo okna.
- **Průchozí kliknutí** (MRK-198): průhledné části okna postavičky kliky nezachytávají – jdou do okna pod ní.
  Kliknout, pohladit a přetáhnout jde jen draka (a bublinu). Postavička 2× za s pošle hrubou masku (buňky 6 px)
  podle průhlednosti posledního snímku; agent podle polohy kurzoru přepíná průchodnost okna (blízko okna 25× za s,
  jinak 5× za s). Bez WebGL je drakem celé tlačítko. Nad průhlednými místy drak nevidí kurzor (nesleduje ho hlavou).
- Zkratky nastavíš v okně (prázdné = vypnuto). Potřebují Ctrl, Alt nebo Win. Když zkratku používá jiná aplikace,
  okno to napíše.
- **Sezení na oknech** (MRK-195, v okně jde vypnout): na procházce si drak občas (podle zvědavosti) přeletí na
  horní okraj okna jiné aplikace, 20–60 s tam posedí a vrátí se. Vybírá jen běžná okna s místem nad sebou, jejichž
  hranu nezakrývá jiné okno – ne maximalizovaná, celoobrazovková, minimalizovaná, nástrojová ani okna Jarvise.
  Když okno pohneš, minimalizuješ nebo zavřeš, drak hned (i z letu) přeletí zpátky na bidýlko.
- Drak nečte obsah oken ani obrazovky, ani titulky – jen rozměry pracovní plochy a obdélníky oken. Seznam oken se
  zjistí jen těsně před výletem; během sezení se 30× za sekundu ověřuje poloha jednoho okna. Mezi cestami se nic
  nepočítá.
- **Uhýbání** (MRK-197, výchozí vypnuto, v okně: „Uhne, když delší dobu zakrývá okno, ve kterém pracuješ“): když
  drak víc než 6 s zakrývá podstatnou část (15 % své plochy) okna v popředí a ty pracuješ, přejde nebo přeletí na
  nejbližší místo na zemi, kde okno nezakrývá, a zůstane tam jako na novém bidýlku. Znovu nejdřív za 2 minuty.
  Kurzor u draka uhnutí nikdy nespustí (pohladit a kliknout jde vždy); okno přes celou plochu, ukotvení nebo bublina
  ho nechají sedět.
- **Více monitorů** (MRK-196): z nudy občas (podle zvědavosti) přeletí na sousední monitor – vlevo, vpravo, nad
  nebo pod hlavním, i se zápornými souřadnicemi – posedí tam a vrátí se. Přistává podle DPI cílového monitoru;
  přepočet okna Windows při přechodu mezi monitory s jiným DPI není ruční přesun. Letí jen tak, aby celé okno vždy
  leželo na plochách (ne přes mezeru mezi monitory). Na monitor s hrou / videem přes celou obrazovku neletí.
  Odpojí-li se monitor, na který letí nebo na kterém sedí, hned přejde na nejbližší bezpečné místo.

### Velikost a výkon draka (MRK-205)

- **Velikost** (okno → Jarvis na ploše → Vzhled): 75–150 %, výchozí **120 %**. Okno postavičky se hned zvětší nebo
  zmenší a drak zůstane stát na stejném místě. Chůze se velikosti přizpůsobí, aby tlapy po ploše neklouzaly.
- **Výkon:** *Plynulý* (výchozí) kreslí 30 snímků za s v pohybu a při přechodech, 15 v klidu a 8 ve spánku.
  *Úsporný* kreslí 20 / 10 / 6 a bez dvojnásobného rozlišení na displejích s vysokým DPI. Bez WebGL zůstává SVG.
- **Měření výkonu** (okno → Měření výkonu): agent od spuštění každých 5 s sečte procesorový čas a pracovní paměť
  svou i svých procesů WebView2 (okno draka a okno nastavení) a přidá, kolik snímků drak opravdu vykreslil.
  Hodnoty dělí podle toho, co drak dělal: klid, chůze / let, bublina, schovaný. „Zkopírovat jako tabulku“ dá
  Markdown do PR nebo do tabulky níže. CPU je podíl výkonu celého počítače (všechna jádra = 100 %). GPU se zatím
  neměří (Windows ho po procesech nehlásí jednoduše); nepřímo ho ukazují snímky za s. Nic se neukládá ani
  neodesílá.

**Naměřené hodnoty** (doplňuje se po každém větším rozšíření z tlačítka „Zkopírovat jako tabulku“, Windows PC):

| Verze | Stav | CPU ø / max | RAM ø | Snímky/s | Poznámka |
|---|---|---|---|---|---|
| (zatím neměřeno) | | | | | první měření po nasazení MRK-205 |

### Odznaky za úspěšný týden (MRK-215)

- Hub (bez AI, `backend/device_mascot_rewards.py`) jednou za minutu spočítá, jestli byl **minulý týden**
  (pondělí–neděle, Praha) úspěšný:
  - **návyky:** ani jeden vynechaný den a aspoň 5 splněných dní (přeskočení nevadí) → svítící zlatá spára kolem
    reaktoru;
  - **hry:** aspoň jedno M-ko ve World of Tanks → malá zlatá hvězda vedle reaktoru.
- Odměna přijde kanálem událostí: jednou radostná bublina, odznak pak drak nosí do konce tohoto týdne (pole
  `reward.until`). Při výpadku Hubu odznak drží podle data; vypnutý modul (Návyky, WoT) odměnu nedá.
- Vypíná se v okně → Jarvis na ploše → Vzhled → „Odznaky za úspěšný týden“ (výchozí zapnuto). Finance se nepočítají.

### Sezónní doplňky (MRK-214)

- V prosinci nosí drak **čepici**, od 25. do 31. 10. má na hlavě **dýni** a 31. 12. a 1. 1. mu nad hlavou bouchá
  malý **ohňostroj**. Datum se počítá v Europe/Prague (ne podle zóny PC) a kontroluje se jednou za minutu.
- Vypíná se v okně → Jarvis na ploše → Vzhled → „Sezónní doplňky“ (výchozí zapnuto).
- Doplňky jsou malé samostatné modely poskládané za běhu (`ui/dragon-season.js`, desítky až stovky trojúhelníků).
  Model draka (GLB) se nemění; čepice a dýně jsou připnuté k hlavě, takže se hýbou s ní.

### Profily akcí (MRK-242)

- Skupina kroků pro studium, práci, hraní nebo večer, spouštěná **jen na výslovný pokyn**: z menu draka
  („Profil Studium…“) se otevře okno nastavení s **náhledem** a spouští až tlačítko „Spustit“. Nic se nespouští
  samo ani podle odhadu, není v tom LLM a je to oddělené od Nerušit i od MRK-35.
- Kroky jen z výčtu: spustit aplikaci ze seznamu Aplikace (stejný seznam jako pro Hub), otevřít stránku Hubu
  (Dnes, Úkoly, Škola, Studijní materiály, Práce, Hry, Týdenní přehled, Chat), otevřít odkaz `https://` (např.
  Moodle) a zapnout soustředění (25/50/90 min, MRK-216). Žádné shell příkazy ani vypnutí PC – citlivé příkazy
  zůstávají jen s potvrzením v Hubu.
- Výchozí profily: Studium (Škola + soustředění 50 min), Práce (Práce + 50 min), Hraní (Hry), Večer (Dnes).
  Editor v okně nastavení → Profily akcí (nejvýš 8 profilů po 8 krocích, soustředění jednou); agent každou
  sadu znovu zkontroluje (`agent-core/src/profiles.rs`), chyba = nic se neuloží.
- Selhání kroku nezastaví ostatní; výsledek ✓/✗ je vidět u každého kroku a v „Poslední příkazy“. „Ukončit profil“
  (menu draka nebo okno) vypne soustředění, které profil zapnul; aplikace nezavírá.

### Inventář doplňků a bidýlko (MRK-243)

- Okno → Jarvis na ploše → Vzhled → **Doplněk na hlavě**: „Podle sezóny“ (výchozí, chování MRK-214), „Žádný“
  (základní drak), nebo předmět z inventáře – zimní čepice, dýně, **koruna** a **herní sluchátka**. Drak nosí vždy
  nejvýš jeden doplněk; zvolený předmět přebije sezónní (ohňostroj zůstává jen sezónní).
- Koruna se odemkne odznakem „návyky bez vynechání“, sluchátka odznakem „M-ko ve hrách“ (MRK-215). Odemčení se
  uloží v nastavení agenta (`mascot_unlocked`) a platí i po restartu a po skončení odznaku; zamčené předměty jsou
  v seznamu vidět, ale nejdou vybrat. Žádné obchody, lootboxy ani placená kosmetika.
- **Bidýlko**: bez podstavce (výchozí), holografický prsten, šestiúhelníková plošina nebo větev. Je vidět jen
  doma v klidu; při cestě a odpočinku u okna zmizí.
- Volba (`mascot_accessory`, `mascot_perch`) se uloží v nastavení a zachová se po restartu; neznámou nebo
  zamčenou hodnotu (ruční úprava configu) agent pošle jako výchozí.
- Kosmetika nemění hitbox ani chování: maska průchozího kliknutí se kreslí bez doplňku, bidýlka i odznaků
  (`sendAlpha` v `mascot3d.js`), okno má stejnou velikost a pohyb se neřídí vzhledem. Modely jsou malé (stovky
  trojúhelníků, test drží limit 3000) a staví se jen při změně volby. Logika: `agent-core/src/wardrobe.rs`,
  `ui/dragon-wardrobe.js`.

### Zvuky draka (MRK-189)

- **Výchozí vypnuto.** Zapíná se v okně → Jarvis na ploše → Zvuky; tam je i hlasitost (0–100 %, výchozí 60 %).
- Drak je neverbální: mechanické předení při pohlazení, zívnutí při usínání, krátké probuzení, máchnutí křídel
  při vzletu, tlumené dosednutí a cvrnknutí radosti po úspěchu. Každý zvuk má 2–3 varianty a stejná nezazní
  dvakrát po sobě.
- Zvuky spouští přímo runtime klipů (`mascot3d.js`, událost `jarvis-sound`), takže sedí s animací a nemají vlastní
  plánovač. `ui/dragon-sounds.js` rozhoduje: nikdy přes sebe, každý podnět má prodlevu (předení 8 s, zívnutí 20 s,
  křídla 3 s…), ve skrytém okně nic.
- **Ztlumit v noci a v Nerušit** (výchozí zapnuto): v noci (podle denní doby draka) a když Windows nepřijímá
  oznámení (Nerušit / Focus assist, hra nebo prezentace přes celou obrazovku) je drak potichu.
- Zvuky se syntetizují za běhu přes Web Audio (vlastní kód) – žádné stažené soubory, licence třetích stran ani
  mikrofon. Bez zvukového zařízení drak tiše žije dál. Hlasitost je shora omezená, aby drak nikdy nepřehlušil hru.

### Režim soustředění (MRK-216)

- Rychlé menu draka → **Soustředit se 25 / 50 / 90 min**. Drak se hned vrátí na bidýlko a do konce doby:
  - sám nevyráží na výlety ani neuhýbá oknům;
  - nedává bubliny (události z Hubu, milníky i ranní pozdrav počkají a ukážou se po skončení);
  - mlčí (zvuky jsou vypnuté bez ohledu na nastavení).
- Projít smí jen běžící **časovač vypnutí / uspání** (PC se za chvíli vypne, to musí být vidět) a „přemýšlí“ nad
  zprávou, kterou jsi sám poslal z chatu u draka.
- Zbývající čas ukazuje popisek draka (najetí myší) a položka **Ukončit soustředění (zbývá N min)** v rychlém menu.
- Po uplynutí doby drak jednou nenápadně řekne, že je konec. Ruční ukončení je bez bubliny.
- Stav drží jen paměť agenta: restart Jarvise soustředění ukončí. Logika je v `agent-core/src/focus.rs` s testy.

### Ukázat Jarvisovi – snímek okna (MRK-209, Vision 3)

- **Výchozí vypnuto.** Položka se v rychlém menu draka objeví, až v Hubu zapneš „Analýza obrazovky z PC“
  (Jarvis → Nastavení). Agent se na to ptá Hubu každých 5 minut.
- Rychlé menu draka → **Ukázat Jarvisovi…** vyfotí okno, ve kterém jsi naposledy pracoval (nikdy okno Jarvise –
  agent si každou sekundu pamatuje jen identitu posledního cizího okna v popředí, ne obsah ani titulek). Snímek jde
  přes Windows.Graphics.Capture: jen obsah toho okna (ne drak ani okna přes něj), bez kurzoru, bez žlutého rámečku
  (Win11; Win10 ho na okamžik ukáže). Chráněný obsah (DRM, okna vyloučená ze snímání) Windows vrátí černě.
- Okno náhledu: tažením přes obrázek **zakryješ** citlivá místa (Krok zpět odebere poslední), napíšeš otázku nebo
  zvolíš rychlou (Vysvětli chybu / příklad / Co tu mám udělat). Zakrytí se vypálí do pixelů v agentovi ještě před
  převodem na JPEG – v odeslaném obrázku žádná vrstva není.
- **Bez „Odeslat Jarvisovi“ nic neodchází.** Zrušit, Esc i zavření okna snímek zahodí. Snímek je jen v paměti
  agenta (zmenšený na max. 1568 px), náhled v okně je `blob:` URL, která se po zavření revokuje. Nic na disk.
- Po odeslání drak přemýšlí, odpověď přijde do **chatu u draka** (nová konverzace „📷 …“ – stejná je v Hubu) a drak
  se zaraduje. Snímek se posílá jen jednou: po chybě (limit, výpadek) je pryč a nový uděláš z menu.
- Hub snímek neukládá (MRK-207); v konverzaci je jen otázka, „📷 snímek obrazovky (neuložen)“ a text odpovědi.

**Výřez obrazovky (MRK-211, Vision 5):** rychlé menu draka → **Ukázat Jarvisovi výřez…** ztmaví monitor pod
kurzorem; tažením vybereš obdélník, Esc nebo pravé tlačítko výběr zruší. Souřadnice se přepočítají na fyzické
pixely podle DPI toho monitoru (funguje i na monitoru vlevo / nad hlavním). Po výběru se okno výběru zavře, agent
vyfotí monitor, ořízne ho na výřez (zbytek hned zahodí) a dál je to stejné jako snímek okna: OCR, automatické
zakrytí, náhled, Odeslat. **Kontrolují se všechna okna, která výřez protíná** (i jen okrajem nebo zakrytá jiným
oknem): zakázané okno, okno, o kterém nejde nic zjistit, nebo okno Jarvise (chat, nastavení…) výřez zablokuje –
monitor se pak vůbec nevyfotí. Totéž platí, když Windows nevydá úplný seznam oken (chyba výčtu nebo hranic okna) –
vynechané okno by mohlo být zakázané. Drak sám výřez neblokuje (na snímku je jen jeho obrázek).

**Termín ze snímku → návrh připomínky (MRK-212, Vision 6):** když je na snímku jasný termín (zadání, pozvánka,
e-mail), Hub k odpovědi přidá návrh a chat u draka ukáže kartu **„Chceš z toho udělat připomínku?“** s názvem
a datem. **Navrhnout připomínku** jen pošle do chatu větu „Vytvoř připomínku … na …“ – Jarvis z ní udělá běžný
návrh akce a připomínka vznikne až po **Potvrdit** (pending action, stale check, audit, undo jako u každé akce
z chatu). **Ne** kartu zavře a nic se neděje. Hub termín z odpovědi modelu kontroluje (jeden blok, jen název
a datum v rozsahu včera až +2 roky) a nic sám nezapisuje.

**Místní ochrana citlivého obsahu (MRK-210, Vision 4)** – běží jen na PC, nic z ní neodchází:

- **Zakázaná okna se nevyfotí vůbec:** správci hesel (KeePass, Bitwarden, 1Password…), bankovnictví (titulek),
  přihlašovací a UAC dialogy Windows, okna Jarvise a **Finance v Hubu** (titulek „Finance · Standa Hub“). Vlastní
  seznam (část názvu programu nebo titulku, jedno na řádek) je v okně → **Ukázat Jarvisovi**. Když nejde zjistit,
  co je to za okno, snímek se pro jistotu neudělá. Proces a titulek se čtou jen pro tohle rozhodnutí.
- **Místní OCR** (`Windows.Media.Ocr`, bez sítě) přečte text ve snímku a sám zakryje: IBAN a čísla účtů, čísla
  karet (s kontrolou Luhn), částky s měnou (Kč, CZK, €, $…), e-maily, telefony, celé řádky se slovy heslo / PIN /
  token / API key / password / secret a dlouhé náhodné řetězce (klíče, tokeny). Zakrytí se vypálí do obrázku ještě
  před náhledem, takže ho v náhledu **nejde sundat**; náhled řekne, co zakryl („e-mail (2)“).
- **Fail closed:** když OCR chybí (ve Windows není jazyk s rozpoznáváním textu – Nastavení → Čas a jazyk → Jazyk)
  nebo selže, náhled řekne proč a **Odeslat je vypnuté** – snímek se neodešle.
- Hub dostane v hlavičce `guard` verzi pravidel (`local-1`) a počet zakrytí (automatická + ruční).
- Detekce je heuristika – proto je vedle ní vždy ruční zakrytí a náhled.

**Drak jako kouč soustředění** (`agent-core/src/coach.rs`):

- Během soustředění se agent každou sekundu podívá, který **proces** je v popředí (jen název exe, žádný titulek ani
  obsah; nikam se neposílá). Rušivé aplikace jsou pevný seznam: herní launchery a hry (Steam, Epic, Battle.net,
  Wargaming, World of Tanks/Warcraft, LoL, Valorant, Minecraft, Roblox), Discord, TikTok, Netflix. Prohlížeč se
  nesoudí.
- Když rušivá aplikace drží popředí déle než 45 s, drak tiše (bez zvuku) řekne „Soustředění ještě N min – X počká.“
  Nejvýš 3× za blok a ne častěji než po 10 minutách. Je to jediná bublina, která při soustředění projde.
- Po konci bloku (uplynul, nebo jsi ho ukončil po aspoň 10 min) nabídne rychlé menu do 3 hodin položku
  **Zapsat blok do Hubu (N min)…**. Otevře chat u draka s předvyplněnou větou („Zapiš do Hubu můj blok soustředění:
  dnes 14:05–14:30, 25 min… Šlo o: “). Nic se neodešle samo: doplníš, o co šlo (práce, učení…), a odešleš. Jarvis
  pak navrhne běžnou akci a zápis proběhne až po **Potvrdit** (pending action, audit, undo). Agent sám do Hubu
  nic nezapisuje.

## Napájení

- **Vypnout**, **uspat** a **zamknout** běží přes časovač v aplikaci (0 s až 4 h).
- Okamžitá akce počká 3 s, aby aplikace stihla Hubu nahlásit výsledek.
- Zrušit jde:
  - z Hubu;
  - z okna;
  - z ikony v oznamovací oblasti (**Zrušit časovač napájení**).
- Když aplikaci ukončíš, časovač zanikne.
- Se zapnutou hibernací Windows místo uspání hibernuje (`powercfg /hibernate off` to vypne).

## Okno a ikona

- Zavření okna aplikaci neukončí, dál běží v oznamovací oblasti. Ukončí se přes ikonu → **Ukončit**.
- **Pozastavit** zastaví komunikaci s Hubem a v Hubu bude PC offline.
- **Spouštět s Windows** zapne automatický start na pozadí, bez okna. Po prvním spárování se zapne samo
  (MRK-230) – drak pak po restartu PC naskočí bez klikání. Ruční vypnutí platí i po novém spárování.
- Nastavení je v `%APPDATA%\StandaHub\jarvis-agent.json`, bez tokenu.

## Vývoj

```bash
cd desktop
cargo test -p agent-core      # jádro (protokol, konfigurace, příkazy, smyčka) – běží i na Linuxu
cargo build -p jarvis-agent   # aplikace; na Linuxu jen překlad (akce vrací chybu), Linux potřebuje webkit2gtk
npm ci && npm run build       # instalátor (na Windows); nejdřív zkopíruje three.js do ui/vendor/
npm run dev                   # aplikace s živým ui/ (taky nejdřív zkopíruje three.js)
```

- `agent-core/` – čistá logika bez Windows a Tauri. Síť (`HubApi`) a systém (`Executor`) jsou vstřiknuté,
  testy používají falešný Hub i systém.
- `src-tauri/` – aplikace: tray, okno (`ui/`, bez bundleru, jen vlastní příkazy přes `invoke`), vlákno agenta
  (heartbeat 30 s, long-poll 15 s, backoff 5–60 s) a vlákno časovače napájení. Windows akce jsou v `system.rs`.
- `ui/mascot3d.js` – 3D postavička, kybernetický drak (MRK-175, MRK-178). `npm run vendor` zkopíruje three.js
  a `GLTFLoader` do `ui/vendor/` a postaví model `scripts/dragon/` do `ui/vendor/jarvis-dragon.glb(.js)`; v gitu není.
  Bez něj nebo bez WebGL zůstane SVG postavička. Testy modelu: `node --test scripts/dragon/dragon.test.mjs`.
