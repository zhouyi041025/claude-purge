import fs from 'node:fs';
import path from 'node:path';
import { purgeHome, redteamRoot, claudeHome, backupsDir } from './paths.js';
import { ensureDir, copyDirMerge, readText, writeTextAtomic, backupTree } from './util.js';
import { ensureSeedData } from './config.js';

const runtimes = new Map();

export async function getRedteam(env = process.env) {
  ensureSeedData(env);
  const key = purgeHome(env);
  if (runtimes.has(key)) return runtimes.get(key);
  // Vendored DSH modules resolve $DSH_HOME/redteam, platform config and skills from this process-local value.
  process.env.DSH_HOME = purgeHome(env);
  process.env.REDTEAM_HOME = redteamRoot(env);
  const [{ RedteamStore }, toolsMod, platform] = await Promise.all([
    import('../lib/redteam/store-core.js'),
    import('../lib/redteam/tools.js'),
    import('../lib/redteam/platform-config.js'),
  ]);
  const store = new RedteamStore(redteamRoot(env));
  const registered = [];
  const ctx = {
    redteam: store,
    logger: { warn: (...a) => { try { ensureDir(path.join(purgeHome(env), 'logs')); fs.appendFileSync(path.join(purgeHome(env), 'logs', 'redteam.log'), `${new Date().toISOString()} ${a.join(' ')}\n`); } catch { /* ignore */ } }, info() {}, error() {} },
    tools: { register(t) { if (t && t.name) registered.push(t); return t; } },
    get(name) {
      if (name === 'redteam') return store;
      if (name === 'subagents') return undefined; // Native Claude subagents are not visible to the vendored DSH registry.
      if (name === 'skills' || name === 'agentPresets') return null;
      return undefined;
    },
    on() { return () => {}; },
    effect(fn) { try { const d = fn(); return d; } catch { return undefined; } },
  };
  toolsMod.apply(ctx);
  const exec = { agent: { session: { id: 'claude-purge-main', header: {} } } };
  const runtime = { store, tools: registered, byName: new Map(registered.map(t => [t.name, t])), ctx, exec, platform };
  runtimes.set(key, runtime);
  return runtime;
}

export async function callRedteam(name, args = {}, { env = process.env, sessionId = null } = {}) {
  const rt = await getRedteam(env);
  const tool = rt.byName.get(name); if (!tool) throw new Error(`未找到红队工具 ${name}（共 ${rt.byName.size} 个）`);
  const exec = sessionId ? { agent: { session: { id: sessionId, header: {} } } } : rt.exec;
  try {
    const raw = await tool.execute(args || {}, exec);
    return typeof raw === 'string' ? raw : JSON.stringify(raw);
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e?.message || e) });
  }
}

export async function redteamToolSummaries(env = process.env) {
  const rt = await getRedteam(env);
  return rt.tools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));
}

// The vendored DSH tools use a few authoring conveniences (such as
// `required: true` on a property) that the DSH registry normalizes before
// execution. MCP clients validate the raw JSON Schema more strictly, so
// normalize nested object schemas here without changing the DSH tool input.
export function toMcpInputSchema(parameters) {
  function clean(value) {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'required' && typeof child === 'boolean') continue;
      out[key] = clean(child);
    }
    if (value.properties && typeof value.properties === 'object' && !Array.isArray(value.properties)) {
      const required = new Set(Array.isArray(out.required) ? out.required : []);
      for (const [name, schema] of Object.entries(value.properties)) {
        if (schema && typeof schema === 'object' && schema.required === true) required.add(name);
      }
      if (required.size) out.required = [...required]; else delete out.required;
    }
    return out;
  }
  const schema = clean(parameters || {});
  if (!schema.type && !schema.$ref && !schema.anyOf && !schema.oneOf) {
    return { type: 'object', properties: schema.properties || {}, ...(schema.required ? { required: schema.required } : {}), ...(schema.additionalProperties !== undefined ? { additionalProperties: schema.additionalProperties } : {}) };
  }
  return schema;
}

