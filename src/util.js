import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }
export function nowIso() { return new Date().toISOString(); }
export function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
export function stamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }
export function randomId(prefix = 'id') { return `${prefix}_${crypto.randomBytes(5).toString('hex')}`; }
export function slash(p) { return p.replace(/\\/g, '/'); }
export function readText(file, fallback = null) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export function readJson(file, fallback) {
  const raw = readText(file);
  if (raw == null || raw.trim() === '') return structuredClone(fallback);
  try { return JSON.parse(raw); } catch { return structuredClone(fallback); }
}
export function atomicWrite(file, content, mode = 'utf8') {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, mode === 'buffer' ? undefined : mode);
  try { fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(file, { force: true }); fs.renameSync(tmp, file); } catch (e2) { fs.rmSync(tmp, { force: true }); throw e2; } }
}
export function writeTextAtomic(file, text) { atomicWrite(file, text); }
export function writeJsonAtomic(file, value) { atomicWrite(file, JSON.stringify(value, null, 2) + '\n'); }

export function backupFile(file, backupDir, label = path.basename(file)) {
  if (!fs.existsSync(file)) return null;
  ensureDir(backupDir);
  const target = path.join(backupDir, `${stamp()}-${label.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
  fs.copyFileSync(file, target);
  return target;
}

export function copyDirMerge(src, dst, options = {}) {
  const { overwrite = true, filter = null } = options;
  ensureDir(dst);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    if (filter && !filter(sp, entry)) continue;
    if (entry.isDirectory()) copyDirMerge(sp, dp, options);
    else if (entry.isFile()) {
      if (!overwrite && fs.existsSync(dp)) continue;
      ensureDir(path.dirname(dp)); fs.copyFileSync(sp, dp);
    }
  }
}

export function listFilesRecursive(root, { maxFiles = 5000, maxBytes = 100 * 1024 * 1024 } = {}) {
  const out = [];
  let bytes = 0;
  function walk(dir, depth = 0) {
    if (depth > 32) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p, depth + 1);
      else if (entry.isFile()) {
        const st = fs.statSync(p);
        bytes += st.size;
        if (out.length >= maxFiles || bytes > maxBytes) throw new Error(`目录超过导入上限（${maxFiles} 个文件 / ${Math.round(maxBytes / 1024 / 1024)}MB）`);
        out.push({ path: p, rel: path.relative(root, p), size: st.size });
      }
    }
  }
  walk(root); return out;
}

export function truncate(s, n = 1200) {
  const t = typeof s === 'string' ? s : JSON.stringify(s);
  return t.length > n ? t.slice(0, n) + `… (+${t.length - n})` : t;
}
export function stripBom(s) { return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s; }
export function isPidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
export function platformName() { return process.platform === 'win32' ? 'windows' : process.platform; }
export function safeJsonParse(text, fallback = null) { try { return JSON.parse(text); } catch { return fallback; } }
export function tail(text, n = 2000) { return text.length > n ? text.slice(-n) : text; }

export function backupTree(target, backupDir, label) {
  if (!fs.existsSync(target)) return null;
  ensureDir(backupDir);
  const dest = path.join(backupDir, `${stamp()}-${label}`);
  fs.cpSync(target, dest, { recursive: true });
  return dest;
}

function unquoteToml(raw) {
  const v = raw.trim();
  if (v.startsWith('"')) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  return v.replace(/\s+#.*$/, '');
}

export function parseRootConfig(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = unquoteToml(m[2]);
  }
  return out;
}

export function getTomlValue(text, tableName, key) {
  const lines = String(text || '').split(/\r?\n/);
  const head = new RegExp(`^\\s*\\[${tableName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*(?:#.*)?$`);
  const start = lines.findIndex(l => head.test(l));
  if (start < 0) return undefined;
  const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(.*?)\\s*$`);
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) break;
    const m = lines[i].match(re); if (m) return unquoteToml(m[1]);
  }
  return undefined;
}

function rootEndIndex(lines) {
  const i = lines.findIndex(l => /^\s*\[/.test(l));
  return i < 0 ? lines.length : i;
}

export function setRootKey(text, key, rawValue) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(text || '').split(/\r?\n/);
  const end = rootEndIndex(lines);
  const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  let found = false;
  for (let i = 0; i < end; i++) {
    if (!re.test(lines[i])) continue;
    if (!found) { lines[i] = `${key} = ${rawValue}`; found = true; } else { lines[i] = null; }
  }
  let out = lines.filter(x => x !== null);
  if (!found) {
    const e = rootEndIndex(out);
    if (e >= out.length) {
      while (out.length && out[out.length - 1].trim() === '') out.pop();
      out.push(`${key} = ${rawValue}`, '');
    } else {
      let pos = e;
      while (pos > 0 && out[pos - 1].trim() === '') pos--;
      out.splice(pos, 0, `${key} = ${rawValue}`);
    }
  }
  return out.join(eol).replace(/\s*$/, '\n');
}

export function removeRootKey(text, key) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(text || '').split(/\r?\n/);
  const end = rootEndIndex(lines);
  const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  const out = lines.filter((l, i) => !(i < end && re.test(l)));
  return out.join(eol).replace(/\s*$/, '\n');
}
