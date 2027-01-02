// MRK-243: inventář doplňků a vzhled bidýlka (rozšíření MRK-214 / MRK-215).
// - Doplněk na hlavě: `auto` = sezónní podle data (jako dosud), `none` = základní model, jinak předmět z inventáře
//   (čepice, dýně, koruna, sluchátka). Koruna a sluchátka se odemykají odznaky – zamčené pošle agent jako `auto`.
// - Bidýlko: `none` (výchozí, beze změny), `ring`, `pad`, `branch` – kosmetika pod drakem, jen když sedí doma.
// Všechno jsou malé modely složené za běhu; geometrie draka (GLB) se nemění. Okno je vyřazuje z masky
// průchozího kliknutí (mascot3d.js), takže hitbox zůstane stejný. Seznamy musí sedět s agent-core/src/wardrobe.rs.

import { buildAccessory, seasonWanted } from "./dragon-season.js";

export const ACCESSORY_CHOICES = ["auto", "none", "hat", "pumpkin", "crown", "headset"];
export const HEAD_ITEMS = ["hat", "pumpkin", "crown", "headset"];
export const PERCHES = ["none", "ring", "pad", "branch"];

/** Doplněk k zobrazení: volba z nastavení, sezónní přepínač (`on`/`off`) a dnešní datum (Praha). */
export function accessoryWanted(choice, seasonSetting, iso) {
  if (choice === "none") return null;
  if (HEAD_ITEMS.includes(choice)) return choice;
  return seasonWanted(seasonSetting, iso); // auto i neznámá hodnota
}

/** Vzhled bidýlka z nastavení (neznámý = žádné). */
export function perchKind(value) {
  return PERCHES.includes(value) && value !== "none" ? value : null;
}

/** Bidýlko je vidět jen doma: v klidu a bez důvodu cesty (na výletě k oknu drak sedí jinde). */
export function perchVisible(phase, reason) {
  return (phase || "rest") === "rest" && !reason;
}

const GOLD = 0xffc94d;
const GEM = 0x5ee0ff;
const DARK = 0x1d2430;
const BARK = 0x6b4a2b;
const LEAF = 0x4f8a3a;
const HOLO = 0x5ee0ff;

const std = (THREE, color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0, ...extra });

/**
 * Koruna a sluchátka pro buildAccessory (dragon-season.js): stejné souřadnice jako čepice – `unit` = šířka hlavy,
 * dno v y = 0 na temeni. Vrací skupinu.
 */
export function buildHeadItem(THREE, kind, unit) {
  const group = new THREE.Group();
  if (kind === "crown") {
    const r = unit * 0.2;
    const gold = std(THREE, GOLD, { metalness: 0.7, roughness: 0.3, emissive: GOLD, emissiveIntensity: 0.25 });
    const band = new THREE.Mesh(new THREE.CylinderGeometry(r, r * 1.05, r * 0.45, 20, 1, true), gold);
    band.material.side = THREE.DoubleSide;
    band.position.y = r * 0.22;
    group.add(band);
    for (let i = 0; i < 5; i += 1) {
      const a = (i / 5) * Math.PI * 2;
      const spike = new THREE.Mesh(new THREE.ConeGeometry(r * 0.22, r * 0.55, 4), gold);
      spike.position.set(Math.cos(a) * r * 0.95, r * 0.7, Math.sin(a) * r * 0.95);
      group.add(spike);
    }
    const gem = new THREE.Mesh(new THREE.OctahedronGeometry(r * 0.16), new THREE.MeshBasicMaterial({ color: GEM, toneMapped: false }));
    gem.position.set(0, r * 0.25, r * 1.02);
    group.add(gem);
  } else if (kind === "headset") {
    const r = unit * 0.36;
    const dark = std(THREE, DARK, { metalness: 0.4, roughness: 0.45 });
    // oblouk přes temeno (z ucha do ucha, v rovině x–y)
    const arc = new THREE.Mesh(new THREE.TorusGeometry(r, r * 0.07, 6, 24, Math.PI), dark);
    arc.position.y = -r * 0.35;
    group.add(arc);
    const light = new THREE.MeshBasicMaterial({ color: HOLO, toneMapped: false });
    for (const side of [-1, 1]) {
      const cup = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.26, r * 0.26, r * 0.16, 16), dark);
      cup.rotation.z = Math.PI / 2;
      cup.position.set(side * r, -r * 0.35, 0);
      const led = new THREE.Mesh(new THREE.TorusGeometry(r * 0.2, r * 0.03, 4, 16), light);
      led.rotation.y = Math.PI / 2;
      led.position.set(side * (r + r * 0.09), -r * 0.35, 0);
      group.add(cup, led);
    }
  } else {
    throw new Error(`neznámý předmět ${kind}`);
  }
  return group;
}

