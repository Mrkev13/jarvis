// MRK-175/178: 3D postavička Jarvise – malý kybernetický drak (three.js, model složený v kódu – žádné externí soubory).
// Výraz čte z data-mood tlačítka #jarvis (nastavuje mascot.js). Když WebGL nejde, zůstane SVG z MRK-17.
import * as THREE from "./vendor/three.module.min.js";

// svítí oči, reaktor a spáry; chyba = oranžovo-červená, spánek = tlumená tyrkysová
const MOOD_COLORS = {
  idle: 0x2ee6ff, thinking: 0x2ee6ff, success: 0x34d399, warning: 0xfbbf24, error: 0xff5a2e, sleep: 0x2ee6ff,
};
const FPS_ACTIVE = 30; // pohyb, změna výrazu, kurzor nad postavičkou
const FPS_IDLE = 15; // jen dýchání a mrkání
const HEAD_YAW = -0.4; // tělo je z profilu, hlava se trochu otáčí k divákovi

const jarvis = document.getElementById("jarvis");
const canvas = document.getElementById("jarvis3d");
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function glowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.35, "rgba(255,255,255,.35)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

function shadowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(0,0,0,.55)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

// jednoduché „studio“ pro odlesky (místo RoomEnvironment z addons, které potřebuje import map)
function studioEnvironment(renderer) {
  const env = new THREE.Scene();
  env.background = new THREE.Color(0x202634);
  const panel = (w, h, color, pos, look) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
    m.position.set(...pos);
    m.lookAt(...look);
    env.add(m);
  };
  panel(6, 3, 0xffffff, [0, 5, 3], [0, 0, 0]); // softbox shora zepředu
  panel(3, 4, 0xbfd4ff, [-5, 1, 2], [0, 0, 0]); // vlevo
  panel(2, 4, 0x2edcff, [5, 0, -2], [0, 0, 0]); // azurový okraj zprava zezadu
  panel(8, 8, 0x0b0f18, [0, -5, 0], [0, 0, 0]); // tmavá podlaha
  const pmrem = new THREE.PMREMGenerator(renderer);
  const tex = pmrem.fromScene(env, 0.04).texture;
  pmrem.dispose();
  return tex;
}

// ---------- stavební díly: hranaté pláty (ploché stínování), svítící spáry ----------
const UP = new THREE.Vector3(0, 1, 0);
const v3 = (x, y, z) => new THREE.Vector3(x, y, z);

// válec / kužel mezi dvěma body (málo stěn = hranatý plát)
function segment(a, b, r1, r2, mat, radial = 6) {
  const dir = b.clone().sub(a);
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r2, r1, dir.length(), radial), mat);
  m.position.copy(a).addScaledVector(dir, 0.5);
  m.quaternion.setFromUnitVectors(UP, dir.normalize());
  return m;
}

// trn / dráp / roh: kužel od základny `at` ve směru `dir`
function spike(at, dir, len, r, mat, radial = 4) {
  const d = dir.clone().normalize();
  const m = new THREE.Mesh(new THREE.ConeGeometry(r, len, radial), mat);
  m.position.copy(at).addScaledVector(d, len / 2);
  m.quaternion.setFromUnitVectors(UP, d);
  return m;
}

// svítící spára: tenká lišta mezi dvěma body
function strip(a, b, mat, w = 0.04) {
  const dir = b.clone().sub(a);
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, dir.length(), w * 0.6), mat);
  m.position.copy(a).addScaledVector(dir, 0.5);
  m.quaternion.setFromUnitVectors(UP, dir.normalize());
  return m;
}

// hranatý díl z ikosaedru
function plate(r, scale, pos, mat, detail = 1) {
  const m = new THREE.Mesh(new THREE.IcosahedronGeometry(r, detail), mat);
  m.scale.set(...scale);
  m.position.set(...pos);
  return m;
}

