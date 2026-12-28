"""智能体中台管理平台 · 最小可运行核心（仅标准库）。

覆盖：Skill 清单校验与 zip 安全解包、MCP 服务注册与 SSRF 防护、
Agent 配置校验、版本发布/回滚、租户隔离与运行时解析、审计日志。
"""
from __future__ import annotations

import hashlib
import io
import ipaddress
import re
import stat
import zipfile
from datetime import datetime, timezone
from pathlib import PurePosixPath
from urllib.parse import urlparse

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,39}$")
ALLOWED_EXTS = {".md", ".py", ".json", ".txt", ".yaml", ".yml"}
ALLOWED_STDIO = {"python3", "uvx", "npx"}
BLOCKED_HOSTS = {"localhost", "metadata.google.internal", "metadata.google"}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def validate_manifest(name: str, description: str, version: str = "1.0.0") -> dict:
    if not NAME_RE.match(name or ""):
        raise ValueError("skill name 必须是小写字母/数字/连字符，长度 2~40")
    if not description or len(description.strip()) < 8:
        raise ValueError("skill description 至少 8 个字符，写清何时触发")
    if not re.match(r"^\d+\.\d+\.\d+$", version or ""):
        raise ValueError("version 需为 x.y.z")
    if not re.search(r"(当|如果|when)", description, re.I):
        raise ValueError("description 应包含触发条件（如「当用户询问…」）")
    return {"name": name, "description": description.strip(), "version": version}


def safe_extract_zip(zip_bytes: bytes, max_files: int = 50,
                     max_total_bytes: int = 2_000_000) -> list[tuple[str, bytes]]:
    """只读解包到内存，不写磁盘；拒绝路径穿越、符号链接、超大文件与非法扩展名。"""
    files: list[tuple[str, bytes]] = []
    total = 0
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        infos = zf.infolist()
        if len(infos) > max_files:
            raise ValueError(f"文件数超过上限 {max_files}")
        for info in infos:
            raw = info.filename.replace("\\", "/")
            path = PurePosixPath(raw)
            if info.is_dir():
                continue
            if raw.startswith("/") or ".." in path.parts or not path.name:
                raise ValueError(f"非法路径: {info.filename}")
            if stat.S_ISLNK(info.external_attr >> 16):
                raise ValueError(f"不允许符号链接: {info.filename}")
            if path.suffix.lower() not in ALLOWED_EXTS:
                raise ValueError(f"不允许的文件类型: {info.filename}")
            data = zf.read(info)
            total += len(data)
            if total > max_total_bytes:
                raise ValueError("解包后总大小超过上限")
            files.append((str(path), data))
    if not any(f == "SKILL.md" for f, _ in files):
        raise ValueError("技能包根目录必须包含 SKILL.md")
    return files


def validate_mcp_endpoint(transport: str, url: str | None = None,
                          command: str | None = None, args: list[str] | None = None,
                          allow_private: bool = False) -> dict:
    if transport not in {"http", "sse", "stdio"}:
        raise ValueError("transport 只能是 http / sse / stdio")
    if transport == "stdio":
        if command not in ALLOWED_STDIO:
            raise ValueError(f"stdio 命令不在白名单: {command}")
        for a in args or []:
            if any(ch in a for ch in ";|&$`><\n"):
                raise ValueError("stdio 参数包含危险字符")
        return {"transport": "stdio", "command": command, "args": args or []}
    if not url:
        raise ValueError("http/sse 必须提供 url")
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("url 非法")
    if parsed.scheme != "https" and not allow_private:
        raise ValueError("生产环境必须使用 https")
    host = parsed.hostname.lower()
    if host in BLOCKED_HOSTS:
        raise ValueError("禁止访问元数据或本机主机名")
    try:
        ip = ipaddress.ip_address(host)
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved) and not allow_private:
            raise ValueError(f"禁止访问内网/回环/链路本地地址: {host}")
    except ValueError as e:
        if "禁止访问" in str(e):
            raise
        # 域名：合法但不是 IP，放行；生产需再做 DNS 解析后二次校验与出网代理
    return {"transport": transport, "url": url}


