#!/usr/bin/env node
// Real SpawnUnderRunner + real runtime argv; no model, endpoint or private state.
// Build to an isolated directory, then run BOTH commands (Bun is optional in CI):
//   UNDER_DIST=/absolute/isolated/dist node --test packages/under/src/runtime-launch.test.mjs
//   UNDER_DIST=/absolute/isolated/dist bun test packages/under/src/runtime-launch.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Reuse this file as a child entry. This is an argv/parser contract fixture,
// not Under's full CLI; the frozen-CLI stub evidence lives in bench/runtime-packaging.
if (process.env.UNDER_RUNTIME_LAUNCH_CHILD === "1") {
  const argv = process.argv.slice(2);
  const parsed = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: "string", short: "m" }, tools: { type: "string" },
    help: { type: "boolean" }, version: { type: "boolean" },
  } });
  process.stdout.write(JSON.stringify({ argv, ...parsed,
    runtime: process.versions.bun ? "bun" : "node",
    depth: process.env.UNDER_FANOUT_DEPTH,
  }));
  process.stderr.write("runtime-launch child diagnostic\n");
} else {
  const { test, after } = await import("node:test");
  const dist = process.env.UNDER_DIST
    ? pathToFileURL(join(resolve(process.env.UNDER_DIST), "/"))
    : new URL("../dist/", import.meta.url);
  const { SpawnUnderRunner, createFanOutRunner } = await import(new URL("runner.js", dist));
  const cwd = mkdtempSync(join(tmpdir(), "under-runtime-launch-"));
  after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = fileURLToPath(import.meta.url);
  const runtime = process.versions.bun ? "bun" : "node";
  const cases = [
    { name: "omitted arguments" },
    { name: "empty arguments", passthroughArgs: [], args: [] },
    { name: "model arguments", passthroughArgs: ["-m", "custom/stub-model"] },
    { name: "task arguments", args: ["--tools", "read"] },
    { name: "model and task arguments", passthroughArgs: ["-m", "custom/stub-model"], args: ["--tools", "read"] },
  ];
  for (const spec of cases) {
    for (const prompt of ["--help", "--version", "--not-an-under-option", "-1", "- inspect src"]) {
      test(`${runtime}: ${spec.name} protects ${JSON.stringify(prompt)}`, async () => {
        const runner = new SpawnUnderRunner({ entry, passthroughArgs: spec.passthroughArgs,
          timeoutMs: 5000, env: { UNDER_RUNTIME_LAUNCH_CHILD: "1" } });
        const result = await runner.run({ cwd, branch: "runtime-launch", prompt, args: spec.args });
        const child = JSON.parse(result.text);
        // Assert the full application argv: catches missing AND leaked extra markers,
        // and proves model/tool options were not accidentally converted to prompt text.
        assert.deepEqual(child.argv, [...(spec.passthroughArgs ?? []), ...(spec.args ?? []), "--", prompt]);
        assert.deepEqual(child.positionals, [prompt]);
        assert.deepEqual(child.values, {
          ...(spec.passthroughArgs?.length ? { model: "custom/stub-model" } : {}),
          ...(spec.args?.length ? { tools: "read" } : {}),
        });
        assert.equal(child.runtime, runtime, "child must retain its parent's runtime");
        assert.equal(result.stderr, "runtime-launch child diagnostic");
        assert.equal(result.truncated, false);
      });
    }
  }
  test(`${runtime}: empty fan-out factory protects a flag-shaped prompt`, async () => {
    const runner = createFanOutRunner({ entry, timeoutMs: 5000 });
    const result = await runner.run({ cwd, branch: "runtime-launch", prompt: "--help",
      env: { UNDER_RUNTIME_LAUNCH_CHILD: "1" } });
    const child = JSON.parse(result.text);
    assert.deepEqual(child.argv, ["--", "--help"]);
    assert.deepEqual(child.positionals, ["--help"]);
    assert.equal(child.runtime, runtime);
    assert.ok(Number(child.depth) >= 1);
  });
}
