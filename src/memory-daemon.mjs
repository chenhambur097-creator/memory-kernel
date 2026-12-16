// memory-daemon: HTTP gateway for the cognitive memory kernel.
// Exposes /health, /recall, /reanchor, /raw, /ingest and /dream, optionally
// polls pluggable adapters (see src/adapters/README.md) and runs the nightly
// biphasic consolidation once per day at cfg.dreamHour (local time).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MemoryKernel } from './kernel.mjs';
import { createCognition } from './cognition.mjs';

// Load .env from the working directory without overriding existing env vars.
try {
  const envFile = path.resolve('.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* ignore a malformed .env */ }

const CONFIG_PATH = path.resolve(process.env.MEM_CONFIG || 'config.json');
let CONFIG = {};
try {
  CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch {
  console.warn(`[config] ${CONFIG_PATH} not found or invalid; using defaults (see config.example.json)`);
}
const PORT = Number(process.env.MEM_DAEMON_PORT || CONFIG.port || 3721);
const API_TOKEN = process.env.MEM_API_TOKEN || '';   // unset = local loopback, no auth
const DATA_DIR = path.resolve(CONFIG.dataDir || process.env.MEM_DATA_DIR || 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const kernel = new MemoryKernel(DATA_DIR);
const db = kernel.db;

function getWatermark(pipeline, scope) {
  return db.prepare(`SELECT last_event_id FROM pipeline_watermarks WHERE pipeline_name=? AND scope_key=?`).get(pipeline, scope)?.last_event_id ?? null;
}
function setWatermark(pipeline, scope, val) {
  db.prepare(`
    INSERT INTO pipeline_watermarks (pipeline_name, scope_key, last_event_id, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(pipeline_name, scope_key) DO UPDATE SET last_event_id=excluded.last_event_id, updated_at=excluded.updated_at
  `).run(pipeline, scope, String(val), Date.now());
}

const cognition = createCognition({
  db,
  kernel,
  config: {
    ...CONFIG,
    dataDir: DATA_DIR,
    exportL1Dir: CONFIG.exportL1Dir ? path.resolve(CONFIG.exportL1Dir) : path.join(DATA_DIR, 'compiled_l1'),
  },
});
const DEFAULT_AGENT = CONFIG.defaultAgent || process.env.MEM_AGENT_ID || cognition.agents[0] || 'agent_a';

/* ------------------------------------------------------------------ */
/* Optional ingestion adapters. Each spec is { module: 'file.mjs', ...options };
   the module exports createAdapter(ctx) -> { name, poll() }.             */
const adapters = [];
for (const spec of (Array.isArray(CONFIG.adapters) ? CONFIG.adapters : [])) {
  try {
    const mod = await import(`./adapters/${spec.module}`);
    const factory = mod.createAdapter || mod.default;
    if (typeof factory !== 'function') { console.warn('[adapter] no createAdapter export in', spec.module); continue; }
    const adapter = factory({
      options: spec, config: CONFIG, db, kernel, getWatermark, setWatermark,
      appendEvent: (ev) => kernel.appendEvent(ev), log: console,
    });
    if (adapter && typeof adapter.poll === 'function') adapters.push({ name: adapter.name || spec.module, poll: adapter.poll });
  } catch (e) {
    console.error('[adapter load]', spec.module, e?.message || e);
  }
}
function pollAdapters() {
  for (const a of adapters) {
    try { const r = a.poll(); if (r && typeof r.then === 'function') r.catch(e => console.error('[adapter]', a.name, e?.message || e)); }
    catch (e) { console.error('[adapter]', a.name, e?.message || e); }
  }
}

/* ------------------------------------------------------------------ */
let isDreaming = false;
function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    if (API_TOKEN) {
      const got = String(req.headers.authorization || '');
      const want = `Bearer ${API_TOKEN}`;
      const digest = (v) => crypto.createHash('sha256').update(v).digest();
      if (got.length !== want.length || !crypto.timingSafeEqual(digest(got), digest(want))) {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      res.end(JSON.stringify({
        ok: true,
        counts: {
          events: db.prepare(`SELECT COUNT(*) AS c FROM raw_events_index`).get().c,
          facts: db.prepare(`SELECT COUNT(*) AS c FROM semantic_facts`).get().c,
          episodes: db.prepare(`SELECT COUNT(*) AS c FROM episodic_events`).get().c,
          activeGaps: db.prepare(`SELECT COUNT(*) AS c FROM epistemic_gaps WHERE status='active'`).get().c,
          schemas: db.prepare(`SELECT COUNT(*) AS c FROM relational_schemas`).get().c,
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/recall') {
      const out = await cognition.recallForAgent(url.searchParams.get('agent') || DEFAULT_AGENT, url.searchParams.get('q') || '');
      res.end(JSON.stringify({ ok: true, ...out }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/reanchor') {
      res.end(JSON.stringify({ ok: true, text: cognition.buildReanchorPacket(url.searchParams.get('agent') || DEFAULT_AGENT) }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/raw') {
      const out = kernel.inspectRawLog(url.searchParams.get('agent') || DEFAULT_AGENT, {
        mode: url.searchParams.get('mode') || 'search_slice',
        anchor_event_id: url.searchParams.get('anchor') || '',
        query: url.searchParams.get('q') || '',
        maxChars: 750,
      });
      res.end(JSON.stringify({ ok: true, ...out }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/ingest') {
      const out = kernel.appendEvent(await readJsonBody(req));
      res.end(JSON.stringify({ ok: true, ...out }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/dream') {
      if (isDreaming) { res.end(JSON.stringify({ ok: false, error: 'dreaming' })); return; }
      isDreaming = true;
      try { res.end(JSON.stringify(await cognition.runNightlyConsolidation())); } finally { isDreaming = false; }
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  } catch (err) {
    console.error('[daemon error]', req.method, url.pathname, err && err.message);
    res.statusCode = 500;
    res.end(JSON.stringify({ ok: false, error: err.message }));
  }
});

/* Poll adapters on an interval and run the nightly dream once a day. */
setInterval(pollAdapters, Number(CONFIG.pollIntervalMs) || 2500);
const DREAM_HOUR = Number.isFinite(Number(CONFIG.dreamHour)) ? Number(CONFIG.dreamHour) : 4;
let lastDreamDay = '';
setInterval(() => {
  const now = new Date();
  const dayStr = now.toISOString().slice(0, 10);
  if (now.getHours() === DREAM_HOUR && lastDreamDay !== dayStr) {
    lastDreamDay = dayStr;
    if (!isDreaming) {
      isDreaming = true;
      cognition.runNightlyConsolidation().catch(console.error).finally(() => { isDreaming = false; });
    }
  }
}, 60_000);

server.listen(PORT, '127.0.0.1', () => {
  cognition.exportStaticL1Files();
  pollAdapters();
  console.log(`[memory-daemon] listening on http://127.0.0.1:${PORT}`);
  console.log(`  agents: ${cognition.agents.join(', ')} | L1 dir: ${cognition.exportL1Dir} | adapters: ${adapters.map(a => a.name).join(', ') || 'none'}`);
});
