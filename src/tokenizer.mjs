const STOP_BIGRAMS = new Set([
  '我的', '你的', '他的', '她的', '一个', '什么', '那个', '这个', '不是',
  '可以', '就是', '还是', '然后', '因为', '所以', '觉得', '感觉', '真的',
  '哈哈', '嗯嗯', '嘿嘿', '好耶', '没有', '已经', '现在', '其实', '有点',
  '怎么', '如果', '但是', '不过', '这样', '那样', '时候', '东西', '一下'
]);
// Optional single-character entity names (e.g. CJK names) can be supplied via the
// MEM_SINGLE_CHAR_ENTITIES env var (comma-separated), so a query containing a
// one-character name is not lost to 2-gram tokenization.
const SINGLE_CHAR_ENTITIES = new Set(
  (process.env.MEM_SINGLE_CHAR_ENTITIES || '').split(',').map((s) => s.trim()).filter(Boolean)
);
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;const ALNUM_RUN_RE = /[a-zA-Z0-9_]{2,}/g;
export function tokenizeForFts(text, extraDict = []) {
  if (!text) return '';
  const tokens = new Set();

  // 1. 专有亚文化/实体整词直出
  for (const term of extraDict) {
    if (term && text.includes(term)) tokens.add(term.toLowerCase());
  }

  // 2. 英文/数字词保留
  for (const m of text.matchAll(ALNUM_RUN_RE)) {
    tokens.add(m[0].toLowerCase());
  }

  // 3. CJK 2-gram + 核心单字实体
  for (const m of text.matchAll(CJK_RUN_RE)) {
    const seg = m[0];
    for (const ch of seg) {
      if (SINGLE_CHAR_ENTITIES.has(ch)) tokens.add(ch);
    }
    if (seg.length === 1) {
      if (SINGLE_CHAR_ENTITIES.has(seg)) tokens.add(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bg)) tokens.add(bg);
    }
  }

  return Array.from(tokens).join(' ');
}
export function buildFtsMatchQuery(queryText, extraDict = []) {
  const tokenized = tokenizeForFts(queryText, extraDict);
  if (!tokenized) return null;
  const terms = tokenized.split(' ').filter(Boolean).slice(0, 16);
  if (terms.length === 0) return null;
  return terms.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ');
}
/** 零成本时间词法路由：把“昨天/上周/上个月”翻译成硬时间戳窗口 */export function extractTemporalWindow(text, nowMs = Date.now()) {
  const dayMs = 86_400_000;
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const t0 = startOfToday.getTime();

  if (/今天|今晚|刚才|刚刚/.test(text)) return { from: t0, to: nowMs + dayMs };
  if (/昨天|昨晚/.test(text)) return { from: t0 - dayMs, to: t0 };
  if (/前天/.test(text)) return { from: t0 - 2 * dayMs, to: t0 - dayMs };
  if (/上周|上星期/.test(text)) return { from: t0 - 14 * dayMs, to: t0 - 2 * dayMs };
  if (/这周|最近几天|前两天/.test(text)) return { from: t0 - 7 * dayMs, to: nowMs + dayMs };
  if (/上个月|上月/.test(text)) return { from: t0 - 60 * dayMs, to: t0 - 15 * dayMs };

  const absDate = text.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (absDate) {
    const d = new Date(Number(absDate[1]), Number(absDate[2]) - 1, Number(absDate[3])).getTime();
    return { from: d, to: d + dayMs };
  }
  return null;
}
/** 闲聊空转门控：判断输入是否毫无检索价值 */export function isLowInfoChatter(text) {
  const clean = (text || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  if (clean.length === 0) return true;
  if (clean.length <= 3 && /^(哈+|嗯+|嘿+|哦+|啊+|好耶|晚安|早安|行|好的|ok|收到|笑死|确实)+$/i.test(clean)) {
    return true;
  }
  return false;
}
