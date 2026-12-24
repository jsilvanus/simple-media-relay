import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createArchiveSync, resolveVisibility, parseVisibilityRules, archiveWriterOn,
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

test('publicFrom hides until the time, privateFrom hides from the time', () => {
  const pf = { [NAME]: { publicFrom: new Date(START + DAY).toISOString() } };
  assert.equal(resolveVisibility(NAME, { overrides: pf, now: START }), 'private');
  assert.equal(resolveVisibility(NAME, { overrides: pf, now: START + DAY }), 'public');
  const prv = { [NAME]: { privateFrom: new Date(START + DAY).toISOString() } };
  assert.equal(resolveVisibility(NAME, { overrides: prv, now: START + DAY - 1 }), 'public');
  assert.equal(resolveVisibility(NAME, { overrides: prv, now: START + DAY }), 'private');
});

test('per-recording override wins over stream rule', () => {
  const rules = parseVisibilityRules('talk=public:14');
  assert.equal(resolveVisibility(NAME, { rules, overrides: { [NAME]: { privateAfterDays: 2 } }, now: START + 2 * DAY }), 'private');
  assert.equal(resolveVisibility(NAME, { rules: parseVisibilityRules('talk=private'), overrides: { [NAME]: { visibility: 'public' } }, now: START }), 'public');
});

test('stream off turns the writer off; other streams keep recording', () => {
  const rules = parseVisibilityRules('sissi=off,talk=public');
  assert.equal(archiveWriterOn('sissi', rules), false);
  assert.equal(archiveWriterOn('talk', rules), true);
  assert.equal(archiveWriterOn('unknown', rules), true);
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

test('copies every settled file to the archive bucket, never deletes', async () => {
  const s3 = fakeS3();
  const files = { [NAME]: { size: 100, mtimeMs: 0 }, 'live.mp3': { size: 5, mtimeMs: START + 2e9 } };
  const sync = createArchiveSync({
    dir: '/x', s3, now: () => START + 2e9 + 1000, listFiles: () => Object.keys(files),
    statFile: (p) => files[p.split('/').pop()], readFile: () => Buffer.alloc(100),
  });
  const r = await sync.runOnce();
  assert.deepEqual(r.uploaded, [NAME]);
  assert.equal(r.skipped, 1);
  assert.equal(s3.objects.has(NAME), true);
  // second pass: already there with the same size, nothing re-sent
  assert.equal((await sync.runOnce()).uploaded.length, 0);
});

test('a failed copy is counted and retried on the next pass', async () => {
  const s3 = fakeS3();
  let fail = true;
  s3.putObject = async (k, b) => { if (fail) throw new Error('S3 PutObject failed: HTTP 500'); s3.objects.set(k, { size: b.length }); };
  const files = { [NAME]: { size: 10, mtimeMs: 0 } };
  const sync = createArchiveSync({
    dir: '/x', s3, now: () => START, listFiles: () => Object.keys(files),
    statFile: (p) => files[p.split('/').pop()], readFile: () => Buffer.alloc(10),
  });
  assert.equal((await sync.runOnce()).failed, 1);
  fail = false;
  assert.equal((await sync.runOnce()).uploaded.length, 1);
});
