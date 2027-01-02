# Tisknutelný týdenní plán (MRK-267)

`/today/print?week=YYYY-MM-DD` (libovolný den týdne → pondělí; bez parametru aktuální týden v Praze). Odkaz
„Tisk týdne“ je v hlavičce Dnes. Tisk = prohlížeč (Ctrl+P, „Uložit jako PDF“) – žádný generátor dokumentů ani úložiště.

- **Data** jen z existujících read endpointů, jen GET – při zobrazení ani tisku se nic nezapisuje:
  `/calendar/occurrences` (události a rozvrh, zrušené se netisknou), `/work/sessions` (hodiny a projekt),
  `/tasks?view=today|upcoming` (otevřené úkoly s termínem v týdnu), `/school/assignments`, `/school/exams`
  (otevřené termíny). Logika výběru a řazení: `frontend/lib/weekPrint.ts` (testy `weekPrint.test.mjs`).
- **Co se netiskne:** Finance (sazba, výdělek, transakce) a soukromé poznámky (poznámka úkolu, popis úkolu ze školy,
  popis práce) – výběr polí drží `buildWeek`, test hlídá, že se do výstupu nedostanou.
- **Nedostupný zdroj** (vypnutý modul, chyba) se v patičce vypíše jako „Nedostupné (chybí v plánu)“ – plán nepředstírá úplnost.
- **Layout:** stránka běží bez aplikačního rámu (`lib/shell.ts` `PRINT_ROUTES` – bez navigace, Jarvise a překryvů),
  A4 s okraji 12 mm (`@page` v `globals.css`), bílý list, dny se nedělí mezi stránky (`break-inside-avoid`), lišta
  s tlačítky se netiskne. Prázdný týden vytiskne 7 dní s pomlčkou a větu „Na tento týden není nic naplánované.“
- **Ověření:** `ui-check.mjs` sekce MRK-267 – bez rámu, české datum, práce bez peněz a popisu, jen GET, tisková
  média (lišta skrytá, bílé pozadí), PDF = 1 list A4, prázdný týden a 390 px bez přetečení.