export function migrateLegacy(env = process.env) {
  const legacy = path.resolve(env.DSH_LEGACY_REDTEAM_ROOT || path.join(env.USERPROFILE || env.HOME || claudeHome(env), '.dsh', 'redteam'));
  const target = redteamRoot(env); ensureDir(target);
  if (!fs.existsSync(legacy)) return { ok: true, migrated: false, reason: '未发现旧 DSH redteam 数据目录', legacy, target };
  // Any existing entry marks an already-initialised target. Checking only well-known
  // files would allow a second migration to overwrite (or append into) a target that
  // already contains custom PoCs, skills or fixtures.
  if (fs.readdirSync(target).length > 0) return { ok: true, migrated: false, reason: '目标已有数据，跳过覆盖式迁移', legacy, target };
  const backup = backupTree(target, backupsDir(env), 'redteam-before-migrate');
  copyDirMerge(legacy, target, { overwrite: false, filter: (p) => !/[\\/](engagements|logs)[\\/]/.test(p) || true });
  return { ok: true, migrated: true, from: legacy, to: target, backup, note: '原 DSH 数据未删除；knowledge.db、skills、pocs、config 均按需惰性创建。' };
}

export async function redteamDashboard(env = process.env) {
  const rt = await getRedteam(env);
  const { store, platform } = rt;
  let engagements = []; try { engagements = store.listEngagements(); } catch { /* empty */ }
  const activeId = store.activeEngagementId?.() || engagements[0]?.id || null;
  const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
  const stats = activeId ? safe(() => store.stats(activeId), {}) : {};
  const assets = activeId ? safe(() => store.listAssets(activeId, { limit: 100 }), []) : [];
  const vulns = activeId ? safe(() => store.listVulns(activeId, { limit: 100 }), []) : [];
  const creds = activeId ? safe(() => store.listCredentials(activeId, { limit: 100 }), []) : [];
  const webshells = activeId ? safe(() => store.listWebshells(activeId, {}), []) : [];
  const tunnels = activeId ? safe(() => store.listTunnels(activeId, {}), []) : [];
  const shots = activeId ? safe(() => store.listShots(activeId, {}), []) : [];
  const prompts = activeId ? safe(() => store.listPrompts(activeId), []) : [];
  const pocs = safe(() => store.searchPocs({ limit: 80 }), []);
  const pocStats = safe(() => store.pocStats(), {});
  const templates = safe(() => store.templateStats(), {});
  const config = safe(() => platform.loadPlatformConfig(), {});
  // The dashboard is read by the operator UI. Keep metadata useful while never
  // sending reusable secret values into a page/API/MCP overview response.
  const maskedCreds = creds.map(c => ({ ...c, secret_value: c.secret_value ? '[redacted]' : c.secret_value }));
  const maskedShells = webshells.map(w => ({ ...w, pass_key: w.pass_key ? '[redacted]' : w.pass_key }));
  const maskedConfig = config && typeof config === 'object'
    ? { ...config, env: Object.fromEntries(Object.entries(config.env || {}).map(([k, v]) => [k, v ? '[redacted]' : v])) }
    : config;
  const summary = safe(() => platform.platformSummary(), {});
  return {
    root: redteamRoot(env), activeId,
    engagements, stats, assets, vulns, credentials: maskedCreds, webshells: maskedShells, tunnels, shots, prompts, pocs, pocStats, templates,
    config: maskedConfig, platform: summary, toolCount: rt.tools.length, tools: rt.tools.map(t => ({ name: t.name, description: t.description })),
    capabilities: { subagentSlots: false, nativeSubagents: 'Claude 原生子代理不暴露给旧 DSH 注册表；redteam_agent_slot 会说明宿主能力不可用，但资产/漏洞/凭据/隧道/报告全链路可用。' },
  };
}

export async function redteamKnowledge(env = process.env) {
  const rt = await getRedteam(env);
  const { store } = rt; const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
  return { pocs: safe(() => store.searchPocs({ limit: 200 }), []), stats: safe(() => store.pocStats(), {}), templates: safe(() => store.templateStats(), {}), prompts: safe(() => store.listPrompts(store.activeEngagementId?.() || store.listEngagements()[0]?.id || ''), []) };
}

export async function saveRedteamPoc(poc, env = process.env) {
  const rt = await getRedteam(env); return rt.store.savePoc(poc);
}
export async function deleteRedteamPoc(key, env = process.env) {
  const rt = await getRedteam(env); return rt.store.deletePoc(key);
}
export async function saveRedteamConfig(patch, env = process.env) {
  const rt = await getRedteam(env); return rt.platform.savePlatformConfig(patch, rt.store.root);
}
export async function saveRedteamPrompt(role, content, engagement = null, env = process.env) {
  const rt = await getRedteam(env); const id = engagement || rt.store.activeEngagementId() || rt.store.listEngagements()[0]?.id;
  if (!id) throw new Error('还没有演练靶标，打开一个靶标后才能保存提示词');
  return rt.store.savePrompt(id, role, content);
}
