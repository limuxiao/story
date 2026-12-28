"""运行方式：python3 demo.py"""
import io
import zipfile

from hub_core import AgentHub

SKILL_MD = (
    "---\nname: order-refund\ndescription: 当用户提到退款、退货时使用。\n---\n\n"
    "# 退款处理技能\n1. 核对订单状态\n2. 计算可退金额\n"
)


def make_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("SKILL.md", SKILL_MD)
        zf.writestr("scripts/calc_refund.py", "def calc(paid, coupon=0): return paid - coupon\n")
    return buf.getvalue()


def main() -> None:
    hub = AgentHub(platform_max_steps=12, platform_max_tokens=6000)
    hub.add_skill("t1", {"name": "order-refund",
                         "description": "当用户提到退款、退货时使用。"}, make_zip())
    hub.add_mcp("t1", "erp", "http", url="https://mcp.example.com/sse")

    spec = {
        "name": "客服助手",
        "model": "qwen2.5-7b",
        "system_prompt": "只依据证据回答；高风险操作走人工审批。",
        "skills": ["order-refund"],
        "mcp_servers": ["erp"],
        "knowledge_bases": ["kb-cs"],
        "limits": {"max_steps": 99, "max_tokens": 99999},
    }
    v1 = hub.publish_agent("t1", "cs-bot", spec)
    print("发布 v1，limits 被平台封顶为:", v1["limits"])

    spec["system_prompt"] = "新提示词：先查订单再回答。"
    v2 = hub.publish_agent("t1", "cs-bot", spec)
    print("发布 v2:", hub.get_agent("t1", "cs-bot")["system_prompt"])

    runtime = hub.resolve_runtime("t1", "cs-bot")
    print("运行时解析版本:", runtime["version"])
    print("技能包校验和:", runtime["skill_packages"])

    hub.rollback("t1", "cs-bot", 1)
    print("回滚后版本:", hub.resolve_runtime("t1", "cs-bot")["version"])
    print("审计事件:", [e["action"] for e in hub.audit])


if __name__ == "__main__":
    main()
