//! MRK-185: osobnost Jarvise pro draka. Profil je v Hubu (`GET /device/agent/personality`, MRK-184); agent ho
//! jednou za minutu obnoví, uloží do nastavení (cache) a předá postavičce. Bez Hubu platí poslední známý profil,
//! bez něj výchozí. Osobnost mění jen řeč těla draka – výrazy (nálady, chyby, spánek) a oprávnění nikdy.

use serde::{Deserialize, Serialize};

use crate::client::ApiError;

/// Jak často se ptát Hubu (malý GET; změna v Hubu se tak na drakovi projeví do minuty).
pub const CHECK_EVERY: u64 = 60;
/// Po chybě (Hub nedostupný) později – cache drží poslední profil, spojení hlídá hlavní smyčka.
pub const RETRY_AFTER_ERROR: u64 = 3 * 60;

/// Rysy 0–100. Výchozí hodnoty = `backend/jarvis_personality.py` (DEFAULTS).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Personality {
    pub curiosity: u8,
    pub playfulness: u8,
    pub sarcasm: u8,
    pub talkativeness: u8,
    pub autonomy: u8,
    pub expressiveness: u8,
}

impl Default for Personality {
    fn default() -> Self {
        Self {
            curiosity: 70,
            playfulness: 65,
            sarcasm: 45,
            talkativeness: 30,
            autonomy: 85,
            expressiveness: 45,
        }
    }
}

impl Personality {
    /// Hodnoty mimo 0–100 (poškozená cache, budoucí verze Hubu) se ořežou.
    pub fn clamped(self) -> Self {
        let c = |v: u8| v.min(100);
        Self {
            curiosity: c(self.curiosity),
            playfulness: c(self.playfulness),
            sarcasm: c(self.sarcasm),
            talkativeness: c(self.talkativeness),
            autonomy: c(self.autonomy),
            expressiveness: c(self.expressiveness),
        }
    }
}