// křídlo jako skládaný papír: trojúhelníkové panely s jemnými přehyby (x ven, y nahoru)
const WING = {
  S: [0, 0, 0], E: [0.36, 0.66, 0.04], W: [0.78, 1.12, 0], T1: [1.42, 0.98, -0.05], V1: [1.08, 0.74, -0.12],
  T2: [1.38, 0.36, 0.07], V2: [0.98, 0.26, -0.08], T3: [0.92, -0.16, 0.02], V3: [0.46, -0.16, -0.05], B: [0.1, -0.3, 0],
};
function wingGeometry() {
  const tris = [
    ["W", "T1", "V1"], ["W", "V1", "T2"], ["W", "T2", "V2"], ["W", "V2", "T3"], ["E", "W", "T3"], ["E", "T3", "V3"],
    ["S", "E", "V3"], ["S", "V3", "B"],
  ];
  const pos = [];
  for (const t of tris) for (const k of t) pos.push(...WING[k]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

function build(renderer) {
  const scene = new THREE.Scene();
  scene.environment = studioEnvironment(renderer);

  const camera = new THREE.PerspectiveCamera(25, canvas.clientWidth / canvas.clientHeight, 0.1, 50);
  camera.position.set(0, 0.6, 9.6);
  camera.lookAt(0, -0.42, 0);

  scene.add(new THREE.HemisphereLight(0xe6efff, 0x10141c, 1.0));
  const key = new THREE.DirectionalLight(0xffffff, 2.4);
  key.position.set(3, 4, 5);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x9fb8ff, 0.8);
  fill.position.set(-4, 1, 3);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(MOOD_COLORS.idle, 3.6); // obrys v barvě výrazu – oddělí ho od tmavé plochy
  rim.position.set(-3, 2.5, -4);
  scene.add(rim);

  // grafitové pláty, tmavší klouby a membrána křídel
  const armor = new THREE.MeshStandardMaterial({
    color: 0x6a7380, roughness: 0.38, metalness: 0.7, flatShading: true, envMapIntensity: 0.85,
  });
  const dark = new THREE.MeshStandardMaterial({
    color: 0x23272f, roughness: 0.45, metalness: 0.7, flatShading: true, envMapIntensity: 0.7,
  });
  const membrane = new THREE.MeshStandardMaterial({
    color: 0x3a414b, roughness: 0.55, metalness: 0.5, flatShading: true, side: THREE.DoubleSide, envMapIntensity: 0.6,
  });
  const glowMat = new THREE.MeshBasicMaterial({ color: MOOD_COLORS.idle, toneMapped: false });
  const glowTex = glowTexture();
  const halo = (size, opacity = 0.55) => {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: MOOD_COLORS.idle, transparent: true, opacity, depthWrite: false,
      blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    sp.scale.set(size, size, 1);
    sp.userData.base = opacity;
    return sp;
  };
  const halos = [];

  const root = new THREE.Group();
  root.rotation.y = 0.85; // 3/4 pohled, hlava doprava
  root.position.x = 0.12;
  scene.add(root);

  // --- trup: sedí na zadních, kompaktní ---
  const torso = new THREE.Group();
  root.add(torso);
  torso.add(plate(1, [0.56, 0.72, 0.54], [0, -0.9, 0.1], armor)); // hrudník
  torso.add(plate(1, [0.64, 0.5, 0.72], [0, -1.44, -0.24], armor)); // břicho a boky
  for (const side of [-1, 1]) {
    torso.add(plate(0.5, [0.55, 0.7, 0.85], [side * 0.42, -1.5, -0.28], armor)); // stehna
    torso.add(plate(0.42, [0.78, 0.6, 0.78], [side * 0.44, -0.78, 0.2], armor, 0)); // ramenní pancíř
    const foot = v3(side * 0.56, -1.98, 0.1);
    torso.add(segment(v3(side * 0.55, -1.7, -0.18), foot, 0.15, 0.12, armor));
    for (const dx of [-0.07, 0.07]) torso.add(spike(foot.clone().add(v3(dx, -0.02, 0.06)), v3(dx, -0.12, 1), 0.13, 0.035, dark));
    // přední noha: rameno → loket → tlapa
    const sh = v3(side * 0.38, -0.82, 0.34);
    const el = v3(side * 0.41, -1.36, 0.5);
    const paw = v3(side * 0.37, -1.96, 0.58);
    torso.add(segment(sh, el, 0.15, 0.12, armor));
    torso.add(segment(el, paw, 0.12, 0.1, armor));
    torso.add(plate(0.13, [1, 0.85, 1], [el.x, el.y, el.z], dark, 0));
    const shin = plate(0.2, [0.75, 1.5, 0.8], [(el.x + paw.x) / 2, (el.y + paw.y) / 2 + 0.05, (el.z + paw.z) / 2 + 0.02], armor, 0);
    torso.add(shin); // pancíř předloktí
    torso.add(strip(el.clone().add(v3(0, -0.1, 0.1)), paw.clone().add(v3(0, 0.2, 0.1)), glowMat, 0.032));
    for (const dx of [-0.06, 0.06]) torso.add(spike(paw.clone().add(v3(dx, -0.01, 0.05)), v3(dx, -0.2, 1), 0.13, 0.032, dark));
    torso.add(strip(v3(side * 0.68, -0.68, 0.3), v3(side * 0.6, -0.68, 0.46), glowMat, 0.035)); // spára na rameni
  }

  // reaktor na hrudi: šestiúhelníkový prstenec + jádro
  const reactor = new THREE.Group();
  reactor.position.set(0, -0.82, 0.62);
  reactor.rotation.x = -0.15;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.13, 0.026, 4, 6), glowMat);
  ring.rotation.z = Math.PI / 6;
  const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.065, 0), glowMat);
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.19, 0.06, 6), dark);
  socket.rotation.x = Math.PI / 2;
  socket.position.z = -0.03;
  reactor.add(socket, ring, core);
  const reactorHalo = halo(0.95, 0.5);
  reactorHalo.position.z = 0.06;
  reactor.add(reactorHalo);
  halos.push(reactorHalo);
  torso.add(reactor);
  torso.add(strip(v3(-0.08, -0.64, 0.6), v3(-0.05, -0.42, 0.5), glowMat, 0.028)); // vedení k krku
  torso.add(strip(v3(0.08, -0.64, 0.6), v3(0.05, -0.42, 0.5), glowMat, 0.028));

  // --- ocas: stočený kolem tlap dopředu, končí plochou čepelí ---
  const tail = new THREE.Group();
  root.add(tail);
  const tailPts = [
    v3(0, -1.72, -0.68), v3(0.42, -1.88, -0.86), v3(0.86, -1.95, -0.62), v3(1.06, -1.97, -0.16), v3(1.0, -1.98, 0.32),
    v3(0.72, -1.98, 0.7), v3(0.34, -1.98, 0.86),
  ];
  for (let i = 0; i < tailPts.length - 1; i += 1) {
    const r1 = 0.21 - i * 0.026;
    const a = tailPts[i];
    const b = tailPts[i + 1];
    tail.add(segment(a, b, r1, r1 - 0.022, i % 2 ? dark : armor));
    if (i % 2 === 0) tail.add(spike(a.clone().lerp(b, 0.5).add(v3(0, r1 * 0.75, 0)), v3(0, 1, -0.3), 0.14 - i * 0.012, 0.04, dark));
    if (i === 2 || i === 4) {
      const mid = a.clone().lerp(b, 0.5);
      const out = v3(mid.x - 0.3, 0, mid.z - 0.1).normalize().multiplyScalar(r1 * 0.95);
      tail.add(strip(a.clone().lerp(b, 0.2).add(out), a.clone().lerp(b, 0.8).add(out), glowMat, 0.032));
    }
  }
  const tipBase = tailPts[tailPts.length - 1];
  const blade = spike(tipBase, tipBase.clone().sub(tailPts[tailPts.length - 2]), 0.32, 0.1, armor);
  blade.scale.z = 0.4;
  tail.add(blade);

  // --- křídla: složená za zády, při upozornění se roztáhnou ---
  const wings = [];
  const wingGeo = wingGeometry();
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.position.set(side * 0.34, -0.52, -0.3);
    torso.add(pivot);
    const wing = new THREE.Group();
    wing.scale.set(side, 1, 1);
    pivot.add(wing);
    wing.add(new THREE.Mesh(wingGeo, membrane));
    const p = (k) => v3(...WING[k]);
    wing.add(segment(p("S"), p("E"), 0.06, 0.05, dark, 5));
    wing.add(segment(p("E"), p("W"), 0.05, 0.04, dark, 5));
    for (const k of ["T1", "T2", "T3"]) wing.add(segment(p("W"), p(k), 0.028, 0.016, dark, 4));
    wing.add(strip(p("E").add(v3(0, 0, 0.05)), p("W").add(v3(0, 0, 0.05)), glowMat, 0.026)); // svítící hrana
    pivot.userData.side = side;
    wings.push(pivot);
  }

  // --- krk + hlava: jeden celek otočný u kořene krku (spánek = hlava dolů k tlapám) ---
  const neck = new THREE.Group();
  neck.position.set(0, -0.5, 0.12);
  root.add(neck);
  const neckPts = [v3(0, 0, 0), v3(0, 0.34, 0.14), v3(0, 0.66, 0.2)];
  for (let i = 0; i < neckPts.length - 1; i += 1) {
    neck.add(segment(neckPts[i], neckPts[i + 1], 0.27 - i * 0.03, 0.23 - i * 0.03, i % 2 ? armor : dark, 7));
    neck.add(spike(neckPts[i].clone().add(v3(0, 0.1, -0.17)), v3(0, 0.4, -1), 0.16, 0.045, dark));
  }
  neck.add(strip(v3(0, 0.08, 0.22), v3(0, 0.5, 0.34), glowMat, 0.03));

  const head = new THREE.Group();
  head.position.set(0, 0.92, 0.28);
  head.scale.setScalar(1.22);
  neck.add(head);
  const skull = new THREE.Mesh(new THREE.DodecahedronGeometry(0.34, 0), armor);
  skull.scale.set(1, 0.84, 1.08);
  head.add(skull);
  const snout = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.22, 0.6, 6), armor);
  snout.rotation.x = Math.PI / 2 + 0.1;
  snout.position.set(0, -0.07, 0.44);
  head.add(snout);
  const jaw = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.08, 0.5), dark);
  jaw.position.set(0, -0.19, 0.36);
  jaw.rotation.x = 0.1;
  head.add(jaw);
  head.add(strip(v3(0, 0.05, 0.62), v3(0, 0.2, 0.24), glowMat, 0.026)); // spára po čenichu
  // dva hladké rohy dozadu + malý hřebínek – žádné agresivní trny
  for (const side of [-1, 1]) {
    head.add(spike(v3(side * 0.16, 0.16, -0.08), v3(side * 0.28, 0.42, -1), 0.58, 0.075, dark, 5));
    head.add(spike(v3(side * 0.24, 0.0, -0.12), v3(side * 0.6, 0.1, -1), 0.26, 0.045, dark, 5));
  }

  // --- oči podle výrazu ---
  const EYE = { x: 0.19, y: 0.06, z: 0.27 };
  const eyeShapes = {};
  const groupOf = (...items) => {
    const g = new THREE.Group();
    g.add(...items);
    head.add(g);
    return g;
  };
  const both = (make) => [-1, 1].map((side) => {
    const g = make(side);
    g.position.set(side * EYE.x, EYE.y, EYE.z);
    g.rotation.y = side * 0.5; // po boku lebky
    return g;
  });
  const bar = (len, rot, w = 0.048) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(len, w, 0.03), glowMat);
    m.rotation.z = rot;
    return m;
  };
  const one = (...meshes) => {
    const g = new THREE.Group();
    g.add(...meshes);
    return g;
  };
  eyeShapes.idle = groupOf(...both((side) => one(bar(0.17, side * -0.18))));
  eyeShapes.warning = groupOf(...both(() => one(bar(0.17, 0, 0.07)))); // pozorně otevřené
  eyeShapes.thinking = groupOf(...both((side) => one(bar(side > 0 ? 0.11 : 0.17, side > 0 ? 0.25 : side * -0.18))));
  eyeShapes.success = groupOf(...both(() => {
    const arcM = new THREE.Mesh(new THREE.TorusGeometry(0.07, 0.024, 4, 10, Math.PI), glowMat);
    arcM.position.y = -0.03;
    return one(arcM);
  }));
  eyeShapes.error = groupOf(...both(() => one(bar(0.14, Math.PI / 4, 0.036), bar(0.14, -Math.PI / 4, 0.036))));
  eyeShapes.sleep = groupOf(...both(() => {
    const g = one(bar(0.15, 0, 0.022));
    g.children[0].position.y = -0.02; // zavřené
    return g;
  }));
  const eyeHalos = [-1, 1].map((side) => {
    const h = halo(0.45, 0.35);
    h.position.set(side * (EYE.x + 0.02), EYE.y, EYE.z + 0.04);
    head.add(h);
    halos.push(h);
    return h;
  });

  // přemýšlí: tři tečky; pozor: vykřičník; spánek: „z“
  const dots = new THREE.Group();
  for (let i = 0; i < 3; i += 1) {
    const d = new THREE.Mesh(new THREE.OctahedronGeometry(0.06, 0), glowMat);
    d.position.set(-0.5 + i * 0.2, 0.62 + i * 0.09, 0.05);
    dots.add(d);
  }
  head.add(dots);
  const bang = new THREE.Group();
  const bangBar = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.28, 0.05), glowMat);
  bangBar.position.y = 0.24;
  bang.add(bangBar, new THREE.Mesh(new THREE.OctahedronGeometry(0.06, 0), glowMat));
  bang.position.set(-0.5, 0.66, 0.05);
  bang.rotation.z = 0.2;
  head.add(bang);
  const zzz = new THREE.Group();
  [0.13, 0.09].forEach((size, i) => {
    const z = new THREE.Group();
    z.add(bar(size, 0, 0.026));
    z.add(bar(size * 1.3, 0.8, 0.026));
    z.add(bar(size, 0, 0.026));
    z.children[0].position.y = size * 0.5;
    z.children[2].position.y = -size * 0.5;
    z.position.set(-0.45 + i * 0.22, 0.4 + i * 0.22, 0);
    zzz.add(z);
  });
  scene.add(zzz); // nad hlavou ve scéně (hlava je ve spánku dole)
  zzz.position.set(-0.5, 0.15, 0.6);

  // měkký stín pod drakem
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.8, 1.0),
    new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -2.08;
  scene.add(shadow);

  return {
    scene, camera, root, torso, neck, head, wings, tail, rim, glowMat, halos, eyeShapes, eyeHalos, dots, bang, zzz,
    reactor, reactorHalo, shadow,
  };
}

