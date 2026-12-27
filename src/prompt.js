import fs from 'node:fs';
import path from 'node:path';
import { defaultPromptFile, promptFile, systemPromptFile, rulesDir, backupsDir } from './paths.js';
import { loadState, saveState } from './state.js';
import { backupFile, readText, writeTextAtomic, sha256, ensureDir } from './util.js';

export const EMPTY_RULE = '__empty__';
const RULE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function validRuleId(id) { return typeof id === 'string' && RULE_ID.test(id); }
export function readDefaultPrompt(env = process.env) { return readText(defaultPromptFile(env), '') || ''; }
export function stripRuleFrontmatter(text) {
  const s = String(text ?? '');
  return s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').replace(/^\s+/, '');
}
function readCustomRule(id, env) {
  const p = path.join(rulesDir(env), `${id}.md`);
  if (!fs.existsSync(p)) throw new Error(`规则 ${id} 不存在，请重新激活规则或恢复 prompt`);
  return stripRuleFrontmatter(readText(p, ''));
}

export function resolveGlobalPrompt(env = process.env) {
  const state = loadState(env);
  if (state.activeRule === EMPTY_RULE) return '';
  if (state.activeRule === 'default') return readDefaultPrompt(env);
  if (state.activeRule) {
    return readCustomRule(state.activeRule, env);
  }
  const own = readText(promptFile(env));
  return own !== null ? own : readDefaultPrompt(env);
}

export function canonicalModelId(model) {
  return String(model ?? '').trim().toLowerCase();
}

// Claude can report the same model with different context-suffix casing across
// hook events (for example [1M] in settings and [1m] in hook input). Prefer an
// exact key, then a case-insensitive match, then the explicit '*' fallback.
export function findModelBinding(state, models) {
  const candidates = (Array.isArray(models) ? models : [models])
    .filter(model => typeof model === 'string' && model.trim()).map(model => model.trim());
  const bindings = state?.modelBindings || {};
  for (const model of candidates) {
    if (Object.hasOwn(bindings, model)) return { model, key: model, rule: bindings[model], match: 'exact' };
  }
  for (const model of candidates) {
    const wanted = canonicalModelId(model);
    const key = Object.keys(bindings).find(k => k !== '*' && canonicalModelId(k) === wanted);
    if (key !== undefined) return { model, key, rule: bindings[key], match: 'case-insensitive' };
  }
  if (candidates.length && Object.hasOwn(bindings, '*')) {
    return { model: candidates[0], key: '*', rule: bindings['*'], match: 'wildcard' };
  }
  return null;
}

function materializeRule(rule, env, globalPrompt = null) {
  if (!rule) return globalPrompt ?? resolveGlobalPrompt(env);
  if (rule === EMPTY_RULE) return '';
  if (rule === 'default') return readDefaultPrompt(env);
  if (rule === 'prompt') return readText(promptFile(env), readDefaultPrompt(env));
  return readCustomRule(rule, env);
}

export function resolvePromptForModels(models, env = process.env, { globalPrompt = null } = {}) {
  const state = loadState(env);
  const match = findModelBinding(state, models);
  if (!match) return globalPrompt ?? resolveGlobalPrompt(env);
  try { return materializeRule(match.rule, env, globalPrompt); }
  catch { throw new Error(`模型 ${match.key} 绑定的规则 ${match.rule} 不存在`); }
}

export function ruleForModel(model, env = process.env) {
  const state = loadState(env);
  return findModelBinding(state, model ? [model] : [])?.rule || state.activeRule || 'prompt';
}

export function resolvePromptForModel(model, env = process.env) {
  return resolvePromptForModels(model ? [model] : [], env);
}

export function syncSystemPrompt(env = process.env) {
  const body = resolveGlobalPrompt(env);
  writeTextAtomic(systemPromptFile(env), body);
  const state = loadState(env);
  state.renderedModel = null;
  state.renderedHash = sha256(body);
  saveState(state, env);
  return { path: systemPromptFile(env), chars: body.length, bytes: Buffer.byteLength(body), hash: state.renderedHash, activeRule: state.activeRule || 'prompt', nonEmpty: body.trim().length > 0 };
}

