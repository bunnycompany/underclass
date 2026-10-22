import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withWorkspaceWrite } from "../../dist/tools/workspace-write.js";

function mockTool() {
  return {
    name: "write",
    description: "write",
    parameters: {},
    async execute(_id, params) { return params.path; },
  };
}

test("allows writes inside the checkout and rejects external paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "under-write-root-"));
  const outside = mkdtempSync(join(tmpdir(), "under-write-outside-"));
  try {
    const tool = withWorkspaceWrite(mockTool(), root);
    assert.equal(await tool.execute("a", { path: "src/new.py", content: "ok" }), "src/new.py");
    assert.throws(() => tool.execute("b", { path: join(outside, "scratch.py"), content: "no" }), /inside the task checkout/);
    assert.throws(() => tool.execute("c", { path: "../escape.py", content: "no" }), /inside the task checkout/);
    assert.throws(() => tool.execute("d", { edits: [{ path: "src/ok.py" }, { path: join(outside, "escape.py") }] }), /every target must resolve inside the task checkout/);
    assert.doesNotThrow(() => tool.execute("e", { edits: [{ path: "src/a.py" }, { path: "src/b.py" }] }));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("rejects symlink escapes while allowing a symlinked directory inside root", async () => {
  const root = mkdtempSync(join(tmpdir(), "under-write-root-"));
  const outside = mkdtempSync(join(tmpdir(), "under-write-outside-"));
  try {
    mkdirSync(join(root, "src"));
    symlinkSync(outside, join(root, "escape"), "dir");
    const tool = withWorkspaceWrite(mockTool(), root);
    assert.throws(() => tool.execute("a", { path: "escape/scratch.py", content: "no" }), /inside the task checkout/);
    assert.throws(() => tool.execute("a2", { edits: [{ path: "src/ok.py" }, { path: "escape/scratch.py" }] }), /inside the task checkout/);
    assert.equal(await tool.execute("b", { path: "src/new.py", content: "ok" }), "src/new.py");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
