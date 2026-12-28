"""运行方式：python3 demo.py"""
from workflow import Checkpointer, RefundTool, build_refund_workflow


def main() -> None:
    cp = Checkpointer(":memory:")
    tool = RefundTool()
    graph = build_refund_workflow(cp, tool)

    print("== 高风险工单：等待人工审批 ==")
    r1 = graph.start(
        "T-1001",
        {"ticket_text": "杯子碎了，申请退款", "order_id": "SO-001", "amount": 350},
        "triage",
    )
    print("状态:", r1["status"])
    print("中断内容:", r1["interrupt"])
    print("审批前已执行退款数:", len(tool.executed))

    print("== 主管批准后恢复执行 ==")
    r2 = graph.resume("T-1001", "approve", comment="同意退款", approver="supervisor")
    print("状态:", r2["status"], "| 已执行:", r2["state"]["executed"],
          "| 结果:", r2["state"]["result"])

    print("== 低风险工单：自动通过 ==")
    r3 = graph.start(
        "T-1002",
        {"ticket_text": "少发一件", "order_id": "SO-002", "amount": 60},
        "triage",
    )
    print("状态:", r3["status"], "| 自动审批:", r3["state"]["approved"],
          "| 已执行:", r3["state"]["executed"])
    print("累计执行退款数:", len(tool.executed))


if __name__ == "__main__":
    main()
