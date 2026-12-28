"""生产骨架示意（需 pip install fastapi uvicorn python-multipart）。
核心检索逻辑在 rag_core.py，本文件演示 API 边界与租户注入。
"""
from fastapi import Depends, FastAPI, Header, HTTPException, UploadFile
from pydantic import BaseModel

from rag_core import HybridRetriever, build_prompt, ingest_document, rewrite_query

app = FastAPI(title="企业知识库 RAG 平台")
CHUNKS: list[dict] = []


class AskReq(BaseModel):
    query: str
    top_k: int = 3


def current_ctx(authorization: str | None = Header(None)) -> dict:
    """生产用 JWT 解析；这里演示：tenant 只能来自认证上下文。"""
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="未认证")
    token = authorization.removeprefix("Bearer ")
    return {"tenant_id": token.split(":", 1)[0], "user_id": token}


@app.post("/api/documents")
async def upload_document(file: UploadFile, ctx: dict = Depends(current_ctx)):
    text = (await file.read()).decode("utf-8", errors="ignore")
    doc_id = file.filename or "unnamed"
    CHUNKS.extend(ingest_document(doc_id, doc_id, ctx["tenant_id"], text))
    return {"doc_id": doc_id, "chunks": len(CHUNKS)}


@app.post("/api/ask")
def ask(req: AskReq, ctx: dict = Depends(current_ctx)):
    retriever = HybridRetriever(CHUNKS)
    q = rewrite_query(req.query)
    hits = retriever.search(q, tenant_id=ctx["tenant_id"], k=req.top_k)
    if not hits:
        return {"answer": "知识库中没有找到相关依据。", "citations": []}
    # 生产：调用模型网关（见 智能体架构师/04、12），流式返回并做引用校验
    return {
        "messages": build_prompt(q, hits),
        "citations": [{"id": h["id"], "text": h["text"]} for h in hits],
    }
