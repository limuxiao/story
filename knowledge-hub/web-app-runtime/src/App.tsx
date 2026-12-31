import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createSession, currentAuth, fetchProfile, getSession, listSessions, loginMember,
  resolveAppSlug, runtimeAuth, sendChatNonStream, sendFeedback,
  type RuntimeSession,
} from "./api";
import { streamAnswer } from "./sse";
import { EvidenceBlocks } from "./widgets/EvidenceBlocks";
import { citeLabel } from "./widgets/registry";
import type { AppProfile, ChatMessage, CitationBlock, EvidenceBlock } from "./types";

const uid = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
const CITE_RE = /(\[\d+(?:\s*,\s*\d+)*\]|【\d+(?:\s*,\s*\d+)*】)/g;

const STRINGS = {
  zh: {
    newSession: "新会话", stop: "停止生成", send: "发送", sessions: "会话历史",
    citations: "引用与溯源", share: "复制分享链接", copied: "分享链接已复制",
    disclaimer: "免责声明", thinking: "正在检索与生成…", stopped: "已停止生成",
    trace: "trace", refuseHard: "未找到充分依据，已拒答", refuseSoft: "证据不足，以下为相近候选，请核对后使用",
    suggestions: "换问法建议", noCitations: "暂无可溯源引用", notConfigured: "模型网关未配置：请联系平台运营配置生成模型后重试",
    unavailable: "问答服务暂不可用，请稍后重试", tokenRequired: "请输入应用访问口令", tokenPlaceholder: "访问口令",
    enter: "确认访问", memberLogin: "成员登录", username: "用户名", password: "密码",
    ssoUnconfigured: "SSO 单点登录尚未配置，请联系平台运营开启。",
    emptyHint: "输入问题，Enter 发送，Shift+Enter 换行",
    defaultSuggestions: ["补充更具体的名称、编号或时间范围后重新提问", "换用更具体的关键字或实体名称", "确认相关知识库已上传对应文档"],
  },
  en: {
    newSession: "New chat", stop: "Stop", send: "Send", sessions: "History",
    citations: "Citations", share: "Copy share link", copied: "Share link copied",
    disclaimer: "Disclaimer", thinking: "Retrieving and generating…", stopped: "Generation stopped",
    trace: "trace", refuseHard: "Insufficient evidence — answer refused",
    refuseSoft: "Limited evidence — candidate matches below, please verify",
    suggestions: "Try rephrasing", noCitations: "No citations yet", notConfigured: "Model gateway not configured. Contact an operator.",
    unavailable: "Chat service is temporarily unavailable", tokenRequired: "Enter the access token",
    tokenPlaceholder: "Access token", enter: "Enter", memberLogin: "Member sign-in",
    username: "Username", password: "Password",
    ssoUnconfigured: "SSO is not configured yet. Contact your platform operator.",
    emptyHint: "Type a question, Enter to send, Shift+Enter for newline",
    defaultSuggestions: ["Include a specific ID / version / effective date", "Use a more specific keyword", "Verify the source document was uploaded"],
  },
};

function localSessionsKey(slug: string) { return `kh_runtime_sessions_${slug}`; }

function loadLocalSessions(slug: string): Record<string, ChatMessage[]> {
  try { return JSON.parse(localStorage.getItem(localSessionsKey(slug)) ?? "{}") as Record<string, ChatMessage[]>; }
  catch { return {}; }
}

function saveLocalSession(slug: string, sid: string, messages: ChatMessage[]) {
  const all = loadLocalSessions(slug);
  all[sid] = messages.filter((m) => !m.streaming);
  const keys = Object.keys(all).slice(-20);
  const trimmed: Record<string, ChatMessage[]> = {};
  for (const k of keys) trimmed[k] = all[k];
  try { localStorage.setItem(localSessionsKey(slug), JSON.stringify(trimmed)); } catch { /* quota */ }
}

function toCitation(b: EvidenceBlock): CitationBlock | null {
  return b.type === "citation" ? b as CitationBlock : null;
}

