//! MRK-209 (Vision 3): „Ukázat Jarvisovi…“ – snímek aktivního okna, náhled se zakrytím a odeslání do Hubu.
//! Návrh: `docs/vision-spike.md` kap. 1–2.
//!
//! Pravidla (hlídají testy níže):
//! - Snímek vzniká jen akcí uživatele (menu draka / lišta). Žádný časovač ani příkaz z Hubu.
//! - Snímek drží jen paměť agenta (`Slot`). Nic se nezapisuje na disk. Zrušení, zavření okna i odeslání ho zahodí.
//! - **Bez `submit` (tlačítko Odeslat) nejde do Hubu nic.** `submit` snímek ze slotu vyjme, takže ho nejde poslat
//!   dvakrát, a starší snímek (nahrazený novějším) už poslat nejde vůbec.
//! - Zakrytí se vypálí do pixelů (černá) ještě před kódováním JPEG – v odeslaném obrázku žádná vrstva není.
//! - Každý snímek projde místní ochranou (`guard`, MRK-210): zakázané okno se nevyfotí, citlivý text se zakryje,
//!   a když ochranu nejde provést, snímek se neodešle (fail closed).

use serde::{Deserialize, Serialize};

use crate::chat::{self, ChatError, Op};
use crate::client::ApiError;

/// Delší strana odeslaného snímku (stejně jako Hub, `vision.MAX_SIDE`).
pub const MAX_SIDE: u32 = 1568;
/// Nejvýš tolik znaků base64 (Hub vrátí 413 nad 1,5 MB).
pub const MAX_IMAGE_B64: usize = 1_500_000;
/// Nejvýš tolik zakrytí na jeden snímek.
pub const MAX_COVERS: usize = 64;
/// Kvalita náhledu v okně (zůstává v PC).
const PREVIEW_QUALITY: u8 = 85;

/// Rychlé volby otázky v okně náhledu.
pub const QUICK_QUESTIONS: [&str; 3] = [
    "Vysvětli mi tuhle chybu.",
    "Vysvětli mi tenhle příklad.",
    "Co tu mám udělat?",
];

pub mod guard;
mod image;
pub mod region;
mod sensitive;
pub use guard::{Protection, RULES_VERSION};
pub use image::{burn, downscale, encode_for_hub, encode_jpeg, Cover, Frame};

// ---------- protokol Hubu (`/device/agent/vision`) ----------

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
pub struct VisionSettings {
    /// zapnuto v Hubu a vision model nastavený
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub remaining_today: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Guard {
    pub rules_version: String,
    pub redactions: usize,
}

#[derive(Clone, Serialize, PartialEq)]
pub struct VisionRequest {
    pub conversation_id: Option<i64>,
    pub question: String,
    /// base64 JPEG
    pub image: String,
    pub guard: Guard,
}

impl std::fmt::Debug for VisionRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "VisionRequest(conv {:?}, {} znaků otázky, {} B obrázku, {:?})",
            self.conversation_id,
            self.question.chars().count(),
            self.image.len(),
            self.guard
        )
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct VisionReply {
    pub ok: bool,
    pub conversation_id: Option<i64>,
    #[serde(default)]
    pub message_id: Option<i64>,
    #[serde(default)]
    pub answer: String,
    #[serde(default)]
    pub remaining_today: Option<u32>,
    /// MRK-212: termín, který Hub našel na snímku. Jen návrh – připomínka vznikne až
    /// běžným chatem (pending action) a potvrzením uživatele.
    #[serde(default)]
    pub suggestion: Option<Suggestion>,
}

/// Návrh připomínky ze snímku (MRK-212). `message` je věta pro chat Jarvise.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Suggestion {
    pub title: String,
    pub due: String,
    #[serde(default)]
    pub due_label: String,
    pub message: String,
}

pub trait VisionApi {
    fn vision_settings(&self) -> Result<VisionSettings, ApiError>;
    fn vision_send(&self, request: &VisionRequest) -> Result<VisionReply, ApiError>;
}

/// Smí agent nabídnout „Ukázat Jarvisovi…“? Jen se zapnutou funkcí v Hubu (výchozí vypnuto). Místní ochrana
/// (MRK-210) je od teď vždy součástí snímku, takže další přepínač v agentovi není potřeba.
pub fn offered(hub: Option<&VisionSettings>) -> bool {
    hub.is_some_and(|s| s.enabled)
}

