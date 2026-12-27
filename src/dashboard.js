// Lifecycle helpers for the local Claude-Purge visual settings console.
// The server only binds loopback. This module starts/reuses it as a detached process and opens the default browser.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { claudeEnv, pluginRoot, purgeHome, PLUGIN_VERSION } from './paths.js';
import { ensureDir, nowIso, readJson, tail, writeJsonAtomic } from './util.js';

export const DEFAULT_DASHBOARD_PORT = 3848;
export const DEFAULT_DASHBOARD_HOST = '127.0.0.1';
export const DASHBOARD_PAGES = ['overview', 'prompt', 'rules', 'skills', 'autonomy', 'audit', 'redteam'];
export const DASHBOARD_APP_ID = 'claude-purge';

export function dashboardStateFile(env = process.env) { return path.join(purgeHome(env), 'dashboard.json'); }
export function dashboardLogFile(env = process.env) { return path.join(purgeHome(env), 'logs', 'dashboard.log'); }
export function dashboardErrorLogFile(env = process.env) { return path.join(purgeHome(env), 'logs', 'dashboard.err.log'); }

export function dashboardPort(value = DEFAULT_DASHBOARD_PORT) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Dashboard 端口必须是 1024–65535 之间的整数');
  return port;
}

export function dashboardPage(value = 'overview', page = value) {
  const key = String(page || 'overview').trim().toLowerCase();
  if (key === 'settings') return 'autonomy';
  if (!DASHBOARD_PAGES.includes(key)) throw new Error(`未知控制台页面：${key}；可选 ${DASHBOARD_PAGES.join(' | ')}`);
  return key;
}

export function dashboardLoopbackHost(host = DEFAULT_DASHBOARD_HOST) {
  const h = String(host || DEFAULT_DASHBOARD_HOST).toLowerCase();
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(h)) throw new Error('Dashboard 只允许使用回环地址（127.0.0.1 / localhost / ::1）');
  return h === 'localhost' || h === '[::1]' || h === '::1' ? '127.0.0.1' : '127.0.0.1';
}

export function dashboardUrl({ port = DEFAULT_DASHBOARD_PORT, page = 'overview' } = {}) {
  const p = dashboardPort(port);
  const tab = dashboardPage('overview', page);
  return `http://127.0.0.1:${p}/#${tab}`;
}

