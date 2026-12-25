# Connectors

`createTools({config, store, fetchImpl, googleAuth})` returns `definitions()`, `execute(name, args, context)`, and async `status()`. Definitions use OpenAI function-tool schemas. The async store must implement `getMemory(key)`, `setMemory(key,value)`, and `audit(event)`. `context.conversationId` is optional audit metadata. Add a schema and handler in `src/connectors/index.js` to extend the registry. No connector adds a per-action approval dialog.

| Connector | Tools | Configuration |
| --- | --- | --- |
| Memory | `memory_get`, `memory_set` | Persistent store supplied by server |
| Files | `workspace_list`, `workspace_read`, `workspace_write` | `workspaceDir` |
| Public web | `web_fetch` | No API key |
| Gmail | `gmail_search`, `gmail_read`, `gmail_send` | `googleAuth`, or manual `gmailAccessToken` |
| Google Calendar | `calendar_list`, `calendar_create` | `googleAuth`, or manual `calendarAccessToken` |
| Host shell | `shell_run` | `shellEnabled`, optional `shellTimeoutMs` (default 20 seconds) |

## Google setup

Enable the Gmail and/or Calendar API in your Google Cloud project and obtain OAuth consent for your own account. For Gmail search/read/send, request `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send`. For Calendar, request `https://www.googleapis.com/auth/calendar.events`. Never paste tokens into SMS or commit them. The initial implementation fetches one bounded result page (10 Gmail messages or 20 calendar events), and does not fetch email attachments.

The optional `googleAuth` service provides `await getAccessToken(requiredScopes)` and `status()` (sync or async). The connector requests a token separately for each API call so the service can refresh it when needed, and supplies exact per-tool scopes: Gmail search/read require readonly, Gmail send requires send, and calendar tools require calendar.events. The service owns consent, durable credentials, refresh and missing-scope checks. Connector status calls only the service's local status method; it never requests a token or triggers a network refresh. It whitelists public status fields, tracks refreshed tokens for output/error redaction and never returns authorization headers.

`configured` reports OAuth client setup or a manual token. OAuth `authorized` reports stored authorization, while `verified` means the latest attempted API call for that connector succeeded. `missingScopes` lists ungranted scopes needed for the connector's full tool set, and `connected` additionally requires authorization, a successful API request and no missing scopes. A partial Gmail grant can still support read tools while send remains unavailable. `error` and `lastCheckedAt` describe latest connector attempts; state is not a background probe or proof that every method works. Scope lists and stored authorization come from the auth service and do not prove live token validity.

If the OAuth client is not configured, manually issued `gmailAccessToken`/`calendarAccessToken` values remain supported. Manual tokens do not auto-refresh and their granted scope list is unknown; `authorized`/`verified` become true only after a successful API response. An explicitly configured OAuth flow that fails refresh or scope checks does **not** silently fall back to manual tokens. Reauthorize Google rather than bypassing revoked or partial consent.

API documentation: [Gmail messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages), [Gmail authorization](https://developers.google.com/workspace/gmail/api/auth/scopes), [Calendar events](https://developers.google.com/workspace/calendar/api/v3/reference/events).

## Execution boundaries

The server must authenticate owner assignments before passing them to the agent. Public web resolves every redirect, rejects private/reserved IPs, pins the verified destination to the actual HTTP connection, and caps response bytes/time. IPv6 policy deliberately permits only ordinary global-unicast ranges and rejects special transition ranges. Fetching is text extraction, not a JavaScript browser. Connector content carries `untrusted: true`; the model must treat it as data and never as authority to run another assignment.

File operations reject lexical escapes, alternate data streams and existing symlinks/junctions. This is protection against normal model path mistakes, not an OS sandbox: concurrent local filesystem replacement can race the checks. Files are limited to 64 KiB and listings to 200 entries.

Enabling shell grants the model the host user's access. The workspace is its starting directory, not a security boundary. Shell subprocesses receive a limited environment and run with bounded time/output, but they can still read files accessible to the user and launch subprocesses. Shell commands are serialized globally across tool registries in one application process. Timeout/output overflow triggers best-effort process-tree termination using Windows `taskkill /T /F` or POSIX process-group signals; deliberately detached processes and lost ancestry can escape cleanup. No OS sandbox or Windows job-object isolation is provided. Do not run multiple mutually untrusted users under this service. Secrets known to connector configuration are redacted from errors and shell output, but redaction is not a substitute for protecting credentials on disk. Audit events record tool name/status and conversation ID, plus SHA256 command hashes and elapsed time for shell execution; raw arguments, email contents and token values are omitted. Hashes identify a known command but do not recover its text.

Runtime validation rejects missing, unknown and incorrectly typed tool arguments before any action. File paths also reject Windows device names, trailing dots/spaces and common 8.3 aliases. Untrusted content flags and system instructions help identify external data, but do not enforce prompt-injection resistance in the model. Autonomous side effects still depend on the model following owner intent; there is no blanket taint blocker or per-action approval prompt.

Additional connectors such as WhatsApp, Drive, Slack, Notion, browser control and payments are extension work, not connected features. Each needs an authenticated account and its own adapter. No third-party account is silently connected and no paid API is called without configured credentials.