function start() {
  let renderer;
  jarvis.classList.add("has-3d"); // canvas musí být vidět, aby měl rozměry
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  } catch {
    jarvis.classList.remove("has-3d"); // bez WebGL zůstává SVG
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const s = build(renderer);
  const color = new THREE.Color(MOOD_COLORS.idle);
  const target = new THREE.Color(MOOD_COLORS.idle);
  const lit = new THREE.Color();
  let mood = "";
  let moodSince = 0;
  let nextBlink = 2;
  let pointer = null; // {x, y} v rozsahu -1..1, když je kurzor nad oknem
  let lastFrame = -Infinity;
  let raf = 0; // běžící smyčka
  let stillRaf = 0; // jednorázový snímek při omezeném pohybu
  // plynulé přechody póz (0..1): spánek = stočený, pozor = zvednutá hlava a roztažená křídla
  const pose = { sleep: 0, alert: 0 };
  const poseTarget = () => ({ sleep: mood === "sleep" ? 1 : 0, alert: mood === "warning" ? 1 : 0 });
  const settle = () => Object.assign(pose, poseTarget());

  const moodOf = () => (MOOD_COLORS[jarvis.dataset.mood] !== undefined ? jarvis.dataset.mood : "idle");
  const applyMood = (t) => {
    const m = moodOf();
    if (m === mood) return;
    mood = m;
    moodSince = t;
    target.setHex(MOOD_COLORS[m]);
    for (const g of Object.values(s.eyeShapes)) g.visible = false;
    s.eyeShapes[m].visible = true;
    s.dots.visible = m === "thinking";
    s.bang.visible = m === "warning";
    s.zzz.visible = m === "sleep";
  };

  // vykreslí jeden snímek; nic neplánuje (plánuje jen smyčka `loop`)
  const draw = (now) => {
    const t = now / 1000;
    applyMood(t);
    const sinceMood = t - moodSince;
    const busy = pointer || sinceMood < 2.5 || mood === "thinking";
    if (now - lastFrame < 1000 / (busy ? FPS_ACTIVE : FPS_IDLE)) return;
    lastFrame = now;

    const goal = poseTarget();
    pose.sleep += (goal.sleep - pose.sleep) * 0.08;
    pose.alert += (goal.alert - pose.alert) * 0.15;
    const { sleep, alert } = pose;

    // barva a pulz: reaktor dýchá, při přemýšlení pulzuje rychleji, ve spánku tlumeně
    color.lerp(target, 0.15);
    const pulse = mood === "thinking" ? 0.5 + 0.5 * Math.sin(t * 6) : 0.5 + 0.5 * Math.sin(t * (sleep > 0.5 ? 0.9 : 1.6));
    const level = (mood === "thinking" ? 0.7 + 0.3 * pulse : 0.9 + 0.1 * pulse) * (1 - sleep * 0.55);
    lit.copy(color).multiplyScalar(level);
    s.glowMat.color.copy(lit);
    s.rim.color.copy(color);
    s.rim.intensity = 3.6 * (1 - sleep * 0.5);
    for (const h of s.halos) {
      h.material.color.copy(color);
      h.material.opacity = h.userData.base * level;
    }
    s.reactorHalo.material.opacity = (0.3 + 0.35 * pulse) * (1 - sleep * 0.5);
    s.reactor.children[2].scale.setScalar(0.85 + 0.25 * pulse); // jádro

    // dýchání
    const breath = Math.sin(t * (sleep > 0.5 ? 0.9 : 1.6));
    s.root.position.y = breath * 0.02 * (1 - sleep);
    s.torso.scale.set(1 + breath * 0.012, 1 + breath * 0.016 - sleep * 0.08, 1 + breath * 0.012);
    s.torso.position.y = -sleep * 0.12;

    // krk: ve spánku dolů a dopředu k tlapám, při upozornění nahoru
    s.neck.rotation.x = sleep * 0.95 - alert * 0.18;
    s.neck.position.y = -0.5 - sleep * 0.22;

    // hlava: za kurzorem, jinak se lehce rozhlíží (ve spánku klid)
    const awake = 1 - sleep;
    const yaw = HEAD_YAW + (pointer ? pointer.x * 0.5 : Math.sin(t * 0.45) * 0.2) * awake;
    const pitch = (pointer ? pointer.y * 0.25 : Math.sin(t * 0.31) * 0.05) * awake - sleep * 0.75 - alert * 0.1; // ve spánku hlava vodorovně na tlapách
    s.head.rotation.y += (yaw - s.head.rotation.y) * 0.12;
    s.head.rotation.x += (pitch - s.head.rotation.x) * 0.12;
    s.head.rotation.z = (mood === "thinking" ? 0.16 : Math.sin(t * 0.6) * 0.03) * awake;

    // křídla: složená, při upozornění roztažená, při úspěchu mávnou; ve spánku přitisknutá
    let flap = Math.sin(t * 1.6 + 0.8) * 0.03 * awake;
    if (mood === "success" && sinceMood < 1.4) flap += Math.sin((sinceMood / 1.4) * Math.PI * 3) * 0.3 * (1 - sinceMood / 1.4);
    for (const w of s.wings) {
      const side = w.userData.side;
      // y: odklon dozadu (upozornění = roztažení do stran), z: zvednutí špičky
      w.rotation.set(-0.25 + sleep * 0.15, side * (0.95 - alert * 0.55 + sleep * 0.25), side * (0.22 + flap + alert * 0.3 - sleep * 0.85));
    }

    // ocas se líně vlní, ve spánku se přitáhne
    s.tail.rotation.y = Math.sin(t * 0.9) * 0.05 * awake + sleep * 0.08;

    // reakce na nový výraz
    if (mood === "error" && sinceMood < 0.8) s.head.rotation.y += Math.sin(sinceMood * 30) * 0.14 * (1 - sinceMood / 0.8);
    if (mood === "success" && sinceMood < 0.6) s.root.position.y += Math.sin((sinceMood / 0.6) * Math.PI) * 0.18;

    // mrkání (jen otevřené oči)
    let open = 1;
    if (mood === "idle" || mood === "thinking" || mood === "warning") {
      if (t > nextBlink) nextBlink = t + 3 + Math.random() * 4;
      const left = nextBlink - t;
      if (left < 0.14) open = Math.max(0.12, Math.abs(left - 0.07) / 0.07);
    }
    for (const [m, g] of Object.entries(s.eyeShapes)) if (m !== "sleep") g.scale.y = open;
    for (const h of s.eyeHalos) h.material.opacity *= open;

    s.dots.children.forEach((d, i) => {
      d.position.y = 0.62 + i * 0.09 + Math.max(0, Math.sin(t * 5 - i * 0.7)) * 0.1;
    });
    s.bang.position.y = 0.66 + Math.sin(t * 3) * 0.04;
    s.zzz.children.forEach((z, i) => {
      const k = (t * 0.35 + i * 0.5) % 1;
      z.position.y = 0.4 + i * 0.22 + k * 0.25;
      z.scale.setScalar(0.8 + k * 0.4);
    });

    renderer.render(s.scene, s.camera);
  };
  const loop = (now) => {
    raf = requestAnimationFrame(loop);
    draw(now);
  };

  const stop = () => {
    cancelAnimationFrame(raf);
    cancelAnimationFrame(stillRaf);
    raf = 0;
    stillRaf = 0;
  };
  const run = () => {
    if (!raf && !document.hidden) raf = requestAnimationFrame(loop);
  };
  // omezit pohyb: jeden snímek na změnu výrazu, žádná smyčka
  const still = () => {
    stop();
    lastFrame = -Infinity;
    if (document.hidden) return;
    stillRaf = requestAnimationFrame((now) => {
      stillRaf = 0;
      draw(now); // nastaví výraz a cílovou barvu
      color.copy(target);
      settle(); // póza rovnou v cíli (spánek, pozor)
      lastFrame = -Infinity;
      draw(now); // vykreslí ho rovnou v cílové barvě
    });
  };
  const update = () => (reduceMotion.matches ? still() : run());

  // mascot.js zapisuje data-mood při každém dotazu na stav, i beze změny – kreslit jen při skutečné změně
  new MutationObserver(() => reduceMotion.matches && moodOf() !== mood && still()).observe(jarvis, { attributes: true, attributeFilter: ["data-mood"] });
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : update()));
  reduceMotion.addEventListener("change", update);
  jarvis.addEventListener("pointermove", (e) => {
    const r = jarvis.getBoundingClientRect();
    pointer = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: ((e.clientY - r.top) / r.height) * 2 - 1 };
  });
  jarvis.addEventListener("pointerleave", () => {
    pointer = null;
  });
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    stop();
    jarvis.classList.remove("has-3d"); // zpátky na SVG
  });

  update();
}

start();
