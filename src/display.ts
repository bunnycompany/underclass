/**
 * Streaming markdown renderer with breath-animation status line.
 *
 * Ported from dangerOS/danger/display.py (2026-08-20).
 * The breath glyph advances only while the model produces tokens; it freezes on
 * a dead socket while elapsed seconds keep counting — so "slow" and "hung"
 * finally look different at a glance.
 */

import { Marked } from "marked";
import chalk from "chalk";
import { totalInputTokens } from "./usage.js";
import { errorDetail, summarizeProviderError } from "./provider-error.js";

const marked = new Marked({ async: false, gfm: true, breaks: false });
let highlight: ((code: string, language?: string) => string[]) | undefined;
/** Supplied by the already-loaded SDK; keep --help free of the agent runtime. */
export function setCodeHighlighter(fn: typeof highlight): void { highlight = fn; }

/** Keep SDK lifecycle ordering in one place, including retries between runs. */
export function attachDisplay(session: { model?: { id: string }; subscribe: (listener: (event: any) => void) => () => void }, display: Display): () => void {
  let iterations = 0;
  let started = 0;
  let input = 0;
  let output = 0;
  let lastPrefillReport = 0;
  const unsub = session.subscribe((event) => {
    if (event.type === "agent_start") {
      if (!started) { started = Date.now(); iterations = input = output = 0; }
    } else if (event.type === "turn_start") iterations++;
    else if (event.type === "message_start" && event.message?.role === "assistant") {
      lastPrefillReport = 0;
      display.handle("model_start", iterations, event.message.model ?? session.model?.id);
    } else if (event.type === "prompt_progress") {
      if (Date.now() - lastPrefillReport >= 15_000 || event.processed === event.total) {
        lastPrefillReport = Date.now();
        display.handle("status", `processing prompt ${event.processed}/${event.total} tokens · Ctrl+C to cancel`);
      }
    }
    else if (event.type === "message_update") {
      const delta = event.assistantMessageEvent;
      if (delta?.type === "text_delta") display.handle("model_delta", "text", delta.delta ?? "");
      else if (delta?.type === "thinking_delta") display.handle("model_delta", "reasoning", delta.delta ?? "");
    } else if (event.type === "message_end" && event.message?.role === "assistant") {
      input += totalInputTokens(event.message.usage);
      output += event.message.usage?.output ?? 0;
      display.handle("model_done", event.message.stopReason);
      const text = (event.message.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("");
      display.handle("assistant_text", text);
      if (event.message.stopReason === "error") display.handle("model_error", event.message.errorMessage ?? "request failed", event.message.model ?? session.model?.id);
    } else if (event.type === "tool_execution_start") display.handle("tool_call", event.toolName, event.args);
    else if (event.type === "tool_execution_end") {
      const text = (event.result?.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
      display.handle("tool_result", event.toolName, !event.isError && !event.result?.isError, false, undefined, text);
    } else if (event.type === "auto_retry_start") {
      display.handle("status", `retry ${event.attempt}/${event.maxAttempts} in ${Math.ceil(event.delayMs / 1000)}s · Ctrl+C to cancel`);
    } else if (event.type === "compaction_start") display.handle("status", "compacting conversation · Ctrl+C to cancel");
    else if (event.type === "compaction_end") display.handle("status", event.errorMessage ? `compaction failed: ${event.errorMessage}` : "continuing after compaction");
    else if (event.type === "agent_settled") {
      display.handle("model_done");
      display.handle("turn_end", { iterations, wallMs: Date.now() - started, usage: { inputTokens: input, outputTokens: output }, toolsUsed: [] });
      started = 0;
    }
  });
  return () => { unsub(); display.handle("model_done"); };
}

// Breath glyphs — advances only while model is actually producing
const BREATH_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// ANSI helpers (chalk is load-bearing; DIM is NOT on reflective panels)
const RESET = chalk.reset;
const BOLD = chalk.bold;
const DIM = chalk.dim;
const ITALIC = chalk.italic;
const UNDERLINE = chalk.underline;
const CYAN = chalk.cyan;
const YELLOW = chalk.yellow;
const GRAY = chalk.gray;

// Glyph set (unicode vs ascii fallback)
interface Glyphs {
  call: string;
  denied: string;
  fail: string;
  rule: string;
  sep: string;
  hr: string;
  bullet: string;
  boxTopLeft: string;
  boxTopRight: string;
  boxBottomLeft: string;
  boxBottomRight: string;
  boxHorizontal: string;
  boxVertical: string;
}

const GLYPHS_UNI: Glyphs = {
  call: "▶",
  denied: "✕",
  fail: "✗",
  rule: "─",
  sep: "│",
  hr: "─",
  bullet: "•",
  boxTopLeft: "┌",
  boxTopRight: "┐",
  boxBottomLeft: "└",
  boxBottomRight: "┘",
  boxHorizontal: "─",
  boxVertical: "│",
};

const GLYPHS_ASCII: Glyphs = {
  call: "->",
  denied: "X",
  fail: "!",
  rule: "-",
  sep: "|",
  hr: "-",
  bullet: "*",
  boxTopLeft: "+",
  boxTopRight: "+",
  boxBottomLeft: "+",
  boxBottomRight: "+",
  boxHorizontal: "-",
  boxVertical: "|",
};

// Indents
const PROSE_INDENT = "  ";
const CODE_INDENT = "    ";
const EOL = "\x1b[K"; // clear to end of line
const ERASE = "\r\x1b[K"; // clear line

// Regex for inline markup
const CODE_SPAN = /`([^`\n]+)`/g;
const BOLD_MD = /\*\*([^*\n]+)\*\*/g;

// Visible length (strips ANSI)
function visibleLen(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function pad(s: string, width: number, align: "<" | ">" | "^" = "<"): string {
  const len = visibleLen(s);
  if (len >= width) return s;
  const padLen = width - len;
  if (align === "<") return s + " ".repeat(padLen);
  if (align === ">" ) return " ".repeat(padLen) + s;
  const left = Math.floor(padLen / 2);
  return " ".repeat(left) + s + " ".repeat(padLen - left);
}

function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    if (visibleLen(current) + visibleLen(w) + (current ? 1 : 0) > width) {
      lines.push(current);
      current = w;
    } else {
      current += (current ? " " : "") + w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Streaming markdown renderer — emits ANSI-styled lines as tokens arrive.
 * Tables render as grid if they fit, else as records.
 */
export class MarkdownReader {
  private buffer = "";
  private table: string[] | null = null;
  private align: ("<" | ">" | "^")[] = [];
  private width: number;
  private ansi: boolean;
  private uni: boolean;
  private g: Glyphs;

  constructor(width: number, ansi: boolean, uni: boolean) {
    this.width = width;
    this.ansi = ansi;
    this.uni = uni;
    this.g = uni ? GLYPHS_UNI : GLYPHS_ASCII;
  }

  feed(text: string): string[] {
    this.buffer += text;
    // Token deltas are arbitrary fragments, not Markdown documents. Only
    // commit complete blocks; keep fences/tables intact across chunks.
    let fence = "";
    let through = 0;
    let offset = 0;
    for (const line of this.buffer.split("\n").slice(0, -1)) {
      offset += line.length + 1;
      const match = /^\s*(`{3,}|~{3,})/.exec(line);
      if (match) {
        if (!fence) fence = match[1]!;
        else if (match[1]![0] === fence[0] && match[1]!.length >= fence.length) fence = "";
      }
      if (!fence && !line.trim()) through = offset;
    }
    if (!through) return [];
    const ready = this.buffer.slice(0, through);
    this.buffer = this.buffer.slice(through);
    return this.render(ready);
  }

  resize(width: number): void { this.width = width; }

  private render(text: string): string[] {
    const tokens = marked.lexer(text) as any[];
    const out: string[] = [];
    for (const tok of tokens) {
      if (tok.type === "space") continue;
      if (tok.type === "heading") {
        if (this.table) out.push(...this.flushTable());
        out.push(this.renderHeading(tok.text, tok.depth));
      } else if (tok.type === "paragraph") {
        if (this.table) out.push(...this.flushTable());
        out.push(this.renderInlineTokens(tok.tokens ?? []));
      } else if (tok.type === "code") {
        if (this.table) out.push(...this.flushTable());
        out.push(...this.renderCodeBlock(tok.text, tok.lang ?? ""));
      } else if (tok.type === "blockquote") {
        if (this.table) out.push(...this.flushTable());
        const inner = marked.lexer(tok.text) as any[];
        for (const innerTok of inner) {
          if (innerTok.type === "space") continue;
          if (innerTok.type === "paragraph") {
            out.push(`${GRAY(this.g.boxVertical)} ${this.renderInlineTokens(innerTok.tokens ?? [])}`);
          } else if (innerTok.type === "heading") {
            out.push(`${GRAY(this.g.boxVertical)} ${this.renderHeading(innerTok.text, innerTok.depth)}`);
          }
        }
      } else if (tok.type === "hr") {
        if (this.table) out.push(...this.flushTable());
        out.push(GRAY(this.g.hr.repeat(Math.min(40, this.width))));
      } else if (tok.type === "list") {
        if (this.table) out.push(...this.flushTable());
        out.push(...this.renderList(tok));
      } else if (tok.type === "table") {
        // Accumulate table rows
        if (!this.table) {
          this.table = [];
          this.align = [];
        }
        // header
        if (tok.header) {
          this.table.push(tok.header.map((c: any) => c.text).join("|"));
          this.align = (tok.align ?? []).map((a: string) => a === "right" ? ">" : a === "center" ? "^" : "<");
        }
        // rows
        if (tok.rows) {
          for (const row of tok.rows) {
            this.table.push(row.map((c: any) => c.text).join("|"));
          }
        }
      }
    }
    if (this.table) out.push(...this.flushTable());
    return out;
  }

  close(): string[] {
    const remaining = this.buffer;
    this.buffer = "";
    return this.render(remaining);
  }

  private flushTable(): string[] {
    if (!this.table) return [];
    const rows = this.table;
    const ncols = (this.align.length || rows[0]?.split("|").length) ?? 1;
    const header = rows[0]?.split("|").map((c: string) => c.trim()) ?? [];
    const body = rows.slice(1).map((r: string) => r.split("|").map((c: string) => c.trim()));
    const align = (this.align.concat(Array(ncols).fill("<" ))).slice(0, ncols);

    // Build cells for width calculation
    const allRows = [header, ...body];
    const widths = Array(ncols).fill(0);
    for (const row of allRows) {
      for (let i = 0; i < ncols; i++) {
        widths[i] = Math.max(widths[i], visibleLen(this.renderInlineText(row[i] ?? "")));
      }
    }

    const room = this.width - visibleLen(PROSE_INDENT);
    const total = widths.reduce((a, b) => a + b, 0) + 2 * (ncols - 1);

    const out: string[] = [];
    if (total <= room) {
      // Grid mode
      const line = (cells: string[]) =>
        PROSE_INDENT +
        cells
          .map((c, i) => pad(this.renderInlineText(c), widths[i], align[i]))
          .join("  ");
      const head = header.map((c) => (this.ansi ? BOLD(c) : c));
      const rule = PROSE_INDENT + this.g.hr.repeat(Math.min(room, total));
      out.push(line(head), rule);
      for (const row of body) out.push(line(row));
    } else {
      // Record mode — one record per row, keyed by first column
      const label = Math.max(...header.slice(1).map((h) => visibleLen(h)), 0);
      for (const row of body) {
        out.push(...wrap(this.renderInlineText(row[0]), room - visibleLen(PROSE_INDENT)));
        for (let i = 1; i < ncols; i++) {
          const h = header[i] ?? "";
          const c = row[i] ?? "";
          if (!c) continue;
          const pre = CODE_INDENT + pad(h, label, "<") + "  ";
          const wrapped = wrap(this.renderInlineText(c), Math.max(20, this.width - visibleLen(pre)));
          out.push(pre + wrapped[0]);
          out.push(...wrapped.slice(1).map((w) => " ".repeat(visibleLen(pre)) + w));
        }
    }

    }
    this.table = null;
    this.align = [];
    return out;
  }

  private renderHeading(text: string, depth: number): string {
    const color = depth <= 2 ? CYAN : GRAY;
    return this.ansi ? BOLD(color(text)) : text;
  }

  private renderInlineTokens(tokens: any[]): string {
    let out = "";
    for (const tok of tokens) {
      switch (tok.type) {
        case "text":
          // Markdown soft breaks are spaces, not separate terminal lines.
          // Hard breaks have their own `br` token; code blocks bypass this.
          out += tok.tokens ? this.renderInlineTokens(tok.tokens) : tok.text.replace(/\r?\n/g, " ");
          break;
        case "strong":
          out += this.ansi ? BOLD(this.renderInlineTokens(tok.tokens ?? [])) : this.renderInlineTokens(tok.tokens ?? []);
          break;
        case "em":
          out += this.ansi ? ITALIC(this.renderInlineTokens(tok.tokens ?? [])) : this.renderInlineTokens(tok.tokens ?? []);
          break;
        case "codespan":
          out += this.ansi ? YELLOW(tok.text) : tok.text;
          break;
        case "link":
          out += this.ansi ? UNDERLINE(this.renderInlineTokens(tok.tokens ?? [])) : this.renderInlineTokens(tok.tokens ?? []);
          break;
        case "br":
          out += "\n";
          break;
        case "image":
        case "html":
          break;
        default:
          if (typeof tok.text === "string") out += tok.text;
      }
    }
    return out;
  }

  private renderInlineText(text: string): string {
    const tokens = marked.lexer(text) as any[];
    return this.renderInlineTokens(tokens[0]?.tokens ?? []);
  }

  private renderCodeBlock(text: string, lang: string): string[] {
    const code = text.replace(/\n$/, "");
    const lines = this.ansi && highlight ? highlight(code, lang) : code.split("\n");
    const out: string[] = [];
    const header = lang
      ? GRAY(`${this.g.boxTopLeft}─ ${lang}${this.g.boxHorizontal.repeat(Math.max(0, 36 - lang.length))}`)
      : GRAY(this.g.boxHorizontal.repeat(40));
    out.push(header);
    for (const ln of lines) {
      out.push(`${this.ansi ? GRAY(this.g.boxVertical) : this.g.boxVertical} ${ln}`);
    }
    out.push(GRAY(this.g.boxHorizontal.repeat(40)));
    return out;
  }

  private renderList(tok: any): string[] {
    const out: string[] = [];
    const ordered = !!tok.ordered;
    let counter = 0;
    for (const item of tok.items) {
      counter++;
      const marker = ordered ? `${counter}.` : this.g.bullet;
      const itemLines = this.renderListItemBody(item.tokens ?? []);
      if (itemLines.length === 0) {
        out.push(GRAY(marker));
      } else {
        out.push(`${GRAY(marker)} ${itemLines[0]}`);
        for (let i = 1; i < itemLines.length; i++) {
          out.push(`  ${itemLines[i]}`);
        }
      }
    }
    return out;
  }

  private renderListItemBody(tokens: any[]): string[] {
    const out: string[] = [];
    for (const tok of tokens) {
      if (tok.type === "space") continue;
      if (tok.type === "paragraph") {
        out.push(this.renderInlineTokens(tok.tokens ?? []));
      } else if (tok.type === "text") {
        out.push(this.renderInlineTokens(tok.tokens ?? [{ type: "text", text: tok.text }]));
      } else if (tok.type === "list") {
        const nested = this.renderList(tok);
        for (const l of nested) out.push(`  ${l}`);
      } else if (tok.type === "code") {
        out.push(...this.renderCodeBlock(tok.text, tok.lang ?? ""));
      }
    }
    return out;
  }
}

