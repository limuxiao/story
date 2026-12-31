export type SseEventName = "meta" | "reference" | "delta" | "usage" | "done" | "error" | "message";

export interface SseEvent {
  id?: string;
  event: SseEventName;
  data: Record<string, unknown>;
  retry?: number;
}

export interface StreamAuth {
  accessToken?: string;
  jwt?: string;
  apiKey?: string;
}

export interface StreamPayload {
  question: string;
  sessionId?: string;
  history?: { role: string; content: string }[];
  /** 断线重连时显式带上最后收到的事件序号 */
  lastEventId?: string;
}

const MAX_RETRIES = 3;
const SEPARATOR = /\r?\n\r?\n/;
const FATAL_CODES = new Set([
  "MODEL_NOT_CONFIGURED", "CHAT_UNAVAILABLE", "AUTH_REQUIRED", "AUTH_FORBIDDEN",
  "GATE_NOT_PASSED", "KB_NOT_PUBLISHED", "RATE_LIMITED", "TENANT_QUOTA_EXCEEDED",
]);

export function authHeaders(auth?: StreamAuth): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth?.accessToken) headers["X-Access-Token"] = auth.accessToken;
  if (auth?.jwt) headers["Authorization"] = `Bearer ${auth.jwt}`;
  if (auth?.apiKey) headers["X-API-Key"] = auth.apiKey;
  return headers;
}

/** 解析单行 SSE 字段；`: ping` 心跳帧返回 null（保活但不产生事件）。 */
export function decodeFrame(frame: string): SseEvent | null {
  let event: SseEventName = "message";
  let id: string | undefined;
  let retry: number | undefined;
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue; // 心跳 / 注释帧：忽略
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value.trim() as SseEventName;
    else if (field === "data") dataLines.push(value);
    else if (field === "id") id = value.trim();
    else if (field === "retry") {
      const n = Number(value.trim());
      if (Number.isFinite(n) && n > 0) retry = n;
    }
  }
  if (!dataLines.length) return null;
  const raw = dataLines.join("\n");
  try {
    const parsed: unknown = JSON.parse(raw);
    const data = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : { text: raw };
    return { id, event, data, retry };
  } catch {
    return {
      id, event: "error", retry,
      data: { code: "SSE_PARSE_ERROR", message: raw },
    };
  }
}

/** 标准 SSE 帧解析：按 `\r?\n\r?\n` 切帧，兼容 id / event / data / retry / : ping。 */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = SEPARATOR.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = decodeFrame(frame);
        if (parsed) yield parsed;
      }
    }
    buffer += decoder.decode();
    const tail = buffer.replace(/\r?\n+$/, "");
    if (tail.trim()) {
      const parsed = decodeFrame(tail);
      if (parsed) yield parsed;
    }
  } finally {
    reader.releaseLock();
  }
}

function streamPath(appSlug: string): string {
  return `/api/v1/open/apps/${encodeURIComponent(appSlug)}/chat/stream`;
}

function fallbackStreamPath(appSlug: string): string {
  return `/api/v1/apps/${encodeURIComponent(appSlug)}/chat/stream`;
}

async function openStream(
  appSlug: string,
  payload: StreamPayload,
  auth: StreamAuth | undefined,
  signal: AbortSignal | undefined,
  lastEventId: string | undefined,
  useFallbackPath: boolean,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    ...authHeaders(auth),
  };
  if (lastEventId) headers["Last-Event-ID"] = lastEventId;
  return fetch(useFallbackPath ? fallbackStreamPath(appSlug) : streamPath(appSlug), {
    method: "POST",
    headers,
    body: JSON.stringify({
      question: payload.question,
      sessionId: payload.sessionId,
      history: payload.history ?? [],
    }),
    signal,
  });
}

/**
 * SSE 流式问答：meta → reference → delta → done；
 * 断线时按 Last-Event-ID 指数退避重连（最多 3 次），服务器 retry 字段优先。
 * 错误统一以 event: error + code/message 上抛（含 CHAT_UNAVAILABLE / MODEL_NOT_CONFIGURED）。
 */
export async function* streamAnswer(
  appSlug: string,
  payload: StreamPayload,
  signal?: AbortSignal,
  auth?: StreamAuth,
  endpointOverride?: string,
): AsyncGenerator<SseEvent> {
  let lastEventId = payload.lastEventId;
  let retryMs = 3000; // retry: 3000 默认
  let attempt = 0;
  let terminal = false;
  let useFallbackPath = !auth?.apiKey;

  while (attempt <= MAX_RETRIES) {
    if (signal?.aborted) return;
    let resp: Response;
    try {
      resp = endpointOverride
        ? await fetch(endpointOverride, {
          method: "POST",
          headers: {
            "Content-Type": "application/json", Accept: "text/event-stream",
            "Cache-Control": "no-cache", ...authHeaders(auth),
            ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
          },
          body: JSON.stringify(payload),
          signal,
        })
        : await openStream(appSlug, payload, auth, signal, lastEventId, useFallbackPath);
    } catch (e) {
      if (signal?.aborted) return;
      if (attempt >= MAX_RETRIES) {
        yield { event: "error", data: { code: "CHAT_UNAVAILABLE", message: `连接失败：${String((e as Error).message ?? e)}` } };
        return;
      }
      await backoff(attempt++, retryMs, signal);
      continue;
    }

    if (!resp.ok || !resp.body) {
      const body = await resp.json().catch(() => ({})) as Record<string, unknown>;
      const code = String(body.code ?? body.error ?? (resp.status === 401 ? "AUTH_REQUIRED" : "CHAT_UNAVAILABLE"));
      // 新端点缺失（404）或无 read API Key（401）时尝试公开端点一次
      if ((resp.status === 404 || resp.status === 401) && !useFallbackPath && !endpointOverride) {
        useFallbackPath = true;
        continue;
      }
      yield {
        event: "error",
        data: {
          code,
          message: String(body.message ?? body.detail ?? `HTTP ${resp.status}`),
          traceId: body.traceId,
        },
      };
      return;
    }

    try {
      for await (const ev of parseSse(resp.body)) {
        if (ev.id) lastEventId = ev.id;
        if (ev.retry) retryMs = ev.retry;
        if (ev.event === "done" || ev.event === "error") terminal = true;
        yield ev;
      }
    } catch (e) {
      if (signal?.aborted) return;
      if (attempt >= MAX_RETRIES) {
        yield { event: "error", data: { code: "CHAT_UNAVAILABLE", message: `流中断：${String((e as Error).message ?? e)}` } };
        return;
      }
      await backoff(attempt++, retryMs, signal);
      continue;
    }

    if (terminal || signal?.aborted) return;
    if (attempt >= MAX_RETRIES) {
      yield { event: "error", data: { code: "CHAT_UNAVAILABLE", message: "连接提前结束，已达最大重连次数" } };
      return;
    }
    await backoff(attempt++, retryMs, signal);
  }
}

async function backoff(attempt: number, retryMs: number, signal?: AbortSignal): Promise<void> {
  const delay = Math.min(retryMs * Math.pow(2, attempt), 20000);
  await new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, delay);
    signal?.addEventListener("abort", () => { window.clearTimeout(timer); resolve(); }, { once: true });
  });
}

export { FATAL_CODES };
