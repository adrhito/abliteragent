# Snapshot notes (run on the VM HOST, not inside the VM)

Snapshot syntax below is from memory of each product's CLI and not verified against current docs; check `--help` first. Replace names in angle brackets.

## When to snapshot

| Name | Take it |
| --- | --- |
| `clean-os` | Fresh Windows, updates applied, nothing else installed |
| `worker-ready` | Node, Tailscale (tagged), worker copied, task registered, auto-login working, verified end to end, **before any real account is signed in** |

Never snapshot after signing in to anything you care about. A snapshot stores whatever was in memory and on disk, including saved sessions and the token file. Treat snapshot files like secrets and keep them off shared or synced folders.

## Create

Hyper-V (elevated PowerShell on the host):

```powershell
Checkpoint-VM -Name <vm> -SnapshotName worker-ready
```

VirtualBox: `VBoxManage snapshot <vm> take worker-ready`

VMware Workstation: `vmrun -T ws snapshot "<path to .vmx>" worker-ready`

## Restore (reset to a known-good state)

Shut the VM down first, restore, start, then check health from the main PC.

```powershell
Stop-VM -Name <vm> -TurnOff
Restore-VMSnapshot -VMName <vm> -Name worker-ready -Confirm:$false
Start-VM -Name <vm>
```

VirtualBox: `VBoxManage controlvm <vm> poweroff` then `VBoxManage snapshot <vm> restore worker-ready` then `VBoxManage startvm <vm> --type headless`

VMware: `vmrun -T ws revertToSnapshot "<vmx>" worker-ready` then `vmrun -T ws start "<vmx>" nogui`

## After every restore

1. Tailscale in the VM may need a minute; confirm the node shows online in the admin console. If the VM was restored to a snapshot older than the node key, the node can show as a duplicate or expired: delete the stale machine entry and log in again with a fresh tagged auth key.
2. The token file is restored to its snapshot value. If the token was rotated since, rotate again (`install-worker.ps1 -RotateToken`) and update the main PC.
3. Saved browser logins from before the restore are gone by design. Sign in again only with throwaway accounts.
4. Run a health request from the main PC before use.

## Routine

- Restore to `worker-ready` after any session that handled untrusted web content or a suspected compromise, and at least weekly.
- Delete snapshots you no longer need (they hold old credentials).
- To discard the VM entirely: delete the VM and its disk files on the host, then delete the node in the Tailscale admin console.
