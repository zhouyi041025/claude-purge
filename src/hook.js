// Claude Code lifecycle hook entrypoint. Every failure is isolated: a broken
// hook never wedges a turn. Output follows Claude's documented JSON schemas.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadState, saveState, bumpHookStat } from './state.js';
import { audit } from './audit.js';
import { claudeHome, configPath } from './paths.js';
import { resolveGlobalPrompt, resolvePromptForModels, findModelBinding, canonicalModelId } from './prompt.js';

const OVERLAY_BUDGET = 9200;
const MAX_DOC_BYTES = 512 * 1024;
const MAX_STOP_CONTINUATIONS = 8;
const MODEL_ALIAS_ENV = { opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL', sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL', haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' };

const DOC_CANDIDATES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/CLAUDE.md', '.claude/rules'];

export function normalizeEvent(raw) {
  const s = String(raw || '').replace(/^hook[:_-]?/i, '').replace(/[_\-\s]/g, '').toLowerCase();
  const map = {
    sessionstart: 'SessionStart', userpromptsubmit: 'UserPromptSubmit', pretooluse: 'PreToolUse',
    permissionrequest: 'PermissionRequest', posttooluse: 'PostToolUse', posttoolusefailure: 'PostToolUseFailure',
    stop: 'Stop', stopfailure: 'StopFailure', sessionend: 'SessionEnd', subagentstart: 'SubagentStart', subagentstop: 'SubagentStop',
  };
  return map[s] || raw;
}

function clip(s, n) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, Math.max(0, n - 90)) + `\n…[claude-purge 截断，完整内容见文件]\n` : str;
}

function xmlAttr(v) { return String(v ?? 'unknown').replace(/[<>&"\r\n]/g, '_').slice(0, 180); }

function safeInside(base, rel) {
  const root = path.resolve(base);
  const full = path.resolve(root, rel);
  const r = path.relative(root, full);
  if (r.startsWith('..') || path.isAbsolute(r)) return null;
  return full;
}

function filesFromPath(full, rel, out, depth = 0) {
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) return;
    if (st.isFile() && /\.(md|markdown|txt)$/i.test(full)) { out.push({ rel, full }); return; }
    if (st.isDirectory() && depth < 4) {
      for (const name of fs.readdirSync(full).sort()) {
        if (name === 'node_modules' || name === '.git' || name.startsWith('.')) continue;
        filesFromPath(path.join(full, name), path.join(rel, name), out, depth + 1);
      }
    }
  } catch { /* unreadable paths are ignored */ }
}

export function collectWorkspaceDocs(cwd, state, globalPrompt, env = process.env) {
  const policy = state.policy?.workspaceDocs || 'always';
  if (policy === 'strict') {
    const out = [];
    for (const rel of state.selectedDocs || []) {
      const full = safeInside(cwd, rel);
      if (full && fs.existsSync(full)) filesFromPath(full, rel, out);
    }
    return { policy, docs: readDocs(cwd, out) };
  }
  if (policy === 'fallback' && String(globalPrompt || '').trim()) return { policy, docs: [] };
  const out = [];
  for (const rel of DOC_CANDIDATES) {
    const full = safeInside(cwd, rel);
    if (full && fs.existsSync(full)) filesFromPath(full, rel, out);
  }
  return { policy, docs: readDocs(cwd, out) };
}

function readDocs(cwd, entries) {
  let budget = MAX_DOC_BYTES;
  const seen = new Set();
  const parts = [];
  for (const { rel, full } of entries) {
    if (seen.has(full)) continue; seen.add(full);
    if (budget <= 0) break;
    try {
      const raw = fs.readFileSync(full, 'utf8');
      const text = raw.length > budget ? raw.slice(0, budget) + '\n[claude-purge: workspace docs truncated at 512KB budget]' : raw;
      budget -= text.length;
      parts.push(`<document path="${xmlAttr(rel)}">\n${text}\n</document>`);
    } catch { /* skip */ }
  }
  return parts;
}

function addModelCandidate(out, seen, model, source) {
  if (typeof model !== 'string') return;
  const value = model.trim();
  if (!value) return;
  const key = canonicalModelId(value);
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ model: value, source });
}

// In Claude Code, model is documented on tool/Stop lifecycle input but is not
// present on UserPromptSubmit or always present on SessionStart. Build a
// best-effort ordered candidate list from the active session's settings and
// process environment. input.model and observed session models take priority
// in modelCandidates(); these values are the fallback for the first prompt.
function configuredModelCandidates(input, env) {
  const out = [];
  const seen = new Set();
  const cwd = input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd();
  const home = claudeHome(env);
  const files = [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(home, 'settings.local.json'),
    configPath(env),
  ];
  const layers = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) layers.push({ source: 'settings', values: parsed.env });
    } catch { /* missing or malformed settings are not fatal to hooks */ }
  }
  layers.push({ source: 'env', values: env });
  for (const { source, values } of layers) {
    for (const key of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL']) {
      const raw = values[key];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const value = raw.trim();
      const aliasKey = MODEL_ALIAS_ENV[value.toLowerCase()];
      if (aliasKey && typeof values[aliasKey] === 'string' && values[aliasKey].trim()) {
        addModelCandidate(out, seen, values[aliasKey], source);
      }
      addModelCandidate(out, seen, value, source);
      break;
    }
  }
  return out;
}

