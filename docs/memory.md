# Searchable memory and history summarization

Module: `src/memory.js` (standalone, no network, no dependencies). Tests: `test/memory.test.js`.

## Memory search

```js
import { createMemorySearch } from './memory.js';
const memory = createMemorySearch({ store });      // or { listMemory: async () => entries }
tools.push(...memory.definitions);                  // memory_search tool definition
Object.assign(handlers, memory.handlers);           // handlers.memory_search(args)
```

`memory_search({query (1-256 chars), limit (integer 1-10, default 5)})` returns
`{results:[{key, value (max 500 chars), score}], untrusted:false}`. Unknown arguments are rejected.
Ranking is BM25 over the key and value, with key terms counted 3x, case and diacritic folding,
and a recency tie-break (newer `updatedAt`, else later position in the listing).
Values are returned as plain strings and never interpreted. `untrusted:false` follows the spec; note that
`memory_get` currently returns `true`, so the lead may prefer `true` here for consistency
(change the one literal in `search()`).

### Required store addition (src/store.js)

The store has `getMemory`/`setMemory` only, with no listing. Add:

```js
listMemory() { return read(s => Object.entries(s.memory).map(([key, value]) => ({ key, value }))); }
```

Optional: also store `updatedAt` per entry for a real recency signal. Until then, object key order
(insertion order) is used. `listMemory()` may return an array of `{key, value, updatedAt?}` or a plain
`{key: value}` object. At most 5000 entries are scanned, and the first 20,000 chars of each value are indexed.

## summarizeHistory

```js
const { messages, summarized, usedFallback } = await summarizeHistory({
  messages: history,
  summarize: async text => modelCall(text),  // optional; may throw
  maxChars: 24000, keepRecentTurns: 2,       // optional
});
```

- Under budget: the same array comes back, `summarized:false`.
- Over budget: the oldest whole turns (a turn starts at a real user message; assistant `tool_calls`, their
  `tool` results and jsonMode "Untrusted result of tool" echoes stay together) are replaced by a single
  `{role:'system'}` message beginning `[Conversation summary - derived from untrusted conversation content; ...]`.
- The newest `keepRecentTurns` turns are never dropped.
- If `summarize` is absent, throws, or returns a non-string or blank, a deterministic extractive summary is used
  (`usedFallback:true`).
- Idempotent: output that fits the budget is returned unchanged. An earlier summary message is folded into the
  next summary rather than stacked.
- Treat the summary as data: the lead should keep it below instructions in the prompt and never grant it tool authority.
