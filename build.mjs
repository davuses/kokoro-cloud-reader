// Build script: bundles MV3 extension for Firefox (./dist) and/or Chrome/Edge/Brave (./dist-chrome)
// Usage:
//   node build.mjs                  (default: firefox -> ./dist)
//   node build.mjs --target=chrome  (chrome -> ./dist-chrome)
//   node build.mjs --target=all     (both ./dist and ./dist-chrome)
//   node build.mjs --watch          (watch mode for selected target)
import * as esbuild from "esbuild";
import { cp, mkdir, rm, readFile, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const watch = process.argv.includes("--watch");
const targetArg = (process.argv.find((a) => a.startsWith("--target=")) || "--target=firefox").split("=")[1];
const targets = targetArg === "all" ? ["firefox", "chrome"] : [targetArg === "chrome" ? "chrome" : "firefox"];
const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

function buildManifest(baseManifest, target) {
  const m = structuredClone(baseManifest);
  if (target === "chrome") {
    delete m.browser_specific_settings;
    m.minimum_chrome_version = "116";
    m.background = {
      service_worker: "background.js",
      type: "module",
    };
    m.content_security_policy = {
      extension_pages: "script-src 'self'; object-src 'self'",
    };
  }
  return m;
}

async function copyStatic(outDir, target) {
  await mkdir(outDir, { recursive: true });
  const baseManifest = JSON.parse(await readFile(path.join(root, "src/manifest.json"), "utf8"));
  const manifest = buildManifest(baseManifest, target);
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const staticPairs = [
    ["src/content/content.css", "content.css"],
    ["src/shared/tokens.css", "shared/tokens.css"],
    ["src/popup/popup.html", "popup/popup.html"],
    ["src/popup/popup.css", "popup/popup.css"],
    ["src/options/options.html", "options/options.html"],
    ["src/options/options.css", "options/options.css"],
    ["src/reader/reader.html", "reader/reader.html"],
    ["src/reader/reader.css", "reader/reader.css"],
    ["src/player-frame/player-frame.html", "player-frame/player-frame.html"],
  ];

  for (const [srcRel, dstRel] of staticPairs) {
    const srcPath = path.join(root, srcRel);
    const dstPath = path.join(outDir, dstRel);
    if (existsSync(srcPath)) {
      await mkdir(path.dirname(dstPath), { recursive: true });
      await cp(srcPath, dstPath);
    }
  }

  for (const dir of ["icons", "fonts"]) {
    const srcDir = path.join(root, "src", dir);
    if (existsSync(srcDir)) {
      await cp(srcDir, path.join(outDir, dir), { recursive: true });
    }
  }
}

function getBuilds(outDir) {
  return [
    { entryPoints: [path.join(root, "src/background.js")], outfile: path.join(outDir, "background.js"), format: "esm" },
    { entryPoints: [path.join(root, "src/content/content.js")], outfile: path.join(outDir, "content.js"), format: "iife" },
    { entryPoints: [path.join(root, "src/player-frame/player-frame.js")], outfile: path.join(outDir, "player-frame/player-frame.js"), format: "iife" },
    { entryPoints: [path.join(root, "src/reader/reader.js")], outfile: path.join(outDir, "reader/reader.js"), format: "esm" },
    { entryPoints: [path.join(root, "src/popup/popup.js")], outfile: path.join(outDir, "popup/popup.js"), format: "esm" },
    { entryPoints: [path.join(root, "src/options/options.js")], outfile: path.join(outDir, "options/options.js"), format: "esm" },
  ];
}

async function buildTarget(target) {
  const outDir = path.join(root, target === "chrome" ? "dist-chrome" : "dist");
  const common = {
    bundle: true,
    target: target === "chrome" ? "chrome116" : "firefox140",
    sourcemap: false,
    logLevel: "info",
  };
  const builds = getBuilds(outDir);

  await rm(outDir, { recursive: true, force: true });
  await copyStatic(outDir, target);
  if (watch) {
    const ctxs = await Promise.all(builds.map((b) => esbuild.context({ ...common, ...b })));
    await Promise.all(ctxs.map((c) => c.watch()));
    console.log(`watching (${target})…`);
  } else {
    await Promise.all(builds.map((b) => esbuild.build({ ...common, ...b })));
    const sizes = [];
    for (const b of builds) {
      const s = await stat(b.outfile);
      sizes.push(`${path.relative(outDir, b.outfile)}: ${(s.size / 1024).toFixed(1)} KB`);
    }
    console.log(sizes.join("\n"));
    console.log(`\nBuilt (${target}) → ${outDir}\n`);
  }
}

async function run() {
  for (const target of targets) {
    await buildTarget(target);
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
