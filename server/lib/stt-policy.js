// Pure rules of the stt (batch transcription) capability: which fields a submit may carry,
// which source hosts are allowed, and when the GPU host is reserved for live work.
// No I/O, no clock (callers pass the date).

export const SUBMIT_FIELDS = ['source_url', 'language', 'chunk_seconds', 'word_timestamps', 'prompt', 'client_ref', 'duration_seconds'];
export const RESULT_FORMATS = ['json', 'vtt', 'srt', 'text', 'youtube'];

/** Provider routes the relay ever calls. Anything else (live, inference, model switch) is never proxied. */
export const PROVIDER_ROUTES = Object.freeze({
  submit: () => '/v1/jobs',
  status: (id) => `/v1/jobs/${encodeURIComponent(id)}`,
  result: (id) => `/v1/jobs/${encodeURIComponent(id)}/result`,
  cancel: (id) => `/v1/jobs/${encodeURIComponent(id)}`,
  health: () => '/health',
  live: () => '/v1/live',
});

/** True when `host` matches one of the comma-separated patterns (`*` wildcards, case-insensitive). */
export function hostAllowed(host, patterns) {
  const list = (Array.isArray(patterns) ? patterns : String(patterns || '').split(','))
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  return list.some((p) => {
    const re = new RegExp(`^${p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return re.test(h);
  });
}

/**
 * Validates a submit body and returns only the allowed fields.
 * @returns {{ ok: true, fields: object } | { ok: false, status: number, code: string, message: string }}
 */
export function validateSubmit(body, { hosts = '' } = {}) {
  const bad = (message, code = 'STT_INVALID') => ({ ok: false, status: 422, code, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('JSON object expected');
  const fields = {};
  for (const key of SUBMIT_FIELDS) if (body[key] !== undefined && body[key] !== null) fields[key] = body[key];

  if (typeof fields.source_url !== 'string') return bad('source_url is required');
  let url;
  try {
    url = new URL(fields.source_url);
  } catch {
    return bad('source_url is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return bad('source_url must be http(s)');
  if (url.username || url.password) return bad('source_url must not contain credentials');
  if (!hostAllowed(url.hostname, hosts)) return bad('source_url host is not allowed', 'STT_HOST_NOT_ALLOWED');

  if (fields.language !== undefined && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(String(fields.language))) return bad('language is invalid');
  if (fields.chunk_seconds !== undefined) {
    const n = Number(fields.chunk_seconds);
    if (!(n >= 5 && n <= 300)) return bad('chunk_seconds must be between 5 and 300');
    fields.chunk_seconds = n;
  }
  if (fields.duration_seconds !== undefined) {
    const n = Number(fields.duration_seconds);
    if (!(n > 0)) return bad('duration_seconds must be greater than 0');
    fields.duration_seconds = n;
  }
  if (fields.word_timestamps !== undefined && typeof fields.word_timestamps !== 'boolean') return bad('word_timestamps must be a boolean');
  if (fields.prompt !== undefined && (typeof fields.prompt !== 'string' || fields.prompt.length > 2000)) return bad('prompt must be a string of at most 2000 characters');
  if (fields.client_ref !== undefined && (typeof fields.client_ref !== 'string' || fields.client_ref.length > 200)) return bad('client_ref must be a string of at most 200 characters');
  return { ok: true, fields };
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/**
 * Parses `sun 09:00-13:00,wed 17:00-20:00` (day names mon..sun, local time of the window timezone).
 * Invalid entries are ignored.
 */
export function parseBlockWindows(text) {
  const out = [];
  for (const part of String(text || '').split(',')) {
    const m = /^\s*(sun|mon|tue|wed|thu|fri|sat)\s+(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/i.exec(part);
    if (!m) continue;
    const start = Number(m[2]) * 60 + Number(m[3]);
    const end = Number(m[4]) * 60 + Number(m[5]);
    if (start >= end || end > 24 * 60) continue;
    out.push({ day: DAYS.indexOf(m[1].toLowerCase()), start, end });
  }
  return out;
}

/** True when `date` falls in a window, read in `timeZone`. */
export function inBlockWindow(windows, date, timeZone = 'Europe/Helsinki') {
  if (!windows.length) return false;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const day = DAYS.indexOf(String(get('weekday')).toLowerCase().slice(0, 3));
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return windows.some((w) => w.day === day && minutes >= w.start && minutes < w.end);
}

/** True when the provider's `/v1/live` answer lists an active (non-finished) session. */
export function liveSessionActive(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.sessions) ? payload.sessions : [];
  return list.some((s) => !['stopped', 'ended', 'failed', 'finished', 'completed', 'cancelled'].includes(String(s?.status || s?.state || '').toLowerCase()));
}
