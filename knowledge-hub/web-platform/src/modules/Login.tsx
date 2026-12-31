import React, { useState } from "react";
import { Alert, Button, Card, Checkbox, Form, Input, Space, Typography } from "antd";
import { LockOutlined, UserOutlined } from "@ant-design/icons";
import { errorMessage, post, session, type AuthUser } from "../api";

interface LoginResp {
  token: string;
  tenantId?: string;
  user?: AuthUser;
}

export const Login: React.FC<{ onSuccess: () => void }> = ({ onSuccess }) => {
  const [register, setRegister] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [form] = Form.useForm();

  const submit = async (values: Record<string, unknown>) => {
    setLoading(true);
    setError(null);
    try {
      if (register) {
        await post("/auth/register", values);
      }
      const res = await post<LoginResp>("/auth/login", {
        username: values.username,
        password: values.password,
      });
      session.set({
        token: res.token,
        tenantId: res.tenantId ?? (res.user?.tenantId as string | undefined),
        user: res.user ?? { username: String(values.username) },
      });
      onSuccess();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#eef2f8" }}>
      <Card style={{ width: 420 }} title="KnowledgeHub · 运营控制台登录" extra={<span className="kh-mono">v2.0</span>}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          Platform 仅面向运营人员，终端用户请访问 <code>/a/&#123;appSlug&#125;</code>。
        </Typography.Paragraph>
        {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
        <Form form={form} layout="vertical" initialValues={{ username: "admin", password: "Admin@123" }}
          onFinish={(v) => void submit(v as Record<string, unknown>)}>
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: "请输入用户名" }]}>
            <Input prefix={<UserOutlined />} autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: "请输入密码" }]}>
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
          </Form.Item>
          {register && (
            <>
              <Form.Item name="displayName" label="显示名"><Input /></Form.Item>
              <Form.Item name="tenantId" label="租户 ID（留空为默认租户）"><Input placeholder="tenant_default" /></Form.Item>
            </>
          )}
          <Form.Item>
            <Button type="primary" htmlType="submit" loading={loading} block>
              {register ? "注册并登录" : "登录"}
            </Button>
          </Form.Item>
        </Form>
        <Space style={{ width: "100%", justifyContent: "space-between" }}>
          <Checkbox checked={register} onChange={(e) => { setRegister(e.target.checked); setError(null); }}>
            注册新运营账号
          </Checkbox>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            默认管理员：admin / Admin@123
          </Typography.Text>
        </Space>
      </Card>
    </div>
  );
};
