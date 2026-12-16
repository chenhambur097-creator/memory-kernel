// Offline end-to-end consolidation test with a Mock LLM (no network, no API key).
//
// Verifies:
//   1. memories keep the source event timestamp (valid_from / occurred_at), not the
//      consolidation run time, and a temporal query word (今天/昨天) soft-boosts
//      instead of hard-filtering older memories out;
//   2. a missed night is caught up from the persisted consolidation watermark
//      (events older than 24h are still processed, chunks read full event text);
//   3. re-running /dream is idempotent (no duplicate facts/episodes), even if the
//      consolidation watermark is lost and the same events are re-extracted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryKernel } from '../src/kernel.mjs';
import { createCognition } from '../src/cognition.mjs';

const DAY = 86_400_000;
const now = Date.now();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-kernel-dream-mock-'));
const kernel = new MemoryKernel(tmp);
const db = kernel.db;

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${detail}`); }
}

// ---- deterministic mock LLM -------------------------------------------------
let nremCalls = 0;
async function mockLLM(systemPrompt, userPrompt) {
  if (systemPrompt.includes('NREM 认知巩固引擎')) {
    nremCalls++;
    const ids = [...userPrompt.matchAll(/\((evt-[a-zA-Z0-9_-]+)\)/g)].map((m) => m[1]);
    const last = ids[ids.length - 1];
    if (!last) return { episodes: [], facts: [], resolved_gap_ids: [], new_gap: null };
    if (userPrompt.includes('阿团')) {
      return {
        episodes: [{ domain: 'relational', raw_start_event_id: last, summary: 'owner 提到自己养了一只橘猫阿团。', valence: 0.2, arousal: 0.3 }],
        facts: [{ domain: 'relational', entity_id: 'owner', category: 'fact', fact_text: 'owner 养了一只橘猫，名字叫阿团。', ttl_days: null, importance: 0.7, evidence_event_id: last }],
        resolved_gap_ids: [], new_gap: null,
      };
    }
    if (userPrompt.includes('旧书店')) {
      return {
        episodes: [{ domain: 'relational', raw_start_event_id: last, summary: '下雨天改去旧书店的备选计划。', valence: 0.1, arousal: 0.3 }],
        facts: [{ domain: 'relational', entity_id: 'owner', category: 'schedule', fact_text: '如果下雨，观测活动改去旧书店。', ttl_days: null, importance: 0.6, evidence_event_id: last }],
        resolved_gap_ids: [], new_gap: null,
      };
    }
    return {
      episodes: [{ domain: 'relational', raw_start_event_id: last, summary: '大家约好去北岸天文台看流星雨。', valence: 0.3, arousal: 0.4 }],
      facts: [{ domain: 'relational', entity_id: 'owner', category: 'schedule', fact_text: '大家约好去北岸天文台看流星雨。', ttl_days: null, importance: 0.7, evidence_event_id: last }],
      resolved_gap_ids: [], new_gap: null,
    };
  }
  if (systemPrompt.includes('REM 深度做梦引擎')) {
    const ag = (userPrompt.match(/角色:([^\n]+)/) || [])[1] || 'agent_a';
    return { relational_l1: `${ag} 的关系摘要：大家约好一起去看流星雨，也约好下雨改去旧书店。`, tem_schema: null, self_play_prior: null };
  }
  return {};
}

const cognition = createCognition({
  db, kernel,
  config: { agents: ['agent_a', 'agent_b'], dataDir: tmp, consolidationChunkChars: 100000, consolidationEventChars: 4000 },
  env: {},
  llm: mockLLM,
});

// ---- helpers ----------------------------------------------------------------
const append = (ev) => kernel.appendEvent(ev);
const count = (sql) => db.prepare(sql).get().c;
const factCount = () => count('SELECT COUNT(*) c FROM semantic_facts');
const epCount = () => count('SELECT COUNT(*) c FROM episodic_events');

// ---- batch 1: events older than 24h (would be dropped by an old 24h cutoff) ----
const tOld = now - 2 * DAY;
append({ event_id: 'evt-old-1', ts: tOld, platform: 'local', platform_msg_id: 'evt-old-1', chat_id: 'group:demo', chat_type: 'group', speaker_id: 'owner', speaker_name: 'owner', present_agents: ['agent_a', 'agent_b'], text: '周末想去北岸天文台看流星雨。' });
append({ event_id: 'evt-old-2', ts: tOld + 60_000, platform: 'local', platform_msg_id: 'evt-old-2', chat_id: 'group:demo', chat_type: 'group', speaker_id: 'agent_a', speaker_name: 'agent_a', present_agents: ['agent_a', 'agent_b'], text: '我也去，我带三脚架。' });
append({ event_id: 'evt-old-3', ts: tOld + 120_000, platform: 'local', platform_msg_id: 'evt-old-3', chat_id: 'private:demo_a', chat_type: 'private', speaker_id: 'owner', speaker_name: 'owner', present_agents: ['agent_a'], text: '我养了一只橘猫，名字叫阿团。' });

const r1before = await cognition.runNightlyConsolidation();
check('catch-up processes events older than 24h', r1before.ok && r1before.processed === 3, JSON.stringify(r1before));
check('first run extracts 2 facts + 2 episodes', factCount() === 2 && epCount() === 2, `facts=${factCount()} eps=${epCount()}`);

const fGroup = db.prepare(`SELECT * FROM semantic_facts WHERE fact_text LIKE '%天文台%'`).get();
const fPriv = db.prepare(`SELECT * FROM semantic_facts WHERE fact_text LIKE '%阿团%'`).get();
const eGroup = db.prepare(`SELECT * FROM episodic_events WHERE summary LIKE '%天文台%'`).get();
const ePriv = db.prepare(`SELECT * FROM episodic_events WHERE summary LIKE '%阿团%'`).get();
check('fact.valid_from = source event ts (group)', fGroup && Number(fGroup.valid_from) === tOld + 60_000, `got ${fGroup?.valid_from}`);
check('fact.valid_from = source event ts (private)', fPriv && Number(fPriv.valid_from) === tOld + 120_000, `got ${fPriv?.valid_from}`);
check('episode.occurred_at = source event ts (group)', eGroup && Number(eGroup.occurred_at) === tOld + 60_000, `got ${eGroup?.occurred_at}`);
check('episode.occurred_at = source event ts (private)', ePriv && Number(ePriv.occurred_at) === tOld + 120_000, `got ${ePriv?.occurred_at}`);

const agentsOf = (type, id) => db.prepare(`SELECT agent_id FROM epistemic_links WHERE target_type=? AND target_id=? ORDER BY agent_id`).all(type, id).map((r) => r.agent_id);
check('group fact linked to both participants', JSON.stringify(agentsOf('fact', fGroup.fact_id)) === JSON.stringify(['agent_a', 'agent_b']), JSON.stringify(agentsOf('fact', fGroup.fact_id)));
check('private fact linked only to agent_a', JSON.stringify(agentsOf('fact', fPriv.fact_id)) === JSON.stringify(['agent_a']), JSON.stringify(agentsOf('fact', fPriv.fact_id)));

// temporal query "今天" must NOT drop a 2-day-old memory (soft boost only)
const qToday = await kernel.retrieve('agent_a', '今天 我想去看流星雨', { nowMs: now });
check('今天 query still finds older memory', qToday.some((h) => h.text.includes('流星雨')), `hits=${qToday.length}`);
const qYesterday = await kernel.retrieve('agent_a', '昨天 阿团', { nowMs: now });
check('昨天 query still finds older memory', qYesterday.some((h) => h.text.includes('阿团')), `hits=${qYesterday.length}`);
const qLeak = await kernel.retrieve('agent_b', '阿团', { nowMs: now });
check('agent_b cannot see agent_a private memory', qLeak.length === 0, `hits=${qLeak.length}`);

// ---- rerun immediately: no-op (idempotent via watermark) ----
const callsAfter1 = nremCalls;
const r2 = await cognition.runNightlyConsolidation();
check('immediate rerun processes nothing', r2.ok && r2.processed === 0, JSON.stringify(r2));
check('immediate rerun makes no LLM calls and adds no memories', nremCalls === callsAfter1 && factCount() === 2 && epCount() === 2, `nrem=${nremCalls - callsAfter1} facts=${factCount()} eps=${epCount()}`);

// ---- watermark lost -> same events re-extracted -> dedupe prevents duplicates ----
db.prepare(`DELETE FROM pipeline_watermarks WHERE pipeline_name='consolidation'`).run();
const r3 = await cognition.runNightlyConsolidation();
check('watermark loss dedupe: no duplicate memories', factCount() === 2 && epCount() === 2, `facts=${factCount()} eps=${epCount()} processed=${r3.processed}`);
const wm = db.prepare(`SELECT COUNT(*) c FROM pipeline_watermarks WHERE pipeline_name='consolidation'`).get().c;
check('consolidation watermarks persisted', wm >= 2, `rows=${wm}`);

// ---- batch 2: long event (>120 chars) with keyword at the end; full text must be read ----
const longText = '这是一段很长的铺垫。' + '无关的细节先略过一遍。'.repeat(20) + '总之如果下雨就改去旧书店吧。';
check('long event is longer than the 120-char index preview', longText.length > 120, `len=${longText.length}`);
const gapDefs = [
  ['gap-l1-1', 0.95, '为什么会突然想起旧书店？'],
  ['gap-l1-2', 0.85, '对方最近是不是睡得不太好？'],
  ['gap-l1-3', 0.75, '下次要不要问问那场流星雨？'],
  ['gap-l1-4', 0.70, '这条不该出现在 L1 里。'],
];
const insGap = db.prepare(`INSERT INTO epistemic_gaps (gap_id, agent_id, target_entity, gap_type, question_core, trigger_evidence, relevance_score, controllability, curiosity_drive, status, created_at, last_nudged_at) VALUES (?, 'agent_a', 'owner', 'unexplored_interest', ?, 'eval-seed', 0.6, 0.7, ?, 'active', ?, 0)`);
for (const [id, drive, q] of gapDefs) insGap.run(id, q, drive, now);

const tNew = now - 60_000;
append({ event_id: 'evt-new-1', ts: tNew, platform: 'local', platform_msg_id: 'evt-new-1', chat_id: 'group:demo', chat_type: 'group', speaker_id: 'owner', speaker_name: 'owner', present_agents: ['agent_a', 'agent_b'], text: longText });
const r4 = await cognition.runNightlyConsolidation();
check('incremental run picks up only the new event', r4.ok && r4.processed === 1, JSON.stringify(r4));

// ---- curiosity: high-drive gaps reach nightly L1 and casual recall ----
const l1Row = db.prepare(`SELECT compiled_text FROM l1_core_blocks WHERE agent_id='agent_a' AND is_active=1`).get();
const l1Text = l1Row?.compiled_text || '';
check('nightly L1 includes top-3 high-drive gaps',
  gapDefs.slice(0, 3).every(([, , q]) => l1Text.includes(q)) && !l1Text.includes(gapDefs[3][2]),
  l1Text);
let recallErr = null;
let recallBlock = '';
try {
  const rr = await cognition.recallForAgent('agent_a', '最近有什么一直想知道的事情吗？');
  recallBlock = rr.promptBlock || '';
} catch (e) {
  recallErr = e;
}
check('casual recall on 0-nudged gap does not throw SQLite error', recallErr === null, recallErr?.message);
check('casual recall surfaces curiosity hint', /顺势|好奇|在意/.test(recallBlock) && recallBlock.includes(gapDefs[0][2]), recallBlock);
const nudged = db.prepare(`SELECT last_nudged_at FROM epistemic_gaps WHERE gap_id='gap-l1-1'`).get();
check('casual recall updates last_nudged_at', Number(nudged?.last_nudged_at) > 0, `got ${nudged?.last_nudged_at}`);
const fNew = db.prepare(`SELECT * FROM semantic_facts WHERE fact_text LIKE '%旧书店%'`).get();
check('full event text read (keyword past 120 chars)', Boolean(fNew), 'no fact about 旧书店');
check('new memory keeps its source ts', fNew && Number(fNew.valid_from) === tNew, `got ${fNew?.valid_from}`);
const r5 = await cognition.runNightlyConsolidation();
check('rerun after catch-up is a no-op', r5.ok && r5.processed === 0 && factCount() === 3 && epCount() === 3, JSON.stringify(r5));

console.log(`\ndream-mock: checks=${pass + fail}, pass=${pass}, fail=${fail}`);
kernel.close();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
