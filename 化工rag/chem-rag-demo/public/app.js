const $ = (selector) => document.querySelector(selector);
const state = {
  bootstrap: null,
  view: 'chat',
  messages: [],
  citations: [],
  activeCite: null,
  activeSeries: null,
  activeRelationId: null,
  mappings: [],
  traces: [],
  activeTrace: null,
};

const QUICK = [
  'P-101A 的设计压力是多少？',
  'T-101 的设计压力是多少？',
  'FV-101 附近有哪些联锁？',
  '开工升温步骤是什么？',
  '2026年3月产值是多少？',
  '2026年3月产值比2月增长多少？',
  '修订前的产值是多少？',
  '装置明年计划产量是多少？',
];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderText(text) {
  return esc(text).replace(/\[(\d+)\]/g, '<button class="cite-tag" data-cite="$1">[$1]</button>');
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
  return response.json();
}

async function init() {
  try {
    const health = await api('/api/health');
    $('#statusDot').classList.toggle('off', !health.ok);
  } catch {
    $('#statusDot').classList.add('off');
  }
  state.bootstrap = await api('/api/bootstrap');
  $('#modeBadge').textContent = state.bootstrap.mode === 'offline-extractive' ? '离线演示模式' : 'LLM 增强模式';
  renderQuick();
  renderSeries();
  renderRelationList();
  fillRelationSelects();
  await loadTraces();
  bindEvents();
}

function renderQuick() {
  $('#quickList').innerHTML = QUICK.map((q) => `<button type="button">${esc(q)}</button>`).join('');
  $('#quickList').onclick = (event) => {
    if (event.target.tagName === 'BUTTON') ask(event.target.textContent);
  };
}

function bindTabs() {
  $('#tabs').onclick = async (event) => {
    const tab = event.target.closest('.tab');
    if (!tab) return;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab.dataset.view}`));
    state.view = tab.dataset.view;
    if (state.view === 'traces') await loadTraces();
    if (state.view === 'relations') renderGraph();
  };
}

function bindEvents() {
  bindTabs();
  $('#chatForm').onsubmit = (event) => {
    event.preventDefault();
    const input = $('#questionInput');
    const question = input.value.trim();
    if (!question) return;
    input.value = '';
    ask(question);
  };
  $('#clearChat').onclick = () => { $('#messages').innerHTML = ''; state.messages = []; state.citations = []; renderCitations(); };
  $('#messages').onclick = (event) => {
    const tag = event.target.closest('.cite-tag');
    if (tag) selectCitation(Number(tag.dataset.cite));
  };
  $('#seriesList').onclick = (event) => {
    const item = event.target.closest('.series-item');
    if (item) selectSeries(Number(item.dataset.id));
  };
  $('#loadRows').onclick = loadRows;
  $('#versionMode').onchange = () => { $('#asOf').hidden = $('#versionMode').value !== 'asof'; };
  $('#rowTable').onclick = (event) => {
    const row = event.target.closest('tr[data-row]');
    if (row) showRowDetail(Number(row.dataset.row));
  };
  $('#relationList').onclick = (event) => {
    const item = event.target.closest('.relation-item');
    if (item) selectRelation(Number(item.dataset.id));
  };
  $('#newRelation').onclick = () => selectRelation(null);
  $('#addMapping').onclick = () => { state.mappings.push({ from: '', normalizer: 'none', to: '' }); renderMappings(); };
  $('#previewRel').onclick = previewRelation;
  $('#saveRel').onclick = saveRelation;
  $('#reviewRel').onclick = reviewRelation;
  $('#traceList').onclick = (event) => {
    const item = event.target.closest('.trace-item');
    if (item) selectTrace(item.dataset.id);
  };
  $('#drawerClose').onclick = closeDrawer;
  $('#drawerBackdrop').onclick = closeDrawer;
}

function closeDrawer() { $('#drawer').hidden = true; $('#drawerBackdrop').hidden = true; }
function openDrawer(html) { $('#drawerContent').innerHTML = html; $('#drawer').hidden = false; $('#drawerBackdrop').hidden = false; }

/* ---------------- 聊天 ---------------- */
function appendMessage(role, text = '') {
  const id = `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  wrap.dataset.id = id;
  wrap.innerHTML = role === 'user'
    ? `<div class="bubble">${esc(text)}</div>`
    : `<div class="bubble typing"></div><div class="foot"></div>`;
  $('#messages').appendChild(wrap);
  $('#messages').scrollTop = $('#messages').scrollHeight;
  state.messages.push({ id, role, raw: text });
  return wrap;
}

