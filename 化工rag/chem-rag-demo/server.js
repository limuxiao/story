import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initStore, getState, addAudit, addTrace, resetStore } from './lib/store.js';
import { retrieve } from './lib/retrieve.js';
import { buildAnswer } from './lib/answer.js';
import { sleep } from './lib/util.js';
import {
  listSeries, listInstances, queryRows, getRow, rowHistory,
  listRelations, saveRelation, reviewRelation, previewRelation,
} from './lib/tables.js';

const PORT = Number(process.env.PORT || 4173);
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

initStore();

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  const file = path.join(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'forbidden' });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  try {
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, p);

    if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true, service: 'chem-rag-demo', time: new Date().toISOString() });

    if (req.method === 'GET' && p === '/api/bootstrap') {
      const s = getState();
      return send(res, 200, {
        meta: s.meta, schemaRegistry: s.schemaRegistry, series: listSeries(),
        relations: listRelations(), entities: s.entities,
        mode: process.env.LLM_BASE_URL && process.env.LLM_API_KEY ? 'llm+offline-fallback' : 'offline-extractive',
      });
    }

    if (req.method === 'POST' && p === '/api/chat') {
      const body = await readBody(req);
      const question = String(body.question || '').trim();
      if (!question) return send(res, 400, { error: 'question required' });
      const started = Date.now();
      const retrieval = retrieve(question, { topK: 6, skipStructured: false });
      const result = await buildAnswer(question, retrieval);
      addTrace(result.trace);
      addAudit({ action: 'chat', question, tags: retrieval.tags, citations: result.citations.map((c) => c.n), refused: result.refused });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      sse(res, 'meta', { trace_id: result.trace.trace_id, tags: retrieval.tags, citations: result.citations, model: result.trace.model, latency_ms: Date.now() - started });
      const text = result.answer;
      for (let i = 0; i < text.length; i += 6) {
        sse(res, 'delta', { text: text.slice(i, i + 6) });
        await sleep(12);
      }
      sse(res, 'done', { trace_id: result.trace.trace_id, refused: result.refused });
      return res.end();
    }

    if (req.method === 'GET' && p === '/api/series') return send(res, 200, listSeries());

    const instanceMatch = p.match(/^\/api\/series\/(\d+)\/instances$/);
    if (req.method === 'GET' && instanceMatch) {
      return send(res, 200, listInstances({
        seriesId: instanceMatch[1],
        from: url.searchParams.get('from') || undefined,
        to: url.searchParams.get('to') || undefined,
        version: url.searchParams.get('version') || 'current',
        asOf: url.searchParams.get('asOf') || undefined,
      }));
    }

    const rowMatch = p.match(/^\/api\/instances\/(\d+)\/rows$/);
    if (req.method === 'GET' && rowMatch) {
      return send(res, 200, queryRows({ seriesId: getState().instances.find((i) => String(i.instance_id) === rowMatch[1])?.series_id, limit: 400 }).rows.filter((r) => String(r.instance_id) === rowMatch[1]));
    }

    if (req.method === 'POST' && p === '/api/table/query') {
      const body = await readBody(req);
      return send(res, 200, queryRows(body));
    }

    const historyMatch = p.match(/^\/api\/rows\/(\d+)\/history$/);
    if (req.method === 'GET' && historyMatch) {
      const history = rowHistory(historyMatch[1]);
      return history ? send(res, 200, history) : send(res, 404, { error: 'row not found' });
    }

    if (req.method === 'GET' && p === '/api/relations') return send(res, 200, listRelations());
    if (req.method === 'POST' && p === '/api/relations') {
      const def = await readBody(req);
      const saved = saveRelation(def);
      addAudit({ action: 'relation.save', rel_def_id: saved.rel_def_id });
      return send(res, 200, saved);
    }
    const reviewMatch = p.match(/^\/api\/relations\/(\d+)\/review$/);
    if (req.method === 'POST' && reviewMatch) {
      const body = await readBody(req);
      const rel = reviewRelation(reviewMatch[1], body);
      return rel ? send(res, 200, rel) : send(res, 404, { error: 'relation not found' });
    }
    const previewMatch = p.match(/^\/api\/relations\/(\d+)\/preview$/);
    if (req.method === 'POST' && previewMatch) {
      const preview = previewRelation(previewMatch[1]);
      return preview ? send(res, 200, preview) : send(res, 404, { error: 'relation not found' });
    }

    if (req.method === 'GET' && p === '/api/traces') return send(res, 200, getState().traces.slice(0, 50));
    const traceMatch = p.match(/^\/api\/traces\/([\w-]+)$/);
    if (req.method === 'GET' && traceMatch) {
      const trace = getState().traces.find((t) => t.trace_id === traceMatch[1]);
      return trace ? send(res, 200, trace) : send(res, 404, { error: 'trace not found' });
    }
    if (req.method === 'GET' && p === '/api/audit') return send(res, 200, getState().audit.slice(0, 100));

    if (req.method === 'POST' && p === '/api/reset') {
      resetStore();
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: 'not found', path: p });
  } catch (error) {
    return send(res, 500, { error: error.message });
  }
});

server.listen(PORT, () => {
  console.log(`chem-rag demo running at http://localhost:${PORT}`);
  console.log(`mode: ${process.env.LLM_BASE_URL && process.env.LLM_API_KEY ? 'LLM + offline fallback' : 'offline extractive (no API key needed)'}`);
});
