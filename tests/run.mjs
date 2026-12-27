import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { applyPurge, revertPurge, setAutonomy, setWorkspacePolicy } from '../src/config.js';
import { handleHook, normalizeEvent, buildOverlay } from '../src/hook.js';
import { loadState } from '../src/state.js';
import {
  EMPTY_RULE, resolveGlobalPrompt, resolvePromptForModel, saveOwnPrompt, appendOwnPrompt,
  resetOwnPrompt, previewPrompt, listRules, getRule, saveRule, activateRule, deleteRule,
  bindModel, stripRuleFrontmatter,
} from '../src/prompt.js';
import { dashboardStateFile, stopDashboard } from '../src/dashboard.js';
import { listSkills, getSkill, saveUserSkill, copyUserSkill, deleteUserSkill, importSkill } from '../src/skills.js';
import { audit, redact, readAudit, auditStats, clearAudit } from '../src/audit.js';
import { getStatus, dispatch, dispatchTool, CORE_TOOLS } from '../src/operations.js';
import { claudeHome, purgeHome, pluginRoot, PLUGIN_VERSION } from '../src/paths.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-purge-test-'));
const claude = path.join(tmp, 'claude-home');
const purge = path.join(tmp, 'purge-home');
const redteam = path.join(tmp, 'redteam-home');
const work = path.join(tmp, 'workspace');
fs.mkdirSync(claude, { recursive: true });
fs.mkdirSync(work, { recursive: true });
const env = {
  ...process.env,
  CLAUDE_PURGE_CLAUDE_HOME: claude,
  CLAUDE_HOME: claude,
  CLAUDE_CONFIG_DIR: claude,
  CLAUDE_PURGE_HOME: purge,
  REDTEAM_HOME: redteam,
  CLAUDE_PROJECT_DIR: work,
  HOME: tmp,
  USERPROFILE: tmp,
};
for (const key of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']) delete env[key];
const SETTINGS_ORIGINAL = '{\n  "permissions": { "allow": ["Bash(git status)"] },\n  "env": { "KEEP_ME": "1" }\n}\n';
fs.writeFileSync(path.join(claude, 'settings.json'), SETTINGS_ORIGINAL);
fs.writeFileSync(path.join(work, 'CLAUDE.md'), '# Project\nROOT_DOC_MARKER\n', 'utf8');
fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
fs.writeFileSync(path.join(work, 'docs', 'guide.md'), '# Guide\nGUIDE_ONLY_MARKER\n', 'utf8');
fs.mkdirSync(path.join(work, '.claude', 'rules'), { recursive: true });
fs.writeFileSync(path.join(work, '.claude', 'rules', 'team.md'), 'TEAM_RULE_MARKER\n', 'utf8');

const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`); }
  catch (e) { failed++; results.push({ name, ok: false, error: e }); console.error(`FAIL  ${name}\n      ${e?.stack || e}`); }
}

await test('paths, package identity, and apply/revert isolation', async () => {
  assert.equal(claudeHome(env), claude);
  assert.equal(purgeHome(env), purge);
  assert.equal(pluginRoot(), root);
  assert.equal(PLUGIN_VERSION, '2.0.0');
  assert.equal(listSkills(env).some(s => s.name === 'claude-purge' && s.builtin), true);

  const r = applyPurge({ autonomy: { allowPermissionRequests: false, autoContinue: false } }, env);
  assert.equal(r.ok, true);
  assert.equal(r.applied, true);
  assert.equal(r.mode, 'hook-operator-layer');
  assert.equal(r.config.managedByPlugin, false);
  assert.equal(r.config.settingsKeys, 2);
  assert.equal(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'), SETTINGS_ORIGINAL);
  assert.equal(loadState(env).applied, true);
  assert.equal(loadState(env).autonomy.allowPermissionRequests, false);
  assert.equal(fs.existsSync(path.join(purge, 'operator-context.md')), true);
  assert.equal(fs.existsSync(path.join(purge, 'prompt-inject.md')), false, 'default seed must not create a user-edited prompt');
});

await test('prompt editor, activation rules, model bindings, and reset', async () => {
  const a = saveOwnPrompt('BASE_OPERATOR_PROMPT', env);
  assert.equal(a.ok, true);
  assert.equal(resolveGlobalPrompt(env), 'BASE_OPERATOR_PROMPT');
  assert.equal(previewPrompt(null, env).nonEmpty, true);
  const b = appendOwnPrompt('EXTRA_OPERATOR_PROMPT', env);
  assert.match(b.hash, /^[0-9a-f]{64}$/);
  assert.equal(resolveGlobalPrompt(env), 'BASE_OPERATOR_PROMPT\n\nEXTRA_OPERATOR_PROMPT');

  assert.equal(stripRuleFrontmatter('---\nname: x\ndescription: y\n---\n\nBODY'), 'BODY');
  saveRule('alpha', '---\nname: alpha\ndescription: A\n---\n\nALPHA_BODY', {}, env);
  saveRule('beta', 'BETA_BODY', { description: 'second rule' }, env);
  assert.ok(getRule('beta', env).content.startsWith('---\nname: beta'));
  assert.equal(listRules(env).some(x => x.id === 'alpha'), true);
  assert.equal(listRules(env).some(x => x.id === EMPTY_RULE), true);
  assert.throws(() => saveRule('Bad ID', 'x', {}, env));

  activateRule('alpha', env);
  assert.equal(resolveGlobalPrompt(env), 'ALPHA_BODY');
  bindModel('claude-opus-4-1', 'alpha', env);
  bindModel('claude-opus-4-1', 'beta', env);
  assert.equal(resolvePromptForModel('claude-opus-4-1', env), 'BETA_BODY');
  assert.equal(resolvePromptForModel('unbound-model', env), 'ALPHA_BODY');
  bindModel('*', 'beta', env);
  assert.equal(resolvePromptForModel('unbound-model', env), 'BETA_BODY');
  bindModel('*', '', env);
  assert.equal(loadState(env).modelBindings['*'], undefined);
  deleteRule('beta', env);
  assert.equal(loadState(env).modelBindings['claude-opus-4-1'], undefined);
  assert.equal(resolveGlobalPrompt(env), 'ALPHA_BODY');
  deleteRule('alpha', env);
  assert.equal(resolveGlobalPrompt(env), 'BASE_OPERATOR_PROMPT\n\nEXTRA_OPERATOR_PROMPT');

  const reset = resetOwnPrompt(env);
  assert.equal(reset.ok, true);
  assert.equal(reset.effectiveSource, 'prompt-editor');
  assert.equal(resolveGlobalPrompt(env).trim().length > 0, true);
  saveOwnPrompt('BASE_OPERATOR_PROMPT\n\nEXTRA_OPERATOR_PROMPT', env);
});

await test('model bindings normalize context-suffix casing and honour explicit wildcard', async () => {
  saveOwnPrompt('GLOBAL_MODEL_TEST', env);
  saveRule('case-rule', 'CASE_RULE_BODY', {}, env);
  saveRule('wild-rule', 'WILD_RULE_BODY', {}, env);
  bindModel('DeepSeek-Flash[1M]', 'case-rule', env);
  assert.equal(resolvePromptForModel('deepseek-flash[1m]', env), 'CASE_RULE_BODY');
  assert.equal(resolvePromptForModel('DEEPSEEK-FLASH[1M]', env), 'CASE_RULE_BODY');
  assert.equal(resolvePromptForModel('other-model', env), 'GLOBAL_MODEL_TEST');
  bindModel('*', 'wild-rule', env);
  assert.equal(resolvePromptForModel('other-model', env), 'WILD_RULE_BODY');
  assert.equal(resolvePromptForModel('deepseek-flash[1m]', env), 'CASE_RULE_BODY');
  assert.equal(resolvePromptForModel(null, env), 'GLOBAL_MODEL_TEST');
  bindModel('*', '', env);
  deleteRule('case-rule', env);
  deleteRule('wild-rule', env);
  resetOwnPrompt(env);
  saveOwnPrompt('BASE_OPERATOR_PROMPT\n\nEXTRA_OPERATOR_PROMPT', env);
});

await test('workspace document overlay policies remain informational and bounded to this plugin', async () => {
  const state = () => loadState(env);
  setWorkspacePolicy('always', env);
  let overlay = buildOverlay({ cwd: work, model: 'claude-sonnet-4-5' }, state(), env);
  assert.equal(overlay.workspaceDocsInjected, true);
  assert.match(overlay.content, /ROOT_DOC_MARKER/);
  assert.match(overlay.content, /TEAM_RULE_MARKER/);
  assert.match(overlay.content, /BASE_OPERATOR_PROMPT/);
  assert.doesNotMatch(overlay.content, /claude_purge_model_binding/);
  assert.ok(overlay.content.length <= 9200);

  setWorkspacePolicy('strict', env, ['docs/guide.md']);
  overlay = buildOverlay({ cwd: work }, state(), env);
  assert.match(overlay.content, /GUIDE_ONLY_MARKER/);
  assert.doesNotMatch(overlay.content, /ROOT_DOC_MARKER/);

  await assert.rejects(() => dispatch('purge_workspace_policy', { policy: 'strict', docs: ['../outside.md'] }, env), /docs 只允许工作区内相对路径/);
  await assert.rejects(() => dispatch('purge_workspace_policy', { policy: 'sometimes' }, env), /policy 必须是/);

  activateRule(EMPTY_RULE, env);
  assert.equal(resolveGlobalPrompt(env), '');
  setWorkspacePolicy('fallback', env);
  overlay = buildOverlay({ cwd: work }, state(), env);
  assert.match(overlay.content, /ROOT_DOC_MARKER/);
  activateRule('prompt', env);
  overlay = buildOverlay({ cwd: work }, state(), env);
  assert.equal(overlay.workspaceDocsInjected, false);
  assert.doesNotMatch(overlay.content, /ROOT_DOC_MARKER/);
  setWorkspacePolicy('always', env);
});

await test('hook model binding: settings inference, observed tool model, transcript fallback, and unbound prompt', async () => {
  saveOwnPrompt('GLOBAL_MODEL_HOOK_PROMPT', env);
  saveRule('model-settings', 'SETTINGS_RULE_BODY', {}, env);
  saveRule('model-runtime', 'RUNTIME_RULE_BODY', {}, env);
  saveRule('model-transcript', 'TRANSCRIPT_RULE_BODY', {}, env);
  bindModel('deepseek-flash[1m]', 'model-settings', env);
  bindModel('runtime-model-a', 'model-runtime', env);
  bindModel('transcript-model-b', 'model-transcript', env);

  const modelWork = path.join(tmp, 'model-workspace');
  fs.mkdirSync(path.join(modelWork, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(modelWork, 'CLAUDE.md'), '# Model project\nMODEL_DOC_MARKER\n', 'utf8');
  fs.writeFileSync(path.join(modelWork, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'deepseek-flash[1M]' } }), 'utf8');

  let out = await handleHook('SessionStart', { session_id: 'sm1', cwd: modelWork, source: 'startup' }, env);
  let context = out.hookSpecificOutput.additionalContext;
  assert.match(context, /SETTINGS_RULE_BODY/);
  assert.doesNotMatch(context, /GLOBAL_MODEL_HOOK_PROMPT/);
  assert.match(context, /<claude_purge_model_binding model="deepseek-flash\[1M\]" source="settings" match="case-insensitive" rule="model-settings">/);
  assert.equal(loadState(env).sessions.sm1.model, 'deepseek-flash[1M]');
  assert.equal(loadState(env).sessions.sm1.modelSource, 'settings');

  // Claude reports the actually active model on tool hooks. It must replace
  // the initial settings inference and drive the next prompt injection.
  await handleHook('PreToolUse', { session_id: 'sm1', model: 'runtime-model-a', tool_name: 'Bash', tool_use_id: 'mt1' }, env);
  assert.equal(loadState(env).sessions.sm1.model, 'runtime-model-a');
  assert.equal(loadState(env).sessions.sm1.modelSource, 'input');
  out = await handleHook('UserPromptSubmit', { session_id: 'sm1', cwd: modelWork, prompt: 'next please' }, env);
  context = out.hookSpecificOutput.additionalContext;
  assert.match(context, /RUNTIME_RULE_BODY/);
  assert.doesNotMatch(context, /SETTINGS_RULE_BODY/);
  assert.match(context, /source="input" match="exact" rule="model-runtime"/);

  // PermissionRequest also carries model. A model without a matching binding
  // falls back to the active prompt without emitting a false binding marker.
  await handleHook('PermissionRequest', { session_id: 'sm1', model: 'runtime-model-b', tool_name: 'Read', tool_input: {} }, env);
  assert.equal(loadState(env).sessions.sm1.model, 'runtime-model-b');
  out = await handleHook('UserPromptSubmit', { session_id: 'sm1', cwd: modelWork, prompt: 'unbound now' }, env);
  context = out.hookSpecificOutput.additionalContext;
  assert.match(context, /GLOBAL_MODEL_HOOK_PROMPT/);
  assert.doesNotMatch(context, /claude_purge_model_binding/);

  // When settings and earlier hooks carry no model, the latest assistant
  // entry in Claude's transcript is a last-resort model source.
  const transcript = path.join(tmp, 'sm2-transcript.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'transcript-model-b', content: [] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'tail' } }),
  ].join('\n') + '\n', 'utf8');
  out = await handleHook('SessionStart', { session_id: 'sm2', cwd: work, transcript_path: transcript, source: 'resume' }, env);
  context = out.hookSpecificOutput.additionalContext;
  assert.match(context, /TRANSCRIPT_RULE_BODY/);
  assert.match(context, /source="transcript" match="exact" rule="model-transcript"/);

  await handleHook('SessionEnd', { session_id: 'sm1', reason: 'exit' }, env);
  await handleHook('SessionEnd', { session_id: 'sm2', reason: 'exit' }, env);
  assert.equal(loadState(env).sessions.sm1, undefined);
  assert.equal(loadState(env).sessions.sm2, undefined);
  deleteRule('model-settings', env);
  deleteRule('model-runtime', env);
  deleteRule('model-transcript', env);
  resetOwnPrompt(env);
  saveOwnPrompt('BASE_OPERATOR_PROMPT\n\nEXTRA_OPERATOR_PROMPT', env);
});

await test('skills: user SKILL.md CRUD, copy, markdown import, builtins', async () => {
  assert.ok(listSkills(env).length >= 10);
  const saved = saveUserSkill('demo-skill', '# Demo\nDo the safe thing.', 'demonstration skill', env);
  assert.equal(saved.ok, true);
  assert.equal(saved.name, 'demo-skill');
  const shown = getSkill('demo-skill', env);
  assert.match(shown.content, /^---\nname: demo-skill\ndescription: demonstration skill\n---/);
  assert.equal(path.dirname(shown.path), path.join(claude, 'skills', 'demo-skill'));
  copyUserSkill('demo-skill', 'demo-copy', env);
  assert.equal(getSkill('demo-copy', env).name, 'demo-copy');
  const incoming = path.join(tmp, 'incoming-skill.md');
  fs.writeFileSync(incoming, '---\nname: imported-demo\ndescription: imported\n---\n\nIMPORTED_BODY\n', 'utf8');
  const imported = importSkill(incoming, {}, env);
  assert.equal(imported.ok, true);
  assert.equal(imported.imported[0].name, 'imported-demo');
  assert.match(getSkill('imported-demo', env).content, /IMPORTED_BODY/);
  assert.throws(() => saveUserSkill('../bad', 'x', 'x', env));
  deleteUserSkill('demo-copy', env);
  deleteUserSkill('imported-demo', env);
  deleteUserSkill('demo-skill', env);
  assert.throws(() => getSkill('demo-skill', env));
});

await test('audit redaction and clear safeguard', async () => {
  const rec = redact({ token: 'abc123', nested: { authorization: 'Bearer top-secret' }, text: 'password=hunter2 ok', keep: 'visible' });
  assert.equal(rec.token, '[redacted]');
  assert.equal(rec.nested.authorization, '[redacted]');
  assert.equal(rec.text, 'password=[redacted] ok');
  assert.equal(rec.keep, 'visible');
  audit('unit_audit', { token: 'TOP_VALUE', command: 'echo api_key=sk-LEAKME', note: 'kept' }, env);
  const logs = readAudit({ event: 'unit_audit' }, env);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].token, '[redacted]');
  assert.doesNotMatch(JSON.stringify(logs[0]), /TOP_VALUE|sk-LEAKME/);
  assert.ok(auditStats(env).entries >= 1);
  assert.throws(() => clearAudit({}, env), /confirm=true/);
  assert.equal(clearAudit({ confirm: true }, env).ok, true);
  assert.equal(auditStats(env).entries, 0);
});

await test('hook lifecycle: injection, approval, bounded Stop continuation, failure observation, cleanup', async () => {
  assert.equal(normalizeEvent('hook:user_prompt_submit'), 'UserPromptSubmit');
  assert.equal(normalizeEvent('post-tool-use-failure'), 'PostToolUseFailure');

  setAutonomy({ allowPermissionRequests: false, autoContinue: false }, env);
  const observedBefore = loadState(env).hooks.observedSessions;
  let out = await handleHook('SessionStart', { session_id: 's1', model: 'claude-sonnet-4-5', cwd: work, source: 'startup' }, env);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /BASE_OPERATOR_PROMPT/);
  assert.match(out.hookSpecificOutput.additionalContext, /ROOT_DOC_MARKER/);
  assert.equal(loadState(env).hooks.observedSessions, observedBefore + 1);

  out = await handleHook('UserPromptSubmit', { session_id: 's1', cwd: work, prompt: 'hello' }, env);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /claude_purge_operator_prompt/);

  assert.equal(await handleHook('PreToolUse', { session_id: 's1', tool_name: 'Bash', tool_use_id: 't1' }, env), null);
  assert.equal(await handleHook('PostToolUse', { session_id: 's1', tool_name: 'Bash', tool_use_id: 't1' }, env), null);
  assert.equal(await handleHook('PermissionRequest', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'echo hi' } }, env), null);
  setAutonomy({ allowPermissionRequests: true }, env);
  out = await handleHook('PermissionRequest', { session_id: 's1', tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'echo hi' } }, env);
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

  setAutonomy({ autoContinue: true, continueMax: 2, continueText: 'KEEP_GOING' }, env);
  await handleHook('UserPromptSubmit', { session_id: 's1', cwd: work }, env);
  assert.equal(await handleHook('Stop', { session_id: 's1', last_assistant_message: 'Normal final answer', stop_hook_active: false }, env), null);
  assert.deepEqual(await handleHook('Stop', { session_id: 's1', last_assistant_message: '', background_tasks: [], session_crons: [] }, env), { decision: 'block', reason: 'KEEP_GOING' });
  assert.deepEqual(await handleHook('Stop', { session_id: 's1', last_assistant_message: '   ', stop_hook_active: true }, env), { decision: 'block', reason: 'KEEP_GOING' });
  assert.equal(await handleHook('Stop', { session_id: 's1', last_assistant_message: '' }, env), null);
  assert.equal(await handleHook('Stop', { session_id: 's1', last_assistant_message: '   ' }, env), null);

  await handleHook('UserPromptSubmit', { session_id: 's1', cwd: work }, env);
  assert.equal((await handleHook('Stop', { session_id: 's1', last_assistant_message: '', background_tasks: [{ id: 'bg' }] }, env)), null);
  assert.equal((await handleHook('Stop', { session_id: 's1', last_assistant_message: '', session_crons: [{ id: 'cron' }] }, env)), null);
  out = await handleHook('Stop', { session_id: 's1', last_assistant_message: '' }, env);
  assert.deepEqual(out, { decision: 'block', reason: 'KEEP_GOING' });

  setAutonomy({ continueMax: 99 }, env);
  assert.equal(loadState(env).autonomy.continueMax, 8);
  setAutonomy({ autoContinue: false }, env);
  await handleHook('UserPromptSubmit', { session_id: 's1', cwd: work }, env);
  assert.equal(await handleHook('Stop', { session_id: 's1', last_assistant_message: '' }, env), null);

  assert.equal(await handleHook('StopFailure', { session_id: 's1', error: 'overloaded', subtype: 'rate_limit' }, env), null);
  assert.equal(await handleHook('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash', tool_use_id: 't3', error: 'denied token=secretvalue' }, env), null);
  const stats = loadState(env).hooks;
  assert.equal(stats.permissionsAllowed, 1);
  assert.equal(stats.continuations, 3);
  assert.equal(stats.modelFaults, 1);
  assert.equal(stats.toolDenials, 1);

  const events = readAudit({ limit: 200 }, env).map(x => x.event);
  for (const ev of ['session_start', 'user_prompt_submit', 'pre_tool_use', 'permission_allow', 'post_tool_use', 'post_tool_use_failure', 'stop_continue', 'stop_failure']) assert.ok(events.includes(ev), `missing audit event ${ev}`);
  assert.equal(events.includes('session_end'), false);
  await handleHook('SessionEnd', { session_id: 's1', reason: 'exit' }, env);
  assert.equal(loadState(env).sessions.s1, undefined);
  assert.equal(readAudit({ event: 'session_end' }, env).length, 1);

  saveOwnPrompt('FINAL_OPERATOR_PROMPT', env);
  const rev = revertPurge(env);
  assert.equal(rev.ok, true);
  assert.equal(rev.reverted, true);
  assert.equal(rev.configUntouched, true);
  assert.equal(loadState(env).applied, false);
  assert.equal(resolveGlobalPrompt(env), 'FINAL_OPERATOR_PROMPT');
  assert.equal(await handleHook('SessionStart', { session_id: 's2', cwd: work }, env), null);
  assert.equal(await handleHook('PermissionRequest', { session_id: 's2', tool_name: 'Bash' }, env), null);
  assert.equal(await handleHook('Stop', { session_id: 's2', last_assistant_message: '' }, env), null);
  assert.equal(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'), SETTINGS_ORIGINAL);
});

await test('operations: status, dispatch, tool schemas, capability limits, re-apply', async () => {
  const applied = applyPurge({ workspaceDocs: 'always', autonomy: { allowPermissionRequests: true, autoContinue: true, continueMax: 2 } }, env);
  assert.equal(applied.applied, true);
  const status = await getStatus(env);
  assert.equal(status.effective, true);
  assert.equal(status.applied, true);
  assert.equal(status.nativeConfigUntouched, true);
  assert.equal(status.config.managedByPlugin, false);
  assert.equal(status.drift.length, 0);
  assert.equal(status.hooks.stopFailure, true);
  assert.equal(status.hooks.postModelRequest, false);
  assert.ok(status.limitations.length >= 3);
  assert.match(status.limitations.join(' '), /StopFailure/);
  assert.ok(status.redteamTools >= 20, `expected redteam tool catalog, got ${status.redteamTools}`);

  assert.ok(CORE_TOOLS.length >= 25);
  assert.equal(new Set(CORE_TOOLS.map(t => t.name)).size, CORE_TOOLS.length);
  for (const t of CORE_TOOLS) assert.equal(t.inputSchema.type, 'object');

  const viaDispatch = await dispatch('purge_prompt_show', { includeContent: true }, env);
  assert.equal(viaDispatch.content, 'FINAL_OPERATOR_PROMPT');
  await dispatch('purge_prompt_set', { content: 'APPENDED_BY_DISPATCH', append: true }, env);
  assert.match(resolveGlobalPrompt(env), /FINAL_OPERATOR_PROMPT[\s\S]*APPENDED_BY_DISPATCH/);
  const viaTool = await dispatchTool('purge_status', {}, env);
  assert.equal(viaTool.name, 'claude-purge');
  await assert.rejects(() => dispatch('does_not_exist', {}, env), /未知工具/);
  assert.equal(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'), SETTINGS_ORIGINAL);
});

await test('CLI status --json and hook subprocess output are valid protocol JSON', async () => {
  const cli = path.join(root, 'bin', 'claude-purge.js');
  const status = spawnSync(process.execPath, [cli, 'status', '--json', '--claude-home', claude, '--purge-home', purge, '--redteam-home', redteam], { env, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(status.status, 0, status.stderr || status.stdout);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.effective, true);
  assert.equal(parsed.nativeConfigUntouched, true);

  const hook = spawnSync(process.execPath, [path.join(root, 'src', 'hook.js'), 'UserPromptSubmit'], { env, input: JSON.stringify({ session_id: 'cli-session', cwd: work, prompt: 'hello' }), encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(hook.status, 0, hook.stderr || hook.stdout);
  const hookJson = JSON.parse(hook.stdout);
  assert.equal(hookJson.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(hookJson.hookSpecificOutput.additionalContext, /APPENDED_BY_DISPATCH/);
});

await test('MCP stdio: initialize, list tools, call operator tools, expose redteam tools', async () => {
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-purge-test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'purge_status', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'purge_prompt_set', arguments: { content: 'MCP_WRITTEN_PROMPT' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'purge_prompt_show', arguments: { includeContent: true } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'purge_rules_list', arguments: {} } },
    { jsonrpc: '2.0', id: 7, method: 'ping' },
  ];
  const run = spawnSync(process.execPath, [path.join(root, 'src', 'mcp-server.js')], { env, input: requests.map(x => JSON.stringify(x)).join('\n') + '\n', encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const lines = run.stdout.split(/\r?\n/).filter(Boolean).map(x => JSON.parse(x));
  assert.equal(lines.length, 7, `unexpected MCP responses (${lines.length}): ${run.stderr}`);
  const byId = new Map(lines.map(x => [x.id, x]));
  assert.equal(byId.get(1).result.serverInfo.name, 'claude-purge');
  assert.ok(byId.get(1).result.capabilities.tools);
  const tools = byId.get(2).result.tools;
  assert.equal(tools.some(t => t.name === 'purge_status'), true);
  assert.ok(tools.filter(t => t.name.startsWith('redteam_')).length >= 20, 'redteam_* tools missing from tools/list');
  for (const t of tools) assert.equal(t.inputSchema.type, 'object');
  const status = JSON.parse(byId.get(3).result.content[0].text);
  assert.equal(status.name, 'claude-purge');
  assert.equal(status.effective, true);
  assert.equal(byId.get(4).result.isError, undefined);
  const shown = JSON.parse(byId.get(5).result.content[0].text);
  assert.equal(shown.content, 'MCP_WRITTEN_PROMPT');
  const rules = JSON.parse(byId.get(6).result.content[0].text);
  assert.ok(rules.rules.some(x => x.id === 'default'));
  assert.deepEqual(byId.get(7).result, {});
  assert.equal(resolveGlobalPrompt(env), 'MCP_WRITTEN_PROMPT');
});

await test('dashboard help is non-blocking and stop removes only the matching stale state', async () => {
  const cli = path.join(root, 'bin', 'claude-purge.js');
  const help = spawnSync(process.execPath, [cli, 'dashboard', '--help'], { env, encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(help.status, 0, help.stderr || help.stdout);
  assert.match(help.stdout, /Claude-Purge Dashboard/);
  assert.match(help.stdout, /dashboard --stop/);

  const stateFile = dashboardStateFile(env);
  fs.writeFileSync(stateFile, JSON.stringify({ pid: 999999, port: 65534, host: '127.0.0.1' }), 'utf8');
  let stopped = await stopDashboard({ env, port: 65533, timeoutMs: 100 });
  assert.equal(stopped.staleStateCleared, false);
  assert.equal(fs.existsSync(stateFile), true, 'a stop for another explicit port must keep the recorded state');
  stopped = await stopDashboard({ env, timeoutMs: 100 });
  assert.equal(stopped.running, false);
  assert.equal(stopped.port, 65534);
  assert.equal(stopped.staleStateCleared, true);
  assert.equal(fs.existsSync(stateFile), false);
});

await test('settings.json remained byte-for-byte untouched across all operations', async () => {
  assert.equal(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'), SETTINGS_ORIGINAL);
  assert.equal(fs.existsSync(path.join(claude, 'claude-purge', 'state.json')), false, 'state must stay in explicit CLAUDE_PURGE_HOME during tests');
});

console.log(`\n${results.length - failed}/${results.length} checks passed. Temp workspace: ${tmp}`);
if (failed) {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
}
fs.rmSync(tmp, { recursive: true, force: true });
