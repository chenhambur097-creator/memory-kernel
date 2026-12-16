# memory-kernel

A local-first cognitive memory kernel for multi-agent chat companions.

It keeps an append-only event log, turns it into layered memories (facts,
episodes, relational schemas, L1 "relationship mind" summaries) through a
nightly biphasic consolidation pass, and serves context-aware recall over a
small HTTP API and an MCP server. Agents only see memories they are allowed to
see.

No real conversations, accounts, or local paths ship with this repository.
`eval/sample-timeline.json` is a purely synthetic fixture.

## Features

- **Append-only Layer 0 event log** in SQLite + JSONL, with FTS5 search and
  idempotent ingestion keyed by `platform_msg_id`.
- **Per-agent epistemic isolation**: every memory carries `epistemic_links`
  rows per agent/visibility; retrieval and raw-log lookups enforce the ACL.
- **Affect and salience**: valence/arousal state per agent with exponential
  decay, refractory period, mood-congruent scoring.
- **Context-gated recall**: a zero-cost gate separates low-information chatter
  from retrieval-worthy input, and routes `technical_ops` vs `relational`
  modes differently.
- **Nightly biphasic dream** (`POST /dream`, auto at `dreamHour` local time):
  - NREM: extracts episodes and facts, resolves or opens curiosity gaps.
  - REM: rewrites each agent's L1 summary, distills transferable relational
    schemas, and emits interaction priors.
  - Every successful run emits one structured log line:
    `[dream] {"at":...,"ok":true,"ms":...,"processed":...,"added":{...},"l1":{...}}`.
- **Pluggable adapters**: bring any chat/transcript source (see
  `src/adapters/`). The daemon is source-agnostic.
- **MCP server** exposing `memory_recall`, `inspect_raw_log`, `memory_reanchor`.

## Architecture

```mermaid
flowchart LR
    subgraph WM["Working memory · three channels"]
        A["agent_a · chat session"]
        B["agent_b · chat session"]
        C["agent_c · chat session"]
    end
    subgraph ING["Passive ingestion & dedupe"]
        AD["Adapters / JSONL tail<br/>normalize → event"]
        DEDUP["appendEvent<br/>platform_msg_id idempotency"]
    end
    subgraph KERNEL["Node + SQLite / FTS5 cognition kernel"]
        EV["Layer 0 append-only event log<br/>events/*.jsonl + raw_events_index"]
        FTS["FTS5 tokenizer<br/>CJK 2-gram + entity terms"]
        MEM["facts · episodes · schemas<br/>gaps · priors · L1"]
        ISO["Per-agent epistemic isolation<br/>epistemic_links / present_agents"]
        RECALL["Gated recall + re-anchor<br/>tail injection (cache-safe)"]
        DREAM["Nightly 04:00 biphasic dream<br/>NREM extract + REM abstract"]
    end
    subgraph BAK["Two-tier local backup"]
        T1["Tier 1 · daily incremental<br/>text archive (zip)"]
        T2["Tier 2 · VACUUM INTO snapshot<br/>gzip · rolling 3 copies"]
    end
    A & B & C --> AD --> DEDUP --> EV
    EV --> FTS --> MEM
    MEM --> ISO --> RECALL
    EV --> DREAM --> MEM
    MEM --> T1
    MEM --> T2
```

Memory context is injected at the **tail** of the prompt (after stable
system/tool prefixes), so the provider's KV cache prefix stays intact while
only a small uncached suffix changes per step.

### Source layout

```
src/
  schema.mjs          SQLite schema, migrations, transactions
  kernel.mjs          event append, FTS, 2-hop Hebbian diffusion, RRF retrieval,
                      affect decay, raw-log ACL
  tokenizer.mjs       CJK 2-gram + entity tokenization, temporal routing,
                      low-info gate
  cognition.mjs       recall/reanchor + nightly NREM/REM consolidation
  memory-daemon.mjs   HTTP server, scheduler, optional adapter loader
  mcp-server.mjs      stdio MCP server (3 tools)
  adapters/
    README.md         adapter contract
    example-jsonl.mjs generic JSONL tailing adapter example
eval/
  sample-timeline.json  synthetic fixture (12 events, 5 facts, 3 episodes, 7 checks)
  eval_sample.mjs       offline smoke evaluation (no API key)
  eval_selfplay_batch.mjs  LLM-judged blind prediction evaluation
```

## Requirements

- Node.js **>= 22.5** (uses the built-in `node:sqlite`; Node 24 recommended and
  tested).
- An API key is only needed for the LLM-backed dream/eval paths.

## Quick start

```bash
cp config.example.json config.json
cp .env.example .env          # set DEEPSEEK_API_KEY if you want dreaming
npm start                     # starts http://127.0.0.1:3721
npm run eval                  # offline smoke test, no API key needed
```

`npm start` runs `src/memory-daemon.mjs`; `npm run eval` runs the offline
`eval/eval_sample.mjs` fixture; `npm run eval:selfplay` runs the LLM-judged
evaluation against `data/`. `npm run mcp` starts the stdio MCP server.

Ingest an event (or let an adapter do it):

