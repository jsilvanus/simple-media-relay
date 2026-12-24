/**
 * Archive visibility and S3 copy for finished MP3 archives.
 *
 * Visibility of one recording is one of:
 *   'public'  — listed by /api/archive and kept under archive/public/ in S3
 *   'private' — hidden from every public route, kept under archive/private/ in S3
 *   'off'     — archive turned off for this recording: hidden, no S3 copy kept public
 * Nothing is deleted. Going private or off removes only the public S3 copy.
 *
 * Rules (env ARCHIVE_VISIBILITY, e.g. "kirkko=private,talk=public:14,sissi=off"):
 *   stream=<visibility>[:<privateAfterDays>]
 *   privateAfterDays: a public recording goes private this many days after its broadcast start.
 * Overrides (JSON file ARCHIVE_OVERRIDES_FILE): { "<filename>": { "visibility"?, "privateAfterDays"? } }
 * Override fields win over the stream rule. Default: public, never goes private.
 *
 * The broadcast start is read from the filename (YYYY-MM-DD_HH-MM-SS_<stream>.mp3) and taken as UTC.
 * Clock, file access and the S3 client are injected, so tests run without disk or network.
 */

import fs from 'node:fs';
import path from 'node:path';

export const VISIBILITIES = ['public', 'private', 'off'];
export const PUBLIC_PREFIX = 'archive/public/';
export const PRIVATE_PREFIX = 'archive/private/';
const DAY_MS = 24 * 60 * 60 * 1000;

const FILENAME = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_(.+)\.mp3$/;

/** Stream name from an archive filename, or null when the name does not match the pattern. */
export function streamOfArchive(filename) {
  const match = FILENAME.exec(filename);
  return match ? match[7] : null;
}

/** Broadcast start (Date, UTC) from an archive filename, or null. */
export function broadcastStartOf(filename) {
  const m = FILENAME.exec(filename);
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

/**
 * Parses ARCHIVE_VISIBILITY into { stream: { visibility, privateAfterDays } }.
 * Unknown visibilities and bad day counts are dropped.
 */
export function parseVisibilityRules(text) {
  const rules = {};
  for (const part of String(text || '').split(',')) {
    const [stream, spec] = part.split('=').map((s) => s?.trim());
    if (!stream || !spec) continue;
    const [visibility, days] = spec.split(':').map((s) => s?.trim());
    if (!VISIBILITIES.includes(visibility)) continue;
    const privateAfterDays = days ? Number(days) : 0;
    if (!Number.isInteger(privateAfterDays) || privateAfterDays < 0) continue;
    rules[stream] = { visibility, privateAfterDays };
  }
  return rules;
}

/**
 * Visibility of one recording at time `now` (ms). `overrides` and `rules` are as
 * described at the top of this file.
 */
export function resolveVisibility(filename, { rules = {}, overrides = {}, now = Date.now() } = {}) {
  const stream = streamOfArchive(filename);
  const rule = stream && Object.hasOwn(rules, stream) ? rules[stream] : null;
  const override = Object.hasOwn(overrides, filename) ? overrides[filename] : {};

  const visibility = VISIBILITIES.includes(override.visibility)
    ? override.visibility
    : (rule?.visibility ?? 'public');
  const days = Number.isInteger(override.privateAfterDays)
    ? override.privateAfterDays
    : (rule?.privateAfterDays ?? 0);

  if (visibility === 'public' && days > 0) {
    const start = broadcastStartOf(filename);
    if (start && now >= start.getTime() + days * DAY_MS) return 'private';
  }
  return visibility;
}

/** S3 key of an archive file for the given visibility. Null when no public copy should exist. */
export function keyFor(filename, visibility) {
  if (visibility === 'public') return PUBLIC_PREFIX + filename;
  if (visibility === 'private') return PRIVATE_PREFIX + filename;
  return null;
}

/**
 * Creates a sync pass. runOnce() copies settled files to S3 and removes the
 * public copy of files that are no longer public. Local files are never touched.
 */
export function createArchiveSync({
  dir,
  s3,
  rules = {},
  overrides = {},
  settleMs = 10 * 60 * 1000,
  listFiles = (d) => fs.readdirSync(d),
  statFile = (p) => fs.statSync(p),
  readFile = (p) => fs.readFileSync(p),
  now = () => Date.now(),
  log = () => {},
}) {
  async function copyIfMissing(key, full, size) {
    const existing = await s3.headObject(key);
    if (existing && existing.size === size) return false;
    const body = readFile(full);
    await s3.putObject(key, body, { contentType: 'audio/mpeg' });
    const head = await s3.headObject(key);
    if (!head || head.size !== body.length) throw new Error('size mismatch after upload');
    return true;
  }

  async function runOnce() {
    const result = { uploaded: [], hidden: [], skipped: 0, failed: 0 };
    let names = [];
    try {
      names = listFiles(dir).filter((n) => n.endsWith('.mp3'));
    } catch {
      return result; // archive dir missing: nothing to do
    }
    const t = now();
    for (const filename of names) {
      const full = path.join(dir, filename);
      try {
        const stat = statFile(full);
        if (t - stat.mtimeMs < settleMs) { result.skipped += 1; continue; } // still being written
        const visibility = resolveVisibility(filename, { rules, overrides, now: t });
        const pubKey = keyFor(filename, 'public');
        const privKey = keyFor(filename, 'private');

        if (visibility === 'public') {
          if (await copyIfMissing(pubKey, full, stat.size)) result.uploaded.push(pubKey);
          else result.skipped += 1;
          continue;
        }
        // private or off: the public copy must go; a private copy is kept when private.
        if (visibility === 'private') {
          if (await copyIfMissing(privKey, full, stat.size)) result.uploaded.push(privKey);
        }
        if (await s3.headObject(pubKey)) {
          await s3.deleteObject(pubKey);
          result.hidden.push(pubKey);
          log(`[archive-sync] hidden ${visibility} ${filename}`);
        }
      } catch (err) {
        result.failed += 1;
        log(`[archive-sync] failed ${filename}: ${err.message}`);
      }
    }
    return result;
  }

  return { runOnce };
}
