import { DatabaseSync } from 'node:sqlite';import fs from 'node:fs';import path from 'node:path';
export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;

-- =====================================================================
-- 1. Layer 0 坐标索引、多模态资产、水位线与缓存遥测
-- =====================================================================
CREATE TABLE IF NOT EXISTS raw_events_index (
  event_id          TEXT PRIMARY KEY,
  ts                INTEGER NOT NULL,
  platform          TEXT NOT NULL,
  platform_msg_id   TEXT,
  source_client     TEXT NOT NULL,
  file_rel_path     TEXT NOT NULL,
  byte_offset       INTEGER NOT NULL,
  byte_length       INTEGER NOT NULL,
  chat_id           TEXT NOT NULL,
  chat_type         TEXT NOT NULL CHECK (chat_type IN ('private', 'group', 'zone')),
  speaker_id        TEXT NOT NULL,
  present_agents    TEXT NOT NULL,
  text_hash         TEXT NOT NULL,
  text_preview      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_platform_msg
  ON raw_events_index(platform, chat_id, platform_msg_id)
  WHERE platform_msg_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_raw_chat_ts ON raw_events_index(chat_id, ts);
CREATE INDEX IF NOT EXISTS idx_raw_dedupe ON raw_events_index(platform, chat_id, speaker_id, text_hash, ts);

CREATE TABLE IF NOT EXISTS media_artifacts (
  artifact_id       TEXT PRIMARY KEY,
  sha256            TEXT NOT NULL UNIQUE,
  media_type        TEXT NOT NULL CHECK (media_type IN ('image', 'audio', 'video', 'file')),
  local_path        TEXT NOT NULL,
  semantic_caption  TEXT,
  first_event_id    TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pipeline_watermarks (
  pipeline_name     TEXT NOT NULL,
  scope_key         TEXT NOT NULL,
  last_event_id     TEXT NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (pipeline_name, scope_key)
);

CREATE TABLE IF NOT EXISTS cache_telemetry (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id               TEXT NOT NULL,
  session_id             TEXT NOT NULL,
  call_type              TEXT NOT NULL CHECK (call_type IN ('chat', 'observer', 'dream', 'embed')),
  model                  TEXT NOT NULL DEFAULT 'unknown',
  uncached_input_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens          INTEGER NOT NULL DEFAULT 0,
  cache_hit_ratio        REAL NOT NULL DEFAULT 0,
  created_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_agent_ts ON cache_telemetry(agent_id, created_at);

-- =====================================================================
-- 2. 核心认知记忆层（含 v2.0 关系/运维双轨分流 + Foresight 过期窗）
-- =====================================================================
CREATE TABLE IF NOT EXISTS autobiographical_chapters (
  chapter_id         TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  title              TEXT NOT NULL,
  period_start       INTEGER NOT NULL,
  period_end         INTEGER,
  theme_summary      TEXT NOT NULL,
  relationship_shift TEXT,
  status             TEXT NOT NULL CHECK (status IN ('active', 'closed')) DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS semantic_facts (
  fact_id           TEXT PRIMARY KEY,
  entity_id         TEXT NOT NULL,
  domain            TEXT NOT NULL CHECK (domain IN ('relational', 'technical_ops')) DEFAULT 'relational',
  category          TEXT NOT NULL CHECK (category IN ('profile', 'preference', 'fact', 'schedule', 'relationship')),
  fact_text         TEXT NOT NULL,
  is_timeless_rule  INTEGER NOT NULL DEFAULT 0 CHECK (is_timeless_rule IN (0, 1)),
  valid_from        INTEGER NOT NULL,
  expires_at        INTEGER,               -- Foresight 临时状态保质期，NULL 为长期稳定事实
  recorded_at       INTEGER NOT NULL,
  raw_event_id      TEXT NOT NULL,
  importance        REAL NOT NULL DEFAULT 0.5 CHECK (importance BETWEEN 0 AND 1),
  surprise_score    REAL NOT NULL DEFAULT 0.0 CHECK (surprise_score BETWEEN 0 AND 1),
  curiosity_boosted INTEGER NOT NULL DEFAULT 0 CHECK (curiosity_boosted IN (0, 1)),
  source            TEXT NOT NULL CHECK (source IN ('dream', 'human_override', 'legacy_bootstrap', 'manual')) DEFAULT 'dream',
  embedding         BLOB
);
CREATE INDEX IF NOT EXISTS idx_facts_entity ON semantic_facts(entity_id);
CREATE INDEX IF NOT EXISTS idx_facts_domain ON semantic_facts(domain, expires_at);

CREATE TABLE IF NOT EXISTS episodic_events (
  event_mem_id       TEXT PRIMARY KEY,
  chat_id            TEXT NOT NULL,
  domain             TEXT NOT NULL CHECK (domain IN ('relational', 'technical_ops')) DEFAULT 'relational',
  raw_start_event_id TEXT NOT NULL,
  raw_end_event_id   TEXT NOT NULL,
  occurred_at        INTEGER NOT NULL,
  summary            TEXT NOT NULL,
  valence            REAL NOT NULL DEFAULT 0.0 CHECK (valence BETWEEN -1 AND 1),
  arousal            REAL NOT NULL DEFAULT 0.3 CHECK (arousal BETWEEN 0 AND 1),
  surprise_score     REAL NOT NULL DEFAULT 0.0 CHECK (surprise_score BETWEEN 0 AND 1),
  blur_level         INTEGER NOT NULL DEFAULT 0 CHECK (blur_level IN (0, 1, 2)),
  flashbulb_lock     INTEGER NOT NULL DEFAULT 0 CHECK (flashbulb_lock IN (0, 1)),
  chapter_id         TEXT REFERENCES autobiographical_chapters(chapter_id),
  embedding          BLOB
);
CREATE INDEX IF NOT EXISTS idx_episodic_time ON episodic_events(occurred_at);

CREATE TABLE IF NOT EXISTS epistemic_links (
  target_type        TEXT NOT NULL CHECK (target_type IN ('fact', 'episodic')),
  target_id          TEXT NOT NULL,
  agent_id           TEXT NOT NULL,
  visibility         TEXT NOT NULL CHECK (visibility IN ('private_only', 'direct_witness', 'hearsay')),
  source_speaker     TEXT,
  subjective_note    TEXT,
  rem_reframed_note  TEXT,                  -- REM 无应激情绪代谢后的通透视角（保留第一感受，不篡改历史）
  subjective_valence REAL DEFAULT 0.0,
  belief_valid_to    INTEGER,
  superseded_by      TEXT,
  last_surfaced_at   INTEGER NOT NULL DEFAULT 0,
  surface_count      INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_epistemic_active
  ON epistemic_links(agent_id, target_type, belief_valid_to);

CREATE TABLE IF NOT EXISTS idioculture (
  term_id            TEXT PRIMARY KEY,
  term               TEXT NOT NULL,
  scope_key          TEXT NOT NULL,
  origin_event_id    TEXT,
  literal_meaning    TEXT,
  pragmatic_meaning  TEXT NOT NULL,
  known_by_json      TEXT NOT NULL,
  occurrence_days    INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL CHECK (status IN ('candidate', 'promoted')) DEFAULT 'candidate',
  vitality_score     REAL NOT NULL DEFAULT 1.0,
  last_used_at       INTEGER NOT NULL,
  UNIQUE(term, scope_key)
);

CREATE TABLE IF NOT EXISTS open_loops (
  loop_id            TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  topic              TEXT NOT NULL,
  context_summary    TEXT NOT NULL,
  raw_event_id       TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  dormant_until      INTEGER NOT NULL,
  peak_start         INTEGER NOT NULL,
  peak_end           INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'expired')) DEFAULT 'open',
  resolved_event_id  TEXT,
  mention_count      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_loops_active ON open_loops(agent_id, status, dormant_until);

-- =====================================================================
-- 3. v2.0 新物种原创认知引擎表（PACE 好奇心 + TEM 结构 + 潜台词 + REM/OBH）
-- =====================================================================
-- 3A. PACE 好奇心回路：显式认知缺口与好奇心张力账本
CREATE TABLE IF NOT EXISTS epistemic_gaps (
  gap_id             TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  target_entity      TEXT NOT NULL,
  gap_type           TEXT NOT NULL CHECK (gap_type IN ('missing_context', 'apparent_contradiction', 'unexplored_interest', 'emotional_subtext')),
  question_core      TEXT NOT NULL,         -- 想搞明白的核心问题（不直接背诵原文）
  trigger_evidence   TEXT NOT NULL,
  raw_event_id       TEXT,
  relevance_score    REAL NOT NULL DEFAULT 0.6 CHECK (relevance_score BETWEEN 0 AND 1),
  controllability    REAL NOT NULL DEFAULT 0.7 CHECK (controllability BETWEEN 0 AND 1), -- PACE 评估：高可控=好奇，低可控=避免逼问
  curiosity_drive    REAL NOT NULL DEFAULT 0.5 CHECK (curiosity_drive BETWEEN 0 AND 1),
  status             TEXT NOT NULL CHECK (status IN ('active', 'resolved', 'suppressed')) DEFAULT 'active',
  resolved_fact_id   TEXT,
  created_at         INTEGER NOT NULL,
  last_nudged_at     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_gaps_agent ON epistemic_gaps(agent_id, status, curiosity_drive DESC);

-- 3B. TEM 结构-内容因式分解：剥离出可跨领域迁移的纯关系/交互骨架
CREATE TABLE IF NOT EXISTS relational_schemas (
  schema_id          TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  schema_name        TEXT NOT NULL,
  abstract_structure TEXT NOT NULL,         -- 纯结构拓扑（剥离具体名词）
  source_domain      TEXT NOT NULL,
  source_event_id    TEXT,
  transferable_hint  TEXT NOT NULL,         -- 经 ECN 审讯存活的跨场景迁移策略
  ecn_critique_score REAL NOT NULL DEFAULT 0.0,
  use_count          INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL
);

-- 3C. 潜台词与未言之隐双轨（低置信度假设，待后续交互验证或证伪）
CREATE TABLE IF NOT EXISTS subtext_hypotheses (
  hyp_id             TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  target_entity      TEXT NOT NULL,
  surface_cue        TEXT NOT NULL,
  inferred_subtext   TEXT NOT NULL,
  confidence         REAL NOT NULL DEFAULT 0.45 CHECK (confidence BETWEEN 0 AND 1),
  status             TEXT NOT NULL CHECK (status IN ('tentative', 'confirmed', 'falsified')) DEFAULT 'tentative',
  raw_event_id       TEXT,
  created_at         INTEGER NOT NULL
);

-- 3D. REM 无应激情绪代谢 & OBH 反事实泛化日志
CREATE TABLE IF NOT EXISTS dream_reflections (
  reflection_id      TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  phase              TEXT NOT NULL CHECK (phase IN ('REM_METABOLISM', 'OBH_COUNTERFACTUAL', 'SELF_PLAY_CALIBRATION')),
  source_ref         TEXT,
  insight_text       TEXT NOT NULL,
  ec_survival_score  REAL NOT NULL DEFAULT 0.0,
  created_at         INTEGER NOT NULL
);

-- =====================================================================
-- 4. 赫布扩散激活图谱（按 agent_id 物理隔离 + 跨天分散度统计）
-- =====================================================================
CREATE TABLE IF NOT EXISTS hebbian_nodes (
  agent_id           TEXT NOT NULL,
  node_id            TEXT NOT NULL,
  label              TEXT NOT NULL,
  aliases_json       TEXT DEFAULT '[]',
  doc_freq           INTEGER NOT NULL DEFAULT 1,
  distinct_days      INTEGER NOT NULL DEFAULT 1,
  last_day_str       TEXT DEFAULT '',
  is_stop_hub        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, node_id)
);

CREATE TABLE IF NOT EXISTS hebbian_edges (
  agent_id           TEXT NOT NULL,
  src_node_id        TEXT NOT NULL,
  dst_node_id        TEXT NOT NULL,
  edge_type          TEXT NOT NULL CHECK (edge_type IN ('co_occur', 'temporal')) DEFAULT 'co_occur',
  weight             REAL NOT NULL DEFAULT 0.1,
  co_count           INTEGER NOT NULL DEFAULT 1,
  last_activated_at  INTEGER NOT NULL,
  PRIMARY KEY (agent_id, src_node_id, dst_node_id),
  CHECK (src_node_id < dst_node_id)
);
CREATE INDEX IF NOT EXISTS idx_hebbian_src ON hebbian_edges(agent_id, src_node_id);
CREATE INDEX IF NOT EXISTS idx_hebbian_dst ON hebbian_edges(agent_id, dst_node_id);

CREATE TABLE IF NOT EXISTS node_memory_links (
  agent_id           TEXT NOT NULL,
  node_id            TEXT NOT NULL,
  target_type        TEXT NOT NULL CHECK (target_type IN ('fact', 'episodic', 'idioculture')),
  target_id          TEXT NOT NULL,
  link_strength      REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (agent_id, node_id, target_type, target_id)
);

-- =====================================================================
-- 5. 策略护栏、墓碑、动力学状态与 L1 冻结核心块
-- =====================================================================
CREATE TABLE IF NOT EXISTS behavioral_priors (
  prior_id           TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  target_entity      TEXT NOT NULL,
  category           TEXT NOT NULL CHECK (category IN ('interaction_policy', 'speech_style')),
  trigger_condition  TEXT NOT NULL,
  policy_text        TEXT NOT NULL,
  confidence         REAL NOT NULL DEFAULT 0.5,
  evidence_count     INTEGER NOT NULL DEFAULT 1,
  is_core_axiom      INTEGER NOT NULL DEFAULT 0,
  source             TEXT NOT NULL CHECK (source IN ('dream', 'human_override', 'legacy_bootstrap')) DEFAULT 'dream',
  updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tombstones (
  tombstone_id       TEXT PRIMARY KEY,
  agent_scope        TEXT NOT NULL,
  entity_id          TEXT NOT NULL,
  suppressed_claim   TEXT NOT NULL,
  locked_at          INTEGER NOT NULL,
  reason             TEXT
);

CREATE TABLE IF NOT EXISTS agent_states (
  agent_id           TEXT PRIMARY KEY,
  valence            REAL NOT NULL DEFAULT 0.2 CHECK (valence BETWEEN -1 AND 1),
  arousal            REAL NOT NULL DEFAULT 0.35 CHECK (arousal BETWEEN 0 AND 1),
  baseline_valence   REAL NOT NULL DEFAULT 0.2,
  baseline_arousal   REAL NOT NULL DEFAULT 0.35,
  half_life_hours    REAL NOT NULL DEFAULT 5.5,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relational_stances (
  agent_id           TEXT NOT NULL,
  target_id          TEXT NOT NULL,
  stance_valence     REAL NOT NULL DEFAULT 0.0 CHECK (stance_valence BETWEEN -1 AND 1),
  tension            REAL NOT NULL DEFAULT 0.0 CHECK (tension BETWEEN 0 AND 1),
  half_life_hours    REAL NOT NULL DEFAULT 2.0,
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (agent_id, target_id)
);

CREATE TABLE IF NOT EXISTS l1_core_blocks (
  agent_id           TEXT NOT NULL,
  version            INTEGER NOT NULL,
  compiled_text      TEXT NOT NULL,
  diff_summary       TEXT,
  est_tokens         INTEGER NOT NULL,
  frozen_at          INTEGER NOT NULL,
  is_active          INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (agent_id, version)
);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_memories USING fts5(
  target_type UNINDEXED,
  target_id   UNINDEXED,
  tokenized_text,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_raw_events USING fts5(
  event_id    UNINDEXED,
  chat_id     UNINDEXED,
  tokenized_text,
  tokenize = 'unicode61'
);
`;
export function openKernelDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // 2026-12-15：先补 v2 列再建索引。顺序反过来，旧库里建 idx_facts_domain 时会报 no such column: domain
  ensureV2Columns(db);
  db.exec(SCHEMA_SQL);
  return db;
}
/** 兼容已有 v1.1 kernel.sqlite 的平滑字段迁移（不破坏已导入的 15,568 条 Layer 0 索引） */function ensureV2Columns(db) {
  const tryAlter = (sql) => { try { db.exec(sql); } catch { /* column already exists */ } };
  tryAlter(`ALTER TABLE semantic_facts ADD COLUMN domain TEXT NOT NULL DEFAULT 'relational'`);
  tryAlter(`ALTER TABLE semantic_facts ADD COLUMN expires_at INTEGER`);
  tryAlter(`ALTER TABLE semantic_facts ADD COLUMN curiosity_boosted INTEGER NOT NULL DEFAULT 0`);
  tryAlter(`ALTER TABLE episodic_events ADD COLUMN domain TEXT NOT NULL DEFAULT 'relational'`);
  tryAlter(`ALTER TABLE epistemic_links ADD COLUMN rem_reframed_note TEXT`);
  tryAlter(`ALTER TABLE idioculture ADD COLUMN occurrence_days INTEGER NOT NULL DEFAULT 1`);
  tryAlter(`ALTER TABLE idioculture ADD COLUMN status TEXT NOT NULL DEFAULT 'candidate'`);
  tryAlter(`ALTER TABLE hebbian_nodes ADD COLUMN distinct_days INTEGER NOT NULL DEFAULT 1`);
  tryAlter(`ALTER TABLE hebbian_nodes ADD COLUMN last_day_str TEXT DEFAULT ''`);
  tryAlter(`ALTER TABLE hebbian_edges ADD COLUMN edge_type TEXT NOT NULL DEFAULT 'co_occur'`);
}
export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}
export function createSafeSnapshot(db, destSnapshotPath) {
  if (fs.existsSync(destSnapshotPath)) fs.unlinkSync(destSnapshotPath);
  const safePath = destSnapshotPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${safePath}'`);
}
