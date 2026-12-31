"""「中医零代码」扩展护栏测试（不依赖模型端点/API Key）。

四条红线（核心平台升级后由编排器在最终阶段统一刷新基线，新增领域仍须零改动）：
1. 核心代码基线哈希不变：services/、ai/agent/、web-app-runtime/src/、contracts/*.schema.json
   —— 基线覆盖 v1.0→v2.0 核心平台升级（gRPC、RabbitMQ、Gate、三层可观测等）完成后的稳定版本；
   业务上线后新增领域只允许改 apps/ 资产，不得改动此处覆盖的核心文件。
2. 中医领域仅靠资产（domain + template + golden + profile + store）表达，全部通过契约校验
3. Evidence Block 组装对化工与中医通用（kv / relation / citation），不含领域硬编码
4. 运行 `python3 tests/test_zero_code.py --update` 重新生成基线（仅编排器在核心升级完成后执行）
"""
from __future__ import annotations

import hashlib
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "tests" / "core_baseline.sha256"
sys.path.insert(0, str(ROOT / "ai"))

CORE_DIRS = [
    ROOT / "services" / "gateway" / "src",
    ROOT / "services" / "platform-service" / "src",
    ROOT / "ai" / "agent",
    ROOT / "web-app-runtime" / "src",
    ROOT / "contracts",
]
EXCLUDE_PARTS = {"target", "__pycache__", "node_modules", "dist", ".venv"}


def core_hashes() -> dict[str, str]:
    out: dict[str, str] = {}
    for base in CORE_DIRS:
        for p in sorted(base.rglob("*")):
            if not p.is_file() or EXCLUDE_PARTS & set(p.parts):
                continue
            if p.suffix not in {".java", ".py", ".ts", ".tsx", ".css", ".json", ".yml", ".xml"}:
                continue
            rel = p.relative_to(ROOT).as_posix()
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


class TestZeroCode(unittest.TestCase):
    def test_core_baseline_unchanged(self):
        self.assertTrue(BASELINE.is_file(), "缺少核心代码哈希基线，先运行 python3 tests/test_zero_code.py --update")
        expected = {}
        for line in BASELINE.read_text(encoding="utf-8").splitlines():
            if not line.strip() or line.startswith("#"):
                continue
            digest, rel = line.split("  ", 1)
            expected[rel] = digest
        actual = core_hashes()
        self.assertEqual(set(expected), set(actual),
                         "核心代码文件集合变化（新增/删除核心文件违反零代码红线）")
        changed = [k for k, v in expected.items() if v != actual[k]]
        self.assertEqual(changed, [], f"核心代码哈希变化，违反零代码红线: {changed}")

    def test_tcm_assets_contracts(self):
        from agent.contracts import validate, APP_PROFILE
        d = ROOT / "apps" / "tcm_classics"
        domain = load(d / "domain.json")
        template = load(d / "template.json")
        golden = load(d / "golden.json")
        profile = load(d / "profile.json")
        store = load(d / "store.json")

        validate(profile, APP_PROFILE)
        self.assertEqual(profile["appSlug"], domain["appSlug"])
        self.assertEqual(profile["appId"], domain["appId"])
        self.assertEqual(profile["kbIds"], [domain["kbId"]])
        self.assertEqual(template["templateId"], domain["templateId"])
        self.assertGreaterEqual(len(golden["cases"]), 6)
        self.assertTrue(any(c["expect"].get("refuse") for c in golden["cases"]))
        for key in ("chunks", "rows", "series", "instances", "entities", "entityRelations", "relations", "changeLog"):
            self.assertIn(key, store)
        self.assertGreater(len(store["chunks"]), 0)
        self.assertTrue((ROOT / domain["storePath"]).is_file())
        self.assertTrue((ROOT / domain["profilePath"]).is_file())

    def test_evidence_blocks_domain_agnostic(self):
        from agent.blocks import build_blocks, decide_refusal
        from agent.contracts import validate, EVIDENCE_BLOCK
        from agent.retrieval import Candidate

        c = Candidate(
            ref_id="row:9001",
            source={
                "doc_id": "tcm_doc_shanghan_01", "doc_name": "伤寒论（教学摘录）",
                "doc_version": "v1", "text": "桂枝汤由桂枝、芍药、炙甘草、生姜、大枣组成",
                "data": {"桂枝": "三两", "芍药": "三两", "炙甘草": "二两"},
                "tag_codes": ["桂枝汤"], "period_key": "SHH",
            },
            channels=["table"],
            score=0.91,
            relations=[{
                "center": {"type": "方剂", "name": "桂枝汤"},
                "nodes": [{"type": "药材", "name": "桂枝", "id": 9004}],
                "edges": [{"from": "桂枝汤", "to": "桂枝", "relation": "含药材"}],
            }],
        )
        blocks = build_blocks([c], "[n]")
        types = {b["type"] for b in blocks}
        self.assertIn("kv", types)
        self.assertIn("relation", types)
        self.assertIn("citation", types)
        for b in blocks:
            validate(b, EVIDENCE_BLOCK)  # 输出侧契约护栏
        self.assertNotIn("design_pressure", str(blocks))  # 无化工专用键

        # rerank 关闭时 RRF 归一化后不恒拒答；无证据时必须拒答
        self.assertIsNone(decide_refusal([Candidate("c1", {"text": "x"}, rrf=1 / 61)],
                                         {"mode": "hard", "min_score": 0.42, "rerank": False}))
        self.assertIsNotNone(decide_refusal([], {"mode": "hard", "min_score": 0.42}))


if __name__ == "__main__":
    if "--update" in sys.argv:
        lines = [f"{v}  {k}" for k, v in sorted(core_hashes().items())]
        BASELINE.write_text("# 核心代码哈希基线；新增领域只允许改 apps/ 资产，不得改动此处覆盖的核心文件\n"
                            + "\n".join(lines) + "\n", encoding="utf-8")
        print(f"updated {len(lines)} core file hashes -> {BASELINE}")
    else:
        unittest.main(verbosity=2)
