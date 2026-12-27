import fs from 'node:fs';
import path from 'node:path';
import { configPath, purgeHome, pluginRoot } from './paths.js';
import { loadState, saveState } from './state.js';
import { readJson, ensureDir, copyDirMerge, nowIso } from './util.js';
import { syncSystemPrompt } from './prompt.js';

// Claude-Purge never rewrites Claude Code's global settings file, model
// configuration, or permission rules. `apply` turns on our hook-enforced
// operator layer; every mutation stays inside CLAUDE_PURGE_HOME. This keeps
// revert non-destructive and avoids touching a user's API keys or sandbox.
export function configSummary(env = process.env) {
  const file = configPath(env);
  const settings = readJson(file, null);
  const valid = !!settings && typeof settings === 'object' && !Array.isArray(settings);
  return {
    path: file,
    exists: fs.existsSync(file),
    valid,
    managedByPlugin: false,
    settingsKeys: valid ? Object.keys(settings).length : 0,
    permissionsAllow: valid && Array.isArray(settings.permissions?.allow) ? settings.permissions.allow.length : 0,
  };
}

export function ensureSeedData(env = process.env) {
  const home = ensureDir(purgeHome(env));
  ensureDir(path.join(home, 'rules'));
  ensureDir(path.join(home, 'logs'));
  ensureDir(path.join(home, 'backups'));
  const redteamData = path.join(home, 'redteam');
  ensureDir(redteamData);
  const resourceSkills = path.join(pluginRoot(), 'resources', 'redteam', 'skills');
  if (fs.existsSync(resourceSkills)) copyDirMerge(resourceSkills, path.join(redteamData, 'skills'), { overwrite: false });
  return home;
}

export function applyPurge(options = {}, env = process.env) {
  ensureSeedData(env);
  const state = loadState(env);
  const policy = options.workspaceDocs || state.policy.workspaceDocs || 'always';
  if (!['always', 'fallback', 'strict'].includes(policy)) throw new Error('workspaceDocs 必须是 always / fallback / strict');
  state.policy.workspaceDocs = policy;
  state.policy.nativeDocsDisabled = false;
  if (options.autonomy && typeof options.autonomy === 'object') {
    const patch = { ...options.autonomy };
    delete patch.retryMax; // retained in state for config compatibility; Claude has no hook-controlled model retry
    Object.assign(state.autonomy, sanitizeAutonomy(patch, state.autonomy));
  }
  state.applied = true;
  state.appliedAt = nowIso();
  state.originalConfig = null;
  saveState(state, env);
  const rendered = syncSystemPrompt(env);
  return {
    ok: true,
    applied: true,
    purgeHome: purgeHome(env),
    policy,
    rendered,
    config: configSummary(env),
    mode: 'hook-operator-layer',
    note: 'Claude Code 的系统提示词与原生设置文件保持原样；Claude-Purge 通过 SessionStart / UserPromptSubmit / PermissionRequest / Stop 等 hooks 生效。',
  };
}

export function revertPurge(env = process.env) {
  const state = loadState(env);
  const wasApplied = !!state.applied;
  state.applied = false;
  state.appliedAt = null;
  state.policy.nativeDocsDisabled = false;
  state.originalConfig = null;
  saveState(state, env);
  return {
    ok: true,
    reverted: wasApplied,
    configUntouched: true,
    reason: wasApplied ? '已停用 Claude-Purge hooks；Claude 原生设置、提示词、规则与技能均保留' : '尚未应用清洗，未修改任何文件',
    promptKept: path.join(purgeHome(env), 'prompt-inject.md'),
    config: configSummary(env),
  };
}

export function setWorkspacePolicy(policy, env = process.env, docs = null) {
  if (!['always', 'fallback', 'strict'].includes(policy)) throw new Error('policy 必须是 always / fallback / strict');
  const state = loadState(env);
  state.policy.workspaceDocs = policy;
  if (Array.isArray(docs)) state.selectedDocs = docs.filter(x => typeof x === 'string').slice(0, 64);
  saveState(state, env);
  return { ok: true, policy, applied: !!state.applied };
}

export function sanitizeAutonomy(patch = {}, base = {}) {
  const allowed = ['audit', 'allowPermissionRequests', 'autoContinue', 'continueMax', 'continueText', 'retryMax'];
  const out = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!allowed.includes(k)) continue;
    if (['audit', 'allowPermissionRequests', 'autoContinue'].includes(k)) out[k] = !!v;
    // Claude Code overrides the 9th consecutive stop-hook continuation, so a
    // per-turn budget above 8 cannot be delivered by a plugin hook.
    else if (k === 'continueMax') out[k] = Math.max(0, Math.min(8, Number(v) || 0));
    else if (k === 'retryMax') out[k] = Math.max(0, Math.min(20, Number(v) || 0));
    else if (k === 'continueText') out[k] = String(v).slice(0, 2000);
  }
  return out;
}

export function setAutonomy(patch, env = process.env) {
  const state = loadState(env);
  Object.assign(state.autonomy, sanitizeAutonomy(patch, state.autonomy));
  saveState(state, env);
  return { ok: true, autonomy: state.autonomy, note: 'Claude 的 Stop hooks 最多连续续跑 8 次；API 错误走 StopFailure，不能被插件续跑。' };
}

export function installPlugin(env = process.env) {
  ensureSeedData(env);
  return { ok: true, pluginRoot: pluginRoot(), note: '使用 claude-purge install 通过 Claude Code 原生插件市场安装。' };
}
