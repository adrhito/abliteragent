# Sentinel: optional egress filter for the sandbox

By default the worker (the Linux sandbox where the assistant browses and runs commands) can reach the whole internet. Sentinel is a small proxy that sits in between, records where the worker connects, and can restrict it.

## Turn it on
Add the override: `COMPOSE_FILE=docker-compose.yml:docker/compose.sentinel.yml` (keep other overrides, separated by `:`; `;` on Windows), then `docker compose up -d --build`. Check it with `docker compose -f docker-compose.yml -f docker/compose.sentinel.yml config -q`.

What changes: `worker_net` becomes an internal network with no route out. The worker's only way to the internet is `sentinel:3128`; the worker gets `HTTP_PROXY`, `HTTPS_PROXY` (both cases) and `WORKER_BROWSER_PROXY` pointing at it. The agent still reaches `worker:8787` and `ollama` as before.

## Modes (`SENTINEL_MODE`)
- `log` (default): allow public hosts on ports 80 and 443 only, record every decision. Other ports (SSH, mail relay, ...) are refused with reason `port-not-allowed` unless listed in `SENTINEL_ALLOW_PORTS` (comma list, or `*` for any). `allowlist` and `blocklist` modes are not port-limited.
- `allowlist`: only hosts in `SENTINEL_ALLOW` may be reached.
- `blocklist`: everything except hosts in `SENTINEL_BLOCK`.

Lists are comma-separated. `example.com` matches exactly that host; `.example.com` or `*.example.com` matches it and all its subdomains.

## Always blocked
Whatever the mode, the proxy refuses private and internal targets: `10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16` (including the cloud metadata address 169.254.169.254), `100.64/10`, `::1`, `fc00::/7`, `fe80::/10`, multicast, and every IPv6 spelling or form that embeds an IPv4 address (`::ffff:a.b.c.d` in any notation, IPv4-compatible `::/96`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo `2001::/32`, zone ids). Addresses are parsed numerically, never matched as text; anything unparseable is refused. Names are resolved by the proxy; if any answer (all of them are checked) is private the request is refused, and the connection goes to the IP that was checked, so a hostname cannot change its answer between check and connect (DNS rebinding). Put a host in `SENTINEL_ALLOW_PRIVATE` (comma list; `*` = all) only if you deliberately want the worker to reach it, for example a NAS.

## What it sees (and does not)
For HTTPS, the proxy only sees `host:port`; the content stays encrypted and is not inspected. For plain HTTP it still logs only host and port. It cannot stop a program that ignores proxy settings from trying, but such a program has no route out of the internal network at all.

## Logs and status
One JSON line per decision on the container log (`docker compose logs sentinel`): time, method, host, port, allow/block, reason. Never URL paths, queries, headers or bodies. A status page is served inside the container at `127.0.0.1:3129/status` (mode, counters, last decisions), for example `docker compose exec sentinel node -e "fetch('http://127.0.0.1:3129/status').then(r=>r.text()).then(console.log)"`.

## Limits
256 connections, 64 concurrent tunnels (extra get 503), 16 KB of headers, 15 s to connect, 2 min idle, 30 min per tunnel.