// ---------- snímek čekající na rozhodnutí uživatele ----------

/// Jediný snímek čekající v okně náhledu. Nový snímek starý nahradí (a zahodí).
#[derive(Debug, Default)]
pub struct Slot {
    current: Option<Pending>,
    next_id: u64,
}

#[derive(Debug)]
struct Pending {
    id: u64,
    frame: Frame,
    protection: Protection,
}

/// Co okno náhledu potřebuje vědět o čekajícím snímku.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Shot {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    /// MRK-210: kolik míst místní ochrana zakryla (už vypálené – v náhledu nejdou sundat)
    pub auto_redactions: usize,
    /// co se zakrylo, např. „e-mail (2)“
    pub notes: Vec<String>,
    /// fail closed: proč nejde odeslat (Odeslat je vypnuté)
    pub blocked: Option<String>,
}

impl Pending {
    fn shot(&self) -> Shot {
        Shot {
            id: self.id,
            width: self.frame.width,
            height: self.frame.height,
            auto_redactions: self.protection.redactions,
            notes: self.protection.notes.clone(),
            blocked: self.protection.blocked.clone(),
        }
    }
}

impl Slot {
    /// Uloží nový snímek (už prošel místní ochranou – `guard::guarded_shot`) zmenšený pro Hub a vrátí jeho popis.
    /// Předchozí snímek se zahodí.
    pub fn put(&mut self, frame: Frame, protection: Protection) -> Shot {
        self.next_id += 1;
        let pending = Pending {
            id: self.next_id,
            frame: downscale(frame, MAX_SIDE),
            protection,
        };
        let shot = pending.shot();
        self.current = Some(pending);
        shot
    }

    pub fn shot(&self) -> Option<Shot> {
        self.current.as_ref().map(Pending::shot)
    }

    /// Náhled pro okno (JPEG, zůstává v PC). None = snímek už neexistuje.
    pub fn preview(&self, id: u64) -> Option<Vec<u8>> {
        let p = self.current.as_ref().filter(|p| p.id == id)?;
        encode_jpeg(&p.frame, PREVIEW_QUALITY).ok()
    }

    /// Zrušit / zavřít okno: snímek se zahodí. Jiný (novější) snímek zůstane.
    pub fn cancel(&mut self, id: u64) {
        if self.current.as_ref().is_some_and(|p| p.id == id) {
            self.current = None;
        }
    }

    /// Zahodí cokoliv (odpárování, konec aplikace).
    pub fn clear(&mut self) {
        self.current = None;
    }

    /// Vyjme snímek k odeslání. Snímek, který místní ochrana zablokovala, zůstane a nevydá se (fail closed).
    fn take(&mut self, id: u64) -> Result<(Frame, usize), String> {
        match self.current.take() {
            Some(p) if p.id == id => {
                if let Some(why) = &p.protection.blocked {
                    let why = why.clone();
                    self.current = Some(p);
                    return Err(why);
                }
                Ok((p.frame, p.protection.redactions))
            }
            other => {
                self.current = other;
                Err("Snímek už není k dispozici – udělej nový. Nic se neodeslalo.".into())
            }
        }
    }
}

/// Požadavek pro Hub z rozhodnutí v okně: zakrytí vypálená do pixelů, JPEG do limitu.
pub fn prepare(
    mut frame: Frame,
    auto_redactions: usize,
    question: &str,
    covers: &[Cover],
    conversation_id: Option<i64>,
) -> Result<VisionRequest, String> {
    let question = chat::clean_message(question)?;
    if covers.len() > MAX_COVERS {
        return Err(format!("Nejvýš {MAX_COVERS} zakrytí."));
    }
    let redactions = burn(&mut frame, covers);
    Ok(VisionRequest {
        conversation_id,
        question,
        image: encode_for_hub(frame)?,
        guard: Guard {
            rules_version: RULES_VERSION.into(),
            redactions: auto_redactions + redactions,
        },
    })
}