/**
 * Breath-animation status line.
 *
 * The glyph advances ONLY while the model is actually producing tokens.
 * On a dead socket it freezes while elapsed seconds keep counting —
 * so "thinking" and "hung" finally look different at a glance.
 */
class StatusLine {
  private write: (s: string) => void;
  private g: Glyphs;
  private widthFn: () => number;
  private ansi: boolean;
  private interval: number;
  private clock: () => number;
  private frames: string[];
  private stop = false;
  private thread: NodeJS.Timeout | null = null;
  private t0 = 0;
  private label = "";
  private raw = ""; // reasoning tail, most recent last
  private painted = ""; // what is on screen
  private phase = 0; // accumulated animation time
  private last = 0;
  private moved = false;
  private informed = false;

  constructor(
    write: (s: string) => void,
    g: Glyphs,
    widthFn: () => number,
    ansi: boolean,
    interval = 0.2,
    clock = () => Date.now() / 1000
  ) {
    this.write = write;
    this.g = g;
    this.widthFn = widthFn;
    this.ansi = ansi;
    this.interval = interval * 1000; // ms
    this.clock = clock;
    this.frames = BREATH_FRAMES;
  }

  start(label = "thinking"): void {
    this.t0 = this.last = this.clock();
    this.label = label;
    this.raw = "";
    this.painted = "";
    this.phase = 0;
    this.moved = false;
    this.informed = false;
    this.stop = false;
    this.paint();
    this.thread = setInterval(() => this.paint(), this.interval);
  }

