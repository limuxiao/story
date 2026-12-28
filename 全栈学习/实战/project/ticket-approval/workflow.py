"""多 Agent 工单审批平台 · 最小可运行核心（仅标准库）。

包含：状态图执行器、SQLite Checkpointer、interrupt / resume 人工审批、
工具权限校验与幂等退款工具。
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone

END = "__end__"


class Interrupt(Exception):
    def __init__(self, payload: dict):
        super().__init__(json.dumps(payload, ensure_ascii=False))
        self.payload = payload


class Checkpointer:
    def __init__(self, db_path: str = ":memory:"):
        self.db_path = db_path
        self.conn = sqlite3.connect(db_path)
        self.conn.execute(
            """CREATE TABLE IF NOT EXISTS runs(
                thread_id TEXT PRIMARY KEY,
                state TEXT NOT NULL,
                node TEXT NOT NULL,
                status TEXT NOT NULL,
                interrupt TEXT,
                updated_at TEXT NOT NULL
            )"""
        )
        self.conn.commit()

    def save(self, thread_id: str, state: dict, node: str, status: str,
             interrupt: dict | None = None) -> None:
        self.conn.execute(
            "INSERT INTO runs(thread_id,state,node,status,interrupt,updated_at) "
            "VALUES(?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET "
            "state=excluded.state,node=excluded.node,status=excluded.status,"
            "interrupt=excluded.interrupt,updated_at=excluded.updated_at",
            (thread_id, json.dumps(state, ensure_ascii=False), node, status,
             json.dumps(interrupt, ensure_ascii=False) if interrupt is not None else None,
             datetime.now(timezone.utc).isoformat()),
        )
        self.conn.commit()

    def load(self, thread_id: str) -> dict | None:
        row = self.conn.execute(
            "SELECT thread_id,state,node,status,interrupt FROM runs WHERE thread_id=?",
            (thread_id,),
        ).fetchone()
        if not row:
            return None
        return {
            "thread_id": row[0],
            "state": json.loads(row[1]),
            "node": row[2],
            "status": row[3],
            "interrupt": json.loads(row[4]) if row[4] else None,
        }

    def close(self) -> None:
        self.conn.close()


class StateGraph:
    def __init__(self, checkpointer: Checkpointer):
        self.cp = checkpointer
        self.nodes: dict = {}
        self.edges: dict = {}

    def add_node(self, name: str, fn) -> None:
        self.nodes[name] = fn

    def add_edge(self, src: str, dst) -> None:
        """dst 可以是节点名，也可以是 callable(state) -> 节点名。"""
        self.edges[src] = dst

    def start(self, thread_id: str, state: dict, entry: str) -> dict:
        st = dict(state)
        st["thread_id"] = thread_id
        return self._run(thread_id, st, entry)

    def resume(self, thread_id: str, decision: str, comment: str = "",
               approver: str = "supervisor") -> dict:
        rec = self.cp.load(thread_id)
        if not rec:
            raise KeyError(f"未知 thread_id: {thread_id}")
        if rec["status"] != "interrupted":
            raise ValueError("该任务不在等待审批状态")
        st = dict(rec["state"])
        st["approval"] = {"decision": decision, "comment": comment, "approver": approver}
        return self._run(thread_id, st, rec["node"])

    def _run(self, thread_id: str, state: dict, node: str) -> dict:
        steps = 0
        while node != END:
            steps += 1
            if steps > 50:
                raise RuntimeError("超过最大步数，疑似图存在环")
            try:
                update = self.nodes[node](state) or {}
            except Interrupt as it:
                self.cp.save(thread_id, state, node, "interrupted", it.payload)
                return {"status": "interrupted", "thread_id": thread_id,
                        "interrupt": it.payload, "state": state}
            state.update(update)
            nxt = self.edges[node]
            if callable(nxt):
                nxt = nxt(state)
            self.cp.save(thread_id, state, nxt, "running")
            node = nxt
        self.cp.save(thread_id, state, END, "done")
        return {"status": "done", "thread_id": thread_id, "state": state}


class RefundTool:
    """幂等退款工具：必须带审批人，重复执行同一幂等键只生效一次。"""

    def __init__(self):
        self.executed: dict[str, dict] = {}
        self.attempts = 0

    def refund(self, order_id: str, amount: float, idem_key: str,
               approved_by: str | None = None) -> dict:
        self.attempts += 1
        if not approved_by:
            raise PermissionError("退款必须经过人工审批")
        if idem_key in self.executed:
            return {**self.executed[idem_key], "replayed": True}
        result = {"refund_id": f"RF-{order_id}", "amount": amount, "approved_by": approved_by}
        self.executed[idem_key] = result
        return {**result, "replayed": False}


def build_refund_workflow(cp: Checkpointer, tool: RefundTool, threshold: float = 200) -> StateGraph:
    graph = StateGraph(cp)

    def triage(state: dict) -> dict:
        return {"category": "REFUND",
                "risk": "high" if state["amount"] > threshold else "low"}

    def retrieve(state: dict) -> dict:
        return {"policy": "签收 7 天内可申请退款；超过 200 元需主管审批。"}

    def plan(state: dict) -> dict:
        return {"requires_approval": state["risk"] == "high", "plan": "refund"}

    def approval_gate(state: dict) -> dict:
        if not state["requires_approval"]:
            return {"approved": True, "approved_by": "auto"}
        if "approval" not in state:
            raise Interrupt({"question": f"是否批准 {state['order_id']} 退款 {state['amount']} 元？",
                             "order_id": state["order_id"], "amount": state["amount"]})
        approved = state["approval"]["decision"] == "approve"
        update = {"approved": approved,
                  "approved_by": state["approval"]["approver"] if approved else None}
        if not approved:
            update.update({"executed": False, "reason": "rejected"})
        return update

    def execute(state: dict) -> dict:
        if not state.get("approved"):
            return {"executed": False, "reason": "rejected"}
        result = tool.refund(state["order_id"], state["amount"],
                             idem_key=state["thread_id"], approved_by=state["approved_by"])
        return {"executed": True, "result": result}

    def notify(state: dict) -> dict:
        return {"notified": True}

    graph.add_node("triage", triage)
    graph.add_node("retrieve", retrieve)
    graph.add_node("plan", plan)
    graph.add_node("approval_gate", approval_gate)
    graph.add_node("execute", execute)
    graph.add_node("notify", notify)

    graph.add_edge("triage", "retrieve")
    graph.add_edge("retrieve", "plan")
    graph.add_edge("plan", "approval_gate")
    graph.add_edge("approval_gate", lambda s: "execute" if s.get("approved") else END)
    graph.add_edge("execute", "notify")
    graph.add_edge("notify", END)
    return graph
