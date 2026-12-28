#!/usr/bin/env bash
# 启动 vLLM OpenAI 兼容服务（按显存账本设置参数，见 12 手册）
set -euo pipefail

MODEL="${MODEL:-Qwen/Qwen2.5-7B-Instruct}"
PORT="${PORT:-8000}"

exec vllm serve "$MODEL" \
  --served-model-name qwen2.5-7b-instruct \
  --host 0.0.0.0 --port "$PORT" \
  --max-model-len "${MAX_MODEL_LEN:-8192}" \
  --gpu-memory-utilization "${GPU_MEM_UTIL:-0.90}" \
  --max-num-seqs "${MAX_NUM_SEQS:-64}" \
  --api-key "${VLLM_API_KEY:?set VLLM_API_KEY first}"
