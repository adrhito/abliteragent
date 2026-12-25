# Running the remote worker in a disposable VM

Operator guide. The worker (`worker/`, contract in `docs/REMOTE_API.md`) runs inside a virtual machine on a second PC you own. This PC reaches it over a private Tailscale network. The VM is the isolation boundary: the worker runs whatever commands it is sent.

Setup scripts are in `worker/setup/`: `install-worker.ps1`, `start-worker.ps1`, `register-worker-task.ps1`, and `snapshot-notes.md`. Every claim below is marked **verified** (read from the cited page on 2026-12-18) or **unverified** (from memory or not confirmed; check before relying on it).

## 1. Choose the host and hypervisor

The second PC ("host") only needs to run a VM. The GPU is not shared with the VM, so the vision model stays on the main PC; the worker needs only Node and a browser.

| Option | Cost / edition | Notes |
| --- | --- | --- |
| Hyper-V | Built into Windows 11 Pro/Enterprise. **Not installable on Windows 11 Home.** | Verified: <https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/get-started/install-hyper-v> (checked 2026-12-18). Enable: `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All` in an elevated shell, then restart. Needs SLAT and 4 GB+ RAM on the host (verified, same page). Running Hyper-V can stop VirtualBox/VMware VMs from starting reliably (verified, same page). |
| VirtualBox | Base package free and open source (GPLv3). The Extension Pack is free for personal use only, not for a business (verified). | <https://www.virtualbox.org/wiki/Licensing_FAQ> (checked 2026-12-18). You do not need the Extension Pack for this setup (unverified). |
| VMware Workstation Pro | Announced free for personal use; the post gives no license text (partly verified). | <https://blogs.vmware.com/cloud-foundation/2024/05/13/vmware-workstation-pro-now-available-free-for-personal-use/> (checked 2026-12-18). Read the product FAQ for current terms; Broadcom changes this page's links often (unverified). |

Recommendation: Hyper-V if the host is Pro; otherwise VirtualBox. Use a host that is not your main PC and holds nothing sensitive, ideally one you can unplug.

Guest Windows:

- Windows 11 Enterprise evaluation, 90 days, ISO (x64 and Arm64), from <https://www.microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise> (verified 2026-12-18). Expiry is a feature here: the VM is disposable. Rebuild from the ISO when it lapses.
- Microsoft's former "Windows development VM" download page now redirects to the Windows dev environment docs, so a ready-made dev VM image is **unverified**; prefer the evaluation ISO.
- A licensed Windows 11 Pro ISO also works if you own a key (not researched).
- Give the VM 4 vCPU, 8 GB RAM, 80 GB disk, and a NAT network (Hyper-V "Default Switch", VirtualBox NAT). No shared folders, no clipboard sharing, no USB passthrough, no host drive access.

## 2. Create the VM and snapshot it

1. Install Windows in the VM with a local account (for example `worker`). Do not sign in with a Microsoft account you use elsewhere. Apply updates.
2. Take snapshot `clean-os`.
3. Do the rest of this guide, verify it works end to end, then take snapshot `worker-ready` **before any real account is signed in**.
4. Restore routine, snapshot commands and post-restore checks: `worker/setup/snapshot-notes.md`.

## 3. Install Node 24 in the VM

- nodejs.org lists Node 24 as LTS (24.24.0 on 2026-12-18), with the `.msi` installer recommended for system-wide installs (verified): <https://nodejs.org/en/download>. The page shows no Windows commands.
- Alternative: `winget install OpenJS.NodeJS.LTS`. The package ID and whether it still resolves to 24.x are **unverified**; the LTS line moves on, so confirm `node --version` prints `v24.x` (the worker needs `>=24`, see `worker/package.json`). Do not install a newer major by accident.

## 4. Join the VM to Tailscale with a tag, and lock the ACL

Install the Windows client from <https://tailscale.com/download> in the VM (unverified page; the install guides are linked from <https://tailscale.com/kb/1347/installation>, checked 2026-12-18).

