// HTTP routes of the stt capability under /api/v1/stt. Auth: a Tunnus access token (audience =
// STT_RESOURCE_URI, scope stt:use or stt:read), or a relay token with scope stt:use / stt:read, or
// the env admin token. Jobs belong to the caller (client_id of a Tunnus token, token id otherwise).
import express from 'express';
import { bearerToken, tokensEqual } from './auth.js';
import { findTokenByValue, isUsable } from './tokens.js';
import { SttError } from './stt-service.js';

/**
 * @param {{ adminToken?: string, db: object, verifier?: (t: string) => Promise<any>, nowMs?: () => number }} deps
 */
export function requireSttScope(needed, { adminToken = '', db, verifier = null, nowMs = () => Date.now() }) {
  const allows = (scopes) => scopes.includes('admin') || needed.some((s) => scopes.includes(s));
  return async function (req, res, next) {
    const given = bearerToken(req.headers.authorization);
    if (!given) {
      res.set('WWW-Authenticate', 'Bearer');
      res.status(401).json({ error: 'Unauthorized', code: 'STT_UNAUTHORIZED' });
      return;
    }
    if (adminToken && tokensEqual(given, adminToken)) {
      req.sttOwner = 'admin';
      next();
      return;
    }
    const row = findTokenByValue(db, given);
    if (isUsable(row, nowMs())) {
      if (!allows(row.scopes)) {
        res.status(403).json({ error: `Forbidden: token lacks scope ${needed[0]}`, code: 'STT_FORBIDDEN' });
        return;
      }
      req.sttOwner = `token:${row.id}`;
      next();
      return;
    }
    if (verifier && given.split('.').length === 3) {
      const r = await verifier(given);
      if (r.ok) {
        if (!allows(r.scopes)) {
          res.status(403).json({ error: `Forbidden: token lacks scope ${needed[0]}`, code: 'STT_FORBIDDEN' });
          return;
        }
        req.sttOwner = `client:${r.clientId || r.sub}`;
        next();
        return;
      }
    }
    res.set('WWW-Authenticate', 'Bearer');
    res.status(401).json({ error: 'Unauthorized', code: 'STT_UNAUTHORIZED' });
  };
}

/** @param {{ service: object, adminToken?: string, db: object, verifier?: Function, nowMs?: () => number }} o */
export function createSttRouter({ service, adminToken = '', db, verifier = null, nowMs }) {
  const router = express.Router();
  const deps = { adminToken, db, verifier, nowMs };
  const write = requireSttScope(['stt:use'], deps);
  const read = requireSttScope(['stt:use', 'stt:read'], deps);

  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof SttError) {
        if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      console.error('[stt]', err?.name);
      res.status(500).json({ error: 'internal error' });
    }
  };

  router.post('/api/v1/stt/jobs', express.json({ limit: '32kb' }), write, wrap(async (req, res) => {
    const job = await service.submit(req.sttOwner, req.body);
    res.status(202).set('Location', `/api/v1/stt/jobs/${job.id}`).json(job);
  }));
  router.get('/api/v1/stt/jobs/:id', read, wrap(async (req, res) => {
    res.json(await service.status(req.sttOwner, req.params.id));
  }));
  router.get('/api/v1/stt/jobs/:id/result', read, wrap(async (req, res) => {
    const out = await service.result(req.sttOwner, req.params.id, String(req.query.format || 'json'));
    res.type(out.contentType).send(out.body);
  }));
  router.delete('/api/v1/stt/jobs/:id', write, wrap(async (req, res) => {
    res.json(await service.cancel(req.sttOwner, req.params.id));
  }));
  router.get('/api/v1/stt/status', read, wrap(async (_req, res) => {
    const s = await service.state();
    res.json({ available: s.available, blocked: s.blocked, providers: s.providers.map((p) => ({ name: p.name, healthy: p.healthy })) });
  }));
  router.get('/api/v1/stt/capabilities', read, wrap(async (_req, res) => {
    res.json({ formats: ['json', 'vtt', 'srt', 'text', 'youtube'], languages: ['fi', 'en', 'sv'], source: 'url', mode: 'batch' });
  }));
  return router;
}