export default function App() {
  const appSlug = useMemo(resolveAppSlug, []);
  const [profile, setProfile] = useState<AppProfile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authVersion, setAuthVersion] = useState(0);
  const [tokenInput, setTokenInput] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessions, setSessions] = useState<RuntimeSession[]>([]);
  const [showSessions, setShowSessions] = useState(true);
  const [activeCite, setActiveCite] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const sessionId = useRef(
    new URLSearchParams(window.location.search).get("session")?.toLowerCase() ?? uid(),
  );

  const auth = useMemo(() => currentAuth(appSlug), [appSlug, authVersion]);
  const mode = profile?.access?.mode ?? "public";
  const needsGate = profile !== null && (
    mode === "token" ? !auth.accessToken
      : mode === "member" ? !auth.jwt
        : mode === "sso"
  );
  const i18n = STRINGS[profile?.interaction?.language?.toLowerCase().startsWith("en") ? "en" : "zh"];
  const citationStyle = profile?.interaction?.citationStyle ?? "[n]";
  const multiTurn = profile?.interaction?.multiTurn !== false;
  const streaming = profile?.interaction?.stream !== false;
  const enabledWidgets = profile?.widgets ?? ["citation", "kv", "table", "relation"];

  useEffect(() => {
    if (!appSlug) return;
    setLoadError(null);
    fetchProfile(appSlug, currentAuth(appSlug))
      .then((p) => { setProfile(p); document.documentElement.lang = p.interaction?.language ?? "zh-CN"; })
      .catch((e) => setLoadError(String(e.message ?? e)));
  }, [appSlug, authVersion]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  const refreshSessions = useCallback(async () => {
    const remote = await listSessions(appSlug, auth);
    const local = loadLocalSessions(appSlug);
    const merged = new Map<string, RuntimeSession>();
    for (const [sid, msgs] of Object.entries(local)) {
      merged.set(sid, { sessionId: sid, title: msgs.find((m) => m.role === "user")?.text, messages: msgs });
    }
    for (const s of remote) {
      merged.set(s.sessionId, {
        ...s,
        title: s.title ?? merged.get(s.sessionId)?.title,
        messages: s.messages ?? merged.get(s.sessionId)?.messages,
      });
    }
    const list = Array.from(merged.values()).sort((a, b) =>
      String(b.updatedAt ?? b.sessionId).localeCompare(String(a.updatedAt ?? a.sessionId)));
    setSessions(list);
    const initial = sessionId.current;
    const hit = list.find((s) => s.sessionId === initial);
    if (hit?.messages?.length) setMessages(hit.messages);
  }, [appSlug, auth]);

  useEffect(() => {
    if (profile && !needsGate) void refreshSessions();
  }, [profile, needsGate, refreshSessions]);

  // 会话历史本地兜底持久化（后端 /sessions 不可用时仍可查看与切换）
  useEffect(() => {
    if (!profile || needsGate || !messages.length) return;
    saveLocalSession(appSlug, sessionId.current, messages);
    const title = messages.find((m) => m.role === "user")?.text;
    setSessions((prev) => {
      const exists = prev.some((s) => s.sessionId === sessionId.current);
      const entry: RuntimeSession = { sessionId: sessionId.current, title, updatedAt: new Date().toISOString(), messages };
      return exists
        ? prev.map((s) => (s.sessionId === sessionId.current ? { ...s, ...entry } : s))
        : [entry, ...prev];
    });
  }, [appSlug, messages, profile, needsGate]);

  const syncUrl = (sid: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("session", sid);
    window.history.replaceState({}, "", url.toString());
  };

  const patch = (id: string, fn: (m: ChatMessage) => ChatMessage) =>
    setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)));

  /** 新会话 / 切换会话必须先中止在途 SSE 并清空 busy。 */
  const abortInFlight = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
  };

  const newSession = () => {
    abortInFlight();
    sessionId.current = uid();
    setMessages([]);
    setActiveCite(null);
    syncUrl(sessionId.current);
    void createSession(appSlug, auth).catch(() => null);
  };

  const switchSession = async (sid: string) => {
    if (sid === sessionId.current) return;
    abortInFlight();
    sessionId.current = sid;
    setActiveCite(null);
    syncUrl(sid);
    const remote = await getSession(sid, auth, appSlug).catch(() => null);
    const local = loadLocalSessions(appSlug)[sid];
    setMessages(remote?.messages?.length ? remote.messages : (local ?? []));
  };

  const focusCite = (n: string, scrollInline = false) => {
    setActiveCite(n);
    document.getElementById(`cite-${n}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    if (scrollInline) {
      document.querySelector(`[id^="inline-cite-"][data-cite="${CSS.escape(n)}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const ask = async (question: string) => {
    const q = question.trim();
    if (!q || busy || !profile || needsGate) return;
    abortInFlight();
    setBusy(true);
    setInput("");
    setActiveCite(null);
    const userMsg: ChatMessage = { id: uid(), role: "user", text: q };
    const answerId = uid();
    const assistantMsg: ChatMessage = { id: answerId, role: "assistant", text: "", streaming: true };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    const history = multiTurn
      ? messages.filter((m) => !m.error && m.text).slice(-20).map((m) => ({ role: m.role, content: m.text }))
      : [];
    const payload = { question: q, sessionId: sessionId.current, history };
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (!streaming) {
        const res = await sendChatNonStream(appSlug, payload, auth);
        patch(answerId, (m) => ({
          ...m, streaming: false,
          text: res.answer ?? "",
          blocks: res.blocks ?? [],
          traceId: res.traceId,
          latencyMs: res.latencyMs,
          refused: Boolean(res.refused),
          refusal: res.refusal as ChatMessage["refusal"],
          usage: res.usage,
        }));
      } else {
        for await (const ev of streamAnswer(appSlug, payload, controller.signal, auth)) {
          const d = ev.data;
          if (ev.event === "meta") {
            patch(answerId, (m) => ({ ...m, traceId: String(d.traceId ?? d.trace_id ?? m.traceId ?? "") }));
          } else if (ev.event === "reference") {
            const added = (d.blocks as EvidenceBlock[]) ?? [];
            patch(answerId, (m) => ({ ...m, blocks: [...(m.blocks ?? []), ...added] }));
          } else if (ev.event === "delta") {
            patch(answerId, (m) => ({ ...m, text: m.text + String(d.text ?? d.delta ?? "") }));
          } else if (ev.event === "usage") {
            patch(answerId, (m) => ({
              ...m,
              usage: {
                prompt_tokens: Number(d.prompt_tokens ?? d.promptTokens ?? m.usage?.prompt_tokens ?? 0),
                completion_tokens: Number(d.completion_tokens ?? d.completionTokens ?? m.usage?.completion_tokens ?? 0),
              },
            }));
          } else if (ev.event === "done") {
            const refusal = (d.refusal as ChatMessage["refusal"]) ?? (
              d.suggestions || d.refusalMode || d.refusal_mode
                ? {
                  mode: (String(d.refusalMode ?? d.refusal_mode ?? (d.refused ? "hard" : "pass")) as "hard" | "soft" | "pass"),
                  message: d.message === undefined ? undefined : String(d.message),
                  suggestions: Array.isArray(d.suggestions) ? d.suggestions.map(String) : undefined,
                }
                : undefined
            );
            patch(answerId, (m) => ({
              ...m, streaming: false,
              refused: Boolean(d.refused ?? d.refusal),
              refusal,
              traceId: String(d.traceId ?? d.trace_id ?? m.traceId ?? ""),
              latencyMs: typeof d.latencyMs === "number" ? d.latencyMs
                : typeof d.latency_ms === "number" ? d.latency_ms : m.latencyMs,
              usage: d.usage ? d.usage as ChatMessage["usage"] : m.usage,
            }));
          } else if (ev.event === "error") {
            const code = String(d.code ?? "ERROR");
            const msg = String(d.message ?? i18n.unavailable);
            const friendly = code === "MODEL_NOT_CONFIGURED" ? i18n.notConfigured
              : code === "CHAT_UNAVAILABLE" ? `${i18n.unavailable} (${msg})`
                : `${code}: ${msg}`;
            patch(answerId, (m) => ({ ...m, streaming: false, error: friendly }));
          }
        }
        patch(answerId, (m) => (m.streaming ? { ...m, streaming: false } : m));
      }
    } catch (e) {
      const aborted = controller.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      patch(answerId, (m) => ({
        ...m, streaming: false,
        error: aborted ? i18n.stopped : `${String((e as Error).message ?? e)}`,
      }));
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  const onFeedback = async (msg: ChatMessage, vote: "up" | "down") => {
    if (!msg.traceId) return;
    try {
      await sendFeedback({ traceId: msg.traceId, messageId: msg.id, vote }, auth);
      patch(msg.id, (m) => ({ ...m, feedback: vote }));
    } catch (e) { alert(String((e as Error).message ?? e)); }
  };

  const share = async () => {
    const link = `${window.location.origin}/a/${appSlug}?session=${encodeURIComponent(sessionId.current)}`;
    try { await navigator.clipboard.writeText(link); }
    catch { window.prompt(i18n.share, link); }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const submitAccess = async () => {
    setAuthError(null);
    if (mode === "token") {
      const val = tokenInput.trim();
      if (!val) return;
      if (profile?.access?.token && profile.access.token !== val) {
        setAuthError("访问口令不正确");
        return;
      }
      runtimeAuth.setAccessToken(appSlug, val);
    } else if (mode === "member") {
      try { await loginMember(username.trim(), password); }
      catch (e) { setAuthError(String((e as Error).message ?? e)); return; }
    }
    setAuthVersion((v) => v + 1);
  };

  if (!appSlug) {
    return <div className="center-state"><h2>未指定应用</h2><p>请通过 /a/{'{appSlug}'} 或 ?app={'{appSlug}'} 访问具体应用。</p></div>;
  }
  if (loadError) {
    return <div className="center-state"><h2>应用加载失败</h2><p>{loadError}</p><small>appSlug={appSlug}</small></div>;
  }
  if (!profile) return <div className="center-state">正在加载应用配置…</div>;
  if (needsGate) {
    return (
      <div className="center-state">
        <div className="gate-box">
          <h2>{mode === "sso" ? "SSO" : mode === "token" ? i18n.tokenRequired : i18n.memberLogin}</h2>
          {mode === "sso" ? <p>{i18n.ssoUnconfigured}</p> : mode === "token" ? (
            <>
              <p>{profile.brand.title} · {i18n.tokenRequired}</p>
              <input type="password" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)}
                placeholder={i18n.tokenPlaceholder} onKeyDown={(e) => { if (e.key === "Enter") void submitAccess(); }} />
              <button onClick={() => void submitAccess()}>{i18n.enter}</button>
            </>
          ) : (
            <>
              <p>{profile.brand.title} · {i18n.memberLogin}</p>
              <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder={i18n.username} />
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
                placeholder={i18n.password} onKeyDown={(e) => { if (e.key === "Enter") void submitAccess(); }} />
              <button onClick={() => void submitAccess()}>{i18n.enter}</button>
              {runtimeAuth.jwt && <button className="link-btn" onClick={() => { runtimeAuth.clearJwt(); setAuthVersion((v) => v + 1); }}>
                切换账号
              </button>}
            </>
          )}
          {authError && <p className="gate-error">{authError}</p>}
        </div>
      </div>
    );
  }

  const brand = profile.brand;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const citations = (lastAssistant?.blocks ?? []).map(toCitation).filter((c): c is CitationBlock => c !== null);

  /** 正文中的 [n] / 【n】 角标渲染为可点击按钮，支持与右侧引用面板双向高亮。 */
  const renderAnswer = (msg: ChatMessage) => {
    const parts = msg.text.split(CITE_RE);
    return parts.map((part, i) => {
      const m = part.match(/^\[(\d+(?:\s*,\s*\d+)*)\]$|^【(\d+(?:\s*,\s*\d+)*)】$/);
      if (!m) return <span key={i}>{part}</span>;
      const nums = (m[1] ?? m[2]).split(",").map((s) => s.trim()).filter(Boolean);
      return nums.map((n) => (
        <button key={`${i}-${n}`} type="button"
          id={`inline-cite-${msg.id}-${n}`}
          data-cite={n}
          className={`inline-cite${activeCite === n ? " cite-active" : ""}`}
          onClick={() => focusCite(n)}
          title={i18n.citations}>{citeLabel(n, { citationStyle })}</button>
      ));
    });
  };

  return (
    <div className="app-shell" style={{ ["--brand" as string]: brand.primaryColor }}>
      <header className="app-header">
        {brand.logoUrl ? <img src={brand.logoUrl} alt="logo" className="logo" /> : <span className="logo-badge">{(brand.title || profile.name).slice(0, 1)}</span>}
        <div>
          <h1>{brand.title}</h1>
          <small>v{profile.profileVersion} · {profile.status} · mode={mode} · {profile.kbIds.join(", ")}</small>
        </div>
        <div className="header-actions">
          <button className="link-btn" onClick={share}>{copied ? i18n.copied : i18n.share}</button>
          {mode === "member" && <button className="link-btn" onClick={() => { runtimeAuth.clearJwt(); setAuthVersion((v) => v + 1); }}>退出</button>}
          {multiTurn && <button className="link-btn" onClick={() => setShowSessions((s) => !s)}>{i18n.sessions}</button>}
          <button className="link-btn primary" onClick={newSession}>{i18n.newSession}</button>
        </div>
      </header>

      <div className="app-body">
        {multiTurn && showSessions && (
          <aside className="session-sidebar">
            <div className="side-title">{i18n.sessions}</div>
            {sessions.length === 0 ? <div className="side-empty">{i18n.newSession}</div> :
              sessions.map((s) => (
                <button key={s.sessionId}
                  className={`session-item${s.sessionId === sessionId.current ? " active" : ""}`}
                  onClick={() => void switchSession(s.sessionId)}>
                  <span>{s.title || s.sessionId}</span>
                  <small>{s.updatedAt ?? ""}</small>
                </button>
              ))}
          </aside>
        )}

        <main className="chat-main">
          {messages.length === 0 ? (
            <div className="welcome">
              <h2>{brand.welcome}</h2>
              <p className="empty-hint">{profile.interaction.emptyHint ?? i18n.emptyHint}</p>
              <div className="suggestions">
                {(brand.suggestedQuestions ?? []).map((q) => (
                  <button key={q} onClick={() => void ask(q)} disabled={busy}>{q}</button>
                ))}
              </div>
            </div>
          ) : (
            <div className="message-list">
              {messages.map((m) => (
                <div key={m.id} className={`msg msg-${m.role}`}>
                  <div className="msg-head">
                    {m.role === "user" ? "我" : brand.title}
                    {m.traceId && <small> · {i18n.trace} {m.traceId}</small>}
                  </div>
                  <div className="msg-body">
                    {m.text ? renderAnswer(m) : (m.streaming ? i18n.thinking : "")}
                    {m.streaming && <span className="cursor" />}
                  </div>
                  {(m.refused || m.refusal) && (
                    <div className={`refuse-guide ${m.refusal?.mode ?? "hard"}`}>
                      <strong>{m.refusal?.mode === "soft" ? i18n.refuseSoft : i18n.refuseHard}</strong>
                      {m.refusal?.message && <div>{m.refusal.message}</div>}
                      {m.refusal?.candidates?.length ? (
                        <ul>{m.refusal.candidates.map((c, i) => <li key={i}>{c.title ?? c.text}</li>)}</ul>
                      ) : null}
                      <div className="rephrase">
                        <span>{i18n.suggestions}：</span>
                        <ul>{(m.refusal?.suggestions?.length ? m.refusal.suggestions : i18n.defaultSuggestions)
                          .map((s, i) => <li key={i}>{s}</li>)}</ul>
                      </div>
                    </div>
                  )}
                  {m.error && <div className="error-box">{m.error}</div>}
                  {m.blocks && <EvidenceBlocks blocks={m.blocks} enabled={enabledWidgets}
                    ctx={{ citationStyle, language: profile.interaction.language }}
                    activeCite={activeCite} onCiteClick={(n) => focusCite(n)} />}
                  {!m.streaming && m.role === "assistant" && !m.error && (
                    <div className="msg-foot">
                      {m.latencyMs !== undefined && <small>{m.latencyMs} ms</small>}
                      {m.usage && <small>tokens {m.usage.prompt_tokens ?? 0}/{m.usage.completion_tokens ?? 0}</small>}
                      <button className={m.feedback === "up" ? "active" : ""} onClick={() => void onFeedback(m, "up")}>👍</button>
                      <button className={m.feedback === "down" ? "active" : ""} onClick={() => void onFeedback(m, "down")}>👎</button>
                    </div>
                  )}
                </div>
              ))}
              <div ref={bottomRef} />
            </div>
          )}
        </main>

        <aside className="citation-panel">
          <div className="side-title">{i18n.citations}{citations.length ? ` (${citations.length})` : ""}</div>
          {citations.length === 0 ? <div className="side-empty">{i18n.noCitations}</div> :
            citations.map((c) => (
              <div key={c.idx} id={`cite-${c.idx}`} data-cite={String(c.idx)}
                className={`cite-card${activeCite === String(c.idx) ? " cite-active" : ""}`}
                onClick={() => focusCite(String(c.idx), true)}>
                <div className="cite-card-head">
                  <span className="cite-chip">{citeLabel(c.idx, { citationStyle })}</span>
                  <strong>{c.title}</strong>
                </div>
                {c.headingPath?.length ? <div className="cite-card-meta">{c.headingPath.join(" / ")}</div> : null}
                {c.versionTag && <div className="cite-card-meta">版本 {c.versionTag}</div>}
                <div className="cite-card-text">{c.text}</div>
              </div>
            ))}
        </aside>
      </div>

      <footer className="app-footer">
        <form onSubmit={(e) => { e.preventDefault(); void ask(input); }}>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void ask(input); } }}
            placeholder={profile.interaction.emptyHint ?? i18n.emptyHint}
            rows={2}
          />
          <div className="footer-bar">
            <small><strong>{i18n.disclaimer}：</strong>{brand.disclaimer}</small>
            <div>
              {busy && <button type="button" className="stop-btn" onClick={() => abortRef.current?.abort()}>{i18n.stop}</button>}
              <button type="submit" disabled={busy || !input.trim()}>{i18n.send}</button>
            </div>
          </div>
        </form>
      </footer>
    </div>
  );
}
