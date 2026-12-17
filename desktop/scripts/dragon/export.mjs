// MRK-178: export draka do binárního glTF (GLB) v Node. Sdílí build skript i test.
import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { buildDragon } from "./model.mjs";
import { triangles } from "./geometry.mjs";

// GLTFExporter převádí Blob přes FileReader, který Node nemá – stačí minimální náhrada.
if (typeof globalThis.FileReader === "undefined") {
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = buf;
        this.onloadend?.();
      });
    }
    readAsDataURL(blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(buf).toString("base64")}`;
        this.onloadend?.();
      });
    }
  };
}

export function countTriangles(root) {
  let n = 0;
  root.traverse((o) => {
    if (o.isMesh) n += triangles(o.geometry);
  });
  return n;
}

export async function exportDragonGlb() {
  const { root } = buildDragon();
  let animations = [];
  try {
    const { buildClips } = await import("./animations.mjs");
    animations = buildClips(root);
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
  }
  const scene = new THREE.Scene();
  scene.add(root);
  const result = await new GLTFExporter().parseAsync(scene, { binary: true, animations });
  return {
    glb: Buffer.from(result),
    triangles: countTriangles(root),
    clips: animations.map((c) => c.name),
  };
}
