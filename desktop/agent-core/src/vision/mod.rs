//! MRK-209 (Vision 3): „Ukázat Jarvisovi…“ – snímek aktivního okna, náhled se zakrytím a odeslání do Hubu.
//! Návrh: `docs/vision-spike.md` kap. 1–2.
//!
//! Pravidla (hlídají testy níže):
//! - Snímek vzniká jen akcí uživatele (menu draka / lišta). Žádný časovač ani příkaz z Hubu.
//! - Snímek drží jen paměť agenta (`Slot`). Nic se nezapisuje na disk. Zrušení, zavření okna i odeslání ho zahodí.
//! - **Bez `submit` (tlačítko Odeslat) nejde do Hubu nic.** `submit` snímek ze slotu vyjme, takže ho nejde poslat
//!   dvakrát, a starší snímek (nahrazený novějším) už poslat nejde vůbec.
//! - Zakrytí se vypálí do pixelů (černá) ještě před kódováním JPEG – v odeslaném obrázku žádná vrstva není.
//! - Dokud není místní ochrana citlivého obsahu (Vision 4, MRK-210), je funkce vypnutá (`LOCAL_GUARD_READY`).

use serde::{Deserialize, Serialize};

use crate::chat::{self, ChatError, Op};
use crate::client::ApiError;

/// Místní ochrana citlivého obsahu (zakázaná okna, OCR – MRK-210). Do té doby agent položku nenabízí.
pub const LOCAL_GUARD_READY: bool = false;
/// Verze pravidel ochrany pro hlavičku `guard` (Hub ji zapíše do Aktivity). Zatím jen ruční zakrytí.
pub const RULES_VERSION: &str = "manual-1";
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

mod image;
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
}

pub trait VisionApi {
    fn vision_settings(&self) -> Result<VisionSettings, ApiError>;
    fn vision_send(&self, request: &VisionRequest) -> Result<VisionReply, ApiError>;
}

/// Smí agent nabídnout „Ukázat Jarvisovi…“? Jen se zapnutou funkcí v Hubu a s hotovou místní ochranou.
pub fn offered(hub: Option<&VisionSettings>) -> bool {
    LOCAL_GUARD_READY && hub.is_some_and(|s| s.enabled)
}

// ---------- snímek čekající na rozhodnutí uživatele ----------

/// Jediný snímek čekající v okně náhledu. Nový snímek starý nahradí (a zahodí).
#[derive(Debug, Default)]
pub struct Slot {
    current: Option<(u64, Frame)>,
    next_id: u64,
}

/// Co okno náhledu potřebuje vědět o čekajícím snímku.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Shot {
    pub id: u64,
    pub width: u32,
    pub height: u32,
}

impl Slot {
    /// Uloží nový snímek (zmenšený pro Hub) a vrátí jeho id. Předchozí snímek se zahodí.
    pub fn put(&mut self, frame: Frame) -> Shot {
        self.next_id += 1;
        let frame = downscale(frame, MAX_SIDE);
        let shot = Shot {
            id: self.next_id,
            width: frame.width,
            height: frame.height,
        };
        self.current = Some((self.next_id, frame));
        shot
    }

    pub fn shot(&self) -> Option<Shot> {
        self.current.as_ref().map(|(id, f)| Shot {
            id: *id,
            width: f.width,
            height: f.height,
        })
    }

    /// Náhled pro okno (JPEG, zůstává v PC). None = snímek už neexistuje.
    pub fn preview(&self, id: u64) -> Option<Vec<u8>> {
        let (cur, frame) = self.current.as_ref()?;
        if *cur != id {
            return None;
        }
        encode_jpeg(frame, PREVIEW_QUALITY).ok()
    }

    /// Zrušit / zavřít okno: snímek se zahodí. Jiný (novější) snímek zůstane.
    pub fn cancel(&mut self, id: u64) {
        if self.current.as_ref().is_some_and(|(cur, _)| *cur == id) {
            self.current = None;
        }
    }

    /// Zahodí cokoliv (odpárování, konec aplikace).
    pub fn clear(&mut self) {
        self.current = None;
    }

    fn take(&mut self, id: u64) -> Option<Frame> {
        match self.current.take() {
            Some((cur, frame)) if cur == id => Some(frame),
            other => {
                self.current = other;
                None
            }
        }
    }
}

/// Požadavek pro Hub z rozhodnutí v okně: zakrytí vypálená do pixelů, JPEG do limitu.
pub fn prepare(
    mut frame: Frame,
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
            redactions,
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
    let frame = slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take(id)
        .ok_or_else(|| {
            ChatError::refused("Snímek už není k dispozici – udělej nový. Nic se neodeslalo.")
        })?;
    let request = prepare(frame, question, covers, conversation_id).map_err(ChatError::refused)?;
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
        let shot = slot.lock().unwrap().put(white(40, 30));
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
        let shot = slot.lock().unwrap().put(white(40, 30));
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
        let shot = slot.lock().unwrap().put(white(40, 30));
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
        let shot = slot.lock().unwrap().put(white(40, 30));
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
    fn newer_shot_replaces_older_one() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let old = slot.lock().unwrap().put(white(40, 30));
        let new = slot.lock().unwrap().put(white(20, 10));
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
        let shot = slot.lock().unwrap().put(white(8, 8));
        let e = submit(&slot, shot.id, &refused, "Co?", &[], None).unwrap_err();
        assert!(!e.unsure && e.text.contains("limit"));
        let lost = FakeHub {
            fail: Some(ApiError::Network("timed out".into())),
            ..FakeHub::default()
        };
        let shot = slot.lock().unwrap().put(white(8, 8));
        let e = submit(&slot, shot.id, &lost, "Co?", &[], None).unwrap_err();
        assert!(e.unsure);
        // i po chybě je snímek pryč – nový pokus = nový snímek
        assert!(slot.lock().unwrap().shot().is_none());
    }

    #[test]
    fn sent_image_has_the_cover_burned_in() {
        let hub = FakeHub::default();
        let slot = Mutex::new(Slot::default());
        let shot = slot.lock().unwrap().put(white(64, 64));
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
        let shot = slot.lock().unwrap().put(white(3000, 1000));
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
    fn feature_stays_off_until_local_guard_exists() {
        let on = VisionSettings {
            enabled: true,
            remaining_today: 5,
        };
        // MRK-209: do Vision 4 (MRK-210) se položka nenabízí ani se zapnutým Hubem
        assert!(!offered(Some(&on)));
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
    }
}
