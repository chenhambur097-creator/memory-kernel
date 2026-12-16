// Self-play batch evaluation read by an LLM judge.
// Requires a populated data/kernel.sqlite (created by the daemon) and a
// DEEPSEEK_API_KEY. Usage:
//
//   DEEPSEEK_API_KEY=sk-... node eval/eval_selfplay_batch.mjs [--cases=20] [--chats=private:demo,private:demo2]
//
// Each test case is built from the tail of a chat session: the last
// substantive "owner" message is the ground truth, and three predictors
// (no memory / flat retrieval / gated cognition context) are scored by a judge.
import fs from 'node:fs';
import path from 'node:path';
import { MemoryKernel } from '../src/kernel.mjs';
import { detectContextMode } from '../src/cognition.mjs';

const API_URL = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/chat/completions';
const API_KEY = process.env.DEEPSEEK_API_KEY;
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  })
);
const TARGET_CASES = Number(args.cases ?? 20);
const DATA_DIR = path.resolve(args.data || 'data');
const CHAT_FILTER = (args.chats || process.env.EVAL_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const stats = { calls: 0, prompt: 0, cacheHit: 0, completion: 0 };

function isLowInfoChatterV2(text) {
  if (!text) return true;
  const noMedia = text.replace(/\[(sticker|图片|表情|语音|转发|合并转发|动画表情)[^\]]*\]/gi, '').trim();
  if (noMedia.length === 0) return true;
  const clean = noMedia.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (clean.length === 0) return true;
  if (/^(.)\1{1,}$/.test(clean) && clean.length <= 8) return true;
  if (clean.length <= 5 && /^(哈+|嗯+|嘿+|哦+|啊+|好耶|晚安|早安|行吧|好的|ok|收到|笑死|确实|可以|没事|好吧|哦哦|对对|是吧|真的假的|草|离谱)+$/i.test(clean)) {
    return true;
  }
  return false;
}

function readFullEvent(dataDir, row) {
  const abs = path.join(dataDir, row.file_rel_path);
  if (!fs.existsSync(abs)) return { ...row, text: row.text_preview };
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset);
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return { ...row, text: row.text_preview };
  } finally {
    fs.closeSync(fd);
  }
}

async function callDeepSeekJson(systemPrompt, userPrompt, temp = 0.2, attempt = 0) {
  if (!API_KEY) throw new Error('缺少环境变量 DEEPSEEK_API_KEY');
  const resp = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      temperature: temp,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  if (!resp.ok) throw new Error(`DeepSeek API ${resp.status}: ${(await resp.text()).slice(0, 240)}`);
  const data = await resp.json();
  const u = data.usage || {};
  stats.calls++;
  stats.prompt += u.prompt_tokens || 0;
  stats.cacheHit += u.prompt_cache_hit_tokens || 0;
  stats.completion += u.completion_tokens || 0;
  try {
    return JSON.parse(data.choices?.[0]?.message?.content || '{}');
  } catch (err) {
    if (attempt >= 2) throw err;
    await new Promise((r) => setTimeout(r, 800));
    return callDeepSeekJson(systemPrompt, userPrompt, temp, attempt + 1);
  }
}