  stop_(): void {
    if (this.thread) {
      clearInterval(this.thread);
      this.thread = null;
    }
    this.stop = true;
    this.clear();
  }

  get running(): boolean {
    return this.thread !== null;
  }

  relabel(label: string): void {
    this.label = label;
    this.raw = "";
    this.paint();
  }

  feed(text: string): void {
    this.raw = (this.raw + text).slice(-400);
    this.moved = this.informed = true;
  }

  beat(): void {
    this.moved = this.informed = true;
  }

  line(s: string): void {
    this.clear();
    this.write(s + "\n");
    if (this.running) this.paint();
  }

  private clear(): void {
    if (this.painted) {
      this.write(`\r${EOL}`);
      this.painted = "";
    }
  }

  private paint(): void {
    if (this.stop) return;
    const now = this.clock();
    // Advance phase only while model is actually producing (or no liveness signal)
    if (this.moved || !this.informed) {
      this.phase += now - this.last;
      this.moved = false;
    }
    this.last = now;

    const el = now - this.t0;
    const frame = this.frames[Math.floor(this.phase / 0.1) % this.frames.length];
    const head = `${PROSE_INDENT}${frame} ${this.label}… ${Math.floor(el)}s`;

    const tail = this.raw.split(/\s+/).join(" ");
    const sep = ` ${this.g.sep} `;
    const room = this.widthFn() - visibleLen(head) - visibleLen(sep) - 1;
    const shown = tail && room > 8 ? tail.slice(-room) : "";

    const plain = shown ? `${head}${sep}${shown}` : head;
    if (plain === this.painted) return;

    this.painted = plain;
    const body = shown && this.ansi ? `${head}${sep}${DIM(shown)}` : plain;
    this.write(`\r${body}${EOL}`);
  }
}

