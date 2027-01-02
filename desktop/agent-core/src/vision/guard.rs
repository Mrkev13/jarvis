//! MRK-210 (Vision 4): místní ochrana citlivého obsahu před odesláním snímku (docs/vision-spike.md kap. 3).
//!
//! - **Zakázaná okna** blokují celý snímek – snímek se vůbec neudělá. Proces, třída a titulek okna se čtou jen
//!   lokálně kvůli tomuhle rozhodnutí; nikam se neposílají ani nelogují (ani v `Debug`).
//! - **Místní OCR** (`Windows.Media.Ocr`, na PC bez sítě) najde citlivý text a jeho místa se automaticky zakryjí
//!   (vypálí do pixelů ještě před náhledem – v okně je nejde sundat).
//! - **Fail closed:** když nejde zjistit, co je to za okno, snímek se neudělá; když OCR chybí nebo selže, náhled se
//!   ukáže, ale Odeslat je vypnuté a `submit` nic nepošle.
//!
//! Detekce je heuristika – proto vedle ní vždy zůstává ruční zakrytí a náhled.

pub use super::sensitive::{find_sensitive, Finding, Kind, OcrLine, OcrWord};
use super::{burn, Cover, Frame};

/// Verze pravidel pro hlavičku `guard` (Hub ji zapíše do Aktivity). Změna vzorů nebo seznamu = nová verze.
pub const RULES_VERSION: &str = "local-1";
/// Nejkratší vlastní vzor zakázaného okna (kratší by blokoval skoro všechno).
pub const MIN_USER_PATTERN: usize = 3;
/// Nejvýš tolik vlastních vzorů.
pub const MAX_USER_PATTERNS: usize = 50;

/// Co je to za okno – jen pro místní rozhodnutí.
#[derive(Clone, PartialEq, Default)]
pub struct WindowInfo {
    /// název spustitelného souboru bez cesty (např. `KeePassXC.exe`)
    pub process: String,
    pub class: String,
    pub title: String,
}

impl std::fmt::Debug for WindowInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WindowInfo(…)")
    }
}

/// Procesy, které se nikdy nefotí (porovnává se začátek názvu bez `.exe`, bez ohledu na velikost písmen).
const BLOCKED_PROCESSES: &[(&str, &str)] = &[
    ("keepass", "správce hesel"),
    ("1password", "správce hesel"),
    ("bitwarden", "správce hesel"),
    ("lastpass", "správce hesel"),
    ("dashlane", "správce hesel"),
    ("nordpass", "správce hesel"),
    ("enpass", "správce hesel"),
    ("roboform", "správce hesel"),
    ("protonpass", "správce hesel"),
    ("proton pass", "správce hesel"),
    ("keeper", "správce hesel"),
    ("credentialuibroker", "přihlašovací dialog Windows"),
    ("consent", "dialog oprávnění Windows"),
    ("logonui", "přihlášení do Windows"),
    ("jarvis-agent", "okno Jarvise"),
    ("jarvis pro pc", "okno Jarvise"),
];

/// Třídy oken (přesně, bez ohledu na velikost písmen).
const BLOCKED_CLASSES: &[(&str, &str)] = &[
    ("credential dialog xaml host", "přihlašovací dialog Windows"),
    ("#32770 credui", "přihlašovací dialog Windows"),
];

/// Části titulku okna (i v prohlížeči). „Finance · Standa Hub“ = stránky `/finance/*` v Hubu (Vision 2).
const BLOCKED_TITLES: &[(&str, &str)] = &[
    ("finance · standa hub", "Finance v Hubu"),
    ("keepass", "správce hesel"),
    ("bitwarden", "správce hesel"),
    ("1password", "správce hesel"),
    ("lastpass", "správce hesel"),
    ("bankovnictví", "bankovnictví"),
    ("internet banking", "bankovnictví"),
    ("internetbanking", "bankovnictví"),
    ("ibanking", "bankovnictví"),
    ("smartbanking", "bankovnictví"),
    ("online banking", "bankovnictví"),
];

/// Vlastní seznam z nastavení: řádky, oříznuté, bez prázdných a krátkých, bez duplicit.
pub fn clean_user_patterns(text: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let p = line.trim();
        if p.is_empty() {
            continue;
        }
        if p.chars().count() < MIN_USER_PATTERN {
            return Err(format!(
                "„{p}“ je moc krátké – aspoň {MIN_USER_PATTERN} znaky."
            ));
        }
        if !out.iter().any(|o| o.eq_ignore_ascii_case(p)) {
            out.push(p.to_string());
        }
    }
    if out.len() > MAX_USER_PATTERNS {
        return Err(format!("Nejvýš {MAX_USER_PATTERNS} položek."));
    }
    Ok(out)
}

