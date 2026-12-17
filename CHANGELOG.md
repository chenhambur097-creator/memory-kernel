# Changelog

## 0.2.1 — 2026-12-17

### Fixed

- **SQLite syntax / NULL bug in curiosity nudging.** The cooldown predicate used
  a JS numeric separator inside SQL and failed on `last_nudged_at IS NULL`. It is
  now `(? - COALESCE(last_nudged_at, 0)) > 21600000`.

### Added

- **High-drive gaps in nightly L1.** After REM updates a character's L1, up to
  three active `epistemic_gaps` with `curiosity_drive >= 0.55` are appended as
  「最近有点在意的事」 with a soft "bring it up naturally" hint. Only nightly
  consolidation changes L1, so the daytime prefix and KV-cache hits are unaffected.
- `eval/eval_dream_mock.mjs` now covers casual-mode gap recall (including the
  `last_nudged_at` update) and the nightly L1 gap section. The offline suite
  totals 32 checks (8 sample + 24 dream-mock).

## 0.2.0 — 2026-12-16

### Fixed

- **Source-event time attribution.** `semantic_facts.valid_from` and
  `episodic_events.occurred_at` are now taken from the referenced raw event's
  timestamp instead of the nightly consolidation wall-clock time.
  `recorded_at` remains the time the fact was written.
- **Temporal recall no longer hard-filters old memories.** A query containing
  今天/昨天 boosts memories whose source event lies in that window (×1.25) but
  keeps older candidates in the result set.
- **Incremental, lossless consolidation.** Replaced the fixed 24h window +
  "last 45 events / 120-char preview" transcript with a persisted per-chat
  consolidation watermark (`pipeline_watermarks`, `pipeline_name='consolidation'`),
  time-ordered chunking by character budget, and full event text read from the
  JSONL event log (per-event cap configurable). Failed LLM batches keep their
  watermark so the next run retries; missed nights catch up automatically.
- **Idempotent dreaming.** Memory inserts and watermark advancement commit in
  the same transaction; duplicate fact/episode candidates (same evidence event
  and text) are skipped, so triggering `/dream` again — even with the
  watermark removed — does not duplicate memories. A run with no new events
  does not decay curiosity or rewrite L1.
- **Dynamic per-memory visibility.** Epistemic links are created for the
  participants actually present in the referenced event (falling back to the
  chunk's participant union), combined with channel type, instead of using the
  first message's participant list for the whole chat.

### Added

- `scripts/snapshot-sqlite.mjs`: read-only `VACUUM INTO` → `PRAGMA
  integrity_check` → gzip → keep newest 3 dated snapshots.
- Optional `MEM_API_TOKEN` Bearer-token check for the daemon (and forwarding
  from the MCP server). Unset keeps the local-loopback no-auth mode.
- `eval/eval_dream_mock.mjs`: offline Mock-LLM end-to-end consolidation test
  covering time attribution, soft temporal search, catch-up, full-text reading,
  and rerun/watermark-loss idempotency. `npm run eval` now runs both offline
  tests.
- README: Mermaid architecture diagram, sanitized field telemetry with scope
  note, implemented vs schema-reserved table status, explicit security/isolation
  boundary, and production lessons.
- `consolidationChunkChars` / `consolidationEventChars` configuration (config
  and env).

### Documentation corrections

- Clarified that the −87% cacheRead figure is end-to-end with a companion
  dual-window/tail-injection client, not a property of the kernel alone.
- Removed affect-decay/mood-scoring as an advertised active feature: the kernel
  helpers exist, but no default adapter in this repo writes `agent_states`.
- Documented the 12 schema tables that have no writer in this repo (4
  read-only reserved, 8 roadmap) instead of implying they are live.

## 0.1.0 — 2026-12-16

- Initial public kernel: append-only event log, FTS5 + RRF retrieval, nightly
  NREM/REM consolidation with L1 export, HTTP daemon, MCP server, adapter
  example, synthetic offline eval fixture.
