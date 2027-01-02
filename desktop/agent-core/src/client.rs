//! HTTP klient pro Hub. Trait `HubApi` odděluje síť od logiky agenta (testy používají falešný Hub).

use std::time::Duration;

use crate::protocol::{
    Command, CommandResult, CommandsResponse, Greeting, Heartbeat, PairRequest, PairResponse,
};

#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    /// Token neplatí (zařízení odvoláno) nebo neplatný párovací kód.
    Unauthorized(String),
    /// Hub odpověděl chybou (4xx/5xx) – `detail` z odpovědi.
    Http(u16, String),
    /// Síť / Hub nedostupný.
    Network(String),
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Unauthorized(m) => write!(f, "{m}"),
            ApiError::Http(code, m) => write!(f, "Hub vrátil {code}: {m}"),
            ApiError::Network(m) => write!(f, "Hub není dostupný: {m}"),
        }
    }
}

/// Výsledek nahrání replaye (MRK-158).
#[derive(Debug, Clone, PartialEq)]
pub enum UploadOutcome {
    Uploaded,
    /// stejný obsah už v knihovně je (409 duplicate) – hotovo
    Duplicate,
    /// Hub soubor odmítl (není to replay, moc velký…) – znovu se nezkouší
    Rejected(String),
    /// modul World of Tanks je v Hubu vypnutý – zkusí se později
    ModuleOff,
}

/// Nahrání replaye z PC (oddělené od `HubApi`, ať testy smyčky nepotřebují upload).
pub trait ReplayUploader {
    fn upload_replay(&self, filename: &str, data: &[u8]) -> Result<UploadOutcome, ApiError>;
}

/// MRK-163: ranní pozdrav pro bublinu postavičky (oddělené od `HubApi`, ať testy smyčky nic nového nepotřebují).
pub trait GreetingApi {
    fn greeting(&self) -> Result<Greeting, ApiError>;
}

pub trait HubApi {
    fn heartbeat(&self, body: &Heartbeat) -> Result<(), ApiError>;
    fn poll(&self, wait_seconds: u32) -> Result<Vec<Command>, ApiError>;
    fn report(&self, command_id: i64, result: &CommandResult) -> Result<(), ApiError>;
}

/// Adresa Hubu: jen https (Tailscale), http pouze pro localhost při vývoji. Vrací normalizovanou adresu bez `/`.
pub fn normalize_hub_url(raw: &str) -> Result<String, String> {
    let url = raw.trim().trim_end_matches('/').to_string();
    let lower = url.to_ascii_lowercase();
    let local = ["http://localhost", "http://127.0.0.1"].iter().any(|p| {
        lower == *p || lower.starts_with(&format!("{p}:")) || lower.starts_with(&format!("{p}/"))
    });
    if !(lower.starts_with("https://") || local) {
        return Err(
            "Adresa Hubu musí začínat https:// (stejná jako adresa API v prohlížeči).".into(),
        );
    }
    if url.len() < 12 || url.contains(char::is_whitespace) || url.contains('?') || url.contains('#')
    {
        return Err("Neplatná adresa Hubu.".into());
    }
    Ok(url)
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        // long-poll čeká až 25 s na straně Hubu
        .timeout_read(Duration::from_secs(45))
        .timeout_write(Duration::from_secs(15))
        .build()
}

/// MRK-204: odpověď Jarvise (AI s nástroji) a provedení potvrzené akce může trvat déle.
fn chat_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(120))
        .timeout_write(Duration::from_secs(15))
        .build()
}

fn detail(resp: ureq::Response) -> String {
    let text = resp.into_string().unwrap_or_default();
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| {
            let d = v.get("detail")?;
            // MRK-209: `/device/agent/vision` vrací detail jako {"error", "message"}
            d.as_str()
                .or_else(|| d.get("message").and_then(|m| m.as_str()))
                .map(str::to_string)
        })
        .unwrap_or_else(|| text.chars().take(200).collect())
}

fn map_err(err: ureq::Error) -> ApiError {
    match err {
        ureq::Error::Status(401, resp) => ApiError::Unauthorized(detail(resp)),
        ureq::Error::Status(code, resp) => ApiError::Http(code, detail(resp)),
        ureq::Error::Transport(t) => ApiError::Network(t.kind().to_string()),
    }
}