/// Má se okno odmítnout? Vrací důvod pro uživatele (bez titulku – jen kategorie). `None` okno = neznámé → odmítnout.
pub fn blocked(info: Option<&WindowInfo>, user: &[String]) -> Option<String> {
    let Some(info) = info else {
        return Some("Nejde zjistit, co je to za okno – snímek se pro jistotu neudělá.".into());
    };
    let process = info.process.to_lowercase();
    let process = process.strip_suffix(".exe").unwrap_or(&process);
    let class = info.class.to_lowercase();
    let title = info.title.to_lowercase();
    let why = BLOCKED_PROCESSES
        .iter()
        .find(|(p, _)| process.starts_with(p))
        .or_else(|| BLOCKED_CLASSES.iter().find(|(c, _)| class == *c))
        .or_else(|| BLOCKED_TITLES.iter().find(|(t, _)| title.contains(t)))
        .map(|(_, why)| why.to_string())
        .or_else(|| {
            user.iter()
                .map(|u| u.to_lowercase())
                .any(|u| {
                    u.len() >= MIN_USER_PATTERN && (process.contains(&u) || title.contains(&u))
                })
                .then(|| "tvůj seznam zakázaných oken".to_string())
        })?;
    Some(format!(
        "Tohle okno Jarvis nefotí ({why}). Seznam je v Nastavení → Ukázat Jarvisovi."
    ))
}

// ---------- celý průchod ----------

/// Výsledek místní ochrany pro jeden snímek.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Protection {
    /// kolik míst se automaticky zakrylo
    pub redactions: usize,
    /// co se zakrylo (pro náhled: „e-mail (2)“), bez obsahu
    pub notes: Vec<String>,
    /// Fail closed: proč nejde snímek odeslat (OCR chybí / selhalo). `Some` = Odeslat vypnuté.
    pub blocked: Option<String>,
}

/// Automaticky zakryje nalezená místa (do pixelů) a shrne, co zakryl. OCR, které selže, zablokuje odeslání.
pub fn protect(frame: &mut Frame, ocr: Result<Vec<OcrLine>, String>) -> Protection {
    let lines = match ocr {
        Ok(lines) => lines,
        Err(why) => {
            return Protection {
                blocked: Some(format!(
                    "Místní kontrola textu (OCR) nejde provést: {why} Bez ní se snímek neodešle."
                )),
                ..Protection::default()
            }
        }
    };
    let findings = find_sensitive(&lines);
    let (fw, fh) = (frame.width as f64, frame.height as f64);
    let covers: Vec<Cover> = findings
        .iter()
        .map(|f| Cover {
            x: f64::from(f.x) / fw,
            y: f64::from(f.y) / fh,
            w: f64::from(f.w) / fw,
            h: f64::from(f.h) / fh,
        })
        .collect();
    let redactions = burn(frame, &covers);
    let mut kinds: Vec<Kind> = findings.iter().map(|f| f.kind).collect();
    kinds.sort();
    let mut notes = Vec::new();
    for k in &kinds {
        let label = k.label();
        if !notes.iter().any(|n: &String| n.starts_with(label)) {
            let n = kinds.iter().filter(|x| *x == k).count();
            notes.push(format!("{label} ({n})"));
        }
    }
    Protection {
        redactions,
        notes,
        blocked: None,
    }
}

