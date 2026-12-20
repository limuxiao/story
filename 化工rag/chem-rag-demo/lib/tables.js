import { getState, save } from './store.js';
import { normalizeTag, stripDash, monthKey, nowISO, sha256 } from './util.js';

function normalizeValue(value, mode) {
  if (mode === 'day_to_month') return monthKey(value);
  if (mode === 'tag') return stripDash(value);
  return String(value ?? '');
}

function compare(value, op, expected) {
  const left = typeof value === 'number' ? value : String(value ?? '');
  const right = typeof expected === 'number' ? expected : String(expected);
  switch (op) {
    case 'gt': return left > right;
    case 'gte': return left >= right;
    case 'lt': return left < right;
    case 'lte': return left <= right;
    case 'contains': return String(left).includes(String(right));
    case 'neq': return left !== right;
    case 'eq':
    default: return left === right;
  }
}

export function listSeries() {
  const s = getState();
  return s.series.map((series) => ({
    ...series,
    instance_count: s.instances.filter((i) => i.series_id === series.series_id).length,
    row_count: s.rows.filter((r) => r.series_id === series.series_id).length,
  }));
}

export function findSeries(identifier) {
  const s = getState();
  return s.series.find((x) => x.series_code === identifier || String(x.series_id) === String(identifier) || x.series_name === identifier);
}

export function listInstances({ seriesId, from, to, version = 'current', asOf } = {}) {
  const s = getState();
  const fromKey = from && String(from).length === 7 ? `${from}-01` : from;
  const toKey = to && String(to).length === 7 ? `${to}-31` : to;
  let pool = s.instances.filter((i) => {
    if (seriesId && String(i.series_id) !== String(seriesId)) return false;
    if (fromKey && i.period_end < fromKey) return false;
    if (toKey && i.period_start > toKey) return false;
    return true;
  });
  if (asOf) {
    const day = String(asOf).slice(0, 10);
    pool = pool.filter((i) => (i.effective_from || '0000-00-00') <= day);
    const best = new Map();
    for (const i of pool) {
      const previous = best.get(`${i.series_id}|${i.period_key}`);
      if (!previous || i.version_seq > previous.version_seq) best.set(`${i.series_id}|${i.period_key}`, i);
    }
    pool = [...best.values()];
  } else if (version === 'current' || !version) {
    pool = pool.filter((i) => i.is_latest);
  }
  return pool.sort((a, b) => String(a.period_key).localeCompare(String(b.period_key)) || a.version_seq - b.version_seq);
}

export function queryRows({ seriesCode, seriesId, periodFrom, periodTo, filters = {}, asOf, limit = 200, includeObsolete = false } = {}) {
  const s = getState();
  const series = seriesCode ? findSeries(seriesCode) : null;
  const sid = series ? series.series_id : seriesId;
  const instances = listInstances({ seriesId: sid, from: periodFrom, to: periodTo, asOf, version: asOf ? 'asof' : 'current' });
  const ids = new Set(instances.map((i) => i.instance_id));
  let result = s.rows.filter((r) => {
    if (!ids.has(r.instance_id)) return false;
    if (!includeObsolete) {
      if (asOf) {
        const t = String(asOf);
        if (r.valid_from > t || (r.valid_to && r.valid_to <= t)) return false;
      } else if (!r.is_current) return false;
    }
    for (const [field, condition] of Object.entries(filters)) {
      const op = typeof condition === 'object' && condition !== null ? condition.op || 'eq' : 'eq';
      const expected = typeof condition === 'object' && condition !== null ? condition.value : condition;
      if (!compare(r.data[field], op, expected)) return false;
    }
    return true;
  });
  result = result.map((r) => ({ ...r, series_code: s.series.find((x) => x.series_id === r.series_id)?.series_code }));
  return { total: result.length, rows: result.slice(0, limit) };
}

export function getRow(rowId) {
  return getState().rows.find((r) => String(r.row_id) === String(rowId)) || null;
}

