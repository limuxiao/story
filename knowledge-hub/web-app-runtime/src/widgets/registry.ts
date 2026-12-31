/**
 * 展示块注册表（web-widgets 插件点）。
 * 插件实现 render(block, ctx) → HTML 并声明 type；未注册 type 统一降级为 citation 文本卡片，
 * 新增领域专属展示块只需 registerWidget(type, renderer)，不改运行时本体（v2.0 第 06 章）。
 */
export type WidgetType = "citation" | "kv" | "table" | "relation";

export interface EvidenceBlock {
  type: WidgetType | string;
  [key: string]: unknown;
}

export interface WidgetContext {
  citationStyle?: "[n]" | "【n】" | string;
  language?: string;
  activeCite?: string | number | null;
  [key: string]: unknown;
}

export type WidgetRenderer = (block: EvidenceBlock, ctx: WidgetContext) => string;

const registry = new Map<string, WidgetRenderer>();

export function registerWidget(type: string, renderer: WidgetRenderer): void {
  registry.set(type, renderer);
}

export function registeredWidgetTypes(): string[] {
  return Array.from(registry.keys());
}

/** 未注册的 type 降级为 citation 文本卡片，保证前端永不崩。 */
export function renderBlock(block: EvidenceBlock, ctx: WidgetContext = {}): string {
  const renderer = registry.get(block.type) ?? registry.get("citation");
  if (!renderer) {
    return `<div class="evidence-fallback">${esc(block.text ?? block.content)}</div>`;
  }
  return renderer(block, ctx);
}

/** 插件点别名：render(block, ctx) */
export const render = renderBlock;

export function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function citeLabel(n: unknown, ctx: WidgetContext = {}): string {
  const safe = esc(n);
  return ctx.citationStyle === "【n】" ? `【${safe}】` : `[${safe}]`;
}

function sourceRefs(block: EvidenceBlock, ctx: WidgetContext): string {
  const idx = (block.sourceIdx ?? block.sourceIdxList ?? []) as number[] | string[] | undefined;
  if (!idx?.length) return "";
  return `<div class="block-src">来源角标：${idx.map((n) =>
    `<button type="button" class="cite-chip" data-cite="${esc(n)}">${citeLabel(n, ctx)}</button>`,
  ).join(" ")}</div>`;
}

registerWidget("citation", (b, ctx) => {
  const idx = b.idx;
  const heading = Array.isArray(b.headingPath) && b.headingPath.length
    ? `<div class="block-heading">${esc((b.headingPath as string[]).join(" / "))}</div>` : "";
  const meta = [b.versionTag ? `版本 ${esc(b.versionTag)}` : "", b.page ? `第 ${esc(b.page)} 页` : ""]
    .filter(Boolean).join(" · ");
  const active = ctx.activeCite != null && String(ctx.activeCite) === String(idx) ? " cite-active" : "";
  return `<div class="block block-citation${active}" data-block-idx="${esc(idx)}" id="cite-${esc(idx)}">
    <div class="block-title"><span class="cite-chip" data-cite="${esc(idx)}">${citeLabel(idx, ctx)}</span> ${esc(b.title)} ${meta ? `<small>${meta}</small>` : ""}</div>
    ${heading}
    <div class="block-text">${esc(b.text ?? b.content)}</div>
  </div>`;
});

registerWidget("kv", (b, ctx) => {
  const pairs = (b.pairs as { key: string; value: unknown; unit?: string }[] | undefined) ?? [];
  return `<div class="block block-kv">
    <div class="block-title">${esc(b.label)}</div>
    <dl class="kv-grid">${pairs.map((p) =>
      `<div><dt>${esc(p.key)}</dt><dd>${esc(p.value)}${p.unit ? ` <em>${esc(p.unit)}</em>` : ""}</dd></div>`
    ).join("")}</dl>
    ${sourceRefs(b, ctx)}
  </div>`;
});

registerWidget("table", (b, ctx) => {
  const columns = (b.columns as string[] | undefined) ?? [];
  const rows = (b.rows as Record<string, unknown>[] | undefined) ?? [];
  const derived = new Set((b.derivedColumns as string[] | undefined) ?? []);
  return `<div class="block block-table">
    <div class="block-title">${esc(b.seriesName)} <small>${esc(b.periodKey)}${b.validFrom ? ` · 生效 ${esc(b.validFrom)}` : ""}</small></div>
    <div class="table-scroll"><table><thead><tr>${columns.map((c) =>
      `<th>${esc(c)}${derived.has(c) ? " <em>计算列 · 非文档原文</em>" : ""}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${columns.map((c) => `<td>${esc(r[c])}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
    ${sourceRefs(b, ctx)}
  </div>`;
});

registerWidget("relation", (b, ctx) => {
  const center = (b.center ?? {}) as { type?: string; name?: string };
  const nodes = (b.nodes as Record<string, unknown>[] | undefined) ?? [];
  const edges = (b.edges as Record<string, unknown>[] | undefined) ?? [];
  return `<div class="block block-relation">
    <div class="block-title">关系图谱：${esc(center.name)} <small>${esc(center.type)}</small></div>
    <div class="relation-center">${esc(center.name)}</div>
    <ul class="relation-nodes">${nodes.map((n) => `<li>${esc(n.name ?? n.label ?? n.id)} <small>${esc(n.type ?? "")}</small></li>`).join("")}</ul>
    <div class="relation-edges">${edges.map((e) => `${esc(String(e.from ?? e.source ?? ""))} → ${esc(String(e.to ?? e.target ?? ""))} <small>${esc(e.relation ?? e.label ?? "")}</small>`).join("<br/>")}</div>
    ${sourceRefs(b, ctx)}
  </div>`;
});
