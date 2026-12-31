import type { AppProfile, ChatMessage, EvidenceBlock } from "./types";
import { authHeaders, streamAnswer, type StreamAuth } from "./sse";

const TOKEN_KEY = "kh_runtime_token";
const SLUG_PATTERN = /^[a-z0-9-]+$/;

export const runtimeAuth = {
  get jwt(): string { return localStorage.getItem(TOKEN_KEY) ?? ""; },
  set jwt(token: string) { localStorage.setItem(TOKEN_KEY, token); },
  clearJwt() { localStorage.removeItem(TOKEN_KEY); },
  accessToken(slug: string): string { return sessionStorage.getItem(`kh_access_${slug}`) ?? ""; },
  setAccessToken(slug: string, token: string) { sessionStorage.setItem(`kh_access_${slug}`, token); },
};

/** 从 /a/{appSlug} 或 ?app={appSlug} 读取并校验小写应用标识。 */
export function resolveAppSlug(): string {
  const m = window.location.pathname.match(/\/a\/([^/?#]+)/i);
  const fromPath = m?.[1]?.toLowerCase() ?? "";
  if (SLUG_PATTERN.test(fromPath)) return fromPath;
  const fromQuery = new URLSearchParams(window.location.search).get("app")?.trim().toLowerCase() ?? "";
  if (SLUG_PATTERN.test(fromQuery)) return fromQuery;
  return "";
}

export class RuntimeApiError extends Error {
  code: string;
  status: number;
  traceId?: string;
  constructor(status: number, code: string, message: string, traceId?: string) {
    super(message);
    this.code = code;
    this.status = status;
    this.traceId = traceId;
  }
}

async function request<T>(path: string, options?: RequestInit, auth?: StreamAuth): Promise<T> {
  const headers = new Headers(options?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  for (const [k, v] of Object.entries(authHeaders(auth))) headers.set(k, v);
  const resp = await fetch(path, { ...options, headers });
  const text = await resp.text();
  let body: Record<string, unknown> = {};
  try { body = text ? JSON.parse(text) as Record<string, unknown> : {}; }
  catch { body = { message: text }; }
  if (!resp.ok) {
    const code = String(body.code ?? body.error ?? (resp.status === 401 ? "AUTH_REQUIRED" : "HTTP_ERROR"));
    throw new RuntimeApiError(resp.status, code,
      String(body.message ?? body.detail ?? `HTTP ${resp.status}`),
      body.traceId === undefined ? undefined : String(body.traceId));
  }
  return body as T;
}

export function currentAuth(slug: string): StreamAuth {
  return {
    accessToken: runtimeAuth.accessToken(slug),
    jwt: runtimeAuth.jwt,
  };
}

/** 有 read API Key 时优先开放端点；否则直接使用公开 profile 端点，避免无谓的 401。 */
export async function fetchProfile(appSlug: string, auth?: StreamAuth): Promise<AppProfile> {
  if (auth?.apiKey) {
    try {
      return await request<AppProfile>(`/api/v1/open/apps/${encodeURIComponent(appSlug)}/profile`, undefined, auth);
    } catch (e) {
      if (!(e instanceof RuntimeApiError && (e.status === 404 || e.status === 401))) throw e;
    }
  }
  return await request<AppProfile>(`/api/v1/apps/${encodeURIComponent(appSlug)}/profile`, undefined, auth);
}

export async function loginMember(username: string, password: string): Promise<{ token: string; tenantId?: string }> {
  const res = await request<{ token: string; tenantId?: string }>("/api/v1/auth/login", {
    method: "POST", body: JSON.stringify({ username, password }),
  });
  if (res.token) runtimeAuth.jwt = res.token;
  return res;
}

export async function sendFeedback(
  payload: { traceId: string; messageId: string; vote: "up" | "down"; correction?: string },
  auth?: StreamAuth,
): Promise<void> {
  await request("/api/v1/feedback", { method: "POST", body: JSON.stringify(payload) }, auth);
}

export interface RuntimeSession {
  sessionId: string;
  title?: string;
  updatedAt?: string;
  createdAt?: string;
  messages?: ChatMessage[];
}

/** 会话列表与详情；后端未提供端点时优雅降级为空。 */
export async function listSessions(appSlug: string, auth?: StreamAuth): Promise<RuntimeSession[]> {
  try {
    const raw = await request<unknown>(
      `/api/v1/sessions?appSlug=${encodeURIComponent(appSlug)}&limit=50`, undefined, auth,
    );
    const arr = Array.isArray(raw) ? raw : (raw as { items?: unknown[] })?.items ?? [];
    return arr.map((x) => normalizeSession(x as Record<string, unknown>));
  } catch { return []; }
}

export async function getSession(sessionId: string, auth?: StreamAuth, appSlug?: string): Promise<RuntimeSession | null> {
  try {
    const suffix = appSlug ? `?appSlug=${encodeURIComponent(appSlug)}` : "";
    const raw = await request<Record<string, unknown>>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}${suffix}`, undefined, auth,
    );
    return normalizeSession(raw);
  } catch { return null; }
}

export async function createSession(appSlug: string, auth?: StreamAuth): Promise<RuntimeSession | null> {
  try {
    const raw = await request<Record<string, unknown>>("/api/v1/sessions", {
      method: "POST", body: JSON.stringify({ appSlug }),
    }, auth);
    return normalizeSession(raw);
  } catch { return null; }
}

function normalizeSession(r: Record<string, unknown>): RuntimeSession {
  return {
    sessionId: String(r.sessionId ?? r.session_id ?? r.id ?? ""),
    title: r.title === undefined ? undefined : String(r.title),
    updatedAt: r.updatedAt === undefined ? undefined : String(r.updatedAt),
    createdAt: r.createdAt === undefined ? undefined : String(r.createdAt),
    messages: Array.isArray(r.messages) ? r.messages as ChatMessage[] : undefined,
  };
}

/** interaction.stream === false 时的非流式问答；端点缺失时退化为一次完整的 SSE 收集。 */
export async function sendChatNonStream(
  appSlug: string,
  payload: { question: string; sessionId?: string; history?: { role: string; content: string }[] },
  auth?: StreamAuth,
): Promise<{
  answer: string; blocks: EvidenceBlock[]; traceId?: string; latencyMs?: number;
  refused?: boolean; refusal?: Record<string, unknown>; usage?: ChatMessage["usage"];
}> {
  const body = { question: payload.question, sessionId: payload.sessionId, history: payload.history ?? [] };
  if (auth?.apiKey) {
    try {
      return await request(`/api/v1/open/apps/${encodeURIComponent(appSlug)}/chat`, {
        method: "POST", body: JSON.stringify(body),
      }, auth);
    } catch (e) {
      if (!(e instanceof RuntimeApiError && (e.status === 404 || e.status === 401))) throw e;
    }
  }
  try {
    return await request(`/api/v1/apps/${encodeURIComponent(appSlug)}/chat`, {
      method: "POST", body: JSON.stringify(body),
    }, auth);
  } catch (e2) {
    if (!(e2 instanceof RuntimeApiError && e2.status === 404)) throw e2;
  }
  // 无 REST 问答端点时，用 SSE 收集完整结果（对用户仍表现为一次性非流式）
  let answer = "", traceId: string | undefined, latencyMs: number | undefined;
  let refused = false, refusal: Record<string, unknown> | undefined;
  let usage: ChatMessage["usage"];
  const blocks: EvidenceBlock[] = [];
  for await (const ev of streamAnswer(appSlug, payload, undefined, auth)) {
    const d = ev.data;
    if (ev.event === "meta") traceId = String(d.traceId ?? "");
    else if (ev.event === "reference") blocks.push(...((d.blocks as EvidenceBlock[]) ?? []));
    else if (ev.event === "delta") answer += String(d.text ?? "");
    else if (ev.event === "usage") usage = d as ChatMessage["usage"];
    else if (ev.event === "done") {
      refused = Boolean(d.refused);
      refusal = (d.refusal as Record<string, unknown>) ?? undefined;
      traceId = String(d.traceId ?? traceId ?? "");
      if (typeof d.latencyMs === "number") latencyMs = d.latencyMs;
    } else if (ev.event === "error") {
      throw new RuntimeApiError(502, String(d.code ?? "CHAT_UNAVAILABLE"), String(d.message ?? "请求失败"));
    }
  }
  return { answer, blocks, traceId, latencyMs, refused, refusal, usage };
}