async function ask(question) {
  appendMessage('user', question);
  const wrap = appendMessage('assistant');
  const bubble = wrap.querySelector('.bubble');
  const foot = wrap.querySelector('.foot');
  const sendBtn = $('#sendBtn');
  sendBtn.disabled = true;
  sendBtn.textContent = '生成中';
  let raw = '';
  try {
    const response = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }),
    });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (buffer.includes('\n\n')) {
        const index = buffer.indexOf('\n\n');
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let eventName = 'message';
        let data = null;
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) eventName = line.slice(7);
          if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
        }
        if (!data) continue;
        if (eventName === 'meta') {
          state.citations = data.citations || [];
          foot.innerHTML = `<span>模式：${esc(data.model)}</span><span>识别位号：${data.tags?.length ? data.tags.map(esc).join('、') : '无'}</span><button class="ghost-btn" data-feedback="up">👍</button><button class="ghost-btn" data-feedback="down">👎</button>`;
          renderCitations();
        }
        if (eventName === 'delta') {
          raw += data.text;
          bubble.innerHTML = renderText(raw);
          bubble.classList.add('typing');
          $('#messages').scrollTop = $('#messages').scrollHeight;
        }
        if (eventName === 'done') bubble.classList.remove('typing');
      }
    }
  } catch (error) {
    bubble.classList.remove('typing');
    bubble.textContent = `请求失败：${error.message}`;
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = '发送';
    const msg = state.messages.find((m) => m.id === wrap.dataset.id);
    if (msg) msg.raw = raw;
    await loadTraces();
  }
}

function renderCitations() {
  const panel = $('#citationPanel');
  if (!state.citations.length) {
    panel.className = 'citation-panel empty';
    panel.textContent = '点击答案中的 [n] 角标查看来源片段';
    return;
  }
  panel.className = 'citation-panel';
  panel.innerHTML = state.citations.map((c) => `
    <div class="cite-card ${state.activeCite === c.n ? 'active' : ''}" data-cite="${c.n}">
      <div class="cite-no">来源 [${c.n}]</div>
      <div class="cite-src">${esc(c.doc_name)}</div>
      <div class="cite-meta">${esc(c.doc_version)} · ${c.page ? `P${c.page}` : '—'} · ${esc(c.section || '')} ${c.period_key && c.period_key !== 'adhoc' ? `· ${esc(c.period_key)}` : ''}</div>
      <div class="cite-text">${esc(c.text)}</div>
    </div>`).join('');
}

function selectCitation(n) {
  state.activeCite = n;
  document.querySelectorAll('.cite-tag').forEach((tag) => tag.classList.toggle('active', Number(tag.dataset.cite) === n));
  renderCitations();
}

/* ---------------- 表格数据 ---------------- */
function renderSeries() {
  $('#seriesList').innerHTML = state.bootstrap.series.map((s) => `
    <button class="series-item" data-id="${s.series_id}">
      <div class="name"><span class="badge ${esc(s.cadence)}">${esc(s.cadence)}</span> ${esc(s.series_name)}</div>
      <div class="meta">${s.instance_count} 个实例 · ${s.row_count} 行 · ${esc(s.owner)}</div>
    </button>`).join('');
}

async function selectSeries(id) {
  state.activeSeries = state.bootstrap.series.find((s) => s.series_id === id);
  document.querySelectorAll('.series-item').forEach((item) => item.classList.toggle('active', Number(item.dataset.id) === id));
  const daily = state.activeSeries.cadence === 'daily';
  $('#periodFrom').value = daily ? '2026-03-01' : '';
  $('#periodTo').value = daily ? '2026-03-10' : '';
  $('#tableTitle').textContent = state.activeSeries.series_name;
  $('#tableSub').textContent = `${state.activeSeries.type_code} · ${state.activeSeries.unit} · 责任人 ${state.activeSeries.owner}`;
  await loadRows();
}

