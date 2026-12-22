import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SENTINEL_ROOT = path.resolve(__dirname, "../frontend/public/sentinel");

test("Sentinel Humanoid 3D assets ship Three.js r170, JSM addons, shaders, and GLB head scan locally", () => {
  const html = fs.readFileSync(path.join(SENTINEL_ROOT, "index.html"), "utf8");
  assert.ok(html.includes("./vendor/build/three.module.js"), "Sentinel HTML must reference local three.module.js");
  assert.ok(html.includes("./vendor/models/LeePerrySmith.glb"), "Sentinel HTML must reference local LeePerrySmith.glb");
  assert.ok(html.includes("e.source === window.parent"), "Sentinel message handler must accept parent window messages");
  assert.ok(html.includes("EXT_color_buffer_float"), "Sentinel buildSurfaceMap must check EXT_color_buffer_float fallback");
  assert.ok(html.includes("THREE.UnsignedByteType"), "Sentinel buildSurfaceMap must provide UnsignedByteType fallback");

  const threeModule = fs.readFileSync(path.join(SENTINEL_ROOT, "vendor/build/three.module.js"), "utf8");
  assert.ok(threeModule.includes("REVISION = '170'"), "three.module.js must match bundled r170 JSM addons");

  const requiredFiles = [
    "index.html",
    "vendor/build/three.module.js",
    "vendor/models/LeePerrySmith.glb",
    "vendor/examples/jsm/postprocessing/EffectComposer.js",
    "vendor/examples/jsm/postprocessing/RenderPass.js",
    "vendor/examples/jsm/postprocessing/UnrealBloomPass.js",
    "vendor/examples/jsm/postprocessing/OutputPass.js",
    "vendor/examples/jsm/postprocessing/ShaderPass.js",
    "vendor/examples/jsm/postprocessing/MaskPass.js",
    "vendor/examples/jsm/postprocessing/Pass.js",
    "vendor/examples/jsm/shaders/CopyShader.js",
    "vendor/examples/jsm/shaders/LuminosityHighPassShader.js",
    "vendor/examples/jsm/shaders/OutputShader.js",
    "vendor/examples/jsm/loaders/GLTFLoader.js",
    "vendor/examples/jsm/math/MeshSurfaceSampler.js",
    "vendor/examples/jsm/utils/BufferGeometryUtils.js",
  ];

  for (const rel of requiredFiles) {
    const full = path.join(SENTINEL_ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing Sentinel asset: ${rel}`);
    assert.ok(fs.statSync(full).size > 0, `Empty Sentinel asset: ${rel}`);
  }
});

test("Sentinel static route serves CORS headers required by sandboxed opaque-origin iframe", async () => {
  const app = express();
  app.use("/sentinel", (_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  });
  app.use("/sentinel", express.static(SENTINEL_ROOT));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const resHtml = await fetch(`${baseUrl}/sentinel/index.html`, {
      headers: { Origin: "null" },
    });
    assert.equal(resHtml.status, 200);
    assert.equal(resHtml.headers.get("access-control-allow-origin"), "*");
    assert.equal(resHtml.headers.get("cross-origin-resource-policy"), "cross-origin");

    const resThree = await fetch(`${baseUrl}/sentinel/vendor/build/three.module.js`, {
      headers: { Origin: "null" },
    });
    assert.equal(resThree.status, 200);
    assert.equal(resThree.headers.get("access-control-allow-origin"), "*");
    assert.equal(resThree.headers.get("cross-origin-resource-policy"), "cross-origin");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
