import { Writable } from "node:stream";
import { ActivityTerminal, getStringWidth } from "./activity-terminal.js";
import { plain } from "./activity.js";

/** One-line viewport over readline's real editable buffer, never a second buffer. */
export function inputViewport(prompt: string, line: string, cursor: number, columns: number) {
  const width = Math.max(1, columns - 1);
  const text = plain(prompt + line);
  const before = getStringWidth(plain(prompt + line.slice(0, cursor)));
  const start = Math.max(0, before - width + 2);
  let offset = 0, shown = start ? "‹" : "", skipped = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    const size = getStringWidth(segment);
    if (offset < start) { offset += size; skipped = offset; continue; }
    if (getStringWidth(shown) + size > width) break;
    shown += segment; offset += size;
  }
  return { text: shown, column: Math.max(1, Math.min(width, before - skipped + (start ? 1 : 0) + 1)) };
}

/** Own input and output rows while readline continues to own editing/history. */
export class LiveRepl {
  readonly output: Writable;
  private editor?: { line: string; cursor: number; getPrompt(): string };
  private originals = new Map<any, any>();
  private pending = new Map<any, string>();
  private closed = false;
  constructor(private terminal: ActivityTerminal, private stdout = process.stdout, private stderr = process.stderr) {
    this.output = new Writable({ write: (_chunk, _encoding, done) => {
      queueMicrotask(() => { if (!this.closed) terminal.refresh(); }); done();
    } });
    Object.defineProperty(this.output, "columns", { get: () => stdout.columns || 80 });
    Object.defineProperty(this.output, "isTTY", { value: true });
  }
  attach(editor: { line: string; cursor: number; getPrompt(): string }): void {
    this.editor = editor;
    for (const stream of new Set([this.stdout, this.stderr])) {
      const original = stream.write;
      this.originals.set(stream, original);
      stream.write = ((chunk: any, encoding?: any, callback?: any) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(typeof encoding === "string" ? encoding as BufferEncoding : "utf8");
        const buffered = (this.pending.get(stream) ?? "") + text;
        const split = buffered.lastIndexOf("\n") + 1;
        if (split) this.emit(buffered.slice(0, split), stream);
        const rest = buffered.slice(split);
        if (rest.length > 65536) { this.emit(rest + "\n", stream); this.pending.set(stream, ""); }
        else this.pending.set(stream, rest);
        const cb = typeof encoding === "function" ? encoding : callback;
        if (typeof cb === "function") queueMicrotask(cb);
        return true;
      }) as any;
    }
    this.terminal.setInput(() => inputViewport(editor.getPrompt(), editor.line, editor.cursor, this.stdout.columns || 80));
  }
  private emit(text: string, stream: any): void {
    const write = this.originals.get(stream);
    this.originals.get(this.stdout).call(this.stdout, `\x1b[${this.terminal.outputBottom};1H`);
    write.call(stream, text);
    this.terminal.refresh();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [stream, text] of this.pending) if (text) this.emit(text + "\n", stream);
    for (const [stream, original] of this.originals) stream.write = original;
    this.terminal.setInput(undefined);
    this.output.destroy();
  }

  pause(): void {
    for (const [stream, text] of this.pending) if (text) this.emit(text + "\n", stream);
    this.pending.clear();
    for (const [stream, original] of this.originals) stream.write = original;
    this.originals.clear();
    this.terminal.setInput(undefined);
  }
  resume(): void { if (!this.closed && this.editor) this.attach(this.editor); }
}
