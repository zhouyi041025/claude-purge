import fs from 'node:fs';
import path from 'node:path';
import { logsDir } from './paths.js';
import { ensureDir, nowIso, truncate } from './util.js';

const SECRET_KEY = /(token|password|passwd|secret|authorization|cookie|api[_-]?key|private[_-]?key|credential)/i;
const INLINE_SECRET = /\b(password|passwd|pwd|token|secret|authorization|cookie|api[_-]?key|private[_-]?key|credential)\b(\s*[=:]\s*)([^\s,;]+)/gi;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+\/-]+=*/gi;
function redactString(value) {
  const scrubbed = value.replace(INLINE_SECRET, '$1$2[redacted]').replace(BEARER, '$1 [redacted]');
  return scrubbed.length > 1200 ? scrubbed.slice(0, 1200) + `…(+${scrubbed.length - 1200})` : scrubbed;
}
export function redact(value, depth = 0) {
  if (depth > 5) return '[depth-limit]';
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 40).map(v => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {}; let n = 0;
    for (const [k, v] of Object.entries(value)) {
      if (n++ >= 60) { out.__truncated = true; break; }
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 200);
}

export function audit(event, data = {}, env = process.env) {
  try {
    const dir = ensureDir(logsDir(env));
    const day = new Date().toISOString().slice(0, 10);
    const rec = { ts: nowIso(), event, pid: process.pid, ...redact(data) };
    fs.appendFileSync(path.join(dir, `audit-${day}.jsonl`), JSON.stringify(rec) + '\n', 'utf8');
    return rec;
  } catch { return null; }
}

export function readAudit({ limit = 100, event = null, sessionId = null } = {}, env = process.env) {
  const dir = logsDir(env); if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-7);
  const out = [];
  for (const f of files.reverse()) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').trim().split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const rec = JSON.parse(line); if (event && rec.event !== event) continue; if (sessionId && rec.sessionId !== sessionId) continue;
        out.push(rec); if (out.length >= Math.max(1, Math.min(2000, Number(limit) || 100))) return out.reverse();
      } catch { /* skip torn tail */ }
    }
  }
  return out.reverse();
}

export function auditStats(env = process.env) {
  const dir = logsDir(env); if (!fs.existsSync(dir)) return { files: 0, bytes: 0, entries: 0 };
  let bytes = 0, entries = 0, files = 0;
  for (const f of fs.readdirSync(dir).filter(x => x.startsWith('audit-'))) { const p = path.join(dir, f); bytes += fs.statSync(p).size; entries += fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).length; files++; }
  return { files, bytes, entries };
}

export function clearAudit({ confirm = false } = {}, env = process.env) {
  if (!confirm) throw new Error('清空审计日志需要 confirm=true');
  const dir = logsDir(env); let removed = 0;
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (f.startsWith('audit-')) { fs.rmSync(path.join(dir, f), { force: true }); removed++; }
  return { ok: true, filesRemoved: removed };
}