/**
 * Display — the emit hook for agent runs, as a terminal.
 *
 * Holds no agent state; handed events and decides what a human sees.
 * `think` keeps reasoning in scrollback (off by default: 76% of tokens).
 */
export class Display {
  stream: NodeJS.WriteStream;
  verbose: boolean;
  think: boolean;
  private width?: number;
  private ansi: boolean;
  private uni: boolean;
  private live: boolean;
  private alwaysLive: boolean;
  private ticker: StatusLine | null = null;
  private pending = ""; // signature awaiting its result
  private md: MarkdownReader | null = null;
  private streamed = false; // has this step's answer been shown live
  private g: Glyphs;
  private externalTicker?: (line: string) => void;
  private externalLabel = "";
  private exploring = false;
  private diagnosticStream: NodeJS.WriteStream;
  private raw: boolean;
  private model = "model";
  private recovering = false;
  private lastError?: string;
  private errors: Array<{ model: string; detail: string }> = [];

  constructor(
    stream: NodeJS.WriteStream = process.stdout,
    opts: {
      verbose?: boolean;
      width?: number;
      ansi?: boolean;
      unicode?: boolean;
      ticker?: boolean;
      think?: boolean;
      diagnosticStream?: NodeJS.WriteStream;
      /** Preserve assistant text for pipes and agent-to-agent data transport. */
      raw?: boolean;
    } = {}
  ) {
    this.stream = stream;
    this.diagnosticStream = opts.diagnosticStream ?? stream;
    this.raw = opts.raw ?? false;
    this.verbose = opts.verbose ?? false;
    this.think = opts.think ?? false;
    this.width = opts.width;
    this.ansi = opts.ansi ?? this.isTTY(stream);
    this.uni = opts.unicode ?? this.unicodeOk(stream);
    this.live = this.ansi && (opts.ticker ?? true);
    this.alwaysLive = opts.ticker ?? true;
    this.g = this.uni ? GLYPHS_UNI : GLYPHS_ASCII;

    if (this.live) {
      this.ticker = new StatusLine(
        (s) => this.writeRaw(s),
        this.g,
        () => this.width_,
        this.ansi
      );
    }
  }

