import React from "react";
import { renderBlock, type WidgetContext } from "./registry";
import type { EvidenceBlock as Block } from "../types";

/**
 * 按注册表中的 type 分发渲染；所有字段经 esc() 转义后再注入，避免 XSS。
 * 未注册但已在 profile.widgets 启用的 type 不会被丢弃，统一降级为 citation 文本卡片。
 */
export const EvidenceBlocks: React.FC<{
  blocks: Block[];
  enabled: string[];
  ctx?: WidgetContext;
  activeCite?: string | number | null;
  onCiteClick?: (n: string) => void;
}> = ({ blocks, enabled, ctx, activeCite, onCiteClick }) => {
  const renderCtx: WidgetContext = { ...ctx, activeCite };
  const visible = blocks.filter((b) => enabled.includes(b.type) || b.type === "citation");
  if (!visible.length) return null;
  return (
    <div className="evidence-list">
      {visible.map((b, i) => (
        <div
          key={`${b.type}-${(b as { idx?: number }).idx ?? i}`}
          data-block-type={b.type}
          dangerouslySetInnerHTML={{ __html: renderBlock(b as unknown as import("./registry").EvidenceBlock, renderCtx) }}
          onClickCapture={(e) => {
            const target = e.target as HTMLElement;
            const cite = target.closest("[data-cite]")?.getAttribute("data-cite");
            if (cite) {
              onCiteClick?.(cite);
              document.getElementById(`cite-${cite}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
            }
          }}
        />
      ))}
    </div>
  );
};