export function promptInfo(env = process.env) {
  const state = loadState(env);
  const body = resolveGlobalPrompt(env);
  const raw = readText(promptFile(env));
  return {
    activeRule: state.activeRule || 'prompt',
    effectiveSource: state.activeRule === EMPTY_RULE ? 'empty' : state.activeRule === 'default' ? 'builtin-default' : state.activeRule ? `rule:${state.activeRule}` : raw !== null ? 'prompt-editor' : 'builtin-default(seed)',
    chars: body.length, bytes: Buffer.byteLength(body), lines: body ? body.split(/\r?\n/).length : 0,
    hash: sha256(body), nonEmpty: body.trim().length > 0,
    hasOwnPrompt: raw !== null, promptPath: promptFile(env), systemPath: systemPromptFile(env),
    rendered: fs.existsSync(systemPromptFile(env)) ? { hash: sha256(readText(systemPromptFile(env), '')), matchesGlobal: sha256(readText(systemPromptFile(env), '')) === sha256(body) } : null,
    modelBindings: state.modelBindings,
  };
}

export function previewPrompt(content = null, env = process.env) {
  const text = content === null ? resolveGlobalPrompt(env) : String(content);
  return { chars: text.length, bytes: Buffer.byteLength(text), lines: text ? text.split(/\r?\n/).length : 0, hash: sha256(text), nonEmpty: text.trim().length > 0 };
}

export function saveOwnPrompt(content, env = process.env) {
  if (typeof content !== 'string') throw new Error('content 必须是字符串');
  if (Buffer.byteLength(content) > 2 * 1024 * 1024) throw new Error('注入提示词超过 2MB 上限');
  const old = backupFile(promptFile(env), backupsDir(env), 'prompt-inject.md');
  writeTextAtomic(promptFile(env), content);
  const state = loadState(env);
  state.activeRule = null;
  saveState(state, env);
  syncSystemPrompt(env);
  return { ok: true, backup: old, ...promptInfo(env) };
}

export function appendOwnPrompt(addition, env = process.env) {
  const current = resolveGlobalPrompt(env);
  if (current && loadState(env).activeRule) {
    // Materialize the active rule as own prompt before appending.
    writeTextAtomic(promptFile(env), current);
    const s = loadState(env); s.activeRule = null; saveState(s, env);
  }
  const base = readText(promptFile(env), '') || '';
  return saveOwnPrompt(base ? `${base.replace(/\s*$/, '')}\n\n${addition}` : addition, env);
}

export function resetOwnPrompt(env = process.env) {
  backupFile(promptFile(env), backupsDir(env), 'prompt-inject.md');
  const d = readDefaultPrompt(env);
  writeTextAtomic(promptFile(env), d);
  const s = loadState(env); s.activeRule = null; saveState(s, env);
  syncSystemPrompt(env);
  return { ok: true, resetTo: 'builtin-default', ...promptInfo(env) };
}

