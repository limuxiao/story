"""私有化推理与微调对齐平台 · 最小可运行核心（仅标准库）。

覆盖：显存/容量测算、单请求与月度成本、模型路由与熔断降级、
发布门禁（基座 vs 候选对比）、LoRA 配置生成。
"""
from __future__ import annotations

import time

GiB = 1024 ** 3


def weight_gib(params_b: float, bytes_per: float = 2) -> float:
    return params_b * 1e9 * bytes_per / GiB


def kv_cache_gib(seq_len: int, batch: int = 1, layers: int = 32, kv_heads: int = 8,
                 head_dim: int = 128, bytes_per: float = 2) -> float:
    per_token = 2 * layers * kv_heads * head_dim * bytes_per
    return per_token * seq_len * batch / GiB


def plan_capacity(total_vram_gib: float = 74.5, utilization: float = 0.9,
                  params_b: float = 8.0, max_model_len: int = 8192,
                  layers: int = 32, kv_heads: int = 8, head_dim: int = 128,
                  bytes_per: float = 2, overhead_gib: float = 2.0) -> dict:
    usable = total_vram_gib * utilization
    weights = weight_gib(params_b, bytes_per)
    kv_budget = max(0.0, usable - weights - overhead_gib)
    per_seq_kv = kv_cache_gib(max_model_len, 1, layers, kv_heads, head_dim, bytes_per)
    max_concurrent = int(kv_budget // per_seq_kv) if per_seq_kv > 0 else 0
    return {
        "usable_gib": round(usable, 2),
        "weights_gib": round(weights, 2),
        "kv_budget_gib": round(kv_budget, 2),
        "per_seq_kv_gib": round(per_seq_kv, 3),
        "max_concurrent": max_concurrent,
    }


def cost_per_request(in_tok: int, out_tok: int,
                     price_in_per_1k: float = 0.002,
                     price_out_per_1k: float = 0.006) -> float:
    return in_tok / 1000 * price_in_per_1k + out_tok / 1000 * price_out_per_1k


def monthly_cost(req_per_day: int, in_tok: int, out_tok: int, days: int = 30) -> float:
    return req_per_day * days * cost_per_request(in_tok, out_tok)


class Router:
    """按优先级路由；失败计数达到阈值后熔断一段时间，自动切换备用模型。"""

    def __init__(self, models: list[str], failure_threshold: int = 2,
                 cooldown_s: float = 30.0, clock=time.monotonic):
        if not models:
            raise ValueError("至少需要一个模型")
        self.models = list(models)
        self.failure_threshold = failure_threshold
        self.cooldown_s = cooldown_s
        self.clock = clock
        self.failures = {m: 0 for m in models}
        self.open_until = {m: 0.0 for m in models}

    def available(self) -> list[str]:
        now = self.clock()
        return [m for m in self.models if self.open_until[m] <= now]

    def call(self, fn):
        errors = []
        for model in self.available():
            try:
                return {"model": model, "result": fn(model), "fallbacks": errors}
            except Exception as exc:  # noqa: BLE001 - 演示用统一失败计数
                errors.append(f"{model}: {exc}")
                self.failures[model] += 1
                if self.failures[model] >= self.failure_threshold:
                    self.open_until[model] = self.clock() + self.cooldown_s
        raise RuntimeError("所有模型不可用: " + "; ".join(errors))


DEFAULT_RULES = {
    "accuracy": {"min": 0.85, "max_drop": 0.01},
    "format_ok": {"min": 0.95, "max_drop": 0.0},
    "refusal_ok": {"min": 0.95, "max_drop": 0.01},
    "p95_ms": {"max": 3000, "max_ratio": 1.1},
    "cost_per_req": {"max": 0.05, "max_ratio": 1.1},
}


def release_gate(base: dict, candidate: dict, rules: dict | None = None) -> dict:
    """候选模型/提示词/微调版本上线门禁：与基线逐项对比。"""
    rules = rules or DEFAULT_RULES
    reasons: list[str] = []
    for metric, rule in rules.items():
        if metric not in candidate:
            reasons.append(f"{metric}: 缺少指标")
            continue
        c = candidate[metric]
        if "min" in rule and c < rule["min"]:
            reasons.append(f"{metric}: {c} 低于下限 {rule['min']}")
        if "max" in rule and c > rule["max"]:
            reasons.append(f"{metric}: {c} 超过上限 {rule['max']}")
        if metric in base:
            b = base[metric]
            if "max_drop" in rule and b - c > rule["max_drop"] + 1e-9:
                reasons.append(f"{metric}: 相对基线下降 {b - c:.4f} 超过允许值")
            if "max_ratio" in rule and c > b * rule["max_ratio"]:
                reasons.append(f"{metric}: 相对基线上升超过 {rule['max_ratio']} 倍")
    return {"passed": not reasons, "reasons": reasons}


def lora_config(base_model: str, r: int = 16, lora_alpha: int = 32,
                lora_dropout: float = 0.05, lr: float = 2e-4,
                epochs: int = 3, target_modules: list[str] | None = None) -> dict:
    if r < 1 or epochs < 1 or lr <= 0:
        raise ValueError("LoRA 参数非法")
    return {
        "base_model": base_model,
        "lora": {
            "r": r, "lora_alpha": lora_alpha, "lora_dropout": lora_dropout,
            "target_modules": target_modules or ["q_proj", "k_proj", "v_proj", "o_proj"],
            "task_type": "CAUSAL_LM",
        },
        "train": {"learning_rate": lr, "num_train_epochs": epochs, "bf16": True},
        "release": {"must_run_eval": True, "compare_with": "base",
                    "gate": "release_gate()"},
    }
