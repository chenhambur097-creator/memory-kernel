// Cognition layer: contextual-gated recall, re-anchoring packets, and the
// nightly biphasic consolidation (NREM extraction + REM schema / L1 update).
// It talks to the kernel only through the SQLite schema and exported helpers,
// so it can be unit-tested and reused independently from the HTTP daemon.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withTransaction } from './schema.mjs';
import { tokenizeForFts } from './tokenizer.mjs';

const TECH_DOMAIN_RE = /(代码|脚本|插件|端口|超时|报错|日志|配置|模型|缓存|数据库|sqlite|node|python|api|token|驱动|显卡|github|进程|部署|架构|内存|延迟|bug)/i;
const RELATIVE_TIME_RE = /(今天|昨天|昨晚|前天|刚才|刚刚|上周|上星期|明天|后天|这周|上个月)/;

/** Gate for chat that carries no retrieval value. */
export function isLowInfoChatter(text) {
  if (!text) return true;
  const noMedia = text.replace(/\[(sticker|图片|表情|语音|转发|合并转发|动画表情|CQ:[^\]]+)[^\]]*\]/gi, '').trim();
  if (noMedia.length === 0) return true;
  const clean = noMedia.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (clean.length === 0) return true;
  if (/^(.)\1{1,}$/.test(clean) && clean.length <= 8) return true;
  if (clean.length <= 5 && /^(哈+|嗯+|嘿+|哦+|啊+|好耶|晚安|早安|行吧|好的|ok|收到|笑死|确实|可以|没事|好吧|哦哦|对对|是吧|真的假的|草|离谱)+$/i.test(clean)) {
    return true;
  }
  return false;
}

export function detectContextMode(text) {
  const matches = (text || '').match(new RegExp(TECH_DOMAIN_RE.source, 'gi')) || [];
  return matches.length >= 1 ? 'technical_ops' : 'relational';
}

const makeId = (prefix) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
const clamp = (v, lo, hi, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb; };

/**
 * Build the cognition services bound to one kernel/database instance.
 *
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {import('./kernel.mjs').MemoryKernel} opts.kernel
 * @param {object} [opts.config]  { agents?: string[], maxL1Bytes?: number, exportL1Dir?: string }
 * @param {NodeJS.ProcessEnv} [opts.env]
 */