export function listRules(env = process.env) {
  const state = loadState(env);
  const out = [{ id: 'default', builtin: true, chars: readDefaultPrompt(env).length, description: '随插件交付的原始 DSH-Purge 提示词', active: (state.activeRule || 'prompt') === 'default' }];
  ensureDir(rulesDir(env));
  for (const f of fs.readdirSync(rulesDir(env)).filter(x => x.endsWith('.md')).sort()) {
    const id = f.slice(0, -3);
    if (!validRuleId(id)) continue;
    const content = readText(path.join(rulesDir(env), f), '');
    const first = stripRuleFrontmatter(content).split(/\r?\n/).find(x => x.trim()) || '';
    out.push({ id, builtin: false, chars: content.length, bytes: Buffer.byteLength(content), description: first.replace(/^#+\s*/, '').slice(0, 100), active: state.activeRule === id, updatedAt: fs.statSync(path.join(rulesDir(env), f)).mtime.toISOString() });
  }
  out.push({ id: EMPTY_RULE, builtin: true, chars: 0, description: '空操作提示词：可配合 workspaceDocs=fallback/strict 实现无注入策略', active: state.activeRule === EMPTY_RULE });
  return out;
}

export function getRule(id, env = process.env) {
  if (id === 'default') return { id, builtin: true, content: readDefaultPrompt(env) };
  if (id === 'prompt') return { id, builtin: false, content: readText(promptFile(env), readDefaultPrompt(env)) };
  if (id === EMPTY_RULE) return { id, builtin: true, content: '' };
  if (!validRuleId(id)) throw new Error('规则 ID 仅允许小写字母、数字、点、下划线、连字符，最长 64');
  const f = path.join(rulesDir(env), `${id}.md`);
  if (!fs.existsSync(f)) throw new Error(`规则 ${id} 不存在`);
  return { id, builtin: false, content: readText(f, ''), path: f, updatedAt: fs.statSync(f).mtime.toISOString() };
}

export function saveRule(id, content, { description, activate = false } = {}, env = process.env) {
  if (!validRuleId(id) || id === 'default' || id === 'empty') throw new Error('规则 ID 不合法或为保留名');
  if (typeof content !== 'string' || Buffer.byteLength(content) > 2 * 1024 * 1024) throw new Error('规则正文需为字符串且不超过 2MB');
  ensureDir(rulesDir(env));
  const f = path.join(rulesDir(env), `${id}.md`);
  const backup = backupFile(f, backupsDir(env), `rule-${id}.md`);
  let text = content;
  if (description && !/^---\r?\n/.test(content)) {
    const desc = String(description).replace(/[\r\n]/g, ' ').slice(0, 180);
    text = `---\nname: ${id}\ndescription: ${desc}\n---\n\n${content}`;
  }
  writeTextAtomic(f, text);
  if (activate) return { ...activateRule(id, env), backup };
  return { ok: true, id, path: f, chars: text.length, backup };
}

export function activateRule(id, env = process.env) {
  if (id === 'prompt') {
    const s = loadState(env); s.activeRule = null; saveState(s, env);
  } else {
    getRule(id, env);
    const s = loadState(env); s.activeRule = id; saveState(s, env);
  }
  return { ok: true, activeRule: id, ...syncSystemPrompt(env), ...promptInfo(env) };
}

export function deleteRule(id, env = process.env) {
  if (!validRuleId(id) || id === 'default') throw new Error('内置规则不可删除');
  const f = path.join(rulesDir(env), `${id}.md`);
  if (!fs.existsSync(f)) throw new Error(`规则 ${id} 不存在`);
  const state = loadState(env);
  const backup = backupFile(f, backupsDir(env), `rule-${id}.md`);
  fs.rmSync(f);
  if (state.activeRule === id) state.activeRule = null;
  for (const [k, v] of Object.entries(state.modelBindings)) if (v === id) delete state.modelBindings[k];
  saveState(state, env);
  syncSystemPrompt(env);
  return { ok: true, deleted: id, backup, activeRule: state.activeRule || 'prompt' };
}

export function bindModel(model, ruleId, env = process.env) {
  if (!model || typeof model !== 'string' || model.length > 128) throw new Error('model 不能为空且最长 128');
  const s = loadState(env);
  if (ruleId === null || ruleId === '' || ruleId === 'unbind') delete s.modelBindings[model];
  else { getRule(ruleId, env); s.modelBindings[model] = ruleId; }
  saveState(s, env);
  return { ok: true, model, rule: s.modelBindings[model] ?? null, modelBindings: s.modelBindings };
}

export function ruleDiff(id, content, env = process.env) {
  const before = id ? getRule(id, env).content : '';
  const after = String(content || '');
  const a = new Set(before.split(/\r?\n/)); const b = new Set(after.split(/\r?\n/));
  return { added: [...b].filter(x => !a.has(x)).length, removed: [...a].filter(x => !b.has(x)).length, charsBefore: before.length, charsAfter: after.length };
}
