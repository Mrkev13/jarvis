"""Smlouvy příspěvků modulů (MRK-20, Platform 2.0 C) – co modul dává globálním agregátorům.

Malé typované dataclassy a obyčejné funkce, žádná abstraktní základní třída, žádné objevování za běhu.
Modul vyplní `ModuleIntegrations` ve vlastním souboru vedle svého kódu (`school_integrations.py`…) a
`module_registry.ModuleDef.integrations` ho na něj napojí obyčejným importem.

Rozdělení odpovědnosti (docs/module-framework.md):
- modul dodává DATA (co ukázat, české titulky, ref, href),
- agregátor drží POLITIKU (řazení, limity, dedupe, pořadí sekcí, rozpočet tokenů, izolace chyb, gating flagy).
Provider nikdy neřadí cizí moduly, neořezává globálně a nic nezapisuje.

Tento soubor nesmí importovat nic z aplikace (je listem grafu importů) – jinak by vznikly cykly mezi registrem
a agregátory, které registr používají.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any, Callable, Iterable

# ---------- vyhledávání (search_service) ----------

# (typ, id, titulek, podtitulek, extra slova, oblast, href) – stejný tvar jako dřív `_candidates()`.
SearchCandidate = tuple[str, int, str, str, str, str, str]


@dataclass(frozen=True)
class SearchSource:
    """Záznamy jednoho typu (nebo pár souvisejících typů) pro globální vyhledávání.

    `fetch(db, query)` vrací kandidáty; skóre, řazení, limit na typ a celkový limit dělá search_service.
    `order` = stabilní pořadí zdrojů (shoda skóre a titulku → pořadí kandidátů), nic víc.
    """
    name: str
    order: int
    fetch: Callable[[Any, str], Iterable[SearchCandidate]]


# ---------- režim Dnes (today_service) ----------

TodayFn = Callable[[Any], list]  # (today_service.TodayContext) -> list[TodayItem]


@dataclass(frozen=True)
class TodaySource:
    """Položky modulu pro Dnes. Každá část je volitelná; dedupe, řazení sekcí a limity dělá today_service.

    - timeline: záznamy v pražském dni D
    - overdue: po termínu / nevyřízené (sekce Pozornost; upozornění přidá today_service)
    - upcoming: příštích 7 dní
    - closed_refs: ref záznamů, které už nic nepotřebují (upozornění k nim se v Dnes nezobrazí)
    """
    name: str
    order: int
    timeline: TodayFn | None = None
    overdue: TodayFn | None = None
    upcoming: TodayFn | None = None
    closed_refs: Callable[[Any], set[str]] | None = None


@dataclass(frozen=True)
class EntityRef:
    """Jak otevřít záznam z refu „<typ>:<id>" (plánovač v Dnes, upozornění) a co s ním jde udělat z Dnes."""
    type: str
    href: str                                  # šablona s {id}, např. "/school?assignment={id}"
    planner_actions: tuple[str, ...] = ()      # akce řádku plánu v Dnes (Roadmap 4H), např. ("complete",)
    notification_source: bool = False          # upozornění s `source_type` tohoto typu se spojí se záznamem


# ---------- GET /dashboard (main.dashboard_get) ----------


@dataclass(frozen=True)
class DashboardSection:
    """Klíč payloadu GET /dashboard. `build(db, access)`; nedostupný modul = `empty` (tvar odpovědi stálý)."""
    key: str
    build: Callable[[Any, Any], Any]
    empty: Any = None


# ---------- AI kontext (context_service) ----------


@dataclass(frozen=True)
class ContextRequest:
    db: Any
    today: date
    local_now: datetime
    # MRK-13: denní osa dodaná agregátorem (poskytovatel nesmí importovat timeline_service ani registr);
    # volá se líně, jen když se sekce opravdu staví. None = osa není k dispozici.
    day_timeline: Callable[[], dict] | None = None


