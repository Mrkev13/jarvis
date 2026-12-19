//! MRK-188: globální klávesové zkratky draka – „zpět na bidýlko“ a nouzové skrytí. Fungují bez otevřeného okna
//! i Hubu. Tady jen kontrola a jednotný zápis (registraci dělá aplikace přes tauri-plugin-global-shortcut).
//!
//! Zápis: modifikátory a jedna klávesa spojené `+`, např. `Ctrl+Alt+Shift+H`. Povinný aspoň jeden z Ctrl / Alt /
//! Win (samotný Shift + písmeno by bral běžné psaní). Klávesa: písmeno, číslice nebo F1–F24. Prázdné = vypnuto.

pub const DEFAULT_HOME: &str = "Ctrl+Alt+Shift+H";
pub const DEFAULT_HIDE: &str = "Ctrl+Alt+Shift+J";

/// Zkratka v jednotném zápisu (pořadí Ctrl, Alt, Shift, Super; klávesa velkým písmenem), nebo česká chyba.
/// `Ok(None)` = prázdné, zkratka vypnutá.
pub fn normalize(raw: &str) -> Result<Option<String>, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let (mut ctrl, mut alt, mut shift, mut win) = (false, false, false, false);
    let mut key: Option<String> = None;
    for part in raw.split('+').map(str::trim) {
        let up = part.to_ascii_uppercase();
        match up.as_str() {
            "CTRL" | "CONTROL" => ctrl = true,
            "ALT" => alt = true,
            "SHIFT" => shift = true,
            "WIN" | "SUPER" | "META" => win = true,
            "" => return Err(format!("Zkratka „{raw}“ má prázdnou část.")),
            k => {
                if key.is_some() {
                    return Err(format!(
                        "Zkratka „{raw}“ má víc kláves – povolená je jedna."
                    ));
                }
                if !valid_key(k) {
                    return Err(format!(
                        "Klávesa „{part}“ nejde použít. Použij písmeno, číslici nebo F1–F24."
                    ));
                }
                key = Some(k.to_string());
            }
        }
    }
    let Some(key) = key else {
        return Err(format!("Zkratka „{raw}“ nemá klávesu."));
    };
    if !(ctrl || alt || win) {
        return Err(format!(
            "Zkratka „{raw}“ potřebuje Ctrl, Alt nebo Win, aby nekolidovala s psaním."
        ));
    }
    let mut out = Vec::new();
    for (on, name) in [
        (ctrl, "Ctrl"),
        (alt, "Alt"),
        (shift, "Shift"),
        (win, "Super"),
    ] {
        if on {
            out.push(name.to_string());
        }
    }
    out.push(key);
    Ok(Some(out.join("+")))
}

fn valid_key(k: &str) -> bool {
    let b = k.as_bytes();
    if b.len() == 1 {
        return b[0].is_ascii_uppercase() || b[0].is_ascii_digit();
    }
    k.strip_prefix('F')
        .and_then(|n| n.parse::<u8>().ok())
        .is_some_and(|n| (1..=24).contains(&n))
}

/// Obě zkratky z nastavení zkontroluje a ověří, že nejsou stejné. Vrací (zpět, skrýt).
pub fn validate_pair(home: &str, hide: &str) -> Result<(Option<String>, Option<String>), String> {
    let home = normalize(home)?;
    let hide = normalize(hide)?;
    if home.is_some() && home == hide {
        return Err("Zkratky pro návrat a skrytí nesmí být stejné.".into());
    }
    Ok((home, hide))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid_and_distinct() {
        assert_eq!(
            validate_pair(DEFAULT_HOME, DEFAULT_HIDE).unwrap(),
            (Some(DEFAULT_HOME.into()), Some(DEFAULT_HIDE.into()))
        );
    }

    #[test]
    fn normalizes_order_case_and_aliases() {
        assert_eq!(
            normalize(" shift + ctrl+h ").unwrap(),
            Some("Ctrl+Shift+H".into())
        );
        assert_eq!(
            normalize("Win+Alt+f12").unwrap(),
            Some("Alt+Super+F12".into())
        );
        assert_eq!(normalize("Control+7").unwrap(), Some("Ctrl+7".into()));
        assert_eq!(normalize("").unwrap(), None, "prázdné = vypnuto");
    }

    #[test]
    fn rejects_unsafe_or_broken_shortcuts() {
        for bad in [
            "H",
            "Shift+H",
            "Ctrl+",
            "Ctrl+H+J",
            "Ctrl+Space",
            "Ctrl+F25",
            "Ctrl+Alt",
            "Ctrl++H",
        ] {
            assert!(normalize(bad).is_err(), "{bad} měla být zamítnuta");
        }
    }

    #[test]
    fn same_shortcut_for_both_actions_is_a_conflict() {
        assert!(validate_pair("Ctrl+Alt+H", "alt+ctrl+h").is_err());
        assert_eq!(
            validate_pair("", "").unwrap(),
            (None, None),
            "obě vypnuté nejsou konflikt"
        );
    }
}
