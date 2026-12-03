// Updates docs/updates.json for Firefox self-hosted extension auto-updates.
// Usage: node scripts/update-manifest.mjs [path/to/signed.xpi]
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const manifest = JSON.parse(await readFile(path.join(root, "src", "manifest.json"), "utf8"));
const addonId = manifest.browser_specific_settings?.gecko?.id;
const version = manifest.version;
const minVersion = manifest.browser_specific_settings?.gecko?.strict_min_version || "140.0";
if (!addonId || !version) {
  throw new Error("Missing gecko.id or version in src/manifest.json");
}

const repo = process.env.GITHUB_REPO || "davuses/kokoro-cloud-reader";
const assetName = `kokoro-cloud-reader-${version}-signed.xpi`;
const xpiPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "web-ext-artifacts", assetName);

if (!existsSync(xpiPath)) {
  throw new Error(`Signed XPI not found at ${xpiPath}`);
}

const xpiBytes = await readFile(xpiPath);
const sha256 = crypto.createHash("sha256").update(xpiBytes).digest("hex");
const updateLink = `https://github.com/${repo}/releases/download/v${version}/${assetName}`;

const docsDir = path.join(root, "docs");
const updatesPath = path.join(docsDir, "updates.json");
await mkdir(docsDir, { recursive: true });

let data = { addons: { [addonId]: { updates: [] } } };
if (existsSync(updatesPath)) {
  try {
    const parsed = JSON.parse(await readFile(updatesPath, "utf8"));
    if (parsed?.addons?.[addonId]?.updates && Array.isArray(parsed.addons[addonId].updates)) {
      data = parsed;
    }
  } catch {
    // Recreate if invalid
  }
}

const updates = data.addons[addonId].updates.filter((u) => u.version !== version);
updates.push({
  version,
  update_link: updateLink,
  update_hash: `sha256:${sha256}`,
  applications: {
    gecko: {
      strict_min_version: minVersion,
    },
  },
});

data.addons[addonId].updates = updates;
await writeFile(updatesPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
console.log(`Updated docs/updates.json for ${addonId} v${version}`);
console.log(`  update_link: ${updateLink}`);
console.log(`  update_hash: sha256:${sha256}`);
