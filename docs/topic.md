# Téma napříč Hubem – vše k jednomu předmětu / projektu

„Vše k předmětu / projektu X" na jedné stránce: úkoly, materiály, termíny, testy, kartičky, připomínky, poznámky,
cíle a další záznamy, které téma zmiňují. Deterministicky, bez LLM, bez nového indexu. Issue doplní koordinátor.

- **Backend:** `topic_service.topic(db, q)` → `GET /topic?q=` (v `overview_router`, chráněné auth; dotaz se neloguje).
- **Frontend:** stránka `/topic?q=…` (`app/topic/page.tsx`, logika `lib/topic.ts`), odkaz **Vše k tématu** v patičce
  palety Ctrl+K (od 2 znaků).

## Jak to funguje

- Stejné zdroje jako globální vyhledávání (`ModuleIntegrations.search` dostupných modulů + jádro) a stejné skóre
  (`search_service.scored` – vyčleněno z `search()`, Ctrl+K se nemění). Jiná je jen politika: **25 záznamů na typ**
  (Ctrl+K 6), max. 200 celkem; co se nevejde, stránka přizná („Dalších 6 záznamů se nevešlo").
- **Přesná shoda** (skóre 100 – samotný předmět, cíl, kurz…) je nahoře zvlášť, zbytek po oblastech ve stejném pořadí
  a se stejnými popisky jako v paletě.
- **České tvary:** druhý průchod s hrubým kmenem dotazu (`stem_query`: u slov od 5 písmen se uříznou koncové
  samohlásky, max. 2) – „matematika" najde i „matematiku", „matematiky". Záznam nalezený jen kmenem nikdy není
  přesná shoda.
- Související = téma je v názvu, podtitulku nebo textu záznamu (zkouška a úkol nesou název předmětu v podtitulku).

## Hranice

- **Finance ne** (MRK-60): zdroje modulu Finance se vůbec nevolají; finanční cíle (`source` finance_*, oblast
  finance) a vzpomínky z oblasti Finance se vynechají, i když je vrací jiný zdroj. Ctrl+K zůstává beze změny.
- Vypnutý modul nepřispívá nic (stejné gating jako vyhledávání) – i přesné shody.
- **Explicitní vazby** mezi záznamy (MRK-237) a vazby přes `subject_id` (kartičky, testy bez názvu předmětu
  v textu) zatím ne: potřebují buď MRK-237 v `main`, nebo příspěvek modulu („topic source"). Navazující krok.

## Testy

`backend/tests/test_topic.py` (vše k předmětu napříč moduly, Finance nikdy – ani přes cíle a paměť, zdroj Finance se
nevolá, vypnutý modul, limity a skryté počty, kmen, REST, auth), `frontend/lib/topic.test.mjs`.