  private isTTY(stream: NodeJS.WriteStream): boolean {
    return stream.isTTY ?? false;
  }

  private unicodeOk(stream: NodeJS.WriteStream): boolean {
    return (stream as any).encoding !== "ascii" && (process.env.LANG ?? "").toLowerCase().includes("utf");
  }

  private terminalWidth(): number {
    const columns = this.stream.columns;
    return Number.isFinite(columns) && columns > 0 ? Math.max(20, Math.floor(columns) - 2) : 78;
  }

  private writeRaw(s: string): void {
    try {
      this.stream.write(s);
    } catch (e: any) {
      if (e.code === "ENOENT" || e.code === "EPIPE") return;
      // Degrade unicode to ASCII
      this.stream.write(this.degrade(s));
    }
    // WriteStream doesn't have flush; write is synchronous enough for our use
  }

  private degrade(s: string, enc = "ascii"): string {
    // Best effort: replace non-ASCII with ?
    return s.replace(/[^\x00-\x7F]/g, "?");
  }

  private line(s: string = ""): void {
    if (this.ticker && this.ticker.running) {
      this.ticker.line(s);
    } else {
      this.writeRaw(s + "\n");
    }
  }

  setTicker(callback?: (line: string) => void): void {
    this.externalTicker = callback;
    if (callback && this.ticker) this.ticker.stop_();
  }

