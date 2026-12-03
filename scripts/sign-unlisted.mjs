// Loads AMO_JWT_ISSUER / AMO_JWT_SECRET from .env (if present) or process.env and runs web-ext sign --channel=unlisted.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const envPath = path.join(root, ".env");

const env = { ...process.env };
if (existsSync(envPath)) {
  const lines = (await readFile(envPath, "utf8")).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!env[k]) env[k] = v;
  }
}

const issuer = env.AMO_JWT_ISSUER || env.WEB_EXT_API_KEY;
const secret = env.AMO_JWT_SECRET || env.WEB_EXT_API_SECRET;
if (!issuer || !secret) {
  console.error("Missing AMO_JWT_ISSUER / AMO_JWT_SECRET in environment or .env");
  process.exit(1);
}

const webExtBin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "web-ext.cmd" : "web-ext");
const args = [
  "sign",
  "--channel=unlisted",
  "--source-dir=dist",
  "--artifacts-dir=web-ext-artifacts",
];

// Pass credentials strictly via env vars so they never appear in process command lines
const child = spawn(webExtBin, args, {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...env,
    WEB_EXT_API_KEY: issuer,
    WEB_EXT_API_SECRET: secret,
  },
});

child.on("exit", (code) => process.exit(code ?? 1));