async function loadRows() {
  if (!state.activeSeries) return;
  const body = { seriesId: state.activeSeries.series_id, limit: 500 };
  if ($('#periodFrom').value) body.periodFrom = $('#periodFrom').value;
  if ($('#periodTo').value) body.periodTo = $('#periodTo').value;
  if ($('#versionMode').value === 'asof') body.asOf = $('#asOf').value.replace('T', ' ') + ':00Z';
  try {
    const result = await api('/api/table/query', { method: 'POST', body: JSON.stringify(body) });
    const rows = result.rows;
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r.data)))].slice(0, 10);
    $('#rowTable thead').innerHTML = `<tr><th>周期</th><th>版本</th>${keys.map((k) => `<th>${esc(k)}</th>`).join('')}</tr>`;
    $('#rowTable tbody').innerHTML = rows.length
      ? rows.map((r) => `<tr data-row="${r.row_id}"><td>${esc(r.period_key)}</td><td>V${r.row_version}</td>${keys.map((k) => `<td>${esc(r.data[k])}</td>`).join('')}</tr>`).join('')
      : '<tr><td colspan="20" class="empty">该条件下没有数据</td></tr>';
    $('#rowDetail').innerHTML = `<div class="empty-state">共 ${result.total} 行。点击任意行查看出处与版本历史。</div>`;
  } catch (error) {
    $('#rowTable tbody').innerHTML = `<tr><td class="empty">${esc(error.message)}</td></tr>`;
  }
}

async function showRowDetail(rowId) {
  try {
    const detail = await api(`/api/rows/${rowId}/history`);
    const row = detail.row;
    $('#rowDetail').innerHTML = `
      <strong style="font-size:15px">${esc(row.text)}</strong>
      <div class="kv">
        <span class="k">来源文档</span><span>${esc(row.doc_name)}</span>
        <span class="k">版本 / 页码</span><span>${esc(row.doc_version)} · P${row.page ?? '-'}</span>
        <span class="k">周期</span><span>${esc(row.period_key)}</span>
        <span class="k">生效区间</span><span>${esc(row.valid_from)} → ${esc(row.valid_to || '仍有效')}</span>
        <span class="k">当前版本</span><span>${row.is_current ? '是' : '否（已被替代）'}</span>
      </div>
      <div class="panel-title">版本链</div>
      ${detail.versions.map((v) => `<div class="version-line ${v.is_current ? '' : 'old'}">行 ${v.row_id} · V${v.row_version} · ${esc(v.change_type)} · ${esc(v.doc_version)}</div>`).join('')}
      ${detail.changes.length ? `<div class="panel-title" style="margin-top:14px">变更原因</div>${detail.changes.map((c) => `<div class="version-line">${esc(c.actor)}：${esc(c.reason)}（${esc(c.occurred_at.slice(0, 10))}）</div>`).join('')}` : ''}
      <button class="ghost-btn" id="showRaw" style="margin-top:14px">查看原始 JSON</button>`;
    $('#showRaw').onclick = () => openDrawer(`<h3>原始行数据</h3><pre class="json">${esc(JSON.stringify(detail, null, 2))}</pre>`);
  } catch (error) {
    $('#rowDetail').innerHTML = `<div class="empty-state">${esc(error.message)}</div>`;
  }
}

/* ---------------- 关系配置 ---------------- */
function renderRelationList() {
  $('#relationList').innerHTML = state.bootstrap.relations.map((r) => `
    <button class="relation-item" data-id="${r.rel_def_id}">
      <div class="name">${esc(r.name)}</div>
      <div class="meta">${r.status === 'enabled' ? '已启用' : '待复核'} · ${esc(r.semantics)} · ${esc(r.time_align)}</div>
    </button>`).join('');
}

function fillRelationSelects() {
  const options = state.bootstrap.series.map((s) => `<option value="${s.series_id}">${esc(s.series_name)}</option>`).join('');
  $('#relFrom').innerHTML = options;
  $('#relTo').innerHTML = options;
  renderMappings();
}

function columnOptions(seriesId) {
  const series = state.bootstrap.series.find((s) => String(s.series_id) === String(seriesId));
  const schema = state.bootstrap.schemaRegistry.find((s) => s.type_code === series?.type_code);
  return (schema?.column_defs || []).map((c) => `<option value="${esc(c.key)}">${esc(c.label)} (${esc(c.key)})</option>`).join('');
}