export function rowHistory(rowId) {
  const s = getState();
  const row = getRow(rowId);
  if (!row) return null;
  const related = s.rows.filter((r) => r.series_id === row.series_id && r.period_key === row.period_key && r.row_index === row.row_index);
  const ids = new Set(related.map((r) => r.row_id));
  return {
    row,
    versions: related.map((r) => ({ ...r, instance: s.instances.find((i) => i.instance_id === r.instance_id) })),
    changes: s.changeLog.filter((c) => ids.has(c.row_id)),
  };
}

export function aggregate(rows, rule = {}) {
  const groupBy = rule.group_by || [];
  const groups = new Map();
  for (const row of rows) {
    const key = groupBy.length ? groupBy.map((f) => row.data[f] ?? '').join('|') : 'all';
    if (!groups.has(key)) groups.set(key, { keys: Object.fromEntries(groupBy.map((f) => [f, row.data[f] ?? ''])), rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()].map((g) => {
    const out = { ...g.keys, count: g.rows.length };
    for (const field of rule.sum || []) out[`sum_${field}`] = Number(g.rows.reduce((acc, r) => acc + Number(r.data[field] || 0), 0).toFixed(2));
    for (const field of rule.avg || []) out[`avg_${field}`] = Number((g.rows.reduce((acc, r) => acc + Number(r.data[field] || 0), 0) / (g.rows.length || 1)).toFixed(2));
    for (const field of rule.last || []) out[`last_${field}`] = g.rows[g.rows.length - 1]?.data[field];
    return out;
  });
}

export function listRelations() {
  return getState().relations;
}

export function saveRelation(def) {
  const s = getState();
  const id = def.rel_def_id || s.relations.length + 1;
  const record = {
    ...def,
    rel_def_id: id,
    status: def.status || 'pending',
    enabled: Boolean(def.enabled),
    updated_at: nowISO(),
    source_hash: sha256(JSON.stringify(def)),
  };
  const index = s.relations.findIndex((r) => r.rel_def_id === id);
  if (index >= 0) s.relations[index] = record;
  else s.relations.push(record);
  save(true);
  return record;
}

export function reviewRelation(id, { reviewer, approve = true } = {}) {
  const s = getState();
  const rel = s.relations.find((r) => String(r.rel_def_id) === String(id));
  if (!rel) return null;
  rel.status = approve ? 'enabled' : 'rejected';
  rel.enabled = approve;
  rel.reviewed_by = reviewer || 'demo-reviewer';
  save(true);
  return rel;
}

export function previewRelation(id) {
  const s = getState();
  const rel = s.relations.find((r) => String(r.rel_def_id) === String(id));
  if (!rel) return null;
  const from = queryRows({ seriesId: rel.from_series, limit: 500 }).rows;
  const to = queryRows({ seriesId: rel.to_series, limit: 500 }).rows;
  const samples = [];
  let hits = 0;
  for (const row of from) {
    const matched = to.filter((target) => rel.join_keys.every((k) => normalizeValue(row.data[k.from], k.normalizer) === normalizeValue(target.data[k.to], k.normalizer)));
    if (matched.length) hits += 1;
    if (samples.length < 5) samples.push({ from: row.data, to: matched.slice(0, 2).map((m) => m.data) });
  }
  return {
    rel_def_id: rel.rel_def_id,
    from_rows: from.length,
    hit_rate: from.length ? Number((hits / from.length).toFixed(3)) : 0,
    samples,
    preview_rows: aggregate(from, rel.agg_rule || {}).slice(0, 5),
  };
}

export function relatedRowsForTags(tags) {
  const s = getState();
  const wanted = new Set(tags.flatMap((t) => [normalizeTag(t), stripDash(t)]));
  return s.rows.filter((r) => r.tag_codes.some((t) => wanted.has(normalizeTag(t)) || wanted.has(stripDash(t))));
}

export function entityAttr(entityId, attrKey, asOf) {
  const s = getState();
  return s.entityAttrHistory.find((h) => h.entity_id === entityId && h.attr_key === attrKey && h.valid_from <= (asOf || '9999-12-31') && (!h.valid_to || h.valid_to > (asOf || '9999-12-31'))) || null;
}
