"""平台层去领域化护栏：基座/平台源码不得含行业静态文案，领域特征由运营策略数据驱动。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai"))

from agent import retrieval  # noqa: E402

PLATFORM_DIRS = ("ai/agent", "services", "web-platform/src", "web-app-runtime/src")
SOURCE_SUFFIXES = {".py", ".java", ".ts", ".tsx", ".json", ".sql", ".yaml", ".yml", ".proto"}
# 行业静态词：仅允许出现在 apps/、contracts/examples/、tests/、docs/ 等运营/样例资产中
DOMAIN_TERMS = (
    "中医", "方剂", "药材", "桂枝", "太阳病", "tcm_classic", "tcm-classic",
    "chem_process", "chem-process", "位号", "化工", "工艺", "设计压力", "设计温度",
    "联锁", "产量", "产值", "浓度", "纯度", "P-101A", "FV-101",
)


class _FakeCursor:
    def __init__(self, rows=None):
        self.rows = rows or []
        self.executed: list[tuple[str, tuple]] = []

    def execute(self, sql, args=()):
        self.executed.append((sql, args))

    def fetchall(self):
        return self.rows


class TestPlatformNeutrality(unittest.TestCase):
    def test_no_industry_static_copy_in_platform(self):
        leaks: list[str] = []
        for rel in PLATFORM_DIRS:
            base = ROOT / rel
            for path in base.rglob("*"):
                if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
                    continue
                if "__pycache__" in path.parts or "target" in path.parts or "dist" in path.parts:
                    continue
                text = path.read_text(encoding="utf-8", errors="ignore")
                for term in DOMAIN_TERMS:
                    if term.lower() in text.lower():
                        leaks.append(f"{path.relative_to(ROOT)}: {term}")
        self.assertEqual(leaks, [], "平台层静态行业文案泄漏:\n" + "\n".join(leaks))

    def test_no_hardcoded_default_app_slug(self):
        for rel in ("web-platform/src/App.tsx", "web-app-runtime/src/api.ts"):
            src = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn("chem-process", src)
            self.assertNotIn("tcm-classics", src)
        self.assertEqual(retrieval._entity_patterns({}), [])
        self.assertEqual(retrieval._structured_patterns({}), [])

    def test_entity_patterns_driven_by_policy(self):
        policy = {"entityPatterns": {"tag": r"\b[A-Z]{1,3}-\d{3}[A-Z]?\b"}}
        cur = _FakeCursor()
        self.assertEqual(retrieval._entity_codes(cur, ["kb1"], "P-101A 怎么样", None, policy), ["P-101A"])
        self.assertEqual(retrieval._entity_codes(cur, ["kb1"], "P-101A 怎么样", None, {}), [])
        resolved, coref = retrieval._coreference("它的压力是多少？",
                                                 [{"role": "user", "content": "P-101A 是什么"}], policy)
        self.assertIn("P-101A", resolved)
        self.assertIsNotNone(coref)
        # 非法正则仅告警忽略，不影响主流程
        self.assertEqual(retrieval._entity_patterns({"entityPatterns": {"bad": "["}}), [])

    def test_routing_structured_patterns_driven_by_policy(self):
        self.assertEqual(retrieval.route_query("库存情况", {}), "parallel")
        policy = {"query_understanding": {"structuredPatterns": ["库存"]}}
        self.assertEqual(retrieval.route_query("库存情况", policy), "structured")

    def test_judge_prompt_has_no_domain_examples(self):
        src = (ROOT / "ai/agent/gateway.py").read_text(encoding="utf-8")
        self.assertNotIn("计划值", src)
        self.assertNotIn("未来指标", src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
