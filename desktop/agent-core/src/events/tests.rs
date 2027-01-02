//! Testy modulu `events` (vyčleněno z `events.rs`, aby soubor s logikou nerostl nad strop P16).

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
