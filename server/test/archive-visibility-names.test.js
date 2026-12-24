import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveVisibility, parseVisibilityRules, streamOfArchive, broadcastStartOf } from '../lib/archive-sync.js';

const rules = parseVisibilityRules('kirkko=private, kirkko_main-2=public:14, arch-ive_check=private');
const NOW = Date.UTC(2027, 0, 10);

test('ISO-named file of a private stream is private (supervisor form)', () => {
  assert.equal(resolveVisibility('2026-12-24T14-33-32-576Z_kirkko.mp3', { rules, now: NOW }), 'private');
});

test('canonical file of a private stream is private', () => {
  assert.equal(resolveVisibility('2026-12-24_14-33-32_kirkko.mp3', { rules, now: NOW }), 'private');
});

test('stream names with underscores and hyphens match their rule', () => {
  assert.equal(resolveVisibility('2026-12-24_14-33-32_arch-ive_check.mp3', { rules, now: NOW }), 'private');
  assert.equal(resolveVisibility('2026-12-24T14-33-32-576Z_arch-ive_check.mp3', { rules, now: NOW }), 'private');
  assert.equal(streamOfArchive('2026-12-24T14-33-32-576Z_kirkko_main-2.mp3'), 'kirkko_main-2');
});

test('privateAfterDays works on ISO names too', () => {
  const start = Date.UTC(2026, 11, 24, 14, 33, 32);
  const rule = parseVisibilityRules('kirkko_main-2=public:14');
  const f = '2026-12-24T14-33-32-576Z_kirkko_main-2.mp3';
  assert.equal(broadcastStartOf(f).getTime(), start);
  assert.equal(resolveVisibility(f, { rules: rule, now: start + 13 * 86400000 }), 'public');
  assert.equal(resolveVisibility(f, { rules: rule, now: start + 15 * 86400000 }), 'private');
});

test('unreadable names are private (fail closed)', () => {
  for (const f of ['kirkko.mp3', 'random.mp3', '2026-13-40_99-99-99_kirkko.mp3', '2026-12-24_14-33-32_.mp3']) {
    assert.equal(resolveVisibility(f, { rules, now: NOW }), 'private', f);
  }
});

test('unreadable name with an explicit admin public override is public', () => {
  const overrides = { 'odd.mp3': { visibility: 'public' } };
  assert.equal(resolveVisibility('odd.mp3', { rules, overrides, now: NOW }), 'public');
});

test('a stream with no rule and a readable name stays public (default)', () => {
  assert.equal(resolveVisibility('2026-12-24_14-33-32_other-stream.mp3', { rules, now: NOW }), 'public');
});
