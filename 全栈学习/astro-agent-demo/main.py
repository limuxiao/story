"""命令行入口：python main.py "你的问题" """

import argparse
import json
import os
import sys
from pathlib import Path

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

from agent import AstroAgent

HERE = Path(__file__).parent
KNOWLEDGE = HERE / "knowledge"

EXAMPLES = [
    "恒星的寿命和它的质量有什么关系？",
    "一个 10 倍太阳质量的黑洞史瓦西半径是多少？",
    "什么是宇宙微波背景辐射？",
    "一个类太阳恒星光度为 1 倍太阳光度，宜居带在哪里？",
    "引力波是怎么被探测到的？",
]


def show_trace(trace):
    print("\n--- Agent 执行轨迹 ---")
    for item in trace:
        detail = item["detail"]
        if isinstance(detail, str) and len(detail) > 160:
            detail = detail[:160] + "…"
        print(f"  [{item['step']}] {item['action']}: {detail}")


def main():
    parser = argparse.ArgumentParser(description="天体物理 RAG Agent Demo")
    parser.add_argument("question", nargs="?", help="要问的问题")
    parser.add_argument("--json", action="store_true", help="以 JSON 输出")
    args = parser.parse_args()

    agent = AstroAgent(KNOWLEDGE)

    if not args.question:
        print("天体物理 Agent Demo（离线可用）")
        print("知识库文档：", ", ".join(p.name for p in sorted(KNOWLEDGE.glob("*.md"))))
        print("\n示例问题：")
        for i, q in enumerate(EXAMPLES, 1):
            print(f"  {i}. {q}")
        print("\n用法：python main.py \"你的问题\"")
        return

    result = agent.ask(args.question)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        mode = "LLM 生成模式" if result["mode"] == "llm" else "离线抽取模式"
        print(f"[{mode}] {result['answer']}")
        show_trace(result["trace"])


if __name__ == "__main__":
    main()