function renderMappings() {
  $('#mappingRows').innerHTML = state.mappings.map((m, i) => `
    <div class="mapping-row">
      <select data-i="${i}" data-k="from">${columnOptions($('#relFrom').value).replace(`value="${m.from}"`, `value="${m.from}" selected`)}</select>
      <select data-i="${i}" data-k="normalizer">
        ${['none', 'tag', 'day_to_month'].map((n) => `<option value="${n}" ${m.normalizer === n ? 'selected' : ''}>${n}</option>`).join('')}
      </select>
      <select data-i="${i}" data-k="to">${columnOptions($('#relTo').value).replace(`value="${m.to}"`, `value="${m.to}" selected`)}</select>
      <button type="button" data-remove="${i}">×</button>
    </div>`).join('');
  $('#mappingRows').onchange = (event) => {
    const select = event.target.closest('select');
    if (!select) return;
    state.mappings[Number(select.dataset.i)][select.dataset.k] = select.value;
  };
  $('#mappingRows').onclick = (event) => {
    const button = event.target.closest('[data-remove]');
    if (button) { state.mappings.splice(Number(button.dataset.remove), 1); renderMappings(); }
  };
  $('#relFrom').onchange = renderMappings;
  $('#relTo').onchange = renderMappings;
}

function selectRelation(id) {
  state.activeRelationId = id;
  document.querySelectorAll('.relation-item').forEach((item) => item.classList.toggle('active', Number(item.dataset.id) === id));
  const rel = state.bootstrap.relations.find((r) => r.rel_def_id === id);
  $('#relStatus').textContent = rel ? (rel.status === 'enabled' ? '已启用' : '待复核') : '新建';
  $('#relStatus').className = `status-pill ${rel?.status === 'enabled' ? 'on' : rel ? 'pending' : ''}`;
  $('#relName').value = rel?.name || '';
  $('#relSemantics').value = rel?.semantics || 'derived_from';
  $('#relFrom').value = rel?.from_series || state.bootstrap.series[3].series_id;
  $('#relTo').value = rel?.to_series || state.bootstrap.series[4].series_id;
  $('#relAlign').value = rel?.time_align || 'same_period';
  $('#relCard').value = rel?.cardinality || 'N:1';
  $('#relSum').value = (rel?.agg_rule?.sum || []).join(', ');
  $('#relAvg').value = (rel?.agg_rule?.avg || []).join(', ');
  state.mappings = JSON.parse(JSON.stringify(rel?.join_keys || []));
  renderMappings();
  $('#previewResult').innerHTML = '';
  renderGraph();
}

function collectRelation() {
  const split = (v) => v.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  return {
    rel_def_id: state.activeRelationId || undefined,
    name: $('#relName').value || '未命名关系',
    from_series: Number($('#relFrom').value),
    to_series: Number($('#relTo').value),
    join_keys: state.mappings,
    time_align: $('#relAlign').value,
    agg_rule: { sum: split($('#relSum').value), avg: split($('#relAvg').value), group_by: ['unit', 'period_key'] },
    semantics: $('#relSemantics').value,
    cardinality: $('#relCard').value,
    status: 'pending',
    enabled: false,
  };
}

async function saveRelation() {
  try {
    const def = collectRelation();
    const saved = await api('/api/relations', { method: 'POST', body: JSON.stringify(def) });
    state.activeRelationId = saved.rel_def_id;
    const rel = state.bootstrap.relations.find((r) => r.rel_def_id === saved.rel_def_id);
    if (rel) Object.assign(rel, saved); else state.bootstrap.relations.push(saved);
    renderRelationList();
    $('#relStatus').textContent = '待复核';
    $('#relStatus').className = 'status-pill pending';
    alert(`关系定义已保存：${saved.name}`);
  } catch (error) { alert(error.message); }
}

async function reviewRelation() {
  if (!state.activeRelationId) return alert('请先保存关系定义');
  try {
    const rel = await api(`/api/relations/${state.activeRelationId}/review`, { method: 'POST', body: JSON.stringify({ reviewer: 'demo-user', approve: true }) });
    const local = state.bootstrap.relations.find((r) => r.rel_def_id === rel.rel_def_id);
    if (local) Object.assign(local, rel);
    renderRelationList(); renderGraph();
    $('#relStatus').textContent = '已启用';
    $('#relStatus').className = 'status-pill on';
    alert('关系已复核启用');
  } catch (error) { alert(error.message); }
}

async function previewRelation() {
  try {
    let id = state.activeRelationId;
    if (!id) {
      const saved = await api('/api/relations', { method: 'POST', body: JSON.stringify(collectRelation()) });
      id = state.activeRelationId = saved.rel_def_id;
      state.bootstrap.relations.push(saved);
      renderRelationList();
    }
    const result = await api(`/api/relations/${id}/preview`, { method: 'POST', body: '{}' });
    $('#previewResult').innerHTML = `
      <div class="hit">命中率 ${(result.hit_rate * 100).toFixed(0)}%（${result.from_rows} 条源行）</div>
      <div class="panel-title">样例结果</div>
      <pre class="json">${esc(JSON.stringify(result.samples.slice(0, 3), null, 2))}</pre>
      <div class="panel-title">聚合预览</div>
      <pre class="json">${esc(JSON.stringify(result.preview_rows, null, 2))}</pre>`;
  } catch (error) { $('#previewResult').textContent = error.message; }
}

