import { activities, type Activity, type ActivityStore, plain } from "./activity.js";
import type { Display } from "./display.js";

const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function getStringWidth(text: string): number {
  let width = 0;
  for (const { segment } of segments.segment(text)) {
    if (/^\p{Mark}+$/u.test(segment)) continue;
    const cp = segment.codePointAt(0)!;
    width += /\p{Emoji_Presentation}|\uFE0F/u.test(segment) ||
      (cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || cp >= 0x20000)) ? 2 : 1;
  }
  return width;
}

function clip(text: string, width: number): string {
  const clean = plain(text);
  if (getStringWidth(clean) <= width) return clean;
  let out = "";
  for (const { segment: char } of segments.segment(clean)) {
    if (getStringWidth(out + char) > Math.max(0, width - 1)) break;
    out += char;
  }
  return out + (width > 0 ? "…" : "");
}

export function activityPhaseLabel(row: Activity, now = Date.now()): string {
  if (row.status !== "running") return row.status === "done"
    ? row.completion === "reply-only" ? "reply only · no tools run" : row.completion === "response-complete" ? "response complete" : "finished"
    : row.status;
  const phase = { starting: "Starting", waiting: "Waiting for model", prefilling: "Processing prompt", thinking: "Thinking", preparing: "Preparing tool", writing: "Writing response",
    tool: "Running", retrying: "Retrying", compacting: "Compacting" }[row.phase];
  const elapsed = Math.max(0, Math.floor((now - row.phaseStarted) / 1000));
  const quiet = Math.max(0, Math.floor((now - row.lastProgress) / 1000));
  if (quiet >= 15 && row.phase !== "retrying") return `${phase} · ${quiet}s ${row.phase === "tool" ? "without output" : "without response"}`;
  return `${phase} · ${elapsed}s`;
}

