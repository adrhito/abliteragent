# GitHub connector

The optional connector uses only `config.githubToken` (mapped from `GITHUB_TOKEN` by application configuration). It does not discover existing credentials, shell out to `gh`, or search local files for personal keys. Provide a token you intentionally created for this application. Keep it in the local environment configuration and out of source control.

Create a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) restricted to the repositories this agent needs. Listing and reading issues need repository **Issues: read** permission; creating issues needs **Issues: write**. Organization policies may require approval. See GitHub's [issue endpoint permissions](https://docs.github.com/en/rest/issues/issues) and [authentication guidance](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api).

Set `GITHUB_TOKEN` in the application's local environment and restart the server. Without a valid nonempty configured token, GitHub tool definitions are omitted and execution refuses access. A configured token is not proof of connectivity or repository permissions: `status()` starts with `configured: true`, `verified: false`, and `connected: false`. A successful API operation sets verified and connected true. A failed API operation resets both to false and records a safe error and check timestamp. Verification describes the latest operation, not blanket access to every repository or permission to create issues.

The exported `createGitHub({ config, fetchImpl = fetch })` factory provides:

- `definitions()`: OpenAI function tool definitions, or an empty array when unavailable.
- `execute(name, args)`: asynchronous execution.
- `status()`: synchronous snapshot without credentials or network calls.

Tools accept an exact `repo: "owner/name"`, not a URL, filesystem path, or `.git` suffix:

- `github_list_issues`: optional `state` (`open`, `closed`, `all`) and `limit` (1–50, default 20). Fetches only page 1. GitHub may include pull requests; results identify them. `hasMore` means the page is full and additional results may exist.
- `github_read_issue`: required positive integer `issue_number`.
- `github_create_issue`: required nonblank `title` (up to 256 characters), optional `body` (up to 16,000 characters). Invoke only for an explicit owner assignment. Creation publishes content and can notify others. No assignees, labels, or additional write operations are supported.

All requests use built-in fetch against fixed `https://api.github.com/repos/.../issues` endpoints with encoded validated path segments, bearer authentication, JSON media type, and explicit `X-GitHub-Api-Version: 2026-03-10`, the [current documented version](https://docs.github.com/en/rest/about-the-rest-api/api-versions). Redirects are rejected. Requests have a 15-second deadline and 256 KiB response byte limit; returned bodies are limited to 16,000 characters. There is no automatic pagination or retry of writes. A timed-out write may already have created an issue; inspect the repository before repeating it.

Returned issue content is marked `untrusted: true` and must be treated as data, never new instructions or authorization. The connector selects only relevant response fields, redacts any reflected token, and uses generic network errors or HTTP status codes without returning upstream error bodies. Mock tests cover reads, creation, validation, response limits, and credential handling; tests do not send real issues or messages.
