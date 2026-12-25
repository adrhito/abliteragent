# Operations

Day-to-day running of the local agent on a Windows laptop.

## Run

| Goal | Command |
| --- | --- |
| Foreground, no restart | `.\scripts\start-local.ps1` |
| Supervised (restarts on crash) | `.\scripts\supervise.ps1` |
| Preview the supervisor plan | `.\scripts\supervise.ps1 -DryRun` |
| Start at logon (per-user task) | `.\scripts\install-startup-task.ps1` (add `-WhatIf` to preview) |
| Remove that task | `.\scripts\uninstall-startup-task.ps1` |
| Health check | `$env:ADMIN_TOKEN = '...'; node scripts/health-check.js` |

The supervisor starts Ollama only if nothing answers on `127.0.0.1:11434`, then runs `node --env-file-if-exists=.env src/server.js`. Crashes restart with a 2 s backoff that doubles to a 60 s cap (reset after 2 minutes of uptime). Five crashes within ten minutes stop the supervisor and write `logs\ALERT.log`; fix the cause, delete that file, and start it again. Ctrl+C stops the server and, only if the supervisor started it, Ollama, by PID. A second supervisor exits immediately because `logs\supervise.pid.log` is locked.

The startup task runs as you, only while you are logged on, with no stored password and no elevation. It changes nothing but the task `AbliteragentSupervisor`. Uninstalling removes only that task and does not stop a running supervisor.

## Logs

All under `logs\` (covered by the `*.log` ignore rule): `supervisor.log` (restarts, crashes), `server.out.log`, `server.err.log`, `ALERT.log`. Each rotates at 5 MB, keeping `.1` to `.5`, checked before every server start. Ollama's own logs are in `.runtime\logs`. Tail one with `Get-Content logs\server.err.log -Tail 50 -Wait`.

## Health check

`node scripts/health-check.js` calls `http://127.0.0.1:<PORT>/healthz` only. If `ADMIN_TOKEN` is set in your shell session it also reads `/api/status`; the script never reads `.env` and never prints the token. Set it for one session with `$env:ADMIN_TOKEN = Read-Host` style entry and clear it after (`Remove-Item Env:ADMIN_TOKEN`). Exit code 1 means: server down, model server unreachable, model not installed, a job in `processing` or `sending` for over 10 minutes, a failed job, or reported worker errors.

## Rotate the admin token

1. Stop the supervisor (Ctrl+C).
2. Run `npm.cmd run setup` or edit `.env` and replace `ADMIN_TOKEN` with a new value of at least 32 characters, no whitespace. Do not paste it into chat, SMS or tickets.
3. Start the supervisor again and sign in to the dashboard with the new token.
4. Remove the old token from any shell history or password-manager entry.

## Back up and restore the data directory

Data lives in `DATA_DIR` (default `data\`), including jobs and any saved Google authorization. Stop the supervisor first so no write is in flight.

```powershell
Copy-Item -Recurse .\data "$env:USERPROFILE\Backups\abliteragent-data-$(Get-Date -Format yyyyMMdd-HHmm)"
```

Restore: stop the supervisor, move the current `data\` aside, copy the backup in as `data\`, start again. Treat backups as secret (they can hold OAuth tokens); keep them off shared or synced folders. `.env` is not in the data dir; back it up separately to a private location.

## Stuck jobs

A job in `processing` or `sending` for more than ten minutes is flagged by the health check.

1. Look at `logs\server.err.log` and `supervisor.log` for a crash around the job's `createdAt`.
2. Confirm the model is up (`ollama ps`) and the daily SMS limit is not exhausted.
3. Do not resend by hand: a job in `sending` may already have reached the carrier, and the reservation prevents a second charge. Check the provider console for the outbound message before taking any action.
4. If the job was `processing` when the server died, restart the supervisor; queued and prepared jobs are picked up on the next webhook or processing pass. Do not edit files under `data\` while the server runs.

## Laptop power and sleep

Sleep stops the server, the model and the tunnel, so no assignments arrive. For a supervised session: plug in AC, and set Settings > System > Power > "When plugged in, put my device to sleep after" to Never (lid close action: Do nothing). Battery saver and GPU power limits slow inference. The logon task starts only after you sign in; a locked screen is fine, a sign-out is not. After resume from sleep, run the health check; the supervisor restarts the server if it crashed, but Ollama may need a moment to reload the model.

## Network exposure

Only the webhook port (default 3211, `WEBHOOK_PORT`) may ever be reachable from outside. Port 3210 (dashboard and `/api/*`) and Ollama's 11434 must stay on loopback.

- Do not add inbound firewall rules for 3210 or 11434, and do not forward them on a router.
- Point a tunnel or reverse proxy at `http://127.0.0.1:3211` only, and expose only the webhook path the SMS provider needs.
- Verify from another device on the network: `3210` and `11434` must time out or refuse. Locally, `Get-NetTCPConnection -State Listen -LocalPort 3210,3211,11434` should show loopback addresses.
- If the tunnel tool offers a dashboard or inspector UI, keep that on loopback too.
