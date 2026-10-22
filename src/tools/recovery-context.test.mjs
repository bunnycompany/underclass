import test from "node:test";
import assert from "node:assert/strict";
import { buildRecoveryEvidence, buildVerificationPrompt, navigateToTaskForRepair, promptTaskRepairWithEvidence, renderTaskRepairPrompt, retryAfterConnectionFailure } from "../../dist/tools/recovery-context.js";

test("host verification cannot turn missing infrastructure into a source repair", () => {
  const prompt = buildVerificationPrompt(false);
  assert.match(prompt, /Do not run pytest, install dependencies/);
  assert.match(prompt, /tests were not run/);
  assert.match(prompt, /formatting only, not behavior/);
  assert.doesNotMatch(prompt, /Run pytest directly/);
});

test("native verification retains focused test execution and evidence requirements", () => {
  assert.match(buildVerificationPrompt(true), /Run pytest directly with `-q --disable-warnings`/);
  assert.match(buildVerificationPrompt(true), /Only claim success when the tool result explicitly shows the tests passed/);
});

test("recovery evidence keeps bounded successful read/search outputs and omits commands/errors", () => {
  const messages = [
    { role: "assistant", content: [
      { type: "toolCall", id: "a", name: "read", arguments: { path: "src/thing.py", limit: 200 } },
      { type: "toolCall", id: "b", name: "bash", arguments: { command: "cat secret" } },
      { type: "toolCall", id: "c", name: "grep", arguments: { pattern: "Thing" } },
    ] },
    { role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: "source excerpt" }] },
    { role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: "must not be copied" }] },
    { role: "toolResult", toolCallId: "c", toolName: "grep", isError: true, content: [{ type: "text", text: "failed search" }] },
  ];
  const evidence = buildRecoveryEvidence(messages);
  assert.match(evidence, /read .*src\/thing.py/);
  assert.match(evidence, /source excerpt/);
  assert.doesNotMatch(evidence, /must not be copied|failed search|secret/);
  assert.ok(buildRecoveryEvidence(messages, 80).length <= 80);
});

test("repair recovery navigates before the original task and explicitly resubmits its exact prompt", async () => {
  const calls = [];
  const session = {
    getUserMessagesForForking: () => [{ entryId: "current", text: "exact task report" }],
    async navigateTree(id, options) { calls.push(["navigate", id, options]); return { cancelled: false }; },
  };
  assert.equal(await navigateToTaskForRepair(session, "exact task report"), true);
  assert.deepEqual(calls[0], ["navigate", "current", { summarize: false, label: "bounded repair recovery" }]);
  const prompt = renderTaskRepairPrompt("file.py:12 evidence", "edit now", "exact task report");
  assert.match(prompt, /^exact task report\n\nContinue this original task report; preserve all of its acceptance criteria/);
  assert.match(prompt, /## Bounded repository evidence/);
  assert.match(prompt, /file\.py:12 evidence[\s\S]*edit now/);
});

test("repair recovery leaves the session untouched if the task is not the sole user turn", async () => {
  let navigated = false;
  const session = {
    getUserMessagesForForking: () => [
      { entryId: "old", text: "prior task" },
      { entryId: "current", text: "task" },
    ],
    async navigateTree() { navigated = true; },
    async prompt() { throw new Error("must not prompt"); },
  };
  assert.equal(await navigateToTaskForRepair(session, "task"), false);
  assert.equal(navigated, false);
});

for (const outcome of ['success', 'cancelled', 'error']) test(`repair navigation preserves the caller's tool restriction: ${outcome}`, async () => {
  let active = ['edit'];
  const session = {
    getActiveToolNames: () => active,
    setActiveToolsByName: names => { active = names; },
    getUserMessagesForForking: () => [{ entryId: 'task', text: 'repair task' }],
    async navigateTree() {
      active.push('read', 'bash');
      if (outcome === 'error') throw new Error('navigation failed');
      return { cancelled: outcome === 'cancelled' };
    },
  };
  if (outcome === 'error') await assert.rejects(navigateToTaskForRepair(session, 'repair task'), /navigation failed/);
  else assert.equal(await navigateToTaskForRepair(session, 'repair task'), outcome === 'success');
  assert.deepEqual(active, ['edit']);
});

test("bounded repair still prompts with original task and evidence when branching is unavailable", async () => {
  const prompts = [];
  const session = {
    getUserMessagesForForking: () => [{ entryId: "older", text: "prior turn" }, { entryId: "task", text: "issue report" }],
    async navigateTree() { throw new Error("branch unavailable"); },
    async prompt(value) { prompts.push(value); },
  };
  const restarted = await promptTaskRepairWithEvidence(session, "issue report", "src/module.py:42 verified source", "edit immediately");
  assert.equal(restarted, false);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Continue the original task report already present in this session/);
  assert.match(prompts[0], /src\/module\.py:42 verified source/);
  assert.match(prompts[0], /edit immediately/);
});

test("connection recovery retries once on the original task with verified evidence", async () => {
  const calls = [];
  const session = {
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "src/fix.py" } }] },
      { role: "toolResult", toolCallId: "read1", toolName: "read", content: [{ type: "text", text: "verified implementation excerpt" }] },
    ],
    getUserMessagesForForking: () => [{ entryId: "task", text: "task prompt" }],
    async navigateTree(id, options) { calls.push(["navigate", id, options]); return { cancelled: false }; },
    async prompt(prompt) { calls.push(["prompt", prompt]); },
  };
  assert.equal(await retryAfterConnectionFailure(session, "task prompt", "Connection error.", (e) => /connection/i.test(e)), true);
  assert.deepEqual(calls[0], ["navigate", "task", { summarize: false, label: "bounded repair recovery" }]);
  assert.match(calls[1][1], /^task prompt\n\nContinue this original task report/);
  assert.match(calls[1][1], /## Bounded repository evidence/);
  assert.match(calls[1][1], /verified implementation excerpt/);
  assert.match(calls[1][1], /Make the smallest source edit immediately/);
});

test("connection recovery does nothing for non-transport failures", async () => {
  let touched = false;
  const session = { messages: [], getUserMessagesForForking() { touched = true; return []; } };
  assert.equal(await retryAfterConnectionFailure(session, "task", "403: forbidden", (e) => /connection/i.test(e)), false);
  assert.equal(touched, false);
});
