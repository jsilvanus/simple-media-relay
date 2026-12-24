import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { StreamSupervisor } from '../lib/stream-supervisor.js';

function setup({ hlsBlocked = false, archiveBlocked = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-'));
  const hlsDir = path.join(base, 'hls');
  const archiveDir = path.join(base, 'archive');
  if (hlsBlocked) fs.writeFileSync(hlsDir, 'not a folder');
  if (archiveBlocked) fs.writeFileSync(archiveDir, 'not a folder');
  const spawns = [];
  const spawnProcess = (cmd, args) => {
    spawns.push(args);
    const child = new EventEmitter();
    child.pid = 1234; child.stderr = null; child.kill = () => {};
    return child;
  };
  const sup = new StreamSupervisor({
    hlsDir, archiveDir, logDir: path.join(base, 'logs'),
    sourceTemplate: 'rtsp://127.0.0.1:8554/live/{name}', spawnProcess,
  });
  return { sup, spawns, hlsDir, archiveDir, base };
}

test('both folders writable: HLS and archive outputs', async () => {
  const { sup, spawns } = setup();
  await sup.start('kirkko_main-2');
  const args = spawns[0].join(' ');
  assert.match(args, /stream\.m3u8/);
  assert.match(args, /archive/);
});

test('HLS folder blocked: archive still runs, no HLS output', async () => {
  const { sup, spawns } = setup({ hlsBlocked: true });
  await sup.start('kirkko');
  const args = spawns[0].join(' ');
  assert.doesNotMatch(args, /stream\.m3u8/);
  assert.match(args, /libmp3lame/);
});

test('archive folder blocked: HLS still runs, no archive output', async () => {
  const { sup, spawns } = setup({ archiveBlocked: true });
  await sup.start('kirkko');
  const args = spawns[0].join(' ');
  assert.match(args, /stream\.m3u8/);
  assert.doesNotMatch(args, /libmp3lame/);
});

test('both blocked: start fails clearly and nothing is spawned', async () => {
  const { sup, spawns } = setup({ hlsBlocked: true, archiveBlocked: true });
  await assert.rejects(() => sup.start('kirkko'), /no writable output folder/);
  assert.equal(spawns.length, 0);
});
