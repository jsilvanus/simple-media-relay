// The one place that makes and reads archive filenames.
//
// Canonical form:  YYYY-MM-DD_HH-MM-SS_<stream>.mp3   (UTC)
// Older files written by the stream supervisor use the ISO form:
//                  YYYY-MM-DDTHH-MM-SS-mmmZ_<stream>.mp3   (UTC)
// Both are read; only the canonical form is written.
//
// Stream names are lowercase letters, digits, '_' and '-' (see mediamtx.yml paths),
// so the stream part is everything between the timestamp and the final ".mp3".

const PARSE = /^(\d{4})-(\d{2})-(\d{2})[_T](\d{2})-(\d{2})-(\d{2})(?:[-.]\d{3}Z)?_(.+)\.mp3$/;

/** Canonical filename for a stream started at `date` (UTC). */
export function archiveFilename(stream, date = new Date()) {
  const iso = date.toISOString(); // 2026-12-24T14:33:32.576Z
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replace(/:/g, '-')}_${stream}.mp3`;
}

/**
 * Reads an archive filename (either form).
 * Returns { stream, startedAt: Date (UTC), canonical: boolean } or null when the name does not parse.
 */
export function parseArchiveName(filename) {
  if (typeof filename !== 'string' || filename.includes('/') || filename.includes('\\')) return null;
  const m = PARSE.exec(filename);
  if (!m || m[7].length === 0) return null;
  const startedAt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  // Date.UTC rolls over invalid dates (month 13 etc.): require the fields to round-trip.
  if (startedAt.getUTCMonth() !== +m[2] - 1 || startedAt.getUTCDate() !== +m[3]
    || startedAt.getUTCHours() !== +m[4] || startedAt.getUTCMinutes() !== +m[5] || startedAt.getUTCSeconds() !== +m[6]) return null;
  const canonical = !filename.includes('T');
  return { stream: m[7], startedAt, canonical };
}
