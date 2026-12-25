# sentinel

Dependency-free egress proxy (HTTP + CONNECT) for the sandbox worker. `node proxy.js` listens on `0.0.0.0:3128`, status on `127.0.0.1:3129`.
Env: `SENTINEL_MODE` (log|allowlist|blocklist), `SENTINEL_ALLOW`, `SENTINEL_BLOCK`, `SENTINEL_ALLOW_PRIVATE`, `SENTINEL_ALLOW_PORTS` (log mode allows only 80/443 unless set; comma list or `*`), optional `SENTINEL_LOG_FILE`.
Private/loopback/link-local/metadata targets are always blocked. See `docs/SENTINEL.md`; compose override: `docker/compose.sentinel.yml`.
