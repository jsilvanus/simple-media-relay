# Plan: a discoverable transcription capability, provided through the relay

Status: BUILT 2026-11-30 (R1-R5: `server/lib/stt-*.js`, `tunnus-token.js`, tests in `server/test/stt.test.js`; never run against a real auditor, tunnel or Tunnus). T5 (tunnel spike) and T6 (first real job) are still to do, by a human. This document keeps the design. Requested by Juha: the relay is becoming the tunnel guardian, so the transcription tunnel belongs here. The point is a **transcription capability that is discoverable through Tunnus**, usable by whoever needs it later, however it is provided. First consumers are the VPS media projects (Sissi, Saarnavideo), **batch only**. Tunnus-side needs are in `jsilvanus/tunnus` `docs/stt-capability-plan.md`.

Legend: **[V]** verified in code, **[U]** unverified (needs a test on real machines), **[D]** decision proposed by this plan.

Church-specific facts (machine names, addresses, keys, operator-PC settings) stay in the private deployment repository. Here "the GPU host" is the machine that runs the speech-to-text service (liturgos-auditor `auditor-stt`) and "the VPS" is the relay host.

## 0. Principle: capability, not tunnel

Consumers know only two things: **(a)** a Tunnus catalog entry of type `stt` (URL, capabilities, how to authenticate) and **(b)** one stable HTTP contract (`/api/v1/stt/*`, section 3). They never know whether the work runs on the GPU host through a tunnel, on an fffleet worker, or on a Hetzner burst machine. The relay is the single front: it registers the capability in Tunnus, verifies Tunnus tokens, and hands each job to a **provider** (section 2). Swapping or adding a provider is relay configuration, not a consumer change.

## 1. Goal and non-goals

Goal: any parish service (today on the VPS, later anywhere a Tunnus token works) can discover and use batch transcription. The first provider is the GPU host, which sits behind a NAT and is not always on; it works without the VPS doing any compute and without the speech-to-text service ever being published.

