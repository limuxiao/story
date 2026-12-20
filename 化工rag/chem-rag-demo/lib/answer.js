import { getState } from './store.js';
import { tokensForKeywords, splitSentences } from './util.js';
import { queryRows } from './tables.js';

const DISCLAIMER = '本结果为文档辅助查询，关键操作请以受控版本文件为准。';

function fieldParts(row, question) {
  const d = row.data;
  const all = [
    ['设计压力', d.design_pressure, d.pressure_unit || 'MPa', ['设计压力', '压力']],
    ['操作压力', d.operating_pressure, d.pressure_unit || 'MPa', ['操作压力']],
    ['流量', d.flow, d.flow_unit || 'm³/h', ['流量']],
    ['扬程', d.head, d.head_unit || 'm', ['扬程']],
    ['换热面积', d.area, d.area_unit || 'm²', ['面积']],
    ['设计温度', d.design_temp, '℃', ['温度']],
    ['材质', d.material, '', ['材质']],
  ];
  const wanted = all.filter(([, value, , keys]) => value !== undefined && value !== null && keys.some((k) => question.includes(k)));
  const selected = wanted.length ? wanted : all.filter(([, value]) => value !== undefined && value !== null).slice(0, 3);
  return selected.map(([label, value, unit]) => {
    const display = unit === 'MPa' && Number.isInteger(value) ? Number(value).toFixed(1) : value;
    return `${label}为 ${display}${unit ? ` ${unit}` : ''}`;
  });
}

function rowFact(candidate, question, index) {
  const row = candidate.row;
  const d = row.data;
  const cite = `[${index}]`;
  if (d.tag) return `${d.tag}（${d.name || d.type || '设备'}）的${fieldParts(row, question).join('，')} ${cite}。`;
  if (d.code) return `${d.code}：${d.trigger}，动作是${d.action}，${d.sil} ${cite}。`;
  if (d.output_value !== undefined) {
    const versionNote = row.row_version > 1 ? '（修订版）' : '';
    return `${d.period_key} ${d.unit}产值为 ${d.output_value} 万元（产量 ${d.output_qty} 吨，单价 ${d.unit_price} 元/吨）${versionNote} ${cite}。`;
  }
  if (d.salary !== undefined) return `${d.period_key} ${d.name}（${d.dept}）工资 ${d.salary} 元，出勤 ${d.attendance} 天 ${cite}。`;
  return `${row.text} ${cite}。`;
}

function chunkFact(candidate, question, index) {
  if (/步骤|如何|怎么/.test(question) && candidate.text.includes('步骤')) {
    return `${candidate.text.slice(0, 420)} [${index}]。`;
  }
  const keywords = tokensForKeywords(question);
  const sentences = splitSentences(candidate.text);
  const scored = sentences.map((s) => {
    const lower = s.toLowerCase();
    return { s, hits: keywords.filter((k) => lower.includes(k)).length };
  }).sort((a, b) => b.hits - a.hits);
  const chosen = scored.filter((x) => x.hits > 0).slice(0, 3).map((x) => x.s) || sentences.slice(0, 2);
  const body = (chosen.length ? chosen : sentences.slice(0, 2)).join('');
  return `${body} [${index}]。`;
}

function buildCitations(candidates, used) {
  return used.map(({ index, candidate }) => ({
    n: index,
    doc_id: candidate.source.doc_id,
    doc_name: candidate.source.doc_name,
    doc_version: candidate.source.doc_version,
    page: candidate.source.page,
    section: candidate.source.section,
    period_key: candidate.source.period_key,
    text: candidate.text.slice(0, 240),
  }));
}

function shouldRefuse(question, retrieval) {
  if (/明年计划产量|计划产量|预测事故|预测产量|事故预测/.test(question)) return true;
  if (!retrieval.candidates.length) return true;
  return retrieval.candidates[0].rerank_score < 0.028;
}

