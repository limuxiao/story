"""运行：python3 -m unittest -v test_rag_core.py"""
import unittest

from rag_core import (
    HybridRetriever,
    build_prompt,
    chunk_text,
    ingest_document,
    rewrite_query,
)


class RagCoreTest(unittest.TestCase):
    def setUp(self):
        chunks = []
        chunks += ingest_document(
            "d1", "退款政策", "t1",
            "退款政策：签收后 7 天内可申请退款，审核通过后 3 个工作日到账。",
            size=40, overlap=8,
        )
        chunks += ingest_document(
            "d2", "发票规则", "t1",
            "发票开具规则：订单完成后 30 天内可申请电子发票。",
            size=40, overlap=8,
        )
        chunks += ingest_document(
            "d3", "退款政策", "t2",
            "退款政策：签收后 15 天内可申请退款，大客户 30 天。",
            size=40, overlap=8,
        )
        self.chunks = chunks
        self.retriever = HybridRetriever(chunks)

    def test_chunk_text_has_overlap_and_stays_in_bounds(self):
        text = "退款政策：签收后 7 天内可申请退款。" * 8
        pieces = chunk_text(text, size=40, overlap=10)
        self.assertGreater(len(pieces), 1)
        for p in pieces:
            self.assertLessEqual(len(p), 40)
            self.assertTrue(p)

    def test_tenant_isolation(self):
        hits = self.retriever.search("退款 到账 时间", tenant_id="t1", k=10)
        self.assertTrue(hits)
        self.assertTrue(all(h["tenant_id"] == "t1" for h in hits))
        self.assertNotIn("d3", {h["doc_id"] for h in hits})

    def test_hybrid_ranking_prefers_matching_policy(self):
        hits = self.retriever.search("退款 到账 时间", tenant_id="t1", k=2)
        self.assertEqual(hits[0]["doc_id"], "d1")

    def test_rewrite_handles_synonym_and_pronoun(self):
        q = rewrite_query("那个多久能退", history={"order_id": "SO-001"})
        self.assertIn("SO-001", q)
        self.assertIn("退款", q)

    def test_build_prompt_contains_numbered_evidence(self):
        hits = self.retriever.search("退款 到账 时间", tenant_id="t1", k=1)
        messages = build_prompt("多久到账", hits)
        self.assertEqual(messages[0]["role"], "system")
        self.assertIn("[1]", messages[1]["content"])
        self.assertIn("不要编造", messages[0]["content"])


if __name__ == "__main__":
    unittest.main()