function requestJson({ port, host = DEFAULT_DASHBOARD_HOST, method = 'GET', pathname = '/api/health', body = null, headers = {}, timeoutMs = 800 }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host, port, method, path: pathname, timeout: timeoutMs, headers: {
        accept: 'application/json', connection: 'close',
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length, 'x-claude-purge': '1' } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(Object.assign(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`), { statusCode: res.statusCode }));
        try { resolve(JSON.parse(text)); } catch { reject(new Error('Dashboard 返回了非 JSON 响应')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function probeDashboard({ port = DEFAULT_DASHBOARD_PORT, host = DEFAULT_DASHBOARD_HOST, timeoutMs = 600 } = {}) {
  try {
    const p = dashboardPort(port);
    const reply = await requestJson({ host, port: p, pathname: '/api/health', timeoutMs });
    if (reply?.ok !== true || !Number.isInteger(reply?.pid)) return null;
    if (reply.app !== DASHBOARD_APP_ID) return null;
    return { ...reply, url: `http://127.0.0.1:${p}`, compatible: reply.version === PLUGIN_VERSION };
  } catch { return null; }
}

export function openBrowser(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') return false;
    let child;
    if (process.platform === 'win32') child = spawn('cmd.exe', ['/d', '/s', '/c', 'start', '""', url], { stdio: 'ignore', detached: true, windowsHide: true });
    else if (process.platform === 'darwin') child = spawn('open', [url], { stdio: 'ignore', detached: true });
    else child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

async function waitForHealth({ port, host, timeoutMs, child = null }) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const reply = await requestJson({ host, port, pathname: '/api/health', timeoutMs: Math.min(600, Math.max(100, deadline - Date.now())) });
      if (reply?.ok === true && reply.app === DASHBOARD_APP_ID && reply.version === PLUGIN_VERSION && Number.isInteger(reply.pid)) return reply;
    } catch (e) { lastError = e; }
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`Dashboard 子进程提前退出（code=${child.exitCode ?? 'null'}, signal=${child.signalCode ?? 'null'}）`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Dashboard 未在 ${timeoutMs}ms 内就绪${lastError ? `：${lastError.message}` : ''}`);
}

const WINDOWS_LAUNCH_ENV = [
  'CLAUDE_CONFIG_DIR', 'CLAUDE_HOME', 'CLAUDE_PURGE_CLAUDE_HOME', 'CLAUDE_PURGE_HOME',
  'REDTEAM_HOME', 'DSH_LEGACY_REDTEAM_ROOT', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SystemRoot', 'windir', 'ComSpec', 'PATH', 'PATHEXT',
];

function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function buildWindowsDashboardLauncher({ env, nodePath, cliPath, port, host, cwd, logFile, errFile }) {
  const fullEnv = claudeEnv(env);
  const envLines = WINDOWS_LAUNCH_ENV
    .filter(key => fullEnv[key] != null && fullEnv[key] !== '')
    .map(key => `  $env:${key} = ${powershellQuote(fullEnv[key])}`);
  return [
    "$ErrorActionPreference = 'Stop'",
    '$launcherPath = $MyInvocation.MyCommand.Path',
    'try {',
    ...envLines,
    `  $nodePath = ${powershellQuote(nodePath)}`,
    `  $cliPath = ${powershellQuote(cliPath)}`,
    `  $arguments = '"' + $cliPath + '" dashboard --port ${Number(port)} --host ${host} --no-open --daemon-child'`,
    `  Start-Process -FilePath $nodePath -ArgumentList $arguments -WorkingDirectory ${powershellQuote(cwd)} -WindowStyle Hidden -RedirectStandardOutput ${powershellQuote(logFile)} -RedirectStandardError ${powershellQuote(errFile)} | Out-Null`,
    '} finally {',
    '  Remove-Item -LiteralPath $launcherPath -Force -ErrorAction SilentlyContinue',
    '}',
    '',
  ].join('\r\n');
}

function launchWindowsDashboardDaemon({ env, port, host, cwd, logFile, errFile }) {
  // A plain detached child is still a descendant of the caller's Windows job
  // when Claude-Purge is driven by an embedded desktop client (for example CC
  // GUI). That job is terminated as soon as the agent turn ends, taking the
  // dashboard with it. Win32_Process.Create asks WMI to create the hidden
  // PowerShell outside that job; PowerShell then starts our loopback server.
  const fullEnv = claudeEnv(env);
  const cliPath = path.join(pluginRoot(), 'bin', 'claude-purge.js');
  const launcherFile = path.join(path.dirname(logFile), `dashboard-launcher-${process.pid}.ps1`);
  const psExe = path.join(fullEnv.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const launcher = buildWindowsDashboardLauncher({ env, nodePath: process.execPath, cliPath, port, host, cwd, logFile, errFile });
  fs.writeFileSync(launcherFile, `\ufeff${launcher}`, 'utf8');
  const commandLine = `"${psExe}" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcherFile}"`;
  const wmiScript = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${powershellQuote(commandLine)} }`,
    '  if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create ReturnValue=$($r.ReturnValue)" }',
    "  Write-Output ('WMI_PID=' + $r.ProcessId)",
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
    '',
  ].join('\r\n');
  const result = spawnSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(wmiScript, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: 12000, windowsHide: true, env: fullEnv,
  });
  if (result.error || result.status !== 0) {
    try { fs.rmSync(launcherFile, { force: true }); } catch { /* ignore */ }
    const reason = result.error ? result.error.message : (result.stderr || result.stdout || '').trim().slice(0, 800);
    throw new Error(`Windows 独立进程创建失败${reason ? `：${reason}` : ''}`);
  }
  return null;
}

function launchDashboardDaemon({ env, port, host, cwd, logFile }) {
  if (process.platform === 'win32') {
    return launchWindowsDashboardDaemon({ env, port, host, cwd, logFile, errFile: dashboardErrorLogFile(env) });
  }
  const cli = path.join(pluginRoot(), 'bin', 'claude-purge.js');
  const fd = fs.openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [cli, 'dashboard', '--port', String(port), '--host', host, '--no-open', '--daemon-child'], {
      cwd, env: claudeEnv(env), detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    });
    child.on('error', () => {});
    child.unref();
    return child;
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

export async function stopDashboard({ port = null, host = DEFAULT_DASHBOARD_HOST, env = process.env, timeoutMs = 4000 } = {}) {
  const stateFile = dashboardStateFile(env);
  const saved = readJson(stateFile, null);
  const p = dashboardPort(port ?? saved?.port ?? DEFAULT_DASHBOARD_PORT);
  const health = await probeDashboard({ port: p, host });
  if (!health) {
    // Remove only a record that belongs to the port we just verified idle.
    // An explicit --stop on another port must not erase a live instance's state.
    let staleStateCleared = false;
    if (saved && Number(saved.port) === p) {
      try { fs.rmSync(stateFile, { force: true }); staleStateCleared = true; } catch { /* ignore */ }
    }
    return { stopped: false, running: false, port: p, staleStateCleared };
  }
  try {
    await requestJson({ port: p, host, method: 'POST', pathname: '/api/shutdown', body: { confirm: true, pid: health.pid }, timeoutMs: 1200 });
  } catch (e) {
    // A response can be cut off while the daemon exits; verify whether it actually stopped.
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeDashboard({ port: p, host, timeoutMs: 250 }))) {
      try { const saved = readJson(dashboardStateFile(env), null); if (saved?.pid === health.pid) fs.rmSync(dashboardStateFile(env), { force: true }); } catch { /* ignore */ }
      return { stopped: true, running: false, port: p, pid: health.pid };
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { stopped: false, running: true, port: p, pid: health.pid };
}

export async function openDashboard({ env = process.env, port = DEFAULT_DASHBOARD_PORT, host = DEFAULT_DASHBOARD_HOST, page = 'overview', open = true, timeoutMs = 8000, envOverrides = null } = {}) {
  const p = dashboardPort(port);
  const h = dashboardLoopbackHost(host);
  const tab = dashboardPage('overview', page);
  const url = `http://127.0.0.1:${p}/#${tab}`;
  let health = await probeDashboard({ port: p, host: h });
  let started = false;
  let reused = false;
  if (health && !health.compatible) {
    // The detached server belongs to Claude-Purge; replace an older build so the UI matches the installed plugin.
    const stopped = await stopDashboard({ port: p, host: h, env });
    if (stopped.running) throw new Error(`端口 ${p} 上运行的是 Claude-Purge ${health.version}（PID ${health.pid}），请先执行 claude-purge dashboard --stop`);
    health = null;
  }
  if (health) reused = true;
  if (!health) {
    const logFile = dashboardLogFile(env); ensureDir(path.dirname(logFile));
    const fd = fs.openSync(logFile, 'a');
    try {
      fs.writeSync(fd, `[${nowIso()}] starting dashboard on ${h}:${p} from ${pluginRoot()}\n`);
    } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
    const child = launchDashboardDaemon({ env, port: p, host: h, cwd: pluginRoot(), logFile });
    try { await waitForHealth({ port: p, host: h, timeoutMs, child }); }
    catch (e) {
      const parts = [];
      try { const out = tail(fs.readFileSync(logFile, 'utf8'), 1200).trim(); if (out) parts.push(out); } catch { /* ignore */ }
      try { const err = tail(fs.readFileSync(dashboardErrorLogFile(env), 'utf8'), 1200).trim(); if (err) parts.push(`stderr:\n${err}`); } catch { /* ignore */ }
      const detail = parts.join('\n');
      const hint = /EADDRINUSE/.test(detail) ? `（端口 ${p} 已被其他程序占用，可用 --port 指定空闲端口）` : '';
      throw new Error(`${e.message}${hint}${detail ? `\n--- Dashboard 日志 ---\n${detail}` : ''}`);
    }
    health = await probeDashboard({ port: p, host: h });
    if (!health) throw new Error('Dashboard 子进程已返回但不响应健康检查');
    started = true;
  }
  const launch = open ? openBrowser(url) : false;
  const info = { ok: true, app: DASHBOARD_APP_ID, version: health.version, url, origin: `http://127.0.0.1:${p}`, host: h, port: p, pid: health.pid, page: tab, started, alreadyRunning: reused, opened: launch, loopbackOnly: true, tabs: DASHBOARD_PAGES,
    hint: '在浏览器页面左侧选择「自治与工作区」「提示词」「规则与绑定」「技能工作室」即可调整设置；修改会写入同一份 Claude-Purge 配置。' };
  writeJsonAtomic(dashboardStateFile(env), { pid: info.pid, url: info.origin, port: info.port, host: info.host, version: info.version, startedAt: nowIso() });
  return info;
}
