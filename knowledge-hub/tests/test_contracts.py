"""契约层验收测试：校验四份 Schema 合法、化工 Profile 与黄金集符合契约。
不依赖任何外部中间件，可在配齐环境前后持续运行，作为三端契约的回归护栏。
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = ROOT / "contracts"


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


class TestContracts(unittest.TestCase):
    def test_all_schemas_valid_json_and_draft202012(self):
        for name in ["app-profile", "evidence-block", "release-binding", "agent-rpc"]:
            schema = load(CONTRACTS / f"{name}.schema.json")
            self.assertEqual(schema["$schema"], "https://json-schema.org/draft/2020-12/schema")
            self.assertIn("version", schema)

    def test_chem_profile_covers_required_fields(self):
        schema = load(CONTRACTS / "app-profile.schema.json")
        profile = load(CONTRACTS / "examples/chem-process.profile.json")
        for field in schema["required"]:
            self.assertIn(field, profile, f"缺少必填字段 {field}")
        self.assertEqual(set(profile["widgets"]), {"citation", "kv", "table", "relation"})
        self.assertEqual(profile["appSlug"], "chem-process")

    def test_evidence_block_four_types(self):
        schema = load(CONTRACTS / "evidence-block.schema.json")
        types = [d["properties"]["type"]["const"] for d in schema["$defs"].values()]
        self.assertEqual(set(types), {"citation", "kv", "table", "relation"})

    def test_chem_golden_set_has_refusal_case(self):
        golden = load(ROOT / "apps/chem_process/golden.json")
        self.assertGreaterEqual(len(golden["cases"]), 6)
        self.assertTrue(any(c["expect"]["refuse"] for c in golden["cases"]))

    def test_agent_rpc_schema_top_level_required_and_flat_payload(self):
        """v2.0 7.3：扁平请求体（trace_id / app_id / kb_ids / question / policy）直接校验。"""
        import jsonschema

        schema = load(CONTRACTS / "agent-rpc.schema.json")
        self.assertIn("required", schema)
        self.assertTrue({"trace_id", "app_id", "kb_ids", "question", "policy"} <= set(schema["required"]))
        flat = {
            "trace_id": "t_9f3a",
            "app_id": "app_chem",
            "tenant_id": "tenant_default",
            "kb_ids": ["chem_process_v1"],
            "question": "P-101A 的设计压力是多少？",
            "policy": {
                "channels": ["entity", "lexical", "vector", "table"],
                "top_k": 6,
                "refusal": {"mode": "hard", "min_score": 0.42},
                "citation_style": "[n]",
                "system_prompt": "仅依据证据回答，句末标注 [n]",
            },
            "history": [],
            "capabilities": {},
        }
        jsonschema.validate(flat, schema)
        # 缺少 trace_id 必须被拒绝
        bad = {k: v for k, v in flat.items() if k != "trace_id"}
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema)

    def test_grpc_proto_declares_agent_internal_with_trace_and_tenant(self):
        """服务间 gRPC 契约：kh.agent.v1.AgentInternal，所有 RPC 携带 trace_id + tenant_id。"""
        proto = (CONTRACTS / "proto/agent_rpc.proto").read_text(encoding="utf-8")
        self.assertIn('syntax = "proto3";', proto)
        self.assertIn("package kh.agent.v1;", proto)
        self.assertIn("service AgentInternal {", proto)
        for rpc in ("Embed", "Rerank", "Retrieve", "Health"):
            self.assertIn(f"rpc {rpc} (", proto)
        self.assertIn("string trace_id = 1;", proto)
        self.assertIn("string tenant_id = 2;", proto)

    def test_sse_events_enum_includes_all_six_events(self):
        schema = load(CONTRACTS / "agent-rpc.schema.json")
        enum = schema["sseEvents"]["items"]["properties"]["event"]["enum"]
        self.assertEqual(
            set(enum),
            {"meta", "reference", "delta", "usage", "done", "error"},
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
