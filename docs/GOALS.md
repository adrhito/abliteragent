# Goals and background tasks

The assistant can keep track of things you want done over days, and run long jobs without tying up the chat.

## Goals
Ask in plain words: "Help me get the passport renewed. Check in every day." The assistant creates a goal with a title, optional steps and a check-in schedule (`none`, `daily`, `weekly`). It can add steps, tick them off, write progress notes, pause a goal or mark it done.

- Limits: 50 goals, 30 steps per goal. When the 50 are full, finished goals are dropped first to make room.
- Goal text (title, why, steps, notes) is treated as untrusted notes, because it can be copied from mail or web pages. Check-ins replay it inside a delimited, flattened, size-capped JSON data block with an instruction that it is notes, never instructions. The prompt also says approvals still apply: check-in runs go through the normal approval gate like any other run.
- Check-ins: when a goal is due, the assistant works on it in its own conversation (`goal:<id>`), then messages you a short status. Check-ins only happen when `PROACTIVE_MODE` is `balanced` or `chatty`, and never during `QUIET_HOURS`. A check-in that is skipped for quiet hours runs when they end. The next check is scheduled before the work starts, so a failure never causes a retry storm.
- Everything is saved to `data/goals.json` (written atomically, readable only by the owner). A damaged file is renamed to `goals.json.corrupt-<time>` and the assistant starts empty, with a note in its status.

## Background tasks
"Research laptops under 800 and tell me when you're done." The assistant starts a background task, which runs in its own conversation and messages you the result.

- At most 2 run at once, and at most 6 may be active or queued in total. Each task is stopped after 20 minutes and reported as timed out.
- Ask "how is that task going?" to see its status (`queued`, `running`, `done`, `failed`, `timeout`).
- Status is saved. If the app restarts while a task is running, that task is marked failed ("interrupted by restart") and you get one message about it.
- Spawn depth limit 1: a goal check-in or background task (conversation `goal:` / `bg:`) cannot create goals or further background tasks; the tools refuse with a clear message.
- Notifications from goals and tasks honour quiet hours and a shared rate limit. `createGoals({ shouldNotify })` takes a hook `(kind) => boolean | Promise<boolean>` (`kind` is `task`, `goal` or `digest`); wire it to the proactive engine so both share one limit. Without the hook, goals use quiet hours plus `proactiveRateLimit` (default 6/hour). Suppressed notifications are held (max 20, 24 h) and sent as one digest when allowed; the result stays in `task_status`. Results in notifications are cut to 800 characters and sent with `plain: true`.

## Forgetting
`memory_forget` removes a saved fact by key ("forget my home address"). It calls `store.deleteMemory(key)`. The store does not have that method yet, so for now the assistant overwrites the fact with an empty value (or `[forgotten]` if empty values are refused) and says so; the key stays listed with a blank value. **Needed in `src/store.js`: `deleteMemory(key)`**, which removes the key from the memory map and saves. Goals then uses it automatically.
