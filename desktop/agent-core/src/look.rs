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

/// MRK-205: velikost draka v % základního okna 170 × 250 (logických px). Výchozí o 20 % větší.
pub const SIZE_MIN: u16 = 75;
pub const SIZE_MAX: u16 = 150;
pub fn default_size() -> u16 {
    120
}

pub fn validate_size(percent: u16) -> Result<u16, String> {
    if (SIZE_MIN..=SIZE_MAX).contains(&percent) {
        Ok(percent)
    } else {
        Err(format!("Velikost draka musí být {SIZE_MIN}–{SIZE_MAX} %."))
    }
}

/// Logická velikost okna postavičky pro danou velikost draka (zaokrouhleno na celé px).
pub fn window_size(percent: u16) -> (f64, f64) {
    let k = f64::from(percent.clamp(SIZE_MIN, SIZE_MAX)) / 100.0;
    ((170.0 * k).round(), (250.0 * k).round())
}

/// MRK-205: režim výkonu – `smooth` (30/15/8 snímků za s) nebo `saver` (20/10/6, nižší rozlišení).
pub const POWER_MODES: [&str; 2] = ["smooth", "saver"];
pub fn default_power() -> String {
    "smooth".into()
}

pub fn validate_power(name: &str) -> Result<String, String> {
    let n = name.trim().to_ascii_lowercase();
    if POWER_MODES.contains(&n.as_str()) {
        Ok(n)
    } else {
        Err("Neznámý režim výkonu.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_and_power_settings() {
        assert_eq!(default_size(), 120);
        assert_eq!(validate_size(120), Ok(120));
        assert!(validate_size(74).is_err() && validate_size(151).is_err());
        assert_eq!(window_size(100), (170.0, 250.0));
        assert_eq!(window_size(120), (204.0, 300.0));
        assert_eq!(window_size(500), (255.0, 375.0));
        assert_eq!(validate_power(" Saver "), Ok("saver".into()));
        assert!(validate_power("turbo").is_err());
    }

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
