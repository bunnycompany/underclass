import type { EventEmitter } from "node:events";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** Filter paste framing BEFORE readline interprets newlines as Enter presses. */
export class PasteInput extends Transform {
  private decoder = new StringDecoder("utf8");
  private pending = "";
  private pasted: string | null = null;
  private oversized = false;
  muted = false;
  readonly isTTY: boolean;
  constructor(private source: NodeJS.ReadStream) { super(); this.isTTY = Boolean(source.isTTY); }
  setRawMode(value: boolean): this { this.source.setRawMode?.(value); return this; }
  _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void): void {
    if (this.muted) { done(); return; }
    if (!this.isTTY) { this.push(chunk); done(); return; }
    this.pending += this.decoder.write(chunk);
    const start = "\x1b[200~", end = "\x1b[201~";
    while (this.pending) {
      const marker = this.pasted === null ? start : end;
      let index = this.pending.indexOf(marker);
      if (this.pasted !== null) {
        const interrupt = this.pending.indexOf("\x03");
        if (interrupt >= 0 && (index < 0 || interrupt < index)) {
          // Raw-mode Ctrl+C must remain an escape hatch even if a terminal
          // never sends the paste terminator. Discard the interrupted payload.
          const interrupts = this.pending.slice(interrupt).match(/\x03/g)!.join("");
          this.pending = "";
          this.pasted = null;
          this.oversized = false;
          this.push(interrupts);
          break;
        }
      } else {
        // A cancelled paste's trailing terminator may arrive in a later chunk.
        const orphanEnd = this.pending.indexOf(end);
        if (orphanEnd >= 0 && (index < 0 || orphanEnd < index)) {
          this.push(this.pending.slice(0, orphanEnd));
          this.pending = this.pending.slice(orphanEnd + end.length);
          continue;
        }
      }
      if (index >= 0) {
        const text = this.pending.slice(0, index);
        this.pending = this.pending.slice(index + marker.length);
        if (this.pasted === null) { this.push(text); this.pasted = ""; this.oversized = false; }
        else {
          if (!this.oversized && this.pasted.length + text.length <= 1024 * 1024) this.emit("paste", this.pasted + text);
          else this.emit("pasteError", "paste exceeds 1 MiB; nothing was submitted");
          this.pasted = null;
        }
      } else {
        // Retain a split escape sequence (and only that sequence) for next read.
        let held = 0;
        for (const candidate of this.pasted === null ? [start, end] : [end]) {
          for (let n = 1; n < candidate.length; n++) if (this.pending.endsWith(candidate.slice(0, n))) held = Math.max(held, n);
        }
        const text = this.pending.slice(0, this.pending.length - held);
        if (this.pasted === null) this.push(text);
        else if (!this.oversized) this.pasted += text;
        this.pending = this.pending.slice(this.pending.length - held);
        break;
      }
    }
    if ((this.pasted?.length ?? 0) > 1024 * 1024) {
      this.oversized = true;
      this.pasted = "";
    }
    done();
  }
  _flush(done: () => void): void { this.push(this.pending + this.decoder.end()); done(); }
}