```bash
curl -s -X POST http://127.0.0.1:3721/ingest \
  -H 'Content-Type: application/json' \
  -d '{"ts":1760000000000,"platform":"local","platform_msg_id":"demo-1",
       "chat_id":"group:demo","chat_type":"group","speaker_id":"owner",
       "speaker_name":"owner","present_agents":["agent_a","agent_b"],
       "text":"我们周六去天文台吧"}'
```

Other endpoints:

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | counts: events, facts, episodes, activeGaps, schemas |
| GET | `/recall?agent=agent_a&q=...` | gated recall + mood line + prompt block |
| GET | `/reanchor?agent=agent_a` | compact re-anchoring packet after context loss |
| GET | `/raw?agent=...&mode=search_slice&q=...` | exact-verbatim raw log lookup |
| POST | `/ingest` | append one event |
| POST | `/dream` | run consolidation now |

Data lives in `data/kernel.sqlite`, `data/events/*.jsonl`, and
`data/compiled_l1/*_core_l1.md`. None of these are committed.

## Configuration

`config.example.json`:

- `agents` — agent ids; L1 export and defaults use these.
- `defaultAgent` — fallback for `/recall`, `/reanchor`, `/raw`.
- `maxL1Bytes` — hard cap for exported L1 files.
- `dreamHour` — local hour for the daily automatic dream (default 4).
- `pollIntervalMs` — adapter polling period.
- `ignoreSessions` — optional list of session-name substrings passed to
  adapters; useful for excluding relay/envelope sessions (see Production
  lessons).
- `adapters` — array of `{ "module": "example-jsonl.mjs", ... }`.

Environment overrides (see `.env.example`): `DEEPSEEK_API_KEY`,
`DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL`, `MEM_DAEMON_PORT`, `MEM_DATA_DIR`,
`MEM_AGENTS`, `MEM_AGENT_ID`, `MEM_DAEMON_URL`, `MEM_SINGLE_CHAR_ENTITIES`,
`MEM_CONFIG`.

## Adapters

Any source can be plugged in from `src/adapters/`. A module exports
`createAdapter(ctx)` and returns `{ name, poll() }`. `ctx` provides config,
database handle, kernel, watermark get/set helpers and `appendEvent`.
See `src/adapters/README.md` for the event shape and a walk-through.

## MCP server

```json
{
  "command": "node",
  "args": ["src/mcp-server.mjs"],
  "env": {
    "MEM_AGENT_ID": "agent_a",
    "MEM_DAEMON_URL": "http://127.0.0.1:3721"
  }
}
```

## Evaluation

```bash
npm run eval            # offline synthetic smoke test (no API key)
DEEPSEEK_API_KEY=... npm run eval:selfplay   # LLM-judged blind prediction eval on data/
```

`eval_sample.mjs` loads `eval/sample-timeline.json` into a temporary database,
seeds the fixture's derived memories, and checks retrieval expectations plus
per-agent isolation of private chats.

## Field telemetry (sanitized)

Aggregate operational numbers from a live three-agent deployment. No message
content, account identifiers, or local paths are included.

| Metric | Result |
|---|---|
| Event index size at measurement | 27,039 events |
| Per-step `cacheRead` after light-window split | 608k → 79.5k tokens (−87%) |
| Steady-state KV-cache hit rate | 98.7% – 99.4% |
| Context-compaction hysteresis | `thresholdRatio 0.14` / `retainRatio 0.02` |
| First unattended 04:00 dream | 17 s wall time; +21 facts, +27 episodes, +1 schema, +3 priors |
| Curiosity decay in that dream | ×0.85 on active gaps; one stale gap suppressed |

## Production lessons

1. **Never use SQLite `rowid` as a resumable cursor.** When the source table's
   primary key is not an `INTEGER PRIMARY KEY`, SQLite may assign random 32-bit
   rowids. A rowid watermark silently stalled ingestion after hitting a value
   near 2^31. Use a timestamp-based watermark with a 5-second overlap window
   and rely on `platform_msg_id` idempotency for the repeated rows.
2. **Isolate relay-shell noise.** When one session carries relayed chat wrapped
   in envelope text (wake labels, context blocks, assistant meta such as
   "replied in group"), exclude that session from raw-log ingestion through a
   single generic `ignoreSessions` field. Parse only the canonical channel so
   wrappers never reach the dream pass.
3. **Two-tier local backup.** Keep lightweight daily incremental text archives
   (zip) for a human-readable, forever-kept transcript history. Keep a separate
   consistent `VACUUM INTO` snapshot of the kernel SQLite database, gzipped and
   rolling the latest 3 copies. Do not embed the database snapshot in the daily
   text zips; the two have different retention and size profiles.
4. **Let the supervisor heal `EADDRINUSE`.** Run the daemon under a watchdog. A
   restart can briefly fail to bind while the old listener drains; retrying a
   few seconds later converges without manual intervention (observed recovery
   in ~6 s).

## Design notes

- Memories are written by the dream pass, never ad-hoc; human overrides go
  through the same tables with `source` set accordingly.
- Epistemic isolation is enforced on both retrieval (`epistemic_links`) and
  raw-log reads (`present_agents`).
- L1 is exported as small markdown files so other runtimes can inject a fixed
  relationship context cheaply.
- All LLM calls are `response_format: json_object` with bounded retries; the
  dream rejects relative time words in generated memories.

## License

MIT — see [LICENSE](LICENSE).