Non-goals:
- **Live captions.** They stay on the church LAN (the service pulls the stream from the Pi's MediaMTX itself; its two live sessions are used by them). The relay never forwards `/v1/live`.
- Forwarding other GPU-host services (ollama has no auth, never forward it). Translate and detect workers go through the fffleet orchestrator.
- A durable job queue on the VPS (see 5, option B).

## 2. Where this fits in the relay [V]

`server/lib/tunnel-proxy.js` already proxies Canva, PiControl and PiControl MCP into reverse SSH tunnels from the church Pi (`*_TUNNEL_URL`, `normalizeTunnelUrl`, `GET /api/v1/tunnels/status`). The relay already self-registers in Tunnus discovery as `media-relay` and pulls the catalog (`server/lib/discovery-client.js`, `@tunnus/discovery`). Scoped bearer tokens exist (`server/lib/tokens.js`). The store is SQLite or Postgres.

```
consumer ──(1) catalog: type=stt──► Tunnus ◄──(registers, heartbeat)── relay
consumer ──(2) token (client credentials, scope stt:use, aud = relay stt resource)──► Tunnus
consumer ──(3) /api/v1/stt/jobs, Bearer ──► relay ── verify JWT (JWKS), allow-list, ownership, limits
                                              └─► provider: tunnel │ fffleet │ http (later)
```

### 2.1 Providers [D]

A provider is a small adapter with four calls (`submit`, `status`, `result`, `cancel`) plus `health()` and static `capabilities`:

| Provider | Runs on | First use |
|---|---|---|
| `tunnel` | the GPU host's auditor-stt through a reverse SSH forward (section 6) | phase 1 |
| `fffleet` | an fffleet worker with a transcription executor (orchestrator on the Pi, or a Hetzner burst fleet) | later |
| `http` | any reachable auditor-stt instance (for example a burst machine) | later |

Config is a list `STT_PROVIDERS` (JSON: id, kind, url, priority, per-provider rules). Selection for a new job: healthy providers in priority order, minus those refusing by their own rules. **Live priority applies only to a provider that shares hardware with live captions** (the GPU host); a burst provider is never blocked by it. The relay issues its own opaque job id and stores `(job_id, owner, provider, provider_job_id)` in `stt_jobs`, so a job is always polled on the provider that took it and the consumer never sees a provider id. Result formats (`json|vtt|srt|text|youtube`) are the auditor's and are part of the contract; other providers must produce them.

## 3. Relay API (the stable contract) [D]

All under `/api/v1/stt`, Bearer = Tunnus access token (section 4).

| Route | Scope | Notes |
|---|---|---|
| `POST /jobs` | `stt:use` | JSON or multipart. Prefer `source_url` (presigned object-store URL): audio goes object store to provider, not through the relay or tunnel. The relay checks the URL host against `STT_SOURCE_URL_HOSTS`, caps the body (`STT_MAX_BODY_MB`), and returns `202 { id, provider? }` (provider shown only to admins) |
| `GET /jobs/{id}` | `stt:use`, owner | |
| `GET /jobs/{id}/result?format=` | `stt:use`, owner | |
| `DELETE /jobs/{id}` | `stt:use`, owner | cancel or delete |
| `GET /status` | `stt:read` (or any `stt:*`) | `{ accepting, providers: [{ id, state, liveActive?, reason? }] }`, cached a few seconds |
| `GET /capabilities` | none (also in the catalog entry) | languages, formats, `source_url`, `upload`, max sizes |

Anything else under `/api/v1/stt` is 404: **no** `/v1/live*`, `/inference`, `/model`, `/v1/audio/transcriptions` ever reach a provider.

Rules the relay enforces:
1. **Ownership.** The owner is the token's `client_id` (service) or `sub` (person). `GET`/`DELETE` of someone else's job is 404.
2. **Limits.** `STT_MAX_ACTIVE_JOBS` in total (default 1 per provider) and per owner; more answers `429` + `Retry-After`.
3. **Live priority** (GPU-host provider only): if `GET /v1/live` shows an active session, or a configured window `STT_BLOCK_WINDOWS` (for example Sundays 09:00 to 13:00 `Europe/Helsinki`) applies, that provider refuses; if no other provider is healthy the answer is `503 { code: "STT_BUSY_LIVE" }` + `Retry-After`. Running jobs are not killed [U: whether the service's own concurrency can starve live segments on the shared 4 GB GPU].
4. **Honest errors.** Provider down: `503 { code: "STT_NO_PROVIDER" }` + `Retry-After` (connect timeout 3 s), never a hang.
5. **No secrets in logs.** `source_url` query strings, provider keys and tokens go through `redact()` [V: `server/lib/redact.js`]. Provider keys (for example the edge key of the tunnel provider) never leave the relay.

Metrics: per provider up/down, jobs submitted/active/refused by reason, probe age; `GET /api/v1/tunnels/status` lists the `tunnel` provider with the other tunnels.

## 4. Discovery and auth through Tunnus [D]

**Discovery.** The relay registers one catalog entry (it already registers `media-relay`, so it already owns a client with `allow_discovery_registration`):

```json
{ "id": "stt-batch", "type": "stt", "venue": "parish-wide",
  "endpoint_url": "https://<relay-internal-or-public>/api/v1/stt",
  "auth": { "type": "oidc", "resource": "<relay stt resource URI>", "scope": "stt:use", "grant": "client_credentials" },
  "capabilities": ["batch", "source_url", "fi", "vtt", "srt"],
  "metadata": { "formats": ["json","vtt","srt","text","youtube"], "live": false } }
```

Capabilities follow what the healthy providers can do (a GPU burst provider could add a larger model). When no provider is healthy the relay keeps heartbeating but sets `metadata.state = "unavailable"` (consumers should read it; the answer on submit is the same 503). A consumer does `fetchDiscoveryCatalog({ type: 'stt' })`, takes `endpoint_url` and `auth`, and needs nothing else.

**Tokens.** The relay verifies RS256 access tokens from the Tunnus issuer against its JWKS: `aud` = the stt resource URI, scope `stt:use`/`stt:read`, not expired, ownership by `client_id` or `sub`. Services use the **client credentials grant** (no user), short-lived (about 10 minutes) and cached by the consumer; people (operators, the CLI) use the normal authorization-code flow and a group check. The relay's own scoped tokens stay only as a break-glass `admin` path.

What Tunnus needs for this is in its own plan: a `client_credentials` grant for registered service clients, `allowed_resources` and `allowed_scopes` per client, the stt resource accepted by `getResourceServerInfo`, the `stt` service type and the `auth` shape above, and a token-verification helper shared by relay and consumers.

## 5. Availability

The GPU host may be off, asleep or have its container runtime stopped. The relay probes it through the tunnel every 15 s and uses a 3 s connect timeout.

- **Option A (first version) [D]:** no hold. Submits fail fast with `503 + Retry-After`; each consumer keeps its own queue (Saarnavideo's TRANSCRIBE job stays QUEUED and retries; Sissi likewise). The VPS stores nothing it would have to expire.
- **Option B:** the relay holds accepted submits (request JSON only, no audio, `STT_HOLD_MAX`, `STT_HOLD_TTL`) and forwards when a provider is up. Needs a forwarding loop and expiry (presigned URLs expire). Only if a consumer cannot retry.
- A second provider (fffleet or burst) is the real answer to "the laptop is off": the relay then moves new jobs there automatically; no consumer change.

## 6. The tunnel provider [D]

Same family as the existing tunnels: **reverse SSH started from the GPU host**, one key-restricted forward, read by the relay through the Docker bridge.

- **GPU host (private repo and its compose file):** compose profile `tunnel`, off by default: an `edge` proxy (nginx: only `GET /health` and `/v1/jobs*`, requires the edge key, does not pass it on, caps body and concurrency, so the LAN chain and the service's own key setting stay untouched) and an `ssh` sidecar (`-N -R <bridge>:18090:edge:<port>`, `ExitOnForwardFailure`, `ServerAliveInterval 15`, `ServerAliveCountMax 3`, dedicated key, `restart: unless-stopped`).
- **VPS (handoff to the VPS project, riksunsrk infra procedure):** a separate tunnel user with no shell and `authorized_keys` `restrict,port-forwarding,permitlisten="<bridge>:18090",command="/bin/false"`; sshd `Match User` block with `GatewayPorts clientspecified`, `ClientAliveInterval 15`, `ClientAliveCountMax 3` [U: check on the real host]; relay env gets the provider entry. No new proxy container or Traefik route is needed for the internal path.
- WireGuard and hosted tunnels were considered and not chosen (more host change, or a third party in the path of sermon audio). Because the tunnel is only a provider URL, it can be replaced later without touching the contract.

## 7. Security summary

1. The service is never public: only a key-restricted forward leads to it.
2. Allow-lists in a row: relay routes, the edge proxy, the service's `AUDITOR_STT_SOURCE_URL_HOSTS`.
3. Tunnus tokens with audience and scope, per-client ownership, limits, no secrets in logs.
4. Sermon audio and transcripts can contain personal data: it stays on church equipment or church-controlled burst machines. The relay stores job ids and metadata only, never audio or transcript text.

## 8. Tasks

Phase process as in `media-relay-phases.md` (one branch per task, section 0 there). Tunnus tasks are in the Tunnus plan; **R-tasks need T-tasks only from R3 on**.

- **R1 [H+] provider core:** `server/lib/stt-providers.js` (pure: selection, rules, path allow-list, host check, window check) and the `tunnel` adapter with injected `fetch`. Tests: allow/deny paths (`/v1/live`, `/model`, traversal), selection with several providers, window parsing, redaction.
- **R2 [H+] jobs and ownership:** migration `stt_jobs`, the routes of section 3 with limits, `Retry-After`, live priority, status probe. Tests against a fake provider; no real network.
- **R3 [S] Tunnus auth:** JWT verification (JWKS, audience, scope, caching, clock skew), `client_id`/`sub` owner. Needs Tunnus tasks T1 and T2; until then the relay's own tokens with scope `stt:use` stand in (`isValidScope` extended).
- **R4 [H+] discovery registration:** the `stt-batch` entry, capabilities from provider health, `metadata.state`.
- **R5 [S] status, metrics, OpenAPI and CLI.**
- **R6 (human) tunnel spike:** edge + ssh on the GPU host, VPS user and sshd block, `GET /api/v1/stt/status` through it; reconnect after a runtime restart, sleep, cable pull; stale listener case.
- **R7 (human) first real job** from Saarnavideo (or Sissi), then one job with a fake live session active.
- **Later:** `fffleet` and `http` providers.

## 9. Open questions for Juha

1. Option A (no hold, consumers retry) for the first version?
2. Internal Docker address only for the VPS consumers, or also a public path (the catalog URL would then be the public one)?
3. Sunday hours for the live-priority window?
4. May Tunnus get the `client_credentials` grant for service clients (it is the cleanest fit for "whoever uses it later")? Until it exists the relay accepts its own `stt:use` tokens.
5. Which audio may be transcribed this way: sermons only, or also intercessions with names?
6. The VPS handoff (user, sshd block, relay env): shall I write the paste-ready script for "Seurakunnan appit" once R1 to R4 are agreed?
