import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { openStore } from '../lib/store.js';
import { createToken } from '../lib/tokens.js';
import { hostAllowed, validateSubmit, parseBlockWindows, inBlockWindow, liveSessionActive } from '../lib/stt-policy.js';
import { createAuditorProvider } from '../lib/stt-providers.js';
import { createSttService } from '../lib/stt-service.js';
import { createSttRouter } from '../lib/stt-routes.js';
import { buildSttRegistrationPayload } from '../lib/stt-discovery.js';
import { createTokenVerifier } from '../lib/tunnus-token.js';

const HOSTS = 's3.example.org,*.amazonaws.com';
const body = (extra = {}) => ({ source_url: 'https://s3.example.org/a.wav?sig=SECRET', language: 'fi', ...extra });

test('hostAllowed matches exact names and wildcards', () => {
  assert.equal(hostAllowed('s3.example.org', HOSTS), true);
  assert.equal(hostAllowed('b.s3.amazonaws.com', HOSTS), true);
  assert.equal(hostAllowed('evil.org', HOSTS), false);
  assert.equal(hostAllowed('s3.example.org.evil.org', HOSTS), false);
  assert.equal(hostAllowed('x', ''), false);
});

test('validateSubmit keeps only allowed fields and checks the rules', () => {
  const ok = validateSubmit({ ...body({ chunk_seconds: '60' }), source_path: '/etc/passwd', evil: 1 }, { hosts: HOSTS });
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(ok.fields).sort(), ['chunk_seconds', 'language', 'source_url']);
  assert.equal(validateSubmit(body({ source_url: 'ftp://s3.example.org/x' }), { hosts: HOSTS }).ok, false);
  assert.equal(validateSubmit(body({ source_url: 'https://u:p@s3.example.org/x' }), { hosts: HOSTS }).ok, false);
  assert.equal(validateSubmit(body({ source_url: 'https://evil.org/x' }), { hosts: HOSTS }).code, 'STT_HOST_NOT_ALLOWED');
  assert.equal(validateSubmit(body({ chunk_seconds: 2 }), { hosts: HOSTS }).ok, false);
  assert.equal(validateSubmit(body({ client_ref: 'x'.repeat(201) }), { hosts: HOSTS }).ok, false);
  assert.equal(validateSubmit({}, { hosts: HOSTS }).ok, false);
  assert.equal(validateSubmit(body(), { hosts: '' }).ok, false);
});

test('block windows are read in the given time zone', () => {
  const w = parseBlockWindows('sun 09:00-13:00, junk, wed 17:00-20:00');
  assert.equal(w.length, 2);
  // 2026-11-29 is a Sunday; 08:30 UTC = 10:30 in Helsinki (UTC+2)
  assert.equal(inBlockWindow(w, new Date('2026-11-29T08:30:00Z')), true);
  assert.equal(inBlockWindow(w, new Date('2026-11-29T12:00:00Z')), false);
  assert.equal(inBlockWindow(w, new Date('2026-11-30T08:30:00Z')), false);
});

test('liveSessionActive', () => {
  assert.equal(liveSessionActive([]), false);
  assert.equal(liveSessionActive({ sessions: [{ status: 'running' }] }), true);
  assert.equal(liveSessionActive([{ status: 'stopped' }]), false);
});

/** A fake auditor behind a fetch function. */
function fakeAuditor({ healthy = true, live = [], jobs = new Map() } = {}) {
  const calls = [];
  const state = { healthy, live, jobs, calls };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (!state.healthy) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    if (u.pathname === '/health') return json(200, { ok: true });
    if (u.pathname === '/v1/live') return json(200, state.live);
    if (u.pathname === '/v1/jobs' && method === 'POST') {
      const id = `p${state.jobs.size + 1}`;
      state.jobs.set(id, { status: 'queued', form: Object.fromEntries(init.body.entries()) });
      return json(202, { id, status: 'queued' });
    }
    const m = /^\/v1\/jobs\/([^/]+)(\/result)?$/.exec(u.pathname);
    const job = m && state.jobs.get(m[1]);
    if (!job) return json(404, { detail: 'not found' });
    if (method === 'DELETE') { state.jobs.delete(m[1]); return json(200, {}); }
    if (m[2]) {
      if (job.status !== 'completed') return json(409, { detail: 'not done' });
      return new Response('WEBVTT\n\nhello', { status: 200, headers: { 'content-type': 'text/vtt' } });
    }
    return json(200, { id: m[1], status: job.status, phase: job.status, progress: 10, error: job.error ?? null });
  };
  return { fetchImpl, state };
}

