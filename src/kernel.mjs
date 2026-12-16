import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import { openKernelDb, withTransaction } from './schema.mjs';import { tokenizeForFts, buildFtsMatchQuery, extractTemporalWindow, isLowInfoChatter } from './tokenizer.mjs';
// 全局统一物理常数（不按角色拍脑袋分化，后续统一通过消融实验标定）
export const ENGINE_CONSTANTS = Object.freeze({
  RRF_K: 60,
  HEBBIAN_LAMBDA: 0.5,          // 跳数衰减
  HEBBIAN_HUB_GAMMA: 0.7,       // 枢纽度惩罚指数
  REFRACTORY_TAU_MS: 4 * 3600_000, // 4 小时不应期冷却
  MOOD_CONGRUENCE_BETA: 0.15,   // 心境一致性软偏置
  RETRIEVAL_GATE_MIN: 0.008,    // 低于阈值宁可返回 0 条
  AFFECT_SATURATION_EXP: 1.5,   // 同向边际递减指数
  AFFECT_REVERSAL_MULT: 1.2,    // 反向情绪落差乘数
  DEFAULT_ALPHA: 0.28           // 初始情感刺激步长（由历史方差拟合校准）
});
const SHOCK_VETO_RE = /(烦死了|好累|崩溃|不想聊|别说了|停下|事已至此|难受|生气|认真说|出事了|算了别提)/;
export class MemoryKernel {
  constructor(dataDir, { embedder = null } = {}) {
    this.dataDir = dataDir;
    this.eventsDir = path.join(dataDir, 'events');
    fs.mkdirSync(this.eventsDir, { recursive: true });
    this.db = openKernelDb(path.join(dataDir, 'kernel.sqlite'));
    this.embedder = embedder; // 可插拔 async (text) => Float32Array | null
    this.seqCounter = 0;
  }

  close() {
    this.db.close();
  }

