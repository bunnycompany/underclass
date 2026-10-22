import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSwarmPreflightTasks, createParallelAgentsTool } from "../../dist/tools/parallel-agents.js";
import { activities } from "../../dist/activity.js";

describe("swarm preflight task construction", () => {
  it("reports the actual delegation batch size and settled outcomes", async () => {
    const oldIds = new Set(activities.entries.keys());
    try {
      const tool = createParallelAgentsTool({ modelArgs: [], runnerFactory: () => ({
        async run(task) {
          if (task.branch.endsWith('bad')) throw new Error('fixture failed');
          return { text: 'verified fixture findings', stderr: '' };
        },
      }) });
      await tool.execute('batch', { tasks: [{ name: 'good', prompt: 'inspect A' }, { name: 'bad', prompt: 'inspect B' }] });
      const row = [...activities.entries.values()].find((r) => !oldIds.has(r.id) && r.label === 'parallel agents');
      assert.equal(row.stepTotal, 2);
      assert.equal(row.step, 2);
      assert.equal(row.status, 'failed');
    } finally {
      for (const id of activities.entries.keys()) if (!oldIds.has(id)) activities.entries.delete(id);
    }
  });
  it("creates three distinct, read-only investigations grounded in the issue", () => {
    const issue = "Fix all three behaviors in the parser and preserve existing compatibility.";
    const tasks = buildSwarmPreflightTasks(issue);
    assert.deepEqual(tasks.map((task) => task.name), ["source-map", "acceptance-map", "neighboring-patterns"]);
    assert.match(tasks[0].prompt, /closest existing tests/);
    for (const task of tasks) {
      assert.match(task.prompt, /ISSUE:/);
      assert.match(task.prompt, /Fix all three behaviors/);
      assert.match(task.prompt, /Do not edit files or run commands/);
    }
  });

  it("bounds issue text to the read-only tool's prompt limit", () => {
    const tasks = buildSwarmPreflightTasks("x".repeat(20_000));
    assert.equal(tasks.length, 3);
    assert.ok(tasks.every((task) => task.prompt.length <= 8_000));
  });

  it("surfaces bounded timeout output as partial and unverified", async () => {
    const tool = createParallelAgentsTool({
      modelArgs: [],
      runnerFactory: () => ({
        async run() {
          const error = new Error("agent timed out after 30s");
          Object.assign(error, { partialResult: { text: "candidate path: src/parser.py:42", stderr: "", truncated: false } });
          throw error;
        },
      }),
    });
    const result = await tool.execute("test", { tasks: [{ name: "source-map", prompt: "locate the implementation" }] });
    assert.equal(result.details.results[0].ok, false);
    assert.equal(result.details.results[0].partialText, "candidate path: src/parser.py:42");
    assert.match(result.content[0].text, /Partial, unverified output/);
    assert.match(result.content[0].text, /candidate path: src\/parser\.py:42/);
  });
});
