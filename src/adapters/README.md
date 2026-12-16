# Adapters

Adapters connect the memory kernel to external chat/transcript sources. The
daemon is source-agnostic: anything that can produce event records can be
plugged in without touching the kernel or the cognition layer.

## Contract

An adapter module lives in this directory and exports `createAdapter(ctx)`:

```js
export function createAdapter(ctx) {
  // ctx.options  — the adapter's entry from config.json ("adapters": [{ "module": "example-jsonl.mjs", ... }])
  // ctx.config   — the whole daemon config
  // ctx.db       — the SQLite database (read-only usage is recommended)
  // ctx.kernel   — MemoryKernel instance
  // ctx.getWatermark(pipeline, scope) / ctx.setWatermark(pipeline, scope, value)
  // ctx.appendEvent(event) — idempotent append; returns { event_id, deduplicated }
  // ctx.log      — console-like logger
  return {
    name: 'my-adapter',
    poll() { /* read new records, call ctx.appendEvent(...), return count or Promise<count> */ },
  };
}
```

`poll()` is called on startup and every `pollIntervalMs` (default 2500 ms).
Keep the watermark per source file (or per cursor) so each record is read once.
`appendEvent` is already idempotent when `platform_msg_id` is supplied.

## Event shape

```json
{
  "ts": 1760000000000,
  "platform": "local",
  "platform_msg_id": "demo-0001",
  "chat_id": "group:demo",
  "chat_type": "group",
  "speaker_id": "owner",
  "speaker_name": "owner",
  "present_agents": ["agent_a", "agent_b"],
  "text": "hello"
}
```

`ts` is milliseconds since epoch. `present_agents` is the list of agents that
were present in the channel; it drives epistemic isolation and who gets linked
to extracted memories.

## Included example

`example-jsonl.mjs` reads `*.jsonl` files from `options.dir` (each line is one
event object as above) and tracks a line-count watermark per file. To try it,
set in `config.json`:

```json
"adapters": [{ "module": "example-jsonl.mjs", "dir": "./examples/chat-export" }]
```

### Excluding wrapper / relay sessions

Some channels relay the same chat inside envelope text (wake labels, context
blocks, assistant meta). Drop those sessions so wrappers never reach the dream
pass: put session-name substrings in the top-level `ignoreSessions` array (or
in an adapter's own `options.ignoreSessions`). The example adapter ignores any
record whose `session` or `chat_id` contains one of those substrings.

