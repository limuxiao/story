import { getState } from './store.js';
import { embed, cosine } from './embed.js';
import { extractTags, detectPeriod, tokensForKeywords, normalizeTag, stripDash } from './util.js';
import { queryRows } from './tables.js';

const WEIGHTS = { tag: 4, structured: 4, fulltext: 2.5, vector: 2 };

function resolveTags(question) {
  const s = getState();
  const tags = new Set(extractTags(question));
  const upper = String(question).toUpperCase();
  for (const entity of s.entities) {
    if (tags.has(entity.canonical_code)) continue;
    const aliases = [entity.canonical_code, ...(entity.alias_codes || [])];
    if (aliases.some((a) => a.length >= 2 && upper.includes(String(a).toUpperCase()))) {
      tags.add(entity.canonical_code);
    }
  }
  return [...tags];
}

function structuredQuery(question, tags, period) {
  const q = String(question);
  const has = (...words) => words.some((w) => q.includes(w));
  const periodFilter = period ? { periodFrom: period.from, periodTo: period.to } : {};
  let config = null;

  if (has('工资', '薪资', '薪酬', '出勤')) {
    config = { seriesCode: 'monthly_salary', filters: {} };
  } else if (has('产值', '单价')) {
    config = { seriesCode: 'monthly_output', filters: {} };
  } else if (has('日生产', '日报', '加工量') && period?.granularity === 'day') {
    config = { seriesCode: 'daily_production', filters: {} };
  } else if (has('联锁', 'ESD', 'esd')) {
    config = { seriesCode: 'interlock_list', filters: {} };
  } else if (has('设计压力', '操作压力', '流量', '扬程', '材质', '换热面积', '设备', '位号')) {
    config = { seriesCode: 'equipment_datasheet', filters: {} };
  }

  if (!config) return [];
  let { rows } = queryRows({ ...config, ...periodFilter, limit: 300 });
  if (config.seriesCode === 'equipment_datasheet' && tags.length) {
    rows = rows.filter((r) => r.tag_codes.some((t) => tags.some((tag) => normalizeTag(t) === normalizeTag(tag))));
  }
  if (config.seriesCode === 'interlock_list' && tags.length) {
    rows = rows.filter((r) => r.tag_codes.some((t) => tags.some((tag) => normalizeTag(t) === normalizeTag(tag) || stripDash(t) === stripDash(tag))));
  }
  if (config.seriesCode === 'monthly_salary' && has('陈强', 'E003', 'e003')) {
    rows = rows.filter((r) => r.data.emp_no === 'E003');
  }
  return rows.slice(0, 12).map((row) => ({
    refId: `row-${row.row_id}`,
    kind: 'row',
    text: row.text,
    score: 0,
    channels: [],
    tags: row.tag_codes,
    row,
    source: {
      doc_id: row.doc_id, doc_name: row.doc_name, doc_version: row.doc_version,
      page: row.page, section: `行 ${row.row_index + 1}`, period_key: row.period_key,
    },
  }));
}

function chunkCandidate(chunk) {
  return {
    refId: chunk.chunk_id,
    kind: 'chunk',
    text: chunk.text,
    score: 0,
    channels: [],
    tags: chunk.tags,
    chunk,
    source: {
      doc_id: chunk.doc_id, doc_name: chunk.doc_name, doc_version: chunk.doc_version,
      page: chunk.page, section: chunk.section, period_key: chunk.period_key,
    },
  };
}

function channelName(weight) {
  if (weight === WEIGHTS.tag) return 'tag';
  if (weight === WEIGHTS.fulltext) return 'fulltext';
  return 'vector';
}

function rankChannel(items, keyFn, weight, target) {
  const sorted = [...items].sort((a, b) => (b._raw || 0) - (a._raw || 0));
  sorted.slice(0, 20).forEach((item, index) => {
    const key = keyFn(item);
    const contribution = weight / (60 + index + 1);
    const channel = { name: channelName(weight), rank: index + 1 };
    const existing = target.get(key);
    if (existing) {
      existing.score += contribution;
      existing.channels.push(channel);
    } else {
      target.set(key, { ...item, score: contribution, channels: [channel] });
    }
  });
}

export function retrieve(question, options = {}) {
  const s = getState();
  const q = String(question || '');
  const tags = resolveTags(q);
  const period = detectPeriod(q);
  const keywords = tokensForKeywords(q);
  const merged = new Map();
  const keyFn = (x) => x.refId;

  // 1) 位号精确通道
  const tagHits = s.chunks
    .filter((c) => c.tags?.some((t) => tags.some((wanted) => normalizeTag(t) === normalizeTag(wanted))))
    .map((c) => ({ ...chunkCandidate(c), _raw: 1 }));
  rankChannel(tagHits, keyFn, WEIGHTS.tag, merged);

  // 2) 全文关键词通道
  const lowerQ = q.toLowerCase();
  const fullHits = s.chunks.map((c) => {
    const text = c.text.toLowerCase();
    const matched = keywords.filter((k) => text.includes(k)).length;
    return { ...chunkCandidate(c), _raw: matched / Math.max(3, keywords.length) + (text.includes(lowerQ) ? 0.5 : 0) };
  }).filter((c) => c._raw > 0);
  rankChannel(fullHits, keyFn, WEIGHTS.fulltext, merged);

  // 3) 向量通道
  const qv = embed(q);
  const vectorHits = s.chunks.map((c) => ({ ...chunkCandidate(c), _raw: cosine(qv, c.embedding) })).filter((c) => c._raw > 0.05);
  rankChannel(vectorHits, keyFn, WEIGHTS.vector, merged);

  // 4) 结构化精确查询通道
  const structured = options.skipStructured ? [] : structuredQuery(q, tags, period);
  const structuredMap = new Map();
  structured.forEach((item, index) => {
    item.score = WEIGHTS.structured / (60 + index + 1);
    item.channels.push({ name: 'structured', rank: index + 1 });
    structuredMap.set(item.refId, item);
    merged.set(item.refId, item);
  });

  const candidates = [...merged.values()].map((c) => {
    let rerank = 0;
    if (c.tags?.some((t) => tags.some((w) => normalizeTag(t) === normalizeTag(w)))) rerank += 0.02;
    if (c.source?.doc_version && /V\d/.test(c.source.doc_version)) rerank += 0.002;
    if (c.chunk?.obsolete) rerank -= 0.03;
    return { ...c, rerank_score: Number((c.score + rerank).toFixed(6)) };
  }).sort((a, b) => b.rerank_score - a.rerank_score);

  return {
    question: q,
    tags,
    period,
    keywords,
    candidates: candidates.slice(0, options.topK || 6),
    structured,
    structuredMap,
  };
}
