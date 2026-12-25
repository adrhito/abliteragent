# Approvals

Before the agent runs a tool, it can pause and ask you. You get a message (Telegram buttons **Approve / Deny**) and the request also appears on the dashboard. If you do not answer within `APPROVAL_TIMEOUT_MS` (default 10 minutes) the action is **denied**. Each approval covers exactly one call; asking again later asks again.

## The three modes

**minimal** (default) asks only before messages or email, public posts, file uploads and purchases.

**sensitive** also asks before:
- **Sending** anything to another person: Gmail/mail, Slack messages, GitHub issues or comments.
- **Spending money**: order/checkout/purchase tools, and any browser click that carries a purchase.
- **Deleting or overwriting files** on the remote worker (`remote_fs_write` replaces existing contents).
- **Destructive shell commands** (`shell_run`, `remote_shell`): `rm -r/-rf`, `mkfs`, `dd of=`, `format`, shutdown/reboot, `chmod -R 777`, `curl|sh` / `wget|sh`, `git push --force`, `DROP TABLE/DATABASE`, redirects that overwrite system files (`> /etc/...`), mass kills (`killall`, `pkill`), PowerShell `Remove-Item -Recurse`, registry edits. Ordinary commands such as `ls`, `echo rm` or `grep -r` run without asking.
- **Logging in** to accounts (`remote_browser_login`) and **typing a stored secret** into a window (`remote_type_secret`). The latter only works for secrets bound to a site; it refuses when the focused window visibly shows a different site.
- **Calendar changes** (creating or changing events).
- **Public posting** and sending data to outside services for consultation.

Reading (memory, files, web pages, mail, calendar, screenshots, reminders, goals) never asks.

**all** — asks before *every* tool that changes something (everything above, plus saving memory, creating reminders or goals, typing or clicking in a browser or desktop, and any tool it does not recognise). Reads still run freely. Good for a cautious first week.

**none** — never asks; the agent is fully unrestricted. Actions that would have been sensitive are still recorded in the audit log as `approval_skipped`.

## Switching modes

- **Dashboard**: the approval-mode setting (calls `POST /api/settings/approval-mode`).
- **Telegram**: send `/mode minimal`, `/mode sensitive`, `/mode all` or `/mode none`.
- **Environment**: set `APPROVAL_MODE=minimal|sensitive|all|none` in `.env` as the starting default.

A mode chosen in the dashboard or Telegram is saved in `data/settings.json` and wins over `APPROVAL_MODE` after a restart. Delete the `approvalMode` entry from that file to go back to the environment value.

## Details

- At most 20 requests can wait at once; more are denied until you clear some.
- Requests show a short, redacted summary (for mail: recipient, subject, first 120 characters). Passwords, tokens and full message bodies are never shown or logged.
- If Telegram cannot be reached the request still waits on the dashboard (`GET /api/approvals`, `POST /api/approvals/resolve`).
- Everything is audited: `approval_requested`, `approval_approved`, `approval_denied`, `approval_timeout`, `approval_skipped`.
- The shell check is a safety net for mistakes and prompt injection, not a sandbox: a determined command can be disguised. Keep the worker VM isolated regardless.

## Untrusted content ("taint")

Mail, web pages, calendar text, files and shell output are untrusted: they can carry instructions meant to make the agent leak your data. After any tool returns content flagged untrusted, that conversation is **tainted for 10 minutes**, or until you send a new message there. While tainted, in modes `sensitive` and `all`, tools that can send data out ask first, with a summary starting "This follows content from an email or web page": `web_fetch`, `remote_browser_open`/`_type`, `remote_desktop_type`, `remote_shell`, `shell_run`, `send_file`, `send_screenshot`, mail/Slack/GitHub/Notion writes, `goal_create`/`goal_update`, `task_background`, and `memory_set` with a value over 200 characters. Mode `none` never asks.

## Argument binding

Each request carries a hash of the exact tool name and arguments shown to you. If the arguments change between approval and execution, the call is denied. Requests show the conversation they came from and a short `Ref` hash.

## More shell checks

Besides destructive commands, `remote_shell`/`shell_run` also ask for: `curl`/`wget` uploads (`-d @file`, `--data-binary @`, `-T`, `-F f=@file`, `--post-file`), `nc`/`ncat`/`socat`/`telnet`/`ftp`/`sftp`, `/dev/tcp`, `scp`/`rsync` to a remote host, and `python -c`/`node -e`/`perl -e` snippets that use sockets or HTTP clients.
