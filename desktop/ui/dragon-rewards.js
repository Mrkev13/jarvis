// MRK-215: odznaky draka za úspěšný minulý týden (počítá Hub, posílá kanál událostí; agent → data-rewards).
// - `habits` (návyky bez vynechání): svítící zlatá spára kolem reaktoru;
// - `games` (M-ko ve hrách): malá zlatá hvězda vedle reaktoru.
// Obojí je malý model v souřadnicích uzlu Reactor (jednotky modelu draka, scripts/dragon/model.mjs: objímka
// reaktoru má poloměr 0,148). Geometrie draka se nemění.

export const BADGE_KINDS = ["habits", "games"];
const GOLD = 0xffc94d;

/** „games,habits“ z data-rewards → známé druhy (neznámé zahodí, bez opakování). */
export function parseRewards(text) {
  const seen = new Set();
  for (const k of String(text || "").split(",")) if (BADGE_KINDS.includes(k.trim())) seen.add(k.trim());
  return BADGE_KINDS.filter((k) => seen.has(k));
}

export function buildBadge(THREE, kind) {
  const group = new THREE.Group();
  group.name = `Badge_${kind}`;
  const glow = new THREE.MeshBasicMaterial({ color: GOLD, toneMapped: false });
  if (kind === "habits") {
    const seam = new THREE.Mesh(new THREE.TorusGeometry(0.163, 0.007, 6, 48), glow);
    seam.position.z = 0.012;
    group.add(seam);
  } else if (kind === "games") {
    const shape = new THREE.Shape();
    const R = 0.06;
    for (let i = 0; i < 10; i += 1) {
      const r = i % 2 ? R * 0.45 : R;
      const a = Math.PI / 2 + (i / 10) * Math.PI * 2;
      if (i === 0) shape.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else shape.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    shape.closePath();
    const star = new THREE.Mesh(
      new THREE.ExtrudeGeometry(shape, { depth: 0.012, bevelEnabled: true, bevelThickness: 0.004, bevelSize: 0.004, bevelSegments: 1 }),
      new THREE.MeshStandardMaterial({ color: GOLD, emissive: GOLD, emissiveIntensity: 0.6, metalness: 0.6, roughness: 0.35 }),
    );
    star.position.set(-0.235, 0.12, -0.01);
    star.rotation.z = 0.15;
    group.add(star);
  } else {
    throw new Error(`neznámý odznak ${kind}`);
  }
  return group;
}

export function disposeBadge(group) {
  group?.traverse((o) => {
    o.geometry?.dispose();
    o.material?.dispose();
  });
}