/// Tlačítko Odeslat. Vstup se zkontroluje dřív, než se snímek vyjme (špatná otázka snímek nezahodí); pak se
/// snímek vyjme ze slotu a pošle **jednou**. Chyby česky jako u chatu (ztracená odpověď = „nevím“, ne „neodeslalo“).
pub fn submit(
    slot: &std::sync::Mutex<Slot>,
    id: u64,
    api: &dyn VisionApi,
    question: &str,
    covers: &[Cover],
    conversation_id: Option<i64>,
) -> Result<VisionReply, ChatError> {
    chat::clean_message(question).map_err(ChatError::refused)?;
    if covers.len() > MAX_COVERS {
        return Err(ChatError::refused(format!("Nejvýš {MAX_COVERS} zakrytí.")));
    }
    let (frame, auto) = slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take(id)
        .map_err(ChatError::refused)?;
    let request =
        prepare(frame, auto, question, covers, conversation_id).map_err(ChatError::refused)?;
    api.vision_send(&request)
        .map_err(|e| chat::chat_error(Op::Send, &e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeHub {
        sent: RefCell<Vec<VisionRequest>>,
        fail: Option<ApiError>,
    }

    impl VisionApi for FakeHub {
        fn vision_settings(&self) -> Result<VisionSettings, ApiError> {
            Ok(VisionSettings {
                enabled: true,
                remaining_today: 20,
            })
        }
        fn vision_send(&self, request: &VisionRequest) -> Result<VisionReply, ApiError> {
            self.sent.borrow_mut().push(request.clone());
            if let Some(e) = &self.fail {
                return Err(e.clone());
            }
            Ok(VisionReply {
                ok: true,
                conversation_id: Some(7),
                message_id: Some(9),
                answer: "To je chyba v importu.".into(),
                remaining_today: Some(19),
                suggestion: None,
            })
        }
    }

    fn white(w: u32, h: u32) -> Frame {
        Frame::new(w, h, vec![255; (w * h * 4) as usize]).unwrap()
    }

    fn jpeg_size(raw: &[u8]) -> (u16, u16) {
        // stejně jako Hub (`vision._jpeg_size`): rozměry ze SOFn
        assert_eq!(&raw[..3], &[0xFF, 0xD8, 0xFF]);
        let mut i = 2;
        loop {
            let marker = raw[i + 1];
            let len = u16::from_be_bytes([raw[i + 2], raw[i + 3]]) as usize;
            if (0xC0..=0xCF).contains(&marker) && ![0xC4, 0xC8, 0xCC].contains(&marker) {
                let h = u16::from_be_bytes([raw[i + 5], raw[i + 6]]);
                let w = u16::from_be_bytes([raw[i + 7], raw[i + 8]]);
                return (w, h);
            }
            i += 2 + len;
        }
    }

    #[test]
    fn cancel_or_closing_the_window_sends_nothing() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let shot = slot
            .lock()
            .unwrap()
            .put(white(40, 30), Protection::default());
        // Zrušit (i zavření okna volá totéž) → snímek je pryč
        slot.lock().unwrap().cancel(shot.id);
        assert!(slot.lock().unwrap().shot().is_none());
        assert!(slot.lock().unwrap().preview(shot.id).is_none());
        // ani pozdější Odeslat (třeba zpožděný klik) už nic nepošle
        let err = submit(&slot, shot.id, &hub, "Co to je?", &[], None).unwrap_err();
        assert!(!err.unsure && err.text.contains("Nic se neodeslalo"));
        assert!(hub.sent.borrow().is_empty());
    }

    #[test]
    fn nothing_leaves_without_submit() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let shot = slot
            .lock()
            .unwrap()
            .put(white(40, 30), Protection::default());
        // náhled, rychlé volby a kreslení zakrytí jsou jen místní – žádné volání Hubu
        assert!(slot.lock().unwrap().preview(shot.id).is_some());
        assert!(hub.sent.borrow().is_empty());
        // clear (odpárování / konec) taky nic neposílá
        slot.lock().unwrap().clear();
        assert!(hub.sent.borrow().is_empty());
    }

    #[test]
    fn submit_sends_once_and_drops_the_frame() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let shot = slot
            .lock()
            .unwrap()
            .put(white(40, 30), Protection::default());
        let reply = submit(&slot, shot.id, &hub, "  Co to je? ", &[], Some(3)).unwrap();
        assert_eq!(reply.conversation_id, Some(7));
        assert!(slot.lock().unwrap().shot().is_none(), "buffer zahozen");
        // dvojklik: druhé odeslání nic nepošle
        assert!(submit(&slot, shot.id, &hub, "Co to je?", &[], Some(3)).is_err());
        let sent = hub.sent.borrow();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].question, "Co to je?");
        assert_eq!(sent[0].conversation_id, Some(3));
        assert_eq!(sent[0].guard.rules_version, RULES_VERSION);
    }

    #[test]
    fn bad_question_keeps_the_frame_and_sends_nothing() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let shot = slot
            .lock()
            .unwrap()
            .put(white(40, 30), Protection::default());
        assert!(submit(&slot, shot.id, &hub, "   ", &[], None).is_err());
        let many = vec![
            Cover {
                x: 0.0,
                y: 0.0,
                w: 0.1,
                h: 0.1
            };
            MAX_COVERS + 1
        ];
        assert!(submit(&slot, shot.id, &hub, "Co?", &many, None).is_err());
        assert!(hub.sent.borrow().is_empty());
        assert_eq!(slot.lock().unwrap().shot().map(|s| s.id), Some(shot.id));
    }

    #[test]
    fn ocr_failure_means_nothing_can_be_sent() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let blocked = Protection {
            blocked: Some("OCR chybí.".into()),
            ..Protection::default()
        };
        let shot = slot.lock().unwrap().put(white(40, 30), blocked);
        assert_eq!(shot.blocked.as_deref(), Some("OCR chybí."));
        let e = submit(&slot, shot.id, &hub, "Co to je?", &[], None).unwrap_err();
        assert!(!e.unsure && e.text.contains("OCR"));
        assert!(hub.sent.borrow().is_empty());
        // náhled zůstane (uživatel vidí proč), ale odeslat nejde ani opakovaně
        assert!(slot.lock().unwrap().preview(shot.id).is_some());
        assert!(submit(&slot, shot.id, &hub, "Co to je?", &[], None).is_err());
        assert!(hub.sent.borrow().is_empty());
    }

    #[test]
    fn guard_counts_automatic_and_manual_covers() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let auto = Protection {
            redactions: 2,
            notes: vec!["e-mail (2)".into()],
            blocked: None,
        };
        let shot = slot.lock().unwrap().put(white(40, 30), auto);
        assert_eq!((shot.auto_redactions, shot.notes.len()), (2, 1));
        let cover = Cover {
            x: 0.1,
            y: 0.1,
            w: 0.2,
            h: 0.2,
        };
        submit(&slot, shot.id, &hub, "Co?", &[cover], None).unwrap();
        let sent = hub.sent.borrow();
        assert_eq!(sent[0].guard.redactions, 3);
        assert_eq!(sent[0].guard.rules_version, guard::RULES_VERSION);
    }

    #[test]
    fn newer_shot_replaces_older_one() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let old = slot
            .lock()
            .unwrap()
            .put(white(40, 30), Protection::default());
        let new = slot
            .lock()
            .unwrap()
            .put(white(20, 10), Protection::default());
        assert_ne!(old.id, new.id);
        // staré okno nemůže poslat ani zrušit novější snímek
        slot.lock().unwrap().cancel(old.id);
        assert!(submit(&slot, old.id, &hub, "Co?", &[], None).is_err());
        assert!(hub.sent.borrow().is_empty());
        assert_eq!(slot.lock().unwrap().shot(), Some(new));
    }

    #[test]
    fn hub_errors_are_czech_and_lost_reply_is_unsure() {
        let slot = Mutex::new(Slot::default());
        let refused = FakeHub {
            fail: Some(ApiError::Http(
                429,
                "Dnešní limit analýz obrazovky (20) je vyčerpaný. Zítra zase.".into(),
            )),
            ..FakeHub::default()
        };
        let shot = slot.lock().unwrap().put(white(8, 8), Protection::default());
        let e = submit(&slot, shot.id, &refused, "Co?", &[], None).unwrap_err();
        assert!(!e.unsure && e.text.contains("limit"));
        let lost = FakeHub {
            fail: Some(ApiError::Network("timed out".into())),
            ..FakeHub::default()
        };
        let shot = slot.lock().unwrap().put(white(8, 8), Protection::default());
        let e = submit(&slot, shot.id, &lost, "Co?", &[], None).unwrap_err();
        assert!(e.unsure);
        // i po chybě je snímek pryč – nový pokus = nový snímek
        assert!(slot.lock().unwrap().shot().is_none());
    }

    #[test]
    fn sent_image_has_the_cover_burned_in() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let shot = slot
            .lock()
            .unwrap()
            .put(white(64, 64), Protection::default());
        let cover = Cover {
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
        };
        submit(&slot, shot.id, &hub, "Co?", &[cover], None).unwrap();
        let sent = hub.sent.borrow();
        assert_eq!(sent[0].guard.redactions, 1);
        let raw =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &sent[0].image)
                .unwrap();
        assert_eq!(jpeg_size(&raw), (64, 64));
        // zakrytí je přímo v pixelech (žádná vrstva): obrázek se liší od nezakrytého snímku
        let reference = encode_jpeg(&white(64, 64), 80).unwrap();
        assert_ne!(raw, reference);
    }

    #[test]
    fn large_shots_are_scaled_to_hub_limits() {
        let slot = Mutex::new(Slot::default());
        let shot = slot
            .lock()
            .unwrap()
            .put(white(3000, 1000), Protection::default());
        assert_eq!((shot.width, shot.height), (MAX_SIDE, 523));
        let tall = downscale(white(100, 4000), MAX_SIDE);
        assert_eq!((tall.width, tall.height), (39, MAX_SIDE));
        let small = downscale(white(10, 10), MAX_SIDE);
        assert_eq!((small.width, small.height), (10, 10));
        // i „šum“ (nejhůř komprimovatelný obrázek) se vejde do limitu Hubu
        let mut seed = 7u32;
        let noise: Vec<u8> = (0..MAX_SIDE * MAX_SIDE * 4)
            .map(|_| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                (seed >> 16) as u8
            })
            .collect();
        let b64 = encode_for_hub(Frame::new(MAX_SIDE, MAX_SIDE, noise).unwrap()).unwrap();
        assert!(b64.len() <= MAX_IMAGE_B64);
    }

    #[test]
    fn offered_only_when_enabled_in_hub() {
        let on = VisionSettings {
            enabled: true,
            remaining_today: 5,
        };
        assert!(offered(Some(&on)));
        // Hub nedostupný / nezjištěno = nenabízet
        assert!(!offered(None));
        assert!(!offered(Some(&VisionSettings::default())));
    }

    #[test]
    fn debug_output_never_contains_image_data() {
        let req = VisionRequest {
            conversation_id: None,
            question: "tajná otázka".into(),
            image: "QUJD".repeat(10),
            guard: Guard {
                rules_version: RULES_VERSION.into(),
                redactions: 0,
            },
        };
        let s = format!("{req:?} {:?}", white(2, 2));
        assert!(!s.contains("QUJD") && !s.contains("tajná") && !s.contains("255"));
    }

    #[test]
    fn hub_payloads_parse() {
        let s: VisionSettings = serde_json::from_str(
            r#"{"enabled":true,"remaining_today":3,"limits":{"max_side":1568}}"#,
        )
        .unwrap();
        assert!(s.enabled);
        let r: VisionReply = serde_json::from_str(
            r#"{"ok":true,"conversation_id":4,"message_id":9,"answer":"Ahoj","remaining_today":2}"#,
        )
        .unwrap();
        assert_eq!(r.remaining_today, Some(2));
        assert!(r.suggestion.is_none());
    }

    #[test]
    fn reply_with_deadline_suggestion_parses() {
        let r: VisionReply = serde_json::from_str(
            r#"{"ok":true,"conversation_id":4,"answer":"Úkol do pátku.","suggestion":{"title":"Odevzdat úkol","due":"2027-01-15T12:00","due_label":"pá 15. 1. 2027 12:00","message":"Vytvoř připomínku „Odevzdat úkol“ na pá 15. 1. 2027 12:00."}}"#,
        )
        .unwrap();
        let s = r.suggestion.expect("návrh");
        assert_eq!(s.title, "Odevzdat úkol");
        assert!(s.message.starts_with("Vytvoř připomínku"));
        // návrh nese jen text pro chat – žádné ID akce, nic se nezapisuje
        let back = serde_json::to_value(&s).unwrap();
        assert_eq!(back.as_object().unwrap().len(), 4);
    }
}
