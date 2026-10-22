/**
 * Copy non-TypeScript assets into dist/.
 *
 * `tsc` emits only what it compiles, so anything the package needs at runtime
 * that is not a .ts file has to be copied here. Getting this wrong is a
 * uniquely nasty class of bug: in a source checkout the file is still on disk
 * one directory up, so everything works locally and only the published tarball
 * is broken. Hence the assertion at the end — a missing asset fails the build.
 */
import { copyFileSync, mkdirSync, existsSync, chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

const ASSETS = [
  ["src/data/providers.json", "dist/data/providers.json"],
  ["src/shell/plugin.zsh", "dist/shell/plugin.zsh"],
  // Built-in workflows. These are .mjs on purpose — they are executed as
  // scripts by `under workflow`, never compiled — so tsc does not emit them.
  ["src/workflows/review.mjs", "dist/workflows/review.mjs"],
  ["src/workflows/understand.mjs", "dist/workflows/understand.mjs"],
  ["src/workflows/overnight.mjs", "dist/workflows/overnight.mjs"],
];

const missing = [];
for (const [from, to] of ASSETS) {
  if (!existsSync(from)) {
    missing.push(from);
    continue;
  }
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}
if (missing.length) {
  console.error(`copy-assets: missing source asset(s):\n  ${missing.join("\n  ")}`);
  process.exit(1);
}

// tsc's output is never executable (live-reproduced: a plain `rm -rf dist &&
// npm run build`, no separate `npm link`/`npm install` step to trigger npm's
// own bin-chmod, left the linked `under` command permission-denied). npm does
// chmod +x whatever "bin" points at on a real install, but nothing in THIS
// pipeline does, so a rebuild in an existing checkout — the ordinary local
// dev loop — silently breaks it. Belt and braces: don't depend on install
// machinery to make a freshly-built bin runnable.
for (const bin of ["dist/index.js", "dist/danger.js"]) {
  if (existsSync(bin)) chmodSync(bin, 0o755);
}

// Same alpha version can have several local builds. Identify the actual loaded
// runtime, including dirty-tree changes, without embedding paths or secrets.
function runtimeFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? runtimeFiles(path) : /\.(?:js|mjs|zsh|json)$/.test(path) && entry.name !== "build-info.json" ? [path] : [];
  });
}
const hash = createHash("sha256");
for (const path of runtimeFiles("dist").sort()) hash.update(path).update("\0").update(readFileSync(path)).update("\0");
writeFileSync("dist/build-info.json", JSON.stringify({ id: hash.digest("hex").slice(0, 12), builtAt: new Date().toISOString() }) + "\n");
