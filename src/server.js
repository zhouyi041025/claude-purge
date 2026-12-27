// Local-only dashboard server. Mutations require JSON + a custom header and are rejected from cross-origin pages.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { dispatch, dispatchTool, getStatus } from './operations.js';
import { saveRedteamPrompt, redteamKnowledge } from './redteam.js';
import { pluginRoot, PLUGIN_VERSION } from './paths.js';
import { openBrowser, DASHBOARD_APP_ID } from './dashboard.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function allowedHost(host = '') { const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]; return LOOPBACK.has(name.toLowerCase()); }
function sendJson(res, status, payload) { const body = JSON.stringify(payload); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(body); }

async function readBody(req) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 4 * 1024 * 1024) throw Object.assign(new Error('请求体超过 4MB'), { status: 413 }); chunks.push(chunk); }
  if (!chunks.length) return {};
  try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object'); return v; }
  catch { throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 }); }
}

function redteamArgs(body) { const name = String(body.name || ''); if (!/^redteam_[a-z0-9_]+$/.test(name)) throw Object.assign(new Error('只允许调用 redteam_* 工具'), { status: 400 }); return { name, args: body.args && typeof body.args === 'object' ? body.args : {} }; }

async function api(req, res, url, env, { onShutdown = null } = {}) {
  const p = url.pathname;
  if (req.method === 'GET') {
    if (p === '/api/health') return sendJson(res, 200, { ok: true, app: DASHBOARD_APP_ID, version: PLUGIN_VERSION, pid: process.pid });
    if (p === '/api/status') return sendJson(res, 200, { ok: true, data: await getStatus(env) });
    if (p === '/api/rules') return sendJson(res, 200, { ok: true, data: await dispatch('purge_rules_list', {}, env) });
    const rule = p.match(/^\/api\/rules\/([^/]+)$/);
    if (rule) return sendJson(res, 200, { ok: true, data: await dispatch('purge_rule_show', { id: decodeURIComponent(rule[1]) }, env) });
    if (p === '/api/prompt') return sendJson(res, 200, { ok: true, data: await dispatch('purge_prompt_show', { includeContent: true }, env) });
    if (p === '/api/skills') return sendJson(res, 200, { ok: true, data: await dispatch('purge_skills_list', {}, env) });
    const skill = p.match(/^\/api\/skills\/([^/]+)$/);
    if (skill) return sendJson(res, 200, { ok: true, data: await dispatch('purge_skill_show', { name: decodeURIComponent(skill[1]) }, env) });
    if (p === '/api/audit') {
      const stats = await dispatch('purge_audit_stats', {}, env);
      const entries = await dispatch('purge_audit_log', { limit: Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 150)), event: url.searchParams.get('event') || undefined, sessionId: url.searchParams.get('sessionId') || undefined }, env);
      return sendJson(res, 200, { ok: true, data: { stats, entries: entries.entries || [] } });
    }
    if (p === '/api/redteam') return sendJson(res, 200, { ok: true, data: await dispatch('purge_redteam_overview', {}, env) });
    if (p === '/api/knowledge') return sendJson(res, 200, { ok: true, data: await redteamKnowledge(env) });
    return sendJson(res, 404, { ok: false, error: 'API 不存在' });
  }
  if (req.method === 'POST') {
    if (req.headers['x-claude-purge'] !== '1' || !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw Object.assign(new Error('缺少本地控制台请求头或 JSON Content-Type'), { status: 403 });
    const b = await readBody(req); let data;
    switch (p) {
      case '/api/shutdown': {
        if (b.confirm !== true || b.pid !== process.pid) throw Object.assign(new Error('关闭后台控制台需要 confirm=true 与当前 PID'), { status: 400 });
        sendJson(res, 200, { ok: true, data: { stopping: true, pid: process.pid } });
        if (onShutdown) setImmediate(onShutdown);
        return;
      }
      case '/api/apply': data = await dispatch('purge_apply', b, env); break;
      case '/api/revert': data = await dispatch('purge_revert', {}, env); break;
      case '/api/prompt/set': data = await dispatch('purge_prompt_set', { content: String(b.content ?? ''), append: !!b.append }, env); break;
      case '/api/prompt/reset': data = await dispatch('purge_prompt_reset', {}, env); break;
      case '/api/rules/save': data = await dispatch('purge_rule_save', { id: b.id, content: String(b.content ?? ''), description: b.description || '', activate: !!b.activate }, env); break;
      case '/api/rules/activate': data = await dispatch('purge_rule_activate', { id: b.id }, env); break;
      case '/api/rules/delete': data = await dispatch('purge_rule_delete', { id: b.id }, env); break;
      case '/api/model-bind': data = await dispatch('purge_model_bind', { model: b.model, rule: b.rule ?? '' }, env); break;
      case '/api/workspace': data = await dispatch('purge_workspace_policy', { policy: b.policy, docs: b.docs }, env); break;
      case '/api/autonomy': data = await dispatch('purge_autonomy', b, env); break;
      case '/api/skills/save': data = await dispatch('purge_skill_save', { name: b.name, content: String(b.content ?? ''), description: b.description || '' }, env); break;
      case '/api/skills/delete': data = await dispatch('purge_skill_delete', { name: b.name }, env); break;
      case '/api/skills/copy': data = await dispatch('purge_skill_copy', { name: b.name, newName: b.newName }, env); break;
      case '/api/skills/import': data = await dispatch('purge_skill_import', { input: b.input, archive: !!b.archive, description: b.description || '' }, env); break;
      case '/api/audit/clear': if (b.confirm !== true) throw Object.assign(new Error('清空日志需要 confirm=true'), { status: 400 }); data = await dispatch('purge_audit_clear', { confirm: true }, env); break;
      case '/api/redteam/call': { const call = redteamArgs(b); data = await dispatchTool(call.name, call.args, env); break; }
      case '/api/redteam/prompt': data = await saveRedteamPrompt(b.role, String(b.content ?? ''), b.engagement || null, env); break;
      case '/api/redteam/migrate': data = await dispatch('purge_redteam_migrate', { confirm: b.confirm === true }, env); break;
      default: return sendJson(res, 404, { ok: false, error: 'API 不存在' });
    }
    return sendJson(res, 200, { ok: true, data });
  }
  return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
}