function setup({ auditor = fakeAuditor(), now = () => Date.UTC(2026, 10, 30, 10, 0, 0), ...opts } = {}) {
  const store = openStore(':memory:');
  const provider = createAuditorProvider({ name: 'tunnel', kind: 'tunnel', baseUrl: 'http://edge', apiKey: 'K', fetchImpl: auditor.fetchImpl });
  const service = createSttService({ db: store.db, providers: [provider], hosts: HOSTS, now, healthTtlMs: 0, ...opts });
  return { store, service, auditor };
}

test('submit creates a relay job id and forwards only allowed fields as multipart', async () => {
  const { service, auditor } = setup();
  const job = await service.submit('client:a', { ...body(), source_path: '/etc/passwd' });
  assert.match(job.id, /^stt_[0-9a-f]{24}$/);
  assert.equal(job.state, 'queued');
  assert.deepEqual(auditor.state.jobs.get('p1').form, { source_url: 'https://s3.example.org/a.wav?sig=SECRET', language: 'fi' });
});

test('jobs belong to their owner: others get 404', async () => {
  const { service } = setup();
  const job = await service.submit('client:a', body());
  await assert.rejects(service.status('client:b', job.id), { statusCode: 404 });
  await assert.rejects(service.cancel('client:b', job.id), { statusCode: 404 });
  await assert.rejects(service.result('client:b', job.id), { statusCode: 404 });
  assert.equal((await service.status('client:a', job.id)).id, job.id);
});

test('status follows the provider, result is served when completed, cancel deletes', async () => {
  const { service, auditor } = setup();
  const job = await service.submit('o', body());
  await assert.rejects(service.result('o', job.id), { statusCode: 409 });
  auditor.state.jobs.get('p1').status = 'completed';
  assert.equal((await service.status('o', job.id)).state, 'completed');
  const out = await service.result('o', job.id, 'vtt');
  assert.equal(out.body.toString(), 'WEBVTT\n\nhello');
  assert.equal(out.contentType, 'text/vtt');
  const job2 = await service.submit('o', body());
  const c = await service.cancel('o', job2.id);
  assert.equal(c.state, 'cancelled');
  assert.equal(auditor.state.jobs.has('p2'), false);
  await assert.rejects(service.result('o', job.id, 'exe'), { statusCode: 422 });
});

test('provider away: submit answers 503 STT_NO_PROVIDER with Retry-After, status keeps last known state', async () => {
  const { service, auditor } = setup();
  const job = await service.submit('o', body());
  auditor.state.healthy = false;
  const s = await service.status('o', job.id);
  assert.equal(s.state, 'queued');
  assert.equal(s.provider_unreachable, true);
  await assert.rejects(service.submit('o', body()), (e) => e.statusCode === 503 && e.code === 'STT_NO_PROVIDER' && e.retryAfter > 0);
});

test('a live session or a block window refuses with STT_BUSY_LIVE; job count limits answer 429', async () => {
  let a = setup({ auditor: fakeAuditor({ live: [{ status: 'running' }] }) });
  await assert.rejects(a.service.submit('o', body()), { code: 'STT_BUSY_LIVE' });
  a = setup({ blockWindows: parseBlockWindows('mon 11:00-13:00'), now: () => Date.UTC(2026, 10, 30, 10, 0, 0) });
  await assert.rejects(a.service.submit('o', body()), { code: 'STT_BUSY_LIVE' });
  assert.equal((await a.service.state()).blocked, true);
  const b = setup({ maxActivePerOwner: 1, maxActive: 2 });
  await b.service.submit('o1', body());
  await assert.rejects(b.service.submit('o1', body()), { statusCode: 429, code: 'STT_TOO_MANY_JOBS' });
  await b.service.submit('o2', body());
  await assert.rejects(b.service.submit('o3', body()), { code: 'STT_QUEUE_FULL' });
});

test('provider errors never carry the api key or a signed URL', async () => {
  const fetchImpl = async () => new Response('bad Bearer K source_url=https://s3.example.org/a.wav?token=SECRET', { status: 500 });
  const p = createAuditorProvider({ name: 't', baseUrl: 'http://edge', apiKey: 'K', fetchImpl });
  await assert.rejects(p.status('x'), (e) => !/SECRET/.test(e.message) && !/\bK\b/.test(e.message));
});

test('prune removes only old finished rows', async () => {
  let t = Date.UTC(2026, 10, 1);
  const { service, store } = setup({ now: () => t, retentionDays: 1 });
  const j1 = await service.submit('o', body());
  await service.cancel('o', j1.id);
  const j2 = await service.submit('o', body());
  t += 3 * 86400000;
  service.prune();
  const ids = store.db.prepare('SELECT job_id FROM stt_jobs').all().map((r) => r.job_id);
  assert.deepEqual(ids, [j2.id]);
});