/// Spárování (bez tokenu) – vrací token zařízení, který se uloží do Správce pověření Windows.
pub fn pair(hub_url: &str, body: &PairRequest) -> Result<PairResponse, ApiError> {
    let url = format!("{hub_url}/device/agent/pair");
    let resp = agent().post(&url).send_json(body).map_err(map_err)?;
    resp.into_json::<PairResponse>()
        .map_err(|e| ApiError::Network(e.to_string()))
}

pub struct HttpHub {
    base: String,
    token: String,
    agent: ureq::Agent,
}

impl HttpHub {
    pub fn new(base: &str, token: &str) -> Self {
        Self {
            base: base.to_string(),
            token: token.to_string(),
            agent: agent(),
        }
    }

    fn auth(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

impl HubApi for HttpHub {
    fn heartbeat(&self, body: &Heartbeat) -> Result<(), ApiError> {
        self.agent
            .post(&format!("{}/device/agent/heartbeat", self.base))
            .set("Authorization", &self.auth())
            .send_json(body)
            .map(|_| ())
            .map_err(map_err)
    }

    fn poll(&self, wait_seconds: u32) -> Result<Vec<Command>, ApiError> {
        let resp = self
            .agent
            .get(&format!("{}/device/agent/commands", self.base))
            .query("wait", &wait_seconds.min(25).to_string())
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?;
        resp.into_json::<CommandsResponse>()
            .map(|r| r.commands)
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn report(&self, command_id: i64, result: &CommandResult) -> Result<(), ApiError> {
        self.agent
            .post(&format!(
                "{}/device/agent/commands/{command_id}/result",
                self.base
            ))
            .set("Authorization", &self.auth())
            .send_json(result)
            .map(|_| ())
            .map_err(map_err)
    }
}

impl crate::personality::PersonalityApi for HttpHub {
    fn personality(&self) -> Result<crate::personality::PersonalityProfile, ApiError> {
        let resp = self
            .agent
            .get(&format!("{}/device/agent/personality", self.base))
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?;
        resp.into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }
}

impl crate::events::EventsApi for HttpHub {
    fn events(&self) -> Result<crate::events::EventsResponse, ApiError> {
        let resp = self
            .agent
            .get(&format!("{}/device/agent/events", self.base))
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?;
        resp.into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }
}

/// MRK-203: „Hotovo“ / „Odložit“ z bubliny – Hub provede akci přes své služby (audit) a vrátí krátký text.
impl crate::events::ActApi for HttpHub {
    fn act(&self, reference: &str, action: &str, option: Option<&str>) -> Result<String, ApiError> {
        let resp = self
            .agent
            .post(&format!("{}/device/agent/events/act", self.base))
            .set("Authorization", &self.auth())
            .send_json(serde_json::json!({"ref": reference, "action": action, "option": option}))
            .map_err(map_err)?;
        let v: serde_json::Value = resp
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))?;
        Ok(v.get("text")
            .and_then(|t| t.as_str())
            .unwrap_or_default()
            .to_string())
    }
}

/// MRK-204: chat Hubu z draka. Odpověď AI může trvat déle než běžné dotazy agenta → vlastní delší čtení.
impl crate::chat::ChatApi for HttpHub {
    fn chat_view(&self, conversation_id: Option<i64>) -> Result<crate::chat::ChatView, ApiError> {
        let mut req = self
            .agent
            .get(&format!("{}/device/agent/chat", self.base))
            .set("Authorization", &self.auth());
        if let Some(id) = conversation_id {
            req = req.query("conversation_id", &id.to_string());
        }
        req.call()
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn chat_new(&self) -> Result<crate::chat::ChatView, ApiError> {
        self.agent
            .post(&format!("{}/device/agent/chat/new", self.base))
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn chat_send(
        &self,
        conversation_id: Option<i64>,
        message: &str,
    ) -> Result<crate::chat::ChatReply, ApiError> {
        chat_agent()
            .post(&format!("{}/device/agent/chat", self.base))
            .set("Authorization", &self.auth())
            .send_json(serde_json::json!({"conversation_id": conversation_id, "message": message}))
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn chat_confirm(&self, action_id: &str) -> Result<crate::chat::ActionResult, ApiError> {
        chat_agent()
            .post(&format!("{}/device/agent/chat/confirm", self.base))
            .set("Authorization", &self.auth())
            .send_json(serde_json::json!({"action_id": action_id}))
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn chat_reject(&self, action_id: &str) -> Result<crate::chat::ActionResult, ApiError> {
        self.agent
            .post(&format!("{}/device/agent/chat/reject", self.base))
            .set("Authorization", &self.auth())
            .send_json(serde_json::json!({"action_id": action_id}))
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }
}

/// MRK-209: snímek obrazovky pro Jarvise. Odpověď vision modelu může trvat (Hub má timeout 30 s + 1 retry).
impl crate::vision::VisionApi for HttpHub {
    fn vision_settings(&self) -> Result<crate::vision::VisionSettings, ApiError> {
        self.agent
            .get(&format!("{}/device/agent/vision", self.base))
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn vision_send(
        &self,
        request: &crate::vision::VisionRequest,
    ) -> Result<crate::vision::VisionReply, ApiError> {
        chat_agent()
            .post(&format!("{}/device/agent/vision", self.base))
            .set("Authorization", &self.auth())
            .send_json(request)
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }
}

/// MRK-244: časovač směny (MRK-240) z malého okna u draka – stejná služba Hubu jako na webu a v telefonu.
impl crate::minitimer::WorkTimerApi for HttpHub {
    fn work_timer(&self) -> Result<serde_json::Value, ApiError> {
        self.agent
            .get(&format!("{}/device/agent/work-timer", self.base))
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    fn work_timer_command(&self, action: &str) -> Result<serde_json::Value, ApiError> {
        self.agent
            .post(&format!("{}/device/agent/work-timer", self.base))
            .set("Authorization", &self.auth())
            .send_json(serde_json::json!({"action": action}))
            .map_err(map_err)?
            .into_json()
            .map_err(|e| ApiError::Network(e.to_string()))
    }
}

impl GreetingApi for HttpHub {
    fn greeting(&self) -> Result<Greeting, ApiError> {
        let resp = self
            .agent
            .get(&format!("{}/device/agent/greeting", self.base))
            .set("Authorization", &self.auth())
            .call()
            .map_err(map_err)?;
        resp.into_json::<Greeting>()
            .map_err(|e| ApiError::Network(e.to_string()))
    }
}

fn error_code(resp: ureq::Response) -> (String, String) {
    let text = resp.into_string().unwrap_or_default();
    let v = serde_json::from_str::<serde_json::Value>(&text).unwrap_or_default();
    let d = v.get("detail").cloned().unwrap_or_default();
    let code = d
        .get("error")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string();
    let msg = d
        .get("message")
        .and_then(|m| m.as_str())
        .or_else(|| d.as_str())
        .unwrap_or("")
        .to_string();
    (code, msg)
}

impl ReplayUploader for HttpHub {
    fn upload_replay(&self, filename: &str, data: &[u8]) -> Result<UploadOutcome, ApiError> {
        let resp = self
            .agent
            .post(&format!("{}/device/agent/replays", self.base))
            .query("filename", filename)
            .set("Authorization", &self.auth())
            .set("Content-Type", "application/octet-stream")
            .send_bytes(data);
        match resp {
            Ok(_) => Ok(UploadOutcome::Uploaded),
            Err(ureq::Error::Status(401, r)) => Err(ApiError::Unauthorized(detail(r))),
            Err(ureq::Error::Status(409, r)) => match error_code(r) {
                (code, _) if code == "duplicate" => Ok(UploadOutcome::Duplicate),
                (code, _) if code == "module_unavailable" => Ok(UploadOutcome::ModuleOff),
                (_, msg) => Ok(UploadOutcome::Rejected(msg)),
            },
            Err(ureq::Error::Status(code @ (400 | 413 | 422), r)) => {
                let (_, msg) = error_code(r);
                Ok(UploadOutcome::Rejected(if msg.is_empty() {
                    format!("HTTP {code}")
                } else {
                    msg
                }))
            }
            Err(e) => Err(map_err(e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_url_must_be_https_except_localhost() {
        assert_eq!(
            normalize_hub_url(" https://hub.example.ts.net:8443/ ").unwrap(),
            "https://hub.example.ts.net:8443"
        );
        assert!(normalize_hub_url("http://hub.example.ts.net:8443").is_err());
        assert!(normalize_hub_url("http://localhost.evil.com").is_err());
        assert_eq!(
            normalize_hub_url("http://localhost:8000").unwrap(),
            "http://localhost:8000"
        );
        assert_eq!(
            normalize_hub_url("http://127.0.0.1:8000").unwrap(),
            "http://127.0.0.1:8000"
        );
        assert!(normalize_hub_url("https://a b").is_err());
        assert!(normalize_hub_url("https://hub?x=1").is_err());
        assert!(normalize_hub_url("ftp://hub").is_err());
    }
}