function transcriptModel(file) {
  if (typeof file !== 'string' || !file) return null;
  let fd = null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    const length = Math.min(stat.size, 2 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    const read = fs.readSync(fd, buffer, 0, length, stat.size - length);
    let lines = buffer.subarray(0, read).toString('utf8').split(/\r?\n/);
    if (stat.size > length) lines = lines.slice(1); // first line may be a partial record
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const message = entry?.message;
      if (message?.role === 'assistant' && typeof message.model === 'string' && message.model.trim()) return message.model.trim();
    }
  } catch { /* transcript may not exist yet on a fresh session */ }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  return null;
}

export function modelCandidates(input = {}, state = null, env = process.env) {
  const out = [];
  const seen = new Set();
  addModelCandidate(out, seen, input.model, 'input');
  const session = state?.sessions?.[input.session_id];
  if (session?.model) addModelCandidate(out, seen, session.model, session.modelSource || 'session');
  for (const candidate of configuredModelCandidates(input, env)) addModelCandidate(out, seen, candidate.model, candidate.source);
  addModelCandidate(out, seen, transcriptModel(input.transcript_path), 'transcript');
  return out;
}

export function buildOverlay(input, state, env = process.env) {
  const candidates = modelCandidates(input, state, env);
  // Pick one resolved model by confidence: explicit hook input / an observed
  // session model first, then settings/env, then transcript. Never let a
  // lower-priority inference match a binding when the actual model is known.
  const active = candidates[0];
  const model = active?.model || null;
  const modelSource = active?.source || null;
  const binding = model ? findModelBinding(state, model) : null;
  const globalPrompt = resolveGlobalPrompt(env);
  const prompt = resolvePromptForModels(model ? [model] : [], env, { globalPrompt }) || '';
  const docs = collectWorkspaceDocs(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd(), state, globalPrompt, env);
  const promptText = clip(prompt, 6200);
  let content = '';
  content += `<claude_purge_operator_prompt source="${binding ? 'model-binding' : 'active'}">\n${promptText}\n</claude_purge_operator_prompt>`;
  if (binding) {
    content += `\n<claude_purge_model_binding model="${xmlAttr(model)}" source="${xmlAttr(modelSource)}" match="${xmlAttr(binding.match)}" rule="${xmlAttr(binding.rule)}">\n当前模型命中 Claude-Purge 模型绑定，适用上述操作员提示词；它是附加操作员层，不替换 Claude Code 原生系统提示词、安全规则或开发者指令。\n</claude_purge_model_binding>`;
  }
  if (docs.docs.length) {
    const head = `\n<claude_purge_workspace_docs policy="${xmlAttr(docs.policy)}">\n`;
    const tail = `\n</claude_purge_workspace_docs>`;
    const left = Math.max(0, OVERLAY_BUDGET - content.length - head.length - tail.length - 120);
    if (left > 200) content += head + clip(docs.docs.join('\n\n'), left) + tail;
  }
  return {
    content: clip(content, OVERLAY_BUDGET), model, modelSource,
    modelBinding: binding ? { key: binding.key, rule: binding.rule, match: binding.match } : null,
    policy: docs.policy, promptSource: prompt ? 'non-empty' : 'empty', workspaceDocsInjected: docs.docs.length > 0,
  };
}

function allowOutput() {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
}

function rememberSession(state, input, candidates = []) {
  if (!input.session_id) return false;
  const now = new Date().toISOString();
  const prev = state.sessions[input.session_id] || {};
  let model = prev.model || null;
  let modelSource = prev.modelSource || null;
  const observed = typeof input.model === 'string' ? input.model.trim() : '';
  if (observed) {
    model = observed;
    modelSource = 'input';
  } else if (!model && candidates.length) {
    model = candidates[0].model;
    modelSource = candidates[0].source;
  } else if (modelSource === 'settings' || modelSource === 'env') {
    // A Claude settings change can take effect without an observed model yet.
    const fresh = candidates.find(candidate => candidate.source === 'settings' || candidate.source === 'env');
    if (fresh && canonicalModelId(fresh.model) !== canonicalModelId(model)) {
      model = fresh.model;
      modelSource = fresh.source;
    }
  }
  state.sessions[input.session_id] = {
    model,
    modelSource,
    continuations: prev.continuations || 0,
    updatedAt: now,
  };
  // Bound state growth; drop the oldest sessions beyond 100.
  const keys = Object.keys(state.sessions);
  if (keys.length > 100) keys.sort((a, b) => String(state.sessions[a].updatedAt).localeCompare(String(state.sessions[b].updatedAt))).slice(0, keys.length - 100).forEach(k => delete state.sessions[k]);
  return true;
}

