//! MRK-181: události Hubu pro draka (termíny, návyky, M-ko, čas ve hrách, provoz). Hub je počítá deterministicky
//! a bez stavu (`GET /device/agent/events`); agent si pamatuje, co už ukázal, a ukazuje je po jedné, až je bublina
//! volná a PC není ve hře / na celé obrazovce. Každá událost se ukáže jen jednou (i přes restart – `seen` je v
//! nastavení agenta).
//!
//! MRK-203: termín, který jde vyřídit (připomínka, školní úkol), nese `ref` a akce. Bublina pak drží déle a má
//! tlačítka „Hotovo“ / „Odložit“; akci provádí Hub (`POST /device/agent/events/act`) se svým auditem, agent nic
//! nezapisuje sám. Když Hub položku přestane posílat (vyřízeno na telefonu nebo v Hubu), bublina u draka zmizí.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use crate::client::ApiError;

/// Jak často se ptát Hubu.
pub const CHECK_EVERY: u64 = 60;
/// Po chybě (Hub nedostupný) později – drak bez událostí žije dál.
pub const RETRY_AFTER_ERROR: u64 = 180;
/// Jak dlouho drží bublina jednu událost (s) – další přijde až potom.
pub const SHOW_SECONDS: u64 = 20;
/// MRK-203: bublina s tlačítky drží déle, ať je čas kliknout (Hub se mezitím ptá každou minutu – vyřízené jinde
/// ji zavře dřív).
pub const ACTION_SHOW_SECONDS: u64 = 60;
/// MRK-203: jak dlouho drží odpověď na akci („Odloženo na 11:00.“ / chyba).
pub const REPLY_SECONDS: u64 = 8;
/// Jak dlouho platí poslední odpověď Hubu (s). Starší se neukazuje: po výpadku Hubu nebo dlouhé hře by drak
/// ohlásil už vyřešený problém nebo prošlý termín. Agent se ptá každou minutu (+ nejvýš jeden long-poll), takže
/// zdravá odpověď je vždy mladší.
pub const SNAPSHOT_MAX_AGE: u64 = 2 * CHECK_EVERY;
/// Kolik ukázaných id si agent pamatuje (id nesou datum, starší vypadnou samy).
pub const SEEN_MAX: usize = 100;

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct HubEvent {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub mood: String,
    pub text: String,
    #[serde(default)]
    pub priority: i32,
    /// MRK-203: co položka v Hubu je („reminder:5“) – jen u termínů, které jde z bubliny vyřídit
    #[serde(default, rename = "ref")]
    pub reference: Option<String>,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default)]
    pub snooze: Vec<SnoozeOption>,
    /// MRK-215: odměna za úspěšný minulý týden – drak nosí odznak do `until` (pražské datum včetně)
    #[serde(default)]
    pub reward: Option<Reward>,
}

/// MRK-215: druh odměny (`habits` / `games`) a poslední den, kdy platí („YYYY-MM-DD“).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Reward {
    pub kind: String,
    pub until: String,
}

/// Druhy odměn, které drak umí ukázat (jiné z novějšího Hubu ignoruje).
pub const REWARD_KINDS: [&str; 2] = ["habits", "games"];

/// MRK-203: volba odložení – Hub posílá id a popisek, čas dopočítá sám.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct SnoozeOption {
    pub id: String,
    pub label: String,
}

/// MRK-203: tlačítka bubliny. `reference` zůstává v agentovi (do okna jde jen `done` a volby), takže okno postavičky
/// nemůže poslat Hubu nic jiného než právě ukázanou položku.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoticeActions {
    #[serde(skip)]
    pub reference: String,
    /// Identita bubliny, ke které tlačítka patří (= `Notice.id`). Okno ji pošle zpátky s kliknutím; když se bublina
    /// mezitím vyměnila, agent kliknutí odmítne – tlačítko staré bubliny nikdy nevyřídí novou položku.
    pub notice: String,
    pub done: bool,
    pub snooze: Vec<SnoozeOption>,
}

