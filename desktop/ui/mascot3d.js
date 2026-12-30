// MRK-175/178: 3D postavička Jarvise – malý kybernetický drak. Model a klipy jsou v GLB (scripts/build-dragon.mjs),
// přibalený jako base64 modul (CSP okna nepovoluje fetch). Výraz čte z data-mood tlačítka #jarvis (nastavuje mascot.js).
// Když WebGL nebo model nejde, zůstane SVG z MRK-17.
import * as THREE from "./vendor/three.module.min.js";
import { GLTFLoader } from "./vendor/GLTFLoader.js";
import DRAGON_GLB from "./vendor/jarvis-dragon.glb.js";
import {
  DEFAULT_TRAITS,
  WELCOME_WINDOW,
  celebrationStep,
  celebrationVariant,
  clickFollowUp,
  lifeGapFactor,
  lifeGlow,
  lifeSpeed,
  lookGain,
  mixStep,
  motionWeight,
  normalizeLife,
  normalizeTraits,
  petEdge,
  pickVariant,
  pointerGesture,
  previewVariant,
  remember,
  roamBank,
  roamFacing,
  startCelebration,
  trackPointer,
  variantGap,
  welcomeVariant,
  eyeExpr,
  eyeOpenness,
  pupilOffset,
  pupilVisible,
  reactorHex,
  frameRate,
  pixelRatio,
} from "./dragon-behavior.js";
import { CAMERA_DIR, CAMERA_FOV, VIEW_YAW, collectFitPoints, fitCamera } from "./dragon-fit.js";
import { buildBadge, disposeBadge, parseRewards } from "./dragon-rewards.js";
import { buildAccessory, disposeAccessory, pragueDate } from "./dragon-season.js";
import { accessoryWanted, buildPerch, buildWearable, disposePerch, perchKind, perchVisible } from "./dragon-wardrobe.js";

// barva světel (oči, reaktor, spáry); chyba = oranžovo-červená, spánek = tlumená tyrkysová
const MOOD_COLORS = {
  idle: 0x00d9ff, thinking: 0x00d9ff, success: 0x34d399, warning: 0xfbbf24, error: 0xff5a2e, sleep: 0x00d9ff,
};
const GLOW_INTENSITY = 2.2;
// MRK-205: snímky za s podle režimu výkonu (frameRate v dragon-behavior.js): plynulý 30 / 15 / 8 (pohyb a
// přechody / klid / spánek), úsporný 20 / 10 / 6
const FPS_REPORT_MS = 5000; // jak často hlásí agentovi skutečně vykreslené snímky (měření výkonu)
const FADE = 0.9; // s – prolnutí postoje při změně stavu
// MRK-179: v klidu občas krátká akce (rozhlédnutí, protažení, zívnutí…); klipy Idle_* z animations.mjs
const VARIANT_FADE = 0.5; // s – prolnutí z/do Idle
const TILT_ROLL = 0.24; // rad – zvědavé naklonění hlavy (MRK-180)
const VARIANT_SETTLE = 8; // s – po změně výrazu nebo odchodu kurzoru chvíli jen klidně sedí
// při zívnutí přivře oči: okno (podíl délky klipu) a jak moc
const SQUINT = { Idle_Yawn: [0.12, 0.78, 0.75], Sleep_Enter: [0.04, 0.46, 0.75], Idle_Stretch: [0.25, 0.7, 0.4] };
// klip pro každý výraz (názvy v GLB z scripts/dragon/animations.mjs)
const CLIP_FOR_MOOD = { idle: "Idle", thinking: "Thinking", success: "Success", warning: "Warning", error: "Error", sleep: "Sleep" };
const HEAD_TO_VIEWER = -0.32; // hlava se trochu otáčí k divákovi
const GLIDE_SPEED = 0.4; // MRK-201: rychlost klipu letu při plachtění (pomalé, mělké mávnutí)

const jarvis = document.getElementById("jarvis");
const canvas = document.getElementById("jarvis3d");
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function radialTexture(stops) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  for (const [at, color] of stops) grad.addColorStop(at, color);
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

// jednoduché „studio“ pro odlesky: velký softbox shora, světlý panel zleva, chladný okraj zezadu
function studioEnvironment(renderer) {
  const env = new THREE.Scene();
  env.background = new THREE.Color(0x2a313d);
  const panel = (w, h, color, pos) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
    m.position.set(...pos);
    m.lookAt(0, 0, 0);
    env.add(m);
  };
  panel(7, 3, 0xffffff, [0, 5, 3]);
  panel(3, 4, 0xdfe8ff, [-5, 1, 2]);
  panel(3, 4, 0xbfe9ff, [4, 1.5, -4]);
  panel(9, 9, 0x10141c, [0, -5, 0]);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const tex = pmrem.fromScene(env, 0.04).texture;
  pmrem.dispose();
  return tex;
}

