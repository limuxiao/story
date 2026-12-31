import React, { useState } from "react";
import {
  Button, Checkbox, Collapse, Divider, Input, InputNumber, Select, Space, Switch, Typography,
} from "antd";
import { PlusOutlined, MinusOutlined } from "@ant-design/icons";
import { JsonEditor } from "./ui";

export type Row = Record<string, unknown>;

/** 与 ai/agent/chunking.py STRATEGIES 严格对齐。 */
export const CHUNK_STRATEGIES = [
  { value: "heading_hierarchical", label: "标题层级（heading_hierarchical）" },
  { value: "clause", label: "条款切分（clause）" },
  { value: "semantic", label: "语义切分（semantic）" },
  { value: "table_whole", label: "表格整块（table_whole）" },
  { value: "qa_pair", label: "问答对（qa_pair）" },
  { value: "parent_child", label: "父子块（parent_child）" },
  { value: "fixed", label: "定长切分（fixed）" },
];

export const CHANNELS = ["entity", "lexical", "vector", "table", "sparse"];

const CHUNK_DEFAULTS: Record<string, Row> = {
  heading_hierarchical: { max_tokens: 500, overlap: 60, keep_heading_path: true },
  clause: { max_tokens: 800, overlap: 0, keep_heading_path: true },
  semantic: { max_tokens: 500, overlap: 0, threshold: 0.75, keep_heading_path: true },
  table_whole: { max_tokens: 500, overlap: 0, max_rows_per_chunk: 40, keep_heading_path: true },
  qa_pair: { max_tokens: 500, overlap: 0, keep_heading_path: true },
  parent_child: { max_tokens: 800, child_max_tokens: 128, overlap: 16, keep_heading_path: true },
  fixed: { max_tokens: 512, overlap: 64, keep_heading_path: false },
};

function asRow(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
}

export function defaultPolicy(): Row {
  return {
    chunking: { strategy: "heading_hierarchical", max_tokens: 500, overlap: 60, keep_heading_path: true },
    channels: ["entity", "lexical", "vector", "table"],
    weights: { entity: 1.0, lexical: 0.8, vector: 1.0, table: 1.2, sparse: 1.0 },
    top_k: 6,
    rerank: true,
    context_budget: 6000,
    refusal: { mode: "hard", min_score: 0.42 },
    citation_style: "[n]",
    system_prompt: "仅依据证据回答，逐条标注 [n]，证据不足请拒答。",
    entityPatterns: {},
    structuredPatterns: {},
  };
}

/** 将后端策略 JSON（含旧版 chunkSize/chunkOverlap 与模板 retrieval 结构）归一化为表单值。 */
export function policyToForm(raw: unknown): Row {
  const src = asRow(raw);
  const chunk = asRow(src.chunking ?? src.chunkPolicy);
  const retrieval = asRow(src.retrieval);
  const strategy = String(chunk.strategy ?? "heading_hierarchical");
  const opts = CHUNK_DEFAULTS[strategy] ?? CHUNK_DEFAULTS.heading_hierarchical;
  const refusal = asRow(src.refusal);
  const qu = asRow(src.query_understanding);
  return {
    chunking: {
      strategy,
      max_tokens: Number(chunk.max_tokens ?? chunk.maxTokens ?? chunk.chunkSize ?? opts.max_tokens),
      overlap: Number(chunk.overlap ?? chunk.chunkOverlap ?? opts.overlap ?? 0),
      threshold: Number(chunk.threshold ?? opts.threshold ?? 0.75),
      max_rows_per_chunk: Number(chunk.max_rows_per_chunk ?? opts.max_rows_per_chunk ?? 40),
      child_max_tokens: Number(chunk.child_max_tokens ?? opts.child_max_tokens ?? 128),
      keep_heading_path: chunk.keep_heading_path ?? opts.keep_heading_path ?? true,
    },
    channels: Array.isArray(src.channels ?? retrieval.channels)
      ? (src.channels ?? retrieval.channels) as string[]
      : ["entity", "lexical", "vector", "table"],
    weights: {
      entity: 1.0, lexical: 0.8, vector: 1.0, table: 1.2, sparse: 1.0,
      ...asRow(src.weights),
    },
    top_k: Number(src.top_k ?? retrieval.topK ?? 6),
    rerank: src.rerank ?? retrieval.rerank ?? true,
    context_budget: Number(src.context_budget ?? 6000),
    refusal: {
      mode: String(refusal.mode ?? "hard"),
      min_score: Number(refusal.min_score ?? refusal.minScore ?? 0.42),
    },
    citation_style: String(src.citation_style ?? "[n]"),
    system_prompt: String(src.system_prompt ?? src.systemPrompt ?? "仅依据证据回答，逐条标注 [n]，证据不足请拒答。"),
    entityPatterns: asRow(src.entityPatterns ?? qu.entityPatterns ?? src.entity_patterns),
    structuredPatterns: asRow(src.structuredPatterns ?? qu.structuredPatterns),
    extra: src.query_understanding ?? {},
  };
}