class AgentHub:
    def __init__(self, platform_max_steps: int = 20, platform_max_tokens: int = 8000):
        self.skills: dict[tuple[str, str], dict] = {}
        self.mcps: dict[tuple[str, str], dict] = {}
        self.agents: dict[tuple[str, str], dict] = {}
        self.audit: list[dict] = []
        self.platform_max_steps = platform_max_steps
        self.platform_max_tokens = platform_max_tokens

    def _log(self, tenant: str, action: str, target: str, detail: str = "") -> None:
        self.audit.append({"ts": _now(), "tenant": tenant, "action": action,
                           "target": target, "detail": detail})

    def add_skill(self, tenant: str, manifest: dict, zip_bytes: bytes) -> dict:
        meta = validate_manifest(manifest["name"], manifest["description"],
                                 manifest.get("version", "1.0.0"))
        files = safe_extract_zip(zip_bytes)
        digest = hashlib.sha256(zip_bytes).hexdigest()[:12]
        record = {**meta, "tenant": tenant, "files": [f for f, _ in files],
                  "sha256": digest, "status": "ready"}
        self.skills[(tenant, meta["name"])] = record
        self._log(tenant, "skill.upload", meta["name"], f"files={len(files)} sha={digest}")
        return record

    def add_mcp(self, tenant: str, name: str, transport: str, url: str | None = None,
                command: str | None = None, args: list[str] | None = None) -> dict:
        if not NAME_RE.match(name):
            raise ValueError("mcp name 非法")
        endpoint = validate_mcp_endpoint(transport, url=url, command=command, args=args)
        record = {"tenant": tenant, "name": name, **endpoint, "status": "enabled"}
        self.mcps[(tenant, name)] = record
        self._log(tenant, "mcp.register", name, transport)
        return record

    def publish_agent(self, tenant: str, agent_id: str, spec: dict) -> dict:
        for key in ("name", "model", "system_prompt"):
            if not spec.get(key):
                raise ValueError(f"缺少字段: {key}")
        for s in spec.get("skills", []):
            rec = self.skills.get((tenant, s))
            if not rec or rec["status"] != "ready":
                raise ValueError(f"技能不存在或未就绪: {s}")
        for m in spec.get("mcp_servers", []):
            rec = self.mcps.get((tenant, m))
            if not rec or rec["status"] != "enabled":
                raise ValueError(f"MCP 服务不存在或未启用: {m}")
        limits = dict(spec.get("limits") or {})
        limits["max_steps"] = min(int(limits.get("max_steps", 8)), self.platform_max_steps)
        limits["max_tokens"] = min(int(limits.get("max_tokens", 4000)), self.platform_max_tokens)
        if limits["max_steps"] < 1 or limits["max_tokens"] < 100:
            raise ValueError("limits 取值非法")
        record = self.agents.setdefault((tenant, agent_id), {"versions": [], "current": None})
        version = len(record["versions"]) + 1
        snapshot = {
            "agent_id": agent_id, "tenant": tenant, "version": version,
            "name": spec["name"], "model": spec["model"],
            "system_prompt": spec["system_prompt"],
            "skills": list(spec.get("skills", [])),
            "mcp_servers": list(spec.get("mcp_servers", [])),
            "knowledge_bases": list(spec.get("knowledge_bases", [])),
            "limits": limits, "status": "published", "created_at": _now(),
        }
        record["versions"].append(snapshot)
        record["current"] = version
        self._log(tenant, "agent.publish", f"{agent_id}@v{version}", spec["model"])
        return snapshot

    def get_agent(self, tenant: str, agent_id: str, version: int | None = None) -> dict:
        record = self.agents.get((tenant, agent_id))
        if not record:
            raise PermissionError("Agent 不存在或无权访问")
        ver = version or record["current"]
        for snap in record["versions"]:
            if snap["version"] == ver:
                return snap
        raise ValueError(f"版本不存在: {ver}")

    def rollback(self, tenant: str, agent_id: str, version: int) -> dict:
        snap = self.get_agent(tenant, agent_id, version)
        self.agents[(tenant, agent_id)]["current"] = version
        self._log(tenant, "agent.rollback", f"{agent_id}@v{version}")
        return snap

    def resolve_runtime(self, tenant: str, agent_id: str) -> dict:
        snap = self.get_agent(tenant, agent_id)
        self._log(tenant, "agent.resolve", f"{agent_id}@v{snap['version']}")
        return {
            "agent_id": agent_id,
            "version": snap["version"],
            "model": snap["model"],
            "system_prompt": snap["system_prompt"],
            "skill_packages": [
                {"name": s, "sha256": self.skills[(tenant, s)]["sha256"]}
                for s in snap["skills"]
            ],
            "mcp_servers": [
                {"name": m, **{k: v for k, v in self.mcps[(tenant, m)].items()
                               if k in ("transport", "url", "command", "args")}}
                for m in snap["mcp_servers"]
            ],
            "knowledge_bases": snap["knowledge_bases"],
            "limits": snap["limits"],
        }