@dataclass(frozen=True)
class ContextSection:
    """Oblast AI kontextu modulu: klíčová slova (routing + výběr sekcí), sekce CURRENT STATE a pokryté tooly.

    `order` = pořadí sekce v CURRENT STATE (None = oblast bez sekce, jen routing toolů – např. MFF).
    `name_hints(db)` = názvy záznamů, jejichž zmínka označí oblast (projekty práce, tanky).
    `weak_keywords` = víceznačná slova („test", „termín", „úkol"): označí oblast, jen když dotaz nemá žádnou jinou
    výslovnou oblast (MRK-83 – „výdaj za smoke test" je finance, ne škola).
    Implikovaná pravidla („plán" → škola, cíle…) a rozpočet tokenů zůstávají v context_service.
    """
    area: str
    keywords: tuple[str, ...]
    order: int | None = None
    build: Callable[[ContextRequest], list[str]] | None = None
    covered_tools: tuple[str, ...] = ()
    name_hints: Callable[[Any], Iterable[str]] | None = None
    weak_keywords: tuple[str, ...] = ()


# ---------- Rychlé přidání (quick_add_service) ----------


@dataclass(frozen=True)
class QuickAddRule:
    """Jedno pravidlo klasifikace: `detect(text) -> jistota | None`. Pravidla se zkoušejí podle `priority`
    (nižší dřív, první shoda vyhrává) – deterministicky, stejně jako dřívější řetězec if v `classify()`."""
    priority: int
    kind: str
    detect: Callable[[Any], str | None]


@dataclass(frozen=True)
class QuickAddKind:
    """Druh Rychlého přidání: rozbor textu, ověření polí → (WRITE tool, argumenty) a český náhled.

    - parse(text, draft, now_utc, ctx): vyplní draft.fields / needs_input / warnings (ctx = předměty apod.)
    - to_tool_call(fields, draft, today, db) -> (tool, args); chyby přes draft.error()
    - display(fields, ctx, today) -> {title, subtitle, area}
    - context(db) -> dict: data navíc pro rozbor (např. předměty školy), načtou se jen pro rozpoznaný druh
    - output(ctx) -> dict: klíče navíc v odpovědi náhledu (např. „subjects" pro výběr předmětu)
    Zápis jde vždy přes existující WRITE tool a pending akci (quick_add_service), nikdy přímo.
    """
    kind: str
    parse: Callable[..., None]
    to_tool_call: Callable[..., tuple[str, dict]]
    display: Callable[..., dict]
    context: Callable[[Any], dict] | None = None
    output: Callable[[dict], dict] | None = None


# ---------- scheduler (scheduler_service) ----------


@dataclass(frozen=True)
class ScheduledStep:
    """Krok hodinového jobu, který patří modulu (idempotentní, omezený). `run(db)` vrací krátký výsledek do logu.
    Infrastrukturní kroky (notifikace, zálohy, monitoring) zůstávají globální ve scheduler_service."""
    name: str
    run: Callable[[Any], Any]


@dataclass(frozen=True)
class IntervalJob:
    """MRK-144: vlastní periodický job modulu (častěji než hodinový krok). scheduler_service ho registruje jednou
    a při KAŽDÉM běhu ověří dostupnost modulu (`ModuleAccess.contributes`) – vypnutý modul = `run` se nevolá.
    `run()` si otevírá vlastní session a chyby řeší sám (job nesmí shodit scheduler)."""
    name: str
    seconds: int
    run: Callable[[], Any]


# ---------- Proactive Engine – hlídací pravidla (proactive_engine, MRK-170) ----------


@dataclass(frozen=True)
class WatchAlert:
    """Jedno upozornění, které pravidlo hlásí jako aktuální problém. `dedupe_key` = identita problému: dokud ho
    pravidlo hlásí, zůstane jedno otevřené upozornění (aktualizuje se); když ho přestane hlásit, engine ho vyřeší.
    Stejný tvar jako dřívější `notifications_service.NotificationCandidate` (ten je teď alias)."""
    dedupe_key: str
    area: str
    title: str
    message: str
    severity: str  # info | warning | important
    notification_type: str
    source_type: str
    source_id: int | None
    action_url: str | None
    expires_at: datetime | None


@dataclass(frozen=True)
class WatchContext:
    """Vstup pravidla: `today` = pražský den, `now` = naive UTC, `params` = výchozí parametry + uložené nastavení."""
    db: Any
    today: date
    now: datetime
    params: dict