function decode(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function build(renderer) {
  const gltf = await new GLTFLoader().parseAsync(decode(DRAGON_GLB), "");
  const scene = new THREE.Scene();
  scene.environment = studioEnvironment(renderer);
  scene.environmentIntensity = 0.9;

  // světla: neutrální klíč a protisvětlo – obrys oddělí tmavý pancíř od tmavé plochy (žádný barevný neon)
  scene.add(new THREE.HemisphereLight(0xe8f0ff, 0x151a22, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 2.6);
  key.position.set(3, 4, 5);
  const fill = new THREE.DirectionalLight(0xc8d6ff, 0.9);
  fill.position.set(-4, 1.5, 3);
  // MRK-199: silnější protisvětla – tmavý pancíř drží obrys i na tmavé tapetě
  const rim = new THREE.DirectionalLight(0xd8f4ff, 4.4);
  rim.position.set(-2.5, 3, -4.5);
  const rim2 = new THREE.DirectionalLight(0xd8f4ff, 2.6);
  rim2.position.set(4, 1.5, -3);
  scene.add(key, fill, rim, rim2);

  const root = gltf.scene;
  const pivot = new THREE.Group();
  pivot.rotation.order = "ZYX"; // MRK-200: náklon (z) v rovině obrazovky, až po natočení (y)
  pivot.rotation.y = VIEW_YAW;
  pivot.add(root);
  scene.add(pivot);

  // svítící materiál je v modelu jeden („Glow“) – barvu a jas řídí výraz
  let glow = null;
  root.traverse((o) => {
    if (o.isMesh && o.material.name === "Glow") glow = o.material;
  });
  if (!glow) throw new Error("model bez materiálu Glow");
  glow.toneMapped = false;

  const node = (name) => {
    const n = root.getObjectByName(name);
    if (!n) throw new Error(`model bez uzlu ${name}`);
    return n;
  };
  const head = node("Head");
  const tailBase = ["Tail_01", "Tail_02", "Tail_03"].map((n) => root.getObjectByName(n)).filter(Boolean); // MRK-200
  const eyes = ["L", "R"].map((s) => ({
    eye: node(`Eye_${s}`),
    open: node(`Eye_${s}_Open`),
    happy: node(`Eye_${s}_Happy`),
    closed: node(`Eye_${s}_Closed`),
    // MRK-199: další výrazy a zornice; starší GLB bez nich drak zvládne (výraz pak spadne na otevřené oči)
    focus: root.getObjectByName(`Eye_${s}_Focus`),
    wide: root.getObjectByName(`Eye_${s}_Wide`),
    stern: root.getObjectByName(`Eye_${s}_Stern`),
    pupil: root.getObjectByName(`Eye_${s}_Pupil`),
  }));
  for (const e of eyes) if (e.pupil) e.pupilRest = e.pupil.position.clone();
  // MRK-199: reaktor nasvítí pancíř kolem sebe barvou výrazu (intenzita podle jasu v draw)
  const reactorLight = new THREE.PointLight(MOOD_COLORS.idle, 0, 0.9, 2);
  reactorLight.position.set(0, 0, 0.06);
  node("Reactor").add(reactorLight);

  // jemná záře kolem reaktoru a očí – drží čitelnost i ve 120 px
  const glowTex = radialTexture([[0, "rgba(255,255,255,1)"], [0.35, "rgba(255,255,255,.3)"], [1, "rgba(255,255,255,0)"]]);
  const halo = (parent, size, opacity, pos = [0, 0, 0.03]) => {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: MOOD_COLORS.idle, transparent: true, opacity, depthWrite: false,
      blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    sp.scale.set(size, size, 1);
    sp.position.set(...pos);
    sp.userData.base = opacity;
    parent.add(sp);
    return sp;
  };
  const halos = [halo(node("Reactor"), 0.62, 0.45), ...eyes.map((e) => halo(e.eye, 0.26, 0.4))];

  const mixer = new THREE.AnimationMixer(root);
  const actions = {};
  for (const [mood, name] of Object.entries(CLIP_FOR_MOOD)) {
    const clip = gltf.animations.find((c) => c.name === name);
    if (!clip) throw new Error(`model bez klipu ${name}`);
    actions[mood] = mixer.clipAction(clip);
  }
  const once = (clip) => {
    const a = mixer.clipAction(clip);
    a.setLoop(THREE.LoopOnce, 1);
    a.clampWhenFinished = true;
    return a;
  };
  const variants = gltf.animations.filter((c) => c.name.startsWith("Idle_")).map(once);
  // usínání, probouzení, reakce na klik (MRK-179); starší GLB bez nich = prosté prolnutí
  const oneShot = (name) => {
    const clip = gltf.animations.find((c) => c.name === name);
    return clip ? once(clip) : null;
  };
  const special = { enter: oneShot("Sleep_Enter"), exit: oneShot("Sleep_Exit"), click: oneShot("React_Click") };
  // MRK-188: pohyb po ploše – chůze a let ve smyčce, vzlet a přistání jednorázově; starší GLB bez nich = jen otočení
  const loopOf = (name) => {
    const clip = gltf.animations.find((c) => c.name === name);
    return clip ? mixer.clipAction(clip) : null;
  };
  const moves = { walk: loopOf("Move_Walk"), fly: loopOf("Move_Fly"), takeOff: oneShot("Move_TakeOff"), land: oneShot("Move_Land") };

  // kamera: drak celý v záběru ve všech postojích (spánek vleže sahá dál dopředu) i v průběhu každé akce
  // (zavrtění ocasem, otřepání, reakce na klik), nad hlavou místo na ukazatele – viz dragon-fit.js
  const box = new THREE.Box3();
  const sleepHead = new THREE.Vector3(); // „z“ ve spánku stoupají od hlavy ležícího draka
  const idleHead = new THREE.Vector3(); // ukazatele (tečky, vykřičník) nad hlavou sedícího draka
  // MRK-214: temeno hlavy v klidovém postoji – sem se připne sezónní doplněk (čepice, dýně)
  const crown = { box: new THREE.Box3(), headQ: new THREE.Quaternion(), headS: new THREE.Vector3(), headInv: new THREE.Matrix4() };
  const played = [...Object.values(actions), ...variants, ...Object.values(special).filter(Boolean), ...Object.values(moves).filter(Boolean)];
  const points = collectFitPoints(THREE, {
    scene, mixer, model: pivot, actions: played,
    onPose: (action, t) => {
      if (t !== 0) return;
      // obálka (stín, výchozí vzdálenost) jako dosud jen z výchozích póz stavů a variant
      if (!Object.values(special).includes(action)) box.union(new THREE.Box3().setFromObject(pivot));
      if (action === actions.sleep) new THREE.Box3().setFromObject(head).getCenter(sleepHead);
      if (action === actions.idle) {
        new THREE.Box3().setFromObject(head).getCenter(idleHead);
        crown.box.setFromObject(head);
        head.getWorldQuaternion(crown.headQ);
        head.getWorldScale(crown.headS);
        crown.headInv.copy(head.matrixWorld).invert();
      }
    },
  });
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, canvas.clientWidth / canvas.clientHeight, 0.1, 50);
  fitCamera(THREE, camera, points, { center, dist: size.length() * 2, dir: new THREE.Vector3(...CAMERA_DIR).normalize() });

  // měkký stín pod drakem
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(size.x * 1.3, size.z * 1.1),
    new THREE.MeshBasicMaterial({ map: radialTexture([[0, "rgba(0,0,0,.5)"], [1, "rgba(0,0,0,0)"]]), transparent: true, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(center.x, box.min.y + 0.005, center.z);
  scene.add(shadow);

  // ukazatele výrazu nad hlavou: přemýšlí = tři tečky, pozor = vykřičník, spánek = „z“
  const signMat = new THREE.MeshBasicMaterial({ color: MOOD_COLORS.idle, toneMapped: false });
  const signs = new THREE.Group();
  signs.position.set(idleHead.x - 0.3, idleHead.y + 0.3, idleHead.z);
  scene.add(signs);
  const dots = new THREE.Group();
  for (let i = 0; i < 3; i += 1) {
    const d = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6), signMat);
    d.position.set(i * 0.11, i * 0.04, 0);
    dots.add(d);
  }
  const bang = new THREE.Group();
  const bangBar = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.16, 0.03), signMat);
  bangBar.position.y = 0.13;
  bang.add(bangBar, new THREE.Mesh(new THREE.SphereGeometry(0.03, 8, 6), signMat));
  const zzz = new THREE.Group();
  [0.08, 0.06].forEach((s, i) => {
    const z = new THREE.Group();
    const bar = (len, rot) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(len, 0.016, 0.016), signMat);
      m.rotation.z = rot;
      return m;
    };
    const top = bar(s, 0);
    top.position.y = s * 0.5;
    const bottom = bar(s, 0);
    bottom.position.y = -s * 0.5;
    z.add(top, bar(s * 1.3, 0.8), bottom);
    z.position.set(i * 0.12, i * 0.13, 0);
    zzz.add(z);
  });
  signs.add(dots, bang);
  zzz.position.copy(sleepHead).add(new THREE.Vector3(0, size.y * 0.22, 0));
  scene.add(zzz);

  // MRK-214: kotvy sezónních doplňků. Čepice a dýně jsou dítě hlavy (hýbou se s ní), v klidovém postoji stojí
  // svisle na temeni a dýně kouká ke kameře; ohňostroj je ve scéně nad hlavou na opačné straně než ukazatele.
  const headSize = crown.box.getSize(new THREE.Vector3());
  const top = new THREE.Vector3((crown.box.min.x + crown.box.max.x) / 2, crown.box.max.y - headSize.y * 0.3, (crown.box.min.z + crown.box.max.z) / 2);
  const camYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(camera.position.x - center.x, camera.position.z - center.z));
  const headQinv = crown.headQ.clone().invert();
  const season = {
    unit: Math.min(headSize.x, headSize.z) / Math.max(crown.headS.x, 1e-6),
    worldUnit: Math.min(headSize.x, headSize.z),
    crownAt: top.applyMatrix4(crown.headInv),
    upright: headQinv.clone(),
    facing: headQinv.clone().multiply(camYaw),
    skyAt: idleHead.clone().add(new THREE.Vector3(0.32, 0.42, 0)),
    // MRK-243: bidýlko pod nohama – pod hlavou sedícího draka (střed obálky je posunutý dlouhým ocasem),
    // velikost podle hloubky těla, ať se vejde do okna
    perchAt: new THREE.Vector3(idleHead.x, box.min.y, center.z),
    perchUnit: size.z * 0.75,
  };

  return { scene, camera, mixer, actions, variants, special, moves, pivot, glow, signMat, halos, head, tailBase, eyes, reactorLight, dots, bang, zzz, season, reactor: node("Reactor"), rest: { headQ: head.quaternion.clone() } };
}

