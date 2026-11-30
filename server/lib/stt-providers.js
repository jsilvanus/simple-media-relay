// stt providers: where a batch transcription job actually runs. Every provider offers the same
// interface: submit / status / result / cancel / health / liveActive. The `tunnel` and `http` kinds
// both speak the liturgos-auditor /v1/jobs API (over a reverse SSH tunnel or a plain URL); a fleet
// provider can be added later without touching the relay's public contract.
import { redact } from './redact.js';
import { PROVIDER_ROUTES, liveSessionActive } from './stt-policy.js';

export class ProviderError extends Error {
  constructor(message, { status = 502, code = 'STT_PROVIDER_ERROR', retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.statusCode = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const STATES = new Set(['queued', 'running', 'completed', 'failed', 'cancelled']);

/** The relay's view of a provider job status (provider-specific details are dropped). */
export function normalizeStatus(raw) {
  const state = STATES.has(raw?.status) ? raw.status : 'running';
  return {
    state,
    phase: raw?.phase ?? null,
    progress: typeof raw?.progress === 'number' ? raw.progress : null,
    eta_seconds: typeof raw?.eta_seconds === 'number' ? raw.eta_seconds : null,
    duration_seconds: typeof raw?.duration_seconds === 'number' ? raw.duration_seconds : null,
    error: raw?.error ? String(raw.error).slice(0, 300) : null,
    queue: raw?.queue ?? null,
  };
}

/**
 * @param {{ name: string, kind: 'tunnel'|'http', baseUrl: string, apiKey?: string, gpuHost?: boolean,
 *           fetchImpl?: typeof fetch, timeoutMs?: number }} options
 */
export function createAuditorProvider({ name, kind = 'tunnel', baseUrl, apiKey = '', gpuHost = kind === 'tunnel', fetchImpl = fetch, timeoutMs = 15000 }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const secrets = [apiKey];

  async function call(method, path, { body, query, raw = false } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined) url.searchParams.set(k, v);
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let payload;
    if (body) {
      const form = new FormData();
      for (const [k, v] of Object.entries(body)) form.set(k, String(v));
      payload = form;
    }
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new ProviderError(`provider ${name} unreachable: ${redact(String(err?.cause?.code || err?.name || 'error'), secrets)}`, { status: 503, code: 'STT_PROVIDER_UNREACHABLE', retryable: true });
    }
    if (raw) return res;
    const text = await res.text();
    if (!res.ok) {
      const retryable = res.status === 503 || res.status === 429;
      throw new ProviderError(`provider ${name} answered ${res.status}: ${redact(text.slice(0, 200), secrets)}`, {
        status: res.status === 404 ? 404 : res.status === 422 ? 422 : retryable ? 503 : 502,
        code: res.status === 404 ? 'STT_NOT_FOUND' : 'STT_PROVIDER_ERROR',
        retryable,
      });
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new ProviderError(`provider ${name} sent invalid JSON`);
    }
  }

  return {
    name,
    kind,
    gpuHost,
    async submit(fields) {
      const out = await call('POST', PROVIDER_ROUTES.submit(), { body: fields });
      if (typeof out.id !== 'string') throw new ProviderError(`provider ${name} sent no job id`);
      return { providerJobId: out.id };
    },
    async status(providerJobId) {
      return normalizeStatus(await call('GET', PROVIDER_ROUTES.status(providerJobId)));
    },
    /** Returns the provider response untouched so the caller can stream it (content type kept). */
    async result(providerJobId, format) {
      const res = await call('GET', PROVIDER_ROUTES.result(providerJobId), { query: { format }, raw: true });
      if (!res.ok) {
        const text = await res.text();
        throw new ProviderError(`provider ${name} answered ${res.status}: ${redact(text.slice(0, 200), secrets)}`, {
          status: res.status === 404 ? 404 : res.status === 409 ? 409 : 502,
          code: res.status === 409 ? 'STT_NOT_READY' : 'STT_PROVIDER_ERROR',
        });
      }
      return { contentType: res.headers.get('content-type') || 'application/octet-stream', body: Buffer.from(await res.arrayBuffer()) };
    },
    async cancel(providerJobId) {
      try {
        await call('DELETE', PROVIDER_ROUTES.cancel(providerJobId));
      } catch (err) {
        if (err.statusCode !== 404) throw err;
      }
    },
    /** @returns {Promise<{ ok: boolean }>} never throws */
    async health() {
      try {
        await call('GET', PROVIDER_ROUTES.health());
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    /** True when a live session runs on the provider; unknown counts as not active. */
    async liveActive() {
      if (!gpuHost) return false;
      try {
        return liveSessionActive(await call('GET', PROVIDER_ROUTES.live()));
      } catch {
        return false;
      }
    },
  };
}

/** Builds providers from STT_PROVIDERS (comma list of tunnel|http) and env. */
export function providersFromEnv(env = process.env, fetchImpl = fetch) {
  const kinds = String(env.STT_PROVIDERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const kind of kinds) {
    if (kind === 'tunnel' && env.STT_TUNNEL_URL) {
      out.push(createAuditorProvider({ name: 'tunnel', kind: 'tunnel', baseUrl: env.STT_TUNNEL_URL, apiKey: env.STT_TUNNEL_KEY || '', fetchImpl }));
    } else if (kind === 'http' && env.STT_HTTP_URL) {
      out.push(createAuditorProvider({ name: 'http', kind: 'http', baseUrl: env.STT_HTTP_URL, apiKey: env.STT_HTTP_KEY || '', fetchImpl }));
    }
  }
  return out;
}