@dataclass(frozen=True)
class WatchRule:
    """Deterministické hlídací pravidlo (bez AI). Engine řídí interval, deduplikaci, vyřešení, odložení a push.

    - `id`: stabilní identifikátor „oblast.co" (uložený u upozornění a v nastavení – neměnit)
    - `evaluate(ctx)`: aktuální problémy; výjimka = pravidlo se tentokrát nevyhodnotilo (nic se nevyřeší)
    - `severity`: typická závažnost pro přehled pravidel (jednotlivé upozornění může mít jinou)
    - `interval_minutes`: nejkratší rozestup automatických kontrol (ruční „zkontrolovat teď" ho obchází)
    - `cooldown_hours`: po ručním vyřešení se stejný problém (dedupe_key) tak dlouho znovu nehlásí
    - `auto_resolve_types`: které typy upozornění engine vyřeší, když je pravidlo přestane hlásit
      (None = všechny pravidla; ostatní jen vyprší podle `expires_at`)
    - `push`: důležitá upozornění (important) jdou i jako Web Push (uživatel může vypnout)
    - `legacy`: (notification_type, source_type | None) upozornění z doby před MRK-170 bez `rule_id`,
      která pravidlo převezme
    - `params`: výchozí parametry (jen čísla/booleany), uživatel je může přepsat
    """
    id: str
    label: str
    description: str
    area: str
    evaluate: Callable[[WatchContext], Iterable[WatchAlert]]
    severity: str = "warning"
    interval_minutes: int = 60
    cooldown_hours: int = 24
    auto_resolve_types: frozenset[str] | None = None
    push: bool = False
    default_enabled: bool = True
    legacy: tuple[tuple[str, str | None], ...] = ()
    params: dict = field(default_factory=dict)


# ---------- „Co se změnilo" (change_feed, MRK-28) ----------

@dataclass(frozen=True)
class ChangeItem:
    """Jedna změna v přehledu „Co se změnilo" – stabilní tvar odpovědi GET /changes (docs/what-changed.md).
    `id` = „event:<id>" / „activity:<id>", `module_id` None = jádro, `source` = „event" | „activity"."""
    id: str
    occurred_at: str
    module_id: str | None
    entity_type: str | None
    entity_id: str | None
    kind: str
    title: str
    summary: str
    href: str | None
    source: str


@dataclass(frozen=True)
class ChangeDraft:
    """Co modul řekne o jedné změně; id, vlastníka, čas a zdroj doplní change_feed."""
    kind: str
    title: str
    entity_type: str | None = None
    entity_id: str | None = None
    summary: str = ""
    href: str | None = None
    # MRK-66: (klíč, titulek s „{count}“, odkaz) – change_feed sloučí změny se stejným klíčem jednoho modulu do
    # jedné položky (nejnovější čas); jediná změna ve skupině zůstane beze změny
    group: tuple[str, str, str | None] | None = None


@dataclass(frozen=True)
class ChangeSource:
    """Změny modulu pro „Co se změnilo". Doménové události modulu (vlastník = `module_id` události) mapuje
    `from_event(event, title)`, kde `title` je shrnutí jeho projekce do Aktivity (payload události jména nenese);
    záznamy Aktivity oblastí `areas` (legacy toky bez události) mapuje `from_activity(row)`. None = položku
    nezobrazit. Řazení, dedupe, šum, filtry a limity drží change_feed."""
    name: str
    areas: frozenset[str] = frozenset()
    from_event: Callable[[Any, str | None], ChangeDraft | None] | None = None
    from_activity: Callable[[Any], ChangeDraft | None] | None = None


# Akce Aktivity → druh změny (stabilní slovník pro frontend); neznámá akce projde beze změny.
ACTIVITY_KINDS = {"create": "created", "update": "updated", "delete": "deleted", "complete": "completed",
                  "archive": "archived", "restore": "restored", "check": "updated", "snooze": "snoozed",
                  "cancel": "cancelled"}


def entity_slug(entity_type: str | None) -> str | None:
    """„WotGrind" → „wot_grind", „habit_entry" zůstane – Aktivita historicky míchá oba zápisy."""
    if not entity_type:
        return None
    out = []
    for i, ch in enumerate(entity_type):
        if ch.isupper() and i and entity_type[i - 1] != "_":
            out.append("_")
        out.append(ch.lower())
    return "".join(out)


