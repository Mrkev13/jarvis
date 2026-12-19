//! MRK-205: průběžné měření výkonu draka – CPU a RAM agenta i okna postavičky (WebView2) a skutečně vykreslené
//! snímky za sekundu, rozdělené podle toho, co drak zrovna dělá. Vzorky sbírá aplikace (Windows API), tady se jen
//! počítají průměry a maxima a skládá se text, který jde vložit do PR nebo do tabulky v `desktop/README.md`.

use serde::Serialize;

/// Co drak dělal během vzorku.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Activity {
    /// sedí na místě (klid, spánek)
    Rest,
    /// jde nebo letí
    Move,
    /// ukazuje bublinu
    Bubble,
    /// je schovaný (hra / celá obrazovka / ručně)
    Hidden,
}

impl Activity {
    pub const ALL: [Activity; 4] = [
        Activity::Rest,
        Activity::Move,
        Activity::Bubble,
        Activity::Hidden,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Activity::Rest => "klid",
            Activity::Move => "chůze / let",
            Activity::Bubble => "bublina",
            Activity::Hidden => "schovaný",
        }
    }
}

/// Jeden vzorek: CPU v % celého počítače (všechna jádra = 100 %), paměť v MB, snímky za s.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    pub activity: Activity,
    /// CPU agenta + okna postavičky v % výkonu celého počítače
    pub cpu: f64,
    /// pracovní paměť agenta + okna postavičky v MB
    pub ram_mb: f64,
    /// vykreslené snímky za s (`None` = postavička je nehlásí, třeba bez WebGL nebo schovaná)
    pub fps: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct Row {
    pub samples: u32,
    pub cpu_avg: f64,
    pub cpu_max: f64,
    pub ram_avg: f64,
    pub ram_max: f64,
    /// průměr ze vzorků, kde postavička snímky hlásila
    pub fps_avg: Option<f64>,
}

#[derive(Debug, Clone, Default)]
struct Acc {
    n: u32,
    cpu: f64,
    cpu_max: f64,
    ram: f64,
    ram_max: f64,
    fps: f64,
    fps_n: u32,
}

/// Souhrn od spuštění agenta (nebo od posledního vynulování).
#[derive(Debug, Clone, Default)]
pub struct Stats {
    acc: [Acc; 4],
}