  private dim(s: string): string {
    return this.ansi ? DIM(s) : s;
  }

  // Event handler
  handle(kind: string, ...args: any[]): void {
    const handler = (this as any)[`_on_${kind}`];
    if (handler) handler.apply(this, args);
  }

  private get width_(): number {
    return this.width ?? this.terminalWidth();
  }

  // Model events
  _on_model_start(n = 1, model?: string): void {
    if (model) this.model = errorDetail(model).replace(/\s+/g, " ").slice(0, 120);
    this.lastError = undefined;
    this.md = null;
    this.streamed = false;
    if (this.ticker && !this.externalTicker) this.ticker.start(n === 1 ? "thinking" : "thinking again");
    this.externalLabel = n === 1 ? "thinking" : "thinking again";
    this.publishTicker();
  }

  _on_model_delta(channel = "", text = ""): void {
    if (channel === "text" && text.trim()) this.reportRecovery();
    // Machine consumers receive the complete message once at message_end.
    // Markdown rendering can alter quotes, escapes and long JSON strings.
    if (this.raw) return;
    if ((!this.live && !this.externalTicker) || !text) return;
    if (channel === "reasoning") {
      if (this.think && !this.externalTicker) this.line(this.dim(`${CODE_INDENT}${text.split(/\s+/).join(" ")}`));
      else if (this.ticker) this.ticker.feed(text);
      return;
    }
    if (channel !== "text") return;

    // message_end repeats the complete assistant text after streaming. Mark it
    // handled as soon as any visible token delta was processed, regardless of
    // whether the activity footer currently owns the live status line.
    this.streamed = true;

    if (!this.md) {
      this.md = new MarkdownReader(this.width_, this.ansi, this.uni);
      if (this.ticker) this.ticker.relabel("writing");
    }
    if (this.ticker) this.ticker.beat();
    this.md.resize(this.width_);

    for (const ln of this.md.feed(text)) {
      this.exploring = false;
      this.line(ln);
    }
  }

