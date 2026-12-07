//! MRK-158: nové WoT replaye z PC do knihovny replayů v Hubu.
//!
//! - Hlídá složku `replays` klienta WoT (cesta z nastavení, jinak vedle WorldOfTanks.exe).
//! - Nahraje jen **nové** soubory: při prvním zapnutí se všechny existující replaye označí jako hotové
//!   (žádný hromadný upload historie). `temp.wotreplay` (rozehraná bitva) se přeskočí.
//! - Soubor se nahraje, až je dopsaný: od poslední změny uběhlo `SETTLE` a velikost je stejná jako při minulém
//!   prohledání.
//! - Hotovo = nahráno, duplicita (stejný obsah už v Hubu) nebo trvalé odmítnutí (není to replay, moc velký).
//!   Síťová chyba / vypnutý modul WoT → zkusí se znovu při dalším prohledání.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::client::{ApiError, ReplayUploader, UploadOutcome};
use crate::config::AgentConfig;

pub const EXT: &str = ".wotreplay";
pub const TEMP_NAME: &str = "temp.wotreplay";
pub const SETTLE: Duration = Duration::from_secs(10);
pub const MAX_PER_SCAN: usize = 3;
pub const MAX_BYTES: u64 = 50 * 1024 * 1024;

/// Trvalý stav (JSON vedle nastavení): co už je hotové a kolik se nahrálo.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ReplayState {
    #[serde(default)]
    pub baseline_done: bool,
    /// složka, pro kterou platí `done` (změna složky = nový výchozí stav)
    #[serde(default)]
    pub dir: Option<String>,
    /// Vyřízené soubory (přeskočená historie, nahrané, duplicity). Bez stropu – review #143: kruhový seznam
    /// zapomínal stále existující historii a ta se pak nahrávala. Prořezává se jen o soubory, které ve složce
    /// už nejsou (`prune`), takže velikost je omezená obsahem složky.
    #[serde(default)]
    pub done: BTreeSet<String>,
    #[serde(default)]
    pub uploaded: u64,
    #[serde(default)]
    pub last_uploaded: Option<String>,
}

impl ReplayState {
    pub fn load(path: &Path) -> ReplayState {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_vec(self).expect("state serializes"))?;
        fs::rename(tmp, path)
    }

    fn mark_done(&mut self, name: &str) {
        self.done.insert(name.to_string());
    }

    fn is_done(&self, name: &str) -> bool {
        self.done.contains(name)
    }

    /// Zapomenout jen soubory, které ve složce už nejsou (smazané / přesunuté replaye).
    fn prune(&mut self, files: &[FileInfo]) {
        let present: HashSet<&str> = files.iter().map(|f| f.name.as_str()).collect();
        self.done.retain(|n| present.contains(n.as_str()));
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct FileInfo {
    pub name: String,
    pub size: u64,
    pub modified: SystemTime,
}

/// Složka replayů: z nastavení, jinak `replays` vedle WorldOfTanks.exe ze seznamu aplikací.
pub fn replays_dir(cfg: &AgentConfig) -> Option<PathBuf> {
    if let Some(dir) = cfg
        .replays_dir
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
    {
        return Some(PathBuf::from(dir));
    }
    let exe = cfg
        .apps
        .iter()
        .find(|a| a.id == "wot" && a.target.to_ascii_lowercase().ends_with(".exe"))?;
    Some(Path::new(&exe.target).parent()?.join("replays"))
}

pub fn is_replay_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(EXT) && lower != TEMP_NAME && !name.contains(['/', '\\'])
}

pub fn list_dir(dir: &Path) -> std::io::Result<Vec<FileInfo>> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let meta = match entry.metadata() {
            Ok(m) if m.is_file() => m,
            _ => continue,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_replay_name(&name) {
            out.push(FileInfo {
                name,
                size: meta.len(),
                modified: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            });
        }
    }
    out.sort_by_key(|f| f.modified);
    Ok(out)
}

