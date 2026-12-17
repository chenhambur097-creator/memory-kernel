# memory-kernel

A local-first cognitive memory kernel for multi-agent chat companions.

It keeps an append-only event log, turns new events into layered memories (facts,
episodes, relational schemas, L1 "relationship mind" summaries) through an
incremental nightly biphasic consolidation pass, and serves context-aware recall
over a small HTTP API and an MCP server. One agent never sees another agent's
private memories.

No real conversations, accounts, or local paths ship with this repository.
`eval/sample-timeline.json` is a purely synthetic fixture.

## Features

- **Append-only Layer 0 event log** in SQLite + JSONL, with FTS5 search and
  idempotent ingestion keyed by `platform_msg_id`.
- **Per-agent query-level epistemic isolation**: every memory carries
  `epistemic_links` rows per agent/visibility; retrieval and raw-log lookups
  enforce the ACL (see _Security & isolation boundary_ for what this is not).
- **Context-gated recall**: a zero-cost gate separates low-information chatter
  from retrieval-worthy input, and routes `technical_ops` vs `relational` modes
  differently.
- **Incremental nightly biphasic consolidation** (`POST /dream`, auto at
  `dreamHour` local time):
  - A persisted per-chat `consolidation` watermark (`pipeline_watermarks`)
    advances only when a batch is extracted successfully, in the same
    transaction as its memories. A missed night is caught up next run; running
    `/dream` twice does not duplicate memories.
  - New events are read in time order, chunked by character budget
    (`consolidationChunkChars`, default 12000), with full event text loaded from
    the JSONL log (per-event cap `consolidationEventChars`, default 4000) rather
    than the 120-char search preview.
  - `semantic_facts.valid_from` and `episodic_events.occurred_at` store the
    **source event timestamp**, not the consolidation run time; `recorded_at`
    stays the write time.
  - NREM extracts episodes/facts and resolves or opens curiosity gaps. REM
    rewrites each agent's L1 summary, distills transferable relational schemas,
    and emits interaction priors. Up to three active curiosity gaps with
    `curiosity_drive >= 0.55` are appended to that L1 as a short
    「最近有点在意的事」 section with a soft "bring it up naturally" hint.
    Only the nightly pass changes L1, so the daytime prefix and KV-cache hits
    stay intact.
  - Each successful run emits one structured log line:
    `[dream] {"at":...,"ok":true,"ms":...,"processed":...,"added":{...},"l1":{...}}`.
  - In-transaction dedupe checks (`evidence event + text`) make re-extraction
    idempotent even if a consolidation watermark is lost.
- **Soft temporal preference**: a query containing 今天/昨天 boosts memories
  whose source event falls in that window; it never hard-filters older
  memories out.
- **Pluggable adapters**: bring any chat/transcript source (see
  `src/adapters/`). The daemon is source-agnostic.
- **MCP server** exposing `memory_recall`, `inspect_raw_log`, `memory_reanchor`.
- **Snapshot script** (`scripts/snapshot-sqlite.mjs`): read-only
  `VACUUM INTO` → `PRAGMA integrity_check` → gzip → keep the newest 3 dated
  snapshots.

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
        T2["Tier 2 · VACUUM INTO snapshot<br/>gzip · rolling 3 · integrity_check<br/>scripts/snapshot-sqlite.mjs"]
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
only a small uncached suffix changes per step. (Tail injection and the
dual-window client live in the companion runtime; this repository provides the
kernel and its HTTP/MCP interfaces.)

### Source layout

```
src/
  schema.mjs          SQLite schema, migrations, transactions
  kernel.mjs          event append, FTS, RRF retrieval (optional 2-hop diffusion
                      read path), raw-log ACL; soft temporal boost
  tokenizer.mjs       CJK 2-gram + entity tokenization, temporal routing,
                      low-info gate
  cognition.mjs       gated recall/re-anchor + incremental NREM/REM consolidation
  memory-daemon.mjs   HTTP server, scheduler, optional adapter loader, optional Bearer auth
  mcp-server.mjs      stdio MCP server (3 tools)
  adapters/
    README.md         adapter contract
    example-jsonl.mjs generic JSONL tailing adapter example
scripts/
  snapshot-sqlite.mjs read-only VACUUM INTO + gzip rolling snapshot (keep 3)
eval/
  sample-timeline.json  synthetic fixture (12 events, 5 facts, 3 episodes, 8 checks)
  eval_sample.mjs       offline smoke evaluation (no API key)
  eval_dream_mock.mjs   offline consolidation end-to-end test with a Mock LLM
  eval_selfplay_batch.mjs  LLM-judged blind prediction evaluation
```