// --- HTTP + auth ---------------------------------------------------------------------------

function b64(o) { return Buffer.from(JSON.stringify(o)).toString('base64url'); }

async function http({ verifier, adminToken = 'admin-env' } = {}) {
  const ctx = setup();
  const app = express();
  app.use(createSttRouter({ service: ctx.service, adminToken, db: ctx.store.db, verifier }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, token, payload) => fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  return { ...ctx, call, close: () => { server.close(); ctx.store.close(); } };
}

test('routes: auth by env admin and scoped relay tokens', async () => {
  const h = await http();
  try {
    assert.equal((await h.call('POST', '/api/v1/stt/jobs', null, body())).status, 401);
    const use = createToken(h.store.db, { scopes: ['stt:use'] }, Date.now());
    const read = createToken(h.store.db, { scopes: ['stt:read'] }, Date.now());
    const stream = createToken(h.store.db, { scopes: ['stream:keskus:view'] }, Date.now());
    assert.equal((await h.call('POST', '/api/v1/stt/jobs', stream.token, body())).status, 403);
    assert.equal((await h.call('POST', '/api/v1/stt/jobs', read.token, body())).status, 403);
    const res = await h.call('POST', '/api/v1/stt/jobs', use.token, body());
    assert.equal(res.status, 202);
    const job = await res.json();
    assert.equal(res.headers.get('location'), `/api/v1/stt/jobs/${job.id}`);
    // the same owner may read with either scope; the read-only token is another owner => 404
    assert.equal((await h.call('GET', `/api/v1/stt/jobs/${job.id}`, use.token)).status, 200);
    assert.equal((await h.call('GET', `/api/v1/stt/jobs/${job.id}`, read.token)).status, 404);
    assert.equal((await h.call('GET', '/api/v1/stt/status', read.token)).status, 200);
    assert.equal((await h.call('GET', '/api/v1/stt/jobs/bad', 'admin-env')).status, 404);
    const bad = await h.call('POST', '/api/v1/stt/jobs', use.token, { source_url: 'https://evil.org/x' });
    assert.equal(bad.status, 422);
    assert.equal((await bad.json()).code, 'STT_HOST_NOT_ALLOWED');
  } finally { h.close(); }
});

test('routes: a Tunnus JWT is accepted with the right audience and scope, owner = client id', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const AUD = 'https://relay.example/api/v1/stt';
  const verify = createTokenVerifier({ issuer: 'https://id.example/identity', audience: AUD, fetch: async () => new Response(JSON.stringify({ keys: [jwk] })) });
  const sign = (claims) => {
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' });
    const pay = b64({ iss: 'https://id.example/identity', aud: AUD, sub: 'saarnavideo', client_id: 'saarnavideo', scope: 'stt:use', exp: Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000), ...claims });
    const sig = createSign('RSA-SHA256').update(`${head}.${pay}`).sign(privateKey).toString('base64url');
    return `${head}.${pay}.${sig}`;
  };
  const h = await http({ verifier: verify });
  try {
    const ok = await h.call('POST', '/api/v1/stt/jobs', sign({}), body());
    assert.equal(ok.status, 202);
    const job = await ok.json();
    assert.equal(h.store.db.prepare('SELECT owner FROM stt_jobs WHERE job_id = ?').get(job.id).owner, 'client:saarnavideo');
    assert.equal((await h.call('POST', '/api/v1/stt/jobs', sign({ aud: 'https://other/' }), body())).status, 401);
    assert.equal((await h.call('POST', '/api/v1/stt/jobs', sign({ scope: 'stt:read' }), body())).status, 403);
    assert.equal((await h.call('POST', '/api/v1/stt/jobs', sign({ exp: 1 }), body())).status, 401);
  } finally { h.close(); }
});

test('discovery payload: type stt, oidc auth, state reflects providers', () => {
  const p = buildSttRegistrationPayload({ publicUrl: 'https://relay.example/', resourceUri: '', state: { available: false, blocked: false, providers: [{ name: 'tunnel', healthy: false }] } });
  assert.equal(p.type, 'stt');
  assert.equal(p.endpoint_url, 'https://relay.example/api/v1/stt');
  assert.equal(p.metadata.state, 'unavailable');
  assert.deepEqual(p.auth, { type: 'oidc', resource: 'https://relay.example/api/v1/stt', scope: 'stt:use', grant: 'client_credentials' });
  assert.equal(buildSttRegistrationPayload({ publicUrl: 'https://r', state: { available: true, blocked: true, providers: [] } }).metadata.state, 'busy');
});