/**
 * Doplněk podle druhu: sezónní (čepice, dýně, ohňostroj) staví dragon-season.js, koruna a sluchátka tady.
 * Vrací { group, update, kind } – úklid přes disposeAccessory (dragon-season.js).
 */
export function buildWearable(THREE, kind, unit) {
  if (kind !== "crown" && kind !== "headset") return buildAccessory(THREE, kind, unit);
  const group = buildHeadItem(THREE, kind, unit);
  group.name = `Item_${kind}`;
  return { group, update: () => {}, kind };
}

/**
 * Bidýlko pod drakem. `unit` = šířka draka (world), počátek = střed pod nohama (horní plocha v y = 0).
 * Vrací { group, update(t), kind } jako sezónní doplněk; `update` jen jemně pulzuje hologram (prsten).
 */
export function buildPerch(THREE, kind, unit) {
  const group = new THREE.Group();
  group.name = `Perch_${kind}`;
  let update = () => {};
  if (kind === "ring") {
    const mat = new THREE.MeshBasicMaterial({ color: HOLO, transparent: true, opacity: 0.7, depthWrite: false, toneMapped: false });
    const outer = new THREE.Mesh(new THREE.TorusGeometry(unit * 0.5, unit * 0.012, 4, 48), mat);
    const inner = new THREE.Mesh(new THREE.TorusGeometry(unit * 0.38, unit * 0.006, 4, 48), mat);
    for (const m of [outer, inner]) m.rotation.x = Math.PI / 2;
    group.add(outer, inner);
    update = (t) => {
      mat.opacity = 0.55 + Math.sin(t * 1.6) * 0.15;
      inner.rotation.z = t * 0.4;
    };
  } else if (kind === "pad") {
    const plate = new THREE.Mesh(new THREE.CylinderGeometry(unit * 0.42, unit * 0.46, unit * 0.06, 6), std(THREE, DARK, { metalness: 0.5, roughness: 0.4 }));
    plate.position.y = -unit * 0.03;
    const edge = new THREE.Mesh(new THREE.TorusGeometry(unit * 0.42, unit * 0.01, 4, 6), new THREE.MeshBasicMaterial({ color: HOLO, toneMapped: false }));
    edge.rotation.x = Math.PI / 2;
    edge.rotation.z = Math.PI / 6;
    group.add(plate, edge);
  } else if (kind === "branch") {
    const bark = std(THREE, BARK, { roughness: 0.9 });
    const log = new THREE.Mesh(new THREE.CylinderGeometry(unit * 0.05, unit * 0.06, unit * 0.95, 10), bark);
    log.rotation.z = Math.PI / 2;
    log.position.y = -unit * 0.05;
    const twig = new THREE.Mesh(new THREE.CylinderGeometry(unit * 0.015, unit * 0.025, unit * 0.22, 6), bark);
    twig.position.set(-unit * 0.36, 0, 0);
    twig.rotation.z = 0.7;
    const leaf = new THREE.Mesh(new THREE.SphereGeometry(unit * 0.05, 8, 6), std(THREE, LEAF));
    leaf.scale.set(1, 0.4, 0.6);
    leaf.position.set(-unit * 0.43, unit * 0.08, 0);
    group.add(log, twig, leaf);
  } else {
    throw new Error(`neznámé bidýlko ${kind}`);
  }
  update(0);
  return { group, update, kind };
}

/** Uvolní geometrie a materiály bidýlka. */
export function disposePerch(perch) {
  perch?.group.traverse((o) => {
    o.geometry?.dispose();
    o.material?.dispose();
  });
}
