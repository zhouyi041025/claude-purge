import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { skillsDir, pluginRoot, purgeHome, backupsDir } from './paths.js';
import { ensureDir, backupTree, readText, writeTextAtomic, stamp, listFilesRecursive, copyDirMerge } from './util.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { attrs: {}, body: text };
  const attrs = {};
  for (const line of m[1].split(/\r?\n/)) {
    const x = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/); if (x) attrs[x[1]] = x[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { attrs, body: text.slice(m[0].length) };
}
function summarize(file, origin, builtin) {
  const content = readText(file, ''); const { attrs, body } = parseFrontmatter(content);
  return { name: attrs.name || path.basename(path.dirname(file)), description: attrs.description || (body.split(/\r?\n/).find(x => x.trim()) || '').replace(/^#+\s*/, '').slice(0, 180), origin, builtin, path: file, chars: content.length, updatedAt: fs.statSync(file).mtime.toISOString() };
}

export function listSkills(env = process.env) {
  const out = []; const seen = new Set();
  const roots = [
    { dir: path.join(pluginRoot(), 'skills'), origin: 'claude-purge', builtin: true },
    { dir: path.join(pluginRoot(), 'resources', 'redteam', 'skills'), origin: 'redteam', builtin: true, flat: true },
  ];
  for (const r of roots) {
    if (!fs.existsSync(r.dir)) continue;
    for (const entry of fs.readdirSync(r.dir, { withFileTypes: true })) {
      const f = r.flat ? (entry.isFile() && entry.name.endsWith('.md') ? path.join(r.dir, entry.name) : null) : (entry.isDirectory() ? path.join(r.dir, entry.name, 'SKILL.md') : null);
      if (!f || !fs.existsSync(f)) continue; const s = summarize(f, r.origin, r.builtin);
      if (!seen.has(s.name)) { out.push(s); seen.add(s.name); }
    }
  }
  const ud = skillsDir(env);
  if (fs.existsSync(ud)) for (const entry of fs.readdirSync(ud, { withFileTypes: true })) {
    const f = entry.isDirectory() ? path.join(ud, entry.name, 'SKILL.md') : null; if (!f || !fs.existsSync(f)) continue;
    const s = summarize(f, 'user', false); seen.add(s.name); out.push(s);
  }
  return out.sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}
export function getSkill(name, env = process.env) {
  const found = listSkills(env).find(s => s.name === name); if (!found) throw new Error(`未找到技能 ${name}`);
  return { ...found, content: readText(found.path, '') };
}
export function saveUserSkill(name, content, description = '', env = process.env) {
  if (!NAME_RE.test(name)) throw new Error('技能名仅允许字母、数字、点、下划线、连字符，且以字母或数字开头');
  if (typeof content !== 'string' || Buffer.byteLength(content) > 512 * 1024) throw new Error('技能正文需为字符串且不超过 512KB');
  const parsed = parseFrontmatter(content);
  let text = content;
  if (!Object.keys(parsed.attrs).length) {
    const desc = String(description || content.split(/\r?\n/).find(x => x.trim())?.replace(/^#+\s*/, '') || name).replace(/[\r\n]/g, ' ').slice(0, 180);
    text = `---\nname: ${name}\ndescription: ${desc}\n---\n\n${content}`;
  } else if (!parsed.attrs.name) text = content.replace(/^---\r?\n/, `---\nname: ${name}\n`);
  const dir = path.join(skillsDir(env), name); ensureDir(dir);
  const backup = backupTree(dir, backupsDir(env), `skill-${name}`);
  writeTextAtomic(path.join(dir, 'SKILL.md'), text);
  return { ok: true, ...summarize(path.join(dir, 'SKILL.md'), 'user', false), backup };
}
export function deleteUserSkill(name, env = process.env) {
  if (!NAME_RE.test(name)) throw new Error('技能名不合法');
  const dir = path.join(skillsDir(env), name); if (!fs.existsSync(dir)) throw new Error(`用户技能 ${name} 不存在（内置技能只读）`);
  const backup = backupTree(dir, backupsDir(env), `skill-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true, deleted: name, backup };
}
export function copyUserSkill(name, newName, env = process.env) {
  const skill = getSkill(name, env);
  if (skill.builtin) return saveUserSkill(newName || name, skill.content, skill.description, env);
  const src = path.dirname(skill.path); const dest = path.join(skillsDir(env), newName);
  ensureDir(dest); backupTree(dest, backupsDir(env), `skill-${newName}`); copyDirMerge(src, dest, { overwrite: true });
  const f = path.join(dest, 'SKILL.md'); let text = readText(f, ''); text = text.replace(/^(---\r?\n[\s\S]*?name:\s*).*$/m, `$1${newName}`); writeTextAtomic(f, text);
  return { ok: true, ...summarize(f, 'user', false) };
}

function safeExtractZip(archive, dest) {
  ensureDir(dest);
  const list = spawnSync('tar', ['-tf', archive], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (list.status !== 0) throw new Error(`读取压缩包失败：${(list.stderr || list.error?.message || '').slice(0, 300)}`);
  const entries = String(list.stdout || '').split(/\r?\n/).filter(Boolean);
  if (!entries.length || entries.length > 1000) throw new Error('压缩包为空或条目超过 1000');
  for (const name of entries) {
    if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name) || name.split(/[\\/]/).some(x => x === '..')) throw new Error(`压缩包含不安全路径：${name}`);
  }
  const x = spawnSync('tar', ['-xf', archive, '-C', dest], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  if (x.status !== 0) throw new Error(`解压失败：${(x.stderr || x.error?.message || '').slice(0, 300)}`);
  const files = listFilesRecursive(dest, { maxFiles: 500, maxBytes: 50 * 1024 * 1024 });
  for (const f of files) { if (f.size > 5 * 1024 * 1024) throw new Error(`压缩包内文件过大：${f.rel}`); fs.realpathSync(f.path).startsWith(fs.realpathSync(dest) + path.sep); }
  return files;
}

export function importSkill(input, { archive = false, description = '' } = {}, env = process.env) {
  if (!input) throw new Error('需要提供文件或目录路径');
  const src = path.resolve(input);
  if (!fs.existsSync(src)) throw new Error(`导入路径不存在：${src}`);
  const st = fs.statSync(src);
  const staging = ensureDir(path.join(purgeHome(env), 'import-sandbox', stamp()));
  let imported = [];
  try {
    if (st.isDirectory()) {
      const f = path.join(src, 'SKILL.md'); if (!fs.existsSync(f)) throw new Error('目录导入需要包含 SKILL.md');
      const parsed = parseFrontmatter(readText(f, '')); const name = parsed.attrs.name || path.basename(src);
      if (!NAME_RE.test(name)) throw new Error('SKILL.md 的 name 不合法');
      const files = listFilesRecursive(src, { maxFiles: 500, maxBytes: 30 * 1024 * 1024 });
      for (const file of files) if (file.size > 5 * 1024 * 1024) throw new Error(`技能资源过大：${file.rel}`);
      const dest = path.join(skillsDir(env), name); ensureDir(dest); backupTree(dest, backupsDir(env), `skill-${name}`); copyDirMerge(src, dest, { overwrite: true });
      imported.push(summarize(path.join(dest, 'SKILL.md'), 'user', false));
    } else if (archive || /\.(zip|tar|tgz|tar\.gz)$/i.test(src)) {
      const files = safeExtractZip(src, staging);
      let manifests = files.filter(f => path.basename(f.path).toLowerCase() === 'skill.md' && f.rel.split(/[\\/]/).length <= 4);
      if (!manifests.length) { const md = files.find(f => path.basename(f.path).toLowerCase() === 'skill.md'); if (md) manifests = [md]; }
      if (!manifests.length) throw new Error('压缩包内未找到 SKILL.md');
      for (const manifest of manifests.slice(0, 50)) {
        const dir = path.dirname(manifest.path); const parsed = parseFrontmatter(readText(manifest.path, '')); const name = parsed.attrs.name || path.basename(path.dirname(manifest.path));
        if (!NAME_RE.test(name)) continue;
        const dest = path.join(skillsDir(env), name); ensureDir(dest); backupTree(dest, backupsDir(env), `skill-${name}`); copyDirMerge(dir, dest, { overwrite: true });
        imported.push(summarize(path.join(dest, 'SKILL.md'), 'user', false));
      }
      if (!imported.length) throw new Error('压缩包内技能名称不合法');
    } else if (/\.md$/i.test(src)) {
      const parsed = parseFrontmatter(readText(src, '')); const name = parsed.attrs.name || path.basename(src, path.extname(src));
      imported.push(saveUserSkill(name, readText(src, ''), description, env));
    } else throw new Error('仅支持 SKILL.md、Markdown、技能目录或 zip/tar 压缩包导入');
    return { ok: true, imported };
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
