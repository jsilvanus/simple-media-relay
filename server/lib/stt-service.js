// The stt capability: relay-issued job ids, ownership, limits, provider choice, live priority.
import { randomBytes } from 'node:crypto';
import { validateSubmit, inBlockWindow, RESULT_FORMATS } from './stt-policy.js';
import { ProviderError } from './stt-providers.js';

const ACTIVE = ['queued', 'running'];

export class SttError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    this.name = 'SttError';
    this.statusCode = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/**
 * @param {{ db: object, providers: object[], hosts?: string, maxActive?: number, maxActivePerOwner?: number,
 *           blockWindows?: object[], timeZone?: string, now?: () => number, healthTtlMs?: number, retentionDays?: number }} o
 */
export function createSttService({ db, providers, hosts = '', maxActive = 8, maxActivePerOwner = 4, blockWindows = [], timeZone = 'Europe/Helsinki', now = () => Date.now(), healthTtlMs = 15000, retentionDays = 14 }) {
  const byName = new Map(providers.map((p) => [p.name, p]));
  const health = new Map(); // name -> { at, ok }

  async function isHealthy(p) {
    const hit = health.get(p.name);
    if (hit && now() - hit.at < healthTtlMs) return hit.ok;
    const { ok } = await p.health();
    health.set(p.name, { at: now(), ok });
    return ok;
  }

  function row(owner, jobId) {
    const r = db.prepare('SELECT * FROM stt_jobs WHERE job_id = ?').get(jobId);
    // Another owner's job looks the same as a missing one.
    if (!r || r.owner !== owner) throw new SttError(404, 'STT_NOT_FOUND', 'job not found');
    return r;
  }

  function setState(jobId, state, error = null) {
    const t = now();
    db.prepare('UPDATE stt_jobs SET state = ?, error = ?, updated_at = ?, finished_at = ? WHERE job_id = ?')
      .run(state, error, t, ACTIVE.includes(state) ? null : t, jobId);
  }

  const view = (r, extra = {}) => ({ id: r.job_id, state: r.state, client_ref: r.client_ref ?? null, created_at: new Date(r.created_at).toISOString(), error: r.error ?? null, ...extra });

  function providerFor(r) {
    const p = byName.get(r.provider);
    if (!p) throw new SttError(503, 'STT_NO_PROVIDER', 'the provider of this job is not configured', 60);
    return p;
  }

  function mapProviderError(err) {
    if (err instanceof SttError) return err;
    if (err instanceof ProviderError) return new SttError(err.statusCode === 404 ? 404 : err.statusCode, err.code, err.message, err.retryable ? 30 : undefined);
    return err;
  }

  return {
    providers,
    /** Capability state for discovery and /status. */
    async state() {
      const list = [];
      for (const p of providers) list.push({ name: p.name, kind: p.kind, healthy: await isHealthy(p) });
      const blocked = inBlockWindow(blockWindows, new Date(now()), timeZone);
      const available = list.some((p) => p.healthy);
      return { available, blocked, providers: list };
    },

    async submit(owner, body) {
      const v = validateSubmit(body, { hosts });
      if (!v.ok) throw new SttError(v.status, v.code, v.message);

      const count = (sql, ...a) => db.prepare(sql).get(...a).n;
      if (count(`SELECT COUNT(*) AS n FROM stt_jobs WHERE state IN ('queued','running') AND owner = ?`, owner) >= maxActivePerOwner) {
        throw new SttError(429, 'STT_TOO_MANY_JOBS', 'too many active jobs for this client', 60);
      }
      if (count(`SELECT COUNT(*) AS n FROM stt_jobs WHERE state IN ('queued','running')`) >= maxActive) {
        throw new SttError(429, 'STT_QUEUE_FULL', 'the transcription queue is full', 120);
      }

      const blocked = inBlockWindow(blockWindows, new Date(now()), timeZone);
      let sawLive = false;
      let sawHealthy = false;
      for (const p of providers) {
        if (!(await isHealthy(p))) continue;
        sawHealthy = true;
        if (p.gpuHost && (blocked || (await p.liveActive()))) {
          sawLive = true;
          continue;
        }
        try {
          const { providerJobId } = await p.submit(v.fields);
          const jobId = `stt_${randomBytes(12).toString('hex')}`;
          const t = now();
          db.prepare('INSERT INTO stt_jobs (job_id, owner, provider, provider_job_id, state, client_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(jobId, owner, p.name, providerJobId, 'queued', v.fields.client_ref ?? null, t, t);
          return view(db.prepare('SELECT * FROM stt_jobs WHERE job_id = ?').get(jobId));
        } catch (err) {
          if (err instanceof ProviderError && err.statusCode === 422) throw new SttError(422, 'STT_INVALID', err.message);
          health.set(p.name, { at: now(), ok: false });
        }
      }
      if (sawLive || (sawHealthy && blocked)) throw new SttError(503, 'STT_BUSY_LIVE', 'the transcription host is reserved for live work; try again later', 600);
      throw new SttError(503, 'STT_NO_PROVIDER', 'no transcription provider is available; try again later', 300);
    },

    async status(owner, jobId) {
      const r = row(owner, jobId);
      if (!ACTIVE.includes(r.state)) return view(r);
      try {
        const s = await providerFor(r).status(r.provider_job_id);
        if (s.state !== r.state || s.error !== r.error) setState(jobId, s.state, s.error);
        return view({ ...r, state: s.state, error: s.error }, { phase: s.phase, progress: s.progress, eta_seconds: s.eta_seconds, duration_seconds: s.duration_seconds, queue: s.queue });
      } catch (err) {
        const e = mapProviderError(err);
        if (e.statusCode === 404) {
          setState(jobId, 'failed', 'the provider lost the job');
          return view({ ...r, state: 'failed', error: 'the provider lost the job' });
        }
        // Provider away: answer with the last known state rather than failing the poll.
        if (e.statusCode === 503) return view(r, { provider_unreachable: true });
        throw e;
      }
    },

    async result(owner, jobId, format = 'json') {
      if (!RESULT_FORMATS.includes(format)) throw new SttError(422, 'STT_INVALID', 'unknown format');
      const r = row(owner, jobId);
      if (r.state === 'queued' || r.state === 'running') throw new SttError(409, 'STT_NOT_READY', 'the job is not finished');
      if (r.state !== 'completed') throw new SttError(409, 'STT_NO_RESULT', `the job ${r.state}`);
      try {
        return await providerFor(r).result(r.provider_job_id, format);
      } catch (err) {
        throw mapProviderError(err);
      }
    },

    async cancel(owner, jobId) {
      const r = row(owner, jobId);
      if (ACTIVE.includes(r.state)) {
        try {
          await providerFor(r).cancel(r.provider_job_id);
        } catch (err) {
          throw mapProviderError(err);
        }
        setState(jobId, 'cancelled');
        return view({ ...r, state: 'cancelled' });
      }
      return view(r);
    },

    /** Removes finished rows older than the retention (called on a timer). */
    prune() {
      const cutoff = now() - retentionDays * 86400000;
      db.prepare(`DELETE FROM stt_jobs WHERE state NOT IN ('queued','running') AND COALESCE(finished_at, updated_at) < ?`).run(cutoff);
    },

    metrics() {
      const rows = db.prepare('SELECT state, COUNT(*) AS n FROM stt_jobs GROUP BY state').all();
      return Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
    },
  };
}
