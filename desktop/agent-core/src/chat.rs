//! MRK-204: chat s Jarvisem z draka. Agent nemá žádnou AI logiku – jen volá chat Hubu
//! (`/device/agent/chat*`), který používá stejné konverzace, paměť a osobnost jako chat v Hubu. Návrh změny
//! přijde jako karta (titulek + pár řádků náhledu) a zapíše se až po potvrzení v Hubu (`/chat/confirm`).

use serde::{Deserialize, Serialize};

use crate::client::ApiError;

/// Nejdelší zpráva (stejně jako Hub).
pub const MAX_MESSAGE: usize = 2000;
/// Jak dlouho po odpovědi se drak raduje (s).
pub const REPLY_JOY_SECONDS: u64 = 4;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ChatMessage {
    #[serde(default)]
    pub id: Option<i64>,
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
pub struct ChatView {
    pub conversation_id: Option<i64>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
}

/// Návrh změny čekající na potvrzení.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ActionCard {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ChatReply {
    /// false = chyba AI (limit, výpadek) – `answer` pak nese vysvětlení pro uživatele
    pub ok: bool,
    pub conversation_id: Option<i64>,
    #[serde(default)]
    pub answer: String,
    #[serde(default)]
    pub message_id: Option<i64>,
    #[serde(default)]
    pub actions: Vec<ActionCard>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ActionResult {
    pub ok: bool,
    #[serde(default)]
    pub text: String,
}

/// Chat Hubu (oddělené od ostatních API, ať testy smyček nic nového nepotřebují).
pub trait ChatApi {
    fn chat_view(&self, conversation_id: Option<i64>) -> Result<ChatView, ApiError>;
    fn chat_new(&self) -> Result<ChatView, ApiError>;
    fn chat_send(&self, conversation_id: Option<i64>, message: &str)
        -> Result<ChatReply, ApiError>;
    fn chat_confirm(&self, action_id: &str) -> Result<ActionResult, ApiError>;
    fn chat_reject(&self, action_id: &str) -> Result<ActionResult, ApiError>;
}

/// Zpráva k odeslání: oříznutá, neprázdná a ne delší než `MAX_MESSAGE` znaků.
pub fn clean_message(text: &str) -> Result<String, String> {
    let t = text.trim();
    if t.is_empty() {
        return Err("Napiš zprávu.".into());
    }
    if t.chars().count() > MAX_MESSAGE {
        return Err(format!("Zpráva je delší než {MAX_MESSAGE} znaků."));
    }
    Ok(t.to_string())
}

/// Co okno chatu po Hubu chtělo – podle toho se liší, co znamená ztracená odpověď.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op {
    Load,
    New,
    Send,
    Confirm,
    Reject,
}

/// Chyba pro okno chatu. `unsure` = Hub mohl zápis provést, jen se nedozvěděl výsledek (timeout, ztracená nebo
/// nečitelná odpověď, 5xx – `main.chat` uloží zprávu ještě před voláním AI). Okno pak nic netvrdí a ověří
/// stav z historie; „neodeslalo se“ smí říct jen u jistého odmítnutí (401, 4xx, nespárováno, prázdná zpráva).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ChatError {
    pub text: String,
    pub unsure: bool,
}

impl ChatError {
    /// Jisté odmítnutí ještě před zápisem.
    pub fn refused(text: impl Into<String>) -> Self {
        ChatError {
            text: text.into(),
            unsure: false,
        }
    }
}

