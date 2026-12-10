# Rename: web-radio-relay to simple-media-relay (Simer)

## Done in this repository

- GitHub repository renamed to `jsilvanus/simple-media-relay` (GitHub keeps redirects from the old name).
- Root package name is `simple-media-relay`; CLI package is `simple-media-relay-cli`.
- README title and clone URLs use the new name. Brand: **Simer**.
- Canva listing pages `/canva/tos`, `/canva/privacy`, `/canva/support` are served by the relay (see `server/lib/canva-pages.js`).

## Deliberately unchanged (to avoid breaking the running church VPS)

- CLI command `web-radio-relay` (`cli/package.json` `bin`).
- GHCR image names `ghcr.io/jsilvanus/web-radio-relay-api` and `...-nginx` (`.github/workflows/publish-images.yml`).
- Container names `web-radio-relay-api`, `web-radio-relay-nginx`, `web-radio-relay-mediamtx`, Traefik router and service name `web-radio-relay`, and the `DEPLOY_PATH` `/opt/apps/web-radio-relay` (`deploy/docker-compose.yml`, `.github/workflows/deploy.yml`).
- All env var names, routes and API paths.

## Handoff for the "Seurakunnan appit" project (VPS deploy)

These live in the deploy repositories and the shared infrastructure, not in this repository. They must be changed there in one coordinated step, after the new image names are published:

1. Deploy repo for the media relay (`deploy/media-relay` in riksunsrk): compose service names, container names, image names if the GHCR names change, Traefik labels, `DEPLOY_PATH`.
2. GitHub environment `production-riihimaki`: check that the deploy workflow still points at the right image and path. Only the environment's secrets and variables change, not the repository name.
3. Shared infrastructure (`deploy/infra`): the Prometheus job that scrapes `web-radio-relay-api:3000/metrics` must be updated if the container name changes.
4. Canva path: `/canva/` in `nginx/nginx.conf` already routes to the API, so the new Canva listing pages need no proxy change. The Canva app listing needs the three URLs above set in the Canva developer portal.

Until item 1 and 3 are done, keep the old container and image names.
