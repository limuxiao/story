import React, { useEffect, useState } from "react";
import { Alert, Button, Card, Checkbox, Input, Space, Table, Tag, message } from "antd";
import { errorMessage, listAll, pick, post, pretty, type Row as DataRow } from "../api";
import { defaultPolicy, formToPolicy, PolicyForm, policyToForm } from "../policy";
import { ErrorBanner, JsonEditor } from "../ui";

const DEFAULT_PRESET = JSON.stringify({
  primaryColor: "#1F4FD8",
  title: "知识库问答",
  welcome: "请输入您想了解的问题",
  suggestedQuestions: ["这份文档有哪些核心结论？", "相关条目是如何规定的？"],
  disclaimer: "内容仅供参考，请以原始文档为准",
}, null, 2);

const WIDGET_OPTIONS = ["citation", "kv", "table", "relation"];

/** 领域模板库 = 策略包；新增领域零代码，不需要改 services/ai/web-app-runtime 核心代码。 */
export const Templates: React.FC = () => {
  const [rows, setRows] = useState<DataRow[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [name, setName] = useState("");
  const [version, setVersion] = useState("1");
  const [policyForm, setPolicyForm] = useState<DataRow>(policyToForm(defaultPolicy()));
  const [presetText, setPresetText] = useState(DEFAULT_PRESET);
  const [widgets, setWidgets] = useState<string[]>(WIDGET_OPTIONS);
  const [presetError, setPresetError] = useState("");
  const [err, setErr] = useState<unknown>(null);

  const reload = () => listAll<DataRow>("/templates").then(setRows).catch((e) => setErr(e));
  useEffect(() => { reload(); }, []);

  const save = async () => {
    let profilePresetJson: unknown;
    try { profilePresetJson = JSON.parse(presetText); setPresetError(""); }
    catch (e) { setPresetError((e as Error).message); message.error("Profile 预设 JSON 无效，未保存"); return; }
    if (!templateId || !name) { message.error("请填写 templateId 与模板名称"); return; }
    try {
      await post("/templates", {
        templateId, name, version: Number(version) || 1,
        policyJson: formToPolicy(policyForm),
        profilePresetJson, widgets, status: "PUBLISHED",
      });
      message.success(`领域模板 ${templateId} 已发布，可直接用于建库向导与一键衍生`);
      setTemplateId(""); setName(""); setVersion("1"); reload();
    } catch (e) { message.error(errorMessage(e)); }
  };

  const loadStarterExample = () => {
    setTemplateId("my_domain"); setName("示例领域"); setVersion("1");
    setWidgets(WIDGET_OPTIONS);
    setPresetText(DEFAULT_PRESET);
    setPolicyForm(policyToForm(defaultPolicy()));
  };

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <ErrorBanner error={err} />
      <Alert type="success" showIcon message="新增领域零代码 · 运营五步闭环"
        description={<ol style={{ margin: 0, paddingLeft: 20 }}>
          <li>在此发布领域模板（策略包 JSON + Profile 预设 + 展示块组合）</li>
          <li>在「知识库与文档接入」点建库向导，选中该模板并上传语料</li>
          <li>预览切分、补齐黄金集并执行评测 Gate（Recall@10 ≥ 0.85 / 引用 ≥ 0.90 / 拒答 ≥ 0.90）</li>
          <li>在「应用一键衍生」选择与模板一致的 widgets，生成应用入口与 API Key</li>
          <li>用户打开即用；<code>services/</code>、<code>ai/</code>、<code>web-app-runtime/</code> 核心代码零改动</li>
        </ol>}
        action={<Button size="small" onClick={loadStarterExample}>载入模板示例</Button>} />

      <Card size="small" title="新增 / 编辑领域模板（策略包 + Profile 预设 + 展示块组合）"
        extra={<Button type="primary" disabled={!templateId || !name || Boolean(presetError)} onClick={save}>发布模板</Button>}>
        <Space wrap style={{ marginBottom: 10 }}>
          <Input placeholder="templateId，如 my_domain" value={templateId} onChange={(e) => setTemplateId(e.target.value)} style={{ width: 230 }} />
          <Input placeholder="模板名称，如 示例领域" value={name} onChange={(e) => setName(e.target.value)} style={{ width: 220 }} />
          <Input placeholder="版本" value={version} onChange={(e) => setVersion(e.target.value)} style={{ width: 80 }} />
          <span>展示块组合：</span>
          <Checkbox.Group value={widgets} onChange={(v) => setWidgets(v.map(String))}
            options={WIDGET_OPTIONS.map((w) => ({ label: w, value: w }))} />
        </Space>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 480px" }}>
            <div className="kh-mono" style={{ marginBottom: 8 }}>策略包（切分 / 召回权重 / 拒答 / 提示词 / 实体规则）</div>
            <PolicyForm value={policyForm} onChange={setPolicyForm} />
          </div>
          <div style={{ flex: "1 1 320px" }}>
            <div className="kh-mono" style={{ marginBottom: 8 }}>Profile 预设（主题色 / 欢迎语 / 推荐问题 / 免责声明）</div>
            <JsonEditor value={presetText} onChange={setPresetText} rows={10}
              onValid={() => setPresetError("")} />
            {presetError && <div style={{ color: "#cf1322", fontSize: 12 }}>预设错误：{presetError}</div>}
          </div>
        </div>
      </Card>

      <Card size="small" title="已发布模板">
        <Table rowKey={(r, i) => String(pick(r, "template_id", "templateId") ?? i)} dataSource={rows} size="small" pagination={false}
          columns={[
            { title: "templateId", dataIndex: "template_id" },
            { title: "名称", dataIndex: "name" },
            { title: "版本", dataIndex: "version" },
            { title: "状态", dataIndex: "status", render: (v) => <Tag color="green">{pretty(v ?? "PUBLISHED")}</Tag> },
            { title: "展示块组合", dataIndex: "widgets_json", render: (v, r) => pretty(v ?? pick(r, "widgets")) },
            { title: "Profile 预设", dataIndex: "profile_preset_json", render: pretty, ellipsis: true },
            { title: "策略包预览", dataIndex: "policy_json", render: pretty, ellipsis: true },
          ]} />
      </Card>
    </Space>
  );
};