/** 表单值 → 后端策略 JSON（只输出有业务意义的字段）。 */
export function formToPolicy(form: Row): Row {
  const chunk = asRow(form.chunking);
  const strategy = String(chunk.strategy ?? "heading_hierarchical");
  const opts = CHUNK_DEFAULTS[strategy] ?? CHUNK_DEFAULTS.heading_hierarchical;
  const chunkOut: Row = {
    strategy,
    max_tokens: Number(chunk.max_tokens ?? opts.max_tokens),
    overlap: Number(chunk.overlap ?? opts.overlap ?? 0),
    keep_heading_path: chunk.keep_heading_path ?? opts.keep_heading_path,
  };
  if (strategy === "semantic") chunkOut.threshold = Number(chunk.threshold ?? 0.75);
  if (strategy === "table_whole") chunkOut.max_rows_per_chunk = Number(chunk.max_rows_per_chunk ?? 40);
  if (strategy === "parent_child") chunkOut.child_max_tokens = Number(chunk.child_max_tokens ?? 128);

  const patterns = asRow(form.entityPatterns);
  const structured = asRow(form.structuredPatterns);
  const out: Row = {
    ...asRow(form.extra),
    chunking: chunkOut,
    channels: form.channels ?? [],
    weights: asRow(form.weights),
    top_k: Number(form.top_k ?? 6),
    rerank: Boolean(form.rerank),
    context_budget: Number(form.context_budget ?? 6000),
    refusal: asRow(form.refusal),
    citation_style: String(form.citation_style ?? "[n]"),
    system_prompt: String(form.system_prompt ?? ""),
  };
  if (Object.keys(patterns).length) out.entityPatterns = patterns;
  if (Object.keys(structured).length) out.structuredPatterns = structured;
  return out;
}

const PatternRows: React.FC<{
  title: string;
  value: Row;
  onChange: (v: Row) => void;
  keyPlaceholder?: string;
}> = ({ title, value, onChange, keyPlaceholder = "名称" }) => {
  const entries: [string, string][] = Object.entries(value).map(([k, v]) => [k, String(v ?? "")]);
  const set = (next: [string, string][]) => {
    const obj: Row = {};
    for (const [k, v] of next) if (k.trim()) obj[k.trim()] = v;
    onChange(obj);
  };
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
        <Typography.Text strong style={{ fontSize: 12 }}>{title}</Typography.Text>
        <Button size="small" type="dashed" icon={<PlusOutlined />}
          onClick={() => set([...entries, [`pattern_${entries.length + 1}`, ""]])}>添加</Button>
      </div>
      {entries.map(([k, v], i) => (
        <Space key={i} style={{ display: "flex", marginBottom: 6 }} align="center">
          <Input style={{ width: 150 }} placeholder={keyPlaceholder} value={k}
            onChange={(e) => set(entries.map(([kk, vv], j) => j === i ? [e.target.value, vv] : [kk, vv]))} />
          <Input style={{ width: 320 }} placeholder="正则表达式" value={String(v)}
            onChange={(e) => set(entries.map(([kk, vv], j) => j === i ? [kk, e.target.value] : [kk, vv]))} />
          <Button size="small" danger icon={<MinusOutlined />}
            onClick={() => set(entries.filter((_, j) => j !== i))} />
        </Space>
      ))}
      {!entries.length && <Typography.Text type="secondary" style={{ fontSize: 12 }}>未配置（基座不内置行业词表）</Typography.Text>}
    </div>
  );
};

