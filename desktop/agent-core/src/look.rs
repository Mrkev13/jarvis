//! MRK-199: vzhled draka nastavitelný uživatelem – klidová barva reaktoru (a očí). Výrazy úspěch / pozor / chyba
//! mají vlastní barvy a volba je nemění. Seznam musí sedět s `REACTOR_COLORS` v `ui/dragon-behavior.js`.

/// Povolené barvy reaktoru; první je výchozí tyrkysová.
pub const REACTOR_COLORS: [&str; 7] = ["cyan", "blue", "violet", "green", "amber", "red", "white"];

pub fn default_reactor() -> String {
    REACTOR_COLORS[0].into()
}

/// Známá barva projde, cokoli jiného (ruční úprava configu, starší verze) se vrátí na výchozí.
pub fn normalize_reactor(name: &str) -> String {
    let n = name.trim().to_ascii_lowercase();
    if REACTOR_COLORS.contains(&n.as_str()) {
        n
    } else {
        default_reactor()
    }
}

/// Pro příkaz z nastavení: neznámá barva je chyba (uložené nastavení se nezmění).
pub fn validate_reactor(name: &str) -> Result<String, String> {
    let n = name.trim().to_ascii_lowercase();
    if REACTOR_COLORS.contains(&n.as_str()) {
        Ok(n)
    } else {
        Err("Neznámá barva reaktoru.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_reactor_falls_back_to_cyan_and_is_rejected_from_settings() {
        assert_eq!(normalize_reactor(" Violet "), "violet");
        assert_eq!(normalize_reactor("#ff00ff"), "cyan");
        assert_eq!(normalize_reactor(""), "cyan");
        assert_eq!(validate_reactor("amber").unwrap(), "amber");
        assert!(validate_reactor("pink").is_err());
    }

    #[test]
    fn old_config_without_reactor_loads_with_default() {
        let cfg: crate::config::AgentConfig =
            serde_json::from_str("{\"hub_url\":\"http://x\"}").unwrap();
        assert_eq!(cfg.mascot_reactor, "cyan");
        let cfg: crate::config::AgentConfig =
            serde_json::from_str("{\"hub_url\":\"http://x\",\"mascot_reactor\":\"bogus\"}")
                .unwrap();
        assert_eq!(cfg.mascot_reactor, "cyan");
    }
}
