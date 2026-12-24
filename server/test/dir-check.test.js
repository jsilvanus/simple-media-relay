import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWritableDir } from '../lib/dir-check.js';

test('creates a missing folder with its parents and reports ok', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dircheck-'));
  const dir = path.join(base, 'a', 'b', 'hls');
  const r = ensureWritableDir(dir);
  assert.equal(r.ok, true);
  assert.equal(fs.readdirSync(dir).length, 0); // probe file removed
});

test('a file where the folder should be is reported with a clear error', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dircheck-'));
  const blocker = path.join(base, 'hls');
  fs.writeFileSync(blocker, 'x');
  const r = ensureWritableDir(path.join(blocker, 'stream'));
  assert.equal(r.ok, false);
  assert.match(r.error, /^[A-Z]+: /);
});