impl NoticeActions {
    fn from_event(e: &HubEvent) -> Option<Self> {
        let reference = e.reference.clone().filter(|r| !r.is_empty())?;
        let done = e.actions.iter().any(|a| a == "done");
        let snooze = if e.actions.iter().any(|a| a == "snooze") {
            e.snooze
                .iter()
                .filter(|o| !o.id.is_empty() && !o.label.trim().is_empty())
                .take(4)
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        (done || !snooze.is_empty()).then_some(NoticeActions {
            reference,
            notice: e.id.clone(),
            done,
            snooze,
        })
    }

    /// Smí okno postavičky žádat tuhle akci? (jen nabídnuté tlačítko)
    pub fn allows(&self, action: &str, option: Option<&str>) -> bool {
        match action {
            "done" => self.done && option.is_none(),
            "snooze" => option.is_some_and(|o| self.snooze.iter().any(|s| s.id == o)),
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct EventsResponse {
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub events: Vec<HubEvent>,
}

/// Načtení událostí z Hubu (oddělené od `HubApi`, ať testy smyčky nic nového nepotřebují).
pub trait EventsApi {
    fn events(&self) -> Result<EventsResponse, ApiError>;
}

/// Jak se drak tváří u události: klidně, radostně, nebo ve střehu (warning).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Calm,
    Joy,
    Alert,
}

impl Tone {
    fn parse(mood: &str) -> Self {
        match mood {
            "success" => Tone::Joy,
            "warning" | "error" => Tone::Alert,
            _ => Tone::Calm,
        }
    }
}

/// Událost, kterou drak právě ukazuje (`at` = kdy se objevila, unix s).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Notice {
    pub id: String,
    pub text: String,
    pub tone: Tone,
    pub at: u64,
    /// MRK-203: tlačítka (jen termíny, které jde vyřídit)
    pub actions: Option<NoticeActions>,
    /// MRK-203: jak dlouho bublina drží (s)
    pub hold: u64,
}

impl Notice {
    /// Krátké hlášení bez tlačítek (milník, odpověď na akci).
    pub fn plain(id: String, text: String, tone: Tone, at: u64, hold: u64) -> Self {
        Notice {
            id,
            text,
            tone,
            at,
            actions: None,
            hold,
        }
    }

    pub fn fresh(&self, now_unix: u64) -> bool {
        now_unix.saturating_sub(self.at) < self.hold
    }
}

/// MRK-203: krátká odpověď draka na výsledek akce z bubliny. Chyba = drak to řekne (žádná tichá ztráta).
/// „Nic se neuložilo“ jen tam, kde Hub prokazatelně odmítl před zápisem (401, 4xx – 404/409 nesou český důvod).
/// Síť (timeout, ztracená nebo nečitelná odpověď) a 5xx jsou neurčité: zápis mohl proběhnout, takže drak neradí
/// opakovat (druhé odložení by posunulo čas znovu) a odkáže na Hub; stav dorovná synchronizace událostí.
pub fn action_reply(result: Result<String, ApiError>, now_unix: u64) -> Notice {
    let (text, tone) = match result {
        Ok(text) if !text.trim().is_empty() => (text, Tone::Joy),
        Ok(_) => ("Hotovo.".to_string(), Tone::Joy),
        Err(ApiError::Unauthorized(_)) => {
            ("Hub mě odmítl, nic se neuložilo.".to_string(), Tone::Alert)
        }
        Err(ApiError::Http(code, detail))
            if (400..500).contains(&code) && !detail.is_empty() && !detail.starts_with('{') =>
        {
            (detail, Tone::Alert)
        }
        Err(ApiError::Http(code, _)) if (400..500).contains(&code) => {
            ("Hub to odmítl, nic se neuložilo.".to_string(), Tone::Alert)
        }
        Err(ApiError::Network(_) | ApiError::Http(..)) => (UNSURE_REPLY.to_string(), Tone::Alert),
    };
    Notice::plain(
        format!("reply:{now_unix}"),
        text,
        tone,
        now_unix,
        REPLY_SECONDS,
    )
}

/// MRK-203: kliknutí na tlačítko bubliny. Projde jen pro bublinu, kterou okno ukazovalo (`notice_id`), dokud je
/// čerstvá a nabízí právě tuhle akci; pak bublinu přepne na „Moment…“ bez tlačítek (druhé kliknutí nic neodešle)
/// a vrátí položku pro Hub. Vyměněná bublina (starší tlačítko na obrazovce do dalšího obnovení) = odmítnuto.
pub fn claim_action(
    notice: &mut Option<Notice>,
    notice_id: &str,
    action: &str,
    option: Option<&str>,
    now_unix: u64,
) -> Result<String, &'static str> {
    let Some(n) = notice.as_mut().filter(|n| n.fresh(now_unix)) else {
        return Err("Bublina už zmizela.");
    };
    let Some(a) = n.actions.as_ref() else {
        return Err("Tohle tlačítko bublina nenabízí.");
    };
    if notice_id.is_empty() || n.id != notice_id || a.notice != notice_id {
        return Err("Bublina se mezitím změnila, nic se neodeslalo.");
    }
    if !a.allows(action, option) {
        return Err("Tohle tlačítko bublina nenabízí.");
    }
    let reference = a.reference.clone();
    *n = Notice::plain(n.id.clone(), "Moment…".into(), Tone::Calm, now_unix, 30);
    Ok(reference)
}

/// MRK-203: Hub neodpověděl jistě – nevíme, jestli se zápis provedl.
pub const UNSURE_REPLY: &str =
    "Hub neodpověděl, nevím, jestli se to uložilo. Mrkni do Hubu, než to zkusíš znovu.";

/// MRK-203: provedení akce v Hubu (oddělené od `EventsApi`, ať testy nic nového nepotřebují).
pub trait ActApi {
    /// Vrací krátký text odpovědi z Hubu.
    fn act(&self, reference: &str, action: &str, option: Option<&str>) -> Result<String, ApiError>;
}

#[derive(Debug, Default)]
pub struct EventTracker {
    next_try: u64,
    /// poslední odpověď Hubu (nejvyšší priorita první); co Hub přestal posílat, už neplatí
    pending: Vec<HubEvent>,
    /// kdy Hub `pending` poslal (unix s) – starší než `SNAPSHOT_MAX_AGE` se zahodí
    fetched_at: u64,
    /// MRK-203: `ref` všech položek z poslední odpovědi (i už ukázaných) – co chybí, bylo vyřízeno jinde
    live_refs: Vec<String>,
    seen: VecDeque<String>,
    /// MRK-215: odměny z poslední úspěšné odpovědi (i už ukázané) – platnost hlídá `until`, ne stáří odpovědi
    rewards: Vec<Reward>,
}

impl EventTracker {
    /// `seen` = id už ukázaných událostí z nastavení agenta.
    pub fn new(seen: &[String]) -> Self {
        EventTracker {
            seen: seen.iter().rev().take(SEEN_MAX).rev().cloned().collect(),
            ..Default::default()
        }
    }