def activity_changes(hrefs: dict[str, str], default_href: str | None = None) -> Callable[[Any], ChangeDraft | None]:
    """Běžné mapování řádku Aktivity: druh z akce, titulek = shrnutí, odkaz podle typu záznamu (`{id}` v šabloně).
    Smazaný záznam už otevřít nejde → bez odkazu."""
    def build(row) -> ChangeDraft | None:
        slug = entity_slug(row.entity_type)
        kind = ACTIVITY_KINDS.get(row.action_type, row.action_type)
        template = hrefs.get(slug or "", default_href)
        href = None
        if kind != "deleted" and template:
            href = template.format(id=row.entity_id) if "{id}" in template and row.entity_id is not None else (
                template.split("?")[0] if "{id}" in template else template)
        return ChangeDraft(kind=kind, title=row.summary, entity_type=slug,
                           entity_id=None if row.entity_id is None else str(row.entity_id), href=href)
    return build


def event_changes(hrefs: dict[str, str], fallback_titles: dict[str, str]) -> Callable[[Any, str | None], ChangeDraft | None]:
    """Běžné mapování doménové události `<modul>.<agregát>.<akce>`: druh = akce, odkaz podle agregátu."""
    def build(event, title: str | None) -> ChangeDraft | None:
        kind = event.type.rsplit(".", 1)[-1]
        template = hrefs.get(event.aggregate_type)
        href = None
        if template:
            href = template.format(id=event.aggregate_id) if "{id}" in template and event.aggregate_id else template
        return ChangeDraft(kind=kind, title=title or fallback_titles.get(event.type, event.type),
                           entity_type=event.aggregate_type, entity_id=event.aggregate_id, href=href)
    return build


# ---------- denní časová osa (timeline_service, MRK-13) ----------

@dataclass(frozen=True)
class TimelineItem:
    """Jedna položka denní osy – prezentační tvar (žádné ORM objekty). Odvozené, nikdy se neukládá.
    `starts_at` None nebo `all_day` = denní sekce (termín, celodenní); jinak časová položka (`ends_at` None = okamžik).
    `busy` = zdroj skutečně obsazuje čas (volné bloky dnes počítá jen Kalendář – docs/calendar.md)."""
    id: str
    kind: str                      # calendar_event | reminder | exam | assignment …
    title: str
    date: str                      # pražské datum dne osy (ISO)
    status: str                    # upcoming | now | past | due | done | open
    module_id: str | None = None   # None = jádro (doplní timeline_service podle vlastníka příspěvku)
    subtitle: str = ""
    starts_at: Any = None          # aware UTC datetime nebo None
    ends_at: Any = None
    all_day: bool = False
    href: str | None = None
    busy: bool = False


@dataclass
class TimelineRequest:
    db: Any
    day: date
    start: Any      # aware UTC začátek pražského dne
    end: Any        # aware UTC konec (23/24/25 h)
    now: Any        # aware UTC
    cache: dict[str, Any] = field(default_factory=dict)  # sdílená data v rámci jednoho požadavku
    truncated: bool = False  # poskytovatel narazil na vlastní limit → osa není úplná (nastaví True, nikdy zpět)


@dataclass(frozen=True)
class TimelineSource:
    """Položky modulu pro denní osu. `build(req)` → TimelineItem; `free_blocks(req, min_minutes)` → volitelně
    odvozené volné bloky (dnes jen Kalendář). Řazení, sekce, limity a vkládání volna drží timeline_service."""
    name: str
    order: int
    build: Callable[[TimelineRequest], list[TimelineItem]]
    free_blocks: Callable[[TimelineRequest, int], Any] | None = None


# ---------- mapa vytíženosti (load_map_service, MRK-264) ----------

@dataclass(frozen=True)
class WorkloadRequest:
    db: Any
    start: date  # první pražský den (včetně)
    end: date    # konec (bez něj)


@dataclass(frozen=True)
class WorkloadItem:
    """Otevřený termín v rozsahu mapy (jen datum). `estimate_minutes` = odhad zbývající práce, pokud ho zdroj vede;
    `estimable` False = zdroj odhad nevede vůbec (chybějící odhad se pak nehlásí). Odhad není obsazený čas."""
    id: str
    kind: str        # task | assignment | exam …
    title: str
    date: str        # pražské datum termínu (ISO)
    href: str | None = None
    estimate_minutes: int | None = None
    estimable: bool = True


@dataclass(frozen=True)
class WorkloadSource:
    """Termíny modulu pro mapu vytíženosti: `build(req)` → otevřené WorkloadItem s termínem v [start, end),
    jeden dotaz na celý rozsah. Obsazenost a volno bere mapa z denní osy (TimelineSource)."""
    name: str
    order: int
    build: Callable[[WorkloadRequest], list[WorkloadItem]]


