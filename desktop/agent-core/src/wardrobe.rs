//! MRK-243: inventář doplňků a vzhled bidýlka. Rozšiřuje sezónní doplňky (MRK-214) a odznaky (MRK-215):
//! - doplněk na hlavě je vždy nejvýš jeden: `auto` (sezónní podle data, jako dosud), `none` (základní model)
//!   nebo konkrétní předmět z inventáře;
//! - předměty jsou buď stálé, nebo se odemknou odznakem za úspěšný týden (odemčení se pamatuje v configu);
//! - bidýlko (`none` = bez podstavce) je jen kosmetika pod drakem, když sedí doma.
//!
//! Žádné obchody, lootboxy ani placené věci. Vzhled nemění hitbox (okno ho vyřazuje z masky průchozího
//! kliknutí) ani chování. Seznamy musí sedět s `ui/dragon-wardrobe.js`.

use serde::Serialize;

/// Volba doplňku: `auto` a `none` + předměty inventáře.
pub const ACCESSORY_CHOICES: [&str; 6] = ["auto", "none", "hat", "pumpkin", "crown", "headset"];
/// Vzhledy bidýlka; `none` je výchozí (beze změny proti dřívějšku).
pub const PERCHES: [&str; 4] = ["none", "ring", "pad", "branch"];

/// Předmět inventáře: id, český název a odznak, který ho odemyká (`None` = dostupný vždy).
pub struct Item {
    pub id: &'static str,
    pub label: &'static str,
    pub unlock: Option<&'static str>,
}

pub const ITEMS: [Item; 4] = [
    Item {
        id: "hat",
        label: "Zimní čepice",
        unlock: None,
    },
    Item {
        id: "pumpkin",
        label: "Dýně",
        unlock: None,
    },
    Item {
        id: "crown",
        label: "Koruna (odznak: návyky bez vynechání)",
        unlock: Some("habits"),
    },
    Item {
        id: "headset",
        label: "Herní sluchátka (odznak: M-ko ve hrách)",
        unlock: Some("games"),
    },
];

pub fn default_accessory() -> String {
    "auto".into()
}

pub fn default_perch() -> String {
    "none".into()
}

fn known(list: &[&str], name: &str) -> Option<String> {
    let n = name.trim().to_ascii_lowercase();
    list.contains(&n.as_str()).then_some(n)
}

/// Je předmět s daným odemčením k dispozici? `auto` a `none` vždy.
pub fn available(id: &str, unlocked: &[String]) -> bool {
    if id == "auto" || id == "none" {
        return true;
    }
    ITEMS
        .iter()
        .find(|i| i.id == id)
        .is_some_and(|i| i.unlock.is_none_or(|k| unlocked.iter().any(|u| u == k)))
}

/// Příkaz z nastavení: neznámý nebo zamčený doplněk je chyba (uložená volba se nezmění).
pub fn validate_accessory(name: &str, unlocked: &[String]) -> Result<String, String> {
    let n = known(&ACCESSORY_CHOICES, name).ok_or("Neznámý doplněk.")?;
    if available(&n, unlocked) {
        Ok(n)
    } else {
        Err("Doplněk ještě není odemčený.".into())
    }
}

pub fn validate_perch(name: &str) -> Result<String, String> {
    known(&PERCHES, name).ok_or_else(|| "Neznámé bidýlko.".into())
}

/// Co se má ukázat (do okna draka): neznámá nebo zamčená volba (ruční úprava configu) → `auto`.
pub fn effective_accessory(choice: &str, unlocked: &[String]) -> String {
    validate_accessory(choice, unlocked).unwrap_or_else(|_| default_accessory())
}

pub fn effective_perch(choice: &str) -> String {
    validate_perch(choice).unwrap_or_else(|_| default_perch())
}

/// Odznaky, které ještě nejsou v `unlocked` (agent je přidá a config uloží). Jen známé odemykací odznaky.
pub fn newly_unlocked(unlocked: &[String], rewards: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for r in rewards {
        let unlocks = ITEMS.iter().any(|i| i.unlock == Some(r.as_str()));
        if unlocks && !unlocked.contains(r) && !out.contains(r) {
            out.push(r.clone());
        }
    }
    out
}

/// Položka inventáře pro okno nastavení.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct InventoryEntry {
    pub id: String,
    pub label: String,
    pub available: bool,
}

pub fn inventory(unlocked: &[String]) -> Vec<InventoryEntry> {
    ITEMS
        .iter()
        .map(|i| InventoryEntry {
            id: i.id.into(),
            label: i.label.into(),
            available: available(i.id, unlocked),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn choices_cover_items_and_defaults_are_base_behaviour() {
        for i in &ITEMS {
            assert!(ACCESSORY_CHOICES.contains(&i.id), "{}", i.id);
        }
        assert_eq!(
            default_accessory(),
            "auto",
            "výchozí = sezónní jako před MRK-243"
        );
        assert_eq!(default_perch(), "none", "výchozí = bez podstavce");
    }

    #[test]
    fn locked_items_need_their_badge() {
        assert!(available("hat", &[]));
        assert!(!available("crown", &[]));
        assert!(available("crown", &s(&["habits"])));
        assert!(!available("headset", &s(&["habits"])));
        assert!(!available("unicorn", &s(&["habits", "games"])));
        assert_eq!(
            validate_accessory(" Crown ", &s(&["habits"])),
            Ok("crown".into())
        );
        assert!(validate_accessory("crown", &[]).is_err());
        assert!(validate_accessory("lootbox", &[]).is_err());
    }

    #[test]
    fn effective_choice_falls_back_to_auto_and_none_perch() {
        assert_eq!(effective_accessory("none", &[]), "none");
        assert_eq!(
            effective_accessory("headset", &[]),
            "auto",
            "zamčené (ruční úprava configu)"
        );
        assert_eq!(effective_accessory("bogus", &[]), "auto");
        assert_eq!(effective_perch("RING"), "ring");
        assert_eq!(effective_perch("throne"), "none");
        assert!(validate_perch("throne").is_err());
    }

    #[test]
    fn unlocks_are_added_once_and_only_for_known_badges() {
        assert_eq!(
            newly_unlocked(&[], &s(&["games", "habits", "games"])),
            s(&["games", "habits"])
        );
        assert!(newly_unlocked(&s(&["games"]), &s(&["games"])).is_empty());
        assert!(newly_unlocked(&[], &s(&["unknown"])).is_empty());
    }

    #[test]
    fn inventory_lists_items_with_availability() {
        let inv = inventory(&s(&["games"]));
        assert_eq!(inv.len(), ITEMS.len());
        assert!(inv.iter().find(|e| e.id == "headset").unwrap().available);
        assert!(!inv.iter().find(|e| e.id == "crown").unwrap().available);
    }

    #[test]
    fn old_config_keeps_base_look() {
        let cfg: crate::config::AgentConfig =
            serde_json::from_str("{\"hub_url\":\"http://x\"}").unwrap();
        assert_eq!(cfg.mascot_accessory, "auto");
        assert_eq!(cfg.mascot_perch, "none");
        assert!(cfg.mascot_unlocked.is_empty());
    }
}
