import test from "node:test";
import assert from "node:assert/strict";
import { createRepeatedEditGuard } from "../../dist/tools/repeated-edit-guard.js";

let sequence = 0;
const start = (args, toolName = "batch_edit", toolCallId = `call-${++sequence}`) => ({ type: "tool_execution_start", toolName, toolCallId, args });
const end = (isError, toolName = "batch_edit", toolCallId) => ({ type: "tool_execution_end", toolName, toolCallId, isError });

test("trips after consecutive edit failures at threshold", () => {
  const guard = createRepeatedEditGuard(2);
  assert.equal(guard.observe(start({ edits: [{ path: "a.py", old_text: "stale" }] })), false);
  assert.equal(guard.observe(end(true, "batch_edit", "call-1")), false);
  assert.equal(guard.observe(start({ edits: [{ path: "a.py", old_text: "different stale text" }] })), false);
  assert.equal(guard.observe(end(true, "batch_edit", "call-2")), true);
});

test("successful edits prevent repeated-failure detection", () => {
  const guard = createRepeatedEditGuard(2);
  guard.observe(start({ old_text: "one" }, "batch_edit", "a"));
  assert.equal(guard.observe(end(true, "batch_edit", "a")), false);
  guard.observe(start({ old_text: "two" }, "batch_edit", "b"));
  assert.equal(guard.observe(end(true, "batch_edit", "b")), true);
  const afterSuccess = createRepeatedEditGuard(2);
  afterSuccess.observe(start({ old_text: "one" }, "batch_edit", "c"));
  afterSuccess.observe(end(false, "batch_edit", "c"));
  afterSuccess.observe(start({ old_text: "two" }, "batch_edit", "d"));
  assert.equal(afterSuccess.observe(end(true, "batch_edit", "d")), false);
  guard.observe(start({ command: "git status" }, "bash"));
});

test("correlates concurrent calls by tool call id", () => {
  const guard = createRepeatedEditGuard(2);
  guard.observe(start({ old_text: "stale" }, "batch_edit", "a"));
  guard.observe(start({ old_text: "different stale" }, "edit", "b"));
  assert.equal(guard.observe(end(true, "batch_edit", "b")), false);
  assert.equal(guard.observe(end(true, "batch_edit", "a")), true);
});

test("can be armed only for recovery and reset between phases", () => {
  const guard = createRepeatedEditGuard(2);
  guard.setArmed(false);
  guard.observe(start({ old_text: "initial phase" }, "edit", "initial"));
  assert.equal(guard.observe(end(true, "edit", "initial")), false);
  guard.setArmed(true);
  guard.observe(start({ old_text: "bad recovery edit" }, "edit", "recovery-1"));
  assert.equal(guard.observe(end(true, "edit", "recovery-1")), false);
  guard.observe(start({ old_text: "still bad" }, "edit", "recovery-2"));
  assert.equal(guard.observe(end(true, "edit", "recovery-2")), true);
  guard.setArmed(false);
  assert.equal(guard.observe(start({ old_text: "after recovery" }, "edit", "later")), false);
});
