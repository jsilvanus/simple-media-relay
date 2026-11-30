# STT tunnel: VPS handoff

For whoever deploys the relay on the VPS (project "Seurakunnan appit"). Nothing here was run by the thread that wrote it. Addresses, key material and host names stay in the private notes (`jsilvanus/keskuskirkko`) and in sops; this file uses placeholders.

What this sets up: the GPU host (operator PC) opens a reverse SSH tunnel to the VPS. The relay container reaches the auditor through the loop-bound tunnel port. The VPS spends no compute and exposes nothing new to the internet.

## 1. A separate tunnel user

Never reuse the Canva/PiControl tunnel user. Create one user that can only open one listener:

```sh
sudo adduser --system --group --shell /usr/sbin/nologin --home /var/lib/stt-tunnel stt-tunnel
sudo install -d -m 700 -o stt-tunnel -g stt-tunnel /var/lib/stt-tunnel/.ssh
```

`/var/lib/stt-tunnel/.ssh/authorized_keys` (one line, the GPU host's public key; `<BRIDGE_IP>` is the docker bridge gateway address the relay container reaches as `host.docker.internal`, usually `172.17.0.1`):

```
restrict,port-forwarding,permitlisten="<BRIDGE_IP>:18090",command="/bin/false" ssh-ed25519 AAAA... stt-gpu-host
```

## 2. sshd

`/etc/ssh/sshd_config.d/stt-tunnel.conf`:

```
Match User stt-tunnel
    GatewayPorts clientspecified
    AllowTcpForwarding remote
    PermitTTY no
    X11Forwarding no
    ClientAliveInterval 30
    ClientAliveCountMax 3
```

Then `sudo sshd -t && sudo systemctl reload ssh`. Unverified on the real host: whether `permitlisten` with a bridge address works with the installed OpenSSH version; if it does not, listen on `127.0.0.1:18090` and point `STT_TUNNEL_URL` at a socat/host-network hop instead.

## 3. Relay environment (sops)

```
STT_PROVIDERS=tunnel
STT_TUNNEL_URL=http://host.docker.internal:18090
STT_TUNNEL_KEY=<key of the edge proxy on the GPU host>
STT_SOURCE_URL_HOSTS=<S3 host(s) the consumers presign for>
STT_RESOURCE_URI=https://<public relay host>/api/v1/stt
STT_TUNNUS_ISSUER=https://kehitys.riihimaenseurakunta.fi/identity
STT_BLOCK_WINDOWS=sun 09:00-12:00,sun 17:00-20:00,mon 11:45-12:30,mon 18:00-20:00,tue 11:45-12:30,wed 11:45-12:30,thu 11:45-12:30,fri 11:45-12:30,sat 17:00-20:00   # Helsinki time; no new jobs in these windows (Juha, 2026-11-30)
```

The compose file must give the relay container `extra_hosts: ["host.docker.internal:host-gateway"]` (already the case for the Canva tunnel).

## 4. Tunnus

Deploy Tunnus 0.13.0 first and create the consumer clients (see `docs/stt-deploy-handoff.md` in `jsilvanus/tunnus`): grant `client_credentials`, scope `stt:use`, `allowed_resources` = `STT_RESOURCE_URI`.

## 5. Check

```sh
# on the VPS, with the GPU host's tunnel up
curl -s http://<BRIDGE_IP>:18090/health -H "Authorization: Bearer $STT_TUNNEL_KEY"
# through Tunnus and the relay
TOKEN=$(curl -s -u saarnavideo:$SECRET -d grant_type=client_credentials -d resource=$STT_RESOURCE_URI \
  https://kehitys.riihimaenseurakunta.fi/identity/token | jq -r .access_token)
curl -s -H "Authorization: Bearer $TOKEN" $STT_RESOURCE_URI/status
```

`status` answers `available: false` (and discovery shows `unavailable`) whenever the GPU host is off. That is expected; consumers retry.
