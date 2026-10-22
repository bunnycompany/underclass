import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { attachMultilinePaste, imageMimeType, PasteInput } from "../dist/repl-input.js";

test('busy submission receives expanded paste text and its image, not internal markers', async () => {
  const input = new EventEmitter();
  const rl = Object.assign(new EventEmitter(), { line: '', setPrompt() {}, prompt() {},
    write(text) { this.line += text ?? ''; } });
  const received = [];
  const editor = attachMultilinePaste(input, rl, undefined, () => {}, (line, images) => { received.push({ line, images }); return true; });
  editor.insert('first line\nsecond line');
  const image = { type: 'image', data: 'fixture', mimeType: 'image/png' };
  editor.attachImage(image);
  rl.emit('line', rl.line);
  assert.equal(received.length, 1);
  assert.match(received[0].line, /first line\nsecond line/);
  assert.doesNotMatch(received[0].line, /\[paste /);
  assert.deepEqual(received[0].images, [image]);
  editor.close();
});

function setup(readClipboard) {
  const input = new EventEmitter();
  const rl = Object.assign(new EventEmitter(), {
    line: "",
    promptText: "",
    setPrompt(text) { this.promptText = text; },
    prompt() {},
    write(data, key) {
      if (key?.ctrl && key.name === "u") this.line = "";
      else if (key?.name === "enter") {
        this.emit("line", this.line);
        this.line = "";
      } else if (typeof data === "string") this.line += data;
    },
  });
  const adapter = attachMultilinePaste(input, rl, readClipboard);
  return { input, rl, adapter };
}

test("multiline paste is one prompt only after Enter, preserving line breaks", async () => {
  const { input, rl, adapter } = setup();
  const answer = adapter.question("_> ");
  input.emit("paste", "first\nsecond\nthird");
  assert.match(rl.line, /^\[paste 1: 3 lines\]$/);
  rl.write(null, { name: "enter" });
  assert.equal(await answer, "first\nsecond\nthird");
  assert.equal(rl.line, "");
  adapter.close();
});

test("ordinary enter remains one line and close removes listeners", async () => {
  const { input, rl, adapter } = setup();
  const answer = adapter.question("under> ");
  rl.line = "hello";
  rl.emit("line", rl.line);
  assert.equal(await answer, "hello");
  adapter.close();
  assert.equal(input.listenerCount("keypress"), 0);
  assert.equal(rl.listenerCount("line"), 0);
});

test("clipboard image paste queues an image attachment with the next prompt", async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const { input, rl, adapter } = setup(async () => ({ image: {
    type: "image", data: png.toString("base64"), mimeType: "image/png",
  } }));
  const answer = adapter.question("under> ");
  input.emit("keypress", "", { name: "v", meta: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rl.line, "[image 1]");
  rl.write(null, { name: "enter" });
  assert.equal(await answer, "[image 1]");
  assert.deepEqual(adapter.takeImages(), [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  assert.equal(imageMimeType(png), "image/png");
  adapter.close();
});

function realInput(t, { clipboard, terminal = true, busy } = {}) {
  const previousTerm = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (previousTerm === undefined) delete process.env.TERM; else process.env.TERM = previousTerm; });
  const source = Object.assign(new PassThrough(), { isTTY: terminal, setRawMode() {} });
  const input = new PasteInput(source);
  const output = Object.assign(new PassThrough(), { isTTY: terminal, columns: 40 });
  output.resume();
  const rl = createInterface({ input, output, terminal, prompt: "" });
  const adapter = attachMultilinePaste(input, rl, clipboard, undefined, busy);
  source.pipe(input);
  t.after(() => { adapter.close(); rl.close(); source.destroy(); input.destroy(); output.destroy(); });
  return { source, input, rl, adapter };
}

test("real readline: fragmented bracketed paste waits for Enter and remains editable", async (t) => {
  const { source, rl, adapter } = realInput(t);
  let settled = false;
  const answer = adapter.question("_> ").then((line) => { settled = true; return line; });
  source.write("before \x1b[20"); source.write("0~first\r\nsecond\nthird\x1b[201"); source.write("~");
  await new Promise(setImmediate);
  assert.equal(settled, false);
  assert.match(rl.line, /^before \[paste 1: 3 lines\]$/);
  source.write(" afterX\x7f\r");
  assert.equal(await answer, "before first\nsecond\nthird after");
});

test("UTF-8 split across chunks survives paste", async (t) => {
  const { source, adapter } = realInput(t);
  const answer = adapter.question("_> ");
  for (const byte of Buffer.from("\x1b[200~hello\n界 👩‍💻\x1b[201~")) source.write(Buffer.from([byte]));
  source.write("\r");
  assert.equal(await answer, "hello\n界 👩‍💻");
});

test("deleting a clipboard image marker removes its attachment", async (t) => {
  const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
  const { source, adapter, rl } = realInput(t, { clipboard: async () => ({ image }) });
  const answer = adapter.question("_> ");
  source.write("\x16"); await new Promise(setImmediate);
  assert.equal(rl.line, "[image 1]");
  source.write("\x15hello\r");
  assert.equal(await answer, "hello");
  assert.deepEqual(adapter.takeImages(), []);
});

test("clipboard multiline text does not auto-submit", async (t) => {
  const { source, adapter } = realInput(t, { clipboard: async () => ({ text: "one\ntwo" }) });
  let sent = false;
  const answer = adapter.question("_> ").then((x) => { sent = true; return x; });
  await adapter.pasteClipboard(); await new Promise(setImmediate);
  assert.equal(sent, false);
  source.write("\r"); assert.equal(await answer, "one\ntwo");
});

test("Enter during a slow clipboard read preserves the draft and waits for explicit submission", async (t) => {
  const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
  let finishClipboard;
  const { source, adapter, rl } = realInput(t, { clipboard: () => new Promise((resolve) => { finishClipboard = resolve; }) });
  let sent = false;
  const answer = adapter.question("_> ").then((line) => { sent = true; return line; });
  source.write("inspect this \x16\r");
  await new Promise(setImmediate);
  assert.equal(sent, false);
  assert.equal(rl.line, "inspect this ");
  finishClipboard({ image });
  await new Promise(setImmediate);
  assert.equal(sent, false);
  assert.equal(rl.line, "inspect this [image 1]");
  source.write("\r");
  assert.equal(await answer, "inspect this [image 1]");
  assert.deepEqual(adapter.takeImages(), [image]);
});

test("piped lines are queued in order through EOF", async (t) => {
  const { source, adapter } = realInput(t, { terminal: false });
  const first = adapter.question(""); source.end("one\ntwo\nthree\n");
  assert.equal(await first, "one");
  assert.equal(await adapter.question(""), "two");
  assert.equal(await adapter.question(""), "three");
  await assert.rejects(adapter.question(""), /closed/);
});

test("Ctrl+D settles a waiting question", async (t) => {
  const { source, adapter } = realInput(t);
  const answer = adapter.question("_> "); source.write("\x04");
  await assert.rejects(answer, /closed/);
});

test("Ctrl+C escapes an unterminated paste and discards its payload and late terminator", async (t) => {
  const { source, adapter, rl } = realInput(t);
  let interrupts = 0;
  rl.on('SIGINT', () => interrupts++);
  const answer = adapter.question('_> ');
  source.write('\x1b[200~never submit\nthis partial payload');
  source.write('\x03'); source.write('\x03');
  source.write('\x1b[20'); source.write('1~');
  source.write('safe prompt\r');
  assert.equal(interrupts, 2);
  assert.equal(await answer, 'safe prompt');
});

test("busy management commands run once and never become a later prompt", async (t) => {
  const seen = [];
  const { source, adapter } = realInput(t, { busy: (line) => {
    if (line !== "/agents") return false;
    seen.push(line); return true;
  } });
  source.write("/agents\rnext task\r");
  assert.deepEqual(seen, ["/agents"]);
  assert.equal(await adapter.question("_> "), "next task");
});
