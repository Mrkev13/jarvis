# Jarvis – rychlé dotazy bez LLM (MRK-262)

`backend/jarvis_quick_answers.py`, hook na začátku `POST /chat` (před denním plánem). Jednoznačný dotaz z úzké
sady se zodpoví z existujících read služeb – **0 volání Groq**. Odpověď se uloží do konverzace
(`ai_trace.path = "quick"`), odpověď API nese `quick_answer.intent`.

| Záměr | Příklad | Zdroj |
|---|---|---|
| `open_tasks` | „Kolik mám otevřených úkolů?" | `modules/tasks/service.open_tasks` (po termínu / na dnes podle pražského data) |
| `next_deadline` | „Jaký je můj nejbližší termín?", „Co mě čeká nejdřív?" | `today_service.build_today` (nesplněné, bez upozornění) |

„Co mám dnes" řeší bez LLM už denní plán (planner fast-path).

- **Jen celá povolená fráze:** dotaz musí celý (bez interpunkce) odpovídat povolené frázi – „kolik (mám) (otevřených/
  nesplněných) (osobních) úkolů (mám)“, „(jaký je) (můj) nejbližší/další termín“, „co mě čeká nejdřív“. Každý filtr
  navíc („hotových“, „školních“, „zítra“, „v práci“, „zkoušky“…) je jiný dotaz a jde do chatu (review #288).
- **Nejasné → chat:** víc záměrů, zápisové sloveso, vysvětlení („proč", „jak"), jiné období, Finance nebo víc než
  9 slov vrátí `None` a dotaz jde běžnou cestou (tam platí rozpočet `llm_guard`). Chyba rychlé cesty také.
- **Finance nikdy:** finanční slova dotaz z rychlé cesty vyřadí a položky oblasti Finance se do odpovědi nedostanou
  (odpověď je v historii konverzace = vstup pro LLM; MRK-60).
- Žádné zápisy kromě uložení odpovědi. Vypnutý modul Úkoly → odpověď to řekne, nepočítá.
