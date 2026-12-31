import React, { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, message } from "antd";
import { del, errorMessage, get, listAll, pick, post, pretty, session, type Row as DataRow } from "../api";
import { ErrorBanner, JsonEditor } from "../ui";

const QUOTA_HINT = JSON.stringify({
  maxKbs: 10, maxDocs: 500, maxTokensPerMonth: 10000000,
  maxSseConnections: 50, maxStorageMb: 10240,
}, null, 2);

/** 依次尝试候选列表路径，兼容不同后端路由组织。 */
async function tryLists(paths: string[]): Promise<DataRow[]> {
  for (const p of paths) {
    try { return await listAll<DataRow>(p); } catch { /* try next */ }
  }
  return [];
}

export const Tenants: React.FC = () => {
  const [tenants, setTenants] = useState<DataRow[]>([]);
  const [keys, setKeys] = useState<DataRow[]>([]);
  const [roles, setRoles] = useState<DataRow[]>([]);
  const [members, setMembers] = useState<DataRow[]>([]);
  const [audit, setAudit] = useState<DataRow[]>([]);
  const [tenantId, setTenantId] = useState(session.tenantId);
  const [issued, setIssued] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [tenantModal, setTenantModal] = useState<{ open: boolean; editing?: DataRow }>({ open: false });
  const [keyModal, setKeyModal] = useState(false);
  const [roleModal, setRoleModal] = useState(false);
  const [memberModal, setMemberModal] = useState(false);
  const [quotaText, setQuotaText] = useState(QUOTA_HINT);
  const [advancedQuota, setAdvancedQuota] = useState(false);
  let quotaObj: DataRow = {};
  try { quotaObj = JSON.parse(quotaText) as DataRow; } catch { /* 高级编辑中 */ }
  const patchQuota = (patch: DataRow) => setQuotaText(JSON.stringify({ ...quotaObj, ...patch }, null, 2));
  const [permissionsText, setPermissionsText] = useState('["kb:read","app:publish"]');
  const [form] = Form.useForm();
  const [keyForm] = Form.useForm();
  const [roleForm] = Form.useForm();
  const [memberForm] = Form.useForm();

  const reload = useCallback(() => {
    listAll<DataRow>("/tenants").then((r) => {
      setTenants(r);
      if (r.length && !r.some((t) => String(pick(t, "tenant_id", "tenantId")) === tenantId)) {
        setTenantId(String(pick(r[0], "tenant_id", "tenantId")));
      }
    }).catch((e) => setErr(e));
    listAll<DataRow>("/audit?limit=50").then(setAudit).catch(() => {});
    tryLists(["/roles", `/tenants/${encodeURIComponent(tenantId)}/roles`]).then(setRoles);
    tryLists(["/members", "/users", `/tenants/${encodeURIComponent(tenantId)}/members`]).then(setMembers);
  }, [tenantId]);

  useEffect(() => { reload(); }, [reload]);
  const reloadKeys = useCallback(() => {
    get(`/tenants/${encodeURIComponent(tenantId)}/api-keys`).then((raw) => {
      const arr = Array.isArray(raw) ? raw as DataRow[] : ((raw as DataRow)?.items ?? []) as DataRow[];
      setKeys(arr);
    }).catch(() => setKeys([]));
  }, [tenantId]);
  useEffect(() => { reloadKeys(); }, [reloadKeys]);

  const openTenant = (row?: DataRow) => {
    setQuotaText(row ? pretty(pick(row, "quota")) || QUOTA_HINT : QUOTA_HINT);
    form.setFieldsValue(row ? {
      tenantId: pick(row, "tenant_id", "tenantId"),
      name: row.name,
      plan: row.plan,
      status: row.status,
      budgetCents: pick(row, "budget_cents", "budgetCents"),
    } : { plan: "standard", status: "ACTIVE" });
    setTenantModal({ open: true, editing: row });
  };

  const saveTenant = async () => {
    let quota: unknown;
    try { quota = JSON.parse(quotaText); }
    catch (e) { message.error(`配额 JSON 无效：${(e as Error).message}`); return; }
    const values = await form.validateFields();
    try {
      await post("/tenants", {
        tenantId: values.tenantId, name: values.name, plan: values.plan,
        status: values.status, quota, budgetCents: Number(values.budgetCents ?? 0),
      });
      message.success("租户与配额已保存");
      setTenantModal({ open: false }); reload();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const issueKey = async () => {
    const v = await keyForm.validateFields();
    let ipWhitelist: string[] | undefined;
    if (v.ipWhitelist) {
      const raw = String(v.ipWhitelist).trim();
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error("必须为数组");
        ipWhitelist = parsed.map(String);
      } catch {
        ipWhitelist = raw.split(/[,\s]+/).filter(Boolean);
      }
    }
    try {
      const res = await post<{ apiKey?: string; key?: string }>(
        `/tenants/${encodeURIComponent(tenantId)}/api-keys`,
        {
          name: v.name, appId: v.appId, scopes: v.scopes ?? ["chat:stream"],
          ipWhitelist: ipWhitelist ?? [],
          expiresAt: v.expiresAt ? new Date(v.expiresAt).toISOString() : undefined,
        },
      );
      const plain = res.apiKey ?? res.key ?? null;
      if (plain) setIssued(plain);
      message.success("API Key 已签发（明文仅展示一次）");
      setKeyModal(false); keyForm.resetFields(); reloadKeys();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const revokeKey = async (row: DataRow) => {
    const id = String(pick(row, "key_id", "keyId"));
    try {
      await post(`/api-keys/${encodeURIComponent(id)}/revoke`, {});
      message.success("API Key 已吊销");
      reloadKeys(); reload();
    } catch (e) {
      try { await del(`/api-keys/${encodeURIComponent(id)}`); message.success("API Key 已删除"); reloadKeys(); }
      catch (e2) { message.error(errorMessage(e2 ?? e)); }
    }
  };

  const saveRole = async () => {
    let permissions: unknown;
    try { permissions = JSON.parse(permissionsText); }
    catch (e) { message.error(`权限 JSON 无效：${(e as Error).message}`); return; }
    const v = await roleForm.validateFields();
    try {
      await post("/roles", { ...v, tenantId, permissions });
      message.success("角色已保存"); setRoleModal(false); roleForm.resetFields(); reload();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const saveMember = async () => {
    const v = await memberForm.validateFields();
    try {
      await post("/members", { ...v, tenantId });
      message.success("成员已添加"); setMemberModal(false); memberForm.resetFields(); reload();
    } catch {
      try {
        await post("/auth/register", { ...v, tenantId });
        message.success("成员账号已注册"); setMemberModal(false); memberForm.resetFields(); reload();
      } catch (e) { message.error(errorMessage(e)); }
    }
  };

  if (err && !tenants.length) return <Alert type="error" showIcon message="租户模块不可用" description={errorMessage(err)} />;

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <ErrorBanner error={err && tenants.length ? err : null} />
      <Card size="small" title="租户与配额" extra={<Button type="primary" onClick={() => openTenant()}>新建租户</Button>}>
        <Table rowKey={(r, i) => String(pick(r, "tenant_id", "tenantId") ?? i)} dataSource={tenants} size="small" pagination={false}
          columns={[
            { title: "tenant_id", dataIndex: "tenant_id" },
            { title: "名称", dataIndex: "name" },
            { title: "套餐", dataIndex: "plan" },
            { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "ACTIVE" ? "green" : "red"}>{pretty(v)}</Tag> },
            { title: "预算(分)", dataIndex: "budget_cents", render: (v) => v == null ? "-" : numText(v) },
            { title: "配额", dataIndex: "quota", render: pretty, ellipsis: true },
            { title: "操作", render: (_, r) => <Button size="small" onClick={() => openTenant(r)}>编辑配额</Button> },
          ]} />
      </Card>

      <Card size="small" title="RBAC 角色与成员" extra={
        <Space><Button onClick={() => setRoleModal(true)}>新增角色</Button><Button type="primary" onClick={() => setMemberModal(true)}>添加成员</Button></Space>}>
        <Table size="small" pagination={false} title={() => "角色"} rowKey={(r, i) => String(pick(r, "role_id", "roleId", "name") ?? i)}
          dataSource={roles} columns={[
            { title: "role_id", dataIndex: "role_id", render: (v, r) => pretty(v ?? pick(r, "roleId")) },
            { title: "名称", dataIndex: "name" },
            { title: "权限", dataIndex: "permissions", render: pretty, ellipsis: true },
            { title: "说明", dataIndex: "description" },
          ]} />
        <Table style={{ marginTop: 12 }} size="small" pagination={false} title={() => "成员"} rowKey={(r, i) => String(pick(r, "user_id", "userId", "username") ?? i)}
          dataSource={members} columns={[
            { title: "user_id", dataIndex: "user_id", render: (v, r) => pretty(v ?? pick(r, "userId")) },
            { title: "用户名", dataIndex: "username" },
            { title: "显示名", dataIndex: "display_name", render: (v, r) => pretty(v ?? pick(r, "displayName")) },
            { title: "角色", dataIndex: "roles", render: (v) => Array.isArray(v) ? v.map((x) => <Tag key={String(x)} color="blue">{String(x)}</Tag>) : pretty(v) },
            { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "ACTIVE" ? "green" : "default"}>{pretty(v)}</Tag> },
          ]} />
      </Card>

      <Card size="small" title="API Key（网关按 SHA-256 摘要鉴权）"
        extra={<Space><Select value={tenantId} onChange={setTenantId} style={{ width: 200 }}
          options={tenants.map((t) => ({ value: String(pick(t, "tenant_id", "tenantId")), label: String(t.name) }))} />
          <Button type="primary" onClick={() => setKeyModal(true)}>签发 Key</Button></Space>}>
        {issued && <Alert type="warning" showIcon style={{ marginBottom: 12 }} closable onClose={() => setIssued(null)}
          message="请立即复制并安全保存，此明文仅展示一次" description={<code className="kh-mono">{issued}</code>} />}
        <Table rowKey={(r, i) => String(pick(r, "key_id", "keyId") ?? i)} dataSource={keys} size="small" pagination={false}
          columns={[
            { title: "keyId", dataIndex: "key_id" },
            { title: "名称", dataIndex: "name" },
            { title: "appId", dataIndex: "app_id" },
            { title: "scopes", dataIndex: "scopes", render: pretty },
            { title: "IP 白名单", dataIndex: "ip_whitelist", render: pretty },
            { title: "过期", dataIndex: "expires_at", render: (v, r) => pretty(v ?? pick(r, "expiresAt")) },
            { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "ACTIVE" ? "green" : "default"}>{pretty(v)}</Tag> },
            { title: "操作", render: (_, r) => (
              <Popconfirm title="确认吊销？" onConfirm={() => void revokeKey(r)}>
                <Button size="small" danger>吊销</Button>
              </Popconfirm>
            ) },
          ]} />
      </Card>

      <Card size="small" title="审计日志（只追加，含 before/after 详情）">
        <Table rowKey={(r) => String(r.audit_id)} dataSource={audit} size="small" pagination={{ pageSize: 10 }}
          expandable={{ expandedRowRender: (r) => (
            <div className="kh-json">
              {JSON.stringify({
                before: pick(r, "before_json", "before"),
                after: pick(r, "after_json", "after"),
                detail: pick(r, "detail_json", "detail"),
              }, null, 2)}
            </div>
          ) }}
          columns={[
            { title: "时间", dataIndex: "occurred_at" },
            { title: "操作者", dataIndex: "actor" },
            { title: "动作", dataIndex: "action" },
            { title: "资源", dataIndex: "resource" },
            { title: "变更摘要", render: (_, r) => pretty(pick(r, "detail_json", "detail")), ellipsis: true },
          ]} />
      </Card>

      <Modal title={tenantModal.editing ? "编辑租户配额" : "新建租户"} open={tenantModal.open}
        onOk={saveTenant} onCancel={() => setTenantModal({ open: false })} width={620}>
        <Form form={form} layout="vertical">
          <Form.Item name="tenantId" label="tenantId" rules={[{ required: true }]}>
            <Input disabled={Boolean(tenantModal.editing)} />
          </Form.Item>
          <Space wrap style={{ width: "100%" }}>
            <Form.Item name="name" label="名称" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item name="plan" label="套餐"><Select options={["standard", "enterprise"].map((v) => ({ value: v, label: v }))} style={{ width: 140 }} /></Form.Item>
            <Form.Item name="status" label="状态"><Select options={["ACTIVE", "SUSPENDED"].map((v) => ({ value: v, label: v }))} style={{ width: 140 }} /></Form.Item>
            <Form.Item name="budgetCents" label="预算(分)"><Input type="number" /></Form.Item>
          </Space>
          <Form.Item label="配额设置">
            <Space wrap>
              <span>知识库上限</span>
              <InputNumber min={0} value={Number(quotaObj.maxKbs ?? 10)} onChange={(v) => patchQuota({ maxKbs: Number(v ?? 0) })} />
              <span>文档上限</span>
              <InputNumber min={0} value={Number(quotaObj.maxDocs ?? 500)} onChange={(v) => patchQuota({ maxDocs: Number(v ?? 0) })} />
              <span>月度 Token</span>
              <InputNumber min={0} step={100000} value={Number(quotaObj.maxTokensPerMonth ?? 10000000)}
                onChange={(v) => patchQuota({ maxTokensPerMonth: Number(v ?? 0) })} />
              <span>SSE 并发</span>
              <InputNumber min={0} value={Number(quotaObj.maxSseConnections ?? 50)}
                onChange={(v) => patchQuota({ maxSseConnections: Number(v ?? 0) })} />
              <span>存储 MB</span>
              <InputNumber min={0} value={Number(quotaObj.maxStorageMb ?? 10240)}
                onChange={(v) => patchQuota({ maxStorageMb: Number(v ?? 0) })} />
            </Space>
            <Button size="small" type="link" onClick={() => setAdvancedQuota(!advancedQuota)}>
              {advancedQuota ? "收起配额 JSON" : "高级：编辑配额 JSON"}
            </Button>
            {advancedQuota && <JsonEditor value={quotaText} onChange={setQuotaText} rows={8} />}
          </Form.Item>
        </Form>
      </Modal>

      <Modal title="签发 API Key" open={keyModal} onOk={issueKey} onCancel={() => setKeyModal(false)}>
        <Form form={keyForm} layout="vertical">
          <Form.Item name="name" label="Key 名称"><Input placeholder="如 openapi-key" /></Form.Item>
          <Form.Item name="appId" label="绑定应用 appId（可留空）"><Input /></Form.Item>
          <Form.Item name="scopes" label="scopes" initialValue={["chat:stream", "kb:read"]}>
            <Select mode="multiple" options={["chat:stream", "kb:read", "kb:write", "eval:run", "publish"].map((v) => ({ value: v, label: v }))} />
          </Form.Item>
          <Form.Item name="ipWhitelist" label="IP 白名单（JSON 数组或逗号分隔，留空不限制）">
            <Input placeholder='["127.0.0.1","10.0.0.0/8"]' />
          </Form.Item>
          <Form.Item name="expiresAt" label="过期时间（留空不过期）">
            <Input type="datetime-local" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal title="新增 RBAC 角色" open={roleModal} onOk={saveRole} onCancel={() => setRoleModal(false)}>
        <Form form={roleForm} layout="vertical">
          <Form.Item name="roleId" label="roleId" rules={[{ required: true }]}><Input placeholder="role_kb_editor" /></Form.Item>
          <Form.Item name="name" label="角色名" rules={[{ required: true }]}><Input placeholder="知识编辑者" /></Form.Item>
          <Form.Item name="description" label="说明"><Input /></Form.Item>
        </Form>
        <Form.Item label="permissions JSON">
          <JsonEditor value={permissionsText} onChange={setPermissionsText} rows={5} />
        </Form.Item>
      </Modal>

      <Modal title="添加成员" open={memberModal} onOk={saveMember} onCancel={() => setMemberModal(false)}>
        <Form form={memberForm} layout="vertical">
          <Form.Item name="username" label="用户名" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="password" label="初始密码" rules={[{ required: true }]}><Input.Password /></Form.Item>
          <Form.Item name="displayName" label="显示名"><Input /></Form.Item>
          <Form.Item name="roleId" label="角色">
            <Select allowClear options={roles.map((r) => ({ value: String(pick(r, "role_id", "roleId", "name")), label: String(r.name ?? pick(r, "role_id")) }))} />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
};

function numText(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString() : String(v);
}
