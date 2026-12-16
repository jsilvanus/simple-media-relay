// Registers the stt capability in Tunnus service discovery (type `stt`, id `stt-batch`).
// Re-registering on a timer doubles as the heartbeat; consumers filter with ?fresh=.
import { registerMediaRelayService } from './discovery-client.js';

export function buildSttRegistrationPayload({ publicUrl, resourceUri, state, serviceId = 'stt-batch', venue = 'parish-wide' }) {
  const base = String(publicUrl || '').replace(/\/+$/, '');
  const endpoint = resourceUri || `${base}/api/v1/stt`;
  return {
    id: serviceId,
    name: 'Transcription (batch)',
    type: 'stt',
    venue,
    endpoint_url: endpoint,
    openapi_url: `${base}/api/openapi.json`,
    endpoints: {
      health: `${base}/api/health`,
    },
    capabilities: ['batch', 'source_url', 'fi', 'vtt', 'srt', 'json', 'text'],
    metadata: {
      state: state.available ? (state.blocked ? 'busy' : 'available') : 'unavailable',
      providers: state.providers.map((p) => ({ name: p.name, healthy: p.healthy })),
      updated_at: new Date().toISOString(),
    },
    auth: { type: 'oidc', resource: endpoint, scope: 'stt:use', grant: 'client_credentials' },
    disabled: false,
  };
}

/** Starts the registration loop. Returns { stop, once }. Never throws. */
export function startSttDiscovery({ service, publicUrl, resourceUri, discoveryUrl, clientId, clientSecret, token, intervalMs = 60000, fetchImpl = fetch, log = console.log }) {
  async function once() {
    if (!discoveryUrl) return { ok: false, error: 'discovery not configured' };
    try {
      const payload = buildSttRegistrationPayload({ publicUrl, resourceUri, state: await service.state() });
      await registerMediaRelayService({ discoveryUrl, payload, clientId, clientSecret, token, fetchImpl });
      return { ok: true };
    } catch (err) {
      log(`[stt] discovery registration failed: ${String(err.message).slice(0, 160)}`);
      return { ok: false, error: err.message };
    }
  }
  const timer = setInterval(once, intervalMs);
  timer.unref?.();
  once();
  return { stop: () => clearInterval(timer), once };
}
