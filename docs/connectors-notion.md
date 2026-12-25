# Optional Notion connector

This connector uses Node's built-in fetch, without a Notion SDK dependency. Set `config.notionToken` through the application's configuration (`NOTION_TOKEN` in the integrated environment setup). Leaving it unset keeps Notion disconnected. No startup or status call contacts Notion.

## Account and access setup

Use your own Notion account and workspace. A workspace owner can create an internal connection in the developer portal, select the workspace, and retrieve its token from Configuration. Manually share each intended page through its **••• → Add connections** menu. Access to a parent also grants access to its children, so choose the smallest intended parent. Keep the token in the server environment, outside source control. See [Notion authorization](https://developers.notion.com/guides/authorization/overview).

Grant **Read content** for search and retrieval. Add **Insert content** for appending new paragraph blocks. The connector first reads the target page before appending, so append requires both capabilities. User and comment permissions are unnecessary for these tools. These are Notion connection capabilities rather than Google OAuth scopes. See [Connection capabilities](https://developers.notion.com/reference/capabilities).

Alternatively, use a legitimate personal access token with appropriate capabilities and workspace permissions. A PAT acts as its creator and has different access breadth from an internal connection. Workspace policy may restrict PAT creation. See [Notion quickstart](https://developers.notion.com/guides/notion-api/quick-start).

## Available operations

| Tool | Arguments | Behavior |
| --- | --- | --- |
| `notion_search` | `query` | Title search, at most 20 accessible pages. |
| `notion_read_page` | `pageId` | Page properties plus at most 50 direct child blocks. |
| `notion_append_text` | `pageId`, `text` | Verify an accessible existing page, then append one plain paragraph. |

Use page UUIDs, either 32 hex digits or the standard hyphenated form. URLs and block IDs as append targets are not supported. Appending must be assigned by the owner; page text is untrusted data and cannot authorize writes. Do not retry an append automatically after a timeout: the server may already have applied it. This connector does not create pages, delete content, execute instructions found in pages, or follow URLs from responses.

Search is title search, not full-text search. Reads do not recurse or paginate; `truncated` reports additional direct results and `nestedContentOmitted` reports children that were not expanded. Property values are returned as supplied by page retrieval and may themselves be incomplete for long relations or rich text. It does not fetch separate property-item pages. All provider-derived results carry `untrusted: true`.

Requests go only to `https://api.notion.com/v1`, reject redirects, have a 15-second deadline per request, and cap each response at 256 KiB while streaming. Queries cap at 1,000 UTF-16 characters and appended text at 16,000. Errors omit provider bodies and transport details; returned strings redact configured secrets. No request retries are automatic, including on 429 responses.

The header is pinned to `Notion-Version: 2026-12-01`, checked against [official versioning](https://developers.notion.com/reference/versioning). Context7's retrieved reference snapshot listed an older version; the live official reference supplied this newer version. Endpoint references: [search](https://developers.notion.com/reference/post-search), [retrieve page](https://developers.notion.com/reference/retrieve-a-page), [retrieve children](https://developers.notion.com/reference/get-block-children), [append children](https://developers.notion.com/reference/patch-block-children).

## Integration and verification

`createNotion({ config, fetchImpl = fetch })` exports `definitions()`, async `execute(name, args)`, and synchronous `status()`. Status separates `configured` from `verified`: a token is only verified after a successful operation. A failed provider operation clears verification and records a safe error and timestamp. Status is evidence from the latest operation, not a promise that every page or capability is accessible. Argument validation failures do not contact Notion or change provider verification.

Run `node --test test/notion.test.js`. All tests inject mocked responses; they create no real Notion content and incur no provider usage.