  _on_model_done(stopReason = ""): void {
    if (this.md) {
      this.md.resize(this.width_);
      for (const ln of this.md.close()) {
        this.exploring = false;
        this.line(ln);
      }
      this.md = null;
    }
    if (this.ticker) this.ticker.stop_();
    this.externalLabel = "";
    this.publishTicker();
    if (stopReason === "length" || stopReason === "max_tokens") {
      this.diagnosticStream.write(`${PROSE_INDENT}${this.g.fail} the model stopped at its token cap — the answer above is cut off, not finished.\n`);
    }
  }

  _on_assistant_text(text = ""): void {
    if (!(text ?? "").trim()) return;
    this.reportRecovery();
    if (this.raw) {
      this.writeRaw(text + (text.endsWith("\n") ? "" : "\n"));
      return;
    }
    if (this.streamed) {
      return;
    }
    for (const ln of renderMarkdown(text, this.width_, this.ansi && this.alwaysLive, this.uni)) {
      this.line(ln);
    }
  }

  // Tool events
  _on_tool_call(name = "", input: any = {}): void {
    this.reportRecovery();
    const labels: Record<string, string> = { read: "Read", grep: "Search", repo_search: "Search", find: "Find", ls: "List" };
    const label = labels[name];
    if (label) {
      if (!this.exploring) this.diagnosticStream.write(`${this.g.bullet} Explored\n`);
      this.exploring = true;
      const detail = input.pattern ?? input.query ?? input.path ?? input.glob ?? ".";
      this.diagnosticStream.write(`  ${this.g.boxBottomLeft} ${label} ${oneLine(String(detail), Math.max(20, this.width_ - 12))}\n`);
      return;
    }
    this.exploring = false;
    if (["edit", "hash_edit", "batch_edit", "line_anchored_edit", "write"].includes(name)) {
      this.diagnosticStream.write(`${this.g.bullet} ${name === "write" ? "Wrote" : "Edited"} ${oneLine(input.path ?? input.file ?? name, Math.max(20, this.width_ - 12))}\n`);
      return;
    }
    const sig = formatToolCall(name, input, this.ansi);
    // Never leave an unterminated command line for the next event to overwrite.
    this.diagnosticStream.write(`${this.g.bullet} Ran ${sig}\n`);
  }

  _on_tool_result(name = "", ok = true, denied = false, ms?: number, output?: any): void {
    const glyph = denied ? this.g.denied : this.g.fail;
    const tail = ms !== undefined ? this.dim(`  ${formatMs(ms)}`) : "";
    const note = (denied || !ok) ? `  ${oneLine(output, 60)}` : "";
    if (denied || !ok) this.diagnosticStream.write(`${PROSE_INDENT}${glyph} ${name}${tail}${note}\n`);
    if ((this.verbose || name === "bash") && output && !denied && ok) {
      const lines = String(output).trimEnd().split("\n");
      const limit = this.verbose ? 5 : 3;
      for (const ln of lines.slice(0, limit)) this.diagnosticStream.write(`${CODE_INDENT}${this.dim(oneLine(ln, this.width_ - 6))}\n`);
      if (lines.length > limit) this.diagnosticStream.write(`${CODE_INDENT}${this.dim(`… ${lines.length - limit} more lines (saved in session)`)}\n`);
    }
  }

  _on_status(text = ""): void {
    this.externalLabel = text;
    if (this.externalTicker) this.publishTicker();
    else this.diagnosticStream.write(`${PROSE_INDENT}${text}\n`);
  }

  /** Show each attempt once; callers may report the same terminal SDK error. */
  _on_model_error(error = "", model = this.model): void {
    if (error === this.lastError) return;
    this.lastError = error;
    this.model = errorDetail(model).replace(/\s+/g, " ").slice(0, 120);
    this.recovering = true;
    this.errors.push({ model: this.model, detail: errorDetail(error) });
    this.errors = this.errors.slice(-8);
    if (this.md) {
      for (const ln of this.md.close()) {
        this.streamed = true;
        this.line(ln);
      }
      this.md = null;
    }
    if (this.ticker) this.ticker.stop_();
    this.externalLabel = "";
    this.publishTicker();
    this.diagnosticStream.write(`${PROSE_INDENT}${this.g.fail} ${this.model}: ${summarizeProviderError(error)} · /errors for details\n`);
  }