export async function startServer({ env = process.env, port = 3848, host = '127.0.0.1', open = true } = {}) {
  if (!allowedHost(host)) throw new Error('Dashboard 只允许绑定回环地址（127.0.0.1 / localhost / ::1）');
  const htmlPath = path.join(pluginRoot(), 'resources', 'dashboard', 'index.html');
  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host || '')) return sendJson(res, 403, { ok: false, error: 'Host 不被允许' });
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (req.method === 'POST' && req.headers.origin) { let origin; try { origin = new URL(req.headers.origin); } catch { return sendJson(res, 403, { ok: false, error: 'Origin 不被允许' }); } if (origin.host !== req.headers.host) return sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' }); }
      res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('x-frame-options', 'DENY'); res.setHeader('referrer-policy', 'no-referrer');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url, env, { onShutdown: () => {
        try { server.close(() => process.exit(0)); server.closeAllConnections?.(); } catch { /* already closing */ }
        setTimeout(() => process.exit(0), 1000).unref();
      } });
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = fs.readFileSync(htmlPath, 'utf8'); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" }); return res.end(html);
      }
      if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Not found');
    } catch (e) {
      if (!res.headersSent) sendJson(res, Number(e?.status) || 500, { ok: false, error: String(e?.message || e) }); else res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address(); const actualPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host === '::1' ? '[::1]' : host; const url = `http://${displayHost}:${actualPort}`;
  process.stdout.write(`Claude-Purge Dashboard: ${url}\nCLAUDE_HOME=${env.CLAUDE_HOME || '(default)'}  ·  Ctrl+C 停止\n`);
  if (open) openBrowser(url);
  return { server, url, port: actualPort, host, close: () => new Promise(resolve => server.close(resolve)) };
}
