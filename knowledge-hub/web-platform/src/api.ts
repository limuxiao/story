export type Row = Record<string, unknown>;

export interface AuthUser {
  userId?: string;
  username: string;
  displayName?: string;
  tenantId?: string;
  roles?: string[];
  [key: string]: unknown;
}

export interface AuthState {
  token: string;
  tenantId: string;
  user: AuthUser | null;
}

export interface ListResult<T = Row> {
  items: T[];
  nextCursor: string | null;
}

export class ApiError extends Error {
  code: string;
  status: number;
  traceId?: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, traceId?: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.traceId = traceId;
    this.details = details;
  }
}

const TOKEN_KEY = "kh_token";
const USER_KEY = "kh_user";
const TENANT_KEY = "kh_tenant";
const API_KEY_STORAGE = "kh_api_key";
export const UNAUTHORIZED_EVENT = "kh:unauthorized";

export const session = {
  get token(): string {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  },
  get tenantId(): string {
    return localStorage.getItem(TENANT_KEY) ?? "tenant_default";
  },
  get user(): AuthUser | null {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? (JSON.parse(raw) as AuthUser) : null;
    } catch {
      return null;
    }
  },
  get apiKey(): string {
    return localStorage.getItem(API_KEY_STORAGE) ?? "";
  },
  set(auth: Partial<AuthState> & { token: string }): void {
    localStorage.setItem(TOKEN_KEY, auth.token);
    if (auth.tenantId) localStorage.setItem(TENANT_KEY, auth.tenantId);
    if (auth.user) localStorage.setItem(USER_KEY, JSON.stringify(auth.user));
  },
  setApiKey(key: string): void {
    if (key) localStorage.setItem(API_KEY_STORAGE, key);
    else localStorage.removeItem(API_KEY_STORAGE);
  },
  clear(): void {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(TENANT_KEY);
    localStorage.removeItem(API_KEY_STORAGE);
  },
};

function buildHeaders(options?: RequestInit): HeadersInit {
  const headers = new Headers(options?.headers);
  const isForm = typeof FormData !== "undefined" && options?.body instanceof FormData;
  if (!isForm && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const token = session.token;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const apiKey = session.apiKey;
  if (apiKey && !headers.has("X-API-Key")) headers.set("X-API-Key", apiKey);
  return headers;
}

function parseBody(text: string): Row {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed as Row;
    return { message: String(parsed) };
  } catch {
    return { message: text };
  }
}

export async function api<T = unknown>(path: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(`/api/v1${path}`, { ...options, headers: buildHeaders(options) });
  const body = parseBody(await resp.text());
  if (!resp.ok) {
    const code = String(body.code ?? body.error ?? `HTTP_${resp.status}`);
    const message = String(body.message ?? body.detail ?? body.error ?? `HTTP ${resp.status}`);
    const traceId = body.traceId === undefined ? undefined : String(body.traceId);
    if (resp.status === 401 && session.token) {
      session.clear();
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: { code, message } }));
    }
    throw new ApiError(resp.status, code, message, traceId, body.details ?? body.detail);
  }
  return body as T;
}

export const get = <T = unknown>(path: string) => api<T>(path);
export const post = <T = unknown>(path: string, body?: unknown) =>
  api<T>(path, { method: "POST", body: body instanceof FormData ? body : JSON.stringify(body ?? {}) });
export const put = <T = unknown>(path: string, body?: unknown) =>
  api<T>(path, { method: "PUT", body: JSON.stringify(body ?? {}) });
export const patch = <T = unknown>(path: string, body?: unknown) =>
  api<T>(path, { method: "PATCH", body: JSON.stringify(body ?? {}) });
export const del = <T = unknown>(path: string) => api<T>(path, { method: "DELETE" });

/** 统一处理 {"items":[...],"nextCursor":...} 与旧版纯数组两种列表返回。 */
export function toList<T = Row>(raw: unknown): ListResult<T> {
  if (Array.isArray(raw)) return { items: raw as T[], nextCursor: null };
  if (raw && typeof raw === "object") {
    const obj = raw as Row;
    const items = Array.isArray(obj.items)
      ? obj.items
      : Array.isArray(obj.rows)
        ? obj.rows
        : Array.isArray(obj.data)
          ? obj.data
          : [];
    const cursor = obj.nextCursor ?? obj.next_cursor ?? obj.cursor;
    return { items: items as T[], nextCursor: cursor == null || cursor === "" ? null : String(cursor) };
  }
  return { items: [], nextCursor: null };
}

export async function list<T = Row>(path: string): Promise<ListResult<T>> {
  return toList<T>(await get(path));
}

/** 自动跟随 nextCursor 游标拉全量，遇到纯数组一次即止。 */
export async function listAll<T = Row>(path: string, maxPages = 20): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const url: string = cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path;
    const result: ListResult<T> = await list<T>(url);
    all.push(...result.items);
    if (!result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  return all;
}

/** 多文件 multipart 上传；兼容后端字段 file / files。 */
export async function upload<T = unknown>(
  path: string,
  files: File[],
  extra: Record<string, string> = {},
): Promise<T> {
  const build = (field: string) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(extra)) form.append(k, v);
    for (const file of files) form.append(field, file, file.name);
    return form;
  };
  try {
    return await post<T>(path, build("file"));
  } catch (e) {
    if (e instanceof ApiError && e.status === 400) {
      return await post<T>(path, build("files"));
    }
    throw e;
  }
}

/** 兼容 camelCase / snake_case 的字段读取。 */
export function pick(row: Row | null | undefined, ...keys: string[]): unknown {
  if (!row) return undefined;
  for (const k of keys) if (row[k] !== undefined && row[k] !== null) return row[k];
  return undefined;
}

export function num(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function pct(v: unknown, digits = 2): string {
  if (v === null || v === undefined || v === "") return "-";
  const n = Number(v);
  if (!Number.isFinite(n)) return "-";
  return `${(n <= 1 ? n * 100 : n).toFixed(digits)}%`;
}

export function pretty(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  return String(v);
}

export function parseJson<T = Row>(text: string): T {
  return JSON.parse(text) as T;
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    return e.traceId ? `${e.code}: ${e.message} (trace ${e.traceId})` : `${e.code}: ${e.message}`;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}
