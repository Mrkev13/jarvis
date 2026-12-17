// MRK-178: stavební díly modelu draka – hladké tvary s plynulými normálami a zkosené (bevel) pláty.
// Čistá geometrie (three.js), běží v Node i v prohlížeči.
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { mergeGeometries, mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";

export const v3 = (x, y, z) => new THREE.Vector3(x, y, z);

/**
 * Zužující se trubice po hladké křivce (krk, rohy, končetiny, kosti křídel).
 * radius(t) pro t 0..1, průřez je elipsa: `width` × `depth` násobky poloměru. Šířka míří podél `side`
 * (vektor kolmý k ose, výchozí X), takže se průřez po křivce nekroutí. Konce mají zaoblená víčka.
 */
export function taperTube(points, radius, { radial = 12, segments = 16, width = 1, depth = 1, side = v3(1, 0, 0), capStart = true, capEnd = true } = {}) {
  const curve = new THREE.CatmullRomCurve3(points, false, "centripetal");
  const pos = [];
  const idx = [];
  const ring = (c, tangent, r) => {
    let s = side.clone().addScaledVector(tangent, -tangent.dot(side));
    if (s.lengthSq() < 1e-6) s = v3(0, 0, 1).addScaledVector(tangent, -tangent.z);
    s.normalize();
    const o = new THREE.Vector3().crossVectors(tangent, s).normalize();
    const start = pos.length / 3;
    for (let k = 0; k < radial; k += 1) {
      const a = (k / radial) * Math.PI * 2;
      const p = c.clone().addScaledVector(s, Math.cos(a) * r * width).addScaledVector(o, Math.sin(a) * r * depth);
      pos.push(p.x, p.y, p.z);
    }
    return start;
  };
  const rings = [];
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    rings.push(ring(curve.getPointAt(t), curve.getTangentAt(t).normalize(), Math.max(radius(t), 1e-4)));
  }
  for (let i = 0; i < segments; i += 1) {
    for (let k = 0; k < radial; k += 1) {
      const a = rings[i] + k;
      const b = rings[i] + ((k + 1) % radial);
      const c = rings[i + 1] + k;
      const d = rings[i + 1] + ((k + 1) % radial);
      idx.push(a, c, b, b, c, d);
    }
  }
  const cap = (ringStart, t, dirSign) => {
    const c = curve.getPointAt(t);
    const tan = curve.getTangentAt(t).normalize().multiplyScalar(dirSign);
    const tip = c.clone().addScaledVector(tan, radius(t) * 0.45 * Math.min(width, depth));
    const ti = pos.length / 3;
    pos.push(tip.x, tip.y, tip.z);
    for (let k = 0; k < radial; k += 1) {
      const a = ringStart + k;
      const b = ringStart + ((k + 1) % radial);
      if (dirSign > 0) idx.push(a, b, ti);
      else idx.push(b, a, ti);
    }
  };
  if (capStart) cap(rings[0], 0, -1);
  if (capEnd) cap(rings[segments], 1, 1);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/**
 * Zakřivený pancéřový plát: výseč trubice kolem křivky (úhel a0..a1 kolem osy) s tloušťkou `thick`.
 * Úhel 0 míří podél `side`, π/2 podél tangent × side. Vnější plocha je hladká, hrany ostré (samostatné normály),
 * takže plát čte jako samostatný díl pancíře, který sedí na těle a překrývá sousedy.
 */
export function armorBand(points, radius, { a0 = -1, a1 = 1, thick = 0.02, width = 1, depth = 1, side = v3(1, 0, 0), arcSeg = 10, segments = 8 } = {}) {
  const curve = new THREE.CatmullRomCurve3(points, false, "centripetal");
  const outer = [];
  const inner = [];
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    const c = curve.getPointAt(t);
    const tan = curve.getTangentAt(t).normalize();
    let s = side.clone().addScaledVector(tan, -tan.dot(side));
    if (s.lengthSq() < 1e-6) s = v3(0, 0, 1);
    s.normalize();
    const o = new THREE.Vector3().crossVectors(tan, s).normalize();
    const r = Math.max(radius(t), 1e-3);
    const ro = [];
    const ri = [];
    for (let k = 0; k <= arcSeg; k += 1) {
      const a = a0 + ((a1 - a0) * k) / arcSeg;
      const dir = (rr) => c.clone().addScaledVector(s, Math.cos(a) * rr * width).addScaledVector(o, Math.sin(a) * rr * depth);
      ro.push(dir(r));
      ri.push(dir(Math.max(r - thick, 1e-3)));
    }
    outer.push(ro);
    inner.push(ri);
  }
  const grid = (rows, flip) => {
    const pos = [];
    const idx = [];
    const w = rows[0].length;
    rows.forEach((row) => row.forEach((p) => pos.push(p.x, p.y, p.z)));
    for (let i = 0; i < rows.length - 1; i += 1) {
      for (let k = 0; k < w - 1; k += 1) {
        const a = i * w + k;
        const b = a + 1;
        const c = a + w;
        const d = c + 1;
        if (flip) idx.push(a, b, c, b, d, c);
        else idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  };
  const strip = (a, b, flip) => grid([a, b], flip); // hrana mezi vnější a vnitřní plochou
  const parts = [grid(outer, false), grid(inner, true)];
  parts.push(strip(outer.map((r) => r[0]), inner.map((r) => r[0]), false));
  parts.push(strip(outer.map((r) => r[r.length - 1]), inner.map((r) => r[r.length - 1]), true));
  parts.push(strip(outer[0], inner[0], true));
  parts.push(strip(outer[outer.length - 1], inner[inner.length - 1], false));
  return merge(parts);
}

/** Zkosený (bevel) pancéřový plát – kvádr se zaoblenými hranami. */
export function plate(w, h, d, bevel = 0.02, segments = 1) {
  return new RoundedBoxGeometry(w, h, d, segments, Math.min(bevel, w / 2.2, h / 2.2, d / 2.2));
}

/**
 * Tvarovaný plát: 2D obrys (pole [x, y]) vytažený do tloušťky `depth` se zkosením. Leží v rovině XY, tloušťka do +Z.
 * Malé hrany = jemný bevel, ploché plochy zůstanou ostré (čistý „mechanický“ vzhled).
 */
export function shapedPlate(outline, depth, bevel = 0.012) {
  const shape = new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x, y)));
  const g = new THREE.ExtrudeGeometry(shape, {
    depth, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 1, curveSegments: 4,
  });
  g.translate(0, 0, -depth / 2);
  return g;
}

