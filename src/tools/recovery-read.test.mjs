import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { withDefaultReadLimit, withReadPathRecovery } from "./recovery-read.ts";

test("benchmark read limit bounds default and explicit ranges while allowing later offsets", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "under-read-limit-"));
  try {
    await writeFile(join(cwd, "many.py"), Array.from({ length: 260 }, (_, i) => `LINE_${i + 1}`).join("\n"));
    const tool = withDefaultReadLimit(createReadToolDefinition(cwd), 80);
    const bounded = await tool.execute("bounded", { path: "many.py" }, undefined, undefined, {});
    const boundedText = bounded.content.map((block) => block.type === "text" ? block.text : "").join("\n");
    assert.match(boundedText, /LINE_80\b/);
    assert.doesNotMatch(boundedText, /LINE_81\b/);

    const oversized = await tool.execute("oversized", { path: "many.py", offset: 100, limit: 200 }, undefined, undefined, {});
    const oversizedText = oversized.content.map((block) => block.type === "text" ? block.text : "").join("\n");
    assert.match(oversizedText, /LINE_179\b/);
    assert.doesNotMatch(oversizedText, /LINE_180\b/);

    const explicit = await tool.execute("explicit", { path: "many.py", offset: 200, limit: 2 }, undefined, undefined, {});
    const explicitText = explicit.content.map((block) => block.type === "text" ? block.text : "").join("\n");
    assert.match(explicitText, /LINE_200\b/);
    assert.match(explicitText, /LINE_201\b/);
    assert.doesNotMatch(explicitText, /LINE_202\b/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("missing paths recover from a valid trailing repository directory", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "under-read-recovery-"));
  try {
    const stats = join(cwd, "sympy", "stats");
    await mkdir(stats, { recursive: true });
    await writeFile(join(stats, "rv.py"), "ANSWER = 42\n");

    const tool = withReadPathRecovery(createReadToolDefinition(cwd), cwd);
    await assert.rejects(tool.execute(
      "missing-path",
      { path: "/wrong/checkout/sympy/stats/distributions.py" },
      undefined,
      undefined,
      {},
    ), (error) => {
      assert.match(error.message, /Working directory:/);
      assert.match(error.message, /sympy\/stats\/rv\.py/);
      assert.equal(error.cause.code, 'ENOENT');
      return true;
    });

    const read = await tool.execute("existing-path", { path: "sympy/stats/rv.py" }, undefined, undefined, {});
    assert.equal(read.content[0].text, "ANSWER = 42\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("non-ENOENT errors are not converted into path suggestions", async () => {
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const tool = withReadPathRecovery({ name: "read", execute: async () => { throw denied; } }, tmpdir());
  await assert.rejects(tool.execute("denied", { path: "secret.py" }), (error) => error === denied);
});

test("misspelled read arguments fail before execution rather than returning the wrong span", async () => {
  const original = createReadToolDefinition(tmpdir());
  let calls = 0;
  original.execute = async (_id, params) => { calls++; return { content: [{ type: 'text', text: JSON.stringify(params) }] }; };
  const tool = withDefaultReadLimit(withReadPathRecovery(original, tmpdir()), 80);
  for (const params of [{ path: 'source.py', 'offset》': 100 }, { path: 'source.py', limits: 2 },
    { path: 'source.py', '\u001b[2J': 1 }]) {
    await assert.rejects(tool.execute('typo', params), (error) => {
      assert.match(error.message, /Unknown read argument/);
      assert.match(error.message, /Allowed arguments: path, offset, limit/);
      assert.doesNotMatch(error.message, /\u001b/);
      return true;
    });
  }
  assert.equal(calls, 0);
  const result = await tool.execute('corrected', { path: 'source.py', offset: 100, limit: 2 });
  assert.deepEqual(JSON.parse(result.content[0].text), { path: 'source.py', offset: 100, limit: 2 });
  assert.equal(calls, 1);
});