  #nextEventId(ts) {
    const d = new Date(ts);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const prefix = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    this.seqCounter = (this.seqCounter + 1) % 1_000_000;
    return `${prefix}_${pad(this.seqCounter, 6)}`;
  }

  /** Layer 0 幂等写入：优先按 platform_msg_id 去重；无 ID 时仅拦截跨客户端重复，绝不误杀短句连发 */
  appendEvent(ev) {
    const ts = ev.ts ?? Date.now();
    const text = ev.text ?? '';
    const textHash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
    const platform = ev.platform ?? 'local';
    const sourceClient = ev.source_client ?? 'unknown';

    if (ev.platform_msg_id) {
      const dup = this.db.prepare(
        `SELECT event_id FROM raw_events_index WHERE platform = ? AND chat_id = ? AND platform_msg_id = ?`
      ).get(platform, ev.chat_id, ev.platform_msg_id);
      if (dup) return { event_id: dup.event_id, deduplicated: true };
    } else if (ev.chat_type === 'group') {
      const dup = this.db.prepare(
        `SELECT event_id FROM raw_events_index
         WHERE platform = ? AND chat_id = ? AND speaker_id = ? AND text_hash = ?
           AND source_client != ? AND ABS(ts - ?) <= 3000 LIMIT 1`
      ).get(platform, ev.chat_id, ev.speaker_id, textHash, sourceClient, ts);
      if (dup) return { event_id: dup.event_id, deduplicated: true };
    }

    const eventId = ev.event_id ?? this.#nextEventId(ts);
    const dayStr = new Date(ts).toISOString().slice(0, 10);
    const fileRelPath = path.join('events', `${dayStr}.jsonl`);
    const absPath = path.join(this.dataDir, fileRelPath);

    const record = {
      event_id: eventId,
      ts,
      platform,
      platform_msg_id: ev.platform_msg_id ?? null,
      chat_id: ev.chat_id,
      chat_type: ev.chat_type,
      speaker_id: ev.speaker_id,
      speaker_name: ev.speaker_name ?? ev.speaker_id,
      present_agents: ev.present_agents,
      text,
      attachments: ev.attachments ?? [],
      meta: { source_client: sourceClient, ...(ev.meta ?? {}) }
    };

    const lineBuf = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
    const byteOffset = fs.existsSync(absPath) ? fs.statSync(absPath).size : 0;
    fs.appendFileSync(absPath, lineBuf);

    const ftsText = tokenizeForFts(text);
    withTransaction(this.db, () => {
      this.db.prepare(`
        INSERT INTO raw_events_index
          (event_id, ts, platform, platform_msg_id, source_client, file_rel_path,
           byte_offset, byte_length, chat_id, chat_type, speaker_id, present_agents, text_hash, text_preview)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventId, ts, platform, record.platform_msg_id, sourceClient, fileRelPath,
        byteOffset, lineBuf.length, record.chat_id, record.chat_type,
        record.speaker_id, JSON.stringify(record.present_agents), textHash, text.slice(0, 120)
      );
      if (ftsText) {
        this.db.prepare(`INSERT INTO fts_raw_events (event_id, chat_id, tokenized_text) VALUES (?, ?, ?)`)
          .run(eventId, record.chat_id, ftsText);
      }
    });

    return { event_id: eventId, deduplicated: false };
  }

  /** 0ms 本地急刹车检测 */
  checkShockVeto(text, recentAvgLen = 15) {
    if (!text) return { triggered: false, reason: null };
    if (SHOCK_VETO_RE.test(text)) return { triggered: true, reason: 'negative_or_stop_signal' };
    if (text.length > Math.max(80, recentAvgLen * 3.5) && /[！？!?…]{2,}/.test(text)) {
      return { triggered: true, reason: 'length_punctuation_spike' };
    }
    return { triggered: false, reason: null };
  }

  /** 读取当前经半衰期自然衰减后的心境 */
  getDecayedState(agentId, nowMs = Date.now()) {
    const row = this.db.prepare(`SELECT * FROM agent_states WHERE agent_id = ?`).get(agentId);
    if (!row) return { valence: 0.2, arousal: 0.35, baseline_valence: 0.2, baseline_arousal: 0.35, half_life_hours: 5.5 };
    const dtHours = Math.max(0, (nowMs - row.updated_at) / 3600_000);
    const decay = Math.pow(2, -dtHours / row.half_life_hours);
    return {
      ...row,
      valence: row.baseline_valence + (row.valence - row.baseline_valence) * decay,
      arousal: row.baseline_arousal + (row.arousal - row.baseline_arousal) * decay
    };
  }

  /** 非饱和双轴状态更新（同向边际递减，反向快速回落） */
  applyAffectDelta(agentId, { sv = 0, sa = 0, alpha = ENGINE_CONSTANTS.DEFAULT_ALPHA }, nowMs = Date.now()) {
    const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
    return withTransaction(this.db, () => {
      const cur = this.getDecayedState(agentId, nowMs);
      const calcDelta = (val, s, centeredZero) => {
        if (s === 0) return 0;
        const distToCap = centeredZero ? (1 - Math.abs(val)) : (s > 0 ? 1 - val : val);
        const sameDir = centeredZero ? (Math.sign(s) === Math.sign(val) && val !== 0) : (s > 0 ? val > 0.5 : val < 0.5);
        return sameDir
          ? alpha * s * Math.pow(Math.max(0, distToCap), ENGINE_CONSTANTS.AFFECT_SATURATION_EXP)
          : ENGINE_CONSTANTS.AFFECT_REVERSAL_MULT * alpha * s;
      };

      const nextV = clamp(cur.valence + calcDelta(cur.valence, sv, true), -1, 1);
      const nextA = clamp(cur.arousal + calcDelta(cur.arousal, sa, false), 0, 1);

      this.db.prepare(`
        INSERT INTO agent_states (agent_id, valence, arousal, baseline_valence, baseline_arousal, half_life_hours, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET valence = excluded.valence, arousal = excluded.arousal, updated_at = excluded.updated_at
      `).run(agentId, nextV, nextA, cur.baseline_valence, cur.baseline_arousal, cur.half_life_hours, nowMs);

      return { prev: { v: cur.valence, a: cur.arousal }, next: { v: nextV, a: nextA } };
    });
  }

  /** 多路召回：时间路由 -> (FTS5 + 按角色赫布2跳扩散 + 可插拔Embedding) -> RRF -> 认知调制 -> 门控 */
  async retrieve(agentId, queryText, { topK = 5, useEmbedding = false, nowMs = Date.now() } = {}) {
    if (isLowInfoChatter(queryText)) return [];

    const tempWindow = extractTemporalWindow(queryText, nowMs);
    const ftsQuery = buildFtsMatchQuery(queryText);
    const ranks = new Map(); // key = `${type}:${id}` -> { fts, hebb, emb }
    const ensure = (k) => { if (!ranks.has(k)) ranks.set(k, {}); return ranks.get(k); };

    // Path A: FTS5 精确符号路（强制校验 epistemic_links 权限与未失效信仰）
    if (ftsQuery) {
      const ftsRows = this.db.prepare(`
        SELECT m.target_type, m.target_id, bm25(fts_memories) AS rank_score
        FROM fts_memories m
        JOIN epistemic_links e
          ON e.target_type = m.target_type AND e.target_id = m.target_id
        WHERE fts_memories MATCH ? AND e.agent_id = ? AND e.belief_valid_to IS NULL
        ORDER BY rank_score LIMIT 30
      `).all(ftsQuery, agentId);
      ftsRows.forEach((r, idx) => { ensure(`${r.target_type}:${r.target_id}`).fts = idx + 1; });
    }

    // Path B: 按角色隔离的赫布 2 跳扩散激活（带枢纽度惩罚与 stop_hub 阻断）
    const seedNodes = this.#findSeedNodes(agentId, queryText);
    if (seedNodes.length > 0) {
      const activated = this.#spreadActivation2Hop(agentId, seedNodes);
      const memScores = new Map();
      const linkStmt = this.db.prepare(
        `SELECT l.target_type, l.target_id, l.link_strength
         FROM node_memory_links l
         JOIN epistemic_links e ON e.target_type = l.target_type AND e.target_id = l.target_id
         WHERE l.agent_id = ? AND l.node_id = ? AND e.agent_id = ? AND e.belief_valid_to IS NULL`
      );
      for (const [nodeId, actScore] of activated.entries()) {
        for (const r of linkStmt.all(agentId, nodeId, agentId)) {
          const k = `${r.target_type}:${r.target_id}`;
          memScores.set(k, (memScores.get(k) ?? 0) + actScore * r.link_strength);
        }
      }
      Array.from(memScores.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .forEach(([k], idx) => { ensure(k).hebb = idx + 1; });
    }

    // Path C: 可选云端 Embedding 语义路（未开启或 embedder 为 null 时零开销跳过）
    if (useEmbedding && this.embedder) {
      const qVec = await this.embedder(queryText);
      if (qVec) {
        const vecCandidates = this.#scoreByEmbedding(agentId, qVec);
        vecCandidates.slice(0, 30).forEach(([k], idx) => { ensure(k).emb = idx + 1; });
      }
    }

    if (ranks.size === 0) return [];

    // RRF 融合 + 显著性 / 不应期 / 心境偏置 / 时间过滤
    const curState = this.getDecayedState(agentId, nowMs);
    const scored = [];
    for (const [key, r] of ranks.entries()) {
      const [type, id] = key.split(':');
      const meta = this.#loadMemoryDetail(agentId, type, id);
      if (!meta) continue;

      let rrf = 0;
      if (r.fts) rrf += 1.0 / (ENGINE_CONSTANTS.RRF_K + r.fts);
      if (r.hebb) rrf += 0.85 / (ENGINE_CONSTANTS.RRF_K + r.hebb);
      if (r.emb) rrf += 1.0 / (ENGINE_CONSTANTS.RRF_K + r.emb);

      const salience = 1 + 0.4 * (meta.importance ?? 0.5) + 0.3 * (meta.surprise_score ?? 0) + 0.3 * (meta.flashbulb_lock ?? 0);
      const dtSurf = Math.max(0, nowMs - (meta.last_surfaced_at ?? 0));
      const refractory = meta.last_surfaced_at ? (1 - Math.exp(-dtSurf / ENGINE_CONSTANTS.REFRACTORY_TAU_MS)) : 1.0;
      const moodBias = 1 + ENGINE_CONSTANTS.MOOD_CONGRUENCE_BETA * curState.valence * (meta.valence ?? 0);

      let finalScore = rrf * salience * refractory * moodBias;
      /* Soft temporal preference: a query mentioning 今天/昨天 gives a bounded boost to
         memories whose source event falls inside that window, but never hard-filters
         older memories out of the candidate set. */
      if (tempWindow && meta.event_ts >= tempWindow.from && meta.event_ts <= tempWindow.to) {
        finalScore *= 1.25;
      }
      if (finalScore >= ENGINE_CONSTANTS.RETRIEVAL_GATE_MIN) {
        scored.push({ ...meta, target_type: type, target_id: id, score: finalScore, paths: r });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  #findSeedNodes(agentId, queryText) {
    const rows = this.db.prepare(
      `SELECT node_id, label, aliases_json FROM hebbian_nodes WHERE agent_id = ? AND is_stop_hub = 0`
    ).all(agentId);
    const hits = [];
    for (const r of rows) {
      if (queryText.includes(r.label)) { hits.push(r.node_id); continue; }
      const aliases = JSON.parse(r.aliases_json || '[]');
      if (aliases.some(a => a && queryText.includes(a))) hits.push(r.node_id);
    }
    return hits;
  }

  #spreadActivation2Hop(agentId, seedNodes) {
    const nodeMeta = new Map();
    for (const r of this.db.prepare(`SELECT node_id, doc_freq, is_stop_hub FROM hebbian_nodes WHERE agent_id = ?`).all(agentId)) {
      nodeMeta.set(r.node_id, r);
    }
    const adj = new Map();
    for (const e of this.db.prepare(`SELECT src_node_id, dst_node_id, weight FROM hebbian_edges WHERE agent_id = ?`).all(agentId)) {
      if (!adj.has(e.src_node_id)) adj.set(e.src_node_id, []);
      if (!adj.has(e.dst_node_id)) adj.set(e.dst_node_id, []);
      adj.get(e.src_node_id).push({ to: e.dst_node_id, w: e.weight });
      adj.get(e.dst_node_id).push({ to: e.src_node_id, w: e.weight });
    }

    let frontier = new Map(seedNodes.map(id => [id, 1.0]));
    const total = new Map(frontier);

    for (let hop = 0; hop < 2; hop++) {
      const next = new Map();
      for (const [u, scoreU] of frontier.entries()) {
        const neighbors = adj.get(u) ?? [];
        if (neighbors.length === 0) continue;
        const degPenalty = Math.pow(neighbors.length, ENGINE_CONSTANTS.HEBBIAN_HUB_GAMMA);
        for (const { to: v, w } of neighbors) {
          const metaV = nodeMeta.get(v);
          if (!metaV || metaV.is_stop_hub) continue;
          const dfPenalty = Math.log(1 + Math.max(1, metaV.doc_freq));
          const delta = scoreU * ENGINE_CONSTANTS.HEBBIAN_LAMBDA * (w / (degPenalty * dfPenalty));
          next.set(v, (next.get(v) ?? 0) + delta);
        }
      }
      for (const [k, v] of next.entries()) total.set(k, (total.get(k) ?? 0) + v);
      frontier = next;
    }
    return total;
  }

  #scoreByEmbedding(agentId, qVec) {
    const cosine = (a, b) => {
      let dot = 0, na = 0, nb = 0;
      for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
      return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    };
    const results = [];
    const scan = (sql, type) => {
      for (const r of this.db.prepare(sql).all(agentId)) {
        if (!r.embedding) continue;
        const vec = new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4);
        if (vec.length === qVec.length) results.push([`${type}:${r.id}`, cosine(qVec, vec)]);
      }
    };
    scan(`SELECT f.fact_id AS id, f.embedding FROM semantic_facts f
          JOIN epistemic_links e ON e.target_type='fact' AND e.target_id=f.fact_id
          WHERE e.agent_id=? AND e.belief_valid_to IS NULL AND f.embedding IS NOT NULL`, 'fact');
    scan(`SELECT ep.event_mem_id AS id, ep.embedding FROM episodic_events ep
          JOIN epistemic_links e ON e.target_type='episodic' AND e.target_id=ep.event_mem_id
          WHERE e.agent_id=? AND e.belief_valid_to IS NULL AND ep.embedding IS NOT NULL`, 'episodic');
    return results.sort((a, b) => b[1] - a[1]);
  }

  #loadMemoryDetail(agentId, type, id) {
    if (type === 'fact') {
      return this.db.prepare(`
        SELECT f.fact_text AS text, f.valid_from AS event_ts, f.importance, f.surprise_score,
               0 AS flashbulb_lock, 0 AS blur_level, f.raw_event_id AS raw_ref,
               e.subjective_note, e.subjective_valence AS valence, e.last_surfaced_at
        FROM semantic_facts f
        JOIN epistemic_links e ON e.target_type='fact' AND e.target_id=f.fact_id
        WHERE f.fact_id = ? AND e.agent_id = ?
      `).get(id, agentId);
    }
    if (type === 'episodic') {
      return this.db.prepare(`
        SELECT ep.summary AS text, ep.occurred_at AS event_ts, 0.6 AS importance, ep.surprise_score,
               ep.flashbulb_lock, ep.blur_level, ep.raw_start_event_id AS raw_ref,
               e.subjective_note, COALESCE(e.subjective_valence, ep.valence) AS valence, e.last_surfaced_at
        FROM episodic_events ep
        JOIN epistemic_links e ON e.target_type='episodic' AND e.target_id=ep.event_mem_id
        WHERE ep.event_mem_id = ? AND e.agent_id = ?
      `).get(id, agentId);
    }
    return null;
  }

  /** System 2 精确原话回溯：锁死 chat_id + ACL 鉴权 + 字节偏移自愈 + 字符硬截断 */
  inspectRawLog(callerAgentId, { mode, anchor_event_id, window_radius = 6, query, date_from, date_to, maxChars = 800 }) {
    const canRead = (presentJson) => callerAgentId === 'owner' || JSON.parse(presentJson).includes(callerAgentId);
    let rows = [];

    if (mode === 'around_event' && anchor_event_id) {
      const anchor = this.db.prepare(`SELECT * FROM raw_events_index WHERE event_id = ?`).get(anchor_event_id);
      if (!anchor || !canRead(anchor.present_agents)) return { items: [], truncated: false };

      const before = this.db.prepare(
        `SELECT * FROM raw_events_index WHERE chat_id = ? AND event_id <= ? ORDER BY event_id DESC LIMIT ?`
      ).all(anchor.chat_id, anchor_event_id, window_radius + 1).reverse();
      const after = this.db.prepare(
        `SELECT * FROM raw_events_index WHERE chat_id = ? AND event_id > ? ORDER BY event_id ASC LIMIT ?`
      ).all(anchor.chat_id, anchor_event_id, window_radius);
      rows = [...before, ...after].filter(r => canRead(r.present_agents));
    } else if (mode === 'search_slice') {
      const conditions = ['1=1'];
      const params = [];
      if (date_from) { conditions.push('r.ts >= ?'); params.push(new Date(date_from).getTime()); }
      if (date_to) { conditions.push('r.ts <= ?'); params.push(new Date(date_to).getTime() + 86_400_000); }

      const ftsQ = query ? buildFtsMatchQuery(query) : null;
      const sql = ftsQ
        ? `SELECT r.* FROM fts_raw_events f JOIN raw_events_index r ON r.event_id = f.event_id
           WHERE fts_raw_events MATCH ? AND ${conditions.join(' AND ')} ORDER BY r.ts DESC LIMIT 25`
        : `SELECT r.* FROM raw_events_index r WHERE ${conditions.join(' AND ')} ORDER BY r.ts DESC LIMIT 25`;
      rows = this.db.prepare(sql).all(...(ftsQ ? [ftsQ, ...params] : params)).filter(r => canRead(r.present_agents));
    }

    const items = [];
    let totalChars = 0;
    let truncated = false;

    for (const r of rows) {
      const fullRecord = this.#readVerifiedLine(r);
      if (!fullRecord) continue;
      const lineLen = (fullRecord.text?.length ?? 0) + 24;
      if (totalChars + lineLen > maxChars && items.length > 0) { truncated = true; break; }
      items.push({
        event_id: fullRecord.event_id,
        time: new Date(fullRecord.ts).toISOString().replace('T', ' ').slice(0, 16),
        chat_id: fullRecord.chat_id,
        speaker: fullRecord.speaker_name ?? fullRecord.speaker_id,
        text: fullRecord.text
      });
      totalChars += lineLen;
    }
    return { items, truncated };
  }

  /** 校验字节偏移，发现因人工编辑/CRLF 导致的错位时自动毫秒级重建单日索引 */
  #readVerifiedLine(row) {
    const absPath = path.join(this.dataDir, row.file_rel_path);
    if (!fs.existsSync(absPath)) return null;
    const tryRead = (offset, length) => {
      const fd = fs.openSync(absPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, offset);
        return JSON.parse(buf.toString('utf8'));
      } catch { return null; } finally { fs.closeSync(fd); }
    };

    let parsed = tryRead(row.byte_offset, row.byte_length);
    if (parsed && parsed.event_id === row.event_id) return parsed;

    // 触发单日文件偏移自愈
    this.#rebuildFileOffsets(row.file_rel_path, absPath);
    const refreshed = this.db.prepare(`SELECT byte_offset, byte_length FROM raw_events_index WHERE event_id = ?`).get(row.event_id);
    return refreshed ? tryRead(refreshed.byte_offset, refreshed.byte_length) : null;
  }

  #rebuildFileOffsets(fileRelPath, absPath) {
    const buf = fs.readFileSync(absPath);
    const upd = this.db.prepare(`UPDATE raw_events_index SET byte_offset = ?, byte_length = ? WHERE event_id = ?`);
    withTransaction(this.db, () => {
      let pos = 0;
      while (pos < buf.length) {
        let nl = buf.indexOf(0x0a, pos);
        if (nl === -1) nl = buf.length;
        const len = (nl < buf.length ? nl + 1 : nl) - pos;
        try {
          const obj = JSON.parse(buf.subarray(pos, nl).toString('utf8'));
          if (obj.event_id) upd.run(pos, len, obj.event_id);
        } catch { /* skip malformed line */ }
        pos += len;
      }
    });
  }
}
