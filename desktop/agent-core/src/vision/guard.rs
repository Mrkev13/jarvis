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

use std::sync::OnceLock;

use regex::Regex;

use super::{burn, Cover, Frame};

/// Verze pravidel pro hlavičku `guard` (Hub ji zapíše do Aktivity). Změna vzorů nebo seznamu = nová verze.
pub const RULES_VERSION: &str = "local-1";
/// Nejkratší vlastní vzor zakázaného okna (kratší by blokoval skoro všechno).
pub const MIN_USER_PATTERN: usize = 3;
/// Nejvýš tolik vlastních vzorů.
pub const MAX_USER_PATTERNS: usize = 50;
/// Okraj kolem nalezeného textu (px), ať nic neprosvitne.
const PAD: f32 = 3.0;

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

// ---------- OCR a vzory ----------

/// Slovo z OCR s obdélníkem v pixelech snímku.
#[derive(Clone, PartialEq)]
pub struct OcrWord {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl std::fmt::Debug for OcrWord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "OcrWord({}×{} @ {},{})", self.w, self.h, self.x, self.y)
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct OcrLine {
    pub words: Vec<OcrWord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Account,
    Card,
    Amount,
    Email,
    Phone,
    Secret,
    Key,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::Account => "číslo účtu / IBAN",
            Kind::Card => "číslo karty",
            Kind::Amount => "částka",
            Kind::Email => "e-mail",
            Kind::Phone => "telefon",
            Kind::Secret => "řádek s heslem / PINem / tokenem",
            Kind::Key => "klíč nebo token",
        }
    }
}

/// Nalezené citlivé místo (obdélník v pixelech snímku, s okrajem).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Finding {
    pub kind: Kind,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

struct Patterns {
    email: Regex,
    iban: Regex,
    account: Regex,
    card: Regex,
    amount: Regex,
    phone: Regex,
    secret_line: Regex,
}

fn patterns() -> &'static Patterns {
    static P: OnceLock<Patterns> = OnceLock::new();
    P.get_or_init(|| {
        let re = |s: &str| Regex::new(s).expect("vzor ochrany");
        Patterns {
            email: re(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"),
            iban: re(r"(?i)\b[a-z]{2}\d{2}(?:\s?[a-z0-9]{4}){2,7}(?:\s?[a-z0-9]{1,4})?\b"),
            account: re(r"\b(?:\d{1,6}\s?-\s?)?\d{2,10}\s?/\s?\d{4}\b"),
            card: re(r"\b\d(?:[ -]?\d){12,18}\b"),
            amount: re(
                r"(?i)(?:[$€£]\s?\d[\d\s.,]*\d|[$€£]\s?\d|\b\d[\d\s.,]*(?:\s?(?:kč|czk|eur|usd|gbp|,-)(?:\W|$)|\s?[€$£]))",
            ),
            phone: re(r"(?:\+\d{1,3}\s?)?\b\d{3}\s?\d{3}\s?\d{3}\b"),
            secret_line: re(
                r"(?i)\b(?:hesl[oa]|heslem|password|passwd|pwd|pin|token|api[\s_-]?key|apikey|secret|private[\s_-]?key|client[\s_-]?secret)\b",
            ),
        }
    })
}

fn luhn(digits: &[u32]) -> bool {
    let sum: u32 = digits
        .iter()
        .rev()
        .enumerate()
        .map(|(i, &d)| {
            if i % 2 == 1 {
                let x = d * 2;
                if x > 9 {
                    x - 9
                } else {
                    x
                }
            } else {
                d
            }
        })
        .sum();
    sum.is_multiple_of(10)
}

/// Vypadá slovo jako klíč / token (dlouhý náhodný řetězec)?
fn looks_like_key(word: &str) -> bool {
    let w =
        word.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | '(' | ')' | '<' | '>'));
    let n = w.chars().count();
    if n < 16
        || !w
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '/' | '='))
    {
        return false;
    }
    let lower = w.chars().any(|c| c.is_ascii_lowercase());
    let upper = w.chars().any(|c| c.is_ascii_uppercase());
    let digit = w.chars().any(|c| c.is_ascii_digit());
    let known_prefix = [
        "sk-", "sk_", "pk_", "ghp_", "gho_", "gsk_", "xox", "glpat-", "AKIA", "AIza",
    ]
    .iter()
    .any(|p| w.starts_with(p));
    let hex = w.chars().all(|c| c.is_ascii_hexdigit());
    (known_prefix && n >= 16) || (n >= 20 && lower && upper && digit) || (hex && n >= 32 && digit)
}