/// Chyba Hubu česky pro okno chatu podle operace (syrová odpověď se nikdy neukáže).
pub fn chat_error(op: Op, err: &ApiError) -> ChatError {
    match err {
        ApiError::Unauthorized(_) => ChatError::refused("Hub tohle PC odmítl – spáruj ho znovu."),
        ApiError::Http(code, detail)
            if (400..500).contains(code) && !detail.is_empty() && !detail.starts_with('{') =>
        {
            ChatError::refused(detail.clone())
        }
        ApiError::Http(code, _) if (400..500).contains(code) => {
            ChatError::refused("Hub to odmítl – nic se nezměnilo.")
        }
        ApiError::Network(_) | ApiError::Http(..) => match op {
            Op::Load => ChatError::refused("Hub teď nejde – zkus to za chvíli."),
            Op::New => ChatError {
                text: "Hub neodpověděl – nevím, jestli nový chat vznikl.".into(),
                unsure: true,
            },
            Op::Send => ChatError {
                text: "Hub neodpověděl – nevím, jestli zpráva dorazila.".into(),
                unsure: true,
            },
            Op::Confirm => ChatError {
                text: "Hub neodpověděl – nevím, jestli se změna provedla. Než to zkusíš znovu, podívej se do Hubu (Aktivita).".into(),
                unsure: true,
            },
            Op::Reject => ChatError {
                text: "Hub neodpověděl – nevím, jestli se návrh zrušil. Stav uvidíš v Hubu.".into(),
                unsure: true,
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_is_trimmed_and_bounded() {
        assert_eq!(clean_message("  ahoj \n").unwrap(), "ahoj");
        assert!(clean_message("   ").is_err());
        assert!(
            clean_message(&"ž".repeat(MAX_MESSAGE)).is_ok(),
            "počítají se znaky, ne bajty"
        );
        assert!(clean_message(&"x".repeat(MAX_MESSAGE + 1)).is_err());
    }

    #[test]
    fn errors_never_leak_raw_responses() {
        assert_eq!(
            chat_error(
                Op::Load,
                &ApiError::Http(404, "Konverzace už neexistuje.".into())
            )
            .text,
            "Konverzace už neexistuje."
        );
        assert!(
            !chat_error(Op::Send, &ApiError::Http(500, "Traceback".into()))
                .text
                .contains("Traceback")
        );
        assert!(
            !chat_error(Op::Send, &ApiError::Http(422, "{\"detail\":[]}".into()))
                .text
                .contains('{')
        );
    }

    #[test]
    fn lost_reply_after_write_is_never_reported_as_not_sent() {
        // Codex review #220: timeout / ztracená odpověď po uložení zprávy nebo provedení změny
        for op in [Op::Send, Op::Confirm, Op::Reject, Op::New] {
            for err in [
                ApiError::Network("timed out reading response".into()),
                ApiError::Http(502, "Bad Gateway".into()),
            ] {
                let e = chat_error(op, &err);
                assert!(e.unsure, "{op:?} {err:?}");
                assert!(
                    !e.text.contains("neodeslal") && !e.text.contains("nezměnilo"),
                    "{}",
                    e.text
                );
            }
        }
        assert!(
            !chat_error(Op::Load, &ApiError::Network("dns".into())).unsure,
            "čtení nic nezapisuje"
        );
        // jisté odmítnutí před zápisem smí říct, že se nic nestalo
        assert!(!chat_error(Op::Send, &ApiError::Unauthorized("x".into())).unsure);
        assert!(
            !chat_error(
                Op::Confirm,
                &ApiError::Http(409, "Návrh už neplatí.".into())
            )
            .unsure
        );
        assert!(chat_error(Op::Confirm, &ApiError::Http(400, "{}".into()))
            .text
            .contains("nic se nezměnilo"));
    }

    #[test]
    fn hub_payloads_parse() {
        let reply: ChatReply = serde_json::from_str(
            r#"{"ok":true,"conversation_id":4,"answer":"Ahoj","message_id":9,
                "actions":[{"id":"7","title":"Nová připomínka","lines":["Zavolat: Kdy → zítra"],"expires_at":null}]}"#,
        )
        .unwrap();
        assert_eq!(reply.actions[0].lines.len(), 1);
        let view: ChatView =
            serde_json::from_str(r#"{"conversation_id":null,"title":null,"messages":[]}"#).unwrap();
        assert_eq!(view, ChatView::default());
        let err: ChatReply =
            serde_json::from_str(r#"{"ok":false,"conversation_id":4,"answer":"⚠️ limit"}"#)
                .unwrap();
        assert!(!err.ok && err.actions.is_empty());
    }
}
