# Plan: batch transcription through the relay (STT tunnel)

Status: DRAFT, 2026-11-30. Planning only; nothing here is built. Requested by Juha: the relay is becoming the tunnel guardian, so the transcription tunnel belongs here. Consumers are the VPS media projects (Sissi, Saarnavideo), **batch only**.

Legend: **[V]** verified in this repo's code, **[U]** unverified (needs a test on real machines), **[D]** decision proposed by this plan.

Church-specific facts (machine names, addresses, keys, operator-PC settings) stay in the private deployment repository. This document uses "the GPU host" for the machine that runs the speech-to-text service (liturgos-auditor `auditor-stt`) and "the VPS" for the relay host.

## 1. Goal and non-goals

Goal: services on the VPS can transcribe recordings on the GPU host, which sits behind a NAT and is not always on, without the VPS doing any compute and without the speech-to-text service ever being published.

Non-goals:
- **Live captions.** They stay on the church LAN (the speech-to-text service pulls the stream from the Pi's MediaMTX itself, and its two live sessions are already used by them). The relay never forwards `/v1/live`.
- Forwarding other GPU-host services (ollama has no auth, never forward it). Translate and detect workers go through the fffleet orchestrator, not through this.
- A durable job queue on the VPS (see 5, option B).

## 2. Where this fits in the relay [V]

`server/lib/tunnel-proxy.js` already proxies Canva, PiControl and PiControl MCP into reverse SSH tunnels from the church Pi (env `*_TUNNEL_URL`, `normalizeTunnelUrl`, status at `GET /api/v1/tunnels/status`, optional Pi system discovery through `@tunnus/discovery`). Scoped bearer tokens exist (`server/lib/tokens.js`: scopes `admin` and `stream:<s>:...`, SHA-256 stored, SQLite/Postgres store). The relay is on `traefik-public` and joins the other apps' Docker network.

**[D] New: a fourth tunnel kind, `stt`**, with one difference: the callers are other VPS apps, so the main entry is the **internal** address `http://<relay>:3000/api/v1/stt/...` over the Docker network. Nothing needs to be public; a public route is optional and off by default.

```
Sissi / Saarnavideo (VPS) ──► relay /api/v1/stt/*  ──► STT_TUNNEL_URL ──► (reverse ssh) ──► GPU host: edge proxy ──► auditor-stt
                               scope + allow-list        docker-bridge        key-restricted        allow-list + key
                               ownership + limits        forward              forward
```

## 3. Relay API [D]

All under `/api/v1/stt`, Bearer token with scope `stt:use` (new scope; `isValidScope` and `scopeAllows` get it; `admin` still allows everything).

| Route | Forwards to | Notes |
|---|---|---|
| `POST /jobs` | `POST /v1/jobs` | JSON or multipart. Prefer `source_url` (presigned object-store URL): the audio then goes object store to GPU host and does not cross the tunnel. The relay checks the URL host against `STT_SOURCE_URL_HOSTS` before forwarding (the service checks its own list too) and caps body size (`STT_MAX_BODY_MB`) |
| `GET /jobs/{id}` | `GET /v1/jobs/{id}` | |
| `GET /jobs/{id}/result` | `GET /v1/jobs/{id}/result` | `format=json|vtt|srt|text|youtube` passed on |
| `DELETE /jobs/{id}` | `DELETE /v1/jobs/{id}` | cancel or delete |
| `GET /status` | `GET /health` + `GET /v1/live` | `{ tunnel: up|down, service: ok|down, liveActive: bool, accepting: bool, reason? }` (cached a few seconds) |

Anything else under `/api/v1/stt` is 404: **no** `/v1/live*`, `/inference`, `/model`, `/v1/audio/transcriptions`. The relay is the allow-list; the GPU host's edge proxy repeats it (section 6).

Rules the relay enforces:
1. **Ownership.** A table `stt_jobs(job_id, token_id, created_at, ...)` records who submitted a job (the service has one shared key, so it cannot tell consumers apart). `GET`/`DELETE` of a job you did not submit is 404. Rows kept `STT_JOB_RETENTION_DAYS`.
2. **Limits.** At most `STT_MAX_ACTIVE_JOBS` (default 1) active jobs in total and `STT_MAX_ACTIVE_PER_TOKEN` per token; more answers `429` with `Retry-After`. Request rate per token.
3. **Live priority.** If `GET /v1/live` on the service shows an active live session, new submits answer `503` `{ code: "STT_LIVE_ACTIVE" }` with `Retry-After`. Optional fixed window `STT_BLOCK_WINDOWS` (for example Sundays 09:00 to 13:00, `Europe/Helsinki`) with the same answer. Running jobs are not killed [U: check whether the service's own job concurrency can starve live segments; the 4 GB GPU is shared].
4. **Honest errors.** Tunnel down: `503 { code: "STT_TUNNEL_DOWN" }` with `Retry-After`, not a hang (connect timeout 3 s, request timeout per route).
5. **No secrets in logs.** Query strings of `source_url` (presigned signatures), the edge key and tokens are run through the existing `redact()` before any log line or error [V: `server/lib/redact.js`].
6. The relay holds the edge key (`STT_TUNNEL_KEY`, env, sent as `Authorization: Bearer` to the GPU host) and never returns it. Consumers only ever hold their own `stt:use` token.

Metrics for `/metrics`: tunnel up (0/1), jobs submitted/active/refused by reason, time since the last successful health probe. `GET /api/v1/tunnels/status` lists `stt` with the others.

## 4. Auth now and later

- **Now:** relay scoped tokens, one per consumer (`sissi`, `saarnavideo`), created with the existing token API and kept in each app's own secrets.
- **Later [D]:** accept Tunnus-issued tokens (JWKS verification, audience and group check) next to the relay's own tokens, once Tunnus can issue tokens to services (it has `authorization_code` and `refresh_token` only today, no `client_credentials`). Not a blocker.

## 5. Availability

The GPU host may be off, asleep or have its container runtime stopped. The relay detects this by a health probe through the tunnel every 15 s and by the 3 s connect timeout.

- **Option A (recommended first) [D]:** no hold. Submits fail fast with `503 + Retry-After`; each consumer keeps its own queue (Saarnavideo's TRANSCRIBE job stays QUEUED and retries; Sissi retries the same way). Simplest, and the VPS stores nothing it would have to expire.
- **Option B:** the relay holds accepted submits (`stt_jobs.state = held`, request JSON only, no audio, `STT_HOLD_MAX`, `STT_HOLD_TTL`) and forwards them when the tunnel is up. Needs a forwarding loop, expiry (presigned URLs expire), and ordering rules. Do it only if a consumer cannot retry by itself.

## 6. The tunnel itself

Same family as the existing ones: **reverse SSH started from the GPU host**, one key-restricted forward, the relay reads it through the Docker bridge. [D]

- **GPU host (private repo and the host's compose file):** a compose profile `tunnel`, off by default, with an `edge` proxy (nginx, allows only `GET /health` and the `/v1/jobs` routes, requires `STT_TUNNEL_KEY`, does not pass it on, caps body and concurrency, so the LAN chain and the service's own key setting are untouched) and an `ssh` sidecar (`-N -R <bridge>:18090:edge:<port>`, `ExitOnForwardFailure`, `ServerAliveInterval 15`, `ServerAliveCountMax 3`, dedicated key, `restart: unless-stopped`).
- **VPS (handoff to the VPS project, riksunsrk infra procedure):** a separate tunnel user with no shell and an `authorized_keys` line `restrict,port-forwarding,permitlisten="<bridge>:18090",command="/bin/false"`; `sshd` `Match User` block with `GatewayPorts clientspecified`, `ClientAliveInterval 15`, `ClientAliveCountMax 3` (so a dropped connection frees the port quickly) [U: needs a check on the real host]; the relay container gets `STT_TUNNEL_URL=http://host.docker.internal:18090` like the other tunnels. No new proxy container and no Traefik route are needed for the internal path.
- WireGuard and hosted tunnels were considered and not chosen (more host change, or a third party in the path of sermon audio). The relay only needs a URL, so the tunnel type can change later without touching the API.
- Optional: the GPU host registers itself in Tunnus discovery like a Pi system, so the relay finds the forward port without env [U].

## 7. Security summary

1. The service is never public: only a key-restricted forward leads to it.
2. Three allow-lists in a row: relay routes, the GPU host's edge, the service's `AUDITOR_STT_SOURCE_URL_HOSTS`.
3. Per-consumer tokens, ownership of jobs, limits, no secrets in logs.
4. Sermon audio and transcripts can contain personal data: it stays on church equipment; TLS is terminated on the VPS for public paths, and the internal path is plain HTTP inside the Docker network and an SSH tunnel after that. The relay stores job ids and metadata only, never audio or transcript text.

## 8. Tasks

Written for the phase process in `media-relay-phases.md` (one branch per task; code style and tests as in its section 0).

- **T1 [H+] `stt` config and proxy core:** `server/lib/stt-proxy.js` (pure: path allow-list, rewrite, host check, window check, `redact` use), `normalizeTunnelUrl` reuse, `STT_*` env in the README table. Tests: allow-list, deny-list (`/v1/live`, `/model`, traversal), host check, window parsing, redaction.
- **T2 [H+] tokens and ownership:** scope `stt:use`, migration for `stt_jobs`, ownership checks. Tests with the in-memory store.
- **T3 [H+] routes and limits:** the five routes, limits, `Retry-After`, live priority, status probe with an injected `fetch`. Tests against a fake service (no real network).
- **T4 [S] status, metrics, OpenAPI and CLI:** `tunnels/status`, `/metrics`, `openapi.json`, `cd cli && npm run generate`.
- **T5 (human) tunnel spike:** edge + ssh sidecar on the GPU host, VPS user and sshd block, `GET /api/v1/stt/status` through it. Check reconnect after a runtime restart, sleep and a cable pull, and the stale-listener case.
- **T6 (human) first real job:** Saarnavideo (or Sissi) with a real recording; then one job while a fake live session is active.

## 9. Open questions for Juha

1. Option A (no hold, consumers retry) for the first version, or do Sissi or Saarnavideo need option B?
2. Live priority: refuse new batch jobs whenever a live session is active, and also in a fixed Sunday window (give the hours)?
3. Should Sissi and Saarnavideo call the relay on the internal Docker address only (recommended), or is a public path also wanted?
4. Is the service's own API key set on the GPU host today? The edge proxy design avoids changing it.
5. Which audio may be transcribed this way (sermons only, or also intercessions with names)?
6. Who creates the VPS user and sshd block: shall the VPS project get a paste-ready script in the style of the Canva tunnel one once T1 to T4 are agreed?