#[derive(Debug, PartialEq)]
pub enum ScanOutcome {
    /// nic nebo vše v pořádku (počet nově nahraných)
    Ok(usize),
    /// složka neexistuje / nejde číst
    NoDir,
    /// Hub nedostupný / modul WoT vypnutý – zkusí se příště
    Retry(String),
    Unauthorized,
}

/// Prohledání a nahrání. Velikosti z minulého prohledání drží volající (`sizes`), stav se po změně uloží.
#[derive(Debug, Default)]
pub struct ReplayWatcher {
    sizes: HashMap<String, u64>,
}

impl ReplayWatcher {
    /// Soubory připravené k nahrání (dopsané, nové), nejstarší první, nejvýš `MAX_PER_SCAN`.
    pub fn ready(
        &mut self,
        files: &[FileInfo],
        state: &ReplayState,
        now: SystemTime,
    ) -> Vec<FileInfo> {
        let mut ready = Vec::new();
        let mut seen = HashSet::new();
        for f in files {
            seen.insert(f.name.clone());
            let previous = self.sizes.insert(f.name.clone(), f.size);
            if state.is_done(&f.name) || f.size == 0 {
                continue;
            }
            let settled = now
                .duration_since(f.modified)
                .map(|d| d >= SETTLE)
                .unwrap_or(false);
            if settled && previous == Some(f.size) && ready.len() < MAX_PER_SCAN {
                ready.push(f.clone());
            }
        }
        self.sizes.retain(|k, _| seen.contains(k));
        ready
    }

