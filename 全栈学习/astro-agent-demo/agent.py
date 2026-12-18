"""天体物理 Agent：检索 -> 工具计算 -> 组织答案。

两种模式：
1. 离线模式（默认）：TF-IDF 检索 + 抽取式答案，纯标准库、开箱即用。
2. LLM 模式：配置 OPENAI_API_KEY 后，用Function Calling让模型自主选工具并生成答案。
"""

import json
import os
import re

from rag import RAGIndex
from tools import dispatch, knowledge_search

SYSTEM_PROMPT = """你是一位天体物理学助手。回答时优先依据知识库检索到的资料，
如涉及数值计算请调用工具，禁止编造数据。回答需标注资料来源。"""

LLM_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "knowledge_search",
            "description": "检索天体物理知识库，返回相关段落与来源文件",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string", "description": "检索问题"}, "top_k": {"type": "integer"}},
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "schwarzschild_radius",
            "description": "计算给定质量黑洞的史瓦西半径（千米）",
            "parameters": {
                "type": "object",
                "properties": {"mass_sun": {"type": "number", "description": "质量，单位太阳质量"}},
                "required": ["mass_sun"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "main_sequence_lifetime",
            "description": "估算恒星主序寿命",
            "parameters": {
                "type": "object",
                "properties": {"mass_sun": {"type": "number"}},
                "required": ["mass_sun"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "habitable_zone",
            "description": "估算恒星宜居带范围",
            "parameters": {
                "type": "object",
                "properties": {"star_luminosity": {"type": "number"}},
                "required": ["star_luminosity"],
            },
        },
    },
]


class AstroAgent:
    def __init__(self, knowledge_dir, max_steps=6):
        self.index = RAGIndex(knowledge_dir)
        self.max_steps = max_steps
        self.trace = []
        self.llm_client = self._init_llm()

    def _init_llm(self):
        key = os.getenv("OPENAI_API_KEY", "").strip()
        if not key:
            return None
        try:
            from openai import OpenAI
        except ImportError:
            return None
        return OpenAI(api_key=key, base_url=os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1"))

    def _log(self, step, action, detail):
        self.trace.append({"step": step, "action": action, "detail": detail})

    def _extract_mass(self, question):
        m = re.search(r"(\d+(?:\.\d+)?)\s*(?:倍)?\s*(?:太阳质量|M☉|M_sun)", question)
        return float(m.group(1)) if m else None

    def _extract_luminosity(self, question):
        m = re.search(r"(\d+(?:\.\d+)?)\s*倍\s*(?:太阳光度|光度)", question)
        return float(m.group(1)) if m else None

    def _offline_answer(self, question):
        """离线模式：检索 + 规则工具 + 抽取式回答。"""
        self.trace = []
        self._log(1, "plan", "离线模式：先检索知识库，再识别是否需计算")

        hits = self.index.search(question, top_k=3)
        self._log(2, "knowledge_search", [h[0]["source"] for h in hits])
        search_result = knowledge_search(self.index, question, top_k=3)

        tool_results = []
        mass = self._extract_mass(question)
        if mass and any(k in question for k in ["史瓦西", "黑洞半径", "视界半径"]):
            res = dispatch("schwarzschild_radius", {"mass_sun": mass})
            tool_results.append(res)
            self._log(3, "tool:schwarzschild_radius", res)
        if mass and any(k in question for k in ["寿命", "主序"]):
            res = dispatch("main_sequence_lifetime", {"mass_sun": mass})
            tool_results.append(res)
            self._log(3, "tool:main_sequence_lifetime", res)
        lum = self._extract_luminosity(question)
        if lum and "宜居带" in question:
            res = dispatch("habitable_zone", {"star_luminosity": lum})
            tool_results.append(res)
            self._log(3, "tool:habitable_zone", res)

        if not hits:
            answer = "知识库中没有找到可靠资料，无法回答该问题（已拒绝编造）。"
            sources = []
        else:
            best = hits[0][0]
            sentences = re.split(r"(?<=[。！？])", best["text"])
            picked = [s for s in sentences if len(s.strip()) > 8][:3]
            answer = "".join(picked) if picked else best["text"][:240]
            sources = list(dict.fromkeys(c["source"] for c, _ in hits))

            if tool_results:
                calc = "；".join(
                    f"{r.get('tool')}: " + ", ".join(f"{k}={v}" for k, v in r.items() if k != "tool")
                    for r in tool_results
                )
                answer += "\n\n【工具计算】" + calc
            answer += "\n\n【来源】" + "、".join(sources)

        self._log(4, "answer", answer[:120] + "…")
        return {"answer": answer, "sources": sources, "trace": self.trace, "mode": "offline"}

    def _llm_answer(self, question):
        """LLM 模式：Function Calling 循环，模型自主选工具。"""
        self.trace = []
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": question},
        ]
        model = os.getenv("OPENAI_MODEL", "gpt-4o-mini")

        for step in range(1, self.max_steps + 1):
            resp = self.llm_client.chat.completions.create(
                model=model, messages=messages, tools=LLM_TOOLS, temperature=0.2
            )
            msg = resp.choices[0].message
            messages.append(msg)
            if not msg.tool_calls:
                self._log(step, "answer", msg.content[:120] + "…")
                return {"answer": msg.content, "sources": [], "trace": self.trace, "mode": "llm"}

            for call in msg.tool_calls:
                args = json.loads(call.function.arguments or "{}")
                if call.function.name == "knowledge_search":
                    result = knowledge_search(self.index, args.get("query", question), args.get("top_k", 3))
                else:
                    result = dispatch(call.function.name, args)
                self._log(step, f"tool:{call.function.name}", result)
                messages.append(
                    {"role": "tool", "tool_call_id": call.id, "content": json.dumps(result, ensure_ascii=False)}
                )
        return {"answer": "达到最大步数，任务未完成", "sources": [], "trace": self.trace, "mode": "llm"}

    def ask(self, question):
        if self.llm_client:
            try:
                return self._llm_answer(question)
            except Exception as exc:
                self._log(0, "llm_error", str(exc))
        return self._offline_answer(question)