    /// Zeptá se Hubu, pokud je čas. Po chybě počká a zkusí to znovu; poslední odpověď mezitím stárne a po
    /// `SNAPSHOT_MAX_AGE` se už neukazuje.
    pub fn poll(&mut self, api: &dyn EventsApi, now_unix: u64) -> Result<(), ApiError> {
        if now_unix < self.next_try {
            return Ok(());
        }
        match api.events() {
            Err(e) => {
                self.next_try = now_unix + RETRY_AFTER_ERROR;
                Err(e)
            }
            Ok(r) => {
                self.next_try = now_unix + CHECK_EVERY;
                let mut events: Vec<HubEvent> = r
                    .events
                    .into_iter()
                    .filter(|e| !e.id.is_empty() && !e.text.trim().is_empty())
                    .collect();
                events.sort_by_key(|e| std::cmp::Reverse(e.priority));
                self.live_refs = events.iter().filter_map(|e| e.reference.clone()).collect();
                self.rewards = events
                    .iter()
                    .filter_map(|e| e.reward.clone())
                    .filter(|r| REWARD_KINDS.contains(&r.kind.as_str()))
                    .collect();
                self.pending = events;
                self.fetched_at = now_unix;
                Ok(())
            }
        }
    }

    /// Další událost k ukázání, jen když je bublina volná (`free`): nejvyšší priorita, kterou drak ještě neukázal.
    /// Vrátí ji jednou a zapamatuje si ji. Z neobnovené (staré) odpovědi Hubu nic neukáže.
    pub fn next(&mut self, free: bool, now_unix: u64) -> Option<Notice> {
        if now_unix.saturating_sub(self.fetched_at) > SNAPSHOT_MAX_AGE {
            self.pending.clear();
        }
        if !free {
            return None;
        }
        let pos = self
            .pending
            .iter()
            .position(|e| !self.seen.contains(&e.id))?;
        let e = self.pending.remove(pos);
        self.seen.push_back(e.id.clone());
        while self.seen.len() > SEEN_MAX {
            self.seen.pop_front();
        }
        let actions = NoticeActions::from_event(&e);
        Some(Notice {
            hold: if actions.is_some() {
                ACTION_SHOW_SECONDS
            } else {
                SHOW_SECONDS
            },
            id: e.id,
            text: e.text,
            tone: Tone::parse(&e.mood),
            at: now_unix,
            actions,
        })
    }

