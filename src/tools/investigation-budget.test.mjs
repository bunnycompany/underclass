import test from "node:test";
import assert from "node:assert/strict";
import { createInvestigationBudget, createToolBatchBudget } from "../../dist/tools/investigation-budget.js";

test("investigation handoff counts completed calls, not starts or edits", () => {
  const budget = createInvestigationBudget(2);
  assert.equal(budget.observe({ type: "tool_execution_start", toolName: "read" }), false);
  assert.equal(budget.completed, 0);
  assert.equal(budget.observe({ type: "tool_execution_end", toolName: "edit" }), false);
  assert.equal(budget.observe({ type: "tool_execution_end", toolName: "fan_out" }), false);
  assert.equal(budget.completed, 0);
  assert.equal(budget.observe({ type: "tool_execution_end", toolName: "read" }), false);
  assert.equal(budget.completed, 1);
  assert.equal(budget.observe({ type: "tool_execution_start", toolName: "bash" }), false);
  assert.equal(budget.observe({
    type: "tool_execution_end", toolName: "read", isError: true,
    result: { content: [{ type: "text", text: 'Tool call "read" was not executed: the response hit the output token limit.' }] },
  }), false);
  assert.equal(budget.observe({ type: "tool_execution_end", toolName: "bash" }), false);
  assert.equal(budget.completed, 2);
  for (const stopReason of ["aborted", "error", "length"]) {
    assert.equal(budget.observe({ type: "turn_end", message: { stopReason } }), false);
  }
  assert.equal(budget.observe({ type: "turn_end" }), true);
});

test("a batch can exceed the soft target without an intermediate handoff", () => {
  const budget = createInvestigationBudget(2);
  assert.equal(budget.observe({ type: "turn_end" }), false);
  for (let i = 0; i < 10; i++) {
    assert.equal(budget.observe({ type: "tool_execution_end", toolName: "read" }), false);
  }
  assert.equal(budget.completed, 10);
  assert.equal(budget.observe({ type: "turn_end" }), true);
});

test("repair and verification budgets count successful or failed completed edits, not starts", () => {
  const budget = createToolBatchBudget(2);
  assert.equal(budget.observe({ type: "tool_execution_start", toolName: "edit" }), false);
  assert.equal(budget.observe({ type: "tool_execution_end", toolName: "edit" }), false);
  assert.equal(budget.observe({ type: "turn_end" }), false);
  assert.equal(budget.observe({ type: "tool_execution_end", toolName: "write", isError: true }), false);
  assert.equal(budget.observe({ type: "turn_end" }), true);
  assert.equal(budget.completed, 2);
});
