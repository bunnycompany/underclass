import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const identity = fileURLToPath(new URL("../dist/identity.js", import.meta.url));
const source = `import { ident } from ${JSON.stringify(identity)}; console.log(ident().prompt);`;

function prompt(args, env = {}) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    encoding: "utf8",
    env: { ...process.env, UNDER_IDENTITY: "", ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

assert.equal(prompt([], { UNDER_IDENTITY: "_" }), "_>");
assert.equal(prompt([]), "under>");
console.log("identity tests passed");
