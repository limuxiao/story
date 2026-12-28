"""运行：python3 -m unittest -v test_hub_core.py"""
import io
import unittest
import zipfile

from hub_core import AgentHub, safe_extract_zip, validate_manifest, validate_mcp_endpoint


def make_zip(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return buf.getvalue()


GOOD_SKILL = (
    "---\nname: order-refund\ndescription: 当用户提到退款、退货时使用。\n---\n\n"
    "# 退款处理\n1. 核对订单\n2. 计算金额\n"
)


class HubCoreTest(unittest.TestCase):
    def setUp(self):
        self.hub = AgentHub(platform_max_steps=12, platform_max_tokens=6000)
        self.manifest = {
            "name": "order-refund",
            "description": "当用户提到退款、退货时使用。",
            "version": "1.0.0",
        }
        self.zip_bytes = make_zip({"SKILL.md": GOOD_SKILL, "scripts/calc.py": "print(1)\n"})

    def test_manifest_validation(self):
        with self.assertRaises(ValueError):
            validate_manifest("Bad Name", "当用户退款时使用")
        with self.assertRaises(ValueError):
            validate_manifest("order-refund", "退款处理")
        ok = validate_manifest("order-refund", "当用户提到退款时使用。")
        self.assertEqual(ok["name"], "order-refund")

    def test_zip_rejects_traversal_and_symlink_and_bad_ext(self):
        bad1 = make_zip({"SKILL.md": GOOD_SKILL, "../evil.py": "x"})
        with self.assertRaises(ValueError):
            safe_extract_zip(bad1)
        bad2 = make_zip({"SKILL.md": GOOD_SKILL, "evil.sh": "x"})
        with self.assertRaises(ValueError):
            safe_extract_zip(bad2)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("SKILL.md", GOOD_SKILL)
            info = zipfile.ZipInfo("link.py")
            info.external_attr = 0o120777 << 16
            zf.writestr(info, "/etc/passwd")
        with self.assertRaises(ValueError):
            safe_extract_zip(buf.getvalue())
        good = safe_extract_zip(self.zip_bytes)
        self.assertEqual({f for f, _ in good}, {"SKILL.md", "scripts/calc.py"})

    def test_mcp_endpoint_blocks_private_and_bad_command(self):
        with self.assertRaises(ValueError):
            validate_mcp_endpoint("http", url="https://169.254.169.254/latest/meta-data")
        with self.assertRaises(ValueError):
            validate_mcp_endpoint("http", url="http://mcp.example.com/sse")
        with self.assertRaises(ValueError):
            validate_mcp_endpoint("sse", url="https://127.0.0.1:8443/sse")
        with self.assertRaises(ValueError):
            validate_mcp_endpoint("stdio", command="bash", args=["-c", "rm -rf /"])
        with self.assertRaises(ValueError):
            validate_mcp_endpoint("stdio", command="python3", args=["x; rm -rf /"])
        ok = validate_mcp_endpoint("http", url="https://mcp.example.com/sse")
        self.assertEqual(ok, {"transport": "http", "url": "https://mcp.example.com/sse"})

    def test_agent_publish_version_rollback_and_limits(self):
        self.hub.add_skill("t1", self.manifest, self.zip_bytes)
        self.hub.add_mcp("t1", "erp", "http", url="https://mcp.example.com/sse")
        spec = {
            "name": "客服助手", "model": "qwen2.5-7b",
            "system_prompt": "只依据证据回答。",
            "skills": ["order-refund"], "mcp_servers": ["erp"],
            "limits": {"max_steps": 99, "max_tokens": 99999},
        }
        v1 = self.hub.publish_agent("t1", "cs-bot", spec)
        self.assertEqual(v1["version"], 1)
        self.assertEqual(v1["limits"], {"max_steps": 12, "max_tokens": 6000})

        spec["system_prompt"] = "新版本提示词"
        v2 = self.hub.publish_agent("t1", "cs-bot", spec)
        self.assertEqual(v2["version"], 2)
        self.assertEqual(self.hub.resolve_runtime("t1", "cs-bot")["version"], 2)

        self.hub.rollback("t1", "cs-bot", 1)
        self.assertEqual(self.hub.resolve_runtime("t1", "cs-bot")["version"], 1)
        self.assertIn("agent.rollback", [e["action"] for e in self.hub.audit])

    def test_cross_tenant_isolation(self):
        self.hub.add_skill("t1", self.manifest, self.zip_bytes)
        self.hub.add_mcp("t1", "erp", "http", url="https://mcp.example.com/sse")
        spec = {"name": "a", "model": "m", "system_prompt": "p",
                "skills": ["order-refund"], "mcp_servers": ["erp"]}
        self.hub.publish_agent("t1", "bot", spec)
        with self.assertRaises(PermissionError):
            self.hub.get_agent("t2", "bot")
        with self.assertRaises(ValueError):
            self.hub.publish_agent("t2", "bot", spec)   # 引用 t1 的技能与 MCP


if __name__ == "__main__":
    unittest.main()