    /// MRK-203: vyřídil někdo položku z bubliny jinde (telefon, Hub)? Pozná to až z odpovědi Hubu novější než
    /// bublina: položka v ní chybí. (Chybí i po uplynutí termínu – pak bublina také nemá co nabízet.)
    pub fn resolved_elsewhere(&self, notice: &Notice) -> bool {
        let Some(a) = &notice.actions else {
            return false;
        };
        self.fetched_at > notice.at && !self.live_refs.contains(&a.reference)
    }

    /// MRK-215: odznaky, které dnes (`today` = „YYYY-MM-DD“) platí – seřazené, bez opakování.
    pub fn rewards(&self, today: &str) -> Vec<String> {
        let mut kinds: Vec<String> = self
            .rewards
            .iter()
            .filter(|r| r.until.as_str() >= today)
            .map(|r| r.kind.clone())
            .collect();
        kinds.sort();
        kinds.dedup();
        kinds
    }

    /// Co uložit do nastavení (přežije restart).
    pub fn seen(&self) -> Vec<String> {
        self.seen.iter().cloned().collect()
    }

    /// Po spárování / změně relace se zeptat hned.
    pub fn reset(&mut self) {
        self.next_try = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct FakeHub {
        answer: RefCell<Result<EventsResponse, ApiError>>,
        calls: Cell<u32>,
    }

    impl EventsApi for FakeHub {
        fn events(&self) -> Result<EventsResponse, ApiError> {
            self.calls.set(self.calls.get() + 1);
            self.answer.borrow().clone()
        }
    }

    fn ev(id: &str, mood: &str, priority: i32) -> HubEvent {
        HubEvent {
            id: id.into(),
            kind: "x".into(),
            mood: mood.into(),
            text: format!("text {id}"),
            priority,
            reference: None,
            actions: vec![],
            snooze: vec![],
            reward: None,
        }
    }

    fn actionable(id: &str, reference: &str, actions: &[&str]) -> HubEvent {
        HubEvent {
            reference: Some(reference.into()),
            actions: actions.iter().map(|a| a.to_string()).collect(),
            snooze: vec![
                SnoozeOption {
                    id: "15m".into(),
                    label: "+15 min".into(),
                },
                SnoozeOption {
                    id: "tomorrow".into(),
                    label: "Zítra 8:00".into(),
                },
            ],
            ..ev(id, "idle", 60)
        }
    }

    fn hub(events: Vec<HubEvent>) -> FakeHub {
        FakeHub {
            answer: RefCell::new(Ok(EventsResponse {
                date: "2026-12-17".into(),
                events,
            })),
            calls: Cell::new(0),
        }
    }

    #[test]
    fn shows_each_event_once_by_priority() {
        let api = hub(vec![ev("habits:1", "idle", 40), ev("ops:3", "warning", 90)]);
        let mut t = EventTracker::default();
        t.poll(&api, 100).unwrap();
        let first = t.next(true, 100).unwrap();
        assert_eq!((first.id.as_str(), first.tone), ("ops:3", Tone::Alert));
        assert!(first.fresh(100 + SHOW_SECONDS - 1));
        assert!(!first.fresh(100 + SHOW_SECONDS));
        assert_eq!(t.next(true, 120).unwrap().id, "habits:1");
        assert_eq!(t.next(true, 140), None);
        // Hub dál posílá totéž – nic se neopakuje
        t.poll(&api, 100 + CHECK_EVERY).unwrap();
        assert_eq!(t.next(true, 200), None);
        assert_eq!(t.seen(), vec!["ops:3".to_string(), "habits:1".to_string()]);
    }

    #[test]
    fn waits_while_bubble_busy_or_fullscreen() {
        let api = hub(vec![ev("mastery:7", "success", 50)]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        assert_eq!(t.next(false, 0), None, "obsazeno – počká");
        let n = t.next(true, 30).unwrap();
        assert_eq!((n.tone, n.at), (Tone::Joy, 30));
    }

    #[test]
    fn stale_events_drop_and_seen_survives_restart() {
        let api = hub(vec![ev("soon:a:15", "idle", 60)]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        *api.answer.borrow_mut() = Ok(EventsResponse {
            date: String::new(),
            events: vec![],
        });
        t.poll(&api, CHECK_EVERY).unwrap();
        assert_eq!(
            t.next(true, CHECK_EVERY),
            None,
            "termín, který Hub už neposílá, se neukáže"
        );

        let mut restarted = EventTracker::new(&["soon:a:15".to_string()]);
        let api = hub(vec![
            ev("soon:a:15", "idle", 60),
            ev("soon:a:5", "warning", 80),
        ]);
        restarted.poll(&api, 0).unwrap();
        assert_eq!(restarted.next(true, 0).unwrap().id, "soon:a:5");
        assert_eq!(restarted.next(true, 20), None);
    }

    #[test]
    fn polls_on_schedule_and_backs_off_after_error() {
        let api = hub(vec![]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        t.poll(&api, CHECK_EVERY - 1).unwrap();
        assert_eq!(api.calls.get(), 1);
        *api.answer.borrow_mut() = Err(ApiError::Network("x".into()));
        assert!(t.poll(&api, CHECK_EVERY).is_err());
        t.poll(&api, CHECK_EVERY + RETRY_AFTER_ERROR - 1).unwrap();
        assert_eq!(api.calls.get(), 2);
        t.reset();
        let _ = t.poll(&api, CHECK_EVERY + 1);
        assert_eq!(api.calls.get(), 3);
    }

    #[test]
    fn seen_is_bounded_and_bad_events_ignored() {
        let many: Vec<String> = (0..SEEN_MAX + 20).map(|i| format!("e{i}")).collect();
        let t = EventTracker::new(&many);
        assert_eq!(t.seen().len(), SEEN_MAX);
        assert_eq!(t.seen()[0], "e20", "drží nejnovější");
        let mut empty = ev("", "idle", 10);
        empty.text = "x".into();
        let mut blank = ev("b", "idle", 10);
        blank.text = "  ".into();
        let api = hub(vec![empty, blank]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        assert_eq!(t.next(true, 0), None);
        let json = r#"{"date":"2026-12-17","events":[{"id":"x","text":"Ahoj","extra":1}]}"#;
        let r: EventsResponse = serde_json::from_str(json).unwrap();
        assert_eq!(r.events[0].priority, 0);
    }

    #[test]
    fn stale_snapshot_is_never_shown() {
        // Codex P2: načteno během hry (bublina obsazená), pak Hub vypadne – za hodinu se nesmí ukázat starý termín
        let api = hub(vec![ev("soon:a:15", "idle", 60)]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        assert_eq!(t.next(false, 0), None);
        *api.answer.borrow_mut() = Err(ApiError::Network("offline".into()));
        assert!(t.poll(&api, 3600).is_err());
        assert_eq!(t.next(true, 3600), None, "stará odpověď se zahodí");
        // čerstvá odpověď se ukáže; do stáří SNAPSHOT_MAX_AGE ještě platí, po něm už ne
        *api.answer.borrow_mut() = Ok(EventsResponse {
            date: String::new(),
            events: vec![ev("soon:b:15", "idle", 60), ev("soon:c:15", "idle", 50)],
        });
        let mut t = EventTracker::default();
        t.poll(&api, 100).unwrap();
        assert_eq!(
            t.next(true, 100 + SNAPSHOT_MAX_AGE).unwrap().id,
            "soon:b:15"
        );
        assert_eq!(t.next(true, 101 + SNAPSHOT_MAX_AGE), None);
        assert!(
            !t.seen().contains(&"soon:c:15".to_string()),
            "neukázaná zůstane neviděná"
        );
    }

    #[test]
    fn actionable_notice_holds_longer_and_offers_only_given_buttons() {
        let api = hub(vec![
            actionable("soon:reminder:5:15", "reminder:5", &["done", "snooze"]),
            actionable("soon:assignment:2:15", "assignment:2", &["done"]),
            ev("habits:1", "idle", 10),
        ]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        let r = t.next(true, 0).unwrap();
        let a = r.actions.clone().unwrap();
        assert_eq!(
            (a.reference.as_str(), a.done, a.snooze.len()),
            ("reminder:5", true, 2)
        );
        assert!(r.fresh(ACTION_SHOW_SECONDS - 1) && !r.fresh(ACTION_SHOW_SECONDS));
        assert!(a.allows("done", None));
        assert!(a.allows("snooze", Some("15m")));
        assert!(!a.allows("snooze", Some("99d")), "jen nabídnutá volba");
        assert!(!a.allows("delete", None));
        let json = serde_json::to_value(&r).unwrap();
        assert!(
            json["actions"].get("reference").is_none(),
            "ref do okna nejde"
        );
        let s = t.next(true, 60).unwrap().actions.unwrap();
        assert!(s.done && s.snooze.is_empty() && !s.allows("snooze", Some("15m")));
        let plain = t.next(true, 120).unwrap();
        assert_eq!((plain.actions, plain.hold), (None, SHOW_SECONDS));
        // bez ref nebo bez známé akce = obyčejná bublina
        let mut odd = actionable("x", "", &["done"]);
        odd.reference = None;
        assert_eq!(NoticeActions::from_event(&odd), None);
        assert_eq!(
            NoticeActions::from_event(&actionable("y", "reminder:1", &["edit"])),
            None
        );
    }

    #[test]
    fn bubble_closes_when_resolved_elsewhere() {
        let api = hub(vec![actionable(
            "soon:reminder:5:15",
            "reminder:5",
            &["done", "snooze"],
        )]);
        let mut t = EventTracker::default();
        t.poll(&api, 0).unwrap();
        let n = t.next(true, 0).unwrap();
        assert!(
            !t.resolved_elsewhere(&n),
            "stejná odpověď, ze které se ukázala"
        );
        // za minutu Hub posílá už neklidnější stupeň téže připomínky – pořád otevřená
        *api.answer.borrow_mut() = Ok(EventsResponse {
            date: String::new(),
            events: vec![actionable(
                "soon:reminder:5:5",
                "reminder:5",
                &["done", "snooze"],
            )],
        });
        t.poll(&api, CHECK_EVERY).unwrap();
        assert!(!t.resolved_elsewhere(&n));
        // splněno na telefonu → Hub ji neposílá → bublina u draka zmizí
        *api.answer.borrow_mut() = Ok(EventsResponse {
            date: String::new(),
            events: vec![],
        });
        t.poll(&api, 2 * CHECK_EVERY).unwrap();
        assert!(t.resolved_elsewhere(&n));
        // chyba Hubu nic nezavírá
        let mut t2 = EventTracker::default();
        t2.poll(&hub(vec![actionable("a", "reminder:7", &["done"])]), 0)
            .unwrap();
        let n2 = t2.next(true, 0).unwrap();
        let offline = hub(vec![]);
        *offline.answer.borrow_mut() = Err(ApiError::Network("x".into()));
        assert!(t2.poll(&offline, CHECK_EVERY).is_err());
        assert!(!t2.resolved_elsewhere(&n2));
        let plain = Notice::plain("m".into(), "x".into(), Tone::Joy, 0, 5);
        assert!(!t.resolved_elsewhere(&plain));
    }

    #[test]
    fn click_belongs_to_the_bubble_it_was_shown_on() {
        // Codex review #218: tlačítko bubliny A ještě na obrazovce, mezitím přišla B se stejnou akcí
        let with = |id: &str, reference: &str| {
            let mut n = Notice::plain(id.into(), "x".into(), Tone::Calm, 100, ACTION_SHOW_SECONDS);
            n.actions = NoticeActions::from_event(&actionable(id, reference, &["done", "snooze"]));
            n
        };
        let mut cur = Some(with("b", "reminder:2"));
        assert_eq!(
            claim_action(&mut cur, "a", "done", None, 110),
            Err("Bublina se mezitím změnila, nic se neodeslalo.")
        );
        assert!(
            cur.as_ref().unwrap().actions.is_some(),
            "B zůstává nedotčená"
        );
        assert_eq!(
            claim_action(&mut cur, "", "done", None, 110).map(|_| ()),
            Err("Bublina se mezitím změnila, nic se neodeslalo.")
        );
        assert_eq!(
            claim_action(&mut cur, "b", "delete", None, 110),
            Err("Tohle tlačítko bublina nenabízí.")
        );
        assert_eq!(
            claim_action(&mut cur, "b", "done", None, 110),
            Ok("reminder:2".into())
        );
        let after = cur.as_ref().unwrap();
        assert!(after.actions.is_none() && after.text == "Moment…");
        assert!(
            claim_action(&mut cur, "b", "done", None, 111).is_err(),
            "druhé kliknutí nic neodešle"
        );
        let mut old = Some(with("a", "reminder:1"));
        assert_eq!(
            claim_action(&mut old, "a", "done", None, 100 + ACTION_SHOW_SECONDS),
            Err("Bublina už zmizela.")
        );
    }

    #[test]
    fn action_reply_never_hides_a_failure() {
        let ok = action_reply(Ok("Odloženo na 11:00.".into()), 10);
        assert_eq!(
            (ok.text.as_str(), ok.tone, ok.hold),
            ("Odloženo na 11:00.", Tone::Joy, REPLY_SECONDS)
        );
        assert!(ok.actions.is_none());
        // timeout / ztracená odpověď po zápisu: neurčité – nikdy „nic se neuložilo“ (Codex review #218)
        let offline = action_reply(Err(ApiError::Network("timeout".into())), 10);
        assert_eq!(
            (offline.text.as_str(), offline.tone),
            (UNSURE_REPLY, Tone::Alert)
        );
        assert!(!offline.text.contains("nic se neuložilo"));
        let denied = action_reply(Err(ApiError::Unauthorized("revoked".into())), 10);
        assert!(
            denied.text.contains("nic se neuložilo"),
            "401 = odmítnuto před zápisem"
        );
        let bad = action_reply(Err(ApiError::Http(400, "{}".into())), 10);
        assert!(
            bad.text.contains("nic se neuložilo"),
            "4xx = odmítnuto před zápisem"
        );
        let gone = action_reply(
            Err(ApiError::Http(
                409,
                "Připomínka už je hotová nebo zrušená.".into(),
            )),
            10,
        );
        assert_eq!(
            (gone.text.as_str(), gone.tone),
            ("Připomínka už je hotová nebo zrušená.", Tone::Alert)
        );
        let server = action_reply(Err(ApiError::Http(500, "Internal".into())), 10);
        assert_eq!(server.text, UNSURE_REPLY, "5xx může přijít i po zápisu");
        let json = r#"{"id":"x","text":"A","ref":"reminder:3","actions":["done","snooze"],"snooze":[{"id":"1h","label":"+1 h"}]}"#;
        let e: HubEvent = serde_json::from_str(json).unwrap();
        assert_eq!(e.reference.as_deref(), Some("reminder:3"));
        assert_eq!(e.snooze[0].label, "+1 h");
    }

    #[test]
    fn rewards_come_with_events_and_last_until_their_day() {
        let reward = |kind: &str, until: &str| HubEvent {
            reward: Some(Reward {
                kind: kind.into(),
                until: until.into(),
            }),
            ..ev(&format!("reward:{kind}"), "success", 25)
        };
        let hub = FakeHub {
            answer: RefCell::new(Ok(EventsResponse {
                date: "2026-12-17".into(),
                events: vec![
                    reward("habits", "2026-12-20"),
                    reward("games", "2026-12-20"),
                    reward("unicorn", "2026-12-20"),
                    ev("x", "idle", 10),
                ],
            })),
            calls: Cell::new(0),
        };
        let mut t = EventTracker::new(&[]);
        t.poll(&hub, 100).unwrap();
        assert_eq!(t.rewards("2026-12-17"), vec!["games", "habits"]);
        assert_eq!(
            t.rewards("2026-12-20"),
            vec!["games", "habits"],
            "neděle ještě platí"
        );
        assert!(
            t.rewards("2026-12-21").is_empty(),
            "nový týden – odznak zmizí"
        );
        // bublina se ukáže jen jednou, odznak drží dál
        while t.next(true, 100).is_some() {}
        assert_eq!(t.rewards("2026-12-18"), vec!["games", "habits"]);
        // Hub nedostupný: odznak drží podle data, ne podle stáří odpovědi
        *hub.answer.borrow_mut() = Err(ApiError::Network("x".into()));
        let _ = t.poll(&hub, 100 + CHECK_EVERY);
        assert_eq!(t.rewards("2026-12-18"), vec!["games", "habits"]);
        // Hub odměnu přestal posílat (nový týden bez úspěchu) → pryč
        *hub.answer.borrow_mut() = Ok(EventsResponse {
            date: "2026-12-21".into(),
            events: vec![],
        });
        t.poll(&hub, 100 + CHECK_EVERY + RETRY_AFTER_ERROR).unwrap();
        assert!(t.rewards("2026-12-18").is_empty());
        let e: HubEvent = serde_json::from_str(
            r#"{"id":"reward:games:2026-W50","text":"x","reward":{"kind":"games","until":"2026-12-20"}}"#,
        )
        .unwrap();
        assert_eq!(e.reward.unwrap().kind, "games");
    }
}
