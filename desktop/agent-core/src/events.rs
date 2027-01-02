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
mod tests;
