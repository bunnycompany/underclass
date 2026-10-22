import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findRipgrep, searchLines, searchTestLines } from "../../dist/tools/search-runner.js";
import { parseSearchOutput } from "../../dist/tools/repo-search.js";

test("grep fallback respects repository-relative filename globs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "under-search-fallback-"));
  try {
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(cwd, "docs"), { recursive: true });
    await writeFile(join(cwd, "src", "module.py"), "NEEDLE = 1\n");
    await writeFile(join(cwd, "docs", "module.md"), "NEEDLE = 2\n");
    const result = searchLines("NEEDLE", cwd, "**/*.py", "grep");
    assert.equal(result.error, null);
    assert.match(result.output, /src\/module\.py:1:NEEDLE/);
    assert.doesNotMatch(result.output, /docs\/module\.md/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("test-aware symbol search finds real test paths and excludes production sources", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "under-test-search-"));
  try {
    await mkdir(join(cwd, "pkg", "tests"), { recursive: true });
    await mkdir(join(cwd, "web", "__tests__"), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "pkg", "tests", "test_index.py"), "def test_reset_index(): pass\n");
    await writeFile(join(cwd, "web", "__tests__", "index.test.ts"), "it('reset_index', () => {})\n");
    await writeFile(join(cwd, "src", "index.ts"), "function reset_index() {}\n");
    const result = searchTestLines("reset_index", cwd, "grep");
    assert.equal(result.error, null);
    assert.match(result.output, /test_index\.py:1:/);
    assert.match(result.output, /index\.test\.ts:1:/);
    assert.doesNotMatch(result.output, /src\/index\.ts/);
    const rg = findRipgrep();
    if (rg) {
      const native = searchTestLines("reset_index", cwd, rg);
      assert.equal(native.error, null);
      assert.match(native.output, /test_index\.py:1:/);
      assert.match(native.output, /index\.test\.ts:1:/);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("search result parser deduplicates the same file and line", () => {
  const rows = parseSearchOutput("src/a.py:4:class Example\nsrc/a.py:4:class Example\nsrc/a.py:8:class Other\n", 10);
  assert.deepEqual(rows.map(({ file, line }) => `${file}:${line}`), ["src/a.py:4", "src/a.py:8"]);
});

test("grep fallback executes the alternation and declaration patterns used by the symbol index", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "under-search-regex-"));
  try {
    await writeFile(join(cwd, "module.py"), "class Alpha:\n    pass\ndef Beta(x):\n    return x\n");
    const result = searchLines("^\\s*(def|class)\\s+(Alpha|Beta)\\b", cwd, "*.py", "grep");
    assert.equal(result.error, null);
    assert.match(result.output, /class Alpha/);
    assert.match(result.output, /def Beta/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