function renderGraph() {
  const svg = $('#relationGraph');
  if (!svg || !state.bootstrap) return;
  const series = state.bootstrap.series;
  const nodes = series.map((s, i) => {
    const angle = (i / series.length) * Math.PI * 2 - Math.PI / 2;
    return { id: s.series_id, name: s.series_name, x: 160 + 118 * Math.cos(angle), y: 186 + 118 * Math.sin(angle) };
  });
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const edges = state.bootstrap.relations.map((r) => {
    const a = byId[r.from_series]; const b = byId[r.to_series];
    return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${r.enabled ? '#4f46e5' : '#f59e0b'}" stroke-width="2" ${r.enabled ? '' : 'stroke-dasharray="5 4"'} />`;
  }).join('');
  svg.innerHTML = edges + nodes.map((n) => `
    <g data-node="${n.id}" style="cursor:pointer">
      <circle cx="${n.x}" cy="${n.y}" r="22" fill="#eef2ff" stroke="#4f46e5" />
      <text x="${n.x}" y="${n.y + 3}" text-anchor="middle" font-weight="800" fill="#3730a3">S${n.id}</text>
      <text x="${n.x}" y="${n.y + 36}" text-anchor="middle">${esc(n.name.slice(0, 9))}</text>
    </g>`).join('');
  svg.onclick = (event) => {
    const node = event.target.closest('[data-node]');
    if (!node) return;
    switchView('tables');
    selectSeries(Number(node.dataset.node));
  };
}

function switchView(view) {
  document.querySelector(`.tab[data-view="${view}"]`)?.click();
}

/* ---------------- 链路追踪 ---------------- */
async function loadTraces() {
  try {
    state.traces = await api('/api/traces');
    $('#traceList').innerHTML = state.traces.length ? state.traces.map((t) => `
      <button class="trace-item" data-id="${esc(t.trace_id)}">
        <div class="name">${esc(t.question.slice(0, 30))}</div>
        <div class="meta">${esc(t.at.slice(11, 19))} · ${t.latency_ms}ms · ${t.tags.length} 个位号</div>
      </button>`).join('') : '<div class="empty">还没有问答记录</div>';
  } catch { /* ignore */ }
}

function selectTrace(id) {
  state.activeTrace = state.traces.find((t) => t.trace_id === id);
  document.querySelectorAll('.trace-item').forEach((item) => item.classList.toggle('active', item.dataset.id === id));
  const t = state.activeTrace;
  if (!t) return;
  $('#traceDetail').innerHTML = `
    <h3 style="margin:0">${esc(t.question)}</h3>
    <div class="muted" style="font-size:12px">${esc(t.trace_id)} · ${esc(t.at)} · ${t.latency_ms} ms · ${esc(t.model)}</div>
    <div class="trace-block"><h4>问题理解</h4><div class="trace-chips">
      ${(t.tags || []).map((x) => `<span class="chip">位号 ${esc(x)}</span>`).join('')}
      ${t.period ? `<span class="chip">周期 ${esc(t.period.label)}</span>` : ''}
      ${(t.keywords || []).slice(0, 8).map((x) => `<span class="chip">${esc(x)}</span>`).join('')}
    </div></div>
    <div class="trace-block"><h4>召回与重排</h4><div class="table-wrap" style="max-height:240px">
      <table><thead><tr><th>片段</th><th>得分</th><th>通道</th><th>来源</th></tr></thead><tbody>
      ${t.retrieved.map((r) => `<tr><td>${esc(r.refId)}</td><td>${r.score}</td><td>${r.channels.join('+')}</td><td>${esc(r.source.doc_name)} ${esc(r.source.doc_version)}</td></tr>`).join('')}
      </tbody></table></div></div>
    <div class="trace-block"><h4>最终答案</h4><div class="trace-answer">${esc(t.answer)}</div></div>
    <div class="trace-block"><h4>引用</h4><pre class="json">${esc(JSON.stringify(t.citations, null, 2))}</pre></div>`;
}

init();
