import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareAttachment, attachmentPath } from '../dist/attachments.js';

test('text and image attachments preserve bytes, escaped spaces and size bounds', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'under-attachment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'notes here.txt');
  await writeFile(path, 'first\nsecond — 界');
  const attached = await prepareAttachment('@' + path.replaceAll(' ', '\\ '));
  assert.equal(attached.text, 'Attached file: notes here.txt\n\nfirst\nsecond — 界');
  assert.equal(attachmentPath('"' + path + '"'), path);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/ncAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(dir, 'image.png'), png);
  const image = await prepareAttachment(join(dir, 'image.png'));
  assert.equal(image.image.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.image.data, 'base64'), png);
  await writeFile(join(dir, 'binary.bin'), Buffer.from([0, 1, 2]));
  await assert.rejects(prepareAttachment(join(dir, 'binary.bin')), /unsupported binary/);
  await writeFile(path, 'x'.repeat(100001));
  await assert.rejects(prepareAttachment(path), /100,000/);
  await assert.rejects(prepareAttachment(dir), /regular file/);
  await assert.rejects(prepareAttachment(join(dir, 'missing.txt')), /ENOENT/);
});

test('named pipes are rejected without blocking the REPL', { skip: process.platform === 'win32', timeout: 2000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'under-attachment-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'stream.txt');
  execFileSync('mkfifo', [path]);
  await assert.rejects(prepareAttachment(path), /regular file/);
});
