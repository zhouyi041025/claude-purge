import { stateFile } from './paths.js';
import { readJson, writeJsonAtomic, nowIso } from './util.js';

export const DEFAULT_STATE = Object.freeze({
  schema: 1,
  createdAt: null,
  updatedAt: null,
  activeRule: null,
  modelBindings: {},
  renderedModel: null,
  renderedHash: null,
  applied: false,
  appliedAt: null,
  originalConfig: null,
  policy: { workspaceDocs: 'always', nativeDocsDisabled: false },
  autonomy: { audit: true, allowPermissionRequests: true, autoContinue: false, continueMax: 3, continueText: '继续', retryMax: 3 },
  hooks: { observedSessions: 0, lastEventAt: null, lastEvent: null, permissionsAllowed: 0, toolDenials: 0, continuations: 0, modelFaults: 0 },
  install: { installed: false, installedAt: null, version: null },
  rewind: { mode: 'off' },
  selectedDocs: [],
  sessions: {},
});

export function loadState(env = process.env) {
  const base = structuredClone(DEFAULT_STATE);
  const s = readJson(stateFile(env), {});
  return {
    ...base, ...s,
    policy: { ...base.policy, ...(s.policy || {}) },
    autonomy: { ...base.autonomy, ...(s.autonomy || {}) },
    hooks: { ...base.hooks, ...(s.hooks || {}) },
    install: { ...base.install, ...(s.install || {}) },
    rewind: { ...base.rewind, ...(s.rewind || {}) },
    modelBindings: { ...(s.modelBindings || {}) },
    selectedDocs: Array.isArray(s.selectedDocs) ? s.selectedDocs : [],
    sessions: { ...(s.sessions || {}) },
  };
}

export function saveState(state, env = process.env) {
  state.updatedAt = nowIso();
  if (!state.createdAt) state.createdAt = state.updatedAt;
  writeJsonAtomic(stateFile(env), state);
  return state;
}

export function updateState(mutator, env = process.env) {
  const s = loadState(env);
  const out = mutator(s);
  return saveState(out && typeof out === 'object' && !out.schema ? out : s, env);
}

export function bumpHookStat(key, amount = 1, env = process.env) {
  const s = loadState(env);
  s.hooks[key] = (Number(s.hooks[key]) || 0) + amount;
  s.hooks.lastEventAt = nowIso();
  s.hooks.lastEvent = key;
  saveState(s, env);
}
