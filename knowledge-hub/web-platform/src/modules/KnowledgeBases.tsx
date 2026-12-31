import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert, Button, Card, Form, Input, Modal, Progress, Select, Space, Table, Tabs,
  Tag, message,
} from "antd";
import { UploadOutlined } from "@ant-design/icons";
import { errorMessage, get, listAll, pick, post, pretty, put, upload, type Row as DataRow } from "../api";
import { CHUNK_STRATEGIES, defaultPolicy, formToPolicy, PolicyForm, policyToForm } from "../policy";
import { ErrorBanner } from "../ui";

const STATUS_COLORS: Record<string, string> = {
  DRAFT: "default", REVIEWING: "orange", PUBLISHED: "green", DEPRECATED: "red", ARCHIVED: "default",
  QUEUED: "default", RUNNING: "processing", SUCCEEDED: "success", FAILED: "error", RETRY: "warning",
};

async function tryLists(paths: string[]): Promise<DataRow[]> {
  for (const p of paths) {
    try { return await listAll<DataRow>(p); } catch { /* next */ }
  }
  return [];
}

export const KnowledgeBases: React.FC = () => {
  const [kbs, setKbs] = useState<DataRow[]>([]);
  const [templates, setTemplates] = useState<DataRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [docs, setDocs] = useState<DataRow[]>([]);
  const [tasks, setTasks] = useState<DataRow[]>([]);
  const [snapshots, setSnapshots] = useState<DataRow[]>([]);
  const [kbDetail, setKbDetail] = useState<DataRow | null>(null);
  const [policyForm, setPolicyForm] = useState<DataRow>(defaultPolicy());
  const [ingestText, setIngestText] = useState('{"docName":"示例文档.md","docType":"md"}');
  const [err, setErr] = useState<unknown>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<DataRow | null>(null);
  const [previewChunks, setPreviewChunks] = useState<DataRow[]>([]);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [wizardForm] = Form.useForm();

  const reloadKbs = useCallback(() => listAll<DataRow>("/kbs").then((r) => {
    setKbs(r);
    setSelected((prev) => (prev && r.some((k) => String(pick(k, "kb_id")) === prev) ? prev : String(pick(r[0], "kb_id") ?? "") || null));
  }).catch((e) => setErr(e)), []);

  useEffect(() => {
    reloadKbs();
    listAll<DataRow>("/templates").then(setTemplates).catch(() => {});
  }, [reloadKbs]);

  const reloadDetail = useCallback(() => {
    if (!selected) return;
    const id = encodeURIComponent(selected);
    get<DataRow>(`/kbs/${id}`).then((r) => {
      setKbDetail(r);
      const p = pick(r, "policy_json", "policyJson", "policy", "chunk_policy_json", "retrieval_policy_json");
      let parsed: unknown = p;
      if (typeof p === "string") {
        try { parsed = JSON.parse(p); } catch { parsed = {}; }
      }
      setPolicyForm(policyToForm(parsed));
    }).catch(() => {});
    listAll<DataRow>(`/kbs/${id}/documents`).then(setDocs).catch(() => setDocs([]));
    listAll<DataRow>(`/kbs/${id}/tasks`).then(setTasks).catch(() => setTasks([]));
    tryLists([`/kbs/${id}/snapshots`, `/kbs/${id}/versions`, `/kbs/${id}/policies`, `/kbs/${id}/index-versions`])
      .then(setSnapshots);
  }, [selected]);
  useEffect(() => { reloadDetail(); }, [reloadDetail]);

  const activeTasks = tasks.some((t) => ["QUEUED", "RUNNING", "RETRY"].includes(String(pick(t, "status"))));
  useEffect(() => {
    if (!activeTasks || !selected) return;
    const timer = window.setInterval(() => {
      listAll<DataRow>(`/kbs/${encodeURIComponent(selected)}/tasks`).then(setTasks).catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [activeTasks, selected]);

  const createKb = async () => {
    const v = await wizardForm.validateFields();
    const chunking = {
      strategy: v.chunkingStrategy,
      max_tokens: v.maxTokens ?? 500,
      overlap: v.overlap ?? 60,
    };
    const policy = formToPolicy({
      ...defaultPolicy(),
      chunking,
    });
    try {
      const res = await post<{ kbId?: string; kb_id?: string }>("/kbs", {
        name: v.name, domain: v.domain, templateId: v.templateId,
        chunkingStrategy: v.chunkingStrategy, chunkPolicy: chunking, policy,
      });
      message.success("知识库已创建（草稿）");
      setWizardOpen(false); wizardForm.resetFields();
      await reloadKbs();
      const newId = String(res?.kbId ?? res?.kb_id ?? "");
      if (newId) setSelected(newId);
    } catch (e) { message.error(errorMessage(e)); }
  };

  const doUpload = async (files: FileList | null) => {
    if (!selected || !files?.length) return;
    setUploading(true);
    let ok = 0;
    for (const file of Array.from(files)) {
      try {
        await upload(`/kbs/${encodeURIComponent(selected)}/documents`, [file], {
          docVersion: "v1", sourceType: "upload",
        });
        ok++;
      } catch (e) { message.error(`${file.name}: ${errorMessage(e)}`); }
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = "";
    if (ok) { message.success(`${ok} 个文件上传成功`); reloadDetail(); }
  };

  const preview = async (doc: DataRow) => {
    if (!selected) return;
    const docId = String(pick(doc, "doc_id", "docId"));
    setPreviewDoc(doc);
    setPreviewLoading(true);
    setPreviewChunks([]);
    try {
      const raw = await get<unknown>(`/kbs/${encodeURIComponent(selected)}/documents/${encodeURIComponent(docId)}/preview`);
      const arr = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object"
          ? ((raw as DataRow).chunks ?? (raw as DataRow).items ?? (raw as DataRow).preview ?? (raw as DataRow).blocks ?? []) as unknown[]
          : [];
      setPreviewChunks(arr.filter((x): x is DataRow => Boolean(x) && typeof x === "object"));
    } catch (e) { message.error(errorMessage(e)); }
    finally { setPreviewLoading(false); }
  };

  const retryTask = async (task: DataRow) => {
    if (!selected) return;
    const taskId = String(pick(task, "task_id", "taskId"));
    try {
      await post(`/kbs/${encodeURIComponent(selected)}/tasks/${encodeURIComponent(taskId)}/retry`, {});
      message.success("已重新排队入库任务"); reloadDetail();
    } catch {
      try { await post(`/ingest-tasks/${encodeURIComponent(taskId)}/retry`, {}); message.success("已重试"); reloadDetail(); }
      catch (e) { message.error(errorMessage(e)); }
    }
  };

  const savePolicy = async () => {
    if (!selected) return;
    try {
      const res = await put<{ policyVersion?: number }>(`/kbs/${encodeURIComponent(selected)}/policy`, formToPolicy(policyForm));
      message.success(`策略已热更新，v${res?.policyVersion ?? "+"} 生效`);
      reloadKbs(); reloadDetail();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const createTask = async () => {
    if (!selected) return;
    let body: unknown;
    try { body = JSON.parse(ingestText); }
    catch (e) { message.error(`任务 JSON 无效：${(e as Error).message}`); return; }
    try {
      const res = await post<{ taskId?: string }>(`/kbs/${encodeURIComponent(selected)}/ingest`, body);
      message.success(`入库任务已排队：${res?.taskId ?? ""}`); reloadDetail();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const rollbackSnapshot = async (row: DataRow) => {
    if (!selected) return;
    try {
      await post(`/kbs/${encodeURIComponent(selected)}/rollback`, {
        policyVersion: pick(row, "policy_version", "policyVersion"),
        indexVersion: pick(row, "index_version", "indexVersion"),
        snapshotId: pick(row, "snapshot_id", "snapshotId", "version"),
      });
      message.success("已回滚到所选版本快照"); reloadKbs(); reloadDetail();
    } catch (e) { message.error(errorMessage(e)); }
  };

  if (err && !kbs.length) return <Alert type="error" showIcon message="知识库模块不可用" description={errorMessage(err)} />;

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <ErrorBanner error={err && kbs.length ? err : null} />
      <Card size="small" title="知识库列表（发布状态机 DRAFT→REVIEWING→PUBLISHED→DEPRECATED→ARCHIVED）"
        extra={<Space><Button onClick={reloadKbs}>刷新</Button><Button type="primary" onClick={() => setWizardOpen(true)}>建库向导</Button></Space>}>
        <Table rowKey={(r, i) => String(pick(r, "kb_id", "kbId") ?? i)} dataSource={kbs} size="small" pagination={false}
          onRow={(r) => ({ onClick: () => setSelected(String(pick(r, "kb_id", "kbId") ?? "")) })}
          rowClassName={(r) => (String(pick(r, "kb_id", "kbId")) === selected ? "ant-table-row-selected" : "")}
          columns={[
            { title: "kb_id", dataIndex: "kb_id" },
            { title: "名称", dataIndex: "name" },
            { title: "领域", dataIndex: "domain" },
            { title: "模板", dataIndex: "template_id" },
            { title: "策略版本", dataIndex: "policy_version" },
            { title: "活跃索引", dataIndex: "active_index_version" },
            { title: "状态", dataIndex: "status", render: (v) => <Tag color={STATUS_COLORS[String(v)] ?? "default"}>{pretty(v)}</Tag> },
          ]} />
      </Card>

      <Tabs items={[
        { key: "docs", label: "文档接入与入库任务", children: (
          <>
            <Card size="small" title={`文档清单${selected ? ` · ${selected}` : ""}`}
              extra={<Space>
                <input ref={fileRef} type="file" multiple
                  accept=".md,.html,.json,.txt,.csv,.pdf,.docx,.xlsx"
                  style={{ display: "none" }} onChange={(e) => void doUpload(e.target.files)} />
                <Button icon={<UploadOutlined />} loading={uploading} disabled={!selected}
                  onClick={() => fileRef.current?.click()}>批量上传文件</Button>
              </Space>}>
              <Table rowKey={(r, i) => String(pick(r, "doc_id", "docId") ?? i)} dataSource={docs} size="small" pagination={false}
                columns={[
                  { title: "doc_id", dataIndex: "doc_id" },
                  { title: "名称", dataIndex: "doc_name" },
                  { title: "版本", dataIndex: "doc_version" },
                  { title: "类型", dataIndex: "doc_type" },
                  { title: "状态", dataIndex: "status", render: (v) => <Tag color={STATUS_COLORS[String(v)] ?? "blue"}>{pretty(v)}</Tag> },
                  { title: "解析预览", render: (_, r) => (
                    <Button size="small" disabled={!selected} onClick={() => void preview(r)}>预览切分</Button>
                  ) },
                ]} />
              <details style={{ marginTop: 12 }}>
                <summary style={{ cursor: "pointer", color: "#1f4fd8", fontSize: 12 }}>高级：手动创建入库任务</summary>
                <div style={{ marginTop: 6 }}>
                  <Input.TextArea rows={2} value={ingestText} onChange={(e) => setIngestText(e.target.value)} />
                  <Button size="small" style={{ marginTop: 6 }} disabled={!selected} onClick={createTask}>创建入库任务</Button>
                </div>
              </details>
            </Card>
            <Card size="small" title="入库任务状态机（stage / progress / attempt / retry）" style={{ marginTop: 12 }}>
              <Table rowKey={(r, i) => String(pick(r, "task_id", "taskId") ?? i)} dataSource={tasks} size="small" pagination={false}
                columns={[
                  { title: "taskId", dataIndex: "task_id" },
                  { title: "阶段", dataIndex: "stage", render: (v) => pretty(v ?? "-") },
                  { title: "状态", dataIndex: "status", render: (v) => <Tag color={STATUS_COLORS[String(v)] ?? "default"}>{pretty(v)}</Tag> },
                  { title: "进度", dataIndex: "progress", render: (v) => <Progress percent={Number(v ?? 0)} size="small" style={{ width: 100 }} /> },
                  { title: "尝试次数", dataIndex: "attempt", render: (v) => v ?? 0 },
                  { title: "错误", dataIndex: "error_message", render: pretty, ellipsis: true },
                  { title: "操作", render: (_, r) => ["FAILED", "RETRY"].includes(String(pick(r, "status")))
                    ? <Button size="small" danger onClick={() => void retryTask(r)}>重试</Button> : null },
                ]} />
            </Card>
          </>
        ) },
        { key: "policy", label: "策略与 RAG 调优", children: (
          <Card size="small" title={selected ? `${selected} · 切分 / 召回 / 拒答策略（提交后递增 policy_version）` : "请选择知识库"}
            extra={<Button type="primary" disabled={!selected} onClick={savePolicy}>保存并生效</Button>}>
            <PolicyForm value={policyForm} onChange={setPolicyForm} />
            {kbDetail && <details style={{ marginTop: 12 }}>
              <summary style={{ cursor: "pointer", color: "#1f4fd8" }}>查看知识库原始详情</summary>
              <pre className="kh-json">{JSON.stringify(kbDetail, null, 2)}</pre>
            </details>}
          </Card>
        ) },
        { key: "versions", label: "版本与快照回滚", children: (
          <Card size="small" title="策略 / 索引版本快照"
            extra={<Button onClick={reloadDetail}>刷新</Button>}>
            <Table rowKey={(r, i) => String(pick(r, "snapshot_id", "policy_version", "index_version", "version") ?? i)}
              dataSource={snapshots} size="small" pagination={false}
              columns={[
                { title: "版本", render: (_, r) => pretty(pick(r, "version", "policy_version", "policyVersion", "index_version", "indexVersion")) },
                { title: "状态", dataIndex: "status", render: (v) => <Tag color={v === "ACTIVE" || v === "PUBLISHED" ? "green" : "default"}>{pretty(v)}</Tag> },
                { title: "文档数", dataIndex: "doc_count" },
                { title: "分块数", dataIndex: "chunk_count" },
                { title: "创建时间", dataIndex: "created_at" },
                { title: "操作", render: (_, r) => <Button size="small" disabled={!selected} onClick={() => void rollbackSnapshot(r)}>回滚到此快照</Button> },
              ]} />
          </Card>
        ) },
      ]} />

      <Modal title="建库向导（选领域模板 → 切分策略 → 零代码建库）" open={wizardOpen}
        onOk={createKb} onCancel={() => setWizardOpen(false)} width={620}>
        <Form form={wizardForm} layout="vertical" initialValues={{ chunkingStrategy: "heading_hierarchical", maxTokens: 500, overlap: 60 }}>
          <Form.Item name="name" label="知识库名称" rules={[{ required: true, message: "请输入知识库名称" }]}>
            <Input placeholder="如 我的知识库" />
          </Form.Item>
          <Form.Item name="domain" label="领域" rules={[{ required: true }]}>
            <Input placeholder="如 my_domain" />
          </Form.Item>
          <Form.Item name="templateId" label="领域模板（策略包）">
            <Select allowClear placeholder="可选：继承模板默认切分/检索/拒答策略"
              options={templates.map((t) => ({ value: String(pick(t, "template_id")), label: `${String(t.name)} (${String(pick(t, "template_id"))})` }))} />
          </Form.Item>
          <Form.Item name="chunkingStrategy" label="切分策略" rules={[{ required: true }]}>
            <Select options={CHUNK_STRATEGIES} />
          </Form.Item>
          <Space wrap style={{ width: "100%" }}>
            <Form.Item name="maxTokens" label="max_tokens"><Input type="number" style={{ width: 140 }} /></Form.Item>
            <Form.Item name="overlap" label="重叠长度"><Input type="number" style={{ width: 140 }} /></Form.Item>
          </Space>
        </Form>
      </Modal>

      <Modal title={`解析预览 · ${previewDoc ? pretty(pick(previewDoc, "doc_name", "docName")) : ""}`}
        open={Boolean(previewDoc)} onCancel={() => setPreviewDoc(null)} width={820}
        footer={<Button onClick={() => setPreviewDoc(null)}>关闭</Button>}>
        {previewLoading ? <Alert type="info" showIcon message="正在加载切分预览…" /> :
          previewChunks.length === 0 ? <Alert type="warning" showIcon message="暂无解析分块或该文档尚未解析" /> :
          <Space direction="vertical" style={{ width: "100%" }}>
            {previewChunks.map((c, i) => (
              <Card key={String(pick(c, "chunk_id", "chunkId") ?? i)} size="small" title={`Chunk #${i + 1} · ${pretty(pick(c, "chunk_id", "chunkId", "id"))}`}
                extra={<span className="kh-mono">{pretty(pick(c, "char_start", "charStart"))}–{pretty(pick(c, "char_end", "charEnd"))}</span>}>
                {pick(c, "heading_path", "headingPath") != null &&
                  <div style={{ color: "#6b7280", fontSize: 12 }}>{pretty(pick(c, "heading_path", "headingPath"))}</div>}
                <div style={{ whiteSpace: "pre-wrap", marginTop: 6, lineHeight: 1.6 }}>
                  {pretty(pick(c, "text", "content"))}
                </div>
              </Card>
            ))}
          </Space>}
      </Modal>
    </Space>
  );
};
