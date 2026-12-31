"""v1.0 8.1 / v2.0 7.5 接口规约与租户隔离护栏。

大部分断言直接校验 Java / Python 源码（离线可运行，无需启动全部服务），
并对 Agent 端 MODEL_NOT_CONFIGURED 硬失败做单元测试。
"""
from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai"))

JAVA_WEB = ROOT / "services/platform-service/src/main/java/io/knowledgehub/platform/web"
JAVA_CFG = ROOT / "services/platform-service/src/main/java/io/knowledgehub/platform/config"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def method_body(src: str, signature: str) -> str:
    """按方法签名截取到下一个顶层方法/字段注释之前（粗粒度源码片段）。"""
    pos = src.find(signature)
    if pos < 0:
        return ""
    return src[pos:pos + 6000]


class TestApiConventions(unittest.TestCase):
    def test_standard_error_envelope(self):
        api = read(JAVA_WEB / "ApiResponse.java")
        for key in ('"code"', '"message"', '"traceId"', '"details"'):
            self.assertIn(f'body.put({key}', api)
        handler = read(JAVA_WEB / "ApiExceptionHandler.java")
        self.assertIn("ApiResponse.error(", handler)
        self.assertIn("@RestControllerAdvice", handler)
        # 网关也一样返回统一错误体
        gw = read(ROOT / "services/gateway/src/main/java/io/knowledgehub/gateway/TenantContextFilter.java")
        self.assertIn("traceId", gw)

    def test_cursor_pagination(self):
        api = read(JAVA_WEB / "ApiResponse.java")
        self.assertIn("nextCursor", api)
        self.assertIn("encodeCursor", api)
        self.assertIn("decodeCursor", api)
        self.assertIn("INVALID_CURSOR", api)
        self.assertNotIn("OFFSET", api.upper())
        ctrl = read(JAVA_WEB / "PlatformController.java")
        self.assertIn("ApiResponse.page(", ctrl)

    def test_idempotency_key_and_redis_ttls(self):
        filt = read(JAVA_WEB / "IdempotencyFilter.java")
        self.assertIn('getHeader("Idempotency-Key")', filt)
        self.assertIn("X-Idempotent-Replay", filt)
        redis = read(JAVA_CFG / "RedisService.java")
        self.assertIn('"idem:"', redis)
        self.assertIn("IDEM_TTL_SECONDS = 86400L", redis)
        self.assertIn('"sse:"', redis)
        self.assertIn("SSE_TTL_SECONDS = 300L", redis)
        # Lua 令牌桶脚本路径可配置
        gwcfg = read(ROOT / "services/gateway/src/main/resources/application.yml")
        self.assertIn("ratelimit.lua", gwcfg)

    def test_tenant_isolation_predicates_in_sql(self):
        ctrl = read(JAVA_WEB / "PlatformController.java")
        chat = read(JAVA_WEB / "ChatController.java")
        self.assertIn("{tenant}", ctrl)
        self.assertIn("{tenant}", chat)
        self.assertIn("tenant_id=?", ctrl)
        self.assertIn("INSERT INTO session (session_id, tenant_id", chat)
        self.assertIn("TenantContext.requireTenant()", ctrl)
        self.assertIn("PlatformController.resolveAppTenant", chat)
        self.assertIn("TenantContext.tenantId()", chat)
        tenant_filter = read(JAVA_WEB / "TenantFilter.java")
        self.assertIn("401", tenant_filter)
        # 38 张表的主 schema 必须包含 tenant_id 维度
        schema = read(ROOT / "deploy/db/V1__init_schema.sql")
        self.assertEqual(len(re.findall(r"CREATE TABLE IF NOT EXISTS", schema)), 38)
        self.assertIn("tenant_id", schema)

    def test_no_hardcoded_tenant_default_in_chat_or_derive_app(self):
        ctrl = read(JAVA_WEB / "PlatformController.java")
        chat = read(JAVA_WEB / "ChatController.java")
        derive = method_body(ctrl, "public Map<String, Object> deriveApp(")
        self.assertTrue(derive, "缺少 deriveApp 方法")
        self.assertNotIn('"tenant_default"', derive)
        self.assertIn("TenantContext.requireTenant()", derive)
        self.assertNotIn('"tenant_default"', chat)
        self.assertNotIn('"tenant_default"', ctrl)

    def test_release_binding_read_in_chat_stream(self):
        chat = read(JAVA_WEB / "ChatController.java")
        fn = method_body(chat, "public ResponseEntity<StreamingResponseBody> chatStream(")
        self.assertTrue(fn)
        prep = method_body(chat, "private ResponseEntity<StreamingResponseBody> prepareAndStream(")
        self.assertIn("FROM app_release_binding", prep)
        self.assertIn("status='PUBLISHED'", prep)
        self.assertIn("ORDER BY release_version DESC LIMIT 1", prep)
        self.assertIn("binding_json", prep)
        self.assertIn("policyVersion", prep)
        self.assertIn("indexVersion", prep)

    def test_rollback_restores_pointers(self):
        ctrl = read(JAVA_WEB / "PlatformController.java")
        fn = method_body(ctrl, "@PostMapping(\"/api/v1/apps/{appSlug}/rollback\")")
        self.assertTrue(fn)
        for marker in (
            "app_release_binding SET status='PUBLISHED'",
            "UPDATE kb SET policy_version=?, active_index_version=?",
            "kb_index_version SET status='ACTIVE'",
            "UPDATE app SET release_version=?, profile_version=?",
        ):
            self.assertIn(marker, fn, f"rollback 未恢复指针: {marker}")

    def test_model_not_configured_hard_fails_gate(self):
        # 1) Agent 端：模型未配置时 require_models 明确抛错（绝不降级假答案）
        from agent import config

        missing = config.Settings(
            embed=config.ModelEndpoint("", "", "bge-m3"),
            rerank=config.ModelEndpoint("", "", "bge-reranker-v2-m3"),
            chat=config.ModelEndpoint("", "", "doubao-pro-32k"),
            **{f.name: getattr(config.SETTINGS, f.name)
               for f in config.Settings.__dataclass_fields__.values()
               if f.name not in {"embed", "rerank", "chat"}},
        )
        with mock.patch.object(config, "SETTINGS", missing):
            with self.assertRaises(config.ModelNotConfigured) as ctx:
                config.require_models()
        self.assertIn("模型端点未配置", str(ctx.exception))

        # 2) SSE 以 event: error 收束，不静默挂死
        from agent.app import sse_frame
        frame = sse_frame("error", {"code": "MODEL_NOT_CONFIGURED", "message": "missing", "traceId": "t_1"}, 1)
        self.assertIn("id: 1\n", frame)
        self.assertIn("event: error\n", frame)
        self.assertIn("MODEL_NOT_CONFIGURED", frame)

        # 3) Gate 把任何 Agent error 帧计入 gateReasons，不得判通过
        ctrl = read(JAVA_WEB / "PlatformController.java")
        eval_fn = method_body(ctrl, "@PostMapping(\"/api/v1/kbs/{kbId}/eval\")")
        self.assertIn("if (p.hasError)", eval_fn)
        self.assertIn("caseErrors.add(", eval_fn)
        self.assertIn("for (Map<String, Object> ce : caseErrors)", eval_fn)
        self.assertIn("boolean passed = gateReasons.isEmpty();", eval_fn)
        self.assertIn('"errorCode", p.errorCode', eval_fn)
        # 发布动作要求 Gate 通过
        pub_fn = method_body(ctrl, "@PostMapping(\"/api/v1/apps/{appSlug}/publish\")")
        self.assertIn("GATE_NOT_PASSED", pub_fn)


if __name__ == "__main__":
    unittest.main(verbosity=2)
