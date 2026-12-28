"""运行：python3 -m unittest -v test_ops_core.py"""
import unittest

from ops_core import (
    Router,
    cost_per_request,
    kv_cache_gib,
    lora_config,
    monthly_cost,
    plan_capacity,
    release_gate,
    weight_gib,
)


class OpsCoreTest(unittest.TestCase):
    def test_capacity_matches_handbook_numbers(self):
        plan = plan_capacity()
        self.assertAlmostEqual(plan["weights_gib"], 14.9, places=1)
        self.assertAlmostEqual(plan["per_seq_kv_gib"], 1.0, places=2)
        self.assertEqual(plan["max_concurrent"], 50)
        self.assertAlmostEqual(kv_cache_gib(131072), 16.0, places=2)

    def test_quantized_weights_reduce_memory(self):
        self.assertAlmostEqual(weight_gib(8.0, 1), 7.45, places=1)
        self.assertAlmostEqual(weight_gib(8.0, 0.5), 3.73, places=1)

    def test_cost_math(self):
        self.assertAlmostEqual(cost_per_request(1800, 300), 0.0054, places=6)
        self.assertAlmostEqual(monthly_cost(100000, 1800, 300), 16200, places=0)

    def test_router_failover_and_cooldown(self):
        now = [0.0]
        router = Router(["p", "b"], failure_threshold=2, cooldown_s=30,
                        clock=lambda: now[0])

        def fn(model):
            if model == "p":
                raise RuntimeError("down")
            return "ok"

        out = router.call(fn)
        self.assertEqual(out["model"], "b")          # 首次失败即降级到备用
        self.assertEqual(len(out["fallbacks"]), 1)
        router.call(fn)
        self.assertNotIn("p", router.available())    # 连续失败 2 次后熔断主模型
        now[0] = 31.0
        self.assertIn("p", router.available())       # 冷却结束后恢复

    def test_release_gate(self):
        base = {"accuracy": 0.90, "format_ok": 0.99, "refusal_ok": 0.97,
                "p95_ms": 2400, "cost_per_req": 0.0054}
        good = {**base, "accuracy": 0.92, "format_ok": 1.0}
        self.assertTrue(release_gate(base, good)["passed"])
        bad = {**base, "accuracy": 0.80, "p95_ms": 5000}
        res = release_gate(base, bad)
        self.assertFalse(res["passed"])
        self.assertGreaterEqual(len(res["reasons"]), 2)

    def test_lora_config_validation(self):
        cfg = lora_config("Qwen/Qwen2.5-0.5B-Instruct", r=16)
        self.assertEqual(cfg["lora"]["r"], 16)
        self.assertTrue(cfg["release"]["must_run_eval"])
        with self.assertRaises(ValueError):
            lora_config("m", r=0)


if __name__ == "__main__":
    unittest.main()
