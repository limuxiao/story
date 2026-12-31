import React, { useCallback, useEffect, useState } from "react";
import { Button, Card, Descriptions, Input, Select, Space, Table, Tag, Tabs, message } from "antd";
import { errorMessage, get, listAll, num, patch, pick, post, pretty, type Row as DataRow } from "../api";
import { ErrorBanner } from "../ui";

async function tryLists(paths: string[]): Promise<DataRow[]> {
  for (const p of paths) {
    try { return await listAll<DataRow>(p); } catch { /* next */ }
  }
  return [];
}

export const Observability: React.FC = () => {
  const [traces, setTraces] = useState<DataRow[]>([]);
  const [traceId, setTraceId] = useState("");
  const [detail, setDetail] = useState<DataRow | null>(null);
  const [feedback, setFeedback] = useState<DataRow[]>([]);
  const [qaAssets, setQaAssets] = useState<DataRow[]>([]);
  const [gaps, setGaps] = useState<DataRow[]>([]);
  const [err, setErr] = useState<unknown>(null);

  const reload = useCallback(() => {
    listAll<DataRow>("/traces?limit=50").then(setTraces).catch((e) => setErr(e));
    tryLists(["/feedback", "/feedbacks"]).then(setFeedback);
    listAll<DataRow>("/qa-assets").then(setQaAssets).catch(() => setQaAssets([]));
    listAll<DataRow>("/knowledge-gaps").then(setGaps).catch(() => setGaps([]));
  }, []);
  useEffect(reload, []);

  const loadDetail = async (id: string) => {
    setTraceId(id);
    try { setDetail(await get<DataRow>(`/traces/${encodeURIComponent(id)}`)); }
    catch (e) { message.error(errorMessage(e)); }
  };

  const updateFeedback = async (row: DataRow, status: string) => {
    const id = String(pick(row, "feedback_id", "feedbackId", "id"));
    try {
      await post(`/feedback/${encodeURIComponent(id)}/status`, { status });
    } catch {
      try { await patch(`/feedback/${encodeURIComponent(id)}`, { status }); }
      catch (e) { message.error(errorMessage(e)); return; }
    }
    message.success(`反馈已标记 ${status}`); reload();
  };

  const actOnAsset = async (row: DataRow, action: "approve" | "publish") => {
    const id = String(pick(row, "qa_id", "qaId", "id"));
    try {
      await post(`/qa-assets/${encodeURIComponent(id)}/${action}`, {});
      message.success(action === "approve" ? "QA 资产已审核通过" : "QA 资产已转 FAQ 发布");
      reload();
    } catch {
      try {
        await patch(`/qa-assets/${encodeURIComponent(id)}`, { status: action === "approve" ? "approved" : "published" });
        message.success("QA 资产状态已更新"); reload();
      } catch (e) { message.error(errorMessage(e)); }
    }
  };

  const updateGap = async (row: DataRow, status: string) => {
    const id = String(pick(row, "gap_id", "gapId", "id"));
    try {
      await post(`/knowledge-gaps/${encodeURIComponent(id)}`, { status });
    } catch {
      try { await patch(`/knowledge-gaps/${encodeURIComponent(id)}`, { status }); }
      catch (e) { message.error(errorMessage(e)); return; }
    }
    message.success(`缺口任务已更新为 ${status}`); reload();
  };

  const t = (detail?.trace ?? null) as DataRow | null;

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <ErrorBanner error={err} />
      <Card size="small" title="全链路 Trace 检索（traceId 下钻）">
        <Space style={{ marginBottom: 12 }}>
          <Input placeholder="输入 traceId" value={traceId} onChange={(e) => setTraceId(e.target.value)} style={{ width: 320 }} />
          <Button type="primary" disabled={!traceId} onClick={() => void loadDetail(traceId)}>查全链路</Button>
          <Button onClick={reload}>刷新</Button>
        </Space>
        {detail && (
          <>
            <Descriptions size="small" bordered column={3} title="Trace 详情" style={{ marginBottom: 12 }}>
              <Descriptions.Item label="traceId">{pretty(pick(t, "trace_id", "traceId"))}</Descriptions.Item>
              <Descriptions.Item label="拒答"><Tag color={Number(pick(t, "refused")) ? "warning" : "success"}>{Number(pick(t, "refused")) ? "是" : "否"}</Tag></Descriptions.Item>
              <Descriptions.Item label="模型">{pretty(pick(t, "model"))}</Descriptions.Item>
              <Descriptions.Item label="问题" span={2}>{pretty(pick(t, "question"))}</Descriptions.Item>
              <Descriptions.Item label="错误码">{pretty(pick(t, "error_code", "errorCode")) || "-"}</Descriptions.Item>
              <Descriptions.Item label="TTFT(ms)">{pretty(pick(t, "ttft_ms", "ttftMs")) || "-"}</Descriptions.Item>
              <Descriptions.Item label="延迟(ms)">{pretty(pick(t, "latency_ms", "latencyMs")) || "-"}</Descriptions.Item>
              <Descriptions.Item label="Tokens">{num(pick(t, "prompt_tokens")) + num(pick(t, "completion_tokens"))}</Descriptions.Item>
              <Descriptions.Item label="成本(分)">{pretty(pick(t, "cost_micro", "costMicro")) || "-"}</Descriptions.Item>
              <Descriptions.Item label="答案" span={3}>{pretty(pick(t, "answer"))}</Descriptions.Item>
            </Descriptions>
            <Table size="small" pagination={false} rowKey={(r, i) => String(pick(r, "seq") ?? i)}
              dataSource={(Array.isArray(detail.events) ? detail.events : []) as DataRow[]}
              title={() => "trace_event 时间线"}
              columns={[
                { title: "seq", dataIndex: "seq" },
                { title: "事件", dataIndex: "event_type", render: (v) => <Tag color="blue">{pretty(v)}</Tag> },
                { title: "载荷", dataIndex: "payload_json", render: pretty, ellipsis: true },
                { title: "时间", dataIndex: "created_at" },
              ]} />
          </>
        )}
      </Card>

      <Tabs items={[
        { key: "traces", label: "最近问答链路", children: (
          <Card size="small">
            <Table size="small" rowKey={(r, i) => String(pick(r, "trace_id", "traceId") ?? i)} dataSource={traces} pagination={{ pageSize: 10 }}
              onRow={(r) => ({ onClick: () => void loadDetail(String(pick(r, "trace_id", "traceId") ?? "")) })}
              columns={[
                { title: "traceId", dataIndex: "trace_id" },
                { title: "appId", dataIndex: "app_id" },
                { title: "问题", dataIndex: "question", ellipsis: true },
                { title: "拒答", dataIndex: "refused", render: (v) => <Tag color={Number(v) ? "warning" : "success"}>{Number(v) ? "是" : "否"}</Tag> },
                { title: "TTFT(ms)", dataIndex: "ttft_ms" },
                { title: "延迟(ms)", dataIndex: "latency_ms" },
                { title: "Tokens", render: (_, r) => num(pick(r, "prompt_tokens")) + num(pick(r, "completion_tokens")) },
                { title: "成本", dataIndex: "cost_micro" },
                { title: "时间", dataIndex: "created_at" },
              ]} />
          </Card>
        ) },
        { key: "feedback", label: "点赞点踩与纠错", children: (
          <Card size="small" title="反馈管理（自动携带 traceId 与 messageId）">
            <Table size="small" rowKey={(r, i) => String(pick(r, "feedback_id", "feedbackId", "trace_id") ?? i)}
              dataSource={feedback} pagination={{ pageSize: 10 }}
              columns={[
                { title: "feedbackId", dataIndex: "feedback_id" },
                { title: "traceId", dataIndex: "trace_id", render: (v) => <a onClick={() => void loadDetail(String(v ?? ""))}>{pretty(v)}</a> },
                { title: "messageId", dataIndex: "message_id" },
                { title: "投票", dataIndex: "vote", render: (v) => <Tag color={v === "up" ? "green" : "orange"}>{pretty(v)}</Tag> },
                { title: "纠错内容", dataIndex: "correction", ellipsis: true },
                { title: "状态", dataIndex: "status", render: (v) => <Tag>{pretty(v ?? "NEW")}</Tag> },
                { title: "操作", render: (_, r) => (
                  <Space>
                    <Button size="small" onClick={() => void updateFeedback(r, "PROCESSED")}>已处理</Button>
                    <Button size="small" danger onClick={() => void updateFeedback(r, "IGNORED")}>忽略</Button>
                  </Space>
                ) },
              ]} />
          </Card>
        ) },
        { key: "qa", label: "问答沉淀（QA 资产审批）", children: (
          <Card size="small" title="高赞答 → 候选 FAQ → 审核 → 发布">
            <Table size="small" rowKey={(r, i) => String(pick(r, "qa_id", "qaId") ?? i)}
              dataSource={qaAssets} pagination={{ pageSize: 10 }}
              columns={[
                { title: "qaId", dataIndex: "qa_id" },
                { title: "kbId", dataIndex: "kb_id" },
                { title: "问题", dataIndex: "question", ellipsis: true },
                { title: "答案", dataIndex: "answer", ellipsis: true },
                { title: "来源", dataIndex: "provenance", render: (v) => <Tag color="blue">{pretty(v)}</Tag> },
                { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "published" ? "green" : "orange"}>{pretty(v ?? "candidate")}</Tag> },
                { title: "操作", render: (_, r) => (
                  <Space>
                    <Button size="small" onClick={() => void actOnAsset(r, "approve")}>审批通过</Button>
                    <Button size="small" type="primary" onClick={() => void actOnAsset(r, "publish")}>转 FAQ 发布</Button>
                  </Space>
                ) },
              ]} />
          </Card>
        ) },
        { key: "gaps", label: "知识缺口任务", children: (
          <Card size="small" title="无答案问题聚类 → 缺口任务 → 补语料 → 覆盖率曲线上升">
            <Table size="small" rowKey={(r, i) => String(pick(r, "gap_id", "gapId") ?? i)}
              dataSource={gaps} pagination={{ pageSize: 10 }}
              columns={[
                { title: "gapId", dataIndex: "gap_id" },
                { title: "kbId", dataIndex: "kb_id" },
                { title: "样本问题", dataIndex: "sample_questions", render: pretty, ellipsis: true },
                { title: "命中率", dataIndex: "hit_rate", render: (v) => v == null ? "-" : `${num(v).toFixed(2)}` },
                { title: "优先级", dataIndex: "priority", render: (v) => <Tag color={v === "P0" || v === "high" ? "red" : "orange"}>{pretty(v)}</Tag> },
                { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "RESOLVED" ? "green" : "blue"}>{pretty(v ?? "OPEN")}</Tag> },
                { title: "操作", render: (_, r) => (
                  <Select size="small" value={String(pick(r, "status") ?? "OPEN")} style={{ width: 130 }}
                    onChange={(v) => void updateGap(r, v)}
                    options={["OPEN", "IN_PROGRESS", "RESOLVED"].map((v) => ({ value: v, label: v }))} />
                ) },
              ]} />
          </Card>
        ) },
      ]} />
    </Space>
  );
};
