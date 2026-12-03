/**
 * @file scripts/start-dev.js
 * Unified development runner starting Backend (with optional embedded worker) and Frontend concurrently.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const rootDir = path.resolve(path.dirname(__filename), "..");

function loadBackendEnv(envFilePath) {
  const loaded = {};
  if (!fs.existsSync(envFilePath)) return loaded;
  const raw = fs.readFileSync(envFilePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    loaded[key] = val;
  }
  return loaded;
}

const backendEnv = loadBackendEnv(path.join(rootDir, "backend2", ".env"));
const internalToken =
  process.env.INTERNAL_API_TOKEN ||
  backendEnv.INTERNAL_API_TOKEN ||
  crypto.randomBytes(32).toString("hex");

const sharedEnv = {
  ...backendEnv,
  ...process.env,
  INTERNAL_API_TOKEN: internalToken,
  INTERNAL_API_URL: process.env.INTERNAL_API_URL || `http://127.0.0.1:${backendEnv.PORT || 5000}/internal`,
  FORCE_COLOR: "true",
};

const useEmbeddedWorker = sharedEnv.ENABLE_EMBEDDED_WORKER === "true";

console.log("==================================================");
console.log("  FLOWCLAIM UNIFIED DEVELOPMENT RUNNER");
console.log("==================================================");

function runProcess(name, cmdString, cwd) {
  const proc = spawn(cmdString, {
    cwd,
    shell: true,
    env: sharedEnv,
  });

  proc.stdout.on("data", (data) => {
    process.stdout.write(`[${name}] ${data}`);
  });

  proc.stderr.on("data", (data) => {
    process.stderr.write(`[${name}] ${data}`);
  });

  proc.on("close", (code) => {
    console.log(`[${name}] process exited with code ${code}`);
  });

  return proc;
}

// 1. Start Backend API Server (hosts embedded worker when ENABLE_EMBEDDED_WORKER=true)
console.log(`[Runner] Starting Backend2 API on http://localhost:${sharedEnv.PORT || 5000}...`);
const backend = runProcess("Backend", "node src/server.js", path.join(rootDir, "backend2"));

// 2. Start standalone Worker Daemon only if embedded worker is disabled
let worker = null;
if (useEmbeddedWorker) {
  console.log("[Runner] Embedded BullMQ worker enabled inside Backend2.");
} else {
  console.log("[Runner] Starting standalone BullMQ Background Worker Daemon...");
  worker = runProcess("Worker", "node src/worker.js", path.join(rootDir, "worker"));
}

// 3. Start Frontend Client
console.log("[Runner] Starting Vite Frontend on http://localhost:5173...");
const frontend = runProcess("Frontend", "npm run dev", path.join(rootDir, "frontend"));

process.on("SIGINT", () => {
  console.log("\n[Runner] Shutting down FlowClaim services...");
  backend.kill();
  if (worker) worker.kill();
  frontend.kill();
  process.exit(0);
});
