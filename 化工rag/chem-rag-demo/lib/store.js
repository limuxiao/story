import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeed } from './seed.js';

const DATA_FILE = fileURLToPath(new URL('../data/store.json', import.meta.url));
let state = null;
let saveTimer = null;

export function initStore() {
  if (state) return state;
  if (fs.existsSync(DATA_FILE)) {
    state = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } else {
    state = buildSeed();
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(state));
  }
  return state;
}

export function getState() {
  return state || initStore();
}

export function save(immediate = false) {
  const s = getState();
  if (immediate) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(s));
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFileSync(DATA_FILE, JSON.stringify(s)), 250);
}

export function resetStore() {
  state = buildSeed();
  save(true);
  return state;
}

export function addAudit(entry) {
  const s = getState();
  s.audit.unshift({ audit_id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: new Date().toISOString(), ...entry });
  if (s.audit.length > 500) s.audit.length = 500;
  save();
}

export function addTrace(trace) {
  const s = getState();
  s.traces.unshift(trace);
  if (s.traces.length > 100) s.traces.length = 100;
  save();
}
