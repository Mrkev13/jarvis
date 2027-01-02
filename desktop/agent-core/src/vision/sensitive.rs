//! MRK-210: vzory citlivého textu nad výsledkem místního OCR (účty, karty, částky, e-maily, telefony, hesla,
//! klíče). Čisté funkce bez Windows – testy běží i na Linuxu. Použití: `guard::protect`.

use std::sync::OnceLock;

use regex::Regex;

/// Okraj kolem nalezeného textu (px), ať nic neprosvitne.
pub(super) const PAD: f32 = 3.0;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