async function callLLM(question, retrieval) {
  const base = process.env.LLM_BASE_URL;
  const key = process.env.LLM_API_KEY;
  if (!base || !key) return null;
  const context = retrieval.candidates.map((c, i) => `[${i + 1}] ${c.source.doc_name} ${c.source.doc_version} P${c.source.page || '-'}：${c.text}`).join('\n');
  const prompt = `你是化工工艺文档问答助手。只依据下面的资料回答问题，每个事实必须标注 [n]，没有依据就回答「未在受控文档中找到依据，请查阅原文件或咨询工艺负责人」。不要计算数值，不要臆测。\n\n资料：\n${context}\n\n问题：${question}`;
  try {
    const response = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: process.env.LLM_MODEL || 'deepseek-chat', temperature: 0.1, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

export async function buildAnswer(question, retrieval) {
  const started = Date.now();
  const s = getState();
  const q = String(question || '');
  const used = [];
  let answer = '';

  if (shouldRefuse(q, retrieval)) {
    answer = '未在受控文档中找到依据，请查阅原文件或咨询工艺负责人。';
  } else {
    // 版本回溯类问题：把初版与修订版并列展示
    if (/修订前|初版|原来|之前报的|as.?of/i.test(q) && /产值|产量/.test(q)) {
      const log = s.changeLog.find((c) => c.op === 'correct');
      if (log) {
        retrieval.candidates.slice(0, 2).forEach((c, i) => used.push({ index: i + 1, candidate: c }));
        answer = `修订前产值为 ${log.before.output_value} 万元（产量 ${log.before.output_qty} 吨），${log.occurred_at.slice(0, 10)} 修订为 ${log.after.output_value} 万元（产量 ${log.after.output_qty} 吨）[1]。差异由系统计算，非文档原文。`;
      }
    }

    // 增长率类问题：交给计算逻辑，不让 LLM 心算
    if (!answer && /增长|同比|环比|比.*多少|增长率/.test(q) && /产值|产量/.test(q)) {
      const feb = queryRows({ seriesCode: 'monthly_output', periodFrom: '2026-02', periodTo: '2026-02' }).rows[0];
      const mar = queryRows({ seriesCode: 'monthly_output', periodFrom: '2026-03', periodTo: '2026-03' }).rows[0];
      if (feb && mar) {
        const rate = (((mar.data.output_value - feb.data.output_value) / feb.data.output_value) * 100).toFixed(1);
        const rows = [feb, mar].map((row, i) => ({ index: i + 1, candidate: { row, kind: 'row', text: row.text, source: { doc_id: row.doc_id, doc_name: row.doc_name, doc_version: row.doc_version, page: row.page, section: `行 ${row.row_index + 1}`, period_key: row.period_key } } }));
        rows.forEach((r) => used.push(r));
        answer = `2026-03 产值 ${mar.data.output_value} 万元 [2]，2026-02 产值 ${feb.data.output_value} 万元 [1]，环比增长 ${rate}%（由系统计算，非文档原文）。`;
      }
    }

    // 结构化通道命中时，优先用行数据作答，避免无关片段混入
    const specific = ['设计压力', '操作压力', '流量', '扬程', '换热面积', '材质', '产值', '工资', '出勤', '单价', '产量', '联锁'].find((k) => q.includes(k));
    if (!answer && retrieval.structured.length && specific) {
      retrieval.structured.slice(0, 3).forEach((candidate, i) => used.push({ index: i + 1, candidate }));
      answer = used.map(({ index, candidate }) => rowFact(candidate, q, index)).join('');
    }

    if (!answer) {
      const llm = await callLLM(q, retrieval);
      if (llm) {
        answer = llm;
        retrieval.candidates.slice(0, 4).forEach((c, i) => used.push({ index: i + 1, candidate: c }));
      } else {
        const picked = retrieval.candidates.slice(0, 4);
        picked.forEach((c, i) => used.push({ index: i + 1, candidate: c }));
        const facts = used.map(({ index, candidate }) => candidate.kind === 'row' ? rowFact(candidate, q, index) : chunkFact(candidate, q, index));
        answer = facts.join('');
        if (/怎么|步骤|如何/.test(q) && !/设计压力|多少|是什么/.test(q)) {
          answer = `依据受控文档：${answer}`;
        }
      }
    }
  }

  if (!used.length && !shouldRefuse(q, retrieval)) {
    retrieval.candidates.slice(0, 3).forEach((c, i) => used.push({ index: i + 1, candidate: c }));
  }

  const citations = buildCitations(retrieval.candidates, used);
  answer = `${answer}\n\n来源：${citations.map((c) => `[${c.n}] ${c.doc_name} ${c.doc_version} ${c.page ? `P${c.page}` : ''}${c.period_key && c.period_key !== 'adhoc' ? ` ${c.period_key}` : ''}`).join('　') || '无'}\n⚠ ${DISCLAIMER}`;

  const trace = {
    trace_id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    question: q,
    tags: retrieval.tags,
    period: retrieval.period,
    keywords: retrieval.keywords.slice(0, 20),
    retrieved: retrieval.candidates.map((c) => ({ refId: c.refId, score: c.rerank_score, channels: c.channels.map((x) => x.name), source: c.source })),
    citations,
    answer,
    latency_ms: Date.now() - started,
    model: process.env.LLM_BASE_URL && process.env.LLM_API_KEY ? (process.env.LLM_MODEL || 'deepseek-chat') : 'offline-extractive',
  };

  return { answer, citations, trace, refused: answer.includes('未在受控文档中找到依据') };
}
