import crypto from 'node:crypto';

export const TAG_RE = /\b[A-Z]{1,3}-\d{2,4}[A-Z]?\b/g;
export const ESD_RE = /\b(?:ESD|PSHH|PSLL|ESDV)-\d{2,4}[A-Z]?\b/g;

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

export function nowISO() {
  return new Date().toISOString();
}

export function normalizeTag(value) {
  return String(value || '').toUpperCase().replace(/[\s_]/g, '');
}

export function stripDash(value) {
  return normalizeTag(value).replace(/-/g, '');
}

export function sameTag(a, b) {
  return normalizeTag(a) === normalizeTag(b) || stripDash(a) === stripDash(b) && stripDash(a).length > 0;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？；\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function tokensForKeywords(text) {
  const out = new Set();
  const source = String(text || '').toLowerCase();
  for (const m of source.matchAll(/[a-z0-9]+(?:\.[0-9]+)?/g)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  for (const seg of source.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i < seg.length - 1; i += 1) out.add(seg.slice(i, i + 2));
    if (seg.length === 1) out.add(seg);
  }
  return [...out];
}

export function extractTags(question) {
  const q = String(question || '').toUpperCase();
  const found = new Set();
  for (const re of [TAG_RE, ESD_RE]) {
    for (const m of q.matchAll(re)) found.add(m[0]);
  }
  return [...found];
}

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };

export function detectPeriod(question) {
  const q = String(question || '');
  let m = q.match(/(20\d{2})[-/.年]\s*(\d{1,2})\s*[-/.月]?\s*(\d{1,2})?/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const mm = String(month).padStart(2, '0');
    if (m[3]) {
      const dd = String(Number(m[3])).padStart(2, '0');
      const key = `${year}-${mm}-${dd}`;
      return { from: key, to: key, granularity: 'day', label: key };
    }
    return { from: `${year}-${mm}-01`, to: `${year}-${mm}-31`, granularity: 'month', label: `${year}-${mm}` };
  }
  m = q.match(/(?:([一二三四五六七八九十]+|\d{1,2}))月/);
  if (m) {
    const month = CN_NUM[m[1]] || Number(m[1]);
    if (month >= 1 && month <= 12) {
      const mm = String(month).padStart(2, '0');
      return { from: `2026-${mm}-01`, to: `2026-${mm}-31`, granularity: 'month', label: `2026-${mm}` };
    }
  }
  if (/今天|今日|当日/.test(q)) {
    const key = '2026-03-10';
    return { from: key, to: key, granularity: 'day', label: key };
  }
  return null;
}

export function dateKeys(from, to) {
  const keys = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  for (let d = start; d <= end && keys.length < 400; d.setUTCDate(d.getUTCDate() + 1)) {
    keys.push(d.toISOString().slice(0, 10));
  }
  return keys;
}

export function monthKey(periodKey) {
  if (!periodKey) return '';
  return String(periodKey).slice(0, 7);
}

export function json(obj) {
  return JSON.stringify(obj, null, 2);
}
