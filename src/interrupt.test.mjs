import test from 'node:test';
import assert from 'node:assert/strict';
import { createInterruptHandler } from '../dist/interrupt.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('second Ctrl+C exits immediately even when cancellation never settles', async () => {
  let aborts = 0, exits = 0;
  const notices = [];
  const interrupt = createInterruptHandler({ isBusy: () => true,
    abort: () => { aborts++; return new Promise(() => {}); },
    exit: () => exits++, notify: s => notices.push(s) });
  interrupt(); await new Promise(setImmediate);
  assert.equal(aborts, 1); assert.equal(exits, 0);
  assert.match(notices[0], /again to exit/);
  interrupt(); assert.equal(exits, 1);
  interrupt(); assert.equal(exits, 1, 'exit is idempotent');
});

test('idle Ctrl+C exits; successful cancellation allows a fresh turn to be cancelled', async () => {
  let busy = true, exits = 0, aborts = 0;
  const interrupt = createInterruptHandler({ isBusy: () => busy,
    abort: async () => { aborts++; busy = false; }, exit: () => exits++, notify() {} });
  interrupt(); await new Promise(setImmediate);
  busy = true; interrupt(); await new Promise(setImmediate);
  assert.equal(aborts, 2); assert.equal(exits, 0);
  interrupt(); assert.equal(exits, 1);
});

test('a rejected cancellation still permits a second interrupt to exit', async () => {
  let exits = 0; const notices = [];
  const interrupt = createInterruptHandler({ isBusy: () => true,
    abort: async () => { throw new Error('wedged tool'); }, exit: () => exits++, notify: s => notices.push(s) });
  interrupt(); await new Promise(setImmediate);
  assert.match(notices.at(-1), /Cancellation failed.*wedged tool/);
  interrupt(); assert.equal(exits, 1);
});

test('real PTY: double Ctrl+C exits a wedged REPL, including during broken paste framing', { timeout: 12000 }, (t) => {
  if (process.platform === 'win32' || spawnSync('python3', ['-c', 'import pty']).status !== 0) {
    t.skip('POSIX PTY test requires Python 3'); return;
  }
  const fixture = fileURLToPath(new URL('./test-support/interrupt-child.mjs', import.meta.url));
  const script = `
import os, pty, select, subprocess, sys, time, fcntl, termios, struct
for broken_paste in [False, True]:
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
    child = subprocess.Popen([sys.argv[1], sys.argv[2]], stdin=slave, stdout=slave, stderr=slave,
        env={**os.environ, 'TERM': 'xterm-256color', 'UNDER_NO_ACTIVITY': ''}, start_new_session=True)
    os.close(slave)
    seen = b''
    def until(needle):
        global seen
        deadline = time.monotonic() + 3
        while needle not in seen and time.monotonic() < deadline:
            if select.select([master], [], [], .05)[0]:
                try: seen += os.read(master, 65536)
                except OSError: break
        assert needle in seen, ('missing output', needle, seen[-300:])
    try:
        until(b'READY')
        if broken_paste: os.write(master, b'\\x1b[200~partial pasted text')
        os.write(master, b'\\x03')
        until(b'press Ctrl+C again to exit')
        assert child.poll() is None, 'first Ctrl+C should only request cancellation'
        os.write(master, b'\\x03')
        until(b'\\x1b[?2004l')
        assert child.wait(timeout=2) == 130
    finally:
        if child.poll() is None: child.kill(); child.wait()
        os.close(master)
print('both PTY interrupt cases passed')
`;
  const result = spawnSync('python3', ['-c', script, process.execPath, fixture], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /both PTY interrupt cases passed/);
});