function collectTestCases(kernel, maxCases) {
  const rows = CHAT_FILTER.length
    ? kernel.db.prepare(`SELECT * FROM raw_events_index WHERE chat_id IN (${CHAT_FILTER.map(() => '?').join(',')}) ORDER BY chat_id ASC, ts ASC, event_id ASC`).all(...CHAT_FILTER)
    : kernel.db.prepare(`SELECT * FROM raw_events_index ORDER BY chat_id ASC, ts ASC, event_id ASC`).all();

  const sessions = [];
  let cur = null;
  for (const r of rows) {
    const full = readFullEvent(DATA_DIR, r);
    if (!cur || cur.chat_id !== r.chat_id || (r.ts - cur.lastTs) > 45 * 60_000 || cur.events.length >= 30) {
      if (cur && cur.events.length >= 6) sessions.push(cur);
      cur = { chat_id: r.chat_id, agent: JSON.parse(r.present_agents || '[]')[0], lastTs: r.ts, events: [] };
    }
    cur.events.push(full);
    cur.lastTs = r.ts;
  }
  if (cur && cur.events.length >= 6) sessions.push(cur);

  // Use each session's last substantive owner message as the blind test target.
  const allCandidates = [];
  for (const s of sessions) {
    for (let i = s.events.length - 1; i >= 4; i--) {
      const ev = s.events[i];
      if (ev.speaker_id === 'owner' && !isLowInfoChatterV2(ev.text) && (ev.text?.length || 0) >= 12) {
        const hist = s.events.slice(Math.max(0, i - 4), i);
        allCandidates.push({ agent: s.agent, mode: detectContextMode(hist.map((e) => e.text || '').join(' ')), history: hist, groundTruth: ev.text, ts: ev.ts });
        break;
      }
    }
  }

  if (allCandidates.length <= maxCases) return allCandidates;
  const step = allCandidates.length / maxCases;
  const picked = [];
  for (let i = 0; i < maxCases; i++) picked.push(allCandidates[Math.floor(i * step)]);
  return picked;
}

const PREDICT_SYS = `基于给定上下文与认知线索，预测“owner”下一句最可能的回应核心意图、立场与情绪倾向（50字以内）。仅输出 JSON：{"predicted_intent": "..."}`;
const JUDGE_SYS = `你是严格的认知预测评审员。给定【owner 真实下一句】与三组盲猜预测，按 0~10 分客观评估每组在“核心意图/立场判断/情绪把握”上的对齐度。仅输出 JSON：{"no_mem": 4.0, "v1": 5.5, "v2": 7.5}`;

