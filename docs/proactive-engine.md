# Proactive Engine – hlídání (MRK-170)

Společná infrastruktura, přes kterou jádro i moduly hlásí problémy: blížící se termíny, absence, kolize zkoušek,
stagnující cíle, výpadek tradingu… Pravidla počítá **kód, ne AI**. Jarvis upozornění jen vysvětluje a navrhuje
kroky (přes pending action s potvrzením), o jejich vzniku nerozhoduje.

Engine (`backend/proactive_engine.py`) je evoluce dřívějšího `notifications_service.generate_notifications`.
Zapisuje do stejné tabulky `notifications`, takže zvoneček, Dnes, dashboard, AI kontext a Web Push fungují beze
změny. Nevznikl druhý mechanismus notifikací.

## Pravidlo

`module_contracts.WatchRule`, přispívá se přes `ModuleIntegrations.watch_rules` (viz
[module-framework.md](module-framework.md)). Pravidla vypnutého modulu se nevyhodnocují a jejich otevřená
upozornění se vyřeší (`module_disabled`).

| Pole | Význam |
|---|---|
| `id` | stabilní id `oblast.co` (např. `school.absence_limit`), klíč nastavení a `notifications.rule_id` |
| `label`, `description`, `area` | česky pro Nastavení → Hlídání |
| `evaluate(ctx: WatchContext) -> list[WatchAlert]` | aktuální problémy; čistě deterministické, bez zápisů |
| `severity` | výchozí závažnost (`info` / `warning` / `important`); upozornění ji může přebít |
| `interval_minutes` | jak často se má vyhodnocovat (hodinový job, tolerance 5 min) |
| `cooldown_hours` | ručně vyřešený problém se stejným `dedupe_key` se do té doby znovu neohlásí |
| `auto_resolve_types` | které `notification_type` engine smí sám vyřešit, když je pravidlo přestane hlásit (`None` = všechny) |
| `push` | výchozí: jde důležité (`important`) upozornění i na telefon |
| `default_enabled` | výchozí zapnutí |
| `legacy` | `(notification_type, source_type)` starších řádků bez `rule_id`, které pravidlo převezme |
| `params` | výchozí parametry (čísla / bool); uživatel je mění v Nastavení, `ctx.params` je obsahuje |

`WatchAlert` = `dedupe_key`, `area`, `title`, `message`, `severity`, `notification_type`, `source_type`,
`source_id`, `action_url`, `expires_at`. `dedupe_key` určuje identitu problému (např.
`school_absence:{subject}:{level}` – eskalace na vyšší úroveň je nové upozornění, nižší úroveň se vyřeší).

## Cyklus (`run`)

Hodinový job (`create_all_overdue_and_upcoming_notifications`) a otevření zvonku (`POST /notifications/generate`,
`force=True`) volají `run`:

1. Prošlá upozornění (`expires_at`) se uzavřou (`expired`).
2. Vypnuté pravidlo / vypnutý modul → otevřená upozornění se vyřeší (`rule_disabled` / `module_disabled`).
3. Nesplatné pravidlo (interval) se přeskočí, pokud nejde o `force`.
4. `evaluate` běží v savepointu. Výjimka = pravidlo se nevyhodnotilo: nic nevytvoří ani **nevyřeší** (výpadek
   nesmí vypadat jako zotavení), do `watch_rule_settings.last_error` jde jen kategorie chyby.
5. Deduplikace podle `dedupe_key`: otevřené upozornění se aktualizuje, jinak vznikne nové; v cooldownu po ručním
   vyřešení nevznikne nic.
6. Otevřená upozornění pravidla, která už nehlásí, se vyřeší (`auto`).

Vyřešená upozornění zůstávají v tabulce jako **historie** (`resolved_at`, `resolution` =
`auto` / `manual` / `expired` / `rule_disabled` / `module_disabled`).

## Uživatel

- **Odložení**: `POST /notifications/{id}/snooze {hours: 1–336}` (zvonek: „Odložit“ = 24 h). Odložené upozornění
  se nezobrazuje, nepočítá do souhrnu ani nepushuje; pravidlo ho dál drží otevřené, po uplynutí se vrátí, pokud
  problém trvá.
