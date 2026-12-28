"""运行方式：python3 demo.py"""
from ops_core import Router, cost_per_request, monthly_cost, plan_capacity, release_gate


def main() -> None:
    print("== 容量测算：8B BF16，80GB 卡按 0.9 利用率 ==")
    plan = plan_capacity()
    for k, v in plan.items():
        print(f"  {k}: {v}")

    print("== 成本：1800 输入 + 300 输出 tokens，10 万请求/日 ==")
    c = cost_per_request(1800, 300)
    print(f"  单请求 {c:.4f} 元；月成本 {monthly_cost(100000, 1800, 300):.0f} 元")

    print("== 路由：主模型故障自动切换备用 ==")
    now = [0.0]
    router = Router(["primary", "backup"], failure_threshold=2, cooldown_s=30,
                    clock=lambda: now[0])

    def infer(model: str) -> str:
        if model == "primary":
            raise TimeoutError("gateway timeout")
        return f"ok from {model}"

    for i in range(1, 4):
        try:
            out = router.call(infer)
            print(f"  第 {i} 次调用 -> {out['model']} | fallbacks={len(out['fallbacks'])}")
        except RuntimeError as e:
            print(f"  第 {i} 次调用失败: {e}")
    now[0] = 31.0
    print("  冷却 31 秒后可用模型:", router.available())

    print("== 发布门禁：基座 vs 微调候选 ==")
    base = {"accuracy": 0.84, "format_ok": 0.96, "refusal_ok": 0.97,
            "p95_ms": 2400, "cost_per_req": 0.0054}
    cand = {"accuracy": 0.90, "format_ok": 0.99, "refusal_ok": 0.97,
            "p95_ms": 2500, "cost_per_req": 0.0054}
    print("  结果:", release_gate(base, cand))


if __name__ == "__main__":
    main()
