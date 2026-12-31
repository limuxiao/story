import React, { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Checkbox, Input, InputNumber, Row, Select, Space, Switch, Table, Tag, message } from "antd";
import { errorMessage, listAll, num, pick, post, pretty, type Row as DataRow } from "../api";
import { ErrorBanner, JsonEditor } from "../ui";

const GATES = [
  { key: "recallAt10", aliases: ["recall_at10", "recallAt10", "recall@10"], label: "Recall@10", threshold: 0.85 },
  { key: "citationAccuracy", aliases: ["citation_accuracy", "citationAccuracy"], label: "引用准确率", threshold: 0.90 },
  { key: "refusalAccuracy", aliases: ["refusal_accuracy", "refusalAccuracy"], label: "拒答准确率", threshold: 0.90 },
];

const EXPECT_DEFAULT = JSON.stringify({
  refuse: false, minCitation: 1, blockTypes: ["citation"],
  mustContain: [], expectDocs: [],
}, null, 2);

function metric(row: DataRow | null, aliases: string[]): number | null {
  if (!row) return null;
  for (const k of aliases) if (row[k] !== undefined && row[k] !== null) return Number(row[k]);
  return null;
}

export const Evaluation: React.FC = () => {
  const [kbs, setKbs] = useState<DataRow[]>([]);
  const [kbId, setKbId] = useState<string>("");
  const [golden, setGolden] = useState<DataRow[]>([]);
  const [history, setHistory] = useState<DataRow[]>([]);
  const [experiments, setExperiments] = useState<DataRow[]>([]);
  const [lastResult, setLastResult] = useState<DataRow | null>(null);
  const [running, setRunning] = useState(false);
  const [caseId, setCaseId] = useState("");
  const [question, setQuestion] = useState("");
  const [expect, setExpect] = useState(EXPECT_DEFAULT);
  const [provenance, setProvenance] = useState("op_console");
  const [expCategory, setExpCategory] = useState("threshold_scan");
  const [expConfig, setExpConfig] = useState("{}");
  const [expMetrics, setExpMetrics] = useState("{}");
  const [expNotes, setExpNotes] = useState("");
  const [advancedExpect, setAdvancedExpect] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  let expectObj: DataRow = {};
  try { expectObj = JSON.parse(expect) as DataRow; } catch { /* 高级 JSON 编辑中 */ }
  const patchExpect = (patch: DataRow) => setExpect(JSON.stringify({ ...expectObj, ...patch }, null, 2));

  useEffect(() => {
    listAll<DataRow>("/kbs").then((r) => {
      setKbs(r);
      if (r.length) setKbId(String(pick(r[0], "kb_id", "kbId")));
    }).catch((e) => setErr(e));
    listAll<DataRow>("/experiments").then(setExperiments).catch(() => {});
  }, []);

  const reload = useCallback(() => {
    if (!kbId) return;
    const id = encodeURIComponent(kbId);
    listAll<DataRow>(`/kbs/${id}/golden`).then(setGolden).catch(() => {});
    listAll<DataRow>(`/kbs/${id}/eval`).then(setHistory).catch(() => {});
  }, [kbId]);
  useEffect(reload, [reload]);

  const runEval = async () => {
    if (!kbId) return;
    setRunning(true);
    try {
      const res = await post<DataRow>(`/kbs/${encodeURIComponent(kbId)}/eval`, {});
      setLastResult(res);
      const pass = Boolean(res.passed);
      message[pass ? "success" : "warning"](`${pretty(pick(res, "evalId", "eval_id"))} · Gate ${pass ? "通过" : "未通过"}`);
      reload();
    } catch (e) { message.error(errorMessage(e)); }
    finally { setRunning(false); }
  };

  const upsert = async () => {
    if (!kbId) return;
    let expectObj: unknown;
    try { expectObj = JSON.parse(expect); }
    catch (e) { message.error(`期望 JSON 无效：${(e as Error).message}`); return; }
    try {
      await post(`/kbs/${encodeURIComponent(kbId)}/golden/${encodeURIComponent(caseId)}`, {
        question, expect: expectObj, provenance,
      });
      message.success("黄金用例已保存（样本与语料分离，来源留痕）");
      setCaseId(""); setQuestion(""); setExpect(EXPECT_DEFAULT); reload();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const addExperiment = async () => {
    let configJson: unknown, metricsJson: unknown;
    try { configJson = JSON.parse(expConfig); metricsJson = JSON.parse(expMetrics); }
    catch (e) { message.error(`实验 JSON 无效：${(e as Error).message}`); return; }
    try {
      await post("/experiments", {
        kbId, category: expCategory, configJson, metricsJson, notes: expNotes,
      });
      message.success("实验台账已记录");
      setExpNotes("");
      listAll<DataRow>("/experiments").then(setExperiments);
    } catch (e) { message.error(errorMessage(e)); }
  };

  // 失败原因：优先后端 gateDetails / failReasons，其次按三项门槛本地推导
  const failureReasons: string[] = (() => {
    if (!lastResult || lastResult.passed) return [];
    const raw = pick(lastResult, "gateDetails", "gate_details", "failReasons", "fail_reasons", "reasons");
    if (Array.isArray(raw) && raw.length) return raw.map(pretty);
    if (raw && typeof raw === "object") {
      return Object.entries(raw as DataRow)
        .filter(([, v]) => v === false || (typeof v === "string" && /fail|低于|不足/i.test(v)))
        .map(([k, v]) => `${k}: ${pretty(v)}`);
    }
    return GATES.filter((g) => {
      const v = metric(lastResult, g.aliases);
      return v === null || v < g.threshold;
    }).map((g) => `${g.label} 低于门槛 ${g.threshold}`);
  })();

  const current = lastResult ?? history[0] ?? null;
  const previous = history.find((r) => String(pick(r, "eval_id", "evalId")) !== String(pick(current, "eval_id", "evalId"))) ?? null;

  if (err && !kbs.length) return <Alert type="error" showIcon message="评测模块不可用" description={errorMessage(err)} />;

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <ErrorBanner error={err && kbs.length ? err : null} />
      <Card size="small" title="评测与质量 Gate（不达标禁止从 REVIEWING 发布到 PUBLISHED）" extra={
        <Space>
          <Select value={kbId} onChange={setKbId} style={{ width: 260 }}
            options={kbs.map((k) => ({ value: String(pick(k, "kb_id", "kbId")), label: `${String(k.name)} (${String(pick(k, "kb_id", "kbId"))})` }))} />
          <Button type="primary" loading={running} disabled={!kbId} onClick={runEval}>一键跑黄金集</Button>
        </Space>}>
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message="Gate 门槛：Recall@10 ≥ 0.85、引用准确率 ≥ 0.90、拒答准确率 ≥ 0.90；模型未配置时 Gate 直接不通过。"
          description="expect JSON 支持 refuse / minCitation / blockTypes / mustContain / expectDocs。" />
        {current && (
          <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
            {GATES.map((g) => {
              const v = metric(current, g.aliases);
              const ok = v !== null && v >= g.threshold;
              return (
                <div key={g.key} style={{ flex: "1 1 180px" }}>
                  <Card size="small">
                    <div style={{ color: "#6b7280", fontSize: 12 }}>{g.label}（≥ {g.threshold}）</div>
                    <strong style={{ fontSize: 20, color: ok ? "#0e9f6e" : "#cf1322" }}>
                      {v === null ? "-" : v.toFixed(3)}
                    </strong>
                    <Tag color={ok ? "green" : "red"} style={{ marginLeft: 8 }}>{ok ? "PASS" : "FAIL"}</Tag>
                  </Card>
                </div>
              );
            })}
          </Row>
        )}
        {failureReasons.length > 0 && (
          <Alert type="error" showIcon style={{ marginBottom: 12 }} message="Gate 未通过原因"
            description={<ul style={{ margin: 0, paddingLeft: 18 }}>{failureReasons.map((r, i) => <li key={i}>{r}</li>)}</ul>} />
        )}
        {current && previous && (
          <Card size="small" title="新旧版本对比" style={{ marginBottom: 12 }}>
            <Table size="small" pagination={false} rowKey={(r) => r.label}
              dataSource={GATES.map((g) => {
                const o = metric(previous, g.aliases), n = metric(current, g.aliases);
                return { label: g.label, old: o, cur: n, delta: o !== null && n !== null ? n - o : null };
              })}
              columns={[
                { title: "指标", dataIndex: "label" },
                { title: `旧版 ${pretty(pick(previous, "policy_version", "policyVersion"))}/${pretty(pick(previous, "index_version", "indexVersion"))}`,
                  dataIndex: "old", render: (v) => v === null ? "-" : v.toFixed(3) },
                { title: `新版 ${pretty(pick(current, "policy_version", "policyVersion"))}/${pretty(pick(current, "index_version", "indexVersion"))}`,
                  dataIndex: "cur", render: (v) => v === null ? "-" : v.toFixed(3) },
                { title: "变化", dataIndex: "delta", render: (v) => v === null ? "-" :
                  <Tag color={v >= 0 ? "green" : "red"}>{v >= 0 ? "+" : ""}{v.toFixed(3)}</Tag> },
              ]} />
          </Card>
        )}
        <Table rowKey={(r, i) => String(pick(r, "eval_id", "evalId") ?? i)} dataSource={history} size="small" pagination={{ pageSize: 10 }}
          columns={[
            { title: "evalId", dataIndex: "eval_id" },
            { title: "策略版本", dataIndex: "policy_version" },
            { title: "索引版本", dataIndex: "index_version" },
            { title: "Gate", dataIndex: "passed", render: (v) => <Tag color={Number(v) ? "green" : "red"}>{Number(v) ? "PASS" : "FAIL"}</Tag> },
            { title: "Recall@10", dataIndex: "recall_at10", render: (v) => v == null ? "-" : num(v).toFixed(3) },
            { title: "引用准确率", dataIndex: "citation_accuracy", render: (v) => v == null ? "-" : num(v).toFixed(3) },
            { title: "拒答准确率", dataIndex: "refusal_accuracy", render: (v) => v == null ? "-" : num(v).toFixed(3) },
            { title: "时间", dataIndex: "evaluated_at" },
          ]} />
      </Card>

      <Card size="small" title="黄金集维护（防污染：样本与语料分离、provenance 留痕）">
        <Space wrap align="start" style={{ marginBottom: 12 }}>
          <Input placeholder="caseId" value={caseId} onChange={(e) => setCaseId(e.target.value)} style={{ width: 180 }} />
          <Input placeholder="问题" value={question} onChange={(e) => setQuestion(e.target.value)} style={{ width: 300 }} />
          <Select value={provenance} onChange={setProvenance} style={{ width: 150 }}
            options={["op_console", "human", "ai_assisted"].map((v) => ({ value: v, label: v }))} />
          <Button disabled={!caseId || !question || !kbId} onClick={upsert}>保存用例</Button>
        </Space>
        <div style={{ maxWidth: 760 }}>
          <Space wrap align="center" style={{ marginBottom: 10 }}>
            <span>应拒答</span>
            <Switch checked={Boolean(expectObj.refuse)} onChange={(v) => patchExpect({ refuse: v })} />
            <span>最少引用数</span>
            <InputNumber min={0} max={20} value={Number(expectObj.minCitation ?? 1)}
              onChange={(v) => patchExpect({ minCitation: Number(v ?? 1) })} />
            <span>期望展示块</span>
            <Checkbox.Group value={Array.isArray(expectObj.blockTypes) ? expectObj.blockTypes.map(String) : ["citation"]}
              options={["citation", "kv", "table", "relation"].map((v) => ({ label: v, value: v }))}
              onChange={(v) => patchExpect({ blockTypes: v.map(String) })} />
          </Space>
          <Space wrap style={{ marginBottom: 10 }}>
            <span>答案必含关键词</span>
            <Select mode="tags" style={{ width: 260 }}
              value={Array.isArray(expectObj.mustContain) ? expectObj.mustContain.map(String) : []}
              onChange={(v) => patchExpect({ mustContain: v })} />
            <span>期望命中文档</span>
            <Select mode="tags" style={{ width: 260 }}
              value={Array.isArray(expectObj.expectDocs) ? expectObj.expectDocs.map(String) : []}
              onChange={(v) => patchExpect({ expectDocs: v })} />
          </Space>
          <Button size="small" type="link" onClick={() => setAdvancedExpect(!advancedExpect)}>
            {advancedExpect ? "收起高级 JSON" : "高级：编辑完整期望 JSON"}
          </Button>
          {advancedExpect && <JsonEditor value={expect} onChange={setExpect} rows={6} />}
        </div>
        <Table style={{ marginTop: 12 }} rowKey={(r, i) => String(pick(r, "case_id", "caseId") ?? i)}
          dataSource={golden} size="small" pagination={{ pageSize: 10 }}
          columns={[
            { title: "caseId", dataIndex: "case_id" },
            { title: "问题", dataIndex: "question" },
            { title: "期望", dataIndex: "expect_json", render: pretty, ellipsis: true },
            { title: "来源", dataIndex: "provenance", render: (v) => <Tag color="blue">{pretty(v)}</Tag> },
          ]} />
      </Card>

      <Card size="small" title="实验台账（切分 / 检索消融 / 阈值扫描 / 模型对比 / Prompt 版本）">
        <Space wrap align="start" style={{ marginBottom: 10 }}>
          <Select value={expCategory} onChange={setExpCategory} style={{ width: 200 }}
            options={["chunking", "retrieval_ablation", "threshold_scan", "model_compare", "prompt_version"].map((v) => ({ value: v, label: v }))} />
          <Input placeholder="实验结论 / 备注" value={expNotes} onChange={(e) => setExpNotes(e.target.value)} style={{ width: 300 }} />
          <Button onClick={addExperiment}>记录实验</Button>
        </Space>
        <details style={{ marginTop: 4 }}>
          <summary style={{ cursor: "pointer", color: "#1f4fd8", fontSize: 12 }}>高级：填写实验 config / metrics JSON</summary>
          <Space wrap style={{ width: "100%", alignItems: "flex-start", marginTop: 8 }}>
            <div style={{ flex: "1 1 280px" }}>
              <div className="kh-mono">config JSON</div>
              <JsonEditor value={expConfig} onChange={setExpConfig} rows={4} />
            </div>
            <div style={{ flex: "1 1 280px" }}>
              <div className="kh-mono">metrics JSON</div>
              <JsonEditor value={expMetrics} onChange={setExpMetrics} rows={4} />
            </div>
          </Space>
        </details>
        <Table style={{ marginTop: 12 }} rowKey={(r, i) => String(pick(r, "experiment_id", "experimentId") ?? i)}
          dataSource={experiments} size="small" pagination={{ pageSize: 10 }}
          columns={[
            { title: "experimentId", dataIndex: "experiment_id" },
            { title: "类别", dataIndex: "category" },
            { title: "配置", dataIndex: "config_json", render: pretty, ellipsis: true },
            { title: "指标", dataIndex: "metrics_json", render: pretty, ellipsis: true },
            { title: "备注", dataIndex: "notes", ellipsis: true },
            { title: "时间", dataIndex: "created_at" },
          ]} />
      </Card>
    </Space>
  );
};
