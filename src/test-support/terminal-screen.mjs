// Small VT screen model for cursor/scroll-region regressions. No renderer code
// is reused: writes are interpreted like a terminal, including readline's ED.
export class TerminalScreen {
  constructor(cols = 80, rows = 24) {
    Object.assign(this, { cols, rows, x: 0, y: 0, top: 0, bottom: rows - 1, saved: [0, 0], pending: '', history: [] });
    this.lines = Array.from({ length: rows }, () => Array(cols).fill(' '));
  }
  newline() {
    this.x = 0;
    if (this.y === this.bottom) {
      const removed = this.lines.splice(this.top, 1)[0];
      if (this.top === 0) this.history.push(removed.join('').trimEnd());
      this.lines.splice(this.bottom, 0, Array(this.cols).fill(' '));
    } else this.y = Math.min(this.rows - 1, this.y + 1);
  }
  write(chunk) {
    this.pending += String(chunk);
    while (this.pending) {
      if (this.pending[0] === '\x1b') {
        if (this.pending.length < 2) break;
        const simple = this.pending[1];
        if (simple === '7' || simple === '8') {
          if (simple === '7') this.saved = [this.x, this.y];
          else [this.x, this.y] = this.saved;
          this.pending = this.pending.slice(2); continue;
        }
        const match = /^\x1b\[([?\d;]*)([A-Za-z])/.exec(this.pending);
        if (!match) break;
        this.pending = this.pending.slice(match[0].length);
        if (match[1].startsWith('?')) continue;
        const values = match[1].split(';').map(Number);
        const n = values[0] || 1;
        switch (match[2]) {
          case 'A': this.y = Math.max(0, this.y - n); break;
          case 'B': this.y = Math.min(this.rows - 1, this.y + n); break;
          case 'C': this.x = Math.min(this.cols - 1, this.x + n); break;
          case 'D': this.x = Math.max(0, this.x - n); break;
          case 'G': this.x = n - 1; break;
          case 'H': case 'f': this.y = n - 1; this.x = (values[1] || 1) - 1; break;
          case 'r': this.top = n - 1; this.bottom = (values[1] || this.rows) - 1; this.x = this.y = 0; break;
          case 'K': this.lines[this.y].fill(' ', values[0] === 2 ? 0 : this.x); break;
          case 'J':
            if (values[0] === 2) for (const row of this.lines) row.fill(' ');
            else { this.lines[this.y].fill(' ', this.x); for (let y = this.y + 1; y < this.rows; y++) this.lines[y].fill(' '); }
            break;
        }
        continue;
      }
      const char = String.fromCodePoint(this.pending.codePointAt(0));
      this.pending = this.pending.slice(char.length);
      if (char === '\n') { this.newline(); continue; }
      if (char === '\r') { this.x = 0; continue; }
      if (char === '\b') { this.x = Math.max(0, this.x - 1); continue; }
      if (char < ' ') continue;
      if (this.x >= this.cols) this.newline();
      this.lines[this.y][this.x++] = char;
    }
  }
  text() { return this.lines.map((row) => row.join('').trimEnd()).join('\n'); }
}