/// Citlivá místa v textu z OCR. Vzory běží nad celým řádkem (slova spojená mezerou) a zakryjí každé slovo,
/// kterého se shoda dotkne; řádek s klíčovým slovem (heslo, PIN, token, API key…) se zakryje celý.
pub fn find_sensitive(lines: &[OcrLine]) -> Vec<Finding> {
    let p = patterns();
    let mut out = Vec::new();
    for line in lines {
        if line.words.is_empty() {
            continue;
        }
        // text řádku + rozsah bajtů každého slova
        let mut text = String::new();
        let mut spans = Vec::with_capacity(line.words.len());
        for w in &line.words {
            if !text.is_empty() {
                text.push(' ');
            }
            let start = text.len();
            text.push_str(&w.text);
            spans.push((start, text.len()));
        }
        let mut hit = |kind: Kind, a: usize, b: usize| {
            let words: Vec<&OcrWord> = line
                .words
                .iter()
                .zip(&spans)
                .filter(|(_, (s, e))| *s < b && a < *e)
                .map(|(w, _)| w)
                .collect();
            if let Some(f) = union(kind, &words) {
                out.push(f);
            }
        };
        if p.secret_line.is_match(&text) {
            hit(Kind::Secret, 0, text.len());
            continue;
        }
        for m in p.email.find_iter(&text) {
            hit(Kind::Email, m.start(), m.end());
        }
        for m in p.iban.find_iter(&text) {
            // IBAN má aspoň 15 znaků bez mezer; kratší shody (např. „CZ12 ABCD“) nechat
            if m.as_str().chars().filter(|c| !c.is_whitespace()).count() >= 15 {
                hit(Kind::Account, m.start(), m.end());
            }
        }
        for m in p.account.find_iter(&text) {
            hit(Kind::Account, m.start(), m.end());
        }
        for m in p.card.find_iter(&text) {
            let digits: Vec<u32> = m.as_str().chars().filter_map(|c| c.to_digit(10)).collect();
            if (13..=19).contains(&digits.len()) && luhn(&digits) {
                hit(Kind::Card, m.start(), m.end());
            }
        }
        for m in p.amount.find_iter(&text) {
            hit(Kind::Amount, m.start(), m.end());
        }
        for m in p.phone.find_iter(&text) {
            hit(Kind::Phone, m.start(), m.end());
        }
        for (w, (s, e)) in line.words.iter().zip(&spans) {
            if looks_like_key(&w.text) {
                hit(Kind::Key, *s, *e);
            }
        }
    }
    out
}