export function activityLines(store: ActivityStore, width: number, maxRows = 8, expanded = false, detailLines: string[] = [], now = Date.now()): string[] {
  const rows = [...store.entries.values()];
  const live = rows.filter((r) => r.status === "running");
  const shells = live.reduce((sum, r) => sum + r.shells, 0);
  const artifacts = store.artifacts();
  const lines = [`⏵⏵ danger mode · ${shells} shell${shells === 1 ? "" : "s"} · /agents · /artifacts`, ...detailLines];
  const ordered = [...rows.filter((r) => r.id === "main"), ...rows.filter((r) => r.id !== "main" && r.status === "running"),
    ...rows.filter((r) => r.id !== "main" && r.status !== "running").reverse()];
  const room = Math.max(0, maxRows - lines.length - (artifacts.length ? 1 : 0));
  const visible = ordered.slice(0, room);
  for (const row of visible) {
    const seconds = Math.floor(((row.ended ?? now) - row.started) / 1000);
    const elapsed = `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const tokens = row.tokens >= 1000 ? `${(row.tokens / 1000).toFixed(1)}k` : String(row.tokens);
    const cells = 12;
    const bar = row.stepTotal
      ? " " + "▰".repeat(Math.round((Math.min(row.step, row.stepTotal) / row.stepTotal) * cells)).padEnd(cells, "▱") +
        `  ${Math.min(row.step, row.stepTotal)}/${row.stepTotal}`
      : row.step > 0 ? `  ${row.step} tool${row.step === 1 ? "" : "s"}` : "";
    const right = `${elapsed} · ↓ ${row.estimated ? "~" : ""}${tokens} tokens`;
    const mid = bar;
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const quiet = now - row.lastProgress >= 15_000;
    const glyph = row.status === "running" ? quiet ? "◯" : frames[Math.floor(now / 150) % frames.length] : row.status === "done" ? row.completion ? "•" : "✓" : "×";
    const phase = activityPhaseLabel(row, now);
    const task = row.status === "running" && ["starting", "tool", "retrying"].includes(row.phase) ? ` · ${row.task}` : "";
    const left = `  ${glyph} ${row.label}  ${phase}${task}`;
    const rightWithBar = mid ? `${mid} · ${right}` : right;
    if (width > getStringWidth(rightWithBar) + 24) {
      const head = clip(left, width - getStringWidth(rightWithBar) - 2);
      lines.push(head + " ".repeat(width - getStringWidth(head) - getStringWidth(rightWithBar)) + rightWithBar);
    } else lines.push(clip(`  ${glyph} ${row.label} ${phase} · ↓ ${row.estimated ? "~" : ""}${tokens}`, width));
  }
  if (ordered.length > visible.length && lines.length > 1) {
    lines[lines.length - 1] = `  … ${ordered.length - Math.max(0, visible.length - 1)} more · /agents to inspect`;
  }
  if (expanded && visible.length === 1 && visible[0]?.tail && lines.length < maxRows - (artifacts.length ? 1 : 0)) {
    lines.push(`    ${visible[0].tail}`);
  }
  if (artifacts.length) lines.push(`  ⧉ ${artifacts.map((a) => a.name).join(" · ")}`);
  return lines.slice(0, maxRows).map((l) => clip(l, width));
}

/** Reserve rows BELOW readline. Normal output scrolls above the footer; drawing
 * uses save/restore cursor so token updates cannot move the editing cursor. */
export class ActivityTerminal {
  private height = 0;
  private reservedRows = 0;
  private timer: NodeJS.Timeout | undefined;
  private expanded = false;
  private stopped = false;
  private lastFrame = "";
  private detail: string[] = [];
  private display: Display | undefined;
  private input?: () => { text: string; column: number };
  private rawWrite: (text: string) => unknown;
  private readonly resized = () => {
    this.reserve(true);
    this.lastFrame = "";
    this.paint();
  };
  constructor(private store = activities, private stream = process.stdout) {
    this.rawWrite = stream.write.bind(stream);
  }

  get outputBottom(): number { return Math.max(1, (this.stream.rows || 24) - this.height - (this.input ? 1 : 0)); }
  get active(): boolean { return Boolean(this.timer); }
  setInput(input?: () => { text: string; column: number }): void {
    this.input = input;
    if (this.timer) { this.reserve(true); this.refresh(); }
  }

  setDisplay(display: Display): void {
    this.display = display;
    if (this.timer) this.connectDisplay();
  }

  private connectDisplay(): void {
    this.display?.setTicker((line) => {
      // Live phases come from ActivityStore. Keep only the final run summary
      // here, so two independent status writers cannot contradict one another.
      this.detail = line.startsWith("─ ") ? [line] : [];
      this.lastFrame = "";
      this.paint();
      this.prompt();
    });
  }

  start(sharedTerminal = Boolean(process.stderr.isTTY)): void {
    if (this.timer || !this.stream.isTTY || !sharedTerminal || process.env.TERM === "dumb" || process.env.UNDER_NO_ACTIVITY) return;
    this.stream.on("resize", this.resized);
    this.timer = setInterval(() => this.paint(), 150);
    this.timer.unref();
    process.once("exit", this.cleanup);
    this.reserve();
    this.connectDisplay();
    this.paint();
  }

  /** Never reposition readline's active editing cursor. */
  prompt(): void {}

  refresh(): void {
    this.lastFrame = "";
    this.paint();
  }

  setEditing(editing: boolean): void {
    // readline uses erase-to-end-of-screen on backspace. Redraw AFTER its
    // key handler, with the cursor saved, even while an input is being edited.
    setImmediate(() => { if (this.timer) this.refresh(); });
  }

  toggle(): void { this.expanded = !this.expanded; this.paint(); this.prompt(); }

  private paint(): void {
    if (this.stopped || !this.timer) return;
    const rows = this.stream.rows || 24;
    const width = Math.max(1, (this.stream.columns || 80) - 1);
    const limit = this.height;
    const lines = activityLines(this.store, width, limit, this.expanded, this.detail);
    // Keep the boundary stable as agents start/end, so readline never finds
    // its editing cursor inside the footer after a child appears.
    const height = this.height;
    while (lines.length < height) lines.push("");
    const draft = this.input?.();
    const frame = `${rows}:${width}:${height}:` + lines.join("\n") + JSON.stringify(draft);
    if (frame === this.lastFrame) return;
    this.lastFrame = frame;
    if (!height) {
      if (this.height) this.rawWrite("\x1b7\x1b[r\x1b8");
      this.height = 0;
      return;
    }
    let out = "\x1b7";
    // The region was reserved at startup/resize, never during token updates.
    out += lines.map((line, i) => {
      const color = /^  ×/.test(line) ? "31" : /without (?:output|response)|Retrying/.test(line) ? "33" : /^  ✓/.test(line) ? "32" : i === 0 || !line.trim() ? "2" : "36";
      return `\x1b[${rows - height + i + 1};1H\x1b[2K\x1b[${color}m${line}\x1b[0m`;
    }).join("");
    this.rawWrite(out + (draft
      ? `\x1b[${rows - height};1H\x1b[2K${draft.text}\x1b[${rows - height};${draft.column}H`
      : "\x1b8"));
  }

  private reserve(resizing = false): void {
    const rows = this.stream.rows || 24;
    const previousBottom = this.reservedRows - this.height;
    this.height = Math.min(7, Math.max(0, rows - 4));
    const bottom = this.outputBottom;
    if (resizing) {
      // Never scroll the old footer through the full screen: doing so turns
      // transient status into permanent transcript on every window resize.
      let out = "\x1b7";
      for (let row = Math.max(1, Math.min(previousBottom, bottom) + 1); row <= rows; row++) {
        out += `\x1b[${row};1H\x1b[2K`;
      }
      out += previousBottom === bottom ? "\x1b8" : `\x1b[1;${bottom}r\x1b[${bottom};1H`;
      this.rawWrite(out);
      this.reservedRows = rows;
      return;
    }
    // Scroll existing content above the reserved area before moving the prompt.
    // This is the only place (apart from resize) that changes cursor ownership.
    this.rawWrite(`\x1b[r\x1b[${rows};1H` + "\n".repeat(this.height) + `\x1b[1;${bottom}r\x1b[${bottom};1H`);
    this.reservedRows = rows;
  }

  private cleanup = (): void => {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.display?.setTicker(undefined);
    this.stream.removeListener("resize", this.resized);
    process.removeListener("exit", this.cleanup);
    if (this.height && this.stream.isTTY) {
      const rows = this.stream.rows || 24;
      let out = "\x1b7";
      for (let row = Math.max(1, rows - this.height + 1); row <= rows; row++) out += `\x1b[${row};1H\x1b[2K`;
      this.rawWrite(out + "\x1b[r\x1b8");
    }
    this.height = 0;
  };

  stop(): void { this.stopped = true; this.cleanup(); }
}
