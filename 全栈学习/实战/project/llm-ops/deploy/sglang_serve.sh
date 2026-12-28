#!/usr/bin/env bash
# 启动 SGLang OpenAI 兼容服务（共享前缀/多轮场景优先评估）
set -euo pipefail

MODEL="${MODEL:-Qwen/Qwen2.5-7B-Instruct}"
PORT="${PORT:-30000}"

exec python3 -m sglang.launch_server \
  --model-path "$MODEL" \
  --host 0.0.0.0 --port "$PORT" \
  --context-length "${CONTEXT_LEN:-8192}" \
  --mem-fraction-static "${MEM_FRACTION:-0.85}" \
  --max-running-requests "${MAX_RUNNING:-64}"