async function main() {
  const kernel = new MemoryKernel(DATA_DIR);
  const db = kernel.db;

  const sampleMsgs = db.prepare(`SELECT text_preview FROM raw_events_index ORDER BY ts DESC LIMIT 1000`).all();
  const gatedV2 = sampleMsgs.filter((m) => isLowInfoChatterV2(m.text_preview)).length;

  const cases = collectTestCases(kernel, TARGET_CASES);
  console.log(`=== gated batch self-play blind test (${cases.length} cases) ===`);
  console.log(`low-info gate filter rate: ${gatedV2}/1000 (${(gatedV2 / 10).toFixed(1)}%)\n`);

  const records = [];
  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const histText = tc.history.map((e) => `${e.speaker_name || e.speaker_id}: ${e.text}`).join('\n');
    const lastCue = tc.history[tc.history.length - 1]?.text || '';

    const v1Mems = await kernel.retrieve(tc.agent, lastCue, { topK: 4, nowMs: tc.ts });
    const v1Ctx = v1Mems.map((m) => `- ${m.text}`).join('\n') || '(none)';

    const l1 = db.prepare(`SELECT compiled_text FROM l1_core_blocks WHERE agent_id=? AND is_active=1`).get(tc.agent)?.compiled_text || '';
    const schemas = db.prepare(`SELECT schema_name, transferable_hint FROM relational_schemas WHERE agent_id=? ORDER BY ecn_critique_score DESC LIMIT 2`).all(tc.agent);

    const v2Blocks = [`【相关记忆】\n${v1Ctx}`];
    if (tc.mode === 'technical_ops') {
      const opsFacts = db.prepare(`
        SELECT f.fact_text FROM semantic_facts f JOIN epistemic_links e ON e.target_type='fact' AND e.target_id=f.fact_id
        WHERE e.agent_id=? AND f.domain='technical_ops' AND e.belief_valid_to IS NULL
        ORDER BY f.recorded_at DESC LIMIT 4
      `).all(tc.agent).map((f) => `- ${f.fact_text}`);
      if (opsFacts.length) v2Blocks.push(`【工程约束事实】\n${opsFacts.join('\n')}`);
      if (schemas.length) v2Blocks.push(`【协作策略骨架】${schemas.map((s) => s.transferable_hint).join('；')}`);
    } else {
      const gaps = db.prepare(`SELECT question_core FROM epistemic_gaps WHERE agent_id=? AND status='active' ORDER BY curiosity_drive DESC LIMIT 2`).all(tc.agent).map((g) => g.question_core);
      const subs = db.prepare(`SELECT inferred_subtext FROM subtext_hypotheses WHERE agent_id=? AND status='tentative' ORDER BY confidence DESC LIMIT 2`).all(tc.agent).map((s) => s.inferred_subtext);
      if (l1) v2Blocks.unshift(`【关系心智L1】${l1}`);
      if (gaps.length) v2Blocks.push(`【Top-2好奇心缺口】${gaps.join('；')}`);
      if (subs.length) v2Blocks.push(`【潜台词假设】${subs.join('；')}`);
      if (schemas.length) v2Blocks.push(`【交互迁移结构】${schemas.map((s) => s.transferable_hint).join('；')}`);
    }

    process.stdout.write(`  case [${i + 1}/${cases.length}] (${tc.agent}) ... `);
    const [p0, p1, p2] = await Promise.all([
      callDeepSeekJson(PREDICT_SYS, `【近期对话】\n${histText}`, 0.2),
      callDeepSeekJson(PREDICT_SYS, `【已知记忆】\n${v1Ctx}\n\n【近期对话】\n${histText}`, 0.2),
      callDeepSeekJson(PREDICT_SYS, `${v2Blocks.join('\n')}\n\n【近期对话】\n${histText}`, 0.2)
    ]);

    const j = await callDeepSeekJson(JUDGE_SYS, [
      `【owner 真实下一句】${tc.groundTruth}`,
      `【A·无记忆】${p0.predicted_intent || ''}`,
      `【B·基础记忆】${p1.predicted_intent || ''}`,
      `【C·门控认知上下文】${p2.predicted_intent || ''}`
    ].join('\n'), 0.1);

    const row = { agent: tc.agent, noMem: Number(j.no_mem || 0), v1: Number(j.v1 || 0), v2: Number(j.v2 || 0) };
    records.push(row);
    console.log(`A=${row.noMem} | B(v1)=${row.v1} | C(v2)=${row.v2}`);
  }

  const summarize = (label, list) => {
    if (list.length === 0) return null;
    const mean = (k) => list.reduce((s, r) => s + r[k], 0) / list.length;
    const m0 = mean('noMem'), m1 = mean('v1'), m2 = mean('v2');
    const winVsV1 = list.filter((r) => r.v2 >= r.v1).length;
    return {
      bucket: label,
      n: list.length,
      noMemAvg: m0.toFixed(2),
      v1Avg: m1.toFixed(2),
      v2Avg: m2.toFixed(2),
      gainVsV1: (m2 - m1 >= 0 ? '+' : '') + (m2 - m1).toFixed(2),
      winOrTieVsV1: `${winVsV1}/${list.length} (${((winVsV1 / list.length) * 100).toFixed(0)}%)`
    };
  };

  const buckets = [summarize('ALL', records)];
  for (const ag of [...new Set(records.map((r) => r.agent))].filter(Boolean)) {
    buckets.push(summarize(ag, records.filter((r) => r.agent === ag)));
  }
  console.log('\n=== summary ===');
  console.table(buckets.filter(Boolean));

  const uncachedIn = Math.max(0, stats.prompt - stats.cacheHit);
  const estCny = (uncachedIn * 2 + stats.cacheHit * 0.2 + stats.completion * 3) / 1e6;
  console.log(`API calls: ${stats.calls} | reference cost: ¥${estCny.toFixed(4)}`);
  kernel.close();
}

main().catch((err) => { console.error(err); process.exit(1); });
