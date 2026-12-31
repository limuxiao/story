"""端到端验收脚本（需先配置真实模型端点并启动全部服务，严禁离线假答案）。

自动加载根目录 .env（等价于 `set -a; source .env; set +a`），
仅当模型凭据存在且 Agent / Platform 服务可达时执行；离线单测时自动跳过。

验收项对齐 v1.0 12 章 / v2.0 第 12 章：
1. 化工工艺：导入 → 黄金集 Gate（含 Recall@10 >= 0.85）→ SSE 引用问答 → 发布
2. 中医零代码：仅用 apps/tcm_classics/ 资产导入 → Gate → SSE relation 问答 → 发布
3. 核心代码哈希不变（由编排器在最终刷新基线后校验）
4. 应用发布绑定与整体回滚：发布新策略 → 问答行为改变 → 回滚恢复
5. Gate 生效：制造低质量策略 → 指标不达标 → 发布被拦截

运行：
  ai/.venv/bin/python -m unittest tests.test_e2e_acceptance -v
  # 强制运行（即使服务暂不可达）：KH_E2E=1 ai/.venv/bin/python -m unittest tests.test_e2e_acceptance -v
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import unittest
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
PLATFORM = os.getenv("KH_PLATFORM_URL", "http://127.0.0.1:8081")
AGENT = os.getenv("KH_AGENT_URL", "http://127.0.0.1:8001")


def _load_dotenv() -> None:
    """加载根目录 .env（不覆盖已有环境变量），等价于 set -a; source .env; set +a。"""
    env_file = ROOT / ".env"
    if not env_file.is_file():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key, val = key.strip(), val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        os.environ.setdefault(key, val)


_load_dotenv()


def _service_up(url: str) -> bool:
    from urllib.parse import urlparse
    p = urlparse(url)
    try:
        with socket.create_connection((p.hostname or "127.0.0.1", p.port or 80), timeout=0.4):
            return True
    except OSError:
        return False


_HAS_CREDENTIALS = bool(os.getenv("KH_AI_GATEWAY_API_KEY") or os.getenv("KH_EMBED_API_KEY"))
_SERVICES_UP = os.getenv("KH_E2E") == "1" or (_service_up(PLATFORM) and _service_up(AGENT))


def req(url: str, payload: dict | None = None, method: str | None = None,
        headers: dict | None = None):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    hdrs = {"Content-Type": "application/json"}
    if headers:
        hdrs.update(headers)
    r = Request(url, data=data, method=method or ("POST" if data else "GET"), headers=hdrs)
    with urlopen(r, timeout=300) as resp:
        return resp.read().decode("utf-8")


def get_json(url: str, headers: dict | None = None) -> dict:
    return json.loads(req(url, headers=headers))


def post_json(url: str, payload: dict | None = None, *, write: bool = False,
              headers: dict | None = None) -> dict:
    hdrs = dict(headers or {})
    if write:
        hdrs.setdefault("Idempotency-Key", "e2e_" + uuid.uuid4().hex[:16])
    return json.loads(req(url, payload or {}, headers=hdrs))


def put_json(url: str, payload: dict, headers: dict | None = None) -> dict:
    hdrs = dict(headers or {})
    hdrs.setdefault("Idempotency-Key", "e2e_" + uuid.uuid4().hex[:16])
    return json.loads(req(url, payload, method="PUT", headers=hdrs))


def post_sse(url: str, payload: dict, headers: dict | None = None) -> str:
    return req(url, payload, headers=headers)


def import_domain(domain_dir: str) -> None:
    env = dict(os.environ, KH_DOMAIN_DIR=domain_dir)
    subprocess.run([sys.executable, str(ROOT / "apps/chem_process/import_corpus.py")],
                   cwd=ROOT, env=env, check=True)


def _snapshot_policy(kb_id: str) -> dict | None:
    """备份当前生效 KB 策略，供低质量 Gate 测试后无痕恢复。"""
    import pymysql
    conn = pymysql.connect(
        host=os.getenv("KH_MYSQL_HOST", "127.0.0.1"),
        port=int(os.getenv("KH_MYSQL_PORT", "3306")),
        user=os.getenv("KH_MYSQL_USER", "root"),
        password=os.getenv("KH_MYSQL_PASSWORD", "kh_root_pwd"),
        database=os.getenv("KH_MYSQL_DB", "knowledge_hub"),
        charset="utf8mb4",
    )
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT p.policy_json FROM kb_policy p JOIN kb k ON k.kb_id=p.kb_id "
                "AND k.policy_version=p.policy_version WHERE k.kb_id=%s", (kb_id,)
            )
            row = cur.fetchone()
            return json.loads(row[0]) if row else None
    finally:
        conn.close()


@unittest.skipUnless(_HAS_CREDENTIALS and _SERVICES_UP,
                     "未配置模型 API Key 或服务未启动；请先 source .env 并启动 Agent/Platform 后重试")
class TestE2EAcceptance(unittest.TestCase):
    AUTH_HEADERS: dict[str, str] = {}

    @classmethod
    def setUpClass(cls):
        health = get_json(AGENT + "/health")
        if not health.get("modelsReady"):
            raise unittest.SkipTest("Agent 进程未加载模型端点，请带模型环境变量重启 uvicorn 后重试")
        login = post_json(f"{PLATFORM}/api/v1/auth/login", {
            "username": os.getenv("KH_BOOTSTRAP_ADMIN_USER", "admin"),
            "password": os.getenv("KH_BOOTSTRAP_ADMIN_PASSWORD", "Admin@123"),
        })
        token = login.get("token")
        tenant = login.get("tenantId")
        if not token or not tenant:
            raise unittest.SkipTest("Platform 初始管理员登录失败，请确认已初始化 kh_user")
        cls.AUTH_HEADERS = {
            "Authorization": f"Bearer {token}",
            "X-Tenant-Id": tenant,
        }

    def _gate(self, kb_id: str) -> dict:
        result = post_json(f"{PLATFORM}/api/v1/kbs/{kb_id}/eval", headers=self.AUTH_HEADERS)
        self.assertTrue(result["passed"], f"Gate 未通过: {result}")
        self.assertGreaterEqual(result["citationAccuracy"], 0.90)
        self.assertGreaterEqual(result["refusalAccuracy"], 0.90)
        self.assertGreaterEqual(result["recallAt10"], 0.85)
        return result

    def _chat(self, slug: str, question: str) -> str:
        sse = post_sse(f"{PLATFORM}/api/v1/apps/{slug}/chat/stream", {"question": question},
                       headers=self.AUTH_HEADERS)
        self.assertIn("event: reference", sse)
        self.assertIn("event: delta", sse)
        self.assertIn("event: done", sse)
        self.assertNotIn("MODEL_NOT_CONFIGURED", sse)
        return sse

    def test_1_chem_process(self):
        import_domain("apps/chem_process")
        self._gate("kb_chem_process_v1")
        pub = post_json(f"{PLATFORM}/api/v1/apps/chem-process/publish", write=True,
                        headers=self.AUTH_HEADERS)
        self.assertTrue(pub["ok"])
        sse = self._chat("chem-process", "P-101A 的设计压力是多少？")
        self.assertIn('"type":"citation"', sse)
        self.assertIn('"type":"kv"', sse)
        self.assertIn("MPa", sse)
        profile = get_json(f"{PLATFORM}/api/v1/apps/chem-process/profile")
        self.assertEqual(profile["appSlug"], "chem-process")

    def test_2_tcm_zero_code(self):
        import_domain("apps/tcm_classics")
        self._gate("kb_tcm_classics_v1")
        pub = post_json(f"{PLATFORM}/api/v1/apps/tcm-classics/publish", write=True,
                        headers=self.AUTH_HEADERS)
        self.assertTrue(pub["ok"])
        sse = self._chat("tcm-classics", "桂枝汤与哪些药材有关？")
        self.assertIn('"type":"relation"', sse)
        self.assertIn('"type":"citation"', sse)
        self.assertIn("桂枝", sse)
        profile = get_json(f"{PLATFORM}/api/v1/apps/tcm-classics/profile")
        self.assertEqual(profile["appSlug"], "tcm-classics")
        self.assertEqual(profile["brand"]["primaryColor"], "#8C5A2B")

    def test_3_core_code_untouched(self):
        subprocess.run([sys.executable, str(ROOT / "tests/test_zero_code.py")],
                       cwd=ROOT, check=True)

    def test_4_release_binding_and_rollback(self):
        """发布新策略 → 问答行为改变 → 回滚到历史 releaseVersion 后行为恢复。"""
        kb_id, slug = "kb_chem_process_v1", "chem-process"
        question = "P-101A 的设计压力是多少？"
        baseline = post_json(f"{PLATFORM}/api/v1/apps/{slug}/publish", write=True,
                             headers=self.AUTH_HEADERS)
        self.assertTrue(baseline["ok"])
        r1 = baseline["releaseVersion"]
        sse_before = self._chat(slug, question)
        self.assertIn("MPa", sse_before)

        # 新策略：切换引用角标样式为【n】（确定性行为变化，且仍须过 Gate 才能发布）
        strict_policy = {
            "channels": ["entity", "lexical", "vector", "table"],
            "top_k": 6,
            "rerank": True,
            "refusal": {"mode": "hard", "min_score": 0.42},
            "citation_style": "【n】",
            "system_prompt": "你是化工工艺资料查询助手，仅依据给定证据作答并标注【n】引用；数据不足或超出资料范围时明确拒答；计算类结果须标注「非文档原文」。",
        }
        put_json(f"{PLATFORM}/api/v1/kbs/{kb_id}/policy", strict_policy, headers=self.AUTH_HEADERS)
        self._gate(kb_id)  # 策略版本变更必须重新过 Gate，否则 publish 应被 409 拦截
        pub2 = post_json(f"{PLATFORM}/api/v1/apps/{slug}/publish", write=True,
                         headers=self.AUTH_HEADERS)
        self.assertTrue(pub2["ok"])
        self.assertGreater(pub2["releaseVersion"], r1)
        sse_strict = self._chat(slug, question)
        self.assertIn("【", sse_strict)

        # 整体回滚到 r1：KB 策略 + Profile + 索引版本一起恢复
        rb = post_json(f"{PLATFORM}/api/v1/apps/{slug}/rollback",
                       {"releaseVersion": r1}, write=True, headers=self.AUTH_HEADERS)
        self.assertTrue(rb["ok"])
        self.assertEqual(rb["rollbackTo"], r1)
        releases = get_json(f"{PLATFORM}/api/v1/apps/{slug}/releases", headers=self.AUTH_HEADERS)
        items = releases.get("items", [])
        published = [r for r in items if r.get("status") == "PUBLISHED"]
        self.assertEqual(len(published), 1)
        self.assertEqual(published[0].get("releaseVersion", published[0].get("release_version")), r1)
        sse_restored = self._chat(slug, question)
        self.assertIn("MPa", sse_restored)
        self.assertNotIn("【", sse_restored)

    def test_5_gate_blocks_low_quality(self):
        """制造低质量策略使 Gate 指标不达标，验证禁止发布且可无痕恢复。"""
        kb_id, slug = "kb_tcm_classics_v1", "tcm-classics"
        original = _snapshot_policy(kb_id)
        self.assertIsNotNone(original, "无法读取当前 KB 策略，跳过破坏性 Gate 测试")
        try:
            low_quality = {
                "channels": ["entity"],
                "top_k": 1,
                "rerank": False,
                "refusal": {"mode": "hard", "min_score": 0.999},
                "citation_style": "[n]",
                "system_prompt": "仅依据给定证据回答。",
            }
            put_json(f"{PLATFORM}/api/v1/kbs/{kb_id}/policy", low_quality,
                     headers=self.AUTH_HEADERS)
            gate = post_json(f"{PLATFORM}/api/v1/kbs/{kb_id}/eval", headers=self.AUTH_HEADERS)
            self.assertFalse(gate["passed"], f"低质量策略竟然通过 Gate: {gate}")
            self.assertTrue(gate.get("gateReasons"))
            with self.assertRaises(HTTPError) as ctx:
                post_json(f"{PLATFORM}/api/v1/apps/{slug}/publish", write=True,
                          headers=self.AUTH_HEADERS)
            self.assertEqual(ctx.exception.code, 409)
        finally:
            put_json(f"{PLATFORM}/api/v1/kbs/{kb_id}/policy", original, headers=self.AUTH_HEADERS)


if __name__ == "__main__":
    unittest.main(verbosity=2)