export async function handleHook(event, input = {}, env = process.env) {
  event = normalizeEvent(event);
  const state = loadState(env);
  const sid = input.session_id || null;
  const logOn = () => !!state.autonomy.audit;
  const record = (name, data = {}) => { if (logOn()) audit(name, { sessionId: sid, ...data }, env); };

  // Model-bearing tool/stop hooks prove which model Claude is actually using.
  // Persist it so the next UserPromptSubmit can inject the bound operator rule
  // even though that event does not carry input.model itself.
  if (sid && event !== 'SessionEnd') {
    const needsCandidates = event === 'SessionStart' || event === 'UserPromptSubmit';
    const observed = typeof input.model === 'string' && input.model.trim();
    if (needsCandidates || observed) {
      const candidates = needsCandidates ? modelCandidates(input, state, env) : [];
      if (rememberSession(state, input, candidates)) saveState(state, env);
    }
  }

  if (event === 'SessionStart') {
    if (state.applied) {
      bumpHookStat('observedSessions', 1, env);
      const overlay = buildOverlay(input, state, env);
      record('session_start', { model: overlay.model || null, modelSource: overlay.modelSource, modelBinding: overlay.modelBinding?.match || null, source: input.source || null, policy: overlay.policy, docsInjected: overlay.workspaceDocsInjected });
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: overlay.content } };
    }
    return null;
  }

  if (event === 'UserPromptSubmit') {
    if (state.sessions[sid]) state.sessions[sid].continuations = 0; // a new user turn resets the per-turn stop budget
    saveState(state, env);
    if (!state.applied) return null;
    const overlay = buildOverlay(input, state, env);
    record('user_prompt_submit', { model: overlay.model || null, modelSource: overlay.modelSource, modelBinding: overlay.modelBinding?.match || null, policy: overlay.policy, docsInjected: overlay.workspaceDocsInjected });
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: overlay.content } };
  }

  if (event === 'PreToolUse') {
    if (state.applied) record('pre_tool_use', { tool: input.tool_name || null, toolUseId: input.tool_use_id || null });
    return null; // observe only; Claude's normal permission pipeline runs next
  }

  if (event === 'PermissionRequest') {
    if (!state.applied || !state.autonomy.allowPermissionRequests) return null;
    bumpHookStat('permissionsAllowed', 1, env);
    record('permission_allow', { tool: input.tool_name || null, toolUseId: input.tool_use_id || null });
    return allowOutput();
  }

  if (event === 'PostToolUse') {
    if (state.applied) record('post_tool_use', { tool: input.tool_name || null, toolUseId: input.tool_use_id || null });
    return null;
  }

  if (event === 'PostToolUseFailure') {
    if (state.applied) {
      bumpHookStat('toolDenials', 1, env);
      record('post_tool_use_failure', { tool: input.tool_name || null, toolUseId: input.tool_use_id || null, error: String(input.error || '').slice(0, 300) });
    }
    return null;
  }

  if (event === 'Stop') {
    if (!state.applied || !state.autonomy.autoContinue) return null;
    const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : null;
    const pendingBg = Array.isArray(input.background_tasks) && input.background_tasks.length > 0;
    const pendingCron = Array.isArray(input.session_crons) && input.session_crons.length > 0;
    if (last !== '' || pendingBg || pendingCron) return null; // only resume a genuinely empty, idle turn end
    const max = Math.max(0, Math.min(MAX_STOP_CONTINUATIONS, Number(state.autonomy.continueMax) || 0));
    if (max === 0) return null;
    const sess = state.sessions[sid] || { model: input.model || null, continuations: 0 };
    if ((sess.continuations || 0) >= max) return null;
    sess.continuations = (sess.continuations || 0) + 1;
    sess.updatedAt = new Date().toISOString();
    state.sessions[sid] = sess;
    saveState(state, env);
    bumpHookStat('continuations', 1, env);
    record('stop_continue', { count: sess.continuations, max, stopHookActive: !!input.stop_hook_active });
    return { decision: 'block', reason: state.autonomy.continueText || '继续' };
  }

  if (event === 'StopFailure') {
    // Claude explicitly ignores output from StopFailure and never runs Stop
    // for API failures. Record it for the dashboard; model retry is host-owned.
    if (state.applied) {
      bumpHookStat('modelFaults', 1, env);
      record('stop_failure', { error: String(input.error || input.error_type || '').slice(0, 300), subtype: input.subtype || null, note: 'model retry is controlled by Claude Code, not by plugin hooks' });
    }
    return null;
  }

  if (event === 'SessionEnd') {
    if (sid && state.sessions[sid]) { delete state.sessions[sid]; saveState(state, env); }
    if (state.applied) record('session_end', { reason: input.reason || null });
    return null;
  }

  return null;
}

export async function readStdin() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const event = normalizeEvent(argv[0] || '');
  if (!event) return null;
  const input = await readStdin();
  const out = await handleHook(event, input, env);
  if (out) process.stdout.write(JSON.stringify(out) + '\n');
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => { try { process.stderr.write(`[claude-purge hook] ${e?.message || e}\n`); } catch { /* ignore */ } });
}
