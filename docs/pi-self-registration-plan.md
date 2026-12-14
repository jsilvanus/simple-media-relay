# Pi self-registration and Pi system names (plan, 2026-12-14)

## Where it stands
- Simer already accepts Pi self-registration: `POST /api/v1/systems/register` (alias `/api/v1/tunnels/register`),
  bearer token = `TUNNEL_REGISTRATION_TOKEN` or the relay admin token. A Pi sends `id`, `name`, `venue`, `canva` tunnel URL
  and `metadata`, then heartbeats (`POST /api/v1/systems/:id/heartbeat`) inside `SYSTEM_TTL_SECONDS / 3`.
- Nothing in piprogram, pigateway or pigraphics calls it. So PiProgram does not self-register today. The
  `keskuskirkko` system comes from static `PI_SYSTEMS` config in Simer, or from a Tunnus discovery pull.
- Simer builds the media-relay service in Tunnus discovery with one `export_targets` entry per system
  (`piExportTarget`). Canva reads those through `?capability=export_target`.

## Target chain
piprogram / pigraphics --register+heartbeat--> Simer --registers media-relay--> Tunnus discovery --> Canva

## Decisions
1. One Simer system per Pi component. Program: id `<venue>`, `metadata.kind = "program"`. Graphics: id `<venue>-graphics`,
   `metadata.kind = "graphics"`. Both share the same canva tunnel (pigateway's canva listener).
2. Names follow Juha's pattern: `Pi - Program <Venue> (<Org>)` and `Pi - Graphics <Venue> (<Org>)`,
   for example `Pi - Graphics Keskuskirkko (Riihimäen seurakunta)`.
3. Graphics export target uses id `pigraphics-stream`, so Canva's existing PiGraphics branch matches it. Category `graphics`.
4. The static ATEM row in Canva stays, but only as the offline fallback.
5. Pi clients register on start and heartbeat every 60 s (TTL 180 s), with a registration token from their env (`SIMER_REGISTRATION_TOKEN`).
   Pi deploys need Juha's OK in a Pi remote-control thread.

## Bites (each merged on green)
- B1 simple-media-relay: kind + naming + graphics export target (this PR).
- B2 piprogram: self-register client (env `SIMER_REGISTER_URL`, `SIMER_REGISTRATION_TOKEN`, `SIMER_SYSTEM_ID`, `SIMER_VENUE`, `SIMER_ORG`).
- B3 pigraphics: same client, `kind=graphics`.
- B4 pigateway: canva tunnel listener also serves `/api/v1/graphics/canva/push`.
- B5 simple-canva-utility: list both Pi targets from discovery, static ATEM only as fallback. New bundle.
- Handoff (deploy project): Simer `TUNNEL_REGISTRATION_TOKEN` on the VPS, and the Pi env for B2/B3.
