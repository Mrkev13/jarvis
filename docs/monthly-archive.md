# Měsíční archiv „co se stalo“

Stránka `/archive` (jádro, v Ctrl+K a mimo hlavní menu) ukazuje souhrn jednoho pražského kalendářního měsíce. Souhrn
jde stáhnout jako **Markdown** a otevřít jako samostatnou **stránku k tisku** (A4, bez skriptů). Výchozí je minulý
(uzavřený) měsíc. Rozběhnutý měsíc dostane štítek „měsíc ještě běží“.

## Jak se počítá

Deterministicky, bez AI a bez ukládání – `backend/monthly_archive.py` ho pokaždé spočítá z existujících zdrojů
pravdy. Nepotřebuje migraci a jde vygenerovat zpětně za kterýkoli měsíc.

| Sekce | Zdroj |
| --- | --- |
| Škola | fakty `school.assignment.completed` / `.reopened` (čistý stav na konci měsíce), `school.exam.closed` (složeno / nesloženo); názvy z Aktivity |
| Práce | `work_sessions`: hodiny, dny s prací, hodiny podle projektu |
| Cíle | fakt `goals.goal.completed` – bez finančních cílů (MRK-60) |
| Návyky | fakty `habits.entry.done` / `.skipped`: konečný stav každého záznamu (návyk + den) podle `payload.date` – přepnutí tam a zpět se nepočítá vícekrát, zpětně doplněný den patří do svého měsíce |
| Úkoly | fakty `tasks.task.completed` / `.reopened` |
| Aktivita celkem | smysluplné záznamy Aktivity (`briefing_snapshot.meaningful_activity`) podle oblastí, bez Finance |
| Finance | **jen čísla**: příjmy, výdaje a bilance v CZK (stejný výpočet jako Řídicí centrum) |

- Sekce vypnutého modulu se vynechá (stejná brána jako u ostatních agregátorů).
- Finance je jen jako součty a jen když je modul zapnutý. Finanční Aktivita ani finanční cíle se do položek
  nedostanou. Nic z archivu nejde do LLM.
- Měsíc = `time_utils.local_month_bounds_utc` (pražské hranice, letní i zimní čas).

## REST

- `GET /archive/monthly?month=RRRR-MM` – JSON pro stránku (bez `month` = minulý měsíc; budoucí měsíc = 422);
- `GET /archive/monthly/{RRRR-MM}.md` – Markdown jako příloha (`archiv-RRRR-MM.md`). Uživatelský text je escapovaný;
- `GET /archive/monthly/{RRRR-MM}/print` – HTML k tisku:
  - text escapovaný (`html.escape`);
  - `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`;
  - `nosniff`, `no-store`.

Router `monthly_archive_router.py` připojuje `overview_router` (main.py neroste, P16). Auth platí globálně.

Testy: `backend/tests/test_monthly_archive.py`, `frontend/lib/monthlyArchive.test.mjs`.
