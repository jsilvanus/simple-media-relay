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
  // Unreadable names fail closed: private, unless an admin override says public.
  assert.equal(resolveVisibility('weird.mp3', { now: START }), 'private');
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

import { validateOverridePatch, applyOverridePatch } from '../lib/archive-sync.js';
import { createS3Client } from '../lib/s3.js';

test('override patches are validated', () => {
  assert.equal(validateOverridePatch({ visibility: 'private' }).ok, true);
  assert.equal(validateOverridePatch({ visibility: 'secret' }).ok, false);
  assert.equal(validateOverridePatch({ privateAfterDays: -1 }).ok, false);
  assert.equal(validateOverridePatch({ publicFrom: 'not a date' }).ok, false);
  assert.equal(validateOverridePatch({ publicFrom: '2026-12-24T10:00:00Z' }).ok, true);
  assert.equal(validateOverridePatch({ nope: 1 }).ok, false);
  assert.equal(validateOverridePatch([]).ok, false);
});

test('applyOverridePatch sets, clears and removes empty overrides', () => {
  const o = {};
  applyOverridePatch(o, NAME, { visibility: 'private', privateAfterDays: 3 });
  assert.deepEqual(o[NAME], { visibility: 'private', privateAfterDays: 3 });
  applyOverridePatch(o, NAME, { visibility: null });
  assert.deepEqual(o[NAME], { privateAfterDays: 3 });
  assert.equal(applyOverridePatch(o, NAME, { privateAfterDays: null }), null);
  assert.equal(NAME in o, false);
});

test('s3 listObjects reads keys and sizes across pages', async () => {
  const pages = [
    '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken><Contents><Key>relay/a.mp3</Key><Size>10</Size></Contents></ListBucketResult>',
    '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>relay/b.mp3</Key><Size>20</Size></Contents></ListBucketResult>',
  ];
  const seen = [];
  const client = createS3Client({
    endpoint: 'https://s3.example', bucket: 'bk', prefix: 'relay/', accessKeyId: 'k', secretAccessKey: 's',
    now: () => new Date('2026-12-24T10:00:00Z'),
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: true, status: 200, text: async () => pages[seen.length - 1] };
    },
  });
  const out = await client.listObjects('');
  assert.deepEqual(out, [{ key: 'a.mp3', size: 10 }, { key: 'b.mp3', size: 20 }]);
  assert.match(seen[1], /continuation-token=t2/);
  assert.match(seen[0], /prefix=relay%2F/);
});
