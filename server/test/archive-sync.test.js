import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createArchiveSync, resolveVisibility, parseVisibilityRules, keyFor, PRIVATE_PREFIX, PUBLIC_PREFIX,
} from '../lib/archive-sync.js';

const DAY = 24 * 3600 * 1000;
const NAME = '2026-12-01_10-00-00_talk.mp3';
const START = Date.UTC(2026, 11, 1, 10, 0, 0);

test('parses rules with optional days and drops bad entries', () => {
  assert.deepEqual(parseVisibilityRules('kirkko=private,talk=public:14,x=bogus,y=public:-1'), {
    kirkko: { visibility: 'private', privateAfterDays: 0 },
    talk: { visibility: 'public', privateAfterDays: 14 },
  });
});

test('default is public and never goes private', () => {
  assert.equal(resolveVisibility(NAME, { now: START + 999 * DAY }), 'public');
  assert.equal(resolveVisibility('weird.mp3', { now: START }), 'public');
});

test('stream rule: private after N days from broadcast start', () => {
  const rules = parseVisibilityRules('talk=public:14');
  assert.equal(resolveVisibility(NAME, { rules, now: START + 13 * DAY }), 'public');
  assert.equal(resolveVisibility(NAME, { rules, now: START + 14 * DAY }), 'private');
});

test('per-recording override wins over stream rule', () => {
  const rules = parseVisibilityRules('talk=public:14');
  const overrides = { [NAME]: { privateAfterDays: 2 } };
  assert.equal(resolveVisibility(NAME, { rules, overrides, now: START + 2 * DAY }), 'private');
  const off = { [NAME]: { visibility: 'off' } };
  assert.equal(resolveVisibility(NAME, { rules, overrides: off, now: START }), 'off');
  const pub = { [NAME]: { visibility: 'public' } };
  assert.equal(resolveVisibility(NAME, { rules: parseVisibilityRules('talk=private'), overrides: pub, now: START }), 'public');
});

test('keys by visibility', () => {
  assert.equal(keyFor('a.mp3', 'public'), PUBLIC_PREFIX + 'a.mp3');
  assert.equal(keyFor('a.mp3', 'private'), PRIVATE_PREFIX + 'a.mp3');
  assert.equal(keyFor('a.mp3', 'off'), null);
});

function fakeS3() {
  const objects = new Map();
  return {
    objects,
    async putObject(key, body) { objects.set(key, { size: body.length }); },
    async headObject(key) { return objects.has(key) ? { size: objects.get(key).size } : null; },
    async deleteObject(key) { objects.delete(key); },
  };
}

test('copies public, moves to private after the deadline, keeps private copy, never deletes local', async () => {
  const s3 = fakeS3();
  const files = { [NAME]: { size: 100, mtimeMs: 0 } };
  let t = START + 1 * DAY;
  const sync = createArchiveSync({
    dir: '/x', s3, rules: parseVisibilityRules('talk=public:14'), now: () => t,
    listFiles: () => Object.keys(files), statFile: (p) => files[p.split('/').pop()],
    readFile: () => Buffer.alloc(100),
  });
  let r = await sync.runOnce();
  assert.deepEqual(r.uploaded, [PUBLIC_PREFIX + NAME]);
  assert.ok(s3.objects.has(PUBLIC_PREFIX + NAME));

  t = START + 14 * DAY;
  r = await sync.runOnce();
  assert.deepEqual(r.uploaded, [PRIVATE_PREFIX + NAME]);
  assert.deepEqual(r.hidden, [PUBLIC_PREFIX + NAME]);
  assert.equal(s3.objects.has(PUBLIC_PREFIX + NAME), false);
  assert.equal(s3.objects.has(PRIVATE_PREFIX + NAME), true);
});

test('off removes the public copy and uploads nothing', async () => {
  const s3 = fakeS3();
  s3.objects.set(PUBLIC_PREFIX + NAME, { size: 100 });
  const files = { [NAME]: { size: 100, mtimeMs: 0 } };
  const sync = createArchiveSync({
    dir: '/x', s3, overrides: { [NAME]: { visibility: 'off' } }, now: () => START + DAY,
    listFiles: () => Object.keys(files), statFile: (p) => files[p.split('/').pop()],
    readFile: () => Buffer.alloc(100),
  });
  const r = await sync.runOnce();
  assert.deepEqual(r.uploaded, []);
  assert.equal(s3.objects.has(PUBLIC_PREFIX + NAME), false);
});

test('unsettled files are skipped and a failed upload is retried', async () => {
  const s3 = fakeS3();
  let fail = true;
  s3.putObject = async (k, b) => { if (fail) throw new Error('S3 PutObject failed: HTTP 500'); s3.objects.set(k, { size: b.length }); };
  const files = { [NAME]: { size: 10, mtimeMs: 0 }, 'x_live.mp3': { size: 5, mtimeMs: START + 2e9 } };
  const sync = createArchiveSync({
    dir: '/x', s3, now: () => START + 2e9 + 1000, listFiles: () => Object.keys(files),
    statFile: (p) => files[p.split('/').pop()], readFile: () => Buffer.alloc(10),
  });
  const first = await sync.runOnce();
  assert.equal(first.failed, 1);
  assert.equal(first.skipped, 1);
  fail = false;
  assert.equal((await sync.runOnce()).uploaded.length, 1);
});
