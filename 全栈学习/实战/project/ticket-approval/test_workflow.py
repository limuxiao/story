"""运行：python3 -m unittest -v test_workflow.py"""
import os
import tempfile
import unittest

from workflow import Checkpointer, RefundTool, build_refund_workflow


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.cp = Checkpointer(":memory:")
        self.tool = RefundTool()
        self.graph = build_refund_workflow(self.cp, self.tool)

    def tearDown(self):
        self.cp.close()

    def test_high_amount_interrupts_then_executes_after_approve(self):
        r = self.graph.start(
            "T-1",
            {"ticket_text": "杯子碎了", "order_id": "SO-1", "amount": 350},
            "triage",
        )
        self.assertEqual(r["status"], "interrupted")
        self.assertIn("退款", r["interrupt"]["question"])
        self.assertEqual(len(self.tool.executed), 0)

        r2 = self.graph.resume("T-1", "approve")
        self.assertEqual(r2["status"], "done")
        self.assertTrue(r2["state"]["executed"])
        self.assertFalse(r2["state"]["result"]["replayed"])
        self.assertEqual(len(self.tool.executed), 1)
        self.assertEqual(self.cp.load("T-1")["status"], "done")

    def test_reject_does_not_execute(self):
        self.graph.start(
            "T-2",
            {"ticket_text": "杯子碎了", "order_id": "SO-2", "amount": 350},
            "triage",
        )
        r = self.graph.resume("T-2", "reject", comment="不符合政策")
        self.assertEqual(r["status"], "done")
        self.assertFalse(r["state"]["executed"])
        self.assertEqual(len(self.tool.executed), 0)

    def test_low_amount_auto_approved(self):
        r = self.graph.start(
            "T-3",
            {"ticket_text": "少发一件", "order_id": "SO-3", "amount": 60},
            "triage",
        )
        self.assertEqual(r["status"], "done")
        self.assertEqual(r["state"]["approved_by"], "auto")
        self.assertTrue(r["state"]["executed"])

    def test_resume_requires_interrupted_state(self):
        self.graph.start(
            "T-4",
            {"ticket_text": "少发一件", "order_id": "SO-4", "amount": 60},
            "triage",
        )
        with self.assertRaises(ValueError):
            self.graph.resume("T-4", "approve")

    def test_state_survives_process_restart(self):
        fd, path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        try:
            cp1 = Checkpointer(path)
            graph1 = build_refund_workflow(cp1, RefundTool())
            r = graph1.start(
                "T-5",
                {"ticket_text": "杯子碎了", "order_id": "SO-5", "amount": 400},
                "triage",
            )
            self.assertEqual(r["status"], "interrupted")
            cp1.close()

            cp2 = Checkpointer(path)
            tool2 = RefundTool()
            graph2 = build_refund_workflow(cp2, tool2)
            rec = cp2.load("T-5")
            self.assertEqual(rec["status"], "interrupted")
            r2 = graph2.resume("T-5", "approve")
            self.assertEqual(r2["status"], "done")
            self.assertEqual(len(tool2.executed), 1)
            cp2.close()
        finally:
            if os.path.exists(path):
                os.remove(path)

    def test_refund_tool_requires_approval_and_is_idempotent(self):
        with self.assertRaises(PermissionError):
            self.tool.refund("SO-6", 100, "idem-1")
        first = self.tool.refund("SO-6", 100, "idem-1", approved_by="sup")
        second = self.tool.refund("SO-6", 100, "idem-1", approved_by="sup")
        self.assertFalse(first["replayed"])
        self.assertTrue(second["replayed"])
        self.assertEqual(len(self.tool.executed), 1)


if __name__ == "__main__":
    unittest.main()