# ---------- Denní přehled (briefing_snapshot, MRK-232) ----------

BRIEFING_SECTIONS = ("today", "overdue", "soon")


@dataclass(frozen=True)
class BriefingRequest:
    """Vstup zdroje: `today` = pražský den přehledu, `now` = naive UTC."""
    db: Any
    today: date
    now: datetime


@dataclass(frozen=True)
class BriefingItem:
    """Jedna položka modulu ve snímku Denního přehledu – krátký deterministický text, žádné částky (MRK-60).

    `section` = „today" | „overdue" | „soon"; `ref` = „<typ>:<id>" (typ musí být v `BriefingSource.kinds`);
    `when` = lidský popis termínu („platba zítra"), `date` = den pro řazení."""
    section: str
    ref: str
    label: str
    when: str = ""
    date: date | None = None
    url: str = "/"
    detail: str = ""


@dataclass(frozen=True)
class BriefingSource:
    """Položky modulu pro Denní přehled. `kinds` = typy refů, které zdroj vrací (staticky – grounding a čištění
    refů z textu LLM je musí znát předem). Řazení, stropy sekcí, rozpočet tokenů, „NOVÉ" a izolaci chyb drží
    briefing_snapshot."""
    name: str
    order: int
    kinds: tuple[str, ...]
    build: Callable[[BriefingRequest], list[BriefingItem]]


# ---------- Export osobních dat (MRK-241) ----------

@dataclass(frozen=True)
class ExportRequest:
    """Období exportu: `start`/`end` = pražské dny (včetně obou), `start_utc`/`end_utc` = naive UTC interval
    [start, end) pro DateTime sloupce. Bez období jsou všechny čtyři None (celá historie)."""
    db: Any
    start: date | None = None
    end: date | None = None
    start_utc: datetime | None = None
    end_utc: datetime | None = None


@dataclass(frozen=True)
class ExportDataset:
    """Jedna tabulka exportu modulu (docs/data-export.md).

    `columns` je allowlist – export vypíše jen tyto klíče a v tomto pořadí (tokeny, PIN, hashe, interní klíče ani
    URL zdrojů sem nepatří). `rows(req)` vrací dicty s hodnotami str/int/float/bool/date/datetime (naive = UTC)/None,
    stabilně seřazené. `period_field` = podle čeho se filtruje období (None = celý seznam, např. předměty).
    `finance=True` = jen samostatný autorizovaný export Finance, nikdy běžný export ani AI (MRK-60)."""
    key: str
    label: str
    columns: tuple[str, ...]
    rows: Callable[[ExportRequest], Iterable[dict]]
    period_field: str | None = None
    finance: bool = False


# ---------- stav integrací (MRK-247) ----------


@dataclass(frozen=True)
class ConnectorStatus:
    """Co o synchronizaci víme – jen časy (naive UTC), kód kategorie chyby a počty, nikdy URL, klíč ani odpověď.

    `last_error` = kód posledního NEúspěšného pokusu (None = poslední pokus prošel). `last_success_at` posouvá jen
    úspěch; z něj se počítá čerstvost (`integration_status.classify`)."""
    configured: bool
    last_success_at: datetime | None = None
    last_attempt_at: datetime | None = None
    last_error: str | None = None
    consecutive_failures: int = 0
    next_run_at: datetime | None = None


@dataclass(frozen=True)
class Connector:
    """Externí zdroj dat modulu. `status(db, now)` jen čte (bez sítě); `retry(db, now)` (volitelné) = bezpečná
    READ-ONLY úloha (znovu načíst z externí služby do vlastní cache), zapisuje jen do session (commit dělá
    agregátor spolu s Aktivitou) a vrací počet dotčených položek. `max_age` = starší poslední úspěch je zastaralý.
    `schedule` = manual | hourly | on_view (jen popisek, kdy se data obnovují)."""
    key: str
    label: str
    schedule: str
    max_age: timedelta
    status: Callable[[Any, datetime], ConnectorStatus]
    href: str
    retry: Callable[[Any, datetime], int] | None = None


# ---------- Souhrn přípravy na zkoušku (MRK-266) ----------

