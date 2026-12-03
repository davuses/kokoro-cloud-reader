// Builds dist-chrome/ and zips it into web-ext-artifacts/kokoro-cloud-reader-<version>-chrome.zip
// ready for Chrome Web Store upload or manual distribution.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distChrome = path.join(root, "dist-chrome");
const outDir = path.join(root, "web-ext-artifacts");

execFileSync(process.execPath, [path.join(root, "build.mjs"), "--target=chrome"], { cwd: root, stdio: "inherit" });
const manifest = JSON.parse(await readFile(path.join(distChrome, "manifest.json"), "utf8"));
const zipPath = path.join(outDir, `kokoro-cloud-reader-${manifest.version}-chrome.zip`);
await mkdir(outDir, { recursive: true });
if (existsSync(zipPath)) await rm(zipPath, { force: true });

if (process.platform === "win32") {
  execFileSync(
    "powershell",
    ["-NoProfile", "-Command", `Compress-Archive -Path '${distChrome}\\*' -DestinationPath '${zipPath}' -Force`],
    { stdio: "inherit" },
  );
} else {
  execFileSync("zip", ["-r", "-q", zipPath, "."], { cwd: distChrome, stdio: "inherit" });
}
console.log(`Packed Chrome MV3 zip → ${zipPath}`);
