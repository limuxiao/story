"""v1.0 7.1 七种切分策略回归护栏。

每种策略均需产出非空 chunk，且携带 heading_path、char_start/char_end 原文偏移与 token_count；
semantic 策略通过注入确定性 embed_fn 离线验证（不依赖真实模型端点）。
"""
from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai"))

from agent import chunking  # noqa: E402

HEADING_DOC = """# 化工工艺手册

## 第一章 泵设备

### 1.1 P-101A 设计参数
P-101A 的设计压力为 4.2 MPa，设计温度为 120 摄氏度。

### 1.2 联锁说明
当出口压力超过 5.0 MPa 时触发 ESD-101 联锁停泵。

## 第二章 维护

定期润滑轴承并记录振动值。
"""

CLAUSE_DOC = """# 企业制度

第一条 本制度适用于全体研发人员。
第二条 所有对外发布的数据须经过来源审核。
（一）审核记录保存不少于 180 天。
（二）未审核内容禁止进入知识库。
第三条 违反本制度按公司合规流程处理。
"""

SEMANTIC_DOC = """P-101A 的设计压力为 4.2 MPa。出口压力高限为 5.0 MPa。
储罐温度控制在 80 摄氏度。环境湿度保持在 40% 以下。
"""

TABLE_DOC = """# 参数表

## 位号参数

| 位号 | 设计压力 | 设计温度 |
| --- | --- | --- |
| P-101A | 4.2 MPa | 120 C |
| P-101B | 4.0 MPa | 115 C |
| P-102A | 3.8 MPa | 110 C |

表后说明：以上数据以最新版本为准。
"""

QA_DOC = """问：P-101A 的设计压力是多少？
答：P-101A 的设计压力为 4.2 MPa[1]。

问：ESD-101 何时触发？
答：出口压力超过 5.0 MPa 时触发联锁停泵[1]。
"""

PARENT_CHILD_DOC = """# 设备台账

## P-101A
P-101A 为中心离心泵，设计压力 4.2 MPa，设计温度 120 摄氏度，
材质为 316L 不锈钢，密封形式为机械密封，额定流量 180 m3/h，
配套电机功率 55 kW，须每 2000 小时进行一次润滑保养。

## P-101B
P-101B 为备用泵，设计压力 4.0 MPa，设计温度 115 摄氏度。
"""


async def _stub_embed(texts: list[str]) -> list[list[float]]:
    """确定性二维向量：含「压力」归 [1,0]，含「温度/湿度」归 [0,1]。"""
    out: list[list[float]] = []
    for t in texts:
        if "压力" in t or "MPa" in t:
            out.append([1.0, 0.0])
        elif "温度" in t or "湿度" in t or "摄氏度" in t:
            out.append([0.0, 1.0])
        else:
            out.append([0.7, 0.7])
    return out


class TestChunking(unittest.TestCase):
    def _assert_common(self, chunks: list[chunking.Chunk], text: str, strategy: str,
                       allowed_strategies: set[str] | None = None):
        self.assertTrue(chunks, f"{strategy} 未产出任何 chunk")
        ids = [c.chunk_id for c in chunks]
        self.assertEqual(len(ids), len(set(ids)), f"{strategy} chunk_id 重复")
        allowed = allowed_strategies or {strategy}
        for c in chunks:
            self.assertIn(c.strategy, allowed)
            self.assertTrue(c.text.strip(), f"{strategy} 产出空文本 chunk: {c.chunk_id}")
            self.assertIsInstance(c.heading_path, list)
            self.assertIsInstance(c.char_start, int)
            self.assertIsInstance(c.char_end, int)
            self.assertGreaterEqual(c.char_start, 0)
            self.assertLess(c.char_start, c.char_end)
            self.assertLessEqual(c.char_end, len(text))
            self.assertGreater(c.token_count, 0)
            self.assertLessEqual(c.char_end - c.char_start, len(text))

    def test_all_seven_strategies(self):
        self.assertEqual(len(chunking.STRATEGIES), 7)
        cases = {
            "heading_hierarchical": HEADING_DOC,
            "clause": CLAUSE_DOC,
            "semantic": SEMANTIC_DOC,
            "table_whole": TABLE_DOC,
            "qa_pair": QA_DOC,
            "parent_child": PARENT_CHILD_DOC,
            "fixed": PARENT_CHILD_DOC * 2,
        }
        self.assertEqual(set(chunking.STRATEGIES), set(cases))

        for strategy, text in cases.items():
            with self.subTest(strategy=strategy):
                chunks = asyncio.run(chunking.chunk_text(
                    text, {"chunking": {"strategy": strategy}},
                    doc_id="doc_test", embed_fn=_stub_embed,
                ))
                # parent_child 的 parent 段由 heading_hierarchical 生成，两者均属合法策略标记
                self._assert_common(
                    chunks, text, strategy,
                    {"parent_child", "heading_hierarchical"} if strategy == "parent_child" else None,
                )

        # heading_hierarchical 必须保留面包屑
        hh = asyncio.run(chunking.chunk_text(
            HEADING_DOC, {"chunking": {"strategy": "heading_hierarchical"}}))
        self.assertTrue(any("化工工艺手册" in c.heading_path and "第一章 泵设备" in c.heading_path
                            for c in hh))
        self.assertTrue(any("第一章 泵设备 > 1.1 P-101A 设计参数" in c.text for c in hh))
        # 原文偏移必须指向真实片段
        self.assertTrue(any("4.2 MPa" in HEADING_DOC[c.char_start:c.char_end] for c in hh))

        # clause 按「第 X 条」切，条款不截断
        cl = asyncio.run(chunking.chunk_text(CLAUSE_DOC, {"chunking": {"strategy": "clause"}}))
        self.assertGreaterEqual(len(cl), 3)
        self.assertTrue(any("第一条" in CLAUSE_DOC[c.char_start:c.char_end] for c in cl))

        # table_whole 表格不切碎，表头在块内
        tw = asyncio.run(chunking.chunk_text(TABLE_DOC, {"chunking": {"strategy": "table_whole"}}))
        self.assertTrue(any("设计压力" in c.text and "P-101A" in c.text for c in tw))

        # qa_pair 一问一答为一个 chunk
        qa = asyncio.run(chunking.chunk_text(QA_DOC, {"chunking": {"strategy": "qa_pair"}}))
        self.assertEqual(len(qa), 2)
        self.assertTrue(all("问：" in c.text and "答：" in c.text for c in qa))

        # parent_child 同时包含 parent 与 child
        pc = asyncio.run(chunking.chunk_text(PARENT_CHILD_DOC, {"chunking": {"strategy": "parent_child"}}))
        roles = {c.meta.get("role") for c in pc}
        self.assertEqual(roles, {"parent", "child"})

        # semantic 按阈值聚合同主题句子
        sm = asyncio.run(chunking.chunk_text(
            SEMANTIC_DOC, {"chunking": {"strategy": "semantic", "threshold": 0.75}},
            embed_fn=_stub_embed,
        ))
        self.assertGreaterEqual(len(sm), 2)

    def test_unknown_strategy_rejected(self):
        with self.assertRaises(ValueError):
            asyncio.run(chunking.chunk_text("x", {"chunking": {"strategy": "unknown"}}))


if __name__ == "__main__":
    unittest.main(verbosity=2)