- **Vyřešení**: `PATCH /notifications/{id}/resolve` → `manual` (spouští cooldown).
- **Nastavení → Hlídání**: `GET /watch/rules`, `PATCH /watch/rules/{id}` `{enabled?, push?, params?}`. Jen
  známé parametry stejného typu (jinak 422). Každá změna, odložení i ruční vyřešení se zapíše do Aktivity ve
  stejné transakci.
- **Push**: důležitá upozornění pravidel se zapnutým push jdou stávající frontou `delivery_service`
  (`deliverable_types` + `watch_push_rules`), jen jednou na `dedupe_key`. Čerstvost pro push (12 h) se počítá od
  `push_since` = nejpozději z vzniku, eskalace závažnosti (`raised_at`) a konce odložení – upozornění, které
  vzniklo jako warning a později se zhorší na important, se tak pushne. Doručení založené před odložením se
  neodešle, posune se na konec odložení. `WATCH_ALERT_PUSH=false` (env) vypne
  push všech pravidel; zvoneček zůstává.

## Data (migrace `0040_watch_rules`, jen aditivní)

- `notifications`: `rule_id`, `snoozed_until`, `resolved_at`, `resolution`, `raised_at` (vše nullable) + index
  `rule_id`.
- `watch_rule_settings`: `rule_id` PK, `enabled`, `push` (NULL = výchozí pravidla), `params` (JSON),
  `last_evaluated_at`, `last_error`, `updated_at`.

## Pravidla (stav MRK-171)

| id | Modul | Co hlídá |
|---|---|---|
| `school.deadlines` | school | blížící se a prošlé odevzdání / zkoušky |
| `school.absence_limit` | school | poslední / vyčerpaná / překročená absence (push) |
| `school.deadline_collision` | school | víc zkoušek nebo zkouška + odevzdání ve stejný den, `horizon_days` (push) |
| `school.exam_prep_behind` | school | plán přípravy na zkoušku má nesplněné bloky z minulých dnů, `min_blocks` (MRK-172) |
| `goals.deadlines`, `goals.stagnation` | goals | termíny a stagnace cílů |
| `work.behind_plan` | goals | pracovní cíl pozadu za plánem |
| `finance.goal_stagnation` | goals | finanční cíl stagnuje (jen zvonek; do AI nejde – `finance_ai_policy`) |
| `trading.paper` | trading | zdraví a strategie paper tradingu |
| `computer.gaming_before_exam` | computer | do `days_before` dní (5) zkouška a hry na PC dnes běžely ≥ `hours_threshold` h (2; bez launcherů a chatu – `NON_GAME_APP_IDS`); zkoušky přes core bridge `exam_watch_bridge` (vypnutá Škola → nic), jedno upozornění na pražský den (push) – MRK-171 |

| `school.exam_unpracticed` | school | zkouška zítra až za `days_before` dní (3; v den zkoušky ne) a za `lookback_days` (7) žádný splněný blok přípravy, kartičky ani test z předmětu; Kartičky/Testy přes core bridge `practice_bridge` (vypnutý modul = nepočítá se); zítra = important (push) |
| `life_admin.renewal_soon` | life_admin | předplatné se obnoví za 1 až `days_ahead` dní (1 = zítra); **bez částky** (upozornění čte AI kontext, MRK-60), v den platby přebírá Dnes |
| `habits.missed_days` | habits | návyk vynechaný `missed_days` (3) dní po sobě – odvození jako stránka Návyky (`service.day_state`); dnešní splnění/přeskočení vyřeší |
| `tasks.due_unscheduled` | tasks | osobní úkol s termínem dnes až za `days_ahead` (1) dní bez aktivní připomínky (naplánovaného času); po termínu hlídá `tasks.overdue` |

Všechna pravidla jdou vypnout a jejich parametry změnit v Nastavení → Hlídání (popisky parametrů
`frontend/lib/watchRules.ts` → `PARAM_LABELS`). Žádné z nich nezavádí novou doménovou událost.

Další pravidlo = nová `WatchRule` v modulu + test; engine se nemění. Pravidlo, které potřebuje data jiného
modulu, je čte přes core bridge, ne importem modulu (vzor: `exam_watch_bridge.upcoming_exams` pro Počítač).

## Testy

`backend/tests/test_proactive_engine.py` (dedupe, auto-resolve, selhání, interval, vypnutí, cooldown, odložení,
parametry, audit, legacy, push, API), `frontend/lib/watchRules.test.mjs`, UI kontrola sekce „Hlídání“.