/** 策略表单：优先表单化配置，保留「高级 JSON」折叠入口。 */
export const PolicyForm: React.FC<{
  value: Row;
  onChange: (next: Row) => void;
  showAdvanced?: boolean;
}> = ({ value, onChange, showAdvanced = true }) => {
  const [advanced, setAdvanced] = useState(false);
  const [jsonText, setJsonText] = useState(() => JSON.stringify(formToPolicy(value), null, 2));
  const [jsonError, setJsonError] = useState("");

  const setChunk = (patch: Row) => onChange({ ...value, chunking: { ...asRow(value.chunking), ...patch } });
  const chunk = asRow(value.chunking);
  const strategy = String(chunk.strategy ?? "heading_hierarchical");
  const channels = Array.isArray(value.channels) ? value.channels.map(String) : [];
  const weights = asRow(value.weights);
  const refusal = asRow(value.refusal);

  const toggleAdvanced = async () => {
    if (!advanced) setJsonText(JSON.stringify(formToPolicy(value), null, 2));
    setAdvanced(!advanced);
  };
  const applyJson = () => {
    try {
      const parsed = JSON.parse(jsonText) as Row;
      onChange(policyToForm(parsed));
      setJsonError("");
    } catch (e) { setJsonError((e as Error).message); }
  };

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <div>
        <Typography.Text strong>切分策略</Typography.Text>
        <div style={{ marginTop: 6 }}>
          <Select value={strategy} style={{ width: 280 }}
            options={CHUNK_STRATEGIES} onChange={(v) => setChunk({ strategy: v, ...CHUNK_DEFAULTS[v] })} />
        </div>
        <Space wrap style={{ marginTop: 8 }}>
          <span>max_tokens</span>
          <InputNumber min={64} max={4096} step={32} value={Number(chunk.max_tokens ?? 500)}
            onChange={(v) => setChunk({ max_tokens: Number(v ?? 500) })} />
          <span>overlap</span>
          <InputNumber min={0} max={512} step={8} value={Number(chunk.overlap ?? 0)}
            onChange={(v) => setChunk({ overlap: Number(v ?? 0) })} />
          {strategy === "semantic" && <>
            <span>语义阈值</span>
            <InputNumber min={0.1} max={1} step={0.05} value={Number(chunk.threshold ?? 0.75)}
              onChange={(v) => setChunk({ threshold: Number(v ?? 0.75) })} />
          </>}
          {strategy === "table_whole" && <>
            <span>每块最大行数</span>
            <InputNumber min={1} max={200} value={Number(chunk.max_rows_per_chunk ?? 40)}
              onChange={(v) => setChunk({ max_rows_per_chunk: Number(v ?? 40) })} />
          </>}
          {strategy === "parent_child" && <>
            <span>子块 max_tokens</span>
            <InputNumber min={32} max={512} value={Number(chunk.child_max_tokens ?? 128)}
              onChange={(v) => setChunk({ child_max_tokens: Number(v ?? 128) })} />
          </>}
          <Checkbox checked={chunk.keep_heading_path !== false}
            onChange={(e) => setChunk({ keep_heading_path: e.target.checked })}>保留标题路径</Checkbox>
        </Space>
      </div>

      <Divider style={{ margin: "4px 0" }} />
      <div>
        <Typography.Text strong>召回通道与权重</Typography.Text>
        <div style={{ marginTop: 6 }}>
          <Checkbox.Group value={channels} options={CHANNELS.map((c) => ({ label: c, value: c }))}
            onChange={(v) => onChange({ ...value, channels: v.map(String) })} />
        </div>
        <Space wrap style={{ marginTop: 8 }}>
          {channels.map((c) => (
            <span key={c} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
              {c}
              <InputNumber size="small" min={0} max={5} step={0.1} style={{ width: 72 }}
                value={Number(weights[c] ?? 1)} onChange={(v) =>
                  onChange({ ...value, weights: { ...weights, [c]: Number(v ?? 1) } })} />
            </span>
          ))}
        </Space>
      </div>

      <Divider style={{ margin: "4px 0" }} />
      <Space wrap>
        <span>top_k</span>
        <InputNumber min={1} max={50} value={Number(value.top_k ?? 6)}
          onChange={(v) => onChange({ ...value, top_k: Number(v ?? 6) })} />
        <span>上下文预算</span>
        <InputNumber min={256} max={32000} step={256} value={Number(value.context_budget ?? 6000)}
          onChange={(v) => onChange({ ...value, context_budget: Number(v ?? 6000) })} />
        <span>rerank</span>
        <Switch checked={Boolean(value.rerank)} onChange={(v) => onChange({ ...value, rerank: v })} />
        <span>拒答模式</span>
        <Select value={String(refusal.mode ?? "hard")} style={{ width: 96 }}
          options={["hard", "soft", "pass"].map((v) => ({ value: v, label: v }))}
          onChange={(v) => onChange({ ...value, refusal: { ...refusal, mode: v } })} />
        <span>最低分阈值</span>
        <InputNumber min={0} max={1} step={0.01} value={Number(refusal.min_score ?? 0.42)}
          onChange={(v) => onChange({ ...value, refusal: { ...refusal, min_score: Number(v ?? 0.42) } })} />
        <span>引用格式</span>
        <Select value={String(value.citation_style ?? "[n]")} style={{ width: 90 }}
          options={["[n]", "【n】"].map((v) => ({ value: v, label: v }))}
          onChange={(v) => onChange({ ...value, citation_style: v })} />
      </Space>

      <div>
        <Typography.Text strong>系统提示词（system_prompt）</Typography.Text>
        <Input.TextArea rows={2} style={{ marginTop: 6 }} value={String(value.system_prompt ?? "")}
          onChange={(e) => onChange({ ...value, system_prompt: e.target.value })} />
      </div>

      <Collapse ghost size="small" items={[{
        key: "patterns",
        label: "领域实体与结构化规则（可选，运营资产）",
        children: <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <PatternRows title="实体正则 entityPatterns" value={asRow(value.entityPatterns)}
            onChange={(v) => onChange({ ...value, entityPatterns: v })} />
          <PatternRows title="结构化问法正则 structuredPatterns" value={asRow(value.structuredPatterns)}
            onChange={(v) => onChange({ ...value, structuredPatterns: v })} />
        </Space>,
      }]} />

      {showAdvanced && <>
        <Button size="small" type="link" onClick={() => void toggleAdvanced()}>
          {advanced ? "收起高级 JSON 编辑" : "高级：直接编辑完整策略 JSON"}
        </Button>
        {advanced && <div>
          <JsonEditor value={jsonText} onChange={setJsonText} rows={12} />
          {jsonError && <Typography.Text type="danger" style={{ fontSize: 12 }}>{jsonError}</Typography.Text>}
          <Button size="small" type="primary" style={{ marginTop: 6 }} onClick={applyJson}>应用 JSON 到表单</Button>
        </div>}
      </>}
    </Space>
  );
};
