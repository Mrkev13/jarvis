// Záběr kamery na draka (MRK-179). Čisté funkce bez DOM – runtime (mascot3d.js) i test (dragon.test.mjs)
// počítají záběr stejně. THREE se předává zvenku: v aplikaci vendor build, v testu balíček z npm.

export const FIT_STEP = 4; // každý n-tý vrchol
export const FIT_SAMPLES = 12; // časů na klip – drak se musí vejít po celou dobu akce, ne jen na jejím začátku
export const VIEW_YAW = 0.62; // 3/4 pohled: tělo natočené doprava
export const CAMERA_FOV = 24;
export const CAMERA_DIR = [0, 0.16, 1]; // směr od draka ke kameře (mírně shora)
export const FIT_NDC = [-0.95, 0.95, -0.96, 0.74]; // cílové okno (x min/max, y min/max); nahoře místo na ukazatele

/** Časy vzorkování klipu: začátek, mezilehlé časy a (těsně před) konec. */
export function sampleTimes(duration, samples = FIT_SAMPLES) {
  const out = [];
  for (let k = 0; k <= samples; k += 1) out.push(Math.min(k / samples, 0.999) * duration);
  return out;
}

/**
 * Projde všechny přehrávané akce v jejich průběhu a vrátí body modelu ve světových souřadnicích
 * (plochě [x, y, z, x, y, z, …]). `onPose(action, t)` se volá po nastavení každé pózy.
 */
export function collectFitPoints(THREE, { scene, mixer, model, actions, step = FIT_STEP, samples = FIT_SAMPLES, onPose }) {
  const pts = [];
  const v = new THREE.Vector3();
  for (const action of actions) {
    for (const t of sampleTimes(action.getClip().duration, samples)) {
      mixer.stopAllAction();
      action.reset().play();
      mixer.setTime(t);
      scene.updateMatrixWorld(true);
      if (onPose) onPose(action, t);
      model.traverse((o) => {
        if (!o.isMesh) return;
        const pos = o.geometry.attributes.position;
        for (let i = 0; i < pos.count; i += step) {
          v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
          pts.push(v.x, v.y, v.z);
        }
      });
    }
  }
  mixer.stopAllAction();
  return pts;
}

/** NDC obálka bodů pro danou kameru: [minX, maxX, minY, maxY]. */
export function projectBounds(THREE, camera, pts) {
  const p = new THREE.Vector3();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 3) {
    p.set(pts[i], pts[i + 1], pts[i + 2]).project(camera);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return [minX, maxX, minY, maxY];
}

/**
 * Nastaví kameru tak, aby body vyplnily cílové okno FIT_NDC. Zaostřuje se na skutečné body modelu, ne na rohy
 * obálky – drak tak vyplní plátno a nezůstává kolem něj prázdný okraj.
 */
export function fitCamera(THREE, camera, pts, { center, dist, dir, ndc = FIT_NDC }) {
  const aim = center.clone();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const [, xHigh, yLow, yHigh] = ndc;
  for (let i = 0; i < 6; i += 1) {
    camera.position.copy(aim).addScaledVector(dir, dist);
    camera.lookAt(aim);
    camera.updateMatrixWorld(true);
    const [minX, maxX, minY, maxY] = projectBounds(THREE, camera, pts);
    // posun středu záběru na střed cílového okna a vzdálenost podle rozměru (dlouhé ohnisko → téměř lineární)
    const halfH = dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    right.setFromMatrixColumn(camera.matrixWorld, 0);
    up.setFromMatrixColumn(camera.matrixWorld, 1);
    aim.addScaledVector(right, ((minX + maxX) / 2) * halfH * camera.aspect);
    aim.addScaledVector(up, ((minY + maxY) / 2 - (yLow + yHigh) / 2) * halfH);
    dist *= Math.max((maxX - minX) / (2 * xHigh), (maxY - minY) / (yHigh - yLow));
  }
  camera.position.copy(aim).addScaledVector(dir, dist);
  camera.lookAt(aim);
  camera.updateMatrixWorld(true);
  return camera;
}
