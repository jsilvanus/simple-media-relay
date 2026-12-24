import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveFilename, parseArchiveName } from '../lib/archive-name.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('writes the canonical form in UTC', () => {
  const d = new Date(Date.UTC(2026, 11, 24, 14, 33, 32, 576));
  assert.equal(archiveFilename('kirkko', d), '2026-12-24_14-33-32_kirkko.mp3');
});

test('round-trips stream names with underscores and hyphens', () => {
  for (const stream of ['kirkko', 'kirkko_main', 'arch-ive_check-123', 'a-b_c-d_e-f', 'kirkko-cc', 'x_']) {
    const name = archiveFilename(stream, new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
    const p = parseArchiveName(name);
    assert.ok(p, name);
    assert.equal(p.stream, stream);
    assert.equal(p.canonical, true);
    assert.equal(p.startedAt.toISOString(), '2026-01-02T03:04:05.000Z');
  }
});

test('reads the older ISO form from the supervisor', () => {
  const p = parseArchiveName('2026-12-24T14-33-32-576Z_kirkko_main-2.mp3');
  assert.deepEqual([p.stream, p.canonical, p.startedAt.toISOString()], ['kirkko_main-2', false, '2026-12-24T14:33:32.000Z']);
});

test('rejects names it cannot read', () => {
  for (const bad of ['kirkko.mp3', '2026-12-24_14-33-32_.mp3', '2026-12-24_14-33-32_kirkko.wav',
    '../2026-12-24_14-33-32_kirkko.mp3', '2026-13-40_99-99-99_kirkko.mp3', '', null]) {
    assert.equal(parseArchiveName(bad), null, String(bad));
  }
});

test('on-publish.sh writes the same canonical form', () => {
  const sh = fs.readFileSync(path.join(here, '..', '..', 'scripts', 'on-publish.sh'), 'utf8');
  assert.match(sh, /ARCHIVE_TIMESTAMP="\$\(date -u \+"%Y-%m-%d_%H-%M-%S"\)"/);
});
