"""加载并校验三端共用契约（contracts/*.schema.json），作为 Agent 端输入/输出边界。"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

CONTRACTS_DIR = Path(__file__).resolve().parents[2] / "contracts"


def load_schema(name: str) -> dict[str, Any]:
    return json.loads((CONTRACTS_DIR / name).read_text(encoding="utf-8"))


def validator(name: str):
    return Draft202012Validator(load_schema(name))


def validate(instance: Any, schema_name: str) -> None:
    """校验失败抛出 jsonschema.ValidationError，绝不静默降级。"""
    validator(schema_name).validate(instance)


AGENT_RPC = "agent-rpc.schema.json"
EVIDENCE_BLOCK = "evidence-block.schema.json"
APP_PROFILE = "app-profile.schema.json"
RELEASE_BINDING = "release-binding.schema.json"