async function start() {
  let renderer;
  jarvis.classList.add("has-3d"); // canvas musí být vidět, aby měl rozměry
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  } catch {
    jarvis.classList.remove("has-3d"); // bez WebGL zůstává SVG
    return;
  }
  // MRK-205: rozlišení podle režimu výkonu; velikost podle okna (agent ho mění podle nastavené velikosti draka)
  let power = jarvis.dataset.power || "smooth";
  const fitRenderer = () => {
    renderer.setPixelRatio(pixelRatio(window.devicePixelRatio, power));
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  };
  fitRenderer();
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.4;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  let s;
  try {
    s = await build(renderer);
  } catch (err) {
    console.error("Jarvis 3D:", err);
    renderer.dispose();
    jarvis.classList.remove("has-3d");
    return;
  }

  // MRK-198: průhlednost snímku pro průchozí kliknutí (mascot-hit.js); čte se hned po vykreslení, kdy je buffer
  // ještě platný, a jen na vyžádání (2× za s) – žádné čtení z GPU v každém snímku
  let alphaWanted = false;
  let alphaBuf = null;
  const gl = renderer.getContext();
  const sendAlpha = () => {
    alphaWanted = false;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    if (!alphaBuf || alphaBuf.length !== width * height * 4) alphaBuf = new Uint8Array(width * height * 4);
    // MRK-243: maska jen z draka – kosmetiku na jeden snímek skrýt, přečíst a hned vykreslit zpátky s ní
    const hidden = cosmetics();
    for (const g of hidden) g.visible = false;
    if (hidden.length) renderer.render(s.scene, s.camera);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, alphaBuf);
    for (const g of hidden) g.visible = true;
    if (hidden.length) renderer.render(s.scene, s.camera);
    jarvis.dispatchEvent(new CustomEvent("jarvis-alpha", { detail: { data: alphaBuf, width, height } }));
  };
  let alphaRaf = 0;
  jarvis.addEventListener("jarvis-alpha-request", () => {
    alphaWanted = true;
    // smyčka stojí (omezený pohyb: jen klidné snímky na změnu výrazu) → žádný další draw by požadavek neobsloužil;
    // vykreslit jednou aktuální scénu bez posunu animace a přečíst průhlednost
    if (raf || timer || stillRaf || alphaRaf || document.hidden) return;
    alphaRaf = requestAnimationFrame(() => {
      alphaRaf = 0;
      if (!alphaWanted) return;
      renderer.render(s.scene, s.camera);
      sendAlpha();
    });
  });

  // MRK-215: odznaky za úspěšný týden – jen při změně data-rewards (agent je vyprázdní, když jsou vypnuté)
  let badgeKey = null;
  const badges = new Map();
  const updateBadges = () => {
    const key = jarvis.dataset.rewards || "";
    if (key === badgeKey) return;
    badgeKey = key;
    const want = parseRewards(key);
    for (const [kind, group] of badges) {
      if (want.includes(kind)) continue;
      group.removeFromParent();
      disposeBadge(group);
      badges.delete(kind);
    }
    for (const kind of want) {
      if (badges.has(kind)) continue;
      const group = buildBadge(THREE, kind);
      s.reactor.add(group);
      badges.set(kind, group);
    }
  };

  // MRK-214: sezónní doplněk – datum (Praha) se kontroluje jednou za minutu a při změně nastavení
  let accessory = null;
  let seasonKey = "";
  let seasonCheckedAt = -Infinity;
  // MRK-243: doplněk z inventáře (data-accessory) – `auto` = sezónní jako dosud
  const wearSetting = () => `${jarvis.dataset.season || "on"}/${jarvis.dataset.accessory || "auto"}`;
  const wearWanted = () => accessoryWanted(jarvis.dataset.accessory || "auto", jarvis.dataset.season || "on", pragueDate());
  const seasonTarget = () => `${wearSetting()}:${wearWanted()}`;
  const updateSeason = (now, t) => {
    const setting = wearSetting();
    if (now - seasonCheckedAt >= 60000 || !seasonKey.startsWith(`${setting}:`)) {
      seasonCheckedAt = now;
      const want = wearWanted();
      const key = `${setting}:${want}`;
      if (key !== seasonKey) {
        seasonKey = key;
        if (accessory) {
          accessory.group.removeFromParent();
          disposeAccessory(accessory);
          accessory = null;
        }
        if (want) {
          const a = s.season;
          if (want === "fireworks") {
            accessory = buildAccessory(THREE, want, a.worldUnit);
            accessory.group.position.copy(a.skyAt);
            s.scene.add(accessory.group);
          } else {
            accessory = buildWearable(THREE, want, a.unit);
            accessory.group.position.copy(a.crownAt);
            accessory.group.quaternion.copy(want === "pumpkin" ? a.facing : a.upright);
            s.head.add(accessory.group);
          }
        }
      }
    }
    accessory?.update(t);
  };

  // MRK-243: bidýlko pod drakem – jen doma v klidu (data-roam bez důvodu cesty); vzhled z data-perch
  let perch = null;
  const updatePerch = (t) => {
    const kind = perchKind(jarvis.dataset.perch);
    if ((perch?.kind || null) !== kind) {
      if (perch) {
        perch.group.removeFromParent();
        disposePerch(perch);
        perch = null;
      }
      if (kind) {
        perch = buildPerch(THREE, kind, s.season.perchUnit);
        perch.group.position.copy(s.season.perchAt);
        s.scene.add(perch.group);
      }
    }
    if (!perch) return;
    perch.group.visible = perchVisible(jarvis.dataset.roam, jarvis.dataset.roamReason);
    if (perch.group.visible) perch.update(t);
  };
  // kosmetika (doplněk, bidýlko, odznaky) nemění hitbox: maska průchozího kliknutí se kreslí bez ní
  const cosmetics = () => [accessory?.group, perch?.group, ...badges.values()].filter((g) => g?.visible);

  const color = new THREE.Color(MOOD_COLORS.idle);
  const target = new THREE.Color(MOOD_COLORS.idle);
  const look = new THREE.Euler();
  const lookQ = new THREE.Quaternion();
  let mood = "";
  let current = null; // běžící klip
  let moodSince = 0;
  let nextBlink = 2;
  let pointer = null; // {x, y} v rozsahu -1..1, když je kurzor nad oknem
  let lookX = 0;
  let lookY = 0;
  let lastFrame = -Infinity;
  let lastT = null;
  let raf = 0; // běžící smyčka (čeká na snímek)
  let timer = 0; // běžící smyčka (čeká na další snímek mimo requestAnimationFrame)
  let frameFps = frameRate(false, "idle", power);
  let stillRaf = 0; // jednorázový snímek při omezeném pohybu
  let nextVariant = Infinity; // kdy v klidu přijde další krátká akce
  let history = []; // poslední klidové akce – ochrana před opakováním (MRK-185)
  let traits = DEFAULT_TRAITS; // osobnost z agenta (mascot.js → jarvis-personality); bez ní výchozí
  let personalityRev = null;
  let life = normalizeLife(null); // denní doba, únava, návrat k PC (mascot.js → jarvis-life, MRK-180)
  let lifeRev = null;
  let welcomeUntil = 0; // do kdy má drak po návratu k PC přivítat (čeká, až dosedne do klidu)
  let track = null; // sledování kurzoru: stojí → naklonění hlavy, pomalý tah → hlazení
  let tiltK = 0;
  let petK = 0;
  let celebrate = null; // oslava milníku (MRK-191): přežije změnu výrazu, kterou milník sám vyvolá
  let petting = false; // hystereze hlazení: jedno pohlazení = jedna interakce (MRK-191)
  // historie interakcí (MRK-191): jen počty a názvy klipů; mascot.js je pošle agentovi
  const record = (kind, name) => jarvis.dispatchEvent(new CustomEvent("jarvis-record", { detail: { kind, name } }));
  // MRK-189: podnět pro zvuk (dragon-sounds.js rozhodne, jestli a co zahrát) – synchronně se začátkem klipu
  const cue = (name) => jarvis.dispatchEvent(new CustomEvent("jarvis-sound", { detail: { cue: name } }));
  let queued = null; // { name, at } – akce, která přijde hned (náhled po změně profilu, zavrtění po kliknutí)
  let mix = null; // klidová akce smíchaná s klidovou smyčkou: { action, base, start, end, weight }
  let once = null; // běžící jednorázový klip: { end, after } – po něm prolnutí do smyčky `after` od začátku
  let pendingEyes = null; // usínání: oči se zavřou (a objeví „z“) až v půlce ulehání
  let sleepK = 0; // 0 = vzhůru, 1 = spí (tlumené světlo, hlava nesleduje kurzor) – plynule
  let roaming = false; // MRK-188: drak právě jde / letí (okno posouvá agent), výraz mění jen oči a světla
  let yawTarget = s.pivot.rotation.y; // natočení podle směru cesty
  let bankTarget = 0; // MRK-200: náklon do směru letu
  let tailSwing = 0; // MRK-200: opoždění ocasu při otočení
  const tailQ = new THREE.Quaternion();
  const Y_AXIS = new THREE.Vector3(0, 1, 0);
  const all = () => [...Object.values(s.actions), ...s.variants, ...Object.values(s.special).filter(Boolean), ...Object.values(s.moves).filter(Boolean)];
  const isMove = (a) => Object.values(s.moves).includes(a);
  const scheduleVariant = (t, extra = 0) => {
    // samostatnost: jak často drak něco udělá sám; v noci, s únavou a bez uživatele u PC méně často
    nextVariant = t + extra + variantGap(traits) * lifeGapFactor(life);
  };
  const byName = (name) => s.variants.find((a) => a.getClip().name === name) || null;
  // klidová akce nad klidovou smyčkou: váha podle expresivity, smyčka dál dýchá pod ní (MRK-185)
  const playMix = (action, t) => {
    const base = current;
    action.reset().setEffectiveWeight(0).play();
    mix = { action, base, weight: motionWeight(traits) }; // konec podle času klipu (mixStep), ne hodin
    record("anim", action.getClip().name);
    if (action.getClip().name === "Idle_Yawn") cue("yawn");
    jarvis.dataset.action = action.getClip().name; // diagnostika a UI test: co drak právě dělá
  };
  const endMix = () => {
    if (!mix) return;
    mix.action.stop();
    mix.base.setEffectiveWeight(1);
    mix = null;
    delete jarvis.dataset.action;
  };
  let eyesNow = "open";
  const setEyes = (want) => {
    const expr = s.eyes.every((e) => e[want]) ? want : want === "closed" || want === "happy" ? want : "open";
    eyesNow = expr;
    for (const e of s.eyes) {
      for (const k of ["open", "happy", "closed", "focus", "wide", "stern"]) e[k]?.scale.setScalar(k === expr ? 1 : 0.0001);
      if (e.pupil) e.pupil.visible = pupilVisible(expr);
    }
  };
  const exprOf = eyeExpr;
  let reactorBase = MOOD_COLORS.idle; // klidová barva reaktoru z nastavení (mascot.js → data-reactor)
  const moodHex = (m) => (m === "idle" || m === "thinking" || m === "sleep" ? reactorBase : MOOD_COLORS[m]);
  // jednorázový klip prolnutý z toho, co právě běží; končí přesně v póze `after` v čase 0
  const playOnce = (action, after, t, fadeIn, fadeOut = VARIANT_FADE) => {
    action.reset().setEffectiveWeight(1).play();
    if (current && current !== action) action.crossFadeFrom(current, fadeIn, false);
    current = action;
    once = { end: t + action.getClip().duration - fadeOut, after, fadeOut };
  };
  const finishOnce = (t, instant) => {
    const a = current;
    const next = once.after;
    const fadeOut = once.fadeOut;
    once = null;
    current = next;
    next.reset().setEffectiveWeight(1).play();
    if (instant) a.stop();
    else if (isMove(a) || isMove(next)) next.crossFadeFrom(a, fadeOut, false);
    else next.crossFadeFrom(a, next === s.actions.idle || next === s.actions.sleep ? VARIANT_FADE : FADE, false);
    if (mood === "idle") scheduleVariant(t);
  };

  const moodOf = () => (MOOD_COLORS[jarvis.dataset.mood] !== undefined ? jarvis.dataset.mood : "idle");
  const applyMood = (t, instant) => {
    const m = moodOf();
    if (m === mood) return;
    const was = mood;
    mood = m;
    moodSince = t;
    if (m === "success" && !instant && was) cue("success");
    target.setHex(moodHex(m));
    pendingEyes = null;
    if (roaming && !instant) {
      // během cesty se postoj nemění (jde / letí dál); výraz ukážou oči, světla a ukazatele, postoj po dosednutí
      queued = null;
      setEyes(exprOf(m));
      s.dots.visible = m === "thinking";
      s.bang.visible = m === "warning";
      s.zzz.visible = false;
      // přistání právě běží: dosednout rovnou do postoje nového výrazu (review #199)
      if (once && current === s.moves.land) once.after = s.actions[m] || s.actions.idle;
      return;
    }
    const next = s.actions[m];
    once = null;
    endMix();
    queued = null; // náhled ani zavrtění po kliknutí nepřebíjí nový výraz
    if (instant || !current) {
      // první snímek a omezený pohyb: rovnou cílový postoj
      current = next;
      next.reset().setEffectiveWeight(1).play();
      for (const a of all()) if (a !== next) a.stop();
      setEyes(exprOf(m));
    } else if (m === "sleep" && s.special.enter) {
      // usínání: zívne a lehne si, oči zavře až v půlce ulehání
      playOnce(s.special.enter, next, t, VARIANT_FADE);
      cue("sleep");
      setEyes("open");
      pendingEyes = { at: t + s.special.enter.getClip().duration * 0.7, expr: "closed" };
    } else if (was === "sleep" && s.special.exit) {
      // probouzení: zvedne hlavu, posadí se, protáhne se – pak teprve postoj nového výrazu
      playOnce(s.special.exit, next, t, VARIANT_FADE);
      cue("wake");
      setEyes(exprOf(m));
    } else {
      // postoj: prolnutí ze stávajícího klipu do klipu nového výrazu
      const prev = current;
      current = next;
      next.reset().setEffectiveWeight(1).play();
      if (prev !== next) next.crossFadeFrom(prev, FADE, false);
      setEyes(exprOf(m));
    }
    if (m === "idle") scheduleVariant(t, VARIANT_SETTLE + (once ? once.end - t : 0));
    else nextVariant = Infinity;
    s.dots.visible = m === "thinking";
    s.bang.visible = m === "warning";
    s.zzz.visible = m === "sleep" && !pendingEyes;
  };

  // vykreslí jeden snímek; nic neplánuje (plánuje jen smyčka `loop`)
  const draw = (now, force = false) => {
    const t = now / 1000;
    const base = reactorHex(jarvis.dataset.reactor);
    if (base !== reactorBase) {
      reactorBase = base;
      if (mood) target.setHex(moodHex(mood));
    }
    applyMood(t, force || !current);
    const sinceMood = t - moodSince;
    if (pendingEyes && (force || t >= pendingEyes.at)) {
      setEyes(pendingEyes.expr);
      pendingEyes = null;
      s.zzz.visible = mood === "sleep";
    }
    if (once && (force || t >= once.end)) finishOnce(t, force);
    if (mix) {
      // čas klipu, ne hodiny: zpomalený mixer (noc, únava) akci prodlouží, ale dohraje ji celou
      const step = mixStep(mix.action.time, mix.action.getClip().duration, mix.weight, VARIANT_FADE);
      if (force || step.done) {
        endMix();
        if (mood === "idle") scheduleVariant(t);
      } else {
        const k = step.k;
        mix.action.setEffectiveWeight(k);
        mix.base.setEffectiveWeight(1 - k);
      }
    }
    // oslava milníku: v klidu i v radosti, až nic jiného neběží (reakce, pak oklepání)
    if (celebrate && !force) {
      const step = celebrationStep(celebrate, t, mood, !once && !mix, !!s.special.click);
      celebrate = step.c;
      if (step.play === "click") {
        endMix();
        playOnce(s.special.click, s.actions[mood], t, 0.15);
      } else if (step.play === "variant") {
        const a = byName(celebrationVariant(s.variants.map((v) => v.getClip().name)));
        if (a) playMix(a, t);
      }
    }
    // krátké akce jen v klidu, bez kurzoru nad postavičkou a ne při omezeném pohybu (force);
    // výjimka: náhled nové osobnosti a zavrtění po kliknutí (`queued`) – ty si uživatel právě vyvolal
    if (!force && !once && !mix && current === s.actions.idle && mood === "idle") {
      // návrat k PC: zvedne hlavu a zamává křídlem, jakmile po probuzení dosedne do klidu
      if (welcomeUntil && !queued && s.variants.length) {
        if (t < welcomeUntil) queued = { name: welcomeVariant(s.variants.map((a) => a.getClip().name)), at: t };
        welcomeUntil = 0;
      }
      if (queued) {
        if (t >= queued.at) {
          const a = byName(queued.name);
          queued = null;
          if (a) {
            history = remember(history, a.getClip().name);
            playMix(a, t);
          }
        }
      } else if (pointer) {
        nextVariant = Math.max(nextVariant, t + VARIANT_SETTLE);
      } else if (t >= nextVariant && s.variants.length) {
        const name = pickVariant(s.variants.map((a) => a.getClip().name), traits, history, Math.random, life);
        history = remember(history, name);
        playMix(byName(name), t);
      }
    }
    const busy = roaming || pointer || tiltK > 0.01 || petK > 0.01 || sinceMood < FADE + 0.6 || once || mix;
    const fps = frameRate(busy, mood, power);
    frameFps = fps;
    if (!force && now - lastFrame < 1000 / fps - 10) return; // tolerance: probuzení těsně před termínem už kreslí
    lastFrame = now;
    const dt = lastT === null ? 0 : Math.min(0.1, t - lastT);
    lastT = t;

    s.head.quaternion.copy(s.rest.headQ); // klip ji přepíše; bez stopy pro hlavu se natočení nesmí sčítat
    // únava a noc: klidové pohyby líněji; výrazy a reakce na klik běží vždy plnou rychlostí
    s.mixer.timeScale = mood === "idle" && !once && !roaming ? lifeSpeed(life) : 1;
    s.mixer.update(dt);
    // MRK-188: otočení podle směru cesty (plynule, ~0,3 s)
    const yawBefore = s.pivot.rotation.y;
    s.pivot.rotation.y += (yawTarget - s.pivot.rotation.y) * (force ? 1 : 1 - Math.exp(-dt * 8));
    // MRK-200: ocas se při otočení setrvačností opozdí za tělem a pak dorovná (klip stopy ocasu přepíše každý snímek)
    const yawVel = dt > 0 ? (s.pivot.rotation.y - yawBefore) / dt : 0;
    tailSwing += (Math.max(-0.5, Math.min(0.5, -0.22 * yawVel)) - tailSwing) * (force ? 1 : 1 - Math.exp(-dt * 3));
    if (Math.abs(tailSwing) > 1e-3) for (const n of s.tailBase) n.quaternion.multiply(tailQ.setFromAxisAngle(Y_AXIS, tailSwing / s.tailBase.length));
    s.pivot.rotation.z += (bankTarget - s.pivot.rotation.z) * (force ? 1 : 1 - Math.exp(-dt * 4));

    // světla podle výrazu: plynulý přechod barvy, ve spánku tlumené, při přemýšlení pulz
    color.lerp(target, force ? 1 : 0.12);
    sleepK += ((mood === "sleep" && !pendingEyes && !once ? 1 : 0) - sleepK) * (force ? 1 : 1 - Math.exp(-dt * 1.5));
    const pulse = mood === "thinking" ? 0.5 + 0.5 * Math.sin(t * 5) : 0.5 + 0.5 * Math.sin(t * 2.1);
    // kurzor: stojí nad drakem → zvědavě nakloní hlavu, pomalé přejíždění → „hlazení“ (přivře oči, reaktor přede)
    const gesture = !force && mood === "idle" && !once ? pointerGesture(track, t) : null;
    const ease = force ? 1 : 1 - Math.exp(-dt * 4);
    tiltK += ((gesture === "tilt" ? 1 : 0) - tiltK) * ease;
    petK += ((gesture === "pet" ? 1 : 0) - petK) * ease;
    const pet = petEdge(petting, petK);
    petting = pet.petting;
    if (pet.started) {
      record("pet");
      cue("pet");
    }
    const purr = 1 + 0.14 * petK * Math.sin(t * 7);
    const dim = mood === "idle" ? lifeGlow(life) : 1; // v noci tlumený reaktor (jen v klidu)
    const level = (mood === "thinking" ? 0.75 + 0.35 * pulse : 0.92 + 0.08 * pulse) * (1 - 0.82 * sleepK) * dim * purr; // MRK-200: ve spánku reaktor skoro zhasne
    s.glow.emissive.copy(color);
    s.glow.emissiveIntensity = GLOW_INTENSITY * level;
    s.signMat.color.copy(color);
    for (const h of s.halos) {
      h.material.color.copy(color);
      h.material.opacity = h.userData.base * level;
    }
    s.reactorLight.color.copy(color);
    s.reactorLight.intensity = 0.35 * level;

    // hlava se otáčí k divákovi a sleduje kurzor (vrstva nad klipem)
    const awake = 1 - sleepK;
    const gain = lookGain(traits); // zvědavost: jak ochotně hlava sleduje kurzor
    lookX += ((pointer ? pointer.x * gain : 0) - lookX) * (force ? 1 : 0.12);
    lookY += ((pointer ? pointer.y * 0.22 : 0) - lookY) * (force ? 1 : 0.12);
    look.set(lookY * awake, (HEAD_TO_VIEWER + lookX) * awake, TILT_ROLL * tiltK * awake);
    s.head.quaternion.multiply(lookQ.setFromEuler(look));

    // mrkání (jen otevřené oči): krátké přivření Eye_* na ose Y
    let open = 1;
    if (!force && (mood === "idle" || mood === "thinking" || mood === "warning")) {
      if (t > nextBlink) nextBlink = t + 2.8 + Math.random() * 4;
      const left = nextBlink - t;
      if (left < 0.16) open = Math.max(0.08, Math.abs(left - 0.08) / 0.08);
    }
    const shown = mix ? mix.action : current;
    const sq = shown && SQUINT[shown.getClip().name];
    if (sq && !force) {
      const x = (shown.time / shown.getClip().duration - sq[0]) / (sq[1] - sq[0]);
      if (x > 0 && x < 1) open = Math.min(open, 1 - sq[2] * Math.sin(x * Math.PI) ** 0.6);
    }
    open = Math.min(open, 1 - 0.55 * petK); // při hlazení blaženě přivře oči
    open = Math.min(open, eyeOpenness(life, mood)); // MRK-199: unavený drak má těžká víčka
    open = Math.min(open, 1 - 0.7 * sleepK); // MRK-200: ve spánku jen tenká štěrbina zavřených očí
    for (const e of s.eyes) e.eye.scale.y = open;
    // zornice se dívají za kurzorem (o kus dál než hlava); ve spánku a bez kurzoru doprostřed
    const pupil = pupilOffset(awake > 0.5 ? pointer : null);
    for (const e of s.eyes) {
      if (!e.pupil) continue;
      const k = force ? 1 : 0.2;
      e.pupil.position.x += (e.pupilRest.x + pupil.x - e.pupil.position.x) * k;
      e.pupil.position.y += (e.pupilRest.y + pupil.y - e.pupil.position.y) * k;
    }

    s.dots.children.forEach((d, i) => {
      d.position.y = i * 0.04 + Math.max(0, Math.sin(t * 5 - i * 0.7)) * 0.05;
    });
    s.bang.position.y = Math.sin(t * 3) * 0.02;
    s.zzz.children.forEach((z, i) => {
      const k = (t * 0.35 + i * 0.5) % 1;
      z.position.y = i * 0.13 + k * 0.12;
      z.scale.setScalar(0.8 + k * 0.4);
    });

    updateBadges();
    updateSeason(now, t);
    updatePerch(t);
    renderer.render(s.scene, s.camera);
    if (alphaWanted) sendAlpha();
  };
  // smyčka se probouzí jen kvůli snímkům, které opravdu kreslí (15/8 za s v klidu/spánku), ne 60× za sekundu
  const loop = (now) => {
    raf = 0;
    draw(now);
    if (document.hidden) return;
    const wait = lastFrame + 1000 / frameFps - performance.now() - 8;
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = 0;
        raf = requestAnimationFrame(loop);
      }, wait);
    } else {
      raf = requestAnimationFrame(loop);
    }
  };

  const stop = () => {
    cancelAnimationFrame(raf);
    cancelAnimationFrame(stillRaf);
    clearTimeout(timer);
    raf = 0;
    timer = 0;
    stillRaf = 0;
    lastT = null;
  };
  const run = () => {
    if (!raf && !timer && !document.hidden) raf = requestAnimationFrame(loop);
  };
  // omezit pohyb: jeden klidný snímek na změnu výrazu, žádná smyčka
  const still = () => {
    stop();
    queued = null;
    celebrate = null;
    if (document.hidden) return;
    stillRaf = requestAnimationFrame((now) => {
      stillRaf = 0;
      draw(now, true); // výraz + postoj rovnou bez prolnutí
      s.mixer.setTime(0);
      lastFrame = -Infinity;
      draw(now, true); // klidný snímek v cílovém postoji
    });
  };
  const update = () => (reduceMotion.matches ? still() : run());

  // mascot.js zapisuje data-mood při každém dotazu na stav, i beze změny – kreslit jen při skutečné změně
  // omezený pohyb: nová nálada nebo barva reaktoru (MRK-199) → jeden statický snímek
  const changed = () => moodOf() !== mood || reactorHex(jarvis.dataset.reactor) !== reactorBase;
  new MutationObserver(() => reduceMotion.matches && changed() && still()).observe(jarvis, { attributes: true, attributeFilter: ["data-mood", "data-reactor"] });
  // MRK-215 (Codex review #231): omezený pohyb nemá smyčku – nový nebo skončený odznak si vyžádá jeden statický snímek
  new MutationObserver(() => {
    if (reduceMotion.matches && !document.hidden && (jarvis.dataset.rewards || "") !== badgeKey) still();
  }).observe(jarvis, { attributes: true, attributeFilter: ["data-rewards"] });
  // MRK-214 (Codex review #230): omezený pohyb nemá smyčku – vypnutí doplňku nebo nový den (minutová kontrola,
  // jako v draw) si vyžádá jeden statický snímek, jinak by čepice zůstala ve scéně až do změny nálady
  const seasonStill = () => {
    if (!reduceMotion.matches || document.hidden || seasonTarget() === seasonKey) return;
    seasonCheckedAt = -Infinity;
    still();
  };
  new MutationObserver(seasonStill).observe(jarvis, { attributes: true, attributeFilter: ["data-season", "data-accessory"] });
  setInterval(seasonStill, 60000);
  // MRK-243: omezený pohyb – jiné bidýlko nebo návrat domů / odlet si vyžádá jeden statický snímek
  const perchStill = () => {
    if (!reduceMotion.matches || document.hidden) return;
    const kind = perchKind(jarvis.dataset.perch);
    const visible = perchVisible(jarvis.dataset.roam, jarvis.dataset.roamReason);
    if ((perch?.kind || null) === kind && (!perch || perch.group.visible === visible)) return;
    still();
  };
  new MutationObserver(perchStill).observe(jarvis, { attributes: true, attributeFilter: ["data-perch", "data-roam", "data-roam-reason"] });
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : update()));
  // MRK-205: jiná velikost okna (nastavení velikosti draka, změna DPI) nebo režim výkonu → nové rozlišení plátna a
  // hned nový snímek (i při omezeném pohybu)
  const refit = () => {
    fitRenderer();
    lastFrame = -Infinity;
    if (reduceMotion.matches) still();
    else run();
  };
  window.addEventListener("resize", refit);
  new MutationObserver(() => {
    const p = jarvis.dataset.power || "smooth";
    if (p === power) return;
    power = p;
    refit();
  }).observe(jarvis, { attributes: true, attributeFilter: ["data-power"] });
  // MRK-205: kolik snímků opravdu vykreslil (měření výkonu v agentovi); schovaný nehlásí nic. Čítá všechna
  // renderer.render – i snímky pro masku průchozího kliknutí (jarvis-alpha-request) při omezeném pohybu.
  let reportedAt = performance.now();
  let reportedFrames = renderer.info.render.frame;
  setInterval(() => {
    const now = performance.now();
    const frames = renderer.info.render.frame;
    const fps = ((frames - reportedFrames) * 1000) / (now - reportedAt);
    reportedFrames = frames;
    reportedAt = now;
    if (!document.hidden) window.__TAURI__?.core.invoke("mascot_perf", { fps }).catch(() => {});
  }, FPS_REPORT_MS);
  reduceMotion.addEventListener("change", update);
  jarvis.addEventListener("pointermove", (e) => {
    const r = jarvis.getBoundingClientRect();
    pointer = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: ((e.clientY - r.top) / r.height) * 2 - 1 };
    track = trackPointer(track, pointer, performance.now() / 1000);
  });
  // klik (mascot.js): krátká zvědavá reakce, pak zpět do postoje výrazu; ve spánku a při omezeném pohybu nic
  jarvis.addEventListener("jarvis-poke", () => {
    const busyOnce = once && (current === s.special.enter || current === s.special.exit);
    if (reduceMotion.matches || !current || !s.special.click || mood === "sleep" || busyOnce || roaming || document.hidden) return;
    const t = performance.now() / 1000;
    endMix();
    playOnce(s.special.click, s.actions[mood], t, 0.15);
    // hravost: občas po reakci ještě zavrtí ocasem
    if (mood === "idle" && !queued) {
      const name = clickFollowUp(traits);
      if (name) queued = { name, at: once.end + 0.4 };
    }
    run();
  });
  // MRK-188: pohyb po ploše (agent → mascot.js → jarvis-roam): { phase: rest|walk|take_off|fly|land, dir: -1|0|1 }.
  // Okno posouvá agent; tady jen klip a natočení. Při omezeném pohybu agent nikam nechodí – jen „zpět“ (rest).
  jarvis.addEventListener("jarvis-roam", (e) => {
    const phase = e.detail?.phase;
    const t = performance.now() / 1000;
    yawTarget = roamFacing(e.detail?.dir, s.pivot.rotation.y, VIEW_YAW, phase);
    bankTarget = reduceMotion.matches ? 0 : roamBank(phase, e.detail?.dir);
    jarvis.dataset.roam = phase || "rest";
    // MRK-201: důvod cesty (nuda, zvědavost, únava, událost, domů) – jen pro styl / ladění
    if (e.detail?.reason) jarvis.dataset.roamReason = e.detail.reason;
    else delete jarvis.dataset.roamReason;
    const m = s.moves;
    const loopTo = (action) => {
      if (!action) return;
      endMix();
      once = null;
      queued = null;
      const prev = current;
      current = action;
      if (prev !== action) {
        action.reset().setEffectiveWeight(1).play();
        // MRK-200: rozejít se (ze sedu na všechny čtyři) chce delší prolnutí než přepnutí mezi smyčkami
        if (prev) action.crossFadeFrom(prev, action === m.walk ? 0.45 : 0.25, false);
      }
    };
    if (phase === "walk") {
      roaming = true;
      loopTo(m.walk);
    } else if (phase === "fly" || phase === "glide") {
      // MRK-201: plachtění = stejný klip letu zpomalený (křídla roztažená, mávne jen zlehka); rozjezd a brzdění mává
      roaming = true;
      if (m.fly) m.fly.setEffectiveTimeScale(phase === "glide" ? GLIDE_SPEED : 1);
      if (current !== m.takeOff) loopTo(m.fly);
    } else if (phase === "take_off") {
      roaming = true;
      endMix();
      queued = null;
      if (m.takeOff && m.fly) {
        playOnce(m.takeOff, m.fly, t, 0.2, 0.12);
        cue("take_off");
      }
    } else if (phase === "land") {
      roaming = true;
      endMix();
      if (m.land) {
        playOnce(m.land, s.actions[moodOf()] || s.actions.idle, t, 0.12, 0.25);
        cue("land");
      }
    } else if (roaming) {
      // dosedl (nebo „zpět na bidýlko“ uprostřed cesty): do postoje aktuálního výrazu
      roaming = false;
      const next = s.actions[mood] || s.actions.idle;
      if (once && current === m.land) {
        once.after = next; // výraz se mohl změnit během přistání
        return run();
      }
      once = null;
      // výraz (mood) hlídal applyMood i během cesty – stačí prolnout do jeho postoje; i po dohraném přistání,
      // pokud se výraz změnil mezi dosednutím a koncem cesty (postoj by jinak zůstal starý)
      if (current !== next) {
        const prev = current;
        current = next;
        next.reset().setEffectiveWeight(1).play();
        next.crossFadeFrom(prev, prev === m.walk ? 0.5 : 0.3, false); // MRK-200: zastavení z chůze = posadit se
        s.zzz.visible = mood === "sleep";
        if (mood === "idle") scheduleVariant(t, VARIANT_SETTLE);
      }
    }
    if (reduceMotion.matches) update();
    else run();
  });
  // milník (MRK-191, mascot.js → jarvis-milestone): radostná reakce a vzácné oklepání; ve spánku a při omezeném pohybu nic
  // výraz se tu nekontroluje: mascot.js už zapsal novou náladu (milník = „success“), smyčka ji teprve převezme
  jarvis.addEventListener("jarvis-milestone", () => {
    if (reduceMotion.matches || document.hidden) return;
    celebrate = startCelebration(performance.now() / 1000);
    run();
  });
  // osobnost z agenta (mascot.js); po změně profilu v Hubu drak hned předvede typickou akci nového profilu
  const personalityOf = () => {
    try {
      return JSON.parse(jarvis.dataset.personality || "null");
    } catch {
      return null;
    }
  };
  // profil, který mascot.js stihl načíst dřív, než se 3D postavila (bez náhledu)
  const initial = personalityOf();
  if (initial) {
    traits = normalizeTraits(initial.traits);
    personalityRev = initial.rev ?? 0;
  }
  jarvis.addEventListener("jarvis-personality", () => {
    const p = personalityOf();
    traits = normalizeTraits(p?.traits);
    const rev = p?.rev ?? 0;
    const changed = personalityRev !== null && rev !== personalityRev;
    personalityRev = rev;
    if (!changed || reduceMotion.matches || document.hidden || mood !== "idle" || !s.variants.length) return;
    const name = previewVariant(s.variants.map((a) => a.getClip().name), traits);
    if (name) queued = { name, at: performance.now() / 1000 + 0.3 };
    run();
  });
  // život kolem PC (MRK-180): po návratu k PC jednou přivítá – i když se nejdřív probouzí ze spánku
  const lifeOf = () => {
    try {
      return JSON.parse(jarvis.dataset.life || "null");
    } catch {
      return null;
    }
  };
  const applyLife = (greet) => {
    life = normalizeLife(lifeOf());
    const returned = lifeRev !== null && life.returnRev !== lifeRev;
    lifeRev = life.returnRev;
    if (!greet || !returned || reduceMotion.matches || document.hidden) return;
    welcomeUntil = performance.now() / 1000 + WELCOME_WINDOW;
    run();
  };
  applyLife(false); // stav, který mascot.js stihl načíst dřív, než se 3D postavila (bez přivítání)
  jarvis.addEventListener("jarvis-life", () => applyLife(true));
  jarvis.addEventListener("pointerleave", () => {
    pointer = null;
    track = null;
  });
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    stop();
    jarvis.classList.remove("has-3d"); // zpátky na SVG
  });

  update();
}

start();