fn idx(a: Activity) -> usize {
    match a {
        Activity::Rest => 0,
        Activity::Move => 1,
        Activity::Bubble => 2,
        Activity::Hidden => 3,
    }
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

impl Stats {
    pub fn record(&mut self, s: Sample) {
        if !s.cpu.is_finite() || !s.ram_mb.is_finite() || s.cpu < 0.0 || s.ram_mb < 0.0 {
            return;
        }
        let a = &mut self.acc[idx(s.activity)];
        a.n += 1;
        a.cpu += s.cpu;
        a.cpu_max = a.cpu_max.max(s.cpu);
        a.ram += s.ram_mb;
        a.ram_max = a.ram_max.max(s.ram_mb);
        if let Some(f) = s.fps.filter(|f| f.is_finite() && *f >= 0.0) {
            a.fps += f;
            a.fps_n += 1;
        }
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn row(&self, a: Activity) -> Row {
        let x = &self.acc[idx(a)];
        if x.n == 0 {
            return Row::default();
        }
        let n = f64::from(x.n);
        Row {
            samples: x.n,
            cpu_avg: round1(x.cpu / n),
            cpu_max: round1(x.cpu_max),
            ram_avg: round1(x.ram / n),
            ram_max: round1(x.ram_max),
            fps_avg: (x.fps_n > 0).then(|| round1(x.fps / f64::from(x.fps_n))),
        }
    }

    /// Tabulka v Markdownu (do PR / README): jen stavy, ve kterých se něco naměřilo.
    pub fn markdown(&self, version: &str, interval_secs: u64) -> String {
        let mut out = format!(
            "Jarvis pro PC {version} – výkon draka (agent + okno postavičky, vzorek každých {interval_secs} s)\n\n\
             | Stav | Vzorků | CPU průměr | CPU max | RAM průměr | RAM max | Snímky/s |\n\
             |---|---|---|---|---|---|---|\n"
        );
        let mut any = false;
        for a in Activity::ALL {
            let r = self.row(a);
            if r.samples == 0 {
                continue;
            }
            any = true;
            let fps = r
                .fps_avg
                .map(|f| format!("{f}"))
                .unwrap_or_else(|| "–".into());
            out.push_str(&format!(
                "| {} | {} | {} % | {} % | {} MB | {} MB | {} |\n",
                a.label(),
                r.samples,
                r.cpu_avg,
                r.cpu_max,
                r.ram_avg,
                r.ram_max,
                fps
            ));
        }
        if !any {
            out.push_str("| (zatím nic naměřeno) | | | | | | |\n");
        }
        out
    }
}

/// Využití CPU v % celého počítače z rozdílu procesorového času (100 ns jednotky Windows) za dobu `wall_secs`.
pub fn cpu_percent(cpu_time_delta_100ns: u64, wall_secs: f64, cores: u32) -> f64 {
    if wall_secs <= 0.0 || cores == 0 {
        return 0.0;
    }
    let busy = cpu_time_delta_100ns as f64 / 1e7;
    (busy / (wall_secs * f64::from(cores)) * 100.0).clamp(0.0, 100.0)
}

/// Strom procesů: všechny potomky `root` (WebView2 spouští prohlížeč jako potomka aplikace a vykreslovací procesy
/// jako potomky prohlížeče). Vstup = dvojice (pid, rodič).
pub fn descendants(root: u32, procs: &[(u32, u32)]) -> Vec<u32> {
    let mut out = vec![root];
    let mut i = 0;
    while i < out.len() {
        let parent = out[i];
        for &(pid, ppid) in procs {
            if ppid == parent && pid != parent && !out.contains(&pid) {
                out.push(pid);
            }
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(activity: Activity, cpu: f64, ram_mb: f64, fps: Option<f64>) -> Sample {
        Sample {
            activity,
            cpu,
            ram_mb,
            fps,
        }
    }

    #[test]
    fn averages_and_maxima_per_activity() {
        let mut st = Stats::default();
        st.record(s(Activity::Rest, 0.4, 120.0, Some(15.0)));
        st.record(s(Activity::Rest, 0.6, 124.0, Some(14.0)));
        st.record(s(Activity::Move, 2.0, 130.0, Some(30.0)));
        st.record(s(Activity::Hidden, 0.1, 118.0, None));
        let r = st.row(Activity::Rest);
        assert_eq!(r.samples, 2);
        assert_eq!(r.cpu_avg, 0.5);
        assert_eq!(r.cpu_max, 0.6);
        assert_eq!(r.ram_avg, 122.0);
        assert_eq!(r.ram_max, 124.0);
        assert_eq!(r.fps_avg, Some(14.5));
        assert_eq!(st.row(Activity::Hidden).fps_avg, None);
        assert_eq!(st.row(Activity::Bubble), Row::default());
    }

    #[test]
    fn bad_samples_are_ignored_and_reset_clears() {
        let mut st = Stats::default();
        st.record(s(Activity::Rest, f64::NAN, 120.0, None));
        st.record(s(Activity::Rest, -1.0, 120.0, None));
        st.record(s(Activity::Rest, 1.0, 100.0, Some(f64::INFINITY)));
        let r = st.row(Activity::Rest);
        assert_eq!((r.samples, r.fps_avg), (1, None));
        st.reset();
        assert_eq!(st.row(Activity::Rest).samples, 0);
    }

    #[test]
    fn markdown_table_lists_measured_states_only() {
        let mut st = Stats::default();
        assert!(st.markdown("0.9.0", 5).contains("zatím nic naměřeno"));
        st.record(s(Activity::Move, 2.04, 130.0, Some(29.6)));
        st.record(s(Activity::Hidden, 0.1, 118.0, None));
        let md = st.markdown("0.9.0", 5);
        assert!(md.starts_with("Jarvis pro PC 0.9.0"));
        assert!(md.contains("| chůze / let | 1 | 2 % | 2 % | 130 MB | 130 MB | 29.6 |"));
        assert!(md.contains("| schovaný | 1 | 0.1 % | 0.1 % | 118 MB | 118 MB | – |"));
        assert!(!md.contains("| klid |"));
    }

    #[test]
    fn cpu_percent_of_whole_machine() {
        // 0,4 s procesorového času za 2 s na 4 jádrech = 5 %
        assert!((cpu_percent(4_000_000, 2.0, 4) - 5.0).abs() < 1e-9);
        assert_eq!(cpu_percent(1, 0.0, 4), 0.0);
        assert_eq!(cpu_percent(u64::MAX, 1.0, 1), 100.0);
    }

    #[test]
    fn process_tree_includes_webview_grandchildren() {
        // aplikace 10 → WebView2 prohlížeč 20 → vykreslování 30, 31; cizí proces 40 a jeho potomek 41
        let procs = [(20, 10), (30, 20), (31, 20), (40, 1), (41, 40), (10, 1)];
        let mut d = descendants(10, &procs);
        d.sort();
        assert_eq!(d, vec![10, 20, 30, 31]);
        // cyklus v datech (recyklované PID) nezacyklí
        assert_eq!(descendants(5, &[(6, 5), (5, 6)]).len(), 2);
    }
}