CLI facts (verified, <https://tailscale.com/kb/1080/cli>, 2026-12-18): `--unattended` (Windows only) keeps Tailscale running after the user logs out; `--advertise-tags` applies tags and you must be in `tagOwners` to use it; `tailscale down` disconnects the device; `tailscale ip -4` prints its address.
Tag facts (verified, <https://tailscale.com/kb/1068/acl-tags>, 2026-12-18): tags exist by being listed in `tagOwners`; apply them in the admin console (Machines > Edit tags) or with `--advertise-tags=tag:name`.

Steps:

1. In the admin console, edit the policy file (Access Controls) and add the snippet below. Replace the owner with your own login. Remove any default "allow all" rule, otherwise the tag rule means nothing.
2. On this PC (the main PC), apply `tag:assistant-pc` to its machine entry.
3. In the VM, create a reusable-off, short-lived, tagged auth key in the admin console (Settings > Keys) or log in interactively, then:

```powershell
tailscale up --advertise-tags=tag:vm-worker --unattended
tailscale ip -4
```

Note the IP; it is the worker's `WORKER_BIND` and the main app's `remoteWorkerUrl` host (`http://<ip>:8787`). Treat an auth key like a password: do not paste it into chat, tickets or the repo.

ACL snippet (adapted from the documented syntax; the documented page has no port example, so test it, **unverified as written**):

```json
{
  "tagOwners": {
    "tag:assistant-pc": ["you@example.com"],
    "tag:vm-worker":    ["you@example.com"]
  },
  "acls": [
    {
      "action": "accept",
      "src": ["tag:assistant-pc"],
      "dst": ["tag:vm-worker:8787"]
    }
  ]
}
```

Equivalent grants form:

```json
{
  "grants": [
    { "src": ["tag:assistant-pc"], "dst": ["tag:vm-worker"], "ip": ["tcp:8787"] }
  ]
}
```

Tailscale denies traffic that no rule allows, so with only this rule the VM cannot start connections to this PC or your other devices. Replies to allowed connections still flow. Check from the VM that `Test-NetConnection <main-pc-tailscale-ip> -Port 3210` fails. Do not use `tailscale serve` or Funnel for the worker.

## 5. Copy the worker and set it up

1. Copy the `worker\` folder (including `worker\setup\`) into the VM at `C:\Users\<vm-user>\worker`. Use a one-way method you control: a temporary virtual disk or ISO mounted read-only, or the hypervisor's file copy. Do not leave a shared folder attached.
2. In the VM, in a normal (not elevated) PowerShell, from `worker\setup`:

```powershell
.\install-worker.ps1 -WhatIf        # preview
.\install-worker.ps1                # creates dirs, generates the token in the VM
.\start-worker.ps1 -DryRun          # shows bind IP and paths
```

If scripts are blocked, run `powershell -ExecutionPolicy Bypass -File .\install-worker.ps1` instead of changing machine policy.

The token is 64 hex characters from the OS random generator, stored at `%USERPROFILE%\worker-data\secrets\worker.token` with an ACL granting only that user. It is never printed. **Never paste it into chat, commit it, or put it in a file in the repo.** To give it to the main PC, either type/paste it directly into that PC's private, git-ignored config (the `remoteWorkerToken` key, see `docs/REMOTE_API.md`) without going through any chat, or run `.\install-worker.ps1 -RotateToken -CopyTokenToClipboard`, paste it there, then run `Set-Clipboard -Value $null`. Re-running the script without `-RotateToken` keeps the existing token.

`start-worker.ps1` sets `WORKER_TOKEN`, `WORKER_BIND` (the Tailscale IPv4; it refuses `0.0.0.0`), `WORKER_PORT`, `WORKER_ROOT`, `WORKER_LOG_DIR` and `WORKER_BROWSER_PROFILE` for the child process only. `-Disable shell,desktop` passes `WORKER_DISABLE` to turn capabilities off.

## 6. Auto-login, auto-start and an interactive desktop

Desktop control and the visible browser need a logged-in interactive session; a service or a locked-out console will not do.

1. Auto-login: use Sysinternals Autologon (<https://learn.microsoft.com/en-us/sysinternals/downloads/autologon>, not fetched; **unverified**), which stores the password as an LSA secret instead of plaintext, or `netplwiz`. Use a throwaway local VM account whose password is unique. Anyone with access to the VM disk or console can then get the session, which is why the VM holds nothing of yours.
2. Register the logon task (runs as that user, only when logged on, no stored password, no elevation):

```powershell
.\register-worker-task.ps1 -WhatIf
.\register-worker-task.ps1
Start-ScheduledTask -TaskName RemoteWorker
```

Remove it with `.\register-worker-task.ps1 -Remove`. The task waits 20 s after logon; `start-worker.ps1` then waits up to 3 minutes for Tailscale before giving up (the task retries up to 3 times).
3. Keep the VM awake and unlocked, inside the VM (elevated is not needed for the current user's plan on most builds; unverified):

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
```

Also disable the lock screen timeout and screen saver in Settings, and disable VM "pause on host sleep" behaviour. On the host, set power to never sleep while the worker is needed (same advice as the Laptop power section of `docs/OPERATIONS.md`). For Hyper-V, set Automatic Start Action to start the VM if it was running (unverified menu name).

## 7. Firewall limited to the Tailscale interface

Defense in depth in addition to the ACL and the bind address. In the VM, elevated PowerShell. Replace the address with this PC's Tailscale IP (`tailscale ip -4` on this PC). The adapter alias is usually `Tailscale` (unverified; check `Get-NetAdapter`).

```powershell
New-NetFirewallRule -DisplayName 'Worker 8787 from assistant PC only' -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 8787 -InterfaceAlias 'Tailscale' -RemoteAddress <main-pc-tailscale-ip>
```

Windows prompts to allow Node on first listen; choose Cancel for Public networks. Leave the default inbound block in place for everything else. Check that the NAT/LAN address of the VM does not answer on 8787.

## 8. Logs

In the VM, under `%USERPROFILE%\worker-data\logs\`: `worker-supervisor.log` (starts, crashes, restarts), `worker.out.log` / `worker.err.log` (stdout/stderr), and the worker's own JSONL operation log (time, op, argument hash, outcome; `WORKER_LOG_DIR`). The three text logs rotate at 5 MB, keeping 5. Tail: `Get-Content $env:USERPROFILE\worker-data\logs\worker.err.log -Tail 50 -Wait`. Screenshots are under `worker-data\files\screens`. Review the JSONL after any unexpected activity, and copy it off the VM before restoring a snapshot if you need it.

## 9. Rotate the token

1. In the VM: stop the worker (`Stop-ScheduledTask -TaskName RemoteWorker`, then end any leftover `node.exe`), run `.\install-worker.ps1 -RotateToken` (optionally with `-CopyTokenToClipboard`).
2. Update the token in this PC's private config and restart the assistant. Do not paste it in chat.
3. Start the task again and check health. Rotate after every snapshot restore if the token was rotated since, after any suspected exposure, and on a schedule you choose (monthly is reasonable).

## 10. Revoke access instantly

Fastest first:

1. On this PC, remove the VM from reach: delete the `tag:assistant-pc` rule in the policy file (or tag change); the VM becomes unreachable immediately.
2. In the VM: `tailscale down` (verified), or pause/power off the VM from the host.
3. Admin console: Machines > the VM > Delete. Also revoke the auth key if one is still valid.
4. Wipe the token from this PC's config. Then restore the `clean-os` snapshot or delete the VM and its disk.

## 11. What to keep out of the VM

- Your main Google/Microsoft/Apple accounts, SMS/Telegram account data, API keys for the main app, `.env` of this project, Tailscale admin credentials.
- Your password manager (extension or app), browser sync, and saved passwords for real accounts.
- Personal files, photos, documents, SSH keys, cloud-drive clients, and any shared folder to the host.
- Signed-in sessions for anything you could not afford to have used by an agent. Create throwaway accounts for the worker and sign in only to those.

Assume prompt injection through web pages is possible. Everything returned from the worker is untrusted (`docs/REMOTE_API.md`). The worker does not refuse commands; the VM, the ACL, the token, the logs and your spending cap are the limits.

## 12. Payment safety

- Give the worker's browser no real card. Use a virtual or prepaid card issued for this purpose, funded with only the amount you accept losing, with its own spend cap and, if the issuer allows, single-merchant or single-use numbers and instant freeze.
- Keep `src/orders.js` spending guard set below the card cap, and treat both as separate limits.
- Never store the card in a password manager inside the VM, and never type it into a chat. Enter it yourself on the checkout page, or let the checkout use a saved card only in a throwaway merchant account.
- Require your own confirmation for any purchase; watch the issuer's app for charges while the worker is in use, and freeze the card when you finish.
- If the VM is restored or discarded, assume the card details in its browser profile are gone; if a real card was ever entered, cancel it.
