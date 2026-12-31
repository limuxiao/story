import { useEffect, useState } from "react";
import { Button, Layout, Menu, Select, Space, Typography } from "antd";
import {
  AppstoreOutlined, AuditOutlined, BlockOutlined, DatabaseOutlined, ExperimentOutlined,
  FileTextOutlined, LogoutOutlined, SafetyCertificateOutlined, TeamOutlined, ThunderboltOutlined,
} from "@ant-design/icons";
import { listAll, session, UNAUTHORIZED_EVENT, type Row } from "./api";
import { Login } from "./modules/Login";
import { Overview } from "./modules/Overview";
import { Tenants } from "./modules/Tenants";
import { KnowledgeBases } from "./modules/KnowledgeBases";
import { Evaluation } from "./modules/Evaluation";
import { Apps } from "./modules/Apps";
import { Observability } from "./modules/Observability";
import { Templates } from "./modules/Templates";
import { Modules } from "./modules/Modules";

const { Header, Sider, Content } = Layout;

const items = [
  { key: "overview", icon: <AppstoreOutlined />, label: "工作台总览" },
  { key: "tenants", icon: <TeamOutlined />, label: "租户与权限" },
  { key: "kbs", icon: <DatabaseOutlined />, label: "知识库与文档接入" },
  { key: "eval", icon: <ExperimentOutlined />, label: "评测与质量 Gate" },
  { key: "apps", icon: <ThunderboltOutlined />, label: "应用一键衍生" },
  { key: "observe", icon: <AuditOutlined />, label: "观测与问答沉淀" },
  { key: "templates", icon: <SafetyCertificateOutlined />, label: "领域模板库" },
  { key: "modules", icon: <BlockOutlined />, label: "展示块与计量配额" },
  { key: "runtime", icon: <FileTextOutlined />, label: "通用应用入口" },
];

export default function App() {
  const [authed, setAuthed] = useState(() => Boolean(session.token));
  const [active, setActive] = useState("overview");
  const [slug, setSlug] = useState(() => {
    const q = new URLSearchParams(window.location.search).get("slug");
    return q ? q.toLowerCase() : "";
  });
  const [appOptions, setAppOptions] = useState<{ value: string; label: string }[]>([]);

  useEffect(() => {
    const onUnauth = () => setAuthed(false);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauth);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauth);
  }, []);

  useEffect(() => {
    if (!authed) return;
    listAll<Row>("/apps").then((apps) => {
      const opts = apps
        .map((a) => String(a.app_slug ?? a.appSlug ?? ""))
        .filter(Boolean)
        .map((value) => ({ value, label: `/a/${value}` }));
      setAppOptions(opts);
      if (opts.length && !opts.some((o) => o.value === slug)) setSlug(opts[0].value);
    }).catch(() => {});
  }, [authed]);

  if (!authed) return <Login onSuccess={() => setAuthed(true)} />;

  const logout = () => {
    session.clear();
    setAuthed(false);
  };

  const render = () => {
    switch (active) {
      case "overview": return <Overview />;
      case "tenants": return <Tenants />;
      case "kbs": return <KnowledgeBases />;
      case "eval": return <Evaluation />;
      case "apps": return <Apps />;
      case "observe": return <Observability />;
      case "templates": return <Templates />;
      case "modules": return <Modules />;
      case "runtime": return (
        <Space direction="vertical" size="middle" style={{ width: "100%" }}>
          <Space wrap>
            <Typography.Text strong>通用应用运行时（同一套外壳按 appSlug 加载 Profile）：</Typography.Text>
            <Select showSearch value={slug || undefined} onChange={setSlug} style={{ width: 220 }}
              placeholder={appOptions.length ? "选择应用" : "暂无应用"}
              options={appOptions} />
            <Button disabled={!slug} onClick={() => window.open(`/a/${slug}`, "_blank")}>新窗口打开</Button>
            {slug && <Typography.Text type="secondary" copyable={{ text: `${window.location.origin}/a/${slug}` }}>
              /a/{slug}
            </Typography.Text>}
          </Space>
          {slug ? (
            <iframe key={slug} title={`通用应用运行时 /a/${slug}`} src={`/a/${slug}`}
              style={{ width: "100%", height: "72vh", border: "1px solid #e5e7eb", borderRadius: 8 }} />
          ) : (
            <Typography.Text type="secondary">暂无应用，请先在「应用一键衍生」创建应用。</Typography.Text>
          )}
        </Space>
      );
      default: return null;
    }
  };

  const user = session.user;
  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Sider width={220} theme="dark">
        <div className="kh-header" style={{ height: 56 }}><span className="kh-logo">KnowledgeHub v2.0</span></div>
        <Menu theme="dark" mode="inline" selectedKeys={[active]} items={items} onClick={(e) => setActive(e.key)} />
      </Sider>
      <Layout style={{ minWidth: 0 }}>
        <Header style={{ background: "#fff", padding: "0 24px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Typography.Title level={4} style={{ margin: 0, whiteSpace: "nowrap", flexShrink: 0 }}>
            {items.find((i) => i.key === active)?.label}
          </Typography.Title>
          <Space size="middle" style={{ overflow: "hidden" }}>
            <Typography.Text type="secondary" style={{ whiteSpace: "nowrap" }}>Platform P0/P1 · 零代码运营控制台</Typography.Text>
            <Typography.Text style={{ fontSize: 12 }}>
              {user?.displayName ?? user?.username ?? "admin"} · {session.tenantId}
            </Typography.Text>
            <Button size="small" icon={<LogoutOutlined />} onClick={logout}>退出</Button>
          </Space>
        </Header>
        <Content className="kh-content">{render()}</Content>
      </Layout>
    </Layout>
  );
}