fn union(kind: Kind, words: &[&OcrWord]) -> Option<Finding> {
    let first = words.first()?;
    let (mut x0, mut y0, mut x1, mut y1) = (first.x, first.y, first.x + first.w, first.y + first.h);
    for w in &words[1..] {
        x0 = x0.min(w.x);
        y0 = y0.min(w.y);
        x1 = x1.max(w.x + w.w);
        y1 = y1.max(w.y + w.h);
    }
    Some(Finding {
        kind,
        x: x0 - PAD,
        y: y0 - PAD,
        w: x1 - x0 + 2.0 * PAD,
        h: y1 - y0 + 2.0 * PAD,
    })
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

    fn kinds(words: &[&str]) -> Vec<Kind> {
        let mut k: Vec<Kind> = find_sensitive(&[line(words)])
            .iter()
            .map(|f| f.kind)
            .collect();
        k.sort();
        k.dedup();
        k
    }

    fn win(process: &str, class: &str, title: &str) -> WindowInfo {
        WindowInfo {
            process: process.into(),
            class: class.into(),
            title: title.into(),
        }
    }

    #[test]
    fn iban_and_czech_accounts() {
        assert_eq!(
            kinds(&["IBAN:", "CZ65", "0800", "0000", "1920", "0014", "5399"]),
            vec![Kind::Account]
        );
        assert_eq!(kinds(&["CZ6508000000192000145399"]), vec![Kind::Account]);
        assert_eq!(kinds(&["Účet", "19-2000145399/0800"]), vec![Kind::Account]);
        // 9 číslic vypadá i jako telefon – zakryté je to tak jako tak
        assert!(kinds(&["č.", "ú.", "123456789", "/", "0100"]).contains(&Kind::Account));
        // datum ani zlomek nejsou účet
        assert!(kinds(&["1/2"]).is_empty());
        assert!(kinds(&["12.", "3.", "2026"]).is_empty());
    }

    #[test]
    fn card_numbers_need_luhn() {
        assert_eq!(kinds(&["4111", "1111", "1111", "1111"]), vec![Kind::Card]);
        assert_eq!(kinds(&["5500-0000-0000-0004"]), vec![Kind::Card]);
        // stejně dlouhé číslo bez platného Luhnu kartou není
        assert!(!kinds(&["4111", "1111", "1111", "1112"]).contains(&Kind::Card));
    }

    #[test]
    fn amounts_with_currency() {
        for words in [
            vec!["Zaplatit", "1", "250", "Kč"],
            vec!["cena", "99,50", "CZK"],
            vec!["€", "12.40"],
            vec!["$5"],
            vec!["zůstatek", "15 000,-"],
            vec!["42", "EUR"],
        ] {
            assert_eq!(kinds(&words), vec![Kind::Amount], "{words:?}");
        }
        assert!(kinds(&["kapitola", "12"]).is_empty());
        assert!(kinds(&["Kčs", "historie"]).is_empty());
    }

    #[test]
    fn emails_phones_and_keys() {
        assert_eq!(
            kinds(&["napiš", "na", "jan.novak+skola@example.cz"]),
            vec![Kind::Email]
        );
        assert_eq!(
            kinds(&["tel.", "+420", "777", "123", "456"]),
            vec![Kind::Phone]
        );
        assert_eq!(kinds(&["777123456"]), vec![Kind::Phone]);
        assert_eq!(
            kinds(&["Bearer", "gsk_a8Fq2LmZ0pX7rT1vB9"]),
            vec![Kind::Key]
        );
        assert_eq!(kinds(&["x", "aZ3kP9qL2mN8vB4cX7tR1"]), vec![Kind::Key]);
        assert_eq!(
            kinds(&[
                "sha",
                "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
            ]),
            vec![Kind::Key]
        );
        // běžná slova, cesty a kód klíčem nejsou
        assert!(kinds(&["src/components/Button.tsx"]).is_empty());
        assert!(kinds(&["Nejneobhospodařovávatelnějšími"]).is_empty());
        assert!(kinds(&["useEffectCleanupHandler"]).is_empty());
    }

    #[test]
    fn whole_line_with_secret_keyword_is_covered() {
        let l = line(&["Heslo:", "kocka123", "(nezapomeň)"]);
        let f = find_sensitive(std::slice::from_ref(&l));
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].kind, Kind::Secret);
        let last = l.words.last().unwrap();
        assert!(
            f[0].x <= 0.0 && f[0].x + f[0].w >= last.x + last.w,
            "celý řádek i s okrajem"
        );
        for w in [
            ["PIN", "1234"],
            ["API", "key"],
            ["token", "abc"],
            ["password", "x"],
        ] {
            assert_eq!(kinds(&w), vec![Kind::Secret], "{w:?}");
        }
        assert!(kinds(&["Spinka", "tokenizer"]).is_empty(), "jen celá slova");
    }

    #[test]
    fn only_touched_words_are_covered() {
        let l = line(&["Pošli", "mi", "to", "na", "a@b.cz", "prosím"]);
        let f = find_sensitive(std::slice::from_ref(&l));
        assert_eq!(f.len(), 1);
        let email = &l.words[4];
        assert!(f[0].x <= email.x && f[0].x + f[0].w >= email.x + email.w);
        assert!(
            f[0].x > l.words[3].x + l.words[3].w - PAD,
            "předchozí slovo zůstane"
        );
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