/// Snímek s ochranou: zakázané nebo neznámé okno se **nevyfotí** (capture se vůbec nezavolá), pak OCR a automatické
/// zakrytí. Vrací chybu pro uživatele, nebo snímek s výsledkem ochrany.
pub fn guarded_shot(
    info: Option<&WindowInfo>,
    user: &[String],
    capture: impl FnOnce() -> Result<Frame, String>,
    ocr: impl FnOnce(&Frame) -> Result<Vec<OcrLine>, String>,
) -> Result<(Frame, Protection), String> {
    if let Some(why) = blocked(info, user) {
        return Err(why);
    }
    let mut frame = capture()?;
    let lines = ocr(&frame);
    let protection = protect(&mut frame, lines);
    Ok((frame, protection))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn line(words: &[&str]) -> OcrLine {
        let mut x = 0.0;
        OcrLine {
            words: words
                .iter()
                .map(|t| {
                    let w = OcrWord {
                        text: t.to_string(),
                        x,
                        y: 10.0,
                        w: 8.0 * t.chars().count() as f32,
                        h: 12.0,
                    };
                    x += w.w + 6.0;
                    w
                })
                .collect(),
        }
    }

    fn win(process: &str, class: &str, title: &str) -> WindowInfo {
        WindowInfo {
            process: process.into(),
            class: class.into(),
            title: title.into(),
        }
    }

    #[test]
    fn blocked_windows() {
        let none: Vec<String> = vec![];
        for w in [
            win("KeePassXC.exe", "", "Databáze"),
            win("1Password.exe", "", ""),
            win("CredentialUIBroker.exe", "", "Zabezpečení Windows"),
            win(
                "ApplicationFrameHost.exe",
                "Credential Dialog Xaml Host",
                "",
            ),
            win(
                "chrome.exe",
                "Chrome_WidgetWin_1",
                "Finance · Standa Hub – Google Chrome",
            ),
            win(
                "msedge.exe",
                "",
                "Internetové bankovnictví – Microsoft Edge",
            ),
            win("jarvis-agent.exe", "", "Jarvis pro PC"),
        ] {
            assert!(
                blocked(Some(&w), &none).is_some(),
                "{:?}",
                (w.process, w.title)
            );
        }
        // Hub mimo Finance, běžné aplikace
        assert!(blocked(
            Some(&win("chrome.exe", "", "Standa Hub – Google Chrome")),
            &none
        )
        .is_none());
        assert!(blocked(Some(&win("Code.exe", "", "main.rs – jarvis")), &none).is_none());
        // fail closed: neznámé okno
        assert!(blocked(None, &none).is_some());
        // vlastní seznam (proces i titulek, bez velikosti písmen)
        let user = vec!["Signal".to_string(), "výplatní".to_string()];
        assert!(blocked(Some(&win("Signal.exe", "", "")), &user).is_some());
        assert!(blocked(Some(&win("excel.exe", "", "Výplatní páska.xlsx")), &user).is_some());
        // důvod neprozradí titulek
        let why = blocked(Some(&win("excel.exe", "", "Výplatní páska.xlsx")), &user).unwrap();
        assert!(!why.contains("páska"));
    }

    #[test]
    fn user_patterns_are_cleaned() {
        assert_eq!(
            clean_user_patterns("  Signal \n\nsignal\nvýplatní\n").unwrap(),
            vec!["Signal".to_string(), "výplatní".to_string()]
        );
        assert!(clean_user_patterns("ab").is_err());
        assert!(clean_user_patterns("abcd\n").is_ok());
        let many: String = (0..=MAX_USER_PATTERNS)
            .map(|i| format!("okno{i}\n"))
            .collect();
        assert!(clean_user_patterns(&many).is_err());
    }

    #[test]
    fn blocked_window_is_never_captured() {
        let captured = Cell::new(0);
        let ocr_runs = Cell::new(0);
        let r = guarded_shot(
            Some(&win("Bitwarden.exe", "", "")),
            &[],
            || {
                captured.set(captured.get() + 1);
                Frame::new(4, 4, vec![255; 64])
            },
            |_| {
                ocr_runs.set(ocr_runs.get() + 1);
                Ok(vec![])
            },
        );
        assert!(r.is_err());
        assert_eq!((captured.get(), ocr_runs.get()), (0, 0));
        // neznámé okno taky ne
        assert!(guarded_shot(None, &[], || panic!("nesmí fotit"), |_| Ok(vec![])).is_err());
    }

    #[test]
    fn ocr_failure_blocks_sending_and_findings_are_burned() {
        let (_, p) = guarded_shot(
            Some(&win("Code.exe", "", "x")),
            &[],
            || Frame::new(4, 4, vec![255; 64]),
            |_| Err("chybí jazykový balíček.".into()),
        )
        .unwrap();
        assert!(p.blocked.as_deref().unwrap().contains("neodešle"));
        // nalezený e-mail se vypálí do pixelů
        let mut frame = Frame::new(200, 40, vec![255; 200 * 40 * 4]).unwrap();
        let p = protect(&mut frame, Ok(vec![line(&["mail", "a@b.cz"])]));
        assert_eq!(p.redactions, 1);
        assert_eq!(p.notes, vec!["e-mail (1)".to_string()]);
        assert!(p.blocked.is_none());
        let i = ((16 * 200 + 60) * 4) as usize; // uvnitř slova „a@b.cz“ (x 38–86, y 10–22)
        assert_eq!(&frame.rgba[i..i + 4], &[0, 0, 0, 255]);
        let j = ((16 * 200 + 10) * 4) as usize; // „mail“ zůstane
        assert_eq!(&frame.rgba[j..j + 4], &[255, 255, 255, 255]);
    }

    #[test]
    fn debug_never_shows_window_or_text() {
        let s = format!(
            "{:?} {:?}",
            win("KeePass.exe", "x", "Tajná databáze"),
            line(&["heslo123"])
        );
        assert!(!s.contains("KeePass") && !s.contains("Tajná") && !s.contains("heslo"));
    }
}
