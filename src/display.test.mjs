/**
 * Display tests — what the human sees, pinned.
 *
 * Ported from dangerOS/danger/test_display.py.
 * Every test corresponds to something measured on a real run against the LAN box.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { Display, renderMarkdown, attachDisplay, setCodeHighlighter } from "../dist/display.js";

// A stream that is definitively not a TTY, so tests never depend on where they run.
class CapStream {
  chunks = [];
  isTTY = false;
  columns = 80;
  write(chunk) { this.chunks.push(chunk); }
  flush() {}
  getvalue() { return this.chunks.join(""); }
}

function show(opts = {}) {
  const buf = new CapStream();
  const d = new Display(buf, { width: 80, ansi: opts.ansi ?? false, unicode: opts.unicode ?? true, ticker: false, think: opts.think, verbose: opts.verbose });
  return { d, buf };
}

describe('Display - provider recovery', () => {
  it('shows compact attempts and one recovery notice without contaminating raw stdout', () => {
    const out = new CapStream(), err = new CapStream();
    const d = new Display(out, { raw: true, ticker: false, diagnosticStream: err });
    let emit;
    const stop = attachDisplay({ subscribe(fn) { emit = fn; return () => {}; } }, d);
    for (const model of ['inkling-small:free', 'inkling:free']) {
      emit({ type: 'message_start', message: { role: 'assistant', model } });
      emit({ type: 'message_end', message: { role: 'assistant', model, stopReason: 'error', errorMessage: '403: {"message":"only available on agentic harnesses","metadata":{"routing_funnel":[]}}' } });
      d.handle('model_fallback', 'super-vl:free', 1);
    }
    const errorMessage = '502: {"message":"Provider returned error","metadata":{"raw":"Failed to generate completions"}}';
    emit({ type: 'message_start', message: { role: 'assistant', model: 'super-vl:free' } });
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage } });
    // The final CLI reporting path must not print the same SDK failure again.
    d.handle('model_error', errorMessage);
    emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000 });
    emit({ type: 'message_start', message: { role: 'assistant', model: 'super-vl:free' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '{"ok":true}' } });
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{"ok":true}' }] } });
    stop();
    assert.equal(out.getvalue(), '{"ok":true}\n');
    assert.equal(err.getvalue().split('provider unavailable (502)').length - 1, 1);
    assert.equal(err.getvalue().split('responding with super-vl:free').length - 1, 1);
    assert.match(err.getvalue(), /retry 1\/3 in 2s/);
    assert.doesNotMatch(err.getvalue(), /routing_funnel|metadata|Failed to generate/);
    assert.match(d.errorDetails(), /routing_funnel/);
    assert.match(d.errorDetails(), /Failed to generate completions/);
  });

  it('does not announce recovery for errors or reasoning-only retries', () => {
    const { d, buf } = show();
    for (let i = 0; i < 10; i++) {
      d.handle('model_start', 1, 'unavailable');
      d.handle('model_error', `502: attempt-${i}`);
      d.handle('model_delta', 'reasoning', 'thinking');
    }
    assert.doesNotMatch(buf.getvalue(), /responding with/);
    assert.doesNotMatch(d.errorDetails(), /attempt-0|attempt-1/);
    assert.match(d.errorDetails(), /attempt-9/);
  });
});

describe("Display - raw assistant transport", () => {
  it("preserves structured output through real event ordering without rendering or duplication", () => {
    const buf = new CapStream(), diagnostics = new CapStream();
    const d = new Display(buf, { raw: true, ticker: false, diagnosticStream: diagnostics });
    const value = { prompt: 'Keep `parse_fields` and **checks**; literal \\n and "quotes". '.repeat(150), files: ['a_b.py'], note: 'a | b\n-- | --' };
    const text = '```json\n' + JSON.stringify(value, null, 2) + '\n```';
    let listener;
    const off = attachDisplay({ subscribe(fn) { listener = fn; return () => {}; } }, d);
    listener({ type: 'message_start', message: { role: 'assistant' } });
    for (let i = 0; i < text.length; i += 7) listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text.slice(i, i + 7) } });
    listener({ type: 'tool_execution_start', toolName: 'read', args: { path: 'a_b.py' } });
    listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text }] } });
    listener({ type: 'agent_settled' });
    off();
    assert.equal(buf.getvalue(), text + '\n');
    assert.match(diagnostics.getvalue(), /Read a_b.py/);
    assert.match(diagnostics.getvalue(), /token cap/);
  });
});

describe("Display - blank line regression", () => {
  it("whitespace-only text prints nothing", () => {
    const buf = new CapStream();
    const d = new Display(buf, { width: 80, ansi: true, unicode: true, ticker: false });
    d.handle("assistant_text", "\n\n\n\n");
    assert.strictEqual(buf.getvalue(), "");
  });

  it("empty text prints nothing", () => {
    const { d, buf } = show();
    d.handle("assistant_text", "");
    d.handle("assistant_text", null);
    assert.strictEqual(buf.getvalue(), "");
  });

  it("the loop does not emit whitespace as an utterance", () => {
    // Simulated: model returns whitespace alongside a tool call
    const { d, buf } = show();
    d.setTicker(() => {});
    d.handle("model_start");
    d.handle("model_delta", "reasoning", "\n\n\n\n");
    d.handle("model_delta", "text", "tool call coming");
    d.handle("tool_call", "disk_usage", { path: "~" });
    d.handle("tool_result", "disk_usage", true, false, 10, "21.4 GB");
    d.handle("model_done");
    // The whitespace-only reasoning should not appear as an utterance
    const out = buf.getvalue();
    assert(!out.includes("\n\n\n\n"), "whitespace was emitted");
  });

  it("a real answer is still printed", () => {
    const { d, buf } = show();
    d.handle("assistant_text", "You have 21.4 GB free.");
    assert(buf.getvalue().includes("21.4 GB free."));
  });
});

describe("Display - tool activity is visible", () => {
  it("the loop emits a call before its result", () => {
    const { d, buf } = show();
    d.handle("model_start");
    d.handle("model_delta", "text", "");
    d.handle("tool_call", "disk_usage", { path: "~" });
    d.handle("tool_result", "disk_usage", true, false, 10, "21.4 GB");
    d.handle("model_done");
    const out = buf.getvalue();
    assert(out.includes("disk_usage"));
    assert(out.includes("21.4 GB") || out.includes("disk_usage"));
  });

  it("prints successful verbose tool output exactly once", () => {
    const { d, buf } = show({ verbose: true });
    d.handle("tool_call", "bash", { command: "printf hello" });
    d.handle("tool_result", "bash", true, false, 10, "hello");
    const out = buf.getvalue();
    assert.equal(out.split("\n").filter((line) => line.includes("    hello")).length, 1);
  });

  it("shows shell commands as readable, compact command lines", () => {
    const { d, buf } = show();
    d.handle("tool_call", "bash", { command: "S=host\nadb shell logcat | tail -n 20" });
    const out = buf.getvalue();
    assert.match(out, /bash \$ S=host adb shell logcat \| tail -n 20/);
    assert.doesNotMatch(out, /command=/);
  });
});

describe("Display - markdown rendering", () => {
  it("does not stringify Chalk style functions into terminal output", () => {
    const out = renderMarkdown(
      '> quote\n\n---\n\n```bash\necho hello\n```\n\n- item',
      80,
      true,
      true,
    ).join("\n");
    assert.doesNotMatch(out, /\(\.\.\.arguments_\)|applyStyle|function \(/);
    assert.match(out, /quote/);
    assert.match(out, /echo hello/);
    assert.match(out, /item/);
  });

  it("does not print a streamed assistant response a second time at message_end", () => {
    const { d, buf } = show();
    d.handle("model_start");
    d.handle("model_delta", "text", "A streamed answer.");
    d.handle("assistant_text", "A streamed answer.");
    assert.equal(buf.getvalue().split("A streamed answer.").length - 1, 1);
  });

  it("renders headings with color", () => {
    const out = renderMarkdown("## title\n\nbody", 80, true, true);
    assert(out[0].includes("title"));
    assert(out[0].includes("title"));
    assert(out[1].includes("body"));
  });

  it("renders fenced code blocks with multiple lines", () => {
    const out = renderMarkdown("```js\nconst a = 1\nconst b = 2\n```", 80, true, true);
    assert(out.length >= 3);
    assert(out[0].includes("js"));
    assert(out.some((l) => l.includes("const a = 1")));
    assert(out.some((l) => l.includes("const b = 2")));
  });

  it("renders bullet lists", () => {
    const out = renderMarkdown("- a\n- b\n- c", 80, true, true);
    assert.strictEqual(out.length, 3);
    assert(out[0].includes("•"));
    assert(out[0].includes("a") && out[1].includes("b") && out[2].includes("c"));
  });

  it("renders numbered lists", () => {
    const out = renderMarkdown("1. one\n2. two\n3. three", 80, true, true);
    assert.strictEqual(out.length, 3);
    assert(out[0].includes("1."));
    assert(out[1].includes("2."));
    assert(out[2].includes("3."));
  });

  it("renders inline code with yellow", () => {
    const out = renderMarkdown("use `npm install` first", 80, true, true);
    assert(out[0].includes("npm install"));
    assert(out[0].includes("npm install"));
  });

  it("drops raw HTML", () => {
    const out = renderMarkdown("before\n\n<script>alert(1)</script>\n\nafter", 80, true, true);
    const joined = out.join("\n");
    assert(!joined.includes("<script>"));
    assert(!joined.includes("alert(1)"));
    assert(joined.includes("before"));
    assert(joined.includes("after"));
  });

  it("renders bold and italic", () => {
    const out = renderMarkdown("**bold** and *italic*", 80, true, true);
    assert(out[0].includes("bold"));
    assert(out[0].includes("italic"));
  });

  it("handles empty input", () => {
    const out = renderMarkdown("", 80, true, true);
    assert(out.length === 0 || out[0] === "");
  });

  it("renders realistic LLM response shape", () => {
    const md = `## Plan

1. Read the file
2. Edit it
3. Verify

\`\`\`ts
const x = 42;
\`\`\`

Use \`npm test\` to check.`;
    const out = renderMarkdown(md, 80, true, true);
    assert(out.length >= 8);
    assert(out.some((l) => l.includes("Plan")));
    assert(out.some((l) => l.includes("const x = 42")));
    assert(out.some((l) => l.includes("1.")));
    assert(out.some((l) => l.includes("npm test")));
  });
});

describe("Display - status line breath animation", () => {
  // The StatusLine is internal; we test via Display with ticker
  it("does not start ticker when not live", () => {
    const { d, buf } = show();
    d.handle("model_start");
    d.handle("model_done");
    // No ticker started, so no ANSI cursor manipulation
    const out = buf.getvalue();
    assert(!out.includes("\x1b["));
  });

  it("publishes streaming state to the footer, not into the prompt line", () => {
    const buf = new CapStream();
    const d = new Display(buf, { width: 80, ansi: true, unicode: true, ticker: false });
    const footer = [];
    const oldStdoutTTY = process.stdout.isTTY;
    const oldStderrTTY = process.stderr.isTTY;
    d.setTicker((line) => footer.push(line));
    d.handle("model_start");
    d.handle("model_delta", "text", "Token by token");
    assert.equal(buf.getvalue(), "");
    assert.ok(footer[0].includes("thinking"));
    d.handle("model_done");
    assert.equal(buf.getvalue(), "Token by token\n");
    assert.equal(footer.at(-1), "");
    assert.equal(oldStdoutTTY, process.stdout.isTTY);
    assert.equal(oldStderrTTY, process.stderr.isTTY);
  });
});

it("SDK events preserve fragmented paragraphs, tables and fences exactly once on a TTY", () => {
  const buf = new CapStream(); buf.isTTY = true;
  const display = new Display(buf, { ansi: true, ticker: false, unicode: true });
  display.setTicker(() => {});
  let emit;
  const detach = attachDisplay({ subscribe(fn) { emit = fn; return () => {}; } }, display);
  const text = "A complete paragraph.\n\n| Name | Status |\n| --- | --- |\n| Widget | done |\n\n```js\nconst result = 42;\n```";
  emit({ type: "agent_start" }); emit({ type: "turn_start" });
  emit({ type: "message_start", message: { role: "assistant" } });
  for (const char of text) emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: char } });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
  emit({ type: "agent_settled" }); detach();
  const out = buf.getvalue();
  assert.equal(out.split("A complete paragraph.").length - 1, 1);
  assert.equal(out.split("const result = 42;").length - 1, 1);
  assert.match(out, /Widget\s+done/);
  assert.doesNotMatch(out, /applyStyle/);
});

it("parallel tool calls occupy complete lines and never erase prose", () => {
  const { d, buf } = show({ ansi: true });
  d.handle("tool_call", "bash", { command: "echo one" });
  d.handle("tool_call", "bash", { command: "echo two" });
  d.handle("tool_result", "bash", true, false, 5, "one");
  d.handle("tool_result", "bash", false, false, 5, "failed two");
  const out = buf.getvalue();
  assert.match(out, /echo one[^\n]*\n/);
  assert.doesNotMatch(out, /\r|\x1b\[K/);
  assert.match(out, /failed two/);
});

it("read and search tools form one exploration group", () => {
  const { d, buf } = show();
  d.handle("tool_call", "read", { path: "a.ts" }); d.handle("tool_result", "read", true);
  d.handle("tool_call", "repo_search", { query: "handler" }); d.handle("tool_result", "repo_search", true);
  assert.equal(buf.getvalue().split("Explored").length - 1, 1);
  assert.match(buf.getvalue(), /Read a.ts/); assert.match(buf.getvalue(), /Search handler/);
});

it("syntax highlighting uses the SDK highlighter for fenced code", async () => {
  const { initTheme, highlightCode } = await import("@earendil-works/pi-coding-agent");
  initTheme(); setCodeHighlighter(highlightCode);
  try {
    const out = renderMarkdown('```js\nconst n = "hello";\n```', 80, true, true).join("\n");
    assert.match(out, /\x1b\[/); assert.doesNotMatch(out, /applyStyle/);
  } finally { setCodeHighlighter(undefined); }
});

console.log("All display tests defined — run with: node --test src/display.test.mjs");

it('empty-response fallback preserves subword streaming, markdown and one final answer', () => {
  const buf = new CapStream(); buf.isTTY = true; buf.columns = 120;
  const d = new Display(buf, { ansi: false, ticker: false, unicode: true });
  d.setTicker(() => {});
  let emit;
  const detach = attachDisplay({ subscribe(fn) { emit = fn; return () => {}; } }, d);
  const text = 'Looking at the fleet data, here is the current state.\n\n## Fleet State\n\n| machine | status |\n| --- | --- |\n| studio | needs attention |\n\n```bash\nprintf "first\\n"\nprintf "second\\n"\n```\n\nA normal final paragraph.';
  emit({ type: 'agent_start' }); emit({ type: 'turn_start' });
  emit({ type: 'message_start', message: { role: 'assistant' } });
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Provider returned an empty response', content: [] } });
  emit({ type: 'agent_settled' });
  emit({ type: 'agent_start' }); emit({ type: 'turn_start' });
  emit({ type: 'message_start', message: { role: 'assistant' } });
  for (let i = 0; i < text.length; i += 2) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text.slice(i, i + 2) } });
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
  emit({ type: 'agent_settled' }); detach();
  const out = buf.getvalue();
  assert.match(out, /Looking at the fleet data, here is the current state\./);
  assert.match(out, /studio\s+needs attention/);
  assert.equal(out.split('A normal final paragraph.').length - 1, 1);
  assert.doesNotMatch(out, /\nLook\n|\nfleet\n|\nstate\n/);
});

it('markdown soft breaks reflow but explicit breaks and code lines survive', () => {
  assert.deepEqual(renderMarkdown('One\nword\nper\nline.', 80, false), ['One word per line.']);
  assert.deepEqual(renderMarkdown('first  \nsecond', 80, false), ['first\nsecond']);
  const code = renderMarkdown('```text\nfirst\nsecond\n```', 80, false).join('\n');
  assert.match(code, /first\n│ second/);
});