/** Obrys z hladké uzavřené křivky (pro oči, čepel ocasu, štíty). */
export function smoothOutline(points, samples = 24) {
  const c = new THREE.SplineCurve(points.map(([x, y]) => new THREE.Vector2(x, y)));
  return c.getSpacedPoints(samples).slice(0, -1).map((p) => [p.x, p.y]);
}

/** Rotační těleso z profilu [[r, y], …] kolem osy Y (prstence, objímky, články ocasu). */
export function lathe(profile, segments = 24) {
  const g = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), segments);
  return g;
}

/** Část koule (ramenní a stehenní kryty): theta/phi v radiánech, škálování na elipsoid. */
export function shell(r, scale, phiStart, phiLength, thetaStart, thetaLength, segs = 20) {
  const g = new THREE.SphereGeometry(r, segs, Math.ceil(segs * 0.75), phiStart, phiLength, thetaStart, thetaLength);
  g.scale(...scale);
  return g;
}

/** Natočí geometrii tak, aby její osa +Y mířila ve směru `dir`, a posune ji do `at`. */
export function orient(g, dir, at = v3(0, 0, 0)) {
  const q = new THREE.Quaternion().setFromUnitVectors(v3(0, 1, 0), dir.clone().normalize());
  g.applyQuaternion(q);
  g.translate(at.x, at.y, at.z);
  return g;
}

/** Plát mezi dvěma body (osa Y plátu = spojnice). */
export function plateBetween(a, b, w, d, bevel = 0.02) {
  const dir = b.clone().sub(a);
  const g = plate(w, dir.length(), d, bevel);
  return orient(g, dir, a.clone().addScaledVector(dir, 0.5));
}

/** Zrcadlí geometrii podle roviny YZ (levá ↔ pravá strana) a otočí pořadí trojúhelníků, aby normály mířily ven. */
export function mirrorX(g) {
  const m = g.clone();
  m.scale(-1, 1, 1);
  if (m.index) {
    const a = m.index.array;
    for (let i = 0; i < a.length; i += 3) [a[i + 1], a[i + 2]] = [a[i + 2], a[i + 1]];
    m.index.needsUpdate = true;
  } else {
    const p = m.attributes.position;
    for (let i = 0; i < p.count; i += 3) {
      for (const attr of Object.values(m.attributes)) {
        const n = attr.itemSize;
        for (let k = 0; k < n; k += 1) {
          const t = attr.array[(i + 1) * n + k];
          attr.array[(i + 1) * n + k] = attr.array[(i + 2) * n + k];
          attr.array[(i + 2) * n + k] = t;
        }
      }
    }
  }
  m.computeVertexNormals();
  return m;
}

/** Sloučí díly stejného materiálu do jedné geometrie (méně draw callů) – jen pozice a normály. */
export function merge(geos) {
  const clean = geos.map((g) => {
    const c = g.index ? g.toNonIndexed() : g.clone();
    for (const name of Object.keys(c.attributes)) if (name !== "position" && name !== "normal") c.deleteAttribute(name);
    return c;
  });
  const merged = mergeGeometries(clean, false);
  return mergeVertices(merged, 1e-5);
}

export function triangles(g) {
  return g.index ? g.index.count / 3 : g.attributes.position.count / 3;
}
