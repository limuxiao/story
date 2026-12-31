import React, { useMemo } from "react";
import { Alert, Input, Typography } from "antd";
import { ApiError, errorMessage, num, pretty } from "./api";

export const ErrorBanner: React.FC<{ error: unknown; title?: string }> = ({ error, title }) => {
  if (!error) return null;
  const isAuth = error instanceof ApiError && (error.code === "AUTH_REQUIRED" || error.code === "AUTH_FORBIDDEN");
  return <Alert type="error" showIcon style={{ marginBottom: 12 }}
    message={title ?? (isAuth ? "权限不足" : "请求失败")}
    description={errorMessage(error)} />;
};

/** JSON 文本编辑器：实时 try/catch 校验，禁止提交非法 JSON（仅作高级模式兜底）。 */
export const JsonEditor: React.FC<{
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
  onValid?: (parsed: unknown) => void;
}> = ({ value, onChange, rows = 10, placeholder, onValid }) => {
  const state = useMemo(() => {
    try {
      const parsed: unknown = JSON.parse(value);
      onValid?.(parsed);
      return { ok: true as const, parsed, error: "" };
    } catch (e) {
      return { ok: false as const, parsed: null, error: (e as Error).message };
    }
  }, [value]);
  return (
    <div>
      <Input.TextArea rows={rows} value={value} onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder} status={state.ok ? undefined : "error"} className="kh-mono" />
      {!state.ok && <Typography.Text type="danger" style={{ fontSize: 12 }}>
        JSON 格式错误：{state.error}
      </Typography.Text>}
    </div>
  );
};

export interface CurvePoint { label: string; value: number }
export interface ChartSeries { name: string; points: CurvePoint[]; color?: string }

const PALETTE = ["#38bdf8", "#34d399", "#fbbf24", "#f472b6", "#a78bfa", "#fb7185"];