/// Odpověď Hubu. Neznámá pole se ignorují, chybějící rysy mají výchozí hodnotu.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PersonalityProfile {
    #[serde(default)]
    pub version: u32,
    pub traits: Personality,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Uložený profil (v nastavení agenta) – platí, i když Hub zrovna neodpovídá.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CachedPersonality {
    pub traits: Personality,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Profil, se kterým drak právě žije: cache, jinak výchozí.
pub fn effective(cache: Option<&CachedPersonality>) -> Personality {
    cache.map(|c| c.traits.clamped()).unwrap_or_default()
}

/// Načtení profilu z Hubu (oddělené od `HubApi`, ať testy smyčky nic nového nepotřebují).
pub trait PersonalityApi {
    fn personality(&self) -> Result<PersonalityProfile, ApiError>;
}

#[derive(Debug, Default)]
pub struct PersonalityTracker {
    next_try: u64,
}

impl PersonalityTracker {
    /// Zeptá se Hubu, pokud je čas. Vrátí nový profil jen při změně proti cache (pak ho volající uloží).
    pub fn poll(
        &mut self,
        api: &dyn PersonalityApi,
        cache: Option<&CachedPersonality>,
        now_unix: u64,
    ) -> Result<Option<CachedPersonality>, ApiError> {
        if now_unix < self.next_try {
            return Ok(None);
        }
        match api.personality() {
            Err(e) => {
                self.next_try = now_unix + RETRY_AFTER_ERROR;
                Err(e)
            }
            Ok(p) => {
                self.next_try = now_unix + CHECK_EVERY;
                let fresh = CachedPersonality {
                    traits: p.traits.clamped(),
                    updated_at: p.updated_at,
                };
                Ok((cache != Some(&fresh)).then_some(fresh))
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
    use std::cell::{Cell, RefCell};

    struct FakeHub {
        answer: RefCell<Result<PersonalityProfile, ApiError>>,
        calls: Cell<u32>,
    }

    impl FakeHub {
        fn new(answer: Result<PersonalityProfile, ApiError>) -> Self {
            FakeHub {
                answer: RefCell::new(answer),
                calls: Cell::new(0),
            }
        }
        fn set(&self, answer: Result<PersonalityProfile, ApiError>) {
            *self.answer.borrow_mut() = answer;
        }
    }

    impl PersonalityApi for FakeHub {
        fn personality(&self) -> Result<PersonalityProfile, ApiError> {
            self.calls.set(self.calls.get() + 1);
            self.answer.borrow().clone()
        }
    }

    fn profile(sarcasm: u8, at: Option<&str>) -> PersonalityProfile {
        PersonalityProfile {
            version: 1,
            traits: Personality {
                sarcasm,
                ..Default::default()
            },
            updated_at: at.map(str::to_string),
        }
    }

    #[test]
    fn defaults_match_the_hub() {
        let p = Personality::default();
        assert_eq!(
            [
                p.curiosity,
                p.playfulness,
                p.sarcasm,
                p.talkativeness,
                p.autonomy,
                p.expressiveness
            ],
            [70, 65, 45, 30, 85, 45]
        );
        assert_eq!(effective(None), p, "bez cache výchozí");
    }

    #[test]
    fn parses_hub_response_and_tolerates_missing_or_extra_fields() {
        let json = r#"{"version":1,"traits":{"curiosity":10,"playfulness":20,"sarcasm":30,
            "talkativeness":40,"autonomy":50,"expressiveness":60},"preset":"custom","is_default":false,
            "updated_at":"2026-12-17T19:00:00"}"#;
        let p: PersonalityProfile = serde_json::from_str(json).unwrap();
        assert_eq!(p.traits.expressiveness, 60);
        assert_eq!(p.updated_at.as_deref(), Some("2026-12-17T19:00:00"));
        let partial: PersonalityProfile =
            serde_json::from_str(r#"{"traits":{"sarcasm":5}}"#).unwrap();
        assert_eq!(partial.traits.sarcasm, 5);
        assert_eq!(partial.traits.autonomy, 85, "chybějící rys = výchozí");
        assert!(
            serde_json::from_str::<PersonalityProfile>(r#"{"traits":{"sarcasm":300}}"#).is_err()
        );
    }

    #[test]
    fn out_of_range_values_are_clamped() {
        let cache = CachedPersonality {
            traits: Personality {
                curiosity: 250,
                ..Default::default()
            },
            updated_at: None,
        };
        assert_eq!(effective(Some(&cache)).curiosity, 100);
    }

    #[test]
    fn returns_profile_only_when_it_changed() {
        let hub = FakeHub::new(Ok(profile(45, None)));
        let mut t = PersonalityTracker::default();
        let first = t.poll(&hub, None, 1000).unwrap().expect("bez cache = nový");
        assert_eq!(first.traits, Personality::default());
        assert_eq!(
            t.poll(&hub, Some(&first), 1000 + CHECK_EVERY).unwrap(),
            None,
            "beze změny se nic neukládá"
        );
        hub.set(Ok(profile(10, Some("2026-12-17T19:00:00"))));
        let changed = t
            .poll(&hub, Some(&first), 1000 + 2 * CHECK_EVERY)
            .unwrap()
            .expect("změna v Hubu");
        assert_eq!(changed.traits.sarcasm, 10);
    }

    #[test]
    fn asks_at_most_every_interval_and_keeps_cache_on_error() {
        let hub = FakeHub::new(Ok(profile(45, None)));
        let mut t = PersonalityTracker::default();
        let cache = t.poll(&hub, None, 100).unwrap();
        assert_eq!(
            t.poll(&hub, cache.as_ref(), 100 + CHECK_EVERY - 1).unwrap(),
            None
        );
        assert_eq!(hub.calls.get(), 1, "mezi tím se Hubu neptá");

        hub.set(Err(ApiError::Network("offline".into())));
        assert!(t.poll(&hub, cache.as_ref(), 100 + CHECK_EVERY).is_err());
        // chyba nic nemaže – drak dál žije podle cache
        assert_eq!(effective(cache.as_ref()), Personality::default());
        let after = 100 + CHECK_EVERY + RETRY_AFTER_ERROR;
        assert_eq!(t.poll(&hub, cache.as_ref(), after - 1).unwrap(), None);
        assert_eq!(hub.calls.get(), 2);

        t.reset();
        hub.set(Ok(profile(45, None)));
        assert_eq!(t.poll(&hub, cache.as_ref(), after).unwrap(), None);
        assert_eq!(hub.calls.get(), 3, "po resetu se ptá hned");
    }
}
