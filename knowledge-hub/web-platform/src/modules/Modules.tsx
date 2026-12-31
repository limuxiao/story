import React, { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Checkbox, Progress, Select, Space, Table, Tabs, Tag, message } from "antd";
import { errorMessage, get, listAll, num, patch, pick, post, pretty, put, type Row as DataRow } from "../api";
import { ErrorBanner } from "../ui";

const BUILTIN_WIDGETS: DataRow[] = [
  { type: "citation", label: "原文锚点", required: "idx, docId, title, text, score", enabled: true },
  { type: "kv", label: "键值/参数", required: "label, pairs[{key,value,unit}], sourceIdx", enabled: true },
  { type: "table", label: "结构化表与版本链", required: "seriesName, columns[], rows[], sourceIdx", enabled: true },
  { type: "relation", label: "实体关系图谱", required: "center, nodes[], edges[], sourceIdx[]", enabled: true },
];

async function tryLists(paths: string[]): Promise<DataRow[]> {
  for (const p of paths) {
    try { return await listAll<DataRow>(p); } catch { /* next */ }
  }
  return [];
}

export const Modules: React.FC = () => {
  const [widgets, setWidgets] = useState<DataRow[]>(BUILTIN_WIDGETS);
  const [apps, setApps] = useState<DataRow[]>([]);
  const [selectedApp, setSelectedApp] = useState<string>("");
  const [appWidgets, setAppWidgets] = useState<string[]>(BUILTIN_WIDGETS.map((w) => String(w.type)));
  const [usage, setUsage] = useState<DataRow[]>([]);
  const [tenants, setTenants] = useState<DataRow[]>([]);
  const [metrics, setMetrics] = useState<DataRow | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const reload = useCallback(() => {
    listAll<DataRow>("/widgets").then((rows) => {
      if (rows.length) {
        const merged = [...BUILTIN_WIDGETS];
        for (const r of rows) {
          const type = String(pick(r, "type", "widgetType", "name"));
          if (!type) continue;
          const idx = merged.findIndex((m) => m.type === type);
          const item = { ...r, type, label: r.label ?? r.description ?? type };
          if (idx >= 0) merged[idx] = { ...merged[idx], ...item };
          else merged.push(item);
        }
        setWidgets(merged);
      }
    }).catch(() => {});
    listAll<DataRow>("/apps").then((r) => {
      setApps(r);
      setSelectedApp((prev) => prev || String(pick(r[0], "app_slug", "appSlug") ?? ""));
    }).catch((e) => setErr(e));
    tryLists(["/usage", "/usage-records", "/metering"]).then(setUsage);
    listAll<DataRow>("/tenants").then(setTenants).catch(() => {});
    get<DataRow>("/workbench/metrics").then(setMetrics).catch(() => {});
  }, []);
  useEffect(reload, []);

  useEffect(() => {
    if (!selectedApp) return;
    get<DataRow>(`/apps/${encodeURIComponent(selectedApp)}/profile`).then((p) => {
      setAppWidgets(Array.isArray(p.widgets) ? p.widgets.map(String) : []);
    }).catch(() => {});
  }, [selectedApp]);

  const toggleWidget = async (row: DataRow) => {
    const type = String(row.type);
    const enabled = row.enabled === false ? true : false;
    try {
      await post(`/widgets/${encodeURIComponent(type)}/toggle`, { enabled });
    } catch {
      try { await patch(`/widgets/${encodeURIComponent(type)}`, { enabled }); }
      catch (e) { message.error(errorMessage(e)); return; }
    }
    message.success(`展示块 ${type} 已${enabled ? "启用" : "停用"}`);
    setWidgets((prev) => prev.map((w) => (w.type === type ? { ...w, enabled } : w)));
  };

  const saveAppWidgets = async () => {
    if (!selectedApp) return;
    try {
      await put(`/apps/${encodeURIComponent(selectedApp)}/widgets`, { widgets: appWidgets });
      message.success("已保存该 App 的展示块开关"); return;
    } catch { /* fallback: 更新 Profile */ }
    try {
      const p = await get<DataRow>(`/apps/${encodeURIComponent(selectedApp)}/profile`);
      await put(`/apps/${encodeURIComponent(selectedApp)}/profile`, { ...p, widgets: appWidgets });
      message.success("已通过 Profile 保存展示块开关");
    } catch (e) { message.error(errorMessage(e)); }
  };

  const quotaAlerts = tenants.flatMap((t) => {
    const quota = (pick(t, "quota") ?? {}) as DataRow;
    const tenant = String(pick(t, "tenant_id", "tenantId"));
    const items: { tenant: string; key: string; used: number; limit: number }[] = [];
    const maxTokens = num(pick(quota, "maxTokensPerMonth", "max_tokens_per_month"));
    const maxConnections = num(pick(quota, "maxSseConnections", "max_sse_connections"));
    const budgetCents = num(pick(t, "budget_cents", "budgetCents"));
    const tokensUsed = num(pick(metrics, "tokensUsed", "tokens_used", "monthlyTokens"))
      || usage.reduce((s, r) => s + num(pick(r, "prompt_tokens")) + num(pick(r, "completion_tokens")), 0);
    const connUsed = num(pick(metrics, "activeSseConnections", "active_sse_connections"));
    const costUsed = num(pick(metrics, "costCents", "cost_cents"))
      || usage.reduce((s, r) => s + num(pick(r, "cost_micro", "costMicro")) / 10000, 0);
    if (maxTokens > 0) items.push({ tenant, key: "月度 Token 配额", used: tokensUsed, limit: maxTokens });
    if (maxConnections > 0) items.push({ tenant, key: "SSE 并发配额", used: connUsed, limit: maxConnections });
    if (budgetCents > 0) items.push({ tenant, key: "预算（分）", used: costUsed, limit: budgetCents });
    return items;
  });

  return (
    <Tabs items={[
      { key: "widgets", label: "展示块与插件管理", children: (
        <Space direction="vertical" size="middle" style={{ width: "100%" }}>
          <ErrorBanner error={err} />
          <Card size="small" title="已注册展示块类型（web-widgets 插件点 · 未注册 type 降级为 citation 文本卡）">
            <Table size="small" pagination={false} rowKey={(r, i) => String(r.type ?? i)} dataSource={widgets}
              columns={[
                { title: "type", dataIndex: "type", render: (v) => <Tag color="blue">{pretty(v)}</Tag> },
                { title: "名称", dataIndex: "label", render: (v, r) => pretty(v ?? r.description) },
                { title: "所需字段", dataIndex: "required", render: pretty, ellipsis: true },
                { title: "渲染器", dataIndex: "renderer", render: (v) => pretty(v ?? "内置 registry") },
                { title: "全局状态", dataIndex: "enabled", render: (v) => <Tag color={v === false ? "red" : "green"}>{v === false ? "停用" : "启用"}</Tag> },
                { title: "操作", render: (_, r) => (
                  <Button size="small" onClick={() => void toggleWidget(r)}>
                    {r.enabled === false ? "启用" : "停用"}
                  </Button>
                ) },
              ]} />
          </Card>
          <Card size="small" title="按 App 配置展示块开关" extra={
            <Space>
              <Select value={selectedApp} onChange={setSelectedApp} style={{ width: 240 }}
                options={apps.map((a) => ({ value: String(pick(a, "app_slug", "appSlug")), label: String(a.name ?? pick(a, "app_slug", "appSlug")) }))} />
              <Button type="primary" disabled={!selectedApp} onClick={saveAppWidgets}>保存开关</Button>
            </Space>}>
            <Checkbox.Group value={appWidgets} onChange={(v) => setAppWidgets(v.map(String))}
              options={widgets.map((w) => ({ label: `${String(w.type)} · ${pretty(w.label ?? w.description)}`, value: String(w.type) }))} />
          </Card>
        </Space>
      ) },
      { key: "metering", label: "计量与配额", children: (
        <Space direction="vertical" size="middle" style={{ width: "100%" }}>
          <Alert type="info" showIcon message="按 token / 请求 / 存储计量扣减，超限触发 TENANT_QUOTA_EXCEEDED 降级与预算告警。" />
          <Card size="small" title="预算与配额告警">
            {quotaAlerts.length === 0 ? <Alert type="success" showIcon message="暂未配置配额阈值或预算" /> :
              quotaAlerts.map((a, i) => {
                const ratio = a.limit ? a.used / a.limit : 0;
                const pct = Math.min(100, Math.round(ratio * 100));
                return (
                  <div key={`${a.tenant}-${a.key}-${i}`} style={{ marginBottom: 12 }}>
                    <Space>
                      <strong>{a.tenant}</strong><span>{a.key}</span>
                      <span className="kh-mono">{a.used.toLocaleString()} / {a.limit.toLocaleString()}</span>
                      {ratio >= 0.8 && <Tag color="red">预算告警</Tag>}
                    </Space>
                    <Progress percent={pct} status={ratio >= 1 ? "exception" : ratio >= 0.8 ? "active" : "normal"} size="small" />
                  </div>
                );
              })}
          </Card>
          <Card size="small" title="计量明细（usage_record）">
            <Table size="small" rowKey={(r, i) => String(pick(r, "usage_id", "usageId") ?? i)}
              dataSource={usage} pagination={{ pageSize: 10 }}
              columns={[
                { title: "tenant", dataIndex: "tenant_id" },
                { title: "app", dataIndex: "app_id" },
                { title: "scene", dataIndex: "scene" },
                { title: "prompt tokens", dataIndex: "prompt_tokens" },
                { title: "completion tokens", dataIndex: "completion_tokens" },
                { title: "cost_micro", dataIndex: "cost_micro" },
                { title: "TTFT(ms)", dataIndex: "ttft_ms" },
                { title: "时间", dataIndex: "ts" },
              ]} />
          </Card>
        </Space>
      ) },
    ]} />
  );
};
