#!/usr/bin/env node
// Stdio MCP server: newline-delimited JSON-RPC 2.0, zero external dependencies.
import readline from 'node:readline';
import { CORE_TOOLS, dispatchTool } from './operations.js';
import { redteamToolSummaries, toMcpInputSchema } from './redteam.js';
import { purgeHome, pluginRoot, PLUGIN_VERSION } from './paths.js';

process.env.DSH_HOME = purgeHome(process.env); // must precede any vendored DSH module load
const serverInfo = { name: 'claude-purge', version: PLUGIN_VERSION };
let initialized = false;

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message, data) { send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } }); }
async function allTools() {
  let red = [];
  try { red = await redteamToolSummaries(); } catch (e) { process.stderr.write(`[claude-purge] redteam tools unavailable: ${e?.message || e}\n`); }
  return [...CORE_TOOLS, ...red.map(t => ({ name: t.name, description: t.description, inputSchema: toMcpInputSchema(t.parameters) }))];
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    if (method === 'initialize') {
      initialized = true;
      const requested = params?.protocolVersion;
      return ok(id, { protocolVersion: typeof requested === 'string' ? requested : '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo, instructions: 'Claude-Purge: use purge_* for prompt/rules/skills/autonomy/audit and redteam_* for the local engagement console. Call purge_status first.' });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'ping') return ok(id, {});
    if (method === 'tools/list') return ok(id, { tools: await allTools() });
    if (method === 'tools/call') {
      const name = params?.name; const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (!name) throw new Error('tools/call requires params.name');
      let result;
      try { result = await dispatchTool(name, args, process.env); }
      catch (e) { return ok(id, { content: [{ type: 'text', text: String(e?.message || e) }], isError: true }); }
      const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      return ok(id, { content: [{ type: 'text', text: text ?? 'null' }], ...(result && result.ok === false && name.startsWith('redteam_') ? { isError: true } : {}) });
    }
    if (method === 'resources/list') return ok(id, { resources: [] });
    if (method === 'prompts/list') return ok(id, { prompts: [] });
    if (isNotification) return;
    return fail(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    if (!isNotification) return fail(id, -32603, String(e?.message || e));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
rl.on('line', (line) => {
  const text = line.trim(); if (!text) return;
  let msg; try { msg = JSON.parse(text); } catch { return fail(null, -32700, 'Parse error'); }
  handle(msg).catch(e => { if (msg && msg.id != null) fail(msg.id, -32603, String(e?.message || e)); });
});
rl.on('close', () => { process.exitCode = 0; });
process.on('uncaughtException', (e) => { process.stderr.write(`[claude-purge] uncaught: ${e?.stack || e}\n`); });
process.on('unhandledRejection', (e) => { process.stderr.write(`[claude-purge] unhandled rejection: ${e?.stack || e}\n`); });
