import { embed } from './embed.js';
import { sha256, dateKeys } from './util.js';

function col(key, label, type, extra = {}) {
  return { key, label, type, ...extra };
}

export function buildSeed() {
  const schemaRegistry = [
    {
      type_code: 'sop',
      type_name: '操作规程 SOP',
      schema_version: 1,
      column_defs: [col('section', '章节', 'string'), col('page', '页码', 'number'), col('text', '正文', 'text')],
      natural_keys: ['section'],
    },
    {
      type_code: 'equipment_datasheet',
      type_name: '设备数据表',
      schema_version: 2,
      column_defs: [
        col('tag', '位号', 'string', { required: true, canonical: 'tag_code', indexed: true }),
        col('name', '设备名称', 'string'),
        col('type', '设备类型', 'string'),
        col('design_pressure', '设计压力', 'number', { unit: 'MPa', canonical: 'design_pressure' }),
        col('operating_pressure', '操作压力', 'number', { unit: 'MPa' }),
        col('flow', '流量', 'number', { unit: 'm³/h' }),
        col('head', '扬程', 'number', { unit: 'm' }),
        col('area', '换热面积', 'number', { unit: 'm²' }),
        col('material', '材质', 'string'),
        col('design_temp', '设计温度', 'number', { unit: '℃' }),
      ],
      natural_keys: ['tag'],
    },
    {
      type_code: 'interlock_list',
      type_name: '联锁清单',
      schema_version: 1,
      column_defs: [
        col('code', '联锁编号', 'string', { required: true }),
        col('trigger', '触发条件', 'string'),
        col('action', '动作', 'string'),
        col('target_tag', '被控位号', 'string'),
        col('sil', 'SIL 等级', 'string'),
      ],
      natural_keys: ['code'],
    },
    {
      type_code: 'daily_production',
      type_name: '日生产报表',
      schema_version: 1,
      column_defs: [
        col('period_key', '日期', 'string', { required: true }),
        col('unit', '装置', 'string'),
        col('shift', '班次', 'string'),
        col('output_qty', '原油加工量', 'number', { unit: '吨' }),
        col('feed_qty', '进料量', 'number', { unit: '吨' }),
        col('energy_kwh', '能耗', 'number', { unit: 'kWh' }),
      ],
      natural_keys: ['period_key', 'unit', 'shift'],
    },
    {
      type_code: 'monthly_output',
      type_name: '月产值表',
      schema_version: 2,
      column_defs: [
        col('period_key', '月份', 'string', { required: true }),
        col('unit', '装置', 'string'),
        col('output_qty', '产量', 'number', { unit: '吨' }),
        col('unit_price', '单价', 'number', { unit: '元/吨' }),
        col('output_value', '产值', 'number', { unit: '万元' }),
      ],
      natural_keys: ['period_key', 'unit'],
    },
    {
      type_code: 'monthly_salary',
      type_name: '人员工资表',
      schema_version: 1,
      column_defs: [
        col('period_key', '月份', 'string', { required: true }),
        col('emp_no', '工号', 'string', { required: true }),
        col('name', '姓名', 'string'),
        col('dept', '部门', 'string'),
        col('salary', '工资', 'number', { unit: '元' }),
        col('attendance', '出勤天数', 'number', { unit: '天' }),
      ],
      natural_keys: ['period_key', 'emp_no'],
    },
  ];

  const series = [
    { series_id: 1, series_code: 'sop', type_code: 'sop', series_name: '操作规程 SOP', unit: '常减压装置', dept: '工艺', cadence: 'adhoc', owner: '王工', schema_version: 1 },
    { series_id: 2, series_code: 'equipment_datasheet', type_code: 'equipment_datasheet', series_name: '设备数据表', unit: '常减压装置', dept: '设备', cadence: 'adhoc', owner: '李工', schema_version: 2 },
    { series_id: 3, series_code: 'interlock_list', type_code: 'interlock_list', series_name: '联锁清单', unit: '常减压装置', dept: '仪表', cadence: 'adhoc', owner: '赵工', schema_version: 1 },
    { series_id: 4, series_code: 'daily_production', type_code: 'daily_production', series_name: '常减压装置-日生产报表', unit: '常减压装置', dept: '生产', cadence: 'daily', owner: '张主任', schema_version: 1 },
    { series_id: 5, series_code: 'monthly_output', type_code: 'monthly_output', series_name: '常减压装置-月产值表', unit: '常减压装置', dept: '计划', cadence: 'monthly', owner: '孙工', schema_version: 2 },
    { series_id: 6, series_code: 'monthly_salary', type_code: 'monthly_salary', series_name: '人员工资表', unit: '全厂', dept: '人力', cadence: 'monthly', owner: '周工', schema_version: 1 },
  ];

  const instances = [];
  const rows = [];
  const chunks = [];
  const entityRelations = [];
  const audit = [];
  let instanceSeq = 0;
  let rowSeq = 0;
  let chunkSeq = 0;

  const entities = [
    { entity_id: 1, entity_type: 'tag', canonical_code: 'T-101', alias_codes: ['T101', '塔101', '常压塔', '常压精馏塔'], display_name: '常压精馏塔', unit: '常减压装置' },
    { entity_id: 2, entity_type: 'tag', canonical_code: 'P-101A', alias_codes: ['P101A', '进料泵101A'], display_name: '常压塔进料泵', unit: '常减压装置' },
    { entity_id: 3, entity_type: 'tag', canonical_code: 'FV-101', alias_codes: ['FV101', '塔底调节阀'], display_name: '塔底流量调节阀', unit: '常减压装置' },
    { entity_id: 4, entity_type: 'tag', canonical_code: 'E-102', alias_codes: ['E102', '换热器102'], display_name: '原油换热器', unit: '常减压装置' },
    { entity_id: 5, entity_type: 'interlock', canonical_code: 'ESD-101', alias_codes: ['ESD101'], display_name: '塔压力联锁', unit: '常减压装置' },
    { entity_id: 6, entity_type: 'person', canonical_code: 'E001', alias_codes: ['张伟'], display_name: '张伟', unit: '全厂' },
    { entity_id: 7, entity_type: 'person', canonical_code: 'E002', alias_codes: ['刘芳'], display_name: '刘芳', unit: '全厂' },
    { entity_id: 8, entity_type: 'person', canonical_code: 'E003', alias_codes: ['陈强'], display_name: '陈强', unit: '全厂' },
    { entity_id: 9, entity_type: 'person', canonical_code: 'E004', alias_codes: ['杨敏'], display_name: '杨敏', unit: '全厂' },
  ];

  const entityAttrHistory = [
    { entity_id: 8, attr_key: 'dept', value: '常减压', valid_from: '2026-01-01T00:00:00Z', valid_to: '2026-03-01T00:00:00Z' },
    { entity_id: 8, attr_key: 'dept', value: '工艺', valid_from: '2026-03-01T00:00:00Z', valid_to: null },
  ];

  function addInstance(base) {
    instanceSeq += 1;
    const inst = {
      instance_id: instanceSeq,
      version_seq: 1,
      is_latest: true,
      superseded_by: null,
      effective_from: '2026-03-01',
      obsolete: false,
      status: 'reviewed',
      acl: ['process-team', 'operator'],
      period_key: 'adhoc',
      period_start: '2026-03-01',
      period_end: '2026-03-31',
      confidence: 1,
      ...base,
    };
    inst.source_hash = sha256(`${inst.doc_id || inst.series_id}-${inst.period_key}-${inst.version_seq}`);
    instances.push(inst);
    return inst;
  }

  function addChunk(inst, text, extra = {}) {
    chunkSeq += 1;
    const chunk = {
      chunk_id: `chunk-${chunkSeq}`,
      instance_id: inst.instance_id,
      doc_id: inst.doc_id,
      doc_name: inst.doc_name,
      doc_version: inst.doc_version,
      page: inst.page,
      section: inst.section || '',
      doc_type: inst.type_code,
      unit: inst.unit,
      period_key: inst.period_key,
      obsolete: inst.obsolete,
      tags: inst.tags || [],
      acl: inst.acl,
      text,
      ...extra,
    };
    chunk.embedding = embed(text);
    chunks.push(chunk);
    return chunk;
  }

  function addRow(inst, data, opts = {}) {
    rowSeq += 1;
    const row = {
      row_id: rowSeq,
      instance_id: inst.instance_id,
      series_id: inst.series_id,
      period_key: inst.period_key,
      row_index: opts.row_index ?? rows.filter((r) => r.instance_id === inst.instance_id).length,
      doc_id: inst.doc_id,
      doc_name: inst.doc_name,
      doc_version: inst.doc_version,
      page: inst.page,
      unit: data.unit || inst.unit,
      tag_codes: opts.tags || [],
      data,
      canonical: {},
      valid_from: opts.valid_from || '2026-03-01T00:00:00Z',
      valid_to: opts.valid_to || null,
      is_current: opts.is_current !== false,
      row_version: inst.version_seq,
      change_type: opts.change_type || 'insert',
      source_hash: sha256(JSON.stringify(data)),
      reviewed: true,
      text: opts.text || Object.entries(data).map(([k, v]) => `${k}=${v}`).join('，'),
      evidence: { doc_id: inst.doc_id, doc_version: inst.doc_version, page: inst.page, row_index: opts.row_index ?? 0 },
    };
    rows.push(row);
    return row;
  }

  // ---------- SOP 文本 ----------
  const sop = addInstance({
    series_id: 1, type_code: 'sop', doc_id: 'sop-001', doc_name: '常减压装置开工操作规程',
    doc_version: 'V1.8', page: 3, section: '3.1 开工前检查',
    tags: ['T-101', 'P-101A'],
    text: '开工前确认 T-101（常压精馏塔）及 P-101A（进料泵）具备投用条件。检查安全阀校验在有效期内，关闭所有导淋，氮气置换合格，氧含量小于 1%。确认 FV-101 处于手动关闭位置，联锁 ESD-101 已投入且旁路挂牌解除。',
  });
  addChunk(sop, `${sop.section}：${sop.text}`);

  const sop2 = addInstance({
    series_id: 1, type_code: 'sop', doc_id: 'sop-001', doc_name: '常减压装置开工操作规程',
    doc_version: 'V1.8', page: 12, section: '3.2 反应器升温',
    tags: ['T-101', 'FV-101', 'ESD-101'],
    text: 'T-101 的设计压力为 1.0 MPa，操作压力控制在 0.3 MPa 左右。升温步骤：1）启动 P-101A 建立塔底循环；2）以不超过 20 ℃/h 的速率升温；3）当塔顶温度达到 110 ℃时投用 FV-101 自动调节。若 T-101 压力超过 1.2 MPa，联锁 ESD-101 动作，关闭 FV-101，立即停止升温并汇报值班长。',
  });
  addChunk(sop2, `${sop2.section}：${sop2.text}`);

  const sop3 = addInstance({
    series_id: 1, type_code: 'sop', doc_id: 'sop-001', doc_name: '常减压装置开工操作规程',
    doc_version: 'V1.8', page: 18, section: '4.1 异常处置',
    tags: ['P-101A', 'ESD-102'],
    text: 'P-101A 电流过载或振动超过 7.1 mm/s 时，联锁 ESD-102 动作停泵，切换至备用泵 P-101B。严禁在未查明原因前强行复位联锁。异常处置完成后须在交接班记录中写明时间、位号与处理人。',
  });
  addChunk(sop3, `${sop3.section}：${sop3.text}`);

  // ---------- 设备数据表 ----------
  const equip = addInstance({
    series_id: 2, type_code: 'equipment_datasheet', doc_id: 'equip-001', doc_name: '常减压装置设备数据表',
    doc_version: 'V2.1', page: 47, section: '设备一览表', tags: ['T-101', 'P-101A', 'E-102'],
    text: '设备数据表：T-101 常压精馏塔，设计压力 1.0 MPa，操作压力 0.3 MPa，设计温度 200 ℃，材质 Q345R；P-101A 离心泵，流量 120 m³/h，扬程 45 m，设计压力 1.6 MPa，材质 304；E-102 换热器，换热面积 120 m²，设计压力 2.5 MPa。',
  });
  const equipRows = [
    { tag: 'T-101', name: '常压精馏塔', type: '塔', design_pressure: 1.0, pressure_unit: 'MPa', operating_pressure: 0.3, design_temp: 200, material: 'Q345R', medium: '原油' },
    { tag: 'P-101A', name: '常压塔进料泵', type: '离心泵', design_pressure: 1.6, pressure_unit: 'MPa', flow: 120, flow_unit: 'm³/h', head: 45, head_unit: 'm', material: '304' },
    { tag: 'E-102', name: '原油换热器', type: '管壳式换热器', design_pressure: 2.5, pressure_unit: 'MPa', area: 120, area_unit: 'm²', material: 'Q235B' },
  ];
  equipRows.forEach((data, i) => {
    const row = addRow(equip, data, {
      row_index: i, tags: [data.tag],
      text: `${data.tag} ${data.name}，${data.type}，设计压力 ${data.design_pressure} ${data.pressure_unit}${data.flow ? `，流量 ${data.flow} m³/h` : ''}${data.head ? `，扬程 ${data.head} m` : ''}${data.area ? `，换热面积 ${data.area} m²` : ''}，材质 ${data.material}`,
    });
    addChunk(equip, row.text, { tags: [data.tag], row_id: row.row_id, kind: 'row' });
    const e = entities.find((x) => x.canonical_code === data.tag);
    if (e) entityRelations.push({ relation_id: entityRelations.length + 1, from_type: 'row', from_id: row.row_id, to_type: 'entity', to_id: e.entity_id, relation_type: 'references', confidence: 1, evidence: { doc_id: equip.doc_id, page: equip.page } });
  });

  // ---------- 联锁清单 ----------
  const interlock = addInstance({
    series_id: 3, type_code: 'interlock_list', doc_id: 'interlock-001', doc_name: '常减压装置联锁清单',
    doc_version: 'V1.3', page: 8, section: '联锁台账', tags: ['ESD-101', 'ESD-102', 'FV-101', 'P-101A', 'T-101'],
    text: 'ESD-101：T-101 压力大于 1.2 MPa 时关闭 FV-101，SIL2；ESD-102：P-101A 电流过载或振动高时停 P-101A，SIL2。',
  });
  const interlockRows = [
    { code: 'ESD-101', trigger: 'T-101 压力 > 1.2 MPa', action: '关闭 FV-101，停止升温', target_tag: 'FV-101', sil: 'SIL2', related_tag: 'T-101' },
    { code: 'ESD-102', trigger: 'P-101A 电流过载 / 振动 > 7.1 mm/s', action: '停 P-101A，切换备用泵', target_tag: 'P-101A', sil: 'SIL2', related_tag: 'P-101A' },
  ];
  interlockRows.forEach((data, i) => {
    const tags = [data.code, data.target_tag, data.related_tag].filter(Boolean);
    const row = addRow(interlock, data, { row_index: i, tags, text: `${data.code}：${data.trigger}，动作：${data.action}，被控位号 ${data.target_tag}，${data.sil}` });
    addChunk(interlock, row.text, { tags, row_id: row.row_id, kind: 'row' });
  });

  // ---------- 日生产报表 ----------
  const dayKeys = dateKeys('2026-02-26', '2026-03-31');
  dayKeys.forEach((key, dayIndex) => {
    const inst = addInstance({
      series_id: 4, type_code: 'daily_production', doc_id: `prod-${key}`, doc_name: `常减压装置生产日报 ${key}`,
      doc_version: 'V1.0', page: 1, section: '生产日报', period_key: key, period_start: key, period_end: key,
      tags: [], text: `${key} 常减压装置生产日报`,
    });
    const day = Number(key.slice(-2));
    const shifts = [
      { shift: '白班', output_qty: 520 + (day % 5) * 3, feed_qty: 528 + (day % 5) * 3, energy_kwh: 12000 + day * 12 },
      { shift: '夜班', output_qty: 515 + (day % 4) * 2, feed_qty: 522 + (day % 4) * 2, energy_kwh: 11800 + day * 10 },
    ];
    shifts.forEach((s, i) => {
      addRow(inst, { period_key: key, unit: '常减压装置', ...s }, { row_index: i, text: `${key} 常减压装置 ${s.shift} 原油加工量 ${s.output_qty} 吨，进料 ${s.feed_qty} 吨，能耗 ${s.energy_kwh} kWh` });
    });
  });

  // ---------- 月产值表（含一次修订） ----------
  const feb = addInstance({
    series_id: 5, type_code: 'monthly_output', doc_id: 'output-202602', doc_name: '常减压装置月产值表 2026-02',
    doc_version: 'V1.0', page: 1, section: '产值汇总', period_key: '2026-02', period_start: '2026-02-01', period_end: '2026-02-28',
    text: '2026-02 常减压装置产值汇总',
  });
  const febRow = addRow(feb, { period_key: '2026-02', unit: '常减压装置', output_qty: 29600, unit_price: 2760, output_value: 8170 }, { row_index: 0, text: '2026-02 常减压装置产量 29600 吨，单价 2760 元/吨，产值 8170 万元' });
  addChunk(feb, febRow.text, { row_id: febRow.row_id, kind: 'row' });

  const marV1 = addInstance({
    series_id: 5, type_code: 'monthly_output', doc_id: 'output-202603', doc_name: '常减压装置月产值表 2026-03',
    doc_version: 'V1.0', page: 1, section: '产值汇总', period_key: '2026-03', period_start: '2026-03-01', period_end: '2026-03-31',
    text: '2026-03 常减压装置产值汇总（初版）', version_seq: 1, is_latest: false,
  });
  const marV1Row = addRow(marV1, { period_key: '2026-03', unit: '常减压装置', output_qty: 32000, unit_price: 2800, output_value: 8960 }, {
    row_index: 0, valid_from: '2026-03-01T00:00:00Z', valid_to: '2026-03-31T00:00:00Z', is_current: false, change_type: 'insert',
    text: '2026-03 常减压装置产量 32000 吨，单价 2800 元/吨，产值 8960 万元（初版）',
  });

  const marV2 = addInstance({
    series_id: 5, type_code: 'monthly_output', doc_id: 'output-202603', doc_name: '常减压装置月产值表 2026-03',
    doc_version: 'V2.0', page: 1, section: '产值汇总', period_key: '2026-03', period_start: '2026-03-01', period_end: '2026-03-31',
    text: '2026-03 常减压装置产值汇总（修订版）', version_seq: 2, is_latest: true, effective_from: '2026-03-31',
  });
  marV1.superseded_by = marV2.instance_id;
  const marV2Row = addRow(marV2, { period_key: '2026-03', unit: '常减压装置', output_qty: 32500, unit_price: 2800, output_value: 9100 }, {
    row_index: 0, valid_from: '2026-03-31T00:00:00Z', is_current: true, change_type: 'correct',
    text: '2026-03 常减压装置产量 32500 吨，单价 2800 元/吨，产值 9100 万元（修订版）',
  });
  addChunk(marV2, marV2Row.text, { row_id: marV2Row.row_id, kind: 'row' });

  // ---------- 工资表 ----------
  const salaryInst = (month, people) => {
    const inst = addInstance({
      series_id: 6, type_code: 'monthly_salary', doc_id: `salary-${month}`, doc_name: `人员工资表 ${month}`,
      doc_version: 'V1.0', page: 1, section: '工资明细', period_key: month,
      period_start: `${month}-01`, period_end: `${month}-28`, text: `${month} 人员工资明细`,
    });
    people.forEach((p, i) => {
      const row = addRow(inst, { period_key: month, ...p }, {
        row_index: i, tags: [p.emp_no], text: `${month} ${p.emp_no} ${p.name} ${p.dept} 工资 ${p.salary} 元，出勤 ${p.attendance} 天`,
      });
      if (month === '2026-03') addChunk(inst, row.text, { row_id: row.row_id, kind: 'row' });
    });
    return inst;
  };
  salaryInst('2026-02', [
    { emp_no: 'E001', name: '张伟', dept: '常减压', salary: 12800, attendance: 20 },
    { emp_no: 'E002', name: '刘芳', dept: '常减压', salary: 11600, attendance: 20 },
    { emp_no: 'E003', name: '陈强', dept: '常减压', salary: 13200, attendance: 20 },
    { emp_no: 'E004', name: '杨敏', dept: '化验', salary: 10800, attendance: 19 },
  ]);
  salaryInst('2026-03', [
    { emp_no: 'E001', name: '张伟', dept: '常减压', salary: 13000, attendance: 22 },
    { emp_no: 'E002', name: '刘芳', dept: '常减压', salary: 11800, attendance: 22 },
    { emp_no: 'E003', name: '陈强', dept: '工艺', salary: 13600, attendance: 22 },
    { emp_no: 'E004', name: '杨敏', dept: '化验', salary: 11000, attendance: 21 },
  ]);

  const relations = [
    {
      rel_def_id: 1, name: '日生产 → 月产值', from_series: 4, to_series: 5,
      join_keys: [
        { from: 'unit', to: 'unit', normalizer: 'none' },
        { from: 'period_key', to: 'period_key', normalizer: 'day_to_month' },
      ],
      time_align: 'rollup_sum', agg_rule: { sum: ['output_qty'], avg: ['unit_price'], group_by: ['unit', 'period_key'] },
      semantics: 'derived_from', cardinality: 'N:1', enabled: true, status: 'enabled', reviewed_by: '孙工',
    },
    {
      rel_def_id: 2, name: '设备位号 → 联锁', from_series: 2, to_series: 3,
      join_keys: [{ from: 'tag', to: 'target_tag', normalizer: 'tag' }],
      time_align: 'exact', agg_rule: {}, semantics: 'controlled_by', cardinality: '1:N',
      enabled: true, status: 'enabled', reviewed_by: '赵工',
    },
    {
      rel_def_id: 3, name: '月产值 → 人员工资', from_series: 5, to_series: 6,
      join_keys: [{ from: 'period_key', to: 'period_key', normalizer: 'none' }],
      time_align: 'same_period', agg_rule: {}, semantics: 'references', cardinality: '1:N',
      enabled: false, status: 'pending', reviewed_by: null,
    },
  ];

  const changeLog = [
    { change_id: 1, instance_id: marV1.instance_id, row_id: marV1Row.row_id, op: 'insert', before: null, after: { output_qty: 32000, output_value: 8960 }, reason: '月初上报', actor: '孙工', occurred_at: '2026-03-01T08:30:00Z' },
    { change_id: 2, instance_id: marV2.instance_id, row_id: marV2Row.row_id, op: 'correct', before: { output_qty: 32000, output_value: 8960 }, after: { output_qty: 32500, output_value: 9100 }, reason: '月末盘点后修订产量', actor: '孙工', occurred_at: '2026-03-31T10:15:00Z' },
  ];

  return {
    meta: { version: 1, builtAt: new Date().toISOString(), note: 'chem-rag demo seed (offline)' },
    schemaRegistry, series, entities, entityAttrHistory, entityRelations,
    instances, rows, chunks, relations, changeLog, audit: [], traces: [],
  };
}