export function createCognition({ db, kernel, config = {}, env = process.env }) {
  const API_URL = env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/chat/completions';
  const API_KEY = env.DEEPSEEK_API_KEY || '';
  const MODEL = env.DEEPSEEK_MODEL || 'deepseek-chat';
  const MAX_L1_BYTES = Number(config.maxL1Bytes || 4096);
  const EXPORT_L1_DIR = config.exportL1Dir ? path.resolve(config.exportL1Dir) : path.resolve('data', 'compiled_l1');
  const AGENTS = (Array.isArray(config.agents) && config.agents.length
    ? config.agents
    : (env.MEM_AGENTS || 'agent_a,agent_b,agent_c').split(',')).map((s) => String(s).trim()).filter(Boolean);
  fs.mkdirSync(EXPORT_L1_DIR, { recursive: true });

  function exportStaticL1Files() {
    for (const ag of AGENTS) {
      const l1 = db.prepare(`SELECT compiled_text FROM l1_core_blocks WHERE agent_id=? AND is_active=1`).get(ag)?.compiled_text;
      const schemas = db.prepare(`SELECT schema_name, transferable_hint FROM relational_schemas WHERE agent_id=? ORDER BY ecn_critique_score DESC LIMIT 2`).all(ag);
      const priors = db.prepare(`SELECT policy_text FROM behavioral_priors WHERE agent_id=? ORDER BY confidence DESC, updated_at DESC LIMIT 3`).all(ag);

      const parts = [`# ${ag} 核心关系认知与直觉先验（自动编译 · 只读）`];
      if (l1) parts.push(`\n## 近期关系心智\n${l1}`);
      if (schemas.length) parts.push(`\n## 沉淀的交互骨架\n${schemas.map(s => `- **${s.schema_name}**：${s.transferable_hint}`).join('\n')}`);
      if (priors.length) parts.push(`\n## 预测校准先验\n${priors.map(p => `- ${p.policy_text}`).join('\n')}`);

      let content = parts.join('\n') + '\n';
      while (Buffer.byteLength(content, 'utf8') > MAX_L1_BYTES) {
        content = content.slice(0, Math.floor(content.length * 0.9)) + '\n';
      }
      fs.writeFileSync(path.join(EXPORT_L1_DIR, `${ag}_core_l1.md`), content, 'utf8');
    }
  }

  function formatMoodLine(state) {
    const vDesc = state.valence >= 0.45 ? '轻快愉悦' : state.valence >= 0.1 ? '平稳温和' : state.valence >= -0.25 ? '略显平静' : '有些低落敏感';
    const aDesc = state.arousal >= 0.65 ? '活跃专注' : state.arousal >= 0.35 ? '自然放松' : '安静慵懒';
    return `当前心境：${vDesc}（效价 ${state.valence.toFixed(2)}，唤醒 ${state.arousal.toFixed(2)}，状态${aDesc}）`;
  }

  async function recallForAgent(agentId, queryText, { modeHint = '' } = {}) {
    const mode = modeHint || detectContextMode(queryText);
    const state = kernel.getDecayedState(agentId);

    if (isLowInfoChatter(queryText)) {
      return { skipped: true, mode, promptBlock: '', moodLine: formatMoodLine(state) };
    }

    const rawHits = await kernel.retrieve(agentId, queryText, { topK: 8 });
    /* Asymmetric affect regulation: when low, dampen negative recall loops and
       let warm anchors through. */
    const modulated = rawHits.map(item => {
      let adj = item.score;
      const itemVal = item.valence ?? 0;
      if (state.valence < -0.25) {
        if (itemVal < -0.2) adj *= 0.45;
        else if (itemVal > 0.3) adj *= 1.25;
      }
      return { ...item, score: adj };
    }).sort((a, b) => b.score - a.score).slice(0, 4);

    const now = Date.now();
    const updSurf = db.prepare(`
      UPDATE epistemic_links SET last_surfaced_at = ?, surface_count = surface_count + 1
      WHERE target_type = ? AND target_id = ? AND agent_id = ?
    `);
    withTransaction(db, () => {
      for (const m of modulated) updSurf.run(now, m.target_type, m.target_id, agentId);
    });

    const blocks = [];
    if (mode === 'technical_ops') {
      const opsFacts = db.prepare(`
        SELECT f.fact_text FROM semantic_facts f
        JOIN epistemic_links e ON e.target_type='fact' AND e.target_id=f.fact_id
        WHERE e.agent_id=? AND f.domain='technical_ops' AND e.belief_valid_to IS NULL
          AND (f.expires_at IS NULL OR f.expires_at > ?)
        ORDER BY f.recorded_at DESC LIMIT 3
      `).all(agentId, now);
      if (opsFacts.length) blocks.push(`【工程约束】${opsFacts.map(f => f.fact_text).join('；')}`);
    } else {
      const sub = db.prepare(`
        SELECT inferred_subtext FROM subtext_hypotheses
        WHERE agent_id=? AND status='tentative' ORDER BY confidence DESC, created_at DESC LIMIT 1
      `).get(agentId);
      if (sub) blocks.push(`【潜台词参考(待验证)】${sub.inferred_subtext}`);

      if (state.valence > -0.2) {
        const gap = db.prepare(`
          SELECT gap_id, question_core FROM epistemic_gaps
          WHERE agent_id=? AND status='active' AND curiosity_drive >= 0.65
            AND (? - last_nudged_at) > 6 * 3600_000
          ORDER BY curiosity_drive DESC LIMIT 1
        `).get(agentId, now);
        if (gap) {
          blocks.push(`【心底好奇(顺势自然问，勿生硬审讯)】${gap.question_core}`);
          db.prepare(`UPDATE epistemic_gaps SET last_nudged_at = ? WHERE gap_id = ?`).run(now, gap.gap_id);
        }
      }
    }

    if (modulated.length) {
      const lines = modulated.map(m => {
        const tag = m.raw_ref ? `[ref:${m.raw_ref}]` : '';
        const note = m.subjective_note ? `（印象:${m.subjective_note}）` : '';
        return `- ${m.text}${note} ${tag}`;
      });
      blocks.push(`【联想记忆】\n${lines.join('\n')}`);
    }

    return { skipped: false, mode, moodLine: formatMoodLine(state), promptBlock: blocks.join('\n'), items: modulated };
  }

  function buildReanchorPacket(agentId) {
    const state = kernel.getDecayedState(agentId);
    const l1 = db.prepare(`SELECT compiled_text FROM l1_core_blocks WHERE agent_id=? AND is_active=1`).get(agentId)?.compiled_text || '';
    const recentRows = db.prepare(`
      SELECT speaker_id, text_preview FROM raw_events_index
      WHERE present_agents LIKE ?
      ORDER BY ts DESC LIMIT 8
    `).all(`%"${agentId}"%`).reverse();
    const recentTxt = recentRows.map(r => `${r.speaker_id}: ${r.text_preview.slice(0, 45)}`).join(' | ');
    const gap = db.prepare(`SELECT question_core FROM epistemic_gaps WHERE agent_id=? AND status='active' ORDER BY curiosity_drive DESC LIMIT 1`).get(agentId);

    return [
      `【压缩后心智重锚定】`,
      formatMoodLine(state),
      l1 ? `【关系核心】${l1.slice(0, 220)}` : '',
      recentTxt ? `【刚聊到的脉络】${recentTxt.slice(0, 220)}` : '',
      gap ? `【当前好奇点】${gap.question_core}` : ''
    ].filter(Boolean).join('\n');
  }

  async function callDeepSeekJson(systemPrompt, userPrompt, temp = 0.25) {
    if (!API_KEY) return null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await fetch(API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
          body: JSON.stringify({
            model: MODEL,
            temperature: temp,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }]
          })
        });
        if (!resp.ok) continue;
        const data = await resp.json();
        return JSON.parse(data.choices?.[0]?.message?.content || '{}');
      } catch { /* retry malformed JSON */ }
    }
    return null;
  }

  /** Nightly biphasic consolidation: NREM extraction + REM abstraction / L1 roll. */
  async function runNightlyConsolidation() {
    if (!API_KEY) return { ok: false, reason: 'missing_api_key' };
    const startedAt = Date.now();
    const added = { facts: 0, episodes: 0, schemas: 0, priors: 0 };
    const cutoff = Date.now() - 24 * 3600_000;
    const rows = db.prepare(`SELECT * FROM raw_events_index WHERE ts >= ? ORDER BY chat_id ASC, ts ASC`).all(cutoff);
    if (rows.length < 4) {
      exportStaticL1Files();
      console.log('[dream] ' + JSON.stringify({ at: new Date().toISOString(), ok: true, processed: 0, ms: Date.now() - startedAt, added, l1: {} }));
      return { ok: true, processed: 0 };
    }

    const byChat = new Map();
    for (const r of rows) {
      if (!byChat.has(r.chat_id)) byChat.set(r.chat_id, []);
      byChat.get(r.chat_id).push(r);
    }

    const touchedAgents = new Set();

    /* Phase 1: NREM dual-track extraction + PACE curiosity decay/resolution. */
    for (const [chatId, list] of byChat.entries()) {
      const present = JSON.parse(list[0].present_agents);
      present.forEach(a => touchedAgents.add(a));
      const activeGaps = db.prepare(`
        SELECT gap_id, question_core FROM epistemic_gaps
        WHERE agent_id=? AND status='active' ORDER BY curiosity_drive DESC LIMIT 6
      `).all(present[0]);

      const sys = `你是 NREM 认知巩固引擎。严禁出现今天/昨天等相对时间词。严格区隔 domain("relational" vs "technical_ops")。
若对话回答了【待解好奇缺口】，在 resolved_gap_ids 列出 gap_id；只有遇到真正打破预期且高价值的未知缺口时才输出 1 条 new_gap（90% 情况返回 null，宁缺毋滥）。
输出 JSON：{"episodes":[{"domain":"relational","raw_start_event_id":"...","summary":"...","valence":0.2,"arousal":0.4}],"facts":[{"domain":"relational","entity_id":"owner","category":"fact","fact_text":"...","ttl_days":null,"importance":0.6,"evidence_event_id":"..."}],"resolved_gap_ids":[],"new_gap":null}`;

      const transcript = list.slice(-45).map(e => `(${e.event_id}) ${e.speaker_id}: ${e.text_preview}`).join('\n');
      const out = await callDeepSeekJson(sys, `频道:${chatId}\n待解好奇缺口:${JSON.stringify(activeGaps)}\n对话:\n${transcript}`, 0.2);
      if (!out) continue;

      const validIds = new Set(list.map(e => e.event_id));
      const resolvedSet = new Set(out.resolved_gap_ids || []);
      const now = Date.now();
      const vis = chatId.startsWith('private:') ? 'private_only' : 'direct_witness';

      withTransaction(db, () => {
        for (const ep of (out.episodes || [])) {
          if (!ep.summary || !validIds.has(ep.raw_start_event_id) || RELATIVE_TIME_RE.test(ep.summary)) continue;
          const epId = makeId('ep');
          db.prepare(`
            INSERT INTO episodic_events (event_mem_id, chat_id, domain, raw_start_event_id, raw_end_event_id, occurred_at, summary, valence, arousal)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(epId, chatId, ep.domain === 'technical_ops' ? 'technical_ops' : 'relational', ep.raw_start_event_id, ep.raw_start_event_id, now, ep.summary, clamp(ep.valence, -1, 1, 0), clamp(ep.arousal, 0, 1, 0.35));
          added.episodes++;
          db.prepare(`INSERT INTO fts_memories (target_type, target_id, tokenized_text) VALUES ('episodic', ?, ?)`).run(epId, tokenizeForFts(ep.summary));
          for (const ag of present) {
            db.prepare(`INSERT OR IGNORE INTO epistemic_links (target_type, target_id, agent_id, visibility, created_at) VALUES ('episodic', ?, ?, ?, ?)`).run(epId, ag, vis, now);
          }
        }
        for (const f of (out.facts || [])) {
          if (!f.fact_text || !validIds.has(f.evidence_event_id) || RELATIVE_TIME_RE.test(f.fact_text)) continue;
          const factId = makeId('fact');
          const boosted = resolvedSet.size > 0 ? 1 : 0;
          const imp = clamp(Number(f.importance || 0.6) + (boosted ? 0.25 : 0), 0, 1, 0.65);
          const expAt = Number(f.ttl_days) > 0 ? now + Number(f.ttl_days) * 86_400_000 : null;
          db.prepare(`
            INSERT INTO semantic_facts (fact_id, entity_id, domain, category, fact_text, valid_from, expires_at, recorded_at, raw_event_id, importance, curiosity_boosted, source)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dream')
          `).run(factId, f.entity_id || 'owner', f.domain === 'technical_ops' ? 'technical_ops' : 'relational', ['profile', 'preference', 'fact', 'schedule', 'relationship'].includes(f.category) ? f.category : 'fact', f.fact_text, now, expAt, now, f.evidence_event_id, imp, boosted);
          added.facts++;
          db.prepare(`INSERT INTO fts_memories (target_type, target_id, tokenized_text) VALUES ('fact', ?, ?)`).run(factId, tokenizeForFts(f.fact_text));
          for (const ag of present) {
            db.prepare(`INSERT OR IGNORE INTO epistemic_links (target_type, target_id, agent_id, visibility, created_at) VALUES ('fact', ?, ?, ?, ?)`).run(factId, ag, vis, now);
          }
        }
        for (const gid of resolvedSet) {
          db.prepare(`UPDATE epistemic_gaps SET status='resolved' WHERE gap_id=?`).run(gid);
        }
        if (out.new_gap?.question_core && validIds.has(out.new_gap.evidence_event_id)) {
          const g = out.new_gap;
          const drive = Number((clamp(g.relevance_score, 0, 1, 0.7) * clamp(g.controllability, 0, 1, 0.8)).toFixed(3));
          if (drive >= 0.55) {
            for (const ag of present) {
              db.prepare(`
                INSERT INTO epistemic_gaps (gap_id, agent_id, target_entity, gap_type, question_core, trigger_evidence, raw_event_id, relevance_score, controllability, curiosity_drive, created_at)
                VALUES (?, ?, 'owner', ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(makeId('gap'), ag, ['missing_context', 'apparent_contradiction', 'unexplored_interest', 'emotional_subtext'].includes(g.gap_type) ? g.gap_type : 'missing_context', g.question_core, g.trigger_evidence || '', g.evidence_event_id, clamp(g.relevance_score, 0, 1, 0.7), clamp(g.controllability, 0, 1, 0.8), drive, now);
            }
          }
        }
      });
    }

    /* Phase 2: REM affect metabolism + TEM abstraction + L1 roll-forward + curiosity decay. */
    db.prepare(`UPDATE epistemic_gaps SET curiosity_drive = curiosity_drive * 0.85 WHERE status='active'`).run();
    db.prepare(`UPDATE epistemic_gaps SET status='suppressed' WHERE status='active' AND curiosity_drive < 0.35`).run();

    const REM_SYS = `你是 REM 深度做梦引擎。仅基于【关系与生活情景】（严禁混入端口/代码/脚本运维细节），输出 JSON：
{"relational_l1":"更新后的关系型L1摘要(280字以内，无相对时间词)","tem_schema":null|"若提炼出高质量跨场景抽象骨架则填 {schema_name,abstract_structure,transferable_hint,ecn_critique_score}","self_play_prior":null|"若从今日互动中发现值得校准的相处直觉先验则填一句话"}`;

    for (const ag of touchedAgents) {
      const prevL1 = db.prepare(`SELECT compiled_text FROM l1_core_blocks WHERE agent_id=? AND is_active=1`).get(ag)?.compiled_text || '';
      const relEps = db.prepare(`
        SELECT ep.summary FROM episodic_events ep JOIN epistemic_links e ON e.target_type='episodic' AND e.target_id=ep.event_mem_id
        WHERE e.agent_id=? AND ep.domain='relational' ORDER BY ep.occurred_at DESC LIMIT 12
      `).all(ag).map(r => `- ${r.summary}`).join('\n');
      if (!relEps) continue;

      const rem = await callDeepSeekJson(REM_SYS, `角色:${ag}\n旧L1:${prevL1}\n近期关系情景:\n${relEps}`, 0.3);
      if (!rem) continue;
      const now = Date.now();
      withTransaction(db, () => {
        if (rem.relational_l1 && !RELATIVE_TIME_RE.test(rem.relational_l1)) {
          const ver = db.prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM l1_core_blocks WHERE agent_id=?`).get(ag).v;
          db.prepare(`UPDATE l1_core_blocks SET is_active=0 WHERE agent_id=?`).run(ag);
          db.prepare(`INSERT INTO l1_core_blocks (agent_id, version, compiled_text, diff_summary, est_tokens, frozen_at, is_active) VALUES (?, ?, ?, 'nightly_rem', ?, ?, 1)`)
            .run(ag, ver + 1, rem.relational_l1, Math.round(rem.relational_l1.length * 0.7), now);
        }
        if (rem.tem_schema && Number(rem.tem_schema.ecn_critique_score || 0) >= 0.78 && rem.tem_schema.transferable_hint) {
          const s = rem.tem_schema;
          db.prepare(`INSERT INTO relational_schemas (schema_id, agent_id, schema_name, abstract_structure, source_domain, transferable_hint, ecn_critique_score, created_at) VALUES (?, ?, ?, ?, 'daily_rem', ?, ?, ?)`)
            .run(makeId('sch'), ag, s.schema_name || '交互结构', s.abstract_structure || '', s.transferable_hint, Number(s.ecn_critique_score), now);
          added.schemas++;
        }
        if (typeof rem.self_play_prior === 'string' && rem.self_play_prior.length >= 6) {
          db.prepare(`INSERT INTO behavioral_priors (prior_id, agent_id, target_entity, category, trigger_condition, policy_text, confidence, source, updated_at) VALUES (?, ?, 'owner', 'interaction_policy', 'general', ?, 0.75, 'dream', ?)`)
            .run(makeId('pri'), ag, rem.self_play_prior, now);
          added.priors++;
        }
      });
    }

    exportStaticL1Files();
    const l1 = {};
    for (const ag of touchedAgents) {
      const row = db.prepare(`SELECT version FROM l1_core_blocks WHERE agent_id=? AND is_active=1 ORDER BY version DESC LIMIT 1`).get(ag);
      if (row) l1[ag] = row.version;
    }
    console.log('[dream] ' + JSON.stringify({ at: new Date().toISOString(), ok: true, ms: Date.now() - startedAt, processed: rows.length, added, l1 }));
    return { ok: true, processed: rows.length, agents: Array.from(touchedAgents) };
  }

  return { agents: AGENTS, exportL1Dir: EXPORT_L1_DIR, exportStaticL1Files, formatMoodLine, recallForAgent, buildReanchorPacket, runNightlyConsolidation, callDeepSeekJson };
}