## Requirements

- Node.js **>= 22.5** (uses the built-in `node:sqlite`; Node 24 recommended and
  tested).
- An API key is only needed for the LLM-backed dream/eval paths. The mock-LLM
  test runs offline.

## Quick start

```bash
cp config.example.json config.json
cp .env.example .env          # set DEEPSEEK_API_KEY if you want dreaming
npm start                     # starts http://127.0.0.1:3721
npm run eval                  # offline: eval_sample + eval_dream_mock (no API key)
```

| npm script | What it runs |
|---|---|
| `npm start` | `src/memory-daemon.mjs` (HTTP API + scheduler) |
| `npm run mcp` | `src/mcp-server.mjs` (stdio MCP server) |
| `npm run eval` | `eval/eval_sample.mjs` + `eval/eval_dream_mock.mjs` |
| `npm run eval:sample` | offline synthetic retrieval/isolation smoke test |
| `npm run eval:mock` | offline Mock-LLM consolidation end-to-end test |
| `npm run eval:selfplay` | LLM-judged blind prediction eval over `data/` |
| `npm run snapshot` | consistent gzipped SQLite snapshot, rolling 3 |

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
- `consolidationChunkChars` — max chars of transcript per extraction call
  (default 12000); events are batched in time order.
- `consolidationEventChars` — max chars read from one event for extraction
  (default 4000; the search index keeps only a 120-char preview).
- `ignoreSessions` — optional list of session-name substrings passed to
  adapters; useful for excluding relay/envelope sessions.
- `adapters` — array of `{ "module": "example-jsonl.mjs", ... }`.

Environment overrides (see `.env.example`): `DEEPSEEK_API_KEY`,
`DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL`, `MEM_DAEMON_PORT`, `MEM_DATA_DIR`,
`MEM_AGENTS`, `MEM_API_TOKEN`, `MEM_CONSOLIDATION_CHUNK_CHARS`,
`MEM_CONSOLIDATION_EVENT_CHARS`, `MEM_AGENT_ID`, `MEM_DAEMON_URL`,
`MEM_SINGLE_CHAR_ENTITIES`, `MEM_CONFIG`.

## Security & isolation boundary

This project targets a **single-user, local-loopback deployment** (`127.0.0.1`).
"Isolation" here means **query-level cognitive isolation between agents**
(防串台): `epistemic_links` ACLs and `present_agents` filters stop one agent's
private memories from appearing in another agent's recall or raw-log results.

It is **not a multi-tenant security boundary**: there is no per-user account
system, encryption at rest, or process isolation; any local process that can
reach the port speaks for all agents. By default the daemon is open on
loopback. Set `MEM_API_TOKEN` to require `Authorization: Bearer <token>` on
every HTTP request (the MCP client forwards the same env var); this is a
simple shared-secret gate, not user-level authorization.

## Data model status

The schema creates 24 user-facing tables (22 regular + 2 FTS5 virtual tables,
plus FTS shadow tables). They are not all wired to a writer in this repo:

**Implemented and written by the current code (12)**

`raw_events_index`, `fts_raw_events`, `fts_memories`, `pipeline_watermarks`,
`semantic_facts`, `episodic_events`, `epistemic_links`, `epistemic_gaps`,
`relational_schemas`, `behavioral_priors`, `l1_core_blocks`, `agent_states`.

Note on `agent_states`: the kernel provides `getDecayedState()` /
`applyAffectDelta()` helpers and recall reads the state, but no adapter in this
repo calls `applyAffectDelta()`; without a wired caller, the affect state stays
at its baseline and the mood line does not change. Do not treat "affect decay /
mood-congruent scoring" as an active feature of this repository yet.

**Read-path only — schema-reserved, no writer in this repo (4)**

`hebbian_nodes`, `hebbian_edges`, `node_memory_links` (optional 2-hop Hebbian
diffusion path in `kernel.retrieve`; returns nothing until a builder is wired),
`subtext_hypotheses` (read by relational recall when present).

**Schema-reserved / roadmap — neither read nor written by runtime code (8)**

