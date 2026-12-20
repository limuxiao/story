// 离线可用的确定性向量：字符 n-gram + 哈希词袋。
// 生产中替换为 BGE-large-zh-v1.5 / text-embedding-3-large，接口保持不变。
const DIM = 384;

export function tokenize(text) {
  const source = String(text || '').toLowerCase();
  const tokens = [];
  for (const m of source.matchAll(/[a-z0-9]+(?:\.[0-9]+)?/g)) tokens.push(m[0]);
  for (const seg of source.match(/[\u4e00-\u9fff]+/g) || []) {
    for (const ch of seg) tokens.push(ch);
    for (let i = 0; i < seg.length - 1; i += 1) tokens.push(seg.slice(i, i + 2));
    for (let i = 0; i < seg.length - 2; i += 1) tokens.push(seg.slice(i, i + 3));
  }
  return tokens;
}

function bucket(token) {
  let h = 2166136261;
  for (let i = 0; i < token.length; i += 1) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function embed(text) {
  const vector = new Array(DIM).fill(0);
  for (const token of tokenize(text)) {
    vector[bucket(token) % DIM] += 1;
  }
  let norm = 0;
  for (const v of vector) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vector.map((v) => Number((v / norm).toFixed(6)));
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot;
}
