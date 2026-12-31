export interface AppProfile {
  appId: string;
  appSlug: string;
  name: string;
  status: "DRAFT" | "REVIEWING" | "PUBLISHED" | "DEPRECATED" | "ARCHIVED";
  profileVersion: number;
  kbIds: string[];
  brand: {
    primaryColor: string;
    logoUrl?: string;
    title: string;
    welcome: string;
    suggestedQuestions: string[];
    disclaimer: string;
  };
  interaction: {
    multiTurn: boolean;
    stream: boolean;
    citationStyle: "[n]" | "【n】";
    emptyHint?: string;
    language: string;
  };
  widgets: string[];
  access: { mode: string; token?: string; allowedAcl?: string[] };
}

export interface CitationBlock {
  type: "citation";
  idx: number;
  docId: string;
  title: string;
  headingPath?: string[];
  versionTag?: string;
  page?: number;
  charStart?: number;
  charEnd?: number;
  text: string;
  score: number;
}

export interface KvBlock {
  type: "kv";
  label: string;
  pairs: { key: string; value: unknown; unit?: string }[];
  sourceIdx: number[];
}

export interface TableBlock {
  type: "table";
  seriesName: string;
  periodKey: string;
  columns: string[];
  rows: Record<string, unknown>[];
  versionSeq?: number;
  validFrom?: string;
  asOf?: string;
  derivedColumns?: string[];
  sourceIdx: number[];
}

export interface RelationBlock {
  type: "relation";
  center: { type: string; name: string };
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
  sourceIdx: number[];
}

export type EvidenceBlock = CitationBlock | KvBlock | TableBlock | RelationBlock | { type: string; [key: string]: unknown };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  blocks?: EvidenceBlock[];
  traceId?: string;
  refused?: boolean;
  refusal?: {
    mode?: "hard" | "soft" | "pass";
    message?: string;
    suggestions?: string[];
    candidates?: { title?: string; text?: string; idx?: number }[];
  };
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  latencyMs?: number;
  error?: string;
  streaming?: boolean;
  feedback?: "up" | "down";
}