`media_artifacts`, `cache_telemetry`, `autobiographical_chapters`,
`idioculture`, `open_loops`, `dream_reflections`, `tombstones`,
`relational_stances`.

## Adapters

Any source can be plugged in from `src/adapters/`. A module exports
`createAdapter(ctx)` and returns `{ name, poll() }`. `ctx` provides config,
database handle, kernel, watermark get/set helpers and `appendEvent`.
See `src/adapters/README.md` for the event shape, the `ignoreSessions` option,
and a walk-through.

## MCP server

```json
{
  "command": "node",
  "args": ["src/mcp-server.mjs"],
  "env": {
    "MEM_AGENT_ID": "agent_a",
    "MEM_DAEMON_URL": "http://127.0.0.1:3721",
    "MEM_API_TOKEN": ""
  }
}
```

## Evaluation

```bash
npm run eval            # offline: 32 checks (sample + Mock-LLM consolidation)
DEEPSEEK_API_KEY=... npm run eval:selfplay   # LLM-judged blind prediction eval on data/
```

`npm run eval` runs 32 offline checks in total: 8 in `eval_sample.mjs` and 24
in `eval_dream_mock.mjs` (no network or API key).

- `eval_sample.mjs` loads `eval/sample-timeline.json` into a temporary database,
  seeds the fixture's derived memories, and checks retrieval expectations plus
  per-agent isolation of private chats.
- `eval_dream_mock.mjs` runs the real consolidation pipeline with a Mock LLM
  (no network) and verifies: source-event timestamp attribution; soft temporal
  retrieval ("今天"/"昨天") not discarding older memories; catch-up of events
  older than 24 hours via the persisted consolidation watermark; full-text
  reading beyond the 120-char preview; and idempotency (immediate rerun is a
  no-op; watermark loss does not duplicate facts/episodes). It also verifies
  that up to three high-drive active gaps reach the nightly L1 and that
  casual-mode recall applies the `last_nudged_at` cooldown without SQLite
  errors.

## Field telemetry (sanitized)

Aggregate operational numbers from a live three-agent deployment. No message
content, account identifiers, or local paths are included.

> Scope note: the −87% `cacheRead` reduction below is an **end-to-end**
> observation from this memory kernel **plus a companion client** that manages
> dual context windows with a low-watermark compaction policy and injects
> memory at the prompt tail. This repository ships the kernel and its HTTP/MCP
> interfaces; the companion client is not included.

| Metric | Result |
|---|---|
| Event index size at measurement | 27,039 events |
| Per-step `cacheRead` after light-window split | 608k → 79.5k tokens (−87%) |
| Steady-state KV-cache hit rate | 98.7% – 99.4% |
| Context-compaction hysteresis (companion client) | `thresholdRatio 0.14` / `retainRatio 0.02` |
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
   (zip) for a human-readable transcript history. Keep a separate consistent
   `VACUUM INTO` snapshot of the kernel SQLite database, gzipped, integrity
   checked, rolling the latest 3 copies (`scripts/snapshot-sqlite.mjs`). Do not
   embed the database snapshot in the daily text zips; the two have different
   retention and size profiles.
4. **Let the supervisor heal `EADDRINUSE`.** Run the daemon under a watchdog. A
   restart can briefly fail to bind while the old listener drains; retrying a
   few seconds later converges without manual intervention (observed recovery
   in ~6 s).

## Design notes

- Memories are written by the dream pass, never ad-hoc; human overrides go
  through the same tables with `source` set accordingly.
- Epistemic isolation is enforced on both retrieval (`epistemic_links`) and
  raw-log reads (`present_agents`), using the participants present in the
  referenced event window rather than a single chat-level participant list.
- Memory time fields: `semantic_facts.valid_from` and
  `episodic_events.occurred_at` are source-event times; `recorded_at` is when
  the fact was written by consolidation.
- Consolidation watermarks live in `pipeline_watermarks`
  (`pipeline_name='consolidation'`, per chat; one `consolidation_init` row seeds
  legacy migrations from the last dream-written memory time).
- L1 is exported as small markdown files so other runtimes can inject a fixed
  relationship context cheaply.
- All LLM calls are `response_format: json_object` with bounded retries; the
  dream rejects relative time words in generated memories.

## Changelog

See [CHANGELOG.md](CHANGELOG.md). Current version: 0.2.1.

## License

MIT — see [LICENSE](LICENSE).