/** 轻量 SVG 折线 / 面积图（支持多序列），不引入重型图表库。 */
export const LineChart: React.FC<{
  points?: CurvePoint[];
  series?: ChartSeries[];
  title?: string;
  unit?: string;
  dark?: boolean;
  height?: number;
}> = ({ points, series, title, unit = "", dark = false, height = 200 }) => {
  const lines: ChartSeries[] = useMemo(() => {
    if (series?.length) return series.filter((s) => s.points.length > 0);
    if (points?.length) return [{ name: title ?? "", points, color: PALETTE[0] }];
    return [];
  }, [points, series, title]);
  if (!lines.length) return <div className={dark ? "kh-empty-dark" : ""}>暂无趋势数据</div>;

  const w = 640, h = height, padL = 38, padR = 14, padT = 16, padB = 28;
  const all = lines.flatMap((s) => s.points.map((p) => p.value));
  const min = Math.min(...all, 0);
  const max = Math.max(...all, 1);
  const span = max - min || 1;
  const count = Math.max(...lines.map((s) => s.points.length));
  const x = (i: number) => padL + (i * (w - padL - padR)) / Math.max(1, count - 1);
  const y = (v: number) => h - padB - ((v - min) / span) * (h - padT - padB);
  const grid = dark ? "#24344d" : "#e5e7eb";
  const axis = dark ? "#64748b" : "#6b7280";

  return (
    <div>
      {title && !dark && <Typography.Text strong>{title}</Typography.Text>}
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", display: "block" }}>
        {[0, 0.25, 0.5, 0.75, 1].map((r) => (
          <g key={r}>
            <line x1={padL} y1={y(min + span * r)} x2={w - padR} y2={y(min + span * r)}
              stroke={grid} strokeDasharray={r === 0 ? undefined : "3 4"} />
            <text x={padL - 6} y={y(min + span * r) + 3} fontSize="10" fill={axis} textAnchor="end">
              {Math.round(min + span * r)}
            </text>
          </g>
        ))}
        {lines.map((s, si) => {
          const color = s.color ?? PALETTE[si % PALETTE.length];
          const path = s.points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
          const area = `${path} L${x(s.points.length - 1).toFixed(1)},${h - padB} L${x(0).toFixed(1)},${h - padB} Z`;
          return (
            <g key={s.name}>
              {lines.length === 1 && <path d={area} fill={color} opacity={dark ? 0.13 : 0.09} />}
              <path d={path} fill="none" stroke={color} strokeWidth={dark ? 2.4 : 2} strokeLinejoin="round" />
              {s.points.map((p, i) => (
                <g key={`${p.label}-${i}`}>
                  <circle cx={x(i)} cy={y(p.value)} r={dark ? 3.2 : 2.8} fill={color} />
                  <title>{`${s.name ? s.name + " · " : ""}${p.label}: ${p.value}${unit}`}</title>
                </g>
              ))}
            </g>
          );
        })}
        <text x={padL} y={h - 8} fontSize="10" fill={axis}>{lines[0].points[0].label}</text>
        <text x={w - padR} y={h - 8} fontSize="10" fill={axis} textAnchor="end">
          {lines[0].points[lines[0].points.length - 1].label}
        </text>
      </svg>
      {lines.length > 1 && (
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", marginTop: 6 }}>
          {lines.map((s, si) => (
            <span key={s.name} style={{ fontSize: 11, color: dark ? "#94a3b8" : "#4b5563", display: "inline-flex", alignItems: "center", gap: 5 }}>
              <i style={{ width: 8, height: 8, borderRadius: 2, background: s.color ?? PALETTE[si % PALETTE.length], display: "inline-block" }} />
              {s.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

/** 柱状图：用于资源构成 / 分布对比。 */
export const BarChart: React.FC<{ points: CurvePoint[]; dark?: boolean; unit?: string }> = ({ points, dark = false, unit = "" }) => {
  if (!points.length) return <div className={dark ? "kh-empty-dark" : ""}>暂无数据</div>;
  const w = 640, h = 200, padL = 32, padR = 10, padT = 16, padB = 38;
  const max = Math.max(...points.map((p) => p.value), 1);
  const slot = (w - padL - padR) / points.length;
  const bw = Math.min(46, slot * 0.56);
  const grid = dark ? "#24344d" : "#e5e7eb";
  const axis = dark ? "#94a3b8" : "#6b7280";
  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", display: "block" }}>
      {[0, 0.5, 1].map((r) => (
        <line key={r} x1={padL} y1={h - padB - r * (h - padT - padB)} x2={w - padR}
          y2={h - padB - r * (h - padT - padB)} stroke={grid} strokeDasharray={r === 0 ? undefined : "3 4"} />
      ))}
      {points.map((p, i) => {
        const bh = (p.value / max) * (h - padT - padB);
        const cx = padL + slot * i + slot / 2;
        const color = PALETTE[i % PALETTE.length];
        return (
          <g key={`${p.label}-${i}`}>
            <rect x={cx - bw / 2} y={h - padB - bh} width={bw} height={Math.max(2, bh)} rx={4} fill={color} opacity={dark ? 0.9 : 0.85} />
            <text x={cx} y={h - padB - bh - 5} fontSize="11" fill={axis} textAnchor="middle">{p.value}{unit}</text>
            <text x={cx} y={h - 14} fontSize="10" fill={axis} textAnchor="middle">{p.label.length > 8 ? p.label.slice(0, 8) : p.label}</text>
            <title>{`${p.label}: ${p.value}${unit}`}</title>
          </g>
        );
      })}
    </svg>
  );
};

/** 环形图：用于 Gate 通过率 / 拒答占比等二元或多元占比。 */
export const DonutChart: React.FC<{
  segments: { label: string; value: number; color?: string }[];
  centerLabel?: string;
  centerValue?: string;
  dark?: boolean;
}> = ({ segments, centerLabel, centerValue, dark = false }) => {
  const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
  const r = 62, c = 2 * Math.PI * r, cx = 90, cy = 90;
  let offset = 0;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
      <svg viewBox="0 0 180 180" style={{ width: 168, height: 168, flexShrink: 0 }}>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke={dark ? "#1e293b" : "#eef2f7"} strokeWidth="18" />
        {total > 0 && segments.map((s, i) => {
          const len = (Math.max(0, s.value) / total) * c;
          const el = <circle key={s.label} cx={cx} cy={cy} r={r} fill="none"
            stroke={s.color ?? PALETTE[i % PALETTE.length]} strokeWidth="18"
            strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-offset}
            transform="rotate(-90 90 90)" />;
          offset += len;
          return el;
        })}
        <text x={cx} y={cy - 2} fontSize="22" fontWeight="700" fill={dark ? "#f1f5f9" : "#1f2937"} textAnchor="middle">
          {centerValue ?? total}
        </text>
        {centerLabel && <text x={cx} y={cy + 18} fontSize="11" fill={dark ? "#94a3b8" : "#6b7280"} textAnchor="middle">{centerLabel}</text>}
      </svg>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: "1 1 120px" }}>
        {segments.map((s, i) => (
          <div key={s.label} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, color: dark ? "#cbd5e1" : "#374151" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <i style={{ width: 9, height: 9, borderRadius: 3, background: s.color ?? PALETTE[i % PALETTE.length], display: "inline-block" }} />
              {s.label}
            </span>
            <strong>{s.value}</strong>
          </div>
        ))}
      </div>
    </div>
  );
};

/** 半圆仪表盘：用于覆盖率 / 预算使用率。 */
export const GaugeChart: React.FC<{ value: number; label?: string; dark?: boolean }> = ({ value, label, dark = false }) => {
  const pct = Math.max(0, Math.min(1, value));
  const r = 66, cx = 90, cy = 92, arc = Math.PI * r;
  const color = pct >= 0.85 ? "#34d399" : pct >= 0.6 ? "#38bdf8" : "#fbbf24";
  return (
    <svg viewBox="0 0 180 112" style={{ width: "100%", maxWidth: 180, display: "block", margin: "0 auto" }}>
      <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`} fill="none"
        stroke={dark ? "#1e293b" : "#eef2f7"} strokeWidth="14" strokeLinecap="round" />
      <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`} fill="none"
        stroke={color} strokeWidth="14" strokeLinecap="round" strokeDasharray={`${arc * pct} ${arc}`} />
      <text x={cx} y={cy - 10} fontSize="24" fontWeight="700" fill={dark ? "#f1f5f9" : "#1f2937"} textAnchor="middle">
        {(pct * 100).toFixed(1)}%
      </text>
      {label && <text x={cx} y={cy + 18} fontSize="11" fill={dark ? "#94a3b8" : "#6b7280"} textAnchor="middle">{label}</text>}
    </svg>
  );
};

/** 迷你趋势线：用于 KPI 卡片右下角点缀。 */
export const Sparkline: React.FC<{ values: number[]; color?: string }> = ({ values, color = "#38bdf8" }) => {
  if (values.length < 2) return null;
  const w = 100, h = 28, min = Math.min(...values), max = Math.max(...values), span = max - min || 1;
  const path = values.map((v, i) => `${i === 0 ? "M" : "L"}${(i * w / (values.length - 1)).toFixed(1)},${(h - 3 - ((v - min) / span) * (h - 6)).toFixed(1)}`).join(" ");
  return <svg viewBox={`0 0 ${w} ${h}`} style={{ width: 100, height: 28 }}><path d={path} fill="none" stroke={color} strokeWidth="2" /></svg>;
};

/** 将后端返回的覆盖率 / 趋势数据归一化为折线图坐标点。 */
export function toCurve(raw: unknown, valueKeys = ["coverage", "coverageRate", "coverage_rate", "value", "rate", "count", "calls"]): CurvePoint[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? ((raw as Record<string, unknown>).items ?? (raw as Record<string, unknown>).curve ??
        (raw as Record<string, unknown>).points ?? (raw as Record<string, unknown>).trend ?? []) as unknown[]
      : [];
  return arr.map((item, i): CurvePoint | null => {
    if (typeof item === "number") return { label: `#${i + 1}`, value: item };
    if (!item || typeof item !== "object") return null;
    const r = item as Record<string, unknown>;
    let v: unknown;
    for (const k of valueKeys) if (r[k] !== undefined) { v = r[k]; break; }
    if (v === undefined) v = num(r.value ?? r.coverage ?? r.coverage_rate ?? r.count ?? 0);
    const label = String(r.date ?? r.ts ?? r.label ?? r.period ?? r.index_version ?? `#${i + 1}`);
    return { label, value: num(v) };
  }).filter((p): p is CurvePoint => p !== null);
}

export function cell(v: unknown): string {
  return pretty(v);
}
