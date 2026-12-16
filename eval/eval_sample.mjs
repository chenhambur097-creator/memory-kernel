// Offline smoke evaluation on the fully synthetic sample timeline.
// No API key is needed: derived memories are seeded from the fixture itself.
//
// Usage:
//   node eval/eval_sample.mjs [--file=eval/sample-timeline.json] [--keep]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryKernel } from '../src/kernel.mjs';
import { withTransaction } from '../src/schema.mjs';
import { tokenizeForFts } from '../src/tokenizer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? 'true'];
}));
const file = path.resolve(args.file || path.join(HERE, 'sample-timeline.json'));
const sample = JSON.parse(fs.readFileSync(file, 'utf8'));
const toMs = (v) => (typeof v === 'number' ? v : Date.parse(v));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-kernel-eval-'));
const kernel = new MemoryKernel(tmp);
const db = kernel.db;

let appended = 0;
for (const e of sample.events || []) {
  const res = kernel.appendEvent({
    event_id: e.event_id || e.platform_msg_id,
    ts: toMs(e.time ?? e.ts),
    platform: e.platform || 'local',
    platform_msg_id: e.platform_msg_id || null,
    chat_id: e.chat_id,
    chat_type: e.chat_type || 'group',
    speaker_id: e.speaker_id,
    speaker_name: e.speaker_name || e.speaker_id,
    present_agents: e.present_agents,
    text: e.text,
  });
  if (!res.deduplicated) appended++;
}

// Seed derived memories (in a real deployment these come from the nightly dream).
withTransaction(db, () => {
  const insF = db.prepare(`INSERT INTO semantic_facts (fact_id, entity_id, domain, category, fact_text, valid_from, recorded_at, raw_event_id, importance, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`);
  const insE = db.prepare(`INSERT INTO episodic_events (event_mem_id, chat_id, domain, raw_start_event_id, raw_end_event_id, occurred_at, summary, valence, arousal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insFts = db.prepare(`INSERT INTO fts_memories (target_type, target_id, tokenized_text) VALUES (?, ?, ?)`);
  const insLink = db.prepare(`INSERT OR IGNORE INTO epistemic_links (target_type, target_id, agent_id, visibility, created_at) VALUES (?, ?, ?, ?, ?)`);
  for (const f of sample.facts || []) {
    insF.run(f.fact_id, f.entity_id, f.domain || 'relational', f.category || 'fact', f.fact_text, toMs(f.valid_from ?? f.recorded_at), toMs(f.recorded_at), f.raw_event_id, f.importance ?? 0.5);
    insFts.run('fact', f.fact_id, tokenizeForFts(f.fact_text));
    for (const ag of f.agents || []) insLink.run('fact', f.fact_id, ag, f.visibility || 'direct_witness', Date.now());
  }
  for (const e of sample.episodes || []) {
    insE.run(e.event_mem_id, e.chat_id, e.domain || 'relational', e.raw_start_event_id, e.raw_start_event_id, toMs(e.occurred_at), e.summary, e.valence ?? 0.2, e.arousal ?? 0.35);
    insFts.run('episodic', e.event_mem_id, tokenizeForFts(e.summary));
    for (const ag of e.agents || []) insLink.run('episodic', e.event_mem_id, ag, e.visibility || 'direct_witness', Date.now());
  }
});

let pass = 0, fail = 0;
for (const q of sample.queries || []) {
  const hits = await kernel.retrieve(q.agent, q.query, { topK: 5 });
  const texts = hits.map((h) => h.text || '').join('\n');
  const ok = q.expectAbsent ? !texts.includes(q.expect) : texts.includes(q.expect);
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${q.agent}] "${q.query}" -> ${hits.length} hit(s) ${q.expectAbsent ? `(must NOT contain "${q.expect}")` : `(expect "${q.expect}")`}`);
  ok ? pass++ : fail++;
}

// Raw-log epistemic isolation: a private chat visible only to agent_a must not leak to agent_b.
const leakB = kernel.inspectRawLog('agent_b', { mode: 'search_slice', query: '阿团' });
const seeA = kernel.inspectRawLog('agent_a', { mode: 'search_slice', query: '阿团' });
const isoOk = (leakB.items?.length || 0) === 0 && (seeA.items?.length || 0) > 0;
console.log(`${isoOk ? 'PASS' : 'FAIL'}  raw-log isolation: agent_b sees ${leakB.items?.length || 0}, agent_a sees ${seeA.items?.length || 0}`);
isoOk ? pass++ : fail++;

console.log(`\nsample-eval: events=${appended}, checks=${pass + fail}, pass=${pass}, fail=${fail}`);
kernel.close();
if (!args.keep) fs.rmSync(tmp, { recursive: true, force: true });
else console.log('kept temp data dir:', tmp);
process.exit(fail ? 1 : 0);
