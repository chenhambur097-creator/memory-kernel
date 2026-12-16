// Generic example adapter: tails every *.jsonl file in options.dir.
// Each line is one event object shaped like:
// { ts, platform, platform_msg_id, chat_id, chat_type, speaker_id,
//   speaker_name, present_agents, text }
import fs from 'node:fs';
import path from 'node:path';

export function createAdapter(ctx) {
  const { options = {}, getWatermark, setWatermark, appendEvent, log } = ctx;
  const dir = path.resolve(options.dir || './examples/chat-export');
  const pipeline = options.pipeline || 'example_jsonl';
  const ignore = [...(options.ignoreSessions || []), ...(ctx.config?.ignoreSessions || [])].map(String).filter(Boolean);
  let warned = false;

  return {
    name: 'example-jsonl',
    poll() {
      if (!fs.existsSync(dir)) {
        if (!warned) { log?.warn?.(`[example-jsonl] directory not found: ${dir}`); warned = true; }
        return 0;
      }
      let added = 0;
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
        let lines;
        try { lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).filter(Boolean); }
        catch { continue; }
        const done = Number(getWatermark(pipeline, file)) || 0;
        if (lines.length <= done) continue;
        for (let i = done; i < lines.length; i++) {
          let o;
          try { o = JSON.parse(lines[i]); } catch { continue; }
          if (!o || typeof o.text !== 'string' || !o.text.trim()) continue;
          // Skip wrapper/relay sessions listed in ignoreSessions (event.session or chat_id).
          const sourceSession = String(o.session || o.chat_id || '');
          if (ignore.some((x) => sourceSession.includes(x))) continue;
          const res = appendEvent({
            ts: Number(o.ts) || Date.now(),
            platform: o.platform || 'local',
            platform_msg_id: o.platform_msg_id || null,
            chat_id: o.chat_id || 'private:default',
            chat_type: o.chat_type || 'private',
            speaker_id: o.speaker_id || 'owner',
            speaker_name: o.speaker_name || o.speaker_id || 'owner',
            present_agents: Array.isArray(o.present_agents) && o.present_agents.length ? o.present_agents : ['agent_a'],
            text: o.text,
            attachments: Array.isArray(o.attachments) ? o.attachments : [],
          });
          if (!res.deduplicated) added++;
        }
        setWatermark(pipeline, file, lines.length);
      }
      return added;
    },
  };
}