@dataclass(frozen=True)
class StudyProgressRequest:
    """Dotaz souhrnu přípravy: předmět zkoušky (None = bez předmětu → zdroje nic nevrátí), témata z plánu
    přípravy (pro párování) a pražský dnešek."""
    db: Any
    subject_id: int | None
    topics: tuple[str, ...]
    today: date


@dataclass(frozen=True)
class StudyProgressTopic:
    topic: str            # název tématu tak, jak ho má zdroj (párování: casefold + strip)
    text: str             # hotový český popis, např. „8 kartiček, 3 k opakování“
    weak: bool = False    # zdroj ho vyhodnotil jako slabé (nic víc – žádná pravděpodobnost úspěchu)


@dataclass(frozen=True)
class StudyProgressMetric:
    label: str
    value: str


@dataclass(frozen=True)
class StudyProgressPart:
    """Výsledek jednoho zdroje. `metrics` = souhrnná čísla, `topics` = po tématech, `untopiced` = položky bez
    tématu (popis), `history` = starší výsledky (např. pokusy testů – nic se nepřepisuje)."""
    key: str
    label: str
    href: str
    metrics: tuple[StudyProgressMetric, ...]
    topics: tuple[StudyProgressTopic, ...] = ()
    untopiced: str | None = None
    history: tuple[StudyProgressMetric, ...] = ()


@dataclass(frozen=True)
class StudyProgressSource:
    """Read-only příspěvek modulu do souhrnu přípravy na zkoušku. `build(req)` → StudyProgressPart, nebo None,
    když modul k předmětu nic nemá. Bez zápisů a bez AI."""
    name: str
    order: int
    build: Callable[[StudyProgressRequest], StudyProgressPart | None]


# ---------- souhrn příspěvků modulu ----------


@dataclass(frozen=True)
class ModuleIntegrations:
    search: tuple[SearchSource, ...] = ()
    today: tuple[TodaySource, ...] = ()
    entity_refs: tuple[EntityRef, ...] = ()
    dashboard: tuple[DashboardSection, ...] = ()
    context: tuple[ContextSection, ...] = ()
    quick_add_rules: tuple[QuickAddRule, ...] = ()
    quick_add_kinds: tuple[QuickAddKind, ...] = ()
    hourly: tuple[ScheduledStep, ...] = ()
    interval_jobs: tuple[IntervalJob, ...] = ()  # MRK-144: vlastní interval, gating při každém běhu
    watch_rules: tuple[WatchRule, ...] = ()  # MRK-170: Proactive Engine
    changes: tuple[ChangeSource, ...] = ()
    exports: tuple[ExportDataset, ...] = ()  # MRK-241: export osobních dat
    timeline: tuple[TimelineSource, ...] = ()
    workload: tuple[WorkloadSource, ...] = ()  # MRK-264: termíny a odhady pro mapu vytíženosti
    briefing: tuple[BriefingSource, ...] = ()  # MRK-232: Denní přehled
    connectors: tuple[Connector, ...] = ()  # MRK-247: stav a čerstvost externích integrací
    study_progress: tuple[StudyProgressSource, ...] = ()  # MRK-266: souhrn přípravy na zkoušku
    # REST modulu (fastapi.APIRouter). main.py připojí routery VŠECH modulů; vypnutý modul hlídá
    # main.require_module_available (404 podle `api_prefixes`) a auth platí stejně jako pro ostatní cesty.
    routers: tuple[Any, ...] = ()
    notes: dict[str, str] = field(default_factory=dict)  # volitelný popis pro docs/testy, nic nespouští


NO_INTEGRATIONS = ModuleIntegrations()

# Schopnost (module_registry.CAPABILITIES), která příspěvek gatuje. Hodinový krok patří ke kterékoli dostupnosti
# modulu (None = stačí, že je modul dostupný).
CONTRIBUTION_CAPABILITY: dict[str, str | None] = {
    "search": "search",
    "today": "today",
    "entity_refs": None,
    "dashboard": "dashboard",
    "context": "ai_context",
    "quick_add_rules": "quick_add",
    "quick_add_kinds": "quick_add",
    "hourly": None,
    "interval_jobs": None,
    "watch_rules": None,
    "changes": None,
    "exports": None,
    "timeline": "today",
    "workload": "today",
    "briefing": "today",
    "connectors": None,
    "study_progress": None,
    "routers": None,
}