/** Collapse large pastes into editable attachment markers; Enter submits once. */
export function attachMultilinePaste(input: EventEmitter, rl: {
  line: string;
  setPrompt(text: string): void;
  prompt(): void;
  write(data: string | null, key?: { ctrl?: boolean; name?: string }): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}, readClipboard = readSystemClipboard, onEditingChange: (editing: boolean) => void = () => {}, handleBusyLine: (line: string, images?: Array<{ type: "image"; data: string; mimeType: string }>) => boolean = () => false): {
  question(prompt: string): Promise<string>;
  takeImages(): Array<{ type: "image"; data: string; mimeType: string }>;
  pasteClipboard(): Promise<void>;
  insert(text: string): void;
  attachImage(image: { type: "image"; data: string; mimeType: string }): void;
  close(): void;
} {
  let resolveLine: ((line: string) => void) | undefined;
  let rejectLine: ((error: Error) => void) | undefined;
  let closed = false;
  let sequence = 0;
  let clipboardPending = 0;
  const queued: Array<{ line: string; images: typeof images }> = [];
  const pastes = new Map<string, string>();
  const attached = new Map<string, { type: "image"; data: string; mimeType: string }>();
  let images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  const onKeypress = (_text: string, key?: { name?: string; ctrl?: boolean; meta?: boolean }) => {
    onEditingChange(true);
    if ((key?.ctrl || key?.meta) && key.name === "v") {
      void pasteClipboard();
    }
  };
  const attachImage = (image: { type: "image"; data: string; mimeType: string }) => {
    const marker = `[image ${++sequence}]`;
    attached.set(marker, image);
    rl.write(marker);
  };
  const pasteClipboard = async () => {
    clipboardPending++;
    try {
      const clipboard = await readClipboard();
      if (closed) return;
      if (clipboard.image) {
        attachImage(clipboard.image);
      } else {
        if (clipboard.text) insertMultiline(clipboard.text);
      }
    } catch (error) {
      process.stderr.write(`under: clipboard paste failed: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally { clipboardPending--; }
  };
  const insertMultiline = (text: string) => {
    const normalized = text.replace(/\r\n?/g, "\n");
    if (!normalized.includes("\n") && normalized.length < 160) rl.write(normalized);
    else {
      const marker = `[paste ${++sequence}: ${normalized.split("\n").length} lines]`;
      pastes.set(marker, normalized);
      rl.write(marker);
    }
    onEditingChange(true);
  };
  const onLine = (line: string) => {
    if (clipboardPending) {
      // Do not send an incomplete prompt or attach a late image to the next
      // turn. Restore the draft; the user can inspect it and press Enter again.
      process.stderr.write("under: clipboard is still loading; press Enter after the attachment appears\n");
      rl.prompt();
      rl.write(line);
      onEditingChange(true);
      return;
    }
    const submittedImages = [...attached].filter(([marker]) => line.includes(marker)).map(([, image]) => image);
    // Replace in one pass: pasted text cannot recursively expand other markers.
    line = line.replace(/\[paste \d+: \d+ lines\]/g, (marker) => pastes.get(marker) ?? marker);
    pastes.clear(); attached.clear();
    onEditingChange(false);
    if (handleBusyLine(line, submittedImages)) return;
    if (resolveLine) {
      images = submittedImages;
      resolveLine(line);
      resolveLine = undefined;
      rejectLine = undefined;
    } else queued.push({ line, images: submittedImages });
  };
  const onClose = () => { closed = true; rejectLine?.(new Error("REPL closed")); resolveLine = undefined; rejectLine = undefined; };
  const onPasteError = (message: string) => process.stderr.write(`under: ${message}\n`);
  input.on("keypress", onKeypress);
  input.on("paste", insertMultiline);
  input.on("pasteError", onPasteError);
  rl.on("line", onLine);
  rl.on("close", onClose);
  return {
    question(prompt: string): Promise<string> {
      const next = queued.shift();
      if (next) { images = next.images; return Promise.resolve(next.line); }
      if (closed) return Promise.reject(new Error("REPL closed"));
      rl.setPrompt(prompt);
      return new Promise((resolve, reject) => { resolveLine = resolve; rejectLine = reject; rl.prompt(); });
    },
    pasteClipboard,
    insert: insertMultiline,
    attachImage,
    takeImages(): Array<{ type: "image"; data: string; mimeType: string }> {
      const current = images;
      images = [];
      return current;
    },
    close(): void {
      onClose();
      input.off("keypress", onKeypress);
      input.off("paste", insertMultiline);
      input.off("pasteError", onPasteError);
      rl.off("line", onLine);
      rl.off("close", onClose);
    },
  };
}

export function imageMimeType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (bytes.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/)) return "image/gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

async function readSystemClipboard(): Promise<{
  image?: { type: "image"; data: string; mimeType: string };
  text?: string;
}> {
  const clipboard = await import("@mariozechner/clipboard");
  if (clipboard.hasImage()) {
    const bytes = Buffer.from(await clipboard.getImageBinary());
    if (bytes.length > 12 * 1024 * 1024) throw new Error("clipboard image exceeds 12 MiB");
    const mimeType = imageMimeType(bytes);
    if (!mimeType) throw new Error("clipboard image format is not supported (use PNG, JPEG, GIF, or WebP)");
    return { image: { type: "image", data: bytes.toString("base64"), mimeType } };
  }
  return { text: await clipboard.getText() };
}
