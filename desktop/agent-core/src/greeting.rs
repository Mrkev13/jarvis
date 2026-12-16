//! MRK-163: ranní pozdrav – postavička jednou denně ukáže krátký přehled dne z Hubu. Hub skládá text
//! (deterministicky z „Dneška“, bez AI), agent jen hlídá, kdy se ptát a jestli už dnes zdravil.

use crate::client::{ApiError, GreetingApi};

/// Jak často se ptát, dokud dnes nepozdravil (Hub vrací text až od 5:00 a jednou denně).
pub const CHECK_EVERY: u64 = 30 * 60;
/// Po chybě (Hub nedostupný) dřív – PC se často zapne dřív, než naběhne síť.
pub const RETRY_AFTER_ERROR: u64 = 5 * 60;

#[derive(Debug, Default)]
pub struct GreetingTracker {
    next_try: u64,
}

/// Co ukázat: datum (pro uložení „dnes už zdravil“) a text bubliny.
#[derive(Debug, Clone, PartialEq)]
pub struct Due {
    pub date: String,
    pub text: String,
}

impl GreetingTracker {
    /// Zeptá se Hubu, pokud je čas. Vrátí pozdrav jen jednou za den (`last_date` = kdy naposledy zdravil).
    pub fn poll(
        &mut self,
        api: &dyn GreetingApi,
        last_date: Option<&str>,
        now_unix: u64,
    ) -> Result<Option<Due>, ApiError> {
        if now_unix < self.next_try {
            return Ok(None);
        }
        match api.greeting() {
            Err(e) => {
                self.next_try = now_unix + RETRY_AFTER_ERROR;
                Err(e)
            }
            Ok(g) => {
                self.next_try = now_unix + CHECK_EVERY;
                match g.text {
                    Some(text) if !text.trim().is_empty() && last_date != Some(g.date.as_str()) => {
                        Ok(Some(Due { date: g.date, text }))
                    }
                    _ => Ok(None),
                }
            }
        }
    }

    /// Po spárování / změně relace se zeptat hned.
    pub fn reset(&mut self) {
        self.next_try = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Greeting;
    use std::cell::{Cell, RefCell};

    struct FakeHub {
        answer: RefCell<Result<Greeting, ApiError>>,
        calls: Cell<u32>,
    }

    impl FakeHub {
        fn new(answer: Result<Greeting, ApiError>) -> Self {
            FakeHub {
                answer: RefCell::new(answer),
                calls: Cell::new(0),
            }
        }
        fn set(&self, answer: Result<Greeting, ApiError>) {
            *self.answer.borrow_mut() = answer;
        }
    }

    impl GreetingApi for FakeHub {
        fn greeting(&self) -> Result<Greeting, ApiError> {
            self.calls.set(self.calls.get() + 1);
            self.answer.borrow().clone()
        }
    }

    fn g(date: &str, text: Option<&str>) -> Greeting {
        Greeting {
            date: date.into(),
            text: text.map(str::to_string),
        }
    }

    #[test]
    fn greets_once_per_day() {
        let hub = FakeHub::new(Ok(g("2026-12-16", Some("Dobré ráno."))));
        let mut t = GreetingTracker::default();
        let due = t.poll(&hub, None, 1000).unwrap();
        assert_eq!(
            due,
            Some(Due {
                date: "2026-12-16".into(),
                text: "Dobré ráno.".into()
            })
        );
        // dnes už zdravil → nic, i když se zeptá znovu
        assert_eq!(
            t.poll(&hub, Some("2026-12-16"), 1000 + CHECK_EVERY)
                .unwrap(),
            None
        );
        // další den znovu
        hub.set(Ok(g("2026-12-17", Some("Dobré ráno!"))));
        assert!(t
            .poll(&hub, Some("2026-12-16"), 1000 + 2 * CHECK_EVERY)
            .unwrap()
            .is_some());
    }

    #[test]
    fn asks_at_most_every_interval_and_sooner_after_error() {
        let hub = FakeHub::new(Ok(g("2026-12-16", None)));
        let mut t = GreetingTracker::default();
        assert_eq!(
            t.poll(&hub, None, 100).unwrap(),
            None,
            "brzy ráno bez textu"
        );
        assert_eq!(t.poll(&hub, None, 100 + CHECK_EVERY - 1).unwrap(), None);
        assert_eq!(hub.calls.get(), 1, "mezi tím se Hubu neptá");

        hub.set(Err(ApiError::Network("offline".into())));
        assert!(t.poll(&hub, None, 100 + CHECK_EVERY).is_err());
        assert_eq!(hub.calls.get(), 2);
        let after = 100 + CHECK_EVERY + RETRY_AFTER_ERROR;
        assert_eq!(t.poll(&hub, None, after - 1).unwrap(), None);
        assert_eq!(hub.calls.get(), 2);
        hub.set(Ok(g("2026-12-16", Some("Ahoj"))));
        assert!(t.poll(&hub, None, after).unwrap().is_some());

        t.reset();
        assert_eq!(t.poll(&hub, Some("2026-12-16"), after + 1).unwrap(), None);
        assert_eq!(hub.calls.get(), 4, "po resetu se ptá hned");
    }

    #[test]
    fn blank_text_is_ignored() {
        let hub = FakeHub::new(Ok(g("2026-12-16", Some("  "))));
        assert_eq!(
            GreetingTracker::default().poll(&hub, None, 0).unwrap(),
            None
        );
    }
}
