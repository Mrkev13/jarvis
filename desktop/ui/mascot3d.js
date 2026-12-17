// MRK-175/178: 3D postavička Jarvise – malý kybernetický drak. Model a klipy jsou v GLB (scripts/build-dragon.mjs),
// přibalený jako base64 modul (CSP okna nepovoluje fetch). Výraz čte z data-mood tlačítka #jarvis (nastavuje mascot.js).
// Když WebGL nebo model nejde, zůstane SVG z MRK-17.
import * as THREE from "./vendor/three.module.min.js";
import { GLTFLoader } from "./vendor/GLTFLoader.js";
import DRAGON_GLB from "./vendor/jarvis-dragon.glb.js";

// barva světel (oči, reaktor, spáry); chyba = oranžovo-červená, spánek = tlumená tyrkysová
const MOOD_COLORS = {
  idle: 0x00d9ff, thinking: 0x00d9ff, success: 0x34d399, warning: 0xfbbf24, error: 0xff5a2e, sleep: 0x00d9ff,
};
const GLOW_INTENSITY = 2.2;
const FPS_ACTIVE = 30; // přechod mezi stavy, kurzor nad postavičkou
const FPS_IDLE = 15; // klidové smyčky stavů a mrkání
const FPS_SLEEP = 8; // spánek: jen pomalý dech
const FADE = 0.9; // s – prolnutí postoje při změně stavu
// MRK-179: v klidu občas krátká akce (rozhlédnutí, protažení, zívnutí…); klipy Idle_* z animations.mjs
const VARIANT_FADE = 0.5; // s – prolnutí z/do Idle
const VARIANT_GAP = [20, 60]; // s – náhodná pauza mezi akcemi
const VARIANT_SETTLE = 8; // s – po změně výrazu nebo odchodu kurzoru chvíli jen klidně sedí
// klip pro každý výraz (názvy v GLB z scripts/dragon/animations.mjs)
const CLIP_FOR_MOOD = { idle: "Idle", thinking: "Thinking", success: "Success", warning: "Warning", error: "Error", sleep: "Sleep" };
const VIEW_YAW = 0.62; // 3/4 pohled: tělo natočené doprava
const HEAD_TO_VIEWER = -0.32; // hlava se trochu otáčí k divákovi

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
  const rim = new THREE.DirectionalLight(0xd8f4ff, 3.2);
  rim.position.set(-2.5, 3, -4.5);
  const rim2 = new THREE.DirectionalLight(0xd8f4ff, 1.6);
  rim2.position.set(4, 1.5, -3);
  scene.add(key, fill, rim, rim2);

  const root = gltf.scene;
  const pivot = new THREE.Group();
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
  const eyes = ["L", "R"].map((s) => ({
    eye: node(`Eye_${s}`),
    open: node(`Eye_${s}_Open`),
    happy: node(`Eye_${s}_Happy`),
    closed: node(`Eye_${s}_Closed`),
  }));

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
  const variants = gltf.animations
    .filter((c) => c.name.startsWith("Idle_"))
    .map((c) => {
      const a = mixer.clipAction(c);
      a.setLoop(THREE.LoopOnce, 1);
      a.clampWhenFinished = true;
      return a;
    });

  // kamera: drak celý v záběru ve všech postojích (spánek vleže sahá dál dopředu), nad hlavou místo na ukazatele
  const box = new THREE.Box3();
  const sleepHead = new THREE.Vector3(); // „z“ ve spánku stoupají od hlavy ležícího draka
  for (const [mood, action] of [...Object.entries(actions), ...variants.map((a) => ["variant", a])]) {
    mixer.stopAllAction();
    action.play();
    mixer.setTime(0);
    scene.updateMatrixWorld(true);
    box.union(new THREE.Box3().setFromObject(pivot));
    if (mood === "sleep") new THREE.Box3().setFromObject(head).getCenter(sleepHead);
  }
  mixer.stopAllAction();
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const camera = new THREE.PerspectiveCamera(24, canvas.clientWidth / canvas.clientHeight, 0.1, 50);
  // vzdálenost tak, aby se do záběru vešly všechny rohy obálky (i ocas a tlapy) s malým okrajem
  const aim = center.clone().add(new THREE.Vector3(0, size.y * 0.06, 0));
  const dir = new THREE.Vector3(0, 0.16, 1).normalize();
  let dist = size.length() * 2;
  const corner = new THREE.Vector3();
  for (let i = 0; i < 4; i += 1) {
    camera.position.copy(aim).addScaledVector(dir, dist);
    camera.lookAt(aim);
    camera.updateMatrixWorld(true);
    let ext = 0;
    for (let k = 0; k < 8; k += 1) {
      corner.set(k & 1 ? box.max.x : box.min.x, k & 2 ? box.max.y : box.min.y, k & 4 ? box.max.z : box.min.z).project(camera);
      ext = Math.max(ext, Math.abs(corner.x), Math.abs(corner.y) * 1.08);
    }
    dist *= ext / 0.9;
  }
  camera.position.copy(aim).addScaledVector(dir, dist);
  camera.lookAt(aim);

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
  signs.position.set(center.x - size.x * 0.28, box.max.y + 0.05, center.z);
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

  return { scene, camera, mixer, actions, variants, glow, signMat, halos, head, eyes, dots, bang, zzz, rest: { headQ: head.quaternion.clone() } };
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
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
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
  let frameFps = FPS_IDLE;
  let stillRaf = 0; // jednorázový snímek při omezeném pohybu
  let nextVariant = Infinity; // kdy v klidu přijde další krátká akce
  let variantEnd = 0; // kdy se běžící akce začne prolínat zpět do Idle
  let lastVariant = null;
  const isVariant = () => s.variants.includes(current);
  const scheduleVariant = (t, extra = 0) => {
    nextVariant = t + extra + VARIANT_GAP[0] + Math.random() * (VARIANT_GAP[1] - VARIANT_GAP[0]);
  };
  // akce → zpět do Idle od začátku (varianty končí přesně v póze Idle v čase 0)
  const backToIdle = (t, instant) => {
    const v = current;
    current = s.actions.idle;
    current.reset().setEffectiveWeight(1).play();
    if (instant) v.stop();
    else current.crossFadeFrom(v, VARIANT_FADE, false);
    scheduleVariant(t);
  };

  const moodOf = () => (MOOD_COLORS[jarvis.dataset.mood] !== undefined ? jarvis.dataset.mood : "idle");
  const applyMood = (t, instant) => {
    const m = moodOf();
    if (m === mood) return;
    mood = m;
    moodSince = t;
    target.setHex(MOOD_COLORS[m]);
    const expr = m === "success" ? "happy" : m === "sleep" ? "closed" : "open";
    for (const e of s.eyes) for (const k of ["open", "happy", "closed"]) e[k].scale.setScalar(k === expr ? 1 : 0.0001);
    // postoj: prolnutí ze stávajícího klipu do klipu nového výrazu (při prvním snímku a omezeném pohybu rovnou)
    const next = s.actions[m];
    const prev = current;
    current = next;
    next.reset().setEffectiveWeight(1).play();
    if (prev && prev !== next && !instant) next.crossFadeFrom(prev, FADE, false);
    else for (const a of [...Object.values(s.actions), ...s.variants]) if (a !== next) a.stop();
    if (m === "idle") scheduleVariant(t, VARIANT_SETTLE);
    else nextVariant = Infinity;
    s.dots.visible = m === "thinking";
    s.bang.visible = m === "warning";
    s.zzz.visible = m === "sleep";
  };

  // vykreslí jeden snímek; nic neplánuje (plánuje jen smyčka `loop`)
  const draw = (now, force = false) => {
    const t = now / 1000;
    applyMood(t, force || !current);
    const sinceMood = t - moodSince;
    // krátké akce jen v klidu, bez kurzoru nad postavičkou a ne při omezeném pohybu (force)
    if (!force && current && mood === "idle") {
      if (isVariant()) {
        if (t >= variantEnd) backToIdle(t, false);
      } else if (pointer) {
        nextVariant = Math.max(nextVariant, t + VARIANT_SETTLE);
      } else if (t >= nextVariant && s.variants.length) {
        const pool = s.variants.filter((v) => v !== lastVariant);
        const v = pool[Math.floor(Math.random() * pool.length)];
        lastVariant = v;
        v.reset().setEffectiveWeight(1).play();
        v.crossFadeFrom(current, VARIANT_FADE, false);
        current = v;
        variantEnd = t + v.getClip().duration - VARIANT_FADE;
      }
    }
    const busy = pointer || sinceMood < FADE + 0.6 || isVariant();
    const fps = busy ? FPS_ACTIVE : mood === "sleep" ? FPS_SLEEP : FPS_IDLE;
    frameFps = fps;
    if (!force && now - lastFrame < 1000 / fps - 10) return; // tolerance: probuzení těsně před termínem už kreslí
    lastFrame = now;
    const dt = lastT === null ? 0 : Math.min(0.1, t - lastT);
    lastT = t;

    s.head.quaternion.copy(s.rest.headQ); // klip ji přepíše; bez stopy pro hlavu se natočení nesmí sčítat
    s.mixer.update(dt);

    // světla podle výrazu: plynulý přechod barvy, ve spánku tlumené, při přemýšlení pulz
    color.lerp(target, force ? 1 : 0.12);
    const sleep = mood === "sleep";
    const pulse = mood === "thinking" ? 0.5 + 0.5 * Math.sin(t * 5) : 0.5 + 0.5 * Math.sin(t * 2.1);
    const level = (mood === "thinking" ? 0.75 + 0.35 * pulse : 0.92 + 0.08 * pulse) * (sleep ? 0.35 : 1);
    s.glow.emissive.copy(color);
    s.glow.emissiveIntensity = GLOW_INTENSITY * level;
    s.signMat.color.copy(color);
    for (const h of s.halos) {
      h.material.color.copy(color);
      h.material.opacity = h.userData.base * level;
    }

    // hlava se otáčí k divákovi a sleduje kurzor (vrstva nad klipem)
    const awake = sleep ? 0 : 1;
    lookX += ((pointer ? pointer.x * 0.45 : 0) - lookX) * (force ? 1 : 0.12);
    lookY += ((pointer ? pointer.y * 0.22 : 0) - lookY) * (force ? 1 : 0.12);
    look.set(lookY * awake, (HEAD_TO_VIEWER + lookX) * awake, 0);
    s.head.quaternion.multiply(lookQ.setFromEuler(look));

    // mrkání (jen otevřené oči): krátké přivření Eye_* na ose Y
    let open = 1;
    if (!force && (mood === "idle" || mood === "thinking" || mood === "warning")) {
      if (t > nextBlink) nextBlink = t + 2.8 + Math.random() * 4;
      const left = nextBlink - t;
      if (left < 0.16) open = Math.max(0.08, Math.abs(left - 0.08) / 0.08);
    }
    for (const e of s.eyes) e.eye.scale.y = open;

    s.dots.children.forEach((d, i) => {
      d.position.y = i * 0.04 + Math.max(0, Math.sin(t * 5 - i * 0.7)) * 0.05;
    });
    s.bang.position.y = Math.sin(t * 3) * 0.02;
    s.zzz.children.forEach((z, i) => {
      const k = (t * 0.35 + i * 0.5) % 1;
      z.position.y = i * 0.13 + k * 0.12;
      z.scale.setScalar(0.8 + k * 0.4);
    });

    renderer.render(s.scene, s.camera);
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
    if (document.hidden) return;
    stillRaf = requestAnimationFrame((now) => {
      stillRaf = 0;
      if (isVariant()) backToIdle(now / 1000, true); // rozběhnutá akce se při omezení pohybu zruší
      draw(now, true); // výraz + postoj rovnou bez prolnutí
      s.mixer.setTime(0);
      lastFrame = -Infinity;
      draw(now, true); // klidný snímek v cílovém postoji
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
