"""运行方式：python3 demo.py"""
from rag_core import HybridRetriever, build_prompt, ingest_document, rewrite_query


def main() -> None:
    chunks = []
    chunks += ingest_document(
        "d1", "退款政策", "t1",
        "退款政策：签收后 7 天内可申请退款，审核通过后 3 个工作日到账。"
        "仅退款需提供订单号与商品照片。",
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

    retriever = HybridRetriever(chunks)
    q = rewrite_query("退钱多久能退")
    print("改写后查询:", q)

    hits = retriever.search(q, tenant_id="t1", k=2)
    for i, h in enumerate(hits, start=1):
        print(f"[{i}] {h['id']} | {h['text'][:24]}... | score={h['score']}")

    hits_t2 = retriever.search(q, tenant_id="t2", k=2)
    print("t2 命中:", [h["id"] for h in hits_t2])   # 不可能出现 t1 的文档

    messages = build_prompt(q, hits)
    print("system:", messages[0]["content"][:30], "...")


if __name__ == "__main__":
    main()
