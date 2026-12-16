import readline from 'node:readline';
const DAEMON_URL = process.env.MEM_DAEMON_URL || 'http://127.0.0.1:3721';const AGENT_ID = process.env.MEM_AGENT_ID || 'agent_a';
const API_TOKEN = process.env.MEM_API_TOKEN || '';
const authHeaders = API_TOKEN ? { Authorization: `Bearer ${API_TOKEN}` } : {};
const TOOLS = [
  {
    name: 'memory_recall',
    description: '检索长期记忆、联想图谱、潜在台词与当前好奇心线索（带情境自动分流与认知隔离）。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '当前话题关键词或完整问题' } },
      required: ['query']
    }
  },
  {
    name: 'inspect_raw_log',
    description: 'System 2 精确原话回溯：仅当需要一字不差核对历史原话或按 [ref:event_id] 追查上下文时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['around_event', 'search_slice'] },
        anchor_event_id: { type: 'string' },
        query: { type: 'string' }
      },
      required: ['mode']
    }
  },
  {
    name: 'memory_reanchor',
    description: '上下文压缩后急救工具：触发自动压缩或感到失忆时立刻调用，毫秒级恢复当前心境、近期脉络与活跃好奇点。',
    inputSchema: { type: 'object', properties: {} }
  }
];
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
async function handleToolCall(name, args) {
  if (name === 'memory_recall') {
    const r = await fetch(`${DAEMON_URL}/recall?agent=${encodeURIComponent(AGENT_ID)}&q=${encodeURIComponent(args.query || '')}`, { headers: authHeaders });
    const d = await r.json();
    if (d.skipped || !d.promptBlock) return `${d.moodLine || ''}\n（当前无需额外调取长期记忆）`;
    return `${d.moodLine}\n${d.promptBlock}`;
  }
  if (name === 'inspect_raw_log') {
    const u = new URL(`${DAEMON_URL}/raw`);
    u.searchParams.set('agent', AGENT_ID);
    u.searchParams.set('mode', args.mode || 'search_slice');
    if (args.anchor_event_id) u.searchParams.set('anchor', args.anchor_event_id);
    if (args.query) u.searchParams.set('q', args.query);
    const r = await fetch(u, { headers: authHeaders });
    const d = await r.json();
    if (!d.items?.length) return '未查到有权限访问的相关原话记录。';
    const text = d.items.map(it => `[${it.time}] (${it.event_id}) ${it.speaker}: ${it.text}`).join('\n');
    return d.truncated ? `${text}\n...(已按单次上下文预算截断)` : text;
  }
  if (name === 'memory_reanchor') {
    const r = await fetch(`${DAEMON_URL}/reanchor?agent=${encodeURIComponent(AGENT_ID)}`, { headers: authHeaders });
    const d = await r.json();
    return d.text || '重锚定完成。';
  }
  throw new Error(`Unknown tool: ${name}`);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: `cognitive-memory-${AGENT_ID}`, version: '2.1.0' }
        }
      });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const text = await handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: {} });
    }
  } catch (err) {
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message } });
  }
});
