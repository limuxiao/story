import React, { useCallback, useEffect, useState } from "react";
import {
  Alert, Button, Card, Checkbox, ColorPicker, Form, Input, Modal, Radio, Select, Space, Switch,
  Table, Tag, Typography, Upload, message,
} from "antd";
import { RocketOutlined, UploadOutlined } from "@ant-design/icons";
import { errorMessage, get, listAll, pick, post, pretty, put, session, upload, type Row as DataRow } from "../api";
import { CHUNK_STRATEGIES, defaultPolicy, formToPolicy } from "../policy";
import { ErrorBanner } from "../ui";

const ALL_WIDGETS = ["citation", "kv", "table", "relation"];
const ACCESS_MODES = ["public", "token", "member", "sso"];

const randomSlug = () => `app-${Math.random().toString(36).slice(2, 8)}`;

export const Apps: React.FC = () => {
  const [apps, setApps] = useState<DataRow[]>([]);
  const [kbs, setKbs] = useState<DataRow[]>([]);
  const [templates, setTemplates] = useState<DataRow[]>([]);
  const [releases, setReleases] = useState<DataRow[]>([]);
  const [profile, setProfile] = useState<DataRow | null>(null);
  const [registeredWidgets, setRegisteredWidgets] = useState<string[]>(ALL_WIDGETS);
  const [selected, setSelected] = useState<string | null>(null);
  const [deriveOpen, setDeriveOpen] = useState(false);
  const [deriveMode, setDeriveMode] = useState<"existing" | "new">("existing");
  const [deriveBusy, setDeriveBusy] = useState(false);
  const [derivedResult, setDerivedResult] = useState<{ slug: string; url: string; key: string | null } | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [derivedKey, setDerivedKey] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [form] = Form.useForm();
  const [deriveForm] = Form.useForm();
  const [saving, setSaving] = useState(false);

  const reload = useCallback(() => {
    listAll<DataRow>("/apps").then((r) => {
      setApps(r);
      setSelected((prev) => (prev && r.some((a) => String(pick(a, "app_slug", "appSlug")) === prev)
        ? prev : String(pick(r[0], "app_slug", "appSlug") ?? "") || null));
    }).catch((e) => setErr(e));
    listAll<DataRow>("/kbs").then(setKbs).catch(() => {});
    listAll<DataRow>("/templates").then(setTemplates).catch(() => {});
    listAll<DataRow>("/widgets").then((rows) => {
      const types = rows.map((r) => String(pick(r, "type", "widgetType", "name"))).filter(Boolean);
      if (types.length) setRegisteredWidgets(Array.from(new Set([...ALL_WIDGETS, ...types])));
    }).catch(() => {});
  }, []);
  useEffect(reload, []);

  const loadSelected = useCallback(() => {
    if (!selected) return;
    const slug = encodeURIComponent(selected);
    get<DataRow>(`/apps/${slug}/profile`).then((p) => {
      setProfile(p);
      const brand = (p.brand ?? {}) as DataRow;
      const interaction = (p.interaction ?? {}) as DataRow;
      const access = (p.access ?? {}) as DataRow;
      form.setFieldsValue({
        primaryColor: brand.primaryColor ?? "#1F4FD8",
        logoUrl: brand.logoUrl,
        title: brand.title,
        welcome: brand.welcome,
        suggestedQuestions: brand.suggestedQuestions ?? [],
        disclaimer: brand.disclaimer,
        widgets: p.widgets ?? ALL_WIDGETS,
        accessMode: access.mode ?? "public",
        allowedAcl: access.allowedAcl ?? [],
        multiTurn: interaction.multiTurn ?? true,
        stream: interaction.stream ?? true,
        citationStyle: interaction.citationStyle ?? "[n]",
        emptyHint: interaction.emptyHint,
        language: interaction.language ?? "zh-CN",
      });
    }).catch(() => setProfile(null));
    listAll<DataRow>(`/apps/${slug}/releases`).then(setReleases).catch(() => setReleases([]));
  }, [selected, form]);
  useEffect(loadSelected, [loadSelected]);

  const saveProfile = async () => {
    if (!selected || !profile) return;
    const v = await form.validateFields();
    const next: DataRow = {
      ...profile,
      brand: {
        ...((profile.brand ?? {}) as DataRow),
        primaryColor: typeof v.primaryColor === "string" ? v.primaryColor : "#1F4FD8",
        logoUrl: v.logoUrl || undefined,
        title: v.title,
        welcome: v.welcome,
        suggestedQuestions: v.suggestedQuestions ?? [],
        disclaimer: v.disclaimer,
      },
      widgets: v.widgets ?? [],
      access: { mode: v.accessMode ?? "public", allowedAcl: v.allowedAcl ?? [] },
      interaction: {
        multiTurn: Boolean(v.multiTurn), stream: Boolean(v.stream),
        citationStyle: v.citationStyle ?? "[n]",
        emptyHint: v.emptyHint, language: v.language ?? "zh-CN",
      },
    };
    setSaving(true);
    try {
      await put(`/apps/${encodeURIComponent(selected)}/profile`, next);
      message.success("App Profile 已更新（profileVersion 递增）");
      loadSelected(); reload();
    } catch {
      try { await post(`/apps/${encodeURIComponent(selected)}/profile`, next); message.success("App Profile 已保存"); loadSelected(); }
      catch (e) { message.error(errorMessage(e)); }
    } finally { setSaving(false); }
  };

  const openDerive = () => {
    setDerivedResult(null);
    deriveForm.resetFields();
    deriveForm.setFieldsValue({
      deriveMode: "existing",
      widgets: ALL_WIDGETS,
      primaryColor: "#1F4FD8",
      accessMode: "public",
      appSlug: randomSlug(),
      domain: "general",
      chunkingStrategy: "heading_hierarchical",
      maxTokens: 500,
      overlap: 60,
    });
    setDeriveMode("existing");
    setDeriveOpen(true);
  };

  /** 一步到位：按需先建知识库（并上传可选文档），再衍生应用并签发 API Key。 */
  const derive = async () => {
    const v = await deriveForm.validateFields();
    setDeriveBusy(true);
    try {
      let kbId = v.kbId as string | undefined;
      if (deriveMode === "new") {
        const chunking = {
          strategy: v.chunkingStrategy ?? "heading_hierarchical",
          max_tokens: Number(v.maxTokens ?? 500),
          overlap: Number(v.overlap ?? 60),
        };
        const created = await post<{ kbId?: string; kb_id?: string }>("/kbs", {
          name: v.kbName, domain: v.domain || "general", templateId: v.templateId,
          chunkingStrategy: chunking.strategy, chunkPolicy: chunking,
          policy: formToPolicy({ ...defaultPolicy(), chunking }),
        });
        kbId = String(created?.kbId ?? created?.kb_id ?? "");
        if (!kbId) throw new Error("新建知识库未返回 kbId");
        const files: File[] = ((v.files as { fileList?: { originFileObj?: File }[] } | undefined)?.fileList ?? [])
          .map((f) => f.originFileObj).filter((f): f is File => Boolean(f));
        for (const file of files) {
          try { await upload(`/kbs/${encodeURIComponent(kbId)}/documents`, [file], { docVersion: "v1", sourceType: "upload" }); }
          catch (e) { message.warning(`文档 ${file.name} 上传失败：${errorMessage(e)}`); }
        }
      }
      if (!kbId) throw new Error("请选择或新建知识库");

      const res = await post<{ url?: string; appId?: string; appSlug?: string }>("/apps/derive", {
        kbId,
        appSlug: v.appSlug,
        name: v.name,
        widgets: v.widgets ?? ["citation"],
        accessMode: v.accessMode ?? "public",
        primaryColor: typeof v.primaryColor === "string" ? v.primaryColor : "#1F4FD8",
        welcome: v.welcome || "请输入您的问题",
        disclaimer: v.disclaimer || "答案仅供参考，请核对原文。",
        suggestedQuestions: v.suggestedQuestions ?? [],
      });
      let key: string | null = null;
      try {
        const issued = await post<{ apiKey?: string }>(
          `/tenants/${encodeURIComponent(session.tenantId)}/api-keys`,
          { appId: res.appId, scopes: ["chat:stream", "kb:read"] },
        );
        key = issued.apiKey ?? null;
      } catch { /* 签发失败不阻断衍生 */ }
      if (key) setDerivedKey(key);
      const slug = String(res.appSlug ?? v.appSlug);
      const url = String(res.url ?? `/a/${slug}`);
      setDerivedResult({ slug, url, key });
      setDeriveOpen(false);
      reload();
      setSelected(slug);
      message.success(`应用已一步衍生：${url}`);
    } catch (e) { message.error(errorMessage(e)); }
    finally { setDeriveBusy(false); }
  };

  const publish = async () => {
    if (!selected) return;
    try {
      const res = await post<{ releaseVersion?: number }>(`/apps/${encodeURIComponent(selected)}/publish`, {});
      message.success(`发布成功 release v${res.releaseVersion ?? "+"}：已绑定 KB×策略×Profile×索引版本`);
      setPublishOpen(false); loadSelected(); reload();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const rollback = async (version: number) => {
    if (!selected) return;
    try {
      await post(`/apps/${encodeURIComponent(selected)}/rollback`, { releaseVersion: version });
      message.success(`已整体回滚到 release v${version}`); loadSelected(); reload();
    } catch (e) { message.error(errorMessage(e)); }
  };

  if (err && !apps.length) return <Alert type="error" showIcon message="应用模块不可用" description={errorMessage(err)} />;

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <ErrorBanner error={err && apps.length ? err : null} />
      <Card size="small" title="应用管理与一键衍生"
        extra={<Space>
          <Button onClick={reload}>刷新</Button>
          <Button type="primary" icon={<RocketOutlined />} onClick={openDerive}>一步衍生应用</Button>
        </Space>}>
        {derivedResult && <Alert type="success" showIcon closable onClose={() => setDerivedResult(null)}
          style={{ marginBottom: 12 }}
          message={`应用 ${derivedResult.slug} 已就绪`}
          description={<Space wrap>
            <Button type="primary" size="small" onClick={() => window.open(derivedResult.url, "_blank")}>立即打开应用</Button>
            <TypographyLink url={derivedResult.url} />
            {derivedResult.key && <span className="kh-mono">API Key：{derivedResult.key}</span>}
          </Space>} />}
        {derivedKey && <Alert type="warning" showIcon closable onClose={() => setDerivedKey(null)} style={{ marginBottom: 12 }}
          message="衍生应用 API Key（仅展示一次）" description={<code className="kh-mono">{derivedKey}</code>} />}
        <Table rowKey={(r, i) => String(pick(r, "app_id", "appId") ?? i)} dataSource={apps} size="small" pagination={false}
          onRow={(r) => ({ onClick: () => setSelected(String(pick(r, "app_slug", "appSlug") ?? "")) })}
          rowClassName={(r) => (String(pick(r, "app_slug", "appSlug")) === selected ? "ant-table-row-selected" : "")}
          columns={[
            { title: "appSlug", dataIndex: "app_slug" },
            { title: "名称", dataIndex: "name" },
            { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "PUBLISHED" ? "green" : "default"}>{pretty(v)}</Tag> },
            { title: "Profile v", dataIndex: "profile_version" },
            { title: "Release v", dataIndex: "release_version" },
            { title: "用户链接", render: (_, r) => <a href={`/a/${String(pick(r, "app_slug", "appSlug"))}`} target="_blank" rel="noreferrer">
              /a/{String(pick(r, "app_slug", "appSlug"))}
            </a> },
          ]} />
      </Card>

      {selected && (
        <Card size="small" title={`${selected} · App Profile 编辑器（契约驱动，不改前端代码）`}
          extra={<Space>
            <Button type="primary" onClick={() => setPublishOpen(true)}>发布 / 灰度</Button>
            <Button onClick={() => window.open(`/a/${selected}`, "_blank")}>打开应用</Button>
          </Space>}>
          <Form form={form} layout="vertical">
            <Space wrap size="middle" align="start" style={{ width: "100%" }}>
              <Form.Item name="primaryColor" label="主题色">
                <ColorPicker showText />
              </Form.Item>
              <Form.Item name="logoUrl" label="Logo URL"><Input placeholder="/assets/logo.svg" style={{ width: 220 }} /></Form.Item>
              <Form.Item name="title" label="标题" rules={[{ required: true }]}><Input style={{ width: 220 }} /></Form.Item>
              <Form.Item name="accessMode" label="访问模式 access.mode" rules={[{ required: true }]}>
                <Select style={{ width: 140 }} options={ACCESS_MODES.map((v) => ({ value: v, label: v }))} />
              </Form.Item>
              <Form.Item name="citationStyle" label="引用格式">
                <Select style={{ width: 110 }} options={["[n]", "【n】"].map((v) => ({ value: v, label: v }))} />
              </Form.Item>
              <Form.Item name="language" label="语言"><Input style={{ width: 100 }} /></Form.Item>
            </Space>
            <Form.Item name="welcome" label="欢迎语"><Input /></Form.Item>
            <Form.Item name="suggestedQuestions" label="推荐问题">
              <Select mode="tags" placeholder="输入后回车添加" />
            </Form.Item>
            <Form.Item name="disclaimer" label="免责声明（常驻展示）"><Input /></Form.Item>
            <Form.Item name="emptyHint" label="空状态/输入框引导"><Input /></Form.Item>
            <Form.Item name="widgets" label="启用的展示块 widgets">
              <Checkbox.Group options={registeredWidgets.map((w) => ({ label: w, value: w }))} />
            </Form.Item>
            <Space wrap>
              <Form.Item name="multiTurn" label="多轮对话" valuePropName="checked"><Switch /></Form.Item>
              <Form.Item name="stream" label="SSE 流式" valuePropName="checked"><Switch /></Form.Item>
              <Form.Item name="allowedAcl" label="允许访问 ACL（可选）">
                <Select mode="tags" style={{ width: 260 }} />
              </Form.Item>
            </Space>
            <Button type="primary" loading={saving} onClick={saveProfile}>保存 Profile</Button>
          </Form>
          {profile && <details style={{ marginTop: 12 }}>
            <summary style={{ cursor: "pointer", color: "#1f4fd8" }}>查看完整 Profile JSON</summary>
            <pre className="kh-json">{JSON.stringify(profile, null, 2)}</pre>
          </details>}
          {releases.length > 0 && (
            <Table style={{ marginTop: 12 }} size="small" rowKey={(r, i) => String(pick(r, "release_version", "releaseVersion") ?? i)}
              dataSource={releases} pagination={false} title={() => "发布版本与整体回滚（KB 策略 + Profile + 索引版本）"}
              columns={[
                { title: "releaseVersion", dataIndex: "release_version" },
                { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "PUBLISHED" ? "green" : "default"}>{pretty(v)}</Tag> },
                { title: "发布时间", dataIndex: "published_at" },
                { title: "发布者", dataIndex: "published_by" },
                { title: "操作", render: (_, r) => <Button size="small" onClick={() => rollback(Number(pick(r, "release_version", "releaseVersion")))}>回滚到此版本</Button> },
              ]} />
          )}
        </Card>
      )}

      <Modal title="一步衍生应用（选择或新建知识库 → 配置外观 → 一次生成）" open={deriveOpen}
        onOk={() => void derive()} onCancel={() => setDeriveOpen(false)} width={720}
        okText="一步创建知识库并衍生应用" confirmLoading={deriveBusy}>
        <Alert type="info" showIcon style={{ marginBottom: 14 }}
          message="一次提交完成：按需建库（含切分策略与可选文档上传）→ 衍生应用 → 签发 API Key，无需在多个页面间来回切换。" />
        <Form form={deriveForm} layout="vertical">
          <Form.Item name="deriveMode" label="知识库来源">
            <Radio.Group onChange={(e) => setDeriveMode(e.target.value as "existing" | "new")}>
              <Radio.Button value="existing">选择已有知识库</Radio.Button>
              <Radio.Button value="new">直接新建知识库</Radio.Button>
            </Radio.Group>
          </Form.Item>

          {deriveMode === "existing" ? (
            <Form.Item name="kbId" label="绑定知识库" rules={[{ required: true, message: "请选择知识库" }]}>
              <Select placeholder="选择已有知识库"
                options={kbs.map((k) => ({ value: String(pick(k, "kb_id", "kbId")), label: `${pretty(pick(k, "name", "kb_id"))} (${String(pick(k, "kb_id"))})` }))} />
            </Form.Item>
          ) : (
            <Card size="small" title="新建知识库" style={{ marginBottom: 14, background: "#f8fafc" }}>
              <Space wrap style={{ width: "100%" }}>
                <Form.Item name="kbName" label="知识库名称" rules={[{ required: true, message: "请输入知识库名称" }]}>
                  <Input placeholder="如 我的知识库" style={{ width: 220 }} />
                </Form.Item>
                <Form.Item name="domain" label="领域标识" rules={[{ required: true }]}>
                  <Input placeholder="如 my_domain" style={{ width: 160 }} />
                </Form.Item>
                <Form.Item name="templateId" label="领域模板（可选）">
                  <Select allowClear style={{ width: 200 }} placeholder="继承模板策略"
                    options={templates.map((t) => ({ value: String(pick(t, "template_id")), label: `${pretty(t.name)} (${String(pick(t, "template_id"))})` }))} />
                </Form.Item>
              </Space>
              <Space wrap style={{ width: "100%" }}>
                <Form.Item name="chunkingStrategy" label="切分策略" rules={[{ required: true }]}>
                  <Select style={{ width: 260 }} options={CHUNK_STRATEGIES} />
                </Form.Item>
                <Form.Item name="maxTokens" label="max_tokens"><Input type="number" style={{ width: 110 }} /></Form.Item>
                <Form.Item name="overlap" label="重叠长度"><Input type="number" style={{ width: 110 }} /></Form.Item>
              </Space>
              <Form.Item name="files" label="上传初始文档（可选，建库后立即上传）" valuePropName="fileList"
                getValueFromEvent={(e) => (Array.isArray(e) ? e : e?.fileList)}>
                <Upload beforeUpload={() => false} multiple
                  accept=".md,.html,.json,.txt,.csv,.pdf,.docx,.xlsx">
                  <Button icon={<UploadOutlined />}>选择文件</Button>
                </Upload>
              </Form.Item>
            </Card>
          )}

          <Space wrap style={{ width: "100%" }}>
            <Form.Item name="name" label="应用名称" rules={[{ required: true, message: "请输入应用名称" }]}>
              <Input placeholder="如 我的问答助手" style={{ width: 220 }} />
            </Form.Item>
            <Form.Item name="appSlug" label="appSlug（小写字母/数字/连字符）" rules={[{ required: true, pattern: /^[a-z0-9-]+$/ }]}>
              <Space.Compact style={{ width: 180 }}>
                <Input />
                <Button onClick={() => deriveForm.setFieldValue("appSlug", randomSlug())}>换一个</Button>
              </Space.Compact>
            </Form.Item>
            <Form.Item name="primaryColor" label="主题色"><Input style={{ width: 110 }} /></Form.Item>
            <Form.Item name="accessMode" label="访问策略">
              <Select style={{ width: 120 }} options={ACCESS_MODES.map((v) => ({ value: v, label: v }))} />
            </Form.Item>
          </Space>
          <Form.Item name="widgets" label="展示块组合（widgets）" rules={[{ required: true, type: "array", min: 1 }]}>
            <Checkbox.Group options={registeredWidgets.map((w) => ({ label: w, value: w }))} />
          </Form.Item>
          <Space wrap style={{ width: "100%" }}>
            <Form.Item name="welcome" label="欢迎语"><Input style={{ width: 260 }} /></Form.Item>
            <Form.Item name="disclaimer" label="免责声明"><Input style={{ width: 260 }} /></Form.Item>
            <Form.Item name="suggestedQuestions" label="推荐问题（回车添加）"><Select mode="tags" style={{ width: 260 }} /></Form.Item>
          </Space>
        </Form>
      </Modal>
      <Modal title="发布应用（需 Gate 通过）" open={publishOpen} onOk={publish} onCancel={() => setPublishOpen(false)}>
        <p>将当前 KB 策略版本、活跃索引版本与 App Profile 整体固化为 releaseVersion，支持一键回滚。</p>
      </Modal>
    </Space>
  );
};

const TypographyLink: React.FC<{ url: string }> = ({ url }) => (
  <Typography.Text copyable={{ text: `${window.location.origin}${url}` }}>{url}</Typography.Text>
);