  _on_model_fallback(model: string, attempt: number): void {
    this.model = errorDetail(model).replace(/\s+/g, " ").slice(0, 120);
    this.recovering = true;
    this.diagnosticStream.write(`${PROSE_INDENT}↳ trying ${this.model} · fallback ${attempt}\n`);
  }

  private reportRecovery(): void {
    if (!this.recovering) return;
    this.recovering = false;
    this.diagnosticStream.write(`${PROSE_INDENT}↳ responding with ${this.model}\n`);
  }

  errorDetails(): string {
    return this.errors.length ? this.errors.map((e, i) => `${i + 1}. ${e.model}\n${e.detail}`).join("\n\n") : "No provider errors in this process.";
  }

  _on_cap(limit: number): void {
    this.diagnosticStream.write(`${PROSE_INDENT}${this.g.fail} stopped after ${limit} tool rounds without settling — the answer above is incomplete.\n`);
  }

  _on_turn_end(turn: any): void {
    if (!turn) return;
    const bits: string[] = [
      `${turn.iterations} round${turn.iterations !== 1 ? "s" : ""}`,
      formatMs(turn.wallMs),
    ];
    const outTok = turn.usage?.outputTokens;
    if (outTok && turn.modelMs) {
      bits.push(`${outTok} tok @ ${Math.round(outTok / (turn.modelMs / 1000))}/s`);
    }
    const thinkTok = turn.usage?.reasoningTokens;
    if (thinkTok && outTok) {
      bits.push(`${Math.round((100 * thinkTok) / outTok)}% thinking`);
    }
    if (turn.toolsUsed?.length) bits.push(turn.toolsUsed.join(", "));
    if (turn.stopped === "cap") bits.push("HIT THE CAP — incomplete");
    else if (turn.stopped === "model_error") bits.push("model error");
    const summary = `${this.g.rule} ${bits.join(" · ")}`;
    if (this.externalTicker) {
      this.externalTicker(summary);
      if (this.ticker) this.ticker.stop_();
      this.externalLabel = "";
      return;
    }
    this.diagnosticStream.write(this.dim(`${PROSE_INDENT}${summary}`) + "\n");
  }

  private publishTicker(): void {
    if (!this.externalTicker) return;
    this.externalTicker(this.externalLabel ? `⏵ ${this.externalLabel}` : "");
  }
}

function formatToolCall(name: string, input: any, ansi: boolean): string {
  const command = typeof input?.command === "string" ? input.command : undefined;
  const color = (s: string) => ansi ? chalk.cyan(s) : s;
  if (command !== undefined) {
    const oneLineCommand = command.trim().replace(/\s+/g, " ");
    const label = oneLineCommand.length > 240 ? `${oneLineCommand.slice(0, 239)}…` : oneLineCommand;
    return `${color(name)} ${ansi ? chalk.gray("$") : "$"} ${ansi && highlight ? highlight(label, "bash").join(" ") : label}`;
  }
  const args = formatArgs(input);
  return `${color(name)}${args ? ` ${ansi ? chalk.gray(args) : args}` : ""}`;
}

/**
 * One-shot markdown render (no streaming).
 */
export function renderMarkdown(text: string, width: number = 80, ansi = true, uni = true): string[] {
  const r = new MarkdownReader(width, ansi, uni);
  return r.feed(text).concat(r.close());
}

function formatArgs(input: any): string {
  if (!input || typeof input !== "object") return "";
  return Object.entries(input)
    .map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 40)}`)
    .join(", ");
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function oneLine(output: any, limit: number): string {
  if (!output) return "";
  let s = "";
  if (typeof output === "object") {
    for (const k of ["error", "note", "stderr", "output"]) {
      const v = output[k];
      if (typeof v === "string" && v.trim()) {
        s = v;
        break;
      }
    }
    if (!s) s = Object.entries(output).slice(0, 4).map(([k, v]) => `${k}=${v}`).join(", ");
  } else {
    s = String(output);
  }
  s = s.split(/\s+/).join(" ");
  return s.length <= limit ? s : s.slice(0, limit - 1) + "…";
}
