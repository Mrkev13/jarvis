// MRK-175: 3D postavička Jarvise (three.js, model složený v kódu – žádné externí soubory).
// Výraz čte z data-mood tlačítka #jarvis (nastavuje mascot.js). Když WebGL nejde, zůstane SVG z MRK-17.
import * as THREE from "./vendor/three.module.min.js";

const MOOD_COLORS = { idle: 0x2edcff, thinking: 0x2edcff, success: 0x34d399, warning: 0xfbbf24, error: 0xfb7185 };
const FPS_ACTIVE = 30; // pohyb, změna výrazu, kurzor nad postavičkou
const FPS_IDLE = 15; // jen vznášení a mrkání
const SHELL = 0xe9eef5; // světlý lesklý plášť – vidět na tmavé i světlé ploše
const DARK = 0x0a0f1a;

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

function build(renderer) {
  const scene = new THREE.Scene();
  scene.environment = studioEnvironment(renderer);

  const camera = new THREE.PerspectiveCamera(26, canvas.clientWidth / canvas.clientHeight, 0.1, 50);
  camera.position.set(0, 0.1, 9.6);
  camera.lookAt(0, -0.4, 0);

  scene.add(new THREE.HemisphereLight(0xe8f0ff, 0x1a2233, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(2.5, 3.5, 4);
  scene.add(key);
  const rim = new THREE.DirectionalLight(MOOD_COLORS.idle, 3.2); // obrys v barvě výrazu
  rim.position.set(-3, 1.5, -3.5);
  scene.add(rim);

  const shell = new THREE.MeshPhysicalMaterial({
    color: SHELL, roughness: 0.32, metalness: 0.05, clearcoat: 1, clearcoatRoughness: 0.12, envMapIntensity: 0.9,
  });
  const dark = new THREE.MeshPhysicalMaterial({
    color: DARK, roughness: 0.12, metalness: 0.3, clearcoat: 1, clearcoatRoughness: 0.05, envMapIntensity: 1.2,
  });
  const joint = new THREE.MeshStandardMaterial({ color: 0x2a3446, roughness: 0.5, metalness: 0.4 });
  const glowMat = new THREE.MeshBasicMaterial({ color: MOOD_COLORS.idle, toneMapped: false });
  const glowTex = glowTexture();
  const halo = (size, opacity = 0.55) => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: MOOD_COLORS.idle, transparent: true, opacity, depthWrite: false,
      blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    s.scale.set(size, size, 1);
    return s;
  };
  const halos = [];

  const root = new THREE.Group(); // vznáší se
  scene.add(root);

  // --- tělo ---
  const body = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 32), shell);
  body.scale.set(0.68, 0.6, 0.58);
  body.position.y = -1.42;
  root.add(body);
  const belt = new THREE.Mesh(new THREE.TorusGeometry(0.66, 0.035, 12, 64), joint);
  belt.rotation.x = Math.PI / 2;
  belt.scale.set(1, 0.88, 1);
  belt.position.y = -1.5;
  root.add(belt);
  const chest = new THREE.Mesh(new THREE.CircleGeometry(0.1, 32), glowMat);
  chest.position.set(0, -1.2, 0.545);
  chest.rotation.x = -0.25;
  root.add(chest);
  const chestHalo = halo(0.7, 0.5);
  chestHalo.position.set(0, -1.2, 0.58);
  root.add(chestHalo);
  halos.push(chestHalo);

  // ruce – malé „ploutvičky“ po stranách
  const arms = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.13, 0.32, 8, 16), shell);
    arm.position.set(side * 0.78, -1.42, 0.05);
    arm.rotation.z = side * 0.45;
    root.add(arm);
    arms.push(arm);
  }

  // krk
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.28, 0.25, 24), joint);
  neck.position.y = -0.82;
  root.add(neck);

  // --- hlava ---
  const head = new THREE.Group();
  head.position.y = 0.05;
  root.add(head);
  const skull = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), shell);
  skull.scale.set(1.1, 0.9, 0.95);
  head.add(skull);

  const VISOR = { y: -0.04, z: 0.5, rx: 0.86, ry: 0.6, rz: 0.48 };
  const visor = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), dark);
  visor.scale.set(VISOR.rx, VISOR.ry, VISOR.rz);
  visor.position.set(0, VISOR.y, VISOR.z);
  head.add(visor);
  // bod na povrchu hledí (oči sedí na zakřivení)
  const onVisor = (x, y) => {
    const dx = x / VISOR.rx;
    const dy = (y - VISOR.y) / VISOR.ry;
    return VISOR.z + VISOR.rz * Math.sqrt(Math.max(0, 1 - dx * dx - dy * dy)) + 0.01;
  };

  // uši se světelným kroužkem
  for (const side of [-1, 1]) {
    const ear = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.2, 32), joint);
    ear.rotation.z = Math.PI / 2;
    ear.position.set(side * 1.1, -0.05, 0);
    head.add(ear);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.035, 12, 40), glowMat);
    ring.rotation.y = Math.PI / 2;
    ring.position.set(side * 1.21, -0.05, 0);
    head.add(ring);
  }

  // anténa
  const antenna = new THREE.Group();
  antenna.position.set(0.32, 0.78, 0);
  antenna.rotation.z = -0.28;
  head.add(antenna);
  const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.04, 0.45, 12), joint);
  stalk.position.y = 0.22;
  antenna.add(stalk);
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.09, 24, 16), glowMat);
  tip.position.y = 0.48;
  antenna.add(tip);
  const tipHalo = halo(0.6, 0.6);
  tipHalo.position.y = 0.48;
  antenna.add(tipHalo);
  halos.push(tipHalo);

  // --- oči podle výrazu ---
  const eyeShapes = {};
  const pill = (x, y, len, rot = 0, r = 0.075) => {
    const m = new THREE.Mesh(new THREE.CapsuleGeometry(r, len, 6, 16), glowMat);
    m.rotation.z = Math.PI / 2 + rot;
    m.position.set(x, y, onVisor(x, y));
    return m;
  };
  const arc = (x, y) => {
    const m = new THREE.Mesh(new THREE.TorusGeometry(0.15, 0.065, 12, 32, Math.PI), glowMat);
    m.position.set(x, y - 0.06, onVisor(x, y));
    return m;
  };
  const cross = (x, y) => {
    const g = new THREE.Group();
    g.add(pill(x, y, 0.2, Math.PI / 4, 0.06), pill(x, y, 0.2, -Math.PI / 4, 0.06));
    return g;
  };
  const EX = 0.33;
  const EY = -0.02;
  const group = (...items) => {
    const g = new THREE.Group();
    g.add(...items);
    head.add(g);
    return g;
  };
  eyeShapes.idle = group(pill(-EX, EY, 0.2), pill(EX, EY, 0.2));
  eyeShapes.warning = eyeShapes.idle;
  eyeShapes.thinking = group(pill(-EX, EY - 0.02, 0.2), pill(EX, EY + 0.05, 0.12, 0.25));
  eyeShapes.success = group(arc(-EX, EY), arc(EX, EY));
  eyeShapes.error = group(cross(-EX, EY), cross(EX, EY));
  const eyeHalos = [-EX, EX].map((x) => {
    const h = halo(0.75, 0.35);
    h.position.set(x, EY, onVisor(x, EY) + 0.02);
    head.add(h);
    halos.push(h);
    return h;
  });

  // přemýšlí: tři tečky nad hlavou, pozor: vykřičník
  const dots = new THREE.Group();
  for (let i = 0; i < 3; i += 1) {
    const d = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 12), glowMat);
    d.position.set(-0.95 + i * 0.25, 0.95 + i * 0.1, 0.3); // stoupají zleva k anténě – „myšlenka“
    dots.add(d);
  }
  head.add(dots);
  const bang = new THREE.Group();
  const bar = new THREE.Mesh(new THREE.CapsuleGeometry(0.07, 0.3, 6, 12), glowMat);
  bar.position.y = 0.28;
  const point = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 12), glowMat);
  bang.add(bar, point);
  bang.position.set(-0.85, 1.0, 0.3);
  bang.rotation.z = 0.2;
  head.add(bang);

  // měkký stín pod postavičkou
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.2, 0.7),
    new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -2.2;
  scene.add(shadow);

  return {
    scene, camera, root, head, arms, rim, glowMat, halos, eyeShapes, eyeHalos, dots, bang, shadow, antenna,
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
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const s = build(renderer);
  const color = new THREE.Color(MOOD_COLORS.idle);
  const target = new THREE.Color(MOOD_COLORS.idle);
  let mood = "";
  let moodSince = 0;
  let nextBlink = 2;
  let pointer = null; // {x, y} v rozsahu -1..1, když je kurzor nad oknem
  let lastFrame = -Infinity;
  let raf = 0; // běžící smyčka
  let stillRaf = 0; // jednorázový snímek při omezeném pohybu

  const moodOf = () => (MOOD_COLORS[jarvis.dataset.mood] !== undefined ? jarvis.dataset.mood : "idle");
  const applyMood = (t) => {
    const m = moodOf();
    if (m === mood) return;
    mood = m;
    moodSince = t;
    target.setHex(MOOD_COLORS[m]);
    for (const g of Object.values(s.eyeShapes)) g.visible = false;
    s.eyeShapes[m].visible = true; // klid a pozor sdílí stejné oči
    s.dots.visible = m === "thinking";
    s.bang.visible = m === "warning";
  };

  // vykreslí jeden snímek; nic neplánuje (plánuje jen smyčka `loop`)
  const draw = (now) => {
    const t = now / 1000;
    applyMood(t);
    const sinceMood = t - moodSince;
    const busy = pointer || sinceMood < 1.5 || mood === "thinking";
    if (now - lastFrame < 1000 / (busy ? FPS_ACTIVE : FPS_IDLE)) return;
    lastFrame = now;

    color.lerp(target, 0.15);
    s.glowMat.color.copy(color);
    s.rim.color.copy(color);
    for (const h of s.halos) h.material.color.copy(color);

    // vznášení a stín
    const bob = Math.sin(t * 1.7) * 0.07;
    s.root.position.y = bob;
    s.shadow.scale.setScalar(1 - bob * 1.2);
    s.shadow.material.opacity = 0.85 - bob * 2;

    // hlava: za kurzorem, jinak se lehce rozhlíží
    const yaw = pointer ? pointer.x * 0.45 : Math.sin(t * 0.45) * 0.18;
    const pitch = pointer ? -pointer.y * 0.25 : Math.sin(t * 0.31) * 0.05;
    s.head.rotation.y += (yaw - s.head.rotation.y) * 0.12;
    s.head.rotation.x += (pitch - s.head.rotation.x) * 0.12;
    s.head.rotation.z = Math.sin(t * 0.6) * 0.04;
    s.antenna.rotation.z = -0.28 + Math.sin(t * 2.3) * 0.06;
    s.arms[0].rotation.z = -0.45 - Math.sin(t * 1.7 + 0.6) * 0.08;
    s.arms[1].rotation.z = 0.45 + Math.sin(t * 1.7 + 0.6) * 0.08;

    // reakce na nový výraz
    if (mood === "error" && sinceMood < 0.8) s.head.rotation.y += Math.sin(sinceMood * 30) * 0.12 * (1 - sinceMood / 0.8);
    if (mood === "success" && sinceMood < 0.6) s.root.position.y += Math.sin((sinceMood / 0.6) * Math.PI) * 0.22;

    // mrkání (jen otevřené oči)
    let open = 1;
    if (mood === "idle" || mood === "thinking" || mood === "warning") {
      if (t > nextBlink) nextBlink = t + 3 + Math.random() * 4;
      const left = nextBlink - t;
      if (left < 0.14) open = Math.max(0.12, Math.abs(left - 0.07) / 0.07);
    }
    for (const g of Object.values(s.eyeShapes)) g.scale.y = open;
    for (const h of s.eyeHalos) h.material.opacity = 0.35 * open;

    s.dots.children.forEach((d, i) => {
      d.position.y = 0.95 + i * 0.1 + Math.max(0, Math.sin(t * 5 - i * 0.7)) * 0.12;
    });
    s.bang.position.y = 1.0 + Math.sin(t * 3) * 0.04;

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
