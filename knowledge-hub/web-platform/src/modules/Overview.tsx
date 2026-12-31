import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Col, Progress, Row, Select, Table, Tag } from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import { get, listAll, num, pick, pretty, type Row as DataRow } from "../api";
import { BarChart, DonutChart, ErrorBanner, GaugeChart, LineChart, Sparkline, toCurve } from "../ui";

const asRow = (v: unknown): DataRow => (v && typeof v === "object" && !Array.isArray(v) ? v as DataRow : {});

const TREND_METRICS = [
  { key: "calls", label: "调用量", unit: "" },
  { key: "totalTokens", label: "Token 消耗", unit: "" },
  { key: "avgTtftMs", label: "平均首字延迟", unit: "ms" },
  { key: "avgLatencyMs", label: "平均延迟", unit: "ms" },
  { key: "costMicro", label: "成本(微元)", unit: "" },
];

export const Overview: React.FC = () => {
  const [data, setData] = useState<DataRow>({});
  const [metrics, setMetrics] = useState<DataRow[]>([]);
  const [trendKey, setTrendKey] = useState("calls");
  const [traces, setTraces] = useState<DataRow[]>([]);
  const [kbs, setKbs] = useState<DataRow[]>([]);
  const [apps, setApps] = useState<DataRow[]>([]);
  const [coverageKb, setCoverageKb] = useState("");
  const [coverage, setCoverage] = useState<DataRow[]>([]);
  const [failedTasks, setFailedTasks] = useState<DataRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, met, tr, kbList, appList] = await Promise.all([
        get<DataRow>("/workbench/overview"),
        listAll<DataRow>("/workbench/metrics").catch(() => [] as DataRow[]),
        listAll<DataRow>("/traces?limit=10").catch(() => [] as DataRow[]),
        listAll<DataRow>("/kbs").catch(() => [] as DataRow[]),
        listAll<DataRow>("/apps").catch(() => [] as DataRow[]),
      ]);
      setData(ov);
      setMetrics(met);
      setTraces(tr);
      setKbs(kbList);
      setApps(appList);
      setCoverageKb((prev) => prev || String(pick(kbList[0], "kb_id") ?? ""));
    } catch (e) { setError(e); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!coverageKb) return;
    const id = encodeURIComponent(coverageKb);
    get<DataRow>(`/kbs/${id}/coverage`).then((raw) => {
      const arr = toCurve(raw, ["coverageRate", "coverage_rate", "coverage"]);
      setCoverage(arr.map((p) => ({ date: p.label, coverage: p.value <= 1 ? p.value * 100 : p.value })));
    }).catch(() => setCoverage([]));
    listAll<DataRow>(`/kbs/${id}/tasks`).then((tasks) => {
      setFailedTasks(tasks.filter((t) => ["FAILED", "RETRY"].includes(String(pick(t, "status")))));
    }).catch(() => setFailedTasks([]));
  }, [coverageKb]);

  const metricRows = useMemo(() => [...metrics].reverse(), [metrics]);
  const usage = asRow(data.usage);
  const calls = num(pick(usage, "calls"), num(data.trace));
  const gatePassed = num(data.gatePassed);
  const gateFailed = num(data.gateFailed);
  const gatePassRate = num(data.gatePassRate, gatePassed + gateFailed ? gatePassed / (gatePassed + gateFailed) : 0);
  const coverageRate = num(data.coverageRate);
  const totalTokens = num(pick(usage, "tokens"), num(data.totalTokens));
  const costMicro = num(pick(usage, "costMicro"), num(data.costMicro));
  const trend = TREND_METRICS.find((m) => m.key === trendKey) ?? TREND_METRICS[0];
  const trendPoints = metricRows.map((r) => ({ label: String(r.date ?? "").slice(5), value: num(r[trend.key]) }));
  const spark = metricRows.slice(-12).map((r) => num(r.calls));

  const drafts = useMemo(() => [
    ...kbs.filter((k) => ["DRAFT", "REVIEWING"].includes(String(pick(k, "status"))))
      .map((k) => ({ type: "知识库", name: pretty(pick(k, "name", "kb_id")), status: pretty(pick(k, "status")) })),
    ...apps.filter((a) => String(pick(a, "status")) === "DRAFT")
      .map((a) => ({ type: "应用", name: pretty(pick(a, "name", "app_slug")), status: "DRAFT" })),
  ], [kbs, apps]);

  const composition = [
    { label: "知识库", value: num(data.kb) },
    { label: "应用", value: num(data.app) },
    { label: "文档", value: num(data.kb_document) },
    { label: "黄金用例", value: num(data.golden_case) },
    { label: "评测", value: num(data.eval_run) },
    { label: "问答链路", value: num(data.trace) },
    { label: "反馈", value: num(data.feedback) },
    { label: "入库任务", value: num(data.ingest_task) },
    { label: "知识缺口", value: num(data.knowledge_gap) },
    { label: "问答沉淀", value: num(data.qa_asset) },
  ];

  const kpis = [
    { label: "知识库总数", value: num(data.kb), suffix: "", color: "#38bdf8" },
    { label: "衍生应用数", value: num(data.app), suffix: "", color: "#34d399" },
    { label: "接入文档数", value: num(data.kb_document), suffix: "", color: "#a78bfa" },
    { label: "黄金用例数", value: num(data.golden_case), suffix: "", color: "#fbbf24" },
    { label: "问答调用量", value: calls, suffix: "", color: "#f472b6", spark },
    { label: "Token 消耗", value: totalTokens.toLocaleString(), suffix: "", color: "#38bdf8" },
    { label: "成本(微元)", value: costMicro.toLocaleString(), suffix: "", color: "#34d399" },
    { label: "待处理任务", value: num(data.pendingTasks), suffix: "", color: num(data.pendingTasks) > 0 ? "#fbbf24" : "#34d399" },
  ];

  return (
    <div className="kh-dash">
      <ErrorBanner error={error} title="工作台总览数据不可用" />
      <div className="kh-dash-head">
        <div>
          <div className="kh-dash-title">KnowledgeHub 运营数据大屏</div>
          <div className="kh-dash-sub">租户 {pretty(data.tenantId)} · 实时汇总知识资产、检索质量与问答链路</div>
        </div>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}
          style={{ background: "#132847", borderColor: "#24506f", color: "#7dd3fc" }}>刷新数据</Button>
      </div>

      <Row gutter={[12, 12]}>
        {kpis.map((k) => (
          <Col key={k.label} xs={12} sm={8} md={6} xl={3}>
            <div className="kh-kpi">
              <div>
                <div className="kh-kpi-label">{k.label}</div>
                <div className="kh-kpi-value" style={{ color: k.color }}>{k.value}<span className="kh-kpi-suffix">{k.suffix}</span></div>
              </div>
              {k.spark && <Sparkline values={k.spark} color={k.color} />}
            </div>
          </Col>
        ))}
      </Row>

      <Row gutter={[12, 12]} style={{ marginTop: 12 }}>
        <Col xs={24} lg={15}>
          <div className="kh-dash-panel">
            <div className="kh-dash-panel-title">
              <span>调用与资源趋势</span>
              <Select size="small" value={trendKey} onChange={setTrendKey} style={{ width: 138 }}
                options={TREND_METRICS.map((m) => ({ value: m.key, label: m.label }))} />
            </div>
            <LineChart points={trendPoints} dark unit={trend.unit} height={210} />
          </div>
        </Col>
        <Col xs={24} lg={9}>
          <div className="kh-dash-panel">
            <div className="kh-dash-panel-title"><span>质量 Gate 与知识覆盖率</span></div>
            <Row gutter={[8, 8]} align="middle">
              <Col xs={24} sm={12}>
                <DonutChart dark centerLabel="Gate 通过率" centerValue={`${(gatePassRate * 100).toFixed(1)}%`}
                  segments={[
                    { label: "通过", value: gatePassed, color: "#34d399" },
                    { label: "未通过", value: gateFailed, color: "#fb7185" },
                  ]} />
              </Col>
              <Col xs={24} sm={12}>
                <GaugeChart dark value={coverageRate} label="知识缺口解决率" />
              </Col>
            </Row>
          </div>
        </Col>
      </Row>

      <Row gutter={[12, 12]} style={{ marginTop: 12 }}>
        <Col xs={24} lg={12}>
          <div className="kh-dash-panel">
            <div className="kh-dash-panel-title"><span>资产与链路分布</span><span className="kh-dash-sub">按实体数量</span></div>
            <BarChart dark points={composition} />
          </div>
        </Col>
        <Col xs={24} lg={12}>
          <div className="kh-dash-panel">
            <div className="kh-dash-panel-title">
              <span>知识覆盖率趋势</span>
              <Select size="small" value={coverageKb} onChange={setCoverageKb} style={{ maxWidth: 220 }}
                options={kbs.map((k) => ({ value: String(pick(k, "kb_id")), label: pretty(pick(k, "name", "kb_id")) }))} />
            </div>
            {coverage.length ? (
              <LineChart dark height={200} unit="%"
                points={coverage.map((c) => ({ label: String(c.date).slice(5), value: num(c.coverage) }))} />
            ) : <div className="kh-empty-dark">暂无知识缺口趋势数据，跑完评测与问答沉淀后自动生成</div>}
          </div>
        </Col>
      </Row>

      <Row gutter={[12, 12]} style={{ marginTop: 12 }}>
        <Col xs={24} lg={16}>
          <div className="kh-dash-panel">
            <div className="kh-dash-panel-title"><span>最近问答链路</span><span className="kh-dash-sub">最近 {traces.length} 条</span></div>
            <Table size="small" rowKey={(r, i) => String(pick(r, "trace_id", "traceId") ?? i)} dataSource={traces}
              pagination={false} scroll={{ x: 720 }}
              columns={[
                { title: "traceId", dataIndex: "trace_id", render: pretty, ellipsis: true, width: 150 },
                { title: "问题", dataIndex: "question", ellipsis: true },
                { title: "拒答", dataIndex: "refused", width: 64, render: (v) => <Tag color={Number(v) ? "warning" : "success"}>{Number(v) ? "是" : "否"}</Tag> },
                { title: "TTFT(ms)", dataIndex: "ttft_ms", width: 90, render: (v) => v == null ? "-" : num(v) },
                { title: "延迟(ms)", dataIndex: "latency_ms", width: 90 },
                { title: "Tokens", width: 90, render: (_, r) => num(pick(r, "prompt_tokens")) + num(pick(r, "completion_tokens")) },
              ]} />
          </div>
        </Col>
        <Col xs={24} lg={8}>
          <div className="kh-dash-panel">
            <div className="kh-dash-panel-title"><span>待办与异常</span>
              <Tag color={drafts.length + failedTasks.length ? "warning" : "success"}>
                {drafts.length + failedTasks.length} 项
              </Tag>
            </div>
            <div className="kh-dash-sub" style={{ marginBottom: 4 }}>待审核草稿（{drafts.length}）</div>
            {drafts.length === 0 ? <div className="kh-empty-dark">无待审核草稿</div> :
              drafts.slice(0, 5).map((d, i) => (
                <div key={i} className="kh-dash-list-item"><span>{d.type} · {d.name}</span><Tag color="warning">{d.status}</Tag></div>
              ))}
            <div className="kh-dash-sub" style={{ margin: "12px 0 4px" }}>失败 / 重试入库任务（{failedTasks.length}）</div>
            {failedTasks.length === 0 ? <div className="kh-empty-dark">无异常任务</div> :
              failedTasks.slice(0, 5).map((t, i) => (
                <div key={i} className="kh-dash-list-item">
                  <span>{pretty(pick(t, "task_id", "taskId"))}</span>
                  <span style={{ color: "#fb7185" }}>{pretty(pick(t, "error_message", "errorMessage")).slice(0, 40) || pretty(pick(t, "status"))}</span>
                </div>
              ))}
            <div style={{ marginTop: 12 }}>
              <div className="kh-dash-sub" style={{ marginBottom: 4 }}>预算使用</div>
              <Progress percent={Math.min(100, Math.round(num(pick(asRow(data.quota), "usageRatio"), 0) * 100))}
                size="small" strokeColor="#38bdf8" trailColor="#1e293b" />
            </div>
          </div>
        </Col>
      </Row>
    </div>
  );
};
