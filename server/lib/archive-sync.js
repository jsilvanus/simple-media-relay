/**
 * Archive visibility and the copy to the archive bucket.
 *
 * Every finished recording is copied to the archive bucket (S3 key = filename),
 * whatever its visibility. Visibility only decides what the API serves:
 *   'public'  — listed by /api/archive and downloadable at /api/archive/file/<name>
 *   'private' — hidden from every public route (the copy stays in the bucket)
 *   'off'     — the stream is not recorded at all (see archiveWriterOn)
 * Nothing is deleted by this module.
 *
 * Rules (env ARCHIVE_VISIBILITY, e.g. "kirkko=private,talk=public:14,sissi=off"):
 *   stream=<visibility>[:<privateAfterDays>]
 *   privateAfterDays: a public recording goes private this many days after its broadcast start.
 * Overrides (JSON file ARCHIVE_OVERRIDES_FILE): { "<filename>": {
 *     visibility?, privateAfterDays?, publicFrom?, privateFrom? } }
 *   publicFrom / privateFrom are ISO times. Before publicFrom the recording is private;
 *   from privateFrom on it is private.
 * Override fields win over the stream rule. Default: public, never goes private.
 *
 * The broadcast start is read from the filename (YYYY-MM-DD_HH-MM-SS_<stream>.mp3) and taken as UTC.
 * Clock, file access and the S3 client are injected, so tests run without disk or network.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArchiveName } from './archive-name.js';

export const VISIBILITIES = ['public', 'private', 'off'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Stream name from an archive filename (either form), or null when the name does not parse. */
export function streamOfArchive(filename) {
  return parseArchiveName(filename)?.stream ?? null;
}

/** Broadcast start (Date, UTC) from an archive filename, or null. */
export function broadcastStartOf(filename) {
  return parseArchiveName(filename)?.startedAt ?? null;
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
 * Whether the stream's writer should run. Only the stream rule counts: a stream
 * with visibility 'off' is not recorded from its next start on.
 */
export function archiveWriterOn(stream, rules = {}) {
  return !(Object.hasOwn(rules, stream) && rules[stream].visibility === 'off');
}

/** Visibility of one recording at time `now` (ms). */
export function resolveVisibility(filename, { rules = {}, overrides = {}, now = Date.now() } = {}) {
  const stream = streamOfArchive(filename);
  const rule = stream && Object.hasOwn(rules, stream) ? rules[stream] : null;
  const override = Object.hasOwn(overrides, filename) ? overrides[filename] : {};

  // Fail closed: a name we cannot read has no stream rule, so it is private unless an
  // admin override says public explicitly.
  if (stream === null && override.visibility !== 'public') return 'private';

  const visibility = VISIBILITIES.includes(override.visibility)
    ? override.visibility
    : (rule?.visibility ?? 'public');
  if (visibility !== 'public') return visibility;

  const publicFrom = override.publicFrom ? Date.parse(override.publicFrom) : NaN;
  if (Number.isFinite(publicFrom) && now < publicFrom) return 'private';

  const privateFrom = override.privateFrom ? Date.parse(override.privateFrom) : NaN;
  if (Number.isFinite(privateFrom) && now >= privateFrom) return 'private';

  const days = Number.isInteger(override.privateAfterDays)
    ? override.privateAfterDays
    : (rule?.privateAfterDays ?? 0);
  if (days > 0) {
    const start = broadcastStartOf(filename);
    if (start && now >= start.getTime() + days * DAY_MS) return 'private';
  }
  return 'public';
}

const OVERRIDE_FIELDS = ['visibility', 'privateAfterDays', 'publicFrom', 'privateFrom'];

/**
 * Checks an admin patch for one recording. Returns { ok: true, value } with the
 * fields to store (null means remove that field) or { ok: false, error }.
 */
export function validateOverridePatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be an object' };
  const value = {};
  for (const [field, v] of Object.entries(body)) {
    if (!OVERRIDE_FIELDS.includes(field)) return { ok: false, error: `unknown field ${field}` };
    if (v === null) { value[field] = null; continue; }
    if (field === 'visibility') {
      if (!VISIBILITIES.includes(v)) return { ok: false, error: 'visibility must be public, private or off' };
    } else if (field === 'privateAfterDays') {
      if (!Number.isInteger(v) || v < 0) return { ok: false, error: 'privateAfterDays must be a whole number of days, 0 or more' };
    } else if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) {
      return { ok: false, error: `${field} must be an ISO time` };
    }
    value[field] = v;
  }
  return { ok: true, value };
}

/** Applies a validated patch to one recording's override (in place). Empty override is removed. */
export function applyOverridePatch(overrides, filename, value) {
  const next = { ...(overrides[filename] ?? {}) };
  for (const [field, v] of Object.entries(value)) {
    if (v === null) delete next[field];
    else next[field] = v;
  }
  if (Object.keys(next).length === 0) delete overrides[filename];
  else overrides[filename] = next;
  return overrides[filename] ?? null;
}

/**
 * Creates a sync pass. runOnce() copies every settled file to the archive bucket
 * (verified by size) and never deletes anything.
 */
export function createArchiveSync({
  dir,
  s3,
  settleMs = 10 * 60 * 1000,
  listFiles = (d) => fs.readdirSync(d),
  statFile = (p) => fs.statSync(p),
  readFile = (p) => fs.readFileSync(p),
  now = () => Date.now(),
  log = () => {},
}) {
  async function runOnce({ settleMs: settleOverride } = {}) {
    const settle = settleOverride ?? settleMs;
    const result = { uploaded: [], skipped: 0, failed: 0 };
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
        if (t - stat.mtimeMs < settle) { result.skipped += 1; continue; } // still being written
        const existing = await s3.headObject(filename);
        if (existing && existing.size === stat.size) { result.skipped += 1; continue; }
        const body = readFile(full);
        await s3.putObject(filename, body, { contentType: 'audio/mpeg' });
        const head = await s3.headObject(filename);
        if (!head || head.size !== body.length) throw new Error('size mismatch after upload');
        result.uploaded.push(filename);
        log(`[archive-sync] copied ${filename}`);
      } catch (err) {
        result.failed += 1;
        log(`[archive-sync] failed ${filename}: ${err.message}`);
      }
    }
    return result;
  }

  return { runOnce };
}
