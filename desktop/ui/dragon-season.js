// MRK-214: sezónní doplňky draka – čepice v prosinci, dýně kolem Halloweenu, ohňostroj na Silvestra a Nový rok.
// Každý doplněk je malý samostatný model složený za běhu z pár tvarů; geometrie draka (GLB) se nemění.
// Čisté funkce (datum → doplněk) testuje scripts/dragon/dragon.test.mjs; mascot3d.js doplněk jen připojí.

export const SEASON_ZONE = "Europe/Prague";

/** Dnešní datum v Praze jako „YYYY-MM-DD“ (nezávisle na časové zóně PC). */
export function pragueDate(date = new Date()) {
  // en-CA dává ISO pořadí (2026-12-20)
  return new Intl.DateTimeFormat("en-CA", { timeZone: SEASON_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/**
 * Který doplněk patří ke dni (`YYYY-MM-DD`): `fireworks` 31. 12. a 1. 1., `hat` jinak celý prosinec,
 * `pumpkin` 25.–31. 10., jinak `null`.
 */
export function seasonFor(iso) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if ((month === 12 && day === 31) || (month === 1 && day === 1)) return "fireworks";
  if (month === 12) return "hat";
  if (month === 10 && day >= 25) return "pumpkin";
  return null;
}

/** Doplněk podle nastavení (`data-season` = "off" vypíná) a data. */
export function seasonWanted(setting, iso) {
  return setting === "off" ? null : seasonFor(iso);
}

// barvy doplňků (lineární; ACES je ztlumí podobně jako pancíř)
const RED = 0xc8202c;
const WHITE = 0xf2f4f7;
const ORANGE = 0xe8731a;
const STEM = 0x3f6b2a;
const CARVE = 0xffb238;
const SPARKS = [0xffd166, 0xff6fb5, 0x5ee0ff, 0xb8f36b];

/**
 * Postaví doplněk. `unit` = šířka hlavy (world). Čepice a dýně se kreslí kolem počátku a sedí „na temeni“
 * (dno v y = 0); ohňostroj je skupina výbuchů nad hlavou. `update(t)` animuje (jen ohňostroj).
 */
export function buildAccessory(THREE, kind, unit) {
  const group = new THREE.Group();
  group.name = `Season_${kind}`;
  let update = () => {};
  const std = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.75, metalness: 0, ...extra });
  if (kind === "hat") {
    const r = unit * 0.25;
    const brim = new THREE.Mesh(new THREE.TorusGeometry(r, r * 0.22, 8, 20), std(WHITE));
    brim.rotation.x = Math.PI / 2;
    brim.position.y = r * 0.1;
    // špička je ohnutá dozadu: kužel ze dvou dílů
    const cone = new THREE.Mesh(new THREE.ConeGeometry(r * 0.95, r * 1.3, 18, 1, true), std(RED, { side: THREE.DoubleSide }));
    cone.position.y = r * 0.7;
    const tip = new THREE.Group();
    tip.position.set(0, r * 1.25, 0);
    tip.rotation.z = 0.9;
    const pom = new THREE.Mesh(new THREE.SphereGeometry(r * 0.24, 12, 8), std(WHITE));
    pom.position.set(0, r * 0.5, 0);
    const end = new THREE.Mesh(new THREE.ConeGeometry(r * 0.34, r * 0.6, 14), std(RED));
    end.position.y = r * 0.22;
    tip.add(end, pom);
    group.add(brim, cone, tip);
  } else if (kind === "pumpkin") {
    const r = unit * 0.24;
    const body = new THREE.Group();
    // žebra = šest zploštělých koulí dokola + střed
    for (let i = 0; i < 7; i += 1) {
      const lobe = new THREE.Mesh(new THREE.SphereGeometry(r * 0.62, 14, 10), std(ORANGE, { roughness: 0.6 }));
      if (i < 6) {
        const a = (i / 6) * Math.PI * 2;
        lobe.position.set(Math.cos(a) * r * 0.38, 0, Math.sin(a) * r * 0.38);
      }
      lobe.scale.set(1, 0.82, 1);
      body.add(lobe);
    }
    body.position.y = r * 0.5;
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.08, r * 0.13, r * 0.4, 8), std(STEM));
    stem.position.y = r * 1.0;
    stem.rotation.z = 0.25;
    // vyřezaný obličej svítí (bez tónování, jako oči draka); kouká dopředu (+z)
    const glow = new THREE.MeshBasicMaterial({ color: CARVE, toneMapped: false });
    const eye = (x) => {
      const m = new THREE.Mesh(new THREE.ConeGeometry(r * 0.16, r * 0.3, 3), glow);
      m.position.set(x, r * 0.62, r * 0.98);
      m.rotation.x = Math.PI / 2;
      return m;
    };
    const mouth = new THREE.Mesh(new THREE.BoxGeometry(r * 0.55, r * 0.1, r * 0.2), glow);
    mouth.position.set(0, r * 0.32, r * 0.92);
    group.add(body, stem, eye(-r * 0.22), eye(r * 0.22), mouth);
  } else if (kind === "fireworks") {
    const bursts = [];
    for (let b = 0; b < 3; b += 1) {
      const n = 18;
      const pos = new Float32Array(n * 3);
      const dirs = [];
      for (let i = 0; i < n; i += 1) {
        const a = (i / n) * Math.PI * 2;
        dirs.push([Math.cos(a), Math.sin(a), (i % 3 - 1) * 0.3]);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      const mat = new THREE.PointsMaterial({
        color: SPARKS[b % SPARKS.length], size: unit * 0.14, transparent: true, depthWrite: false,
        blending: THREE.AdditiveBlending, toneMapped: false,
      });
      const pts = new THREE.Points(geo, mat);
      pts.position.set((b - 1) * unit * 0.9, (b % 2) * unit * 0.45, -unit * 0.2);
      group.add(pts);
      bursts.push({ pts, dirs, pos, mat, offset: b * 0.37 });
    }
    const PERIOD = 1.8; // s na jeden výbuch
    const radius = unit * 0.55;
    update = (t) => {
      for (const { pts, dirs, pos, mat, offset } of bursts) {
        const k = ((t / PERIOD + offset) % 1 + 1) % 1; // 0..1
        const spread = radius * Math.sqrt(k);
        const sag = k * k * radius * 0.35; // jiskry klesají
        dirs.forEach(([x, y, z], i) => {
          pos[i * 3] = x * spread;
          pos[i * 3 + 1] = y * spread - sag;
          pos[i * 3 + 2] = z * spread;
        });
        pts.geometry.attributes.position.needsUpdate = true;
        mat.opacity = k < 0.1 ? k * 10 : Math.max(0, 1 - (k - 0.1) / 0.9);
      }
    };
    update(0);
  } else {
    throw new Error(`neznámý doplněk ${kind}`);
  }
  return { group, update, kind };
}

/** Uvolní geometrie a materiály doplňku. */
export function disposeAccessory(acc) {
  acc?.group.traverse((o) => {
    o.geometry?.dispose();
    o.material?.dispose();
  });
}