    /// Jedno prohledání složky. `still_valid` se ptá před každým nahráním (relace se mohla změnit – odpárování).
    pub fn scan(
        &mut self,
        dir: &Path,
        state: &mut ReplayState,
        hub: &dyn ReplayUploader,
        now: SystemTime,
        still_valid: &dyn Fn() -> bool,
    ) -> ScanOutcome {
        let files = match list_dir(dir) {
            Ok(f) => f,
            Err(_) => return ScanOutcome::NoDir,
        };
        let dir_key = dir.to_string_lossy().into_owned();
        if !state.baseline_done || state.dir.as_deref() != Some(dir_key.as_str()) {
            // první zapnutí / jiná složka: historie se nenahrává, jen nové replaye od teď
            state.done.clear();
            for f in &files {
                state.mark_done(&f.name);
            }
            state.baseline_done = true;
            state.dir = Some(dir_key);
            self.sizes.clear();
            return ScanOutcome::Ok(0);
        }
        state.prune(&files);
        let mut uploaded = 0;
        for f in self.ready(&files, state, now) {
            if !still_valid() {
                break;
            }
            if f.size > MAX_BYTES {
                state.mark_done(&f.name);
                continue;
            }
            let data = match fs::read(dir.join(&f.name)) {
                Ok(d) => d,
                Err(_) => continue, // soubor zmizel / je zamčený – příště
            };
            match hub.upload_replay(&f.name, &data) {
                Ok(UploadOutcome::Uploaded) => {
                    state.mark_done(&f.name);
                    state.uploaded += 1;
                    state.last_uploaded = Some(f.name.clone());
                    uploaded += 1;
                }
                Ok(UploadOutcome::Duplicate) | Ok(UploadOutcome::Rejected(_)) => {
                    state.mark_done(&f.name)
                }
                Ok(UploadOutcome::ModuleOff) => {
                    return ScanOutcome::Retry("Modul World of Tanks je v Hubu vypnutý.".into())
                }
                Err(ApiError::Unauthorized(_)) => return ScanOutcome::Unauthorized,
                Err(e) => return ScanOutcome::Retry(e.to_string()),
            }
        }
        ScanOutcome::Ok(uploaded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppEntry;
    use std::cell::RefCell;

    #[derive(Default)]
    struct FakeHub {
        uploads: RefCell<Vec<(String, usize)>>,
        answer: RefCell<Vec<Result<UploadOutcome, ApiError>>>,
    }

    impl ReplayUploader for FakeHub {
        fn upload_replay(&self, filename: &str, data: &[u8]) -> Result<UploadOutcome, ApiError> {
            self.uploads
                .borrow_mut()
                .push((filename.into(), data.len()));
            self.answer
                .borrow_mut()
                .pop()
                .unwrap_or(Ok(UploadOutcome::Uploaded))
        }
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("jarvis-replays-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn old(path: &Path) {
        // „dopsaný" soubor: změna před víc než SETTLE
        let t = SystemTime::now() - Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(t)
            .unwrap();
    }

    #[test]
    fn names_and_dir() {
        assert!(is_replay_name(
            "20261128_1200_ussr-R04_T-34_karelia.wotreplay"
        ));
        assert!(!is_replay_name("temp.wotreplay"));
        assert!(!is_replay_name("x.png"));
        let mut cfg = AgentConfig::default();
        assert_eq!(replays_dir(&cfg), None);
        cfg.apps.push(AppEntry {
            id: "wot".into(),
            name: "World of Tanks".into(),
            target: "/games/wot/WorldOfTanks.exe".into(),
            args: vec![],
            process: None,
            detected: true,
        });
        assert_eq!(replays_dir(&cfg), Some(PathBuf::from("/games/wot/replays")));
        cfg.replays_dir = Some("/elsewhere".into());
        assert_eq!(replays_dir(&cfg), Some(PathBuf::from("/elsewhere")));
    }

    #[test]
    fn history_is_skipped_and_only_new_settled_files_upload() {
        let dir = tmpdir("flow");
        fs::write(dir.join("old_battle.wotreplay"), b"old").unwrap();
        let (hub, mut state, mut w) = (
            FakeHub::default(),
            ReplayState::default(),
            ReplayWatcher::default(),
        );
        let ok = || true;
        // 1) první zapnutí: historie se jen označí
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Ok(0)
        );
        assert!(state.baseline_done && hub.uploads.borrow().is_empty());
        // 2) nová bitva + rozehraná temp: první prohledání jen zapamatuje velikost
        fs::write(dir.join("new_battle.wotreplay"), b"replay-bytes").unwrap();
        fs::write(dir.join("temp.wotreplay"), b"in progress").unwrap();
        old(&dir.join("new_battle.wotreplay"));
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Ok(0)
        );
        // 3) velikost stejná a dopsáno → nahraje se jednou
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Ok(1)
        );
        assert_eq!(
            *hub.uploads.borrow(),
            vec![("new_battle.wotreplay".to_string(), 12)]
        );
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Ok(0)
        );
        assert_eq!(
            (state.uploaded, state.last_uploaded.as_deref()),
            (1, Some("new_battle.wotreplay"))
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn growing_file_waits_and_failures_retry() {
        let dir = tmpdir("grow");
        let (hub, mut state, mut w) = (
            FakeHub::default(),
            ReplayState::default(),
            ReplayWatcher::default(),
        );
        let ok = || true;
        w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok);
        let f = dir.join("b.wotreplay");
        fs::write(&f, b"12345").unwrap();
        old(&f);
        w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok);
        fs::write(&f, b"1234567890").unwrap(); // ještě se zapisuje
        old(&f);
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Ok(0)
        );
        // síťová chyba → zkusí se znovu, nic se neoznačí
        hub.answer
            .borrow_mut()
            .push(Err(ApiError::Network("reset".into())));
        assert!(matches!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Retry(_)
        ));
        assert!(!state.is_done("b.wotreplay"));
        // vypnutý modul → taky později
        hub.answer.borrow_mut().push(Ok(UploadOutcome::ModuleOff));
        assert!(matches!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Retry(_)
        ));
        // duplicita = hotovo, bez počítání do nahraných
        hub.answer.borrow_mut().push(Ok(UploadOutcome::Duplicate));
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &ok),
            ScanOutcome::Ok(0)
        );
        assert!(state.is_done("b.wotreplay") && state.uploaded == 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn stale_session_uploads_nothing_and_revoked_token_stops() {
        let dir = tmpdir("stale");
        let (hub, mut state, mut w) = (
            FakeHub::default(),
            ReplayState::default(),
            ReplayWatcher::default(),
        );
        w.scan(&dir, &mut state, &hub, SystemTime::now(), &|| true);
        let f = dir.join("c.wotreplay");
        fs::write(&f, b"abc").unwrap();
        old(&f);
        w.scan(&dir, &mut state, &hub, SystemTime::now(), &|| true);
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &|| false),
            ScanOutcome::Ok(0)
        );
        assert!(
            hub.uploads.borrow().is_empty(),
            "po odpárování se nic nenahraje"
        );
        hub.answer
            .borrow_mut()
            .push(Err(ApiError::Unauthorized("odvoláno".into())));
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &|| true),
            ScanOutcome::Unauthorized
        );
        assert!(!state.is_done("c.wotreplay"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn large_history_is_never_uploaded_even_after_restart() {
        // review #143: 3 001 starých replayů, opakovaná prohledání i restart watcheru (stav z disku) → 0 uploadů
        let dir = tmpdir("large");
        let state_path = dir.join("state.json.d").join("state.json");
        for i in 0..3001 {
            fs::write(dir.join(format!("battle_{i:05}.wotreplay")), b"x").unwrap();
        }
        let hub = FakeHub::default();
        let mut state = ReplayState::default();
        let mut w = ReplayWatcher::default();
        let later = SystemTime::now() + Duration::from_secs(3600); // vše „dopsané"
        for _ in 0..4 {
            assert_eq!(
                w.scan(&dir, &mut state, &hub, later, &|| true),
                ScanOutcome::Ok(0)
            );
        }
        state.save(&state_path).unwrap();
        let mut restored = ReplayState::load(&state_path);
        let mut w2 = ReplayWatcher::default();
        for _ in 0..3 {
            assert_eq!(
                w2.scan(&dir, &mut restored, &hub, later, &|| true),
                ScanOutcome::Ok(0)
            );
        }
        assert!(
            hub.uploads.borrow().is_empty(),
            "historie se nenahrála: {:?}",
            hub.uploads.borrow().len()
        );
        // nová bitva se nahraje právě jednou; smazaný starý soubor se z evidence vyřadí
        fs::write(dir.join("new_battle.wotreplay"), b"new").unwrap();
        fs::remove_file(dir.join("battle_00000.wotreplay")).unwrap();
        w2.scan(&dir, &mut restored, &hub, later, &|| true);
        assert_eq!(
            w2.scan(&dir, &mut restored, &hub, later, &|| true),
            ScanOutcome::Ok(1)
        );
        assert_eq!(hub.uploads.borrow().len(), 1);
        assert!(!restored.is_done("battle_00000.wotreplay"));
        assert_eq!(restored.done.len(), 3001);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn new_folder_resets_baseline_and_state_roundtrips() {
        let dir = tmpdir("state");
        let path = dir.join("state.json");
        let mut state = ReplayState {
            baseline_done: true,
            dir: Some("/a".into()),
            uploaded: 4,
            ..Default::default()
        };
        state.mark_done("x.wotreplay");
        state.save(&path).unwrap();
        assert_eq!(ReplayState::load(&path), state);
        let (hub, mut w) = (FakeHub::default(), ReplayWatcher::default());
        fs::write(dir.join("y.wotreplay"), b"y").unwrap();
        assert_eq!(
            w.scan(&dir, &mut state, &hub, SystemTime::now(), &|| true),
            ScanOutcome::Ok(0)
        );
        assert!(
            state.is_done("y.wotreplay") && !state.is_done("x.wotreplay"),
            "jiná složka = nový výchozí stav"
        );
        let _ = fs::remove_dir_all(dir);
    }
}
