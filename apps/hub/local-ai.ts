import { cliTextDelta } from './cli-output.ts';
import type { CliUsage } from '../../shared/protocol.ts';
import { readCliUsage } from './cli-usage.ts';
import { codexSession } from './codex-session.ts';
import { execFile, spawn } from 'node:child_process';
import desktop from '../desktop/package.json' with { type: 'json' };
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { CLI_PROVIDER_LABELS, REASONING_EFFORTS, type CliProtocol, type LocalAiProvider, type ModelOption, type ReasoningEffort } from '../../shared/protocol.ts';
import { resolveLiveProxyUrl } from './proxy.ts';
import { openCodeBase } from '../../shared/opencode.ts';
import { HttpError } from './store.ts';

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,160}$/;

function execQuick(cmd: string, args: string[], timeoutMs = 2000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function findCliBinary(name: string): Promise<string | null> {
  if (process.platform === 'win32') {
    const res = await execQuick('where.exe', [`$PATH:${name}`], 1500);
    const npmCmd = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm', `${name}.cmd`);
    const bin = res.stdout.split(/\r?\n/).map(s => s.trim()).find(p => /\.(exe|com|cmd|bat)$/i.test(p))
      ?? (existsSync(npmCmd) ? npmCmd : null);
    if (bin && name === 'codex' && basename(bin).toLowerCase() === 'codex.cmd') {
      const npmRoot = join(dirname(bin), 'node_modules', '@openai', 'codex');
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      try {
        const shim = createRequire(join(npmRoot, 'package.json'));
        const platform = dirname(shim.resolve(`@openai/codex-win32-${process.arch}/package.json`));
        const native = join(platform, 'vendor', `${arch}-pc-windows-msvc`, 'bin', 'codex.exe');
        if (existsSync(native)) return native;
      } catch { /* A non-npm shim or an older install may still be callable as a command script. */ }
    }
    return bin;
  }
  const res = await execQuick('which', [name], 1500);
  const found = res.ok ? res.stdout.trim().split(/\r?\n/)[0] || null : null;
  if (found) return found;
  if (process.platform === 'darwin') {
    const home = homedir();
    const candidates = [
      `/opt/homebrew/bin/${name}`,
      `/usr/local/bin/${name}`,
      join(home, '.local', 'bin', name),
      join(home, '.npm-global', 'bin', name),
      join(home, '.volta', 'bin', name),
      join(home, '.bun', 'bin', name),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export const CLAUDE_CLI_RECOMMENDED_MODELS = ['sonnet', 'opus', 'haiku'];
type WorkCli = 'codebuddy-cli' | 'doubao-cli' | 'dsh-cli';

function readEfforts(values: unknown[]) {
  return [...new Set(values.map(value => value === 'none' ? 'off' : value)
    .filter((value): value is ReasoningEffort => REASONING_EFFORTS.some(effort => effort === value && effort !== 'auto')))];
}

async function findWorkCli(protocol: WorkCli) {
  if (protocol === 'dsh-cli') return findCliBinary('dsh');
  if (protocol === 'codebuddy-cli') return await findCliBinary('codebuddy') ?? await findCliBinary('cbc');
  const bin = await findCliBinary('doubao');
  const parent = process.platform === 'win32' ? process.env.LOCALAPPDATA
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const native = parent && join(parent, 'doubao_cli', 'app', 'current', process.platform === 'win32' ? 'doubao.exe' : 'doubao');
  return native && existsSync(native) && (!bin || !/\.exe$/i.test(bin)) ? native : bin;
}

function spawnCli(bin: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const common = { ...options, windowsHide: true };
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return spawn(bin, args, common);
  // Launch npm's dsh entry directly so cancellation targets Node, not an intermediate shell.
  if (basename(bin).toLowerCase() === 'dsh.cmd') {
    const dir = dirname(bin);
    const modules = basename(dir) === '.bin' ? dirname(dir) : join(dir, 'node_modules');
    const entry = join(modules, '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    const node = join(dir, 'node.exe');
    if (existsSync(entry)) return spawn(existsSync(node) ? node : 'node.exe', [entry, ...args], common);
  }
  const parts = [bin, ...args];
  if (parts.some(part => /["%\r\n]/.test(part))) throw new HttpError(502, '无法通过批处理启动本机 CLI，请改用原生可执行文件');
  return spawn(process.env.ComSpec || 'cmd.exe',
    ['/d', '/s', '/v:off', '/c', '"' + parts.map(part => '"' + part + '"').join(' ') + '"'],
    { ...common, windowsVerbatimArguments: true });
}

// A Windows npm command runs behind cmd.exe. Stopping just the shell leaves its
// model process (and the stdout pipe) alive even after the user cancelled.
const stopping = new WeakSet<ReturnType<typeof spawnCli>>();
function stopCli(child: ReturnType<typeof spawnCli>) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null || stopping.has(child)) return;
  stopping.add(child);
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  if (process.platform === 'win32' && /cmd\.exe$/i.test(child.spawnfile)) {
    execFile(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 2500 }, err => {
        if (err && child.exitCode === null) child.kill();
      });
  } else {
    child.kill();
    if (process.platform !== 'win32') {
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 2000);
      force.unref();
      child.once('exit', () => clearTimeout(force));
    }
  }
}

function cleanCliEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:PELLUCID_|ELECTRON_|NODE_OPTIONS$|DSH_CUA_CONSENT$)/i.test(key)) delete env[key];
  }
  return env;
}

async function cliEnv() {
  const proxy = await resolveLiveProxyUrl();
  const env = cleanCliEnv();
  if (proxy) for (const key of Object.keys(env)) if (/^https?_proxy$/i.test(key)) delete env[key];
  return proxy ? { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy } : env;
}

// Keep discovery and proxy resolution scoped to one user request. CLI calls
// still get a fresh working directory and cannot inherit another chat's state.
export async function resolveCliLaunch(protocol:CliProtocol) {
  const path=protocol==='codex-cli' ? findCliBinary('codex')
    : protocol==='claude-cli' ? findCliBinary('claude') : findWorkCli(protocol);
  const [bin,env]=await Promise.all([path,cliEnv()]);
  return {bin,env};
}
type CliLaunch=Awaited<ReturnType<typeof resolveCliLaunch>>;

type CodexCatalog = { models: ModelOption[]; loggedIn: boolean; defaultModel?: string; modelError?: string };
let lastCodexCatalog: { bin: string; value: CodexCatalog; time: number } | undefined;
let catalogRevision = 0;

function recentCodexCatalog(bin?: string) {
  const cached = lastCodexCatalog;
  if (cached && (!bin || cached.bin === bin) && Date.now() - cached.time < 10 * 60_000) return cached.value;
}

export function knownCodexModels(): ModelOption[] | undefined {
  return recentCodexCatalog()?.models;
}

export function knownCodexContextWindow(model?: string): number | undefined {
  const catalog = recentCodexCatalog();
  const id = model?.trim() || catalog?.defaultModel;
  return id ? catalog?.models.find(item => item.id === id)?.capabilities?.contextWindow : undefined;
}

function codexWindow(item: Record<string, unknown>) {
  const size = item.contextWindow ?? item.context_window;
  const percent = item.effectiveContextWindowPercent ?? item.effective_context_window_percent ?? 100;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 ||
      typeof percent !== 'number' || !Number.isInteger(percent) || percent <= 0 || percent > 100) return;
  return Math.floor(size * percent / 100) || undefined;
}

// Some app-server versions omit window sizes from model/list. Only supplement
// those exact, visible models after discovery. Never use the cache as a catalog.
async function supplementCodexWindows(models: ModelOption[], home: string) {
  const missing = new Map(models.filter(m => !m.capabilities?.contextWindow).map(m => [m.id, m]));
  if (!missing.size) return;
  try {
    const path = join(home, 'models_cache.json');
    const info = await lstat(path);
    if (!info.isFile() || !info.size || info.size > 4 * 1024 * 1024) return;
    // Keep the read bounded even if Codex is replacing its cache during discovery.
    const file = await open(path, 'r');
    const data = Buffer.alloc(info.size + 1);
    try {
      if ((await file.read(data)).bytesRead !== info.size) return;
    } finally { await file.close(); }
    const entries = JSON.parse(data.toString('utf8', 0, info.size))?.models;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const model = missing.get(entry?.slug);
      if (!model?.capabilities) continue;
      const window = codexWindow(entry);
      if (window) {
        model.capabilities.contextWindow = window;
        missing.delete(model.id);
      }
    }
  } catch { /* A missing or incomplete cache must not invalidate model/list. */ }
}

async function queryCodexCatalog(bin: string, signal: AbortSignal): Promise<CodexCatalog> {
  const env = await cliEnv();
  signal.throwIfAborted();
  const child = spawnCli(bin, ['app-server'], { cwd: homedir(), env });
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  const catalog = await new Promise<CodexCatalog>((resolve, reject) => {
    const models = new Map<string, ModelOption>();
    const cursors = new Set<string>();
    let defaultModel: string | undefined;
    let modelError: string | undefined;
    let loggedIn = false;
    let explicitProvider = true;
    let pageId = 2;
    let finished = false;
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
    // exec uses --ignore-user-config. A custom default provider in config.toml
    // must not supply the picker for a ChatGPT login.
    const listPage = (cursor?: string) => send({
      id: ++pageId, method: 'model/list',
      params: { limit: 100, includeHidden: false, ...(explicitProvider ? { modelProvider: 'openai' } : {}), cursor },
    });
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      lines.close();
      stopCli(child);
      if (error) reject(error);
      else resolve({ models: loggedIn && !modelError ? [...models.values()] : [], loggedIn, defaultModel: modelError ? undefined : defaultModel, modelError });
    };
    const abort = () => finish(new Error('Codex 查询已取消'));
    const timer = setTimeout(() => finish(new Error('Codex 模型查询超时')), 14_000);
    signal.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => finish(new Error('Codex App Server 未能接收请求')));
    child.once('error', error => finish(error));
    child.once('close', () => finish(new Error('Codex App Server 已退出')));
    lines.on('line', line => {
      let response: { id?: number; result?: Record<string, unknown>; error?: { code?: number } };
      try { response = JSON.parse(line); } catch { return; }
      if (!response || typeof response !== 'object') return;
      const result = response.result;
      if (response.id === 1) {
        if (!result || response.error) { finish(new Error('当前 Codex 不支持模型查询')); return; }
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (response.id === 2) {
        if (!result || response.error) { finish(new Error('无法确认 Codex 登录状态')); return; }
        loggedIn = Boolean(result.account) || result.requiresOpenaiAuth === false;
        if (!loggedIn) { finish(); return; }
        listPage();
      } else if (response.id === pageId && loggedIn) {
        // Older app servers may reject an unknown parameter.
        if (explicitProvider && !cursors.size && response.error?.code === -32602) {
          explicitProvider = false;
          listPage();
          return;
        }
        if (!Array.isArray(result?.data) || response.error) {
          modelError = 'Codex 未能返回完整模型列表，请重新扫描或更新 CLI';
          finish();
          return;
        }
        for (const item of result.data) {
          if (!item || item.hidden === true) continue;
          const id = typeof item.model === 'string' ? item.model : item.id;
          if (typeof id !== 'string' || !SAFE_MODEL_RE.test(id) || models.has(id)) continue;
          const supported = item.supportedReasoningEfforts as Array<{ reasoningEffort?: unknown } | null> | undefined;
          const efforts = Array.isArray(supported) ? readEfforts(supported.map(value => value?.reasoningEffort)) : undefined;
          const modalities = Array.isArray(item.inputModalities) ? item.inputModalities : ['text', 'image'];
          const contextWindow = codexWindow(item);
          models.set(id, { id, label: typeof item.displayName === 'string' ? item.displayName : id, capabilities: {
            text: modalities.includes('text'), vision: modalities.includes('image'),
            ...(contextWindow && { contextWindow }),
            ...(efforts ? { reasoning: Boolean(efforts.length), reasoningEfforts: efforts } : {}),
          } });
          if (item.isDefault === true) defaultModel = id;
        }
        const cursor = result?.nextCursor;
        if (typeof cursor === 'string' && cursor) {
          if (cursors.has(cursor) || cursors.size >= 100) {
            modelError = 'Codex 模型列表分页异常，请重新扫描或更新 CLI';
            finish();
            return;
          }
          cursors.add(cursor);
          listPage(cursor);
        } else finish();
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'pellucid', title: 'Pellucid', version: desktop.version } } });
  });
  await supplementCodexWindows(catalog.models, env.CODEX_HOME || join(homedir(), '.codex'));
  signal.throwIfAborted();
  return catalog;
}

async function codexCatalog(bin: string, signal: AbortSignal) {
  // A late reply from a previous scan must not replace a newer login's catalog.
  const revision = ++catalogRevision;
  lastCodexCatalog = undefined;
  const value = await queryCodexCatalog(bin, signal);
  if (revision === catalogRevision && value.loggedIn && !value.modelError && value.models.length) {
    lastCodexCatalog = { bin, value, time: Date.now() };
  }
  return value;
}

export async function listCodexModels(signal: AbortSignal): Promise<ModelOption[]> {
  const bin = await findCliBinary('codex');
  if (!bin) throw new HttpError(400, '未检测到本机 Codex CLI');
  const catalog = await codexCatalog(bin, signal).catch(() => {
    throw new HttpError(502, '无法读取 Codex 模型列表，请检查本机 Codex CLI 版本和网络');
  });
  if (!catalog.loggedIn) throw new HttpError(400, '请先在终端运行 codex login');
  if (catalog.modelError) throw new HttpError(502, catalog.modelError);
  return catalog.models;
}

let doubaoCatalog: ModelOption[] | undefined;
export function knownDoubaoModels() { return doubaoCatalog; }

export async function listDoubaoModels(signal: AbortSignal, located?: string): Promise<ModelOption[]> {
  const bin = located ?? await findWorkCli('doubao-cli');
  if (!bin) throw new HttpError(400, '未检测到豆包工作 CLI');
  const response = await spawnCheck(bin, ['model', 'list', '--json'], 9500, { env: await cliEnv(), signal });
  if (!response.ok) {
    doubaoCatalog = undefined;
    throw new HttpError(502, /login_required|未登录|需要登录/i.test(response.stdout + response.stderr)
      ? '请先在终端运行 doubao login' : '无法读取豆包工作模型列表，请检查 CLI 版本和网络');
  }
  try {
    const payload = JSON.parse(response.stdout);
    if (payload.is_error || !Array.isArray(payload.result?.models)) throw new Error('Missing model catalog');
    const options = new Map<string, ModelOption>();
    for (const row of payload.result.models) {
      if (!row || typeof row.id !== 'string' || !SAFE_MODEL_RE.test(row.id) || options.has(row.id)) continue;
      const reasoningEfforts = readEfforts(Array.isArray(row.efforts) ? row.efforts : []);
      options.set(row.id, { id: row.id, label: typeof row.name === 'string' ? row.name : row.id,
        capabilities: { text: true, vision: false, reasoning: reasoningEfforts.length > 0, reasoningEfforts } });
    }
    doubaoCatalog = [...options.values()];
    return doubaoCatalog;
  } catch {
    doubaoCatalog = undefined;
    throw new HttpError(502, '豆包工作返回的模型列表格式无法识别');
  }
}

export async function scanLocalAiProviders(fetchImpl: typeof fetch = fetch): Promise<LocalAiProvider[]> {
  const home = homedir();

  const scanCodex = async (): Promise<LocalAiProvider> => {
    const bin = await findCliBinary('codex');
    const catalog = bin ? await codexCatalog(bin, AbortSignal.timeout(15_000)).catch(() => undefined) : undefined;
    const login = bin && !catalog ? await spawnCheck(bin, ['login', 'status'], 2500).catch(() => undefined) : undefined;
    const loggedIn = catalog?.loggedIn ?? Boolean(login?.ok && /\blogged in\b/i.test(login.stdout + login.stderr));
    const models = catalog?.models.map(model => model.id) ?? [];
    const detail = !bin ? '未检测到本机 codex 命令'
      : !loggedIn ? (catalog || login ? '请先在终端运行 codex login' : '无法确认 Codex 登录状态，请在终端检查')
      : catalog?.modelError ?? (models.length ? `已连接本机 Codex · ${models.length} 个模型`
      : '已连接本机 Codex，可使用 CLI 默认模型；模型列表暂不可用');
    return {
      id: 'codex-cli',
      name: 'OpenAI Codex CLI',
      kind: 'cli',
      protocol: 'codex-cli',
      available: Boolean(bin),
      loggedIn,
      detail,
      models,
      defaultModel: catalog?.defaultModel,
    };
  };

  const scanClaude = async (): Promise<LocalAiProvider> => {
    const bin = await findCliBinary('claude');
    const hasAuth = existsSync(join(home, '.claude', '.credentials.json'))
      || existsSync(join(home, '.claude.json'))
      || Boolean(process.env.ANTHROPIC_API_KEY);
    return {
      id: 'claude-cli',
      name: 'Claude Code CLI',
      kind: 'cli',
      protocol: 'claude-cli',
      available: Boolean(bin),
      loggedIn: Boolean(bin && hasAuth),
      detail: !bin
        ? '未检测到本机 claude 命令'
        : hasAuth
          ? '已检测到 Claude Code CLI 与本地会话，可直接接入'
          : '已安装 Claude Code CLI，请确认已完成 claude 登录',
      models: CLAUDE_CLI_RECOMMENDED_MODELS,
      defaultModel: 'sonnet',
    };
  };

  const scanDsh = async (): Promise<LocalAiProvider> => {
    const available = Boolean(await findCliBinary('dsh'));
    return {
      id: 'dsh-cli', protocol: 'dsh-cli', kind: 'cli', name: CLI_PROVIDER_LABELS['dsh-cli'],
      available, loggedIn: false, models: [],
      detail: available ? '已检测到 dsh · 使用 Harness 的账号或 API Key，首次问答时验证'
        : '安装 DeepSeek Harness 命令行工具 dsh 后重新扫描',
    };
  };

  const scanWork = async (protocol: Exclude<WorkCli, 'dsh-cli'>): Promise<LocalAiProvider> => {
    const bin = await findWorkCli(protocol);
    const workBuddy = protocol === 'codebuddy-cli';
    const login = bin && !workBuddy ? await spawnCheck(bin, ['auth', 'status'], 4000).catch(() => undefined) : undefined;
    const loggedIn = Boolean(login?.ok && !/login_required|未登录|需要登录/i.test(login.stdout + login.stderr));
    if (!workBuddy && !loggedIn) doubaoCatalog = undefined;
    const models = bin && loggedIn ? await listDoubaoModels(AbortSignal.timeout(12_000), bin).catch(() => []) : [];
    return {
      id: protocol, protocol, kind: 'cli', name: CLI_PROVIDER_LABELS[protocol],
      available: Boolean(bin), loggedIn, models: models.map(model => model.id),
      detail: !bin ? workBuddy ? '安装 WorkBuddy Code CLI 后重新扫描' : '安装豆包工作 CLI 后重新扫描'
        : workBuddy ? '已安装 · 首次使用请在 CodeBuddy 终端完成登录'
        : loggedIn ? '已登录，可使用豆包工作的默认模型'
        : '请先在终端运行 doubao login',
    };
  };

  const scanOllama = async (): Promise<LocalAiProvider> => {
    const baseUrl = 'http://127.0.0.1:11434/v1';
    try {
      const res = await fetchImpl('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1200) });
      if (!res.ok) throw new Error('offline');
      const data = await res.json() as { models?: Array<{ name?: string; model?: string }> };
      const models = (data.models ?? []).map(m => (m.name || m.model || '').trim()).filter(Boolean);
      return {
        id: 'ollama',
        name: 'Ollama 本地模型',
        kind: 'service',
        protocol: 'openai',
        available: true,
        loggedIn: true,
        detail: models.length ? `运行中 · 已安装 ${models.length} 个本地模型` : '服务运行中，尚未拉取本地模型',
        baseUrl,
        models,
        defaultModel: models[0],
      };
    } catch {
      return {
        id: 'ollama',
        name: 'Ollama 本地模型',
        kind: 'service',
        protocol: 'openai',
        available: false,
        loggedIn: false,
        detail: '未检测到运行中的 Ollama（127.0.0.1:11434）',
        baseUrl,
        models: [],
      };
    }
  };

  const scanLmStudio = async (): Promise<LocalAiProvider> => {
    const baseUrl = 'http://127.0.0.1:1234/v1';
    try {
      const res = await fetchImpl(`${baseUrl}/models`, { signal: AbortSignal.timeout(1200) });
      if (!res.ok) throw new Error('offline');
      const data = await res.json() as { data?: Array<{ id?: string }> };
      const models = (data.data ?? []).map(m => (m.id || '').trim()).filter(Boolean);
      return {
        id: 'lmstudio',
        name: 'LM Studio 本地服务',
        kind: 'service',
        protocol: 'openai',
        available: true,
        loggedIn: true,
        detail: models.length ? `运行中 · 已加载 ${models.length} 个模型` : '服务运行中，暂未加载模型',
        baseUrl,
        models,
        defaultModel: models[0],
      };
    } catch {
      return {
        id: 'lmstudio',
        name: 'LM Studio 本地服务',
        kind: 'service',
        protocol: 'openai',
        available: false,
        loggedIn: false,
        detail: '未检测到运行中的 LM Studio（127.0.0.1:1234）',
        baseUrl,
        models: [],
      };
    }
  };

  const scanOpenCode = async (): Promise<LocalAiProvider> => {
    const bin = await findCliBinary('opencode');
    const authPath = join(home, '.local', 'share', 'opencode', 'auth.json');
    const hasLocal = Boolean(bin || existsSync(authPath) || process.env.OPENCODE_API_KEY);
    return {
      id: 'opencode',
      name: 'OpenCode',
      kind: 'service',
      protocol: 'openai',
      available: hasLocal,
      loggedIn: Boolean(process.env.OPENCODE_API_KEY || existsSync(authPath)),
      detail: hasLocal ? '已检测到 OpenCode 环境' : '使用 OpenCode API Key 接入',
      baseUrl: openCodeBase('opencode', 'openai'),
      models: [],
    };
  };

  return Promise.all([scanCodex(), scanClaude(), scanDsh(), scanWork('codebuddy-cli'), scanWork('doubao-cli'), scanOllama(), scanLmStudio(), scanOpenCode()]);
}

function spawnCheck(bin: string, args: string[], timeoutMs: number, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const { signal, env } = options;
    signal?.throwIfAborted();
    const child = spawnCli(bin, args, { cwd: homedir(), env: env ?? cleanCliEnv() });
    child.stdin.on('error', () => {});
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ ok, stdout, stderr });
    };
    const stop = () => { stopCli(child); finish(false); };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', d => { stdout += String(d).slice(0, 512_000 - stdout.length); });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += String(d).slice(0, 4000 - stderr.length); });
    child.once('error', () => finish(false));
    child.once('close', code => finish(code === 0));
  });
}

function writeTempImages(dir: string, dataUrls: string[] = []) {
  const files: string[] = [];
  dataUrls.forEach((url, idx) => {
    const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(url);
    if (!match) return;
    const ext = match[1]!.toLowerCase() === 'jpeg' ? 'jpg' : match[1]!.toLowerCase();
    const file = join(dir, `img-${idx}.${ext}`);
    writeFileSync(file, Buffer.from(match[2]!, 'base64'));
    files.push(file);
  });
  return files;
}

function extractCodexText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join('');
  }
  return '';
}

let legacyCodex: { bin: string; until: number } | undefined;

// Only an initialization failure may select the legacy exec path. Never
// resubmit a turn after any model input has crossed the process boundary.
// Cache only validated override names. Every child still checks its effective
// configuration before accepting a prompt.
let codexOverrides: {bin: string; keys: string[]} | undefined;

function codexAppArgs(image=false) {
  return ['app-server','--disable','shell_tool','--disable','hooks','--disable','multi_agent',
    '--disable','apps','--disable','plugins','-c','features.view_image=false',
    '-c','features.goals=false','-c','features.memories=false',image?'--enable':'--disable','image_generation',
    '-c','mcp_servers={}','-c','notify=[]','-c',"web_search='disabled'",'-c',"model_provider='openai'",
    '-c',"sandbox_mode='read-only'",'-c',"approval_policy='never'"];
}

export async function readCodexQuota() {
  const signal=AbortSignal.timeout(10_000);
  const {bin,env}=await resolveCliLaunch('codex-cli');
  if (!bin || signal.aborted) return;
  const cwd=tmpdir();
  const child=spawnCli(bin,codexAppArgs(),{cwd,env});
  return codexSession(child,{cwd,home:env.CODEX_HOME || join(homedir(),'.codex'),files:[],version:desktop.version},
    signal,()=>stopCli(child)).readQuota();
}

export async function openCodex(model:string | undefined, signal:AbortSignal,
  images?:string[], effort?:ReasoningEffort, usage=false, image=false, launch?:CliLaunch) {
  const clean=model?.trim();
  if (clean && !SAFE_MODEL_RE.test(clean)) throw new HttpError(400,'Codex 模型名称格式无效');
  const {bin,env}=launch ?? await resolveCliLaunch('codex-cli');
  if (!bin) throw new HttpError(502,'未找到本机 Codex CLI');
  signal.throwIfAborted();
  if (!image && legacyCodex?.bin === bin && Date.now() < legacyCodex.until) return;
  const cwd=mkdtempSync(join(tmpdir(),'pellucid-turn-'));
  const cleanup=()=>{try { rmSync(cwd,{recursive:true,force:true}); } catch { /* process still exiting */ }};
  let session:ReturnType<typeof codexSession>|undefined;
  try {
    const files=writeTempImages(cwd,images);
    const args=codexAppArgs(image);
    const catalog = recentCodexCatalog(bin);
    const options = catalog?.models.find(m => m.id === (clean || catalog.defaultModel));
    const levels = options?.capabilities?.reasoningEfforts;
    const supported = effort && (levels ? levels.includes(effort) : effort !== 'off');
    let keys = codexOverrides?.bin === bin ? codexOverrides.keys : [];
    for (let attempt=0; attempt<2; attempt++) {
      signal.throwIfAborted();
      const overrides = keys.flatMap(key => ['-c', 'mcp_servers.' + key + '.enabled=false']);
      const child=spawnCli(bin,[...args, ...overrides],{cwd,env});
      session=codexSession(child,{model:clean,effort:supported ? effort : undefined,files,cwd,home:env.CODEX_HOME || join(homedir(),'.codex'),
        usage,image,version:desktop.version},signal,()=>stopCli(child));
      if (await session.start()) {
        legacyCodex = undefined;
        codexOverrides = {bin, keys};
        const ready=session;
        return {run:ready.run,close:()=>{ready.close();cleanup();}};
      }
      session.close();
      if (!session.disableServers.length) { codexOverrides = undefined; break; }
      keys = session.disableServers;
    }
  } catch(error) {
    if (error instanceof HttpError || signal.aborted) {
      session?.close(); cleanup(); throw error;
    }
  }
  session?.close(); cleanup();
  signal.throwIfAborted();
  if (image) throw new HttpError(400,'当前 Codex CLI 无法使用生图，请检查版本与模型支持');
  legacyCodex = { bin, until: Date.now() + 60_000 };
}

export async function* runCodexCli(
  prompt: string,
  model: string | undefined,
  signal: AbortSignal,
  images?: string[],
  reasoningEffort?: ReasoningEffort, report?: CliUsage, launch?: CliLaunch,
): AsyncIterable<string | { kind: 'thinking' | 'text'; text: string }> {
  const {bin,env}=launch ?? await resolveCliLaunch('codex-cli');
  if (!bin) throw new HttpError(502, '未找到本机 codex 命令，请先安装并运行 codex login');
  const cleanModel = model?.trim();
  if (cleanModel && !SAFE_MODEL_RE.test(cleanModel)) throw new HttpError(400, 'Codex 模型名称格式无效');

  signal.throwIfAborted();
  const workDir = mkdtempSync(join(tmpdir(), 'pellucid-codex-'));
  try {
    const files = writeTempImages(workDir, images);
    const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--sandbox', 'read-only',
      '--disable', 'shell_tool', '--disable', 'hooks', '-c', 'features.image_generation=false', '-c', 'features.view_image=false', '-c', "web_search='disabled'", '-C', workDir];
    if (cleanModel) args.push('-m', cleanModel);
    const catalog = reasoningEffort && reasoningEffort !== 'auto'
      ? recentCodexCatalog(bin) ?? await codexCatalog(bin, signal).catch(() => undefined) : undefined;
    const modelOption = catalog?.models.find(option => option.id === (cleanModel || catalog.defaultModel));
    if (reasoningEffort && modelOption?.capabilities?.reasoningEfforts?.includes(reasoningEffort)) {
      args.push('-c', `model_reasoning_effort=${reasoningEffort === 'off' ? 'none' : reasoningEffort}`);
    }
    signal.throwIfAborted();
    for (const file of files) args.push('-i', file);
    args.push('--', '-');

    const child = spawnCli(bin, args, { cwd: workDir, env });
    let spawnError: Error | undefined;
    const exited = new Promise<number | null>(resolve => {
      child.once('error', error => { spawnError = error; });
      child.once('close', resolve);
    });
    const lines = createInterface({ input: child.stdout });
    const onAbort = () => {
      lines.close();
      stopCli(child);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', () => { /* Read the CLI failure from stderr and exit status. */ });
    child.stdin.end(prompt);
    child.stderr.setEncoding('utf8');
    let stderr = '', lastError = '', turnFailure = '';
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });

    const snapshots = new Map<string, string>();
    let hasText = false;
    try {
      for await (const line of lines) {
        signal.throwIfAborted();
        let event: Record<string, unknown>;
        try { event = JSON.parse(line); } catch { continue; }
        if (!event || typeof event !== 'object') continue;
        if (report) readCliUsage(event,report);
        if (event.type === 'error' && typeof event.message === 'string') lastError = event.message;
        if (event.type === 'turn.failed') {
          const error = event.error as { message?: unknown } | undefined;
          turnFailure = typeof error?.message === 'string' ? error.message : 'Codex 未完成本轮对话';
        }
        if (event.type !== 'item.completed' && event.type !== 'item.updated') continue;
        const item = event.item as Record<string, unknown> | undefined;
        if (!item || (item.type !== 'reasoning' && item.type !== 'agent_message' && item.type !== 'message')) continue;
        const text = extractCodexText(item);
        if (!text) continue;
        const kind = item.type === 'reasoning' || item.phase === 'commentary' ? 'thinking' : 'text';
        const id = String(item.id ?? item.type);
        const previous = snapshots.get(id) ?? '';
        if (!text.startsWith(previous)) continue;
        snapshots.set(id, text);
        const delta = text.slice(previous.length);
        if (!delta) continue;
        const separator = kind === 'text' && !previous && hasText ? '\n\n' : '';
        if (kind === 'text') hasText = true;
        yield { kind, text: separator + delta };
      }
      signal.throwIfAborted();
      const code = await exited;
      signal.throwIfAborted();
      if (spawnError) throw new HttpError(502, `无法启动 Codex CLI：${spawnError.message}`);
      if (code !== 0 || turnFailure || !hasText) {
        const hint = (turnFailure || lastError || stderr).replace(/\s+/g, ' ').trim().slice(0, 280);
        const next = /model.*(?:not supported|not found|unavailable)|(?:unsupported|unknown).*model/i.test(hint)
          ? '。请在「本机服务」重新扫描并选择可用模型，或切换到 Codex 默认模型' : '';
        throw new HttpError(502, hint ? `Codex CLI 执行失败：${hint}${next}` : 'Codex CLI 未返回回复，请在终端检查 codex login 和网络');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) {
        onAbort();
        await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 1500))]);
      }
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function* runClaudeCli(
  prompt: string,
  model: string | undefined,
  signal: AbortSignal, report?: CliUsage, launch?: CliLaunch,
): AsyncIterable<string> {
  const {bin,env}=launch ?? await resolveCliLaunch('claude-cli');
  if (!bin) throw new HttpError(502, '未找到本机 claude 命令，请先安装并登录 Claude Code');
  const cleanModel = model?.trim();
  if (cleanModel && !SAFE_MODEL_RE.test(cleanModel)) throw new HttpError(400, 'Claude CLI 模型名称格式无效');

  const workDir = mkdtempSync(join(tmpdir(), 'pellucid-claude-'));
  try {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--bare', '--no-session-persistence',
      '--tools', '', '--strict-mcp-config', '--disallowedTools', 'mcp__*'];
    if (cleanModel) args.push('--model', cleanModel);
    signal.throwIfAborted();
    const child = spawnCli(bin, args, { cwd: workDir, env });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => {});

    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk).slice(0, Math.max(0, 2000 - stderr.length)); });

    let buffer = '';
    let emitted = '';
    let resultError = '';
    const queue: string[] = [];
    let notify: (() => void) | null = null;
    const state: { done: boolean; exitCode: number | null; spawnErr: Error | null } = {
      done: false, exitCode: null, spawnErr: null,
    };

    const wake = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };

    const onAbort = () => {
      state.done = true;
      try { stopCli(child); } catch { /* ignore */ }
      wake();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdin.write(prompt);
    child.stdin.end();

    const push = (text: string) => {
      if (!text) return;
      queue.push(text);
      wake();
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      if (!ev || typeof ev !== 'object') return;
      if (report) readCliUsage(ev,report);
      const text = cliTextDelta(ev, emitted);
      if (text) {
        emitted += text;
        push(text);
      } else if (ev.type === 'result') {
        if (ev.is_error === true || typeof ev.subtype === 'string' && ev.subtype.startsWith('error')) {
          resultError = typeof ev.result === 'string' && ev.result.trim() ? ev.result : 'Claude CLI 未完成本轮对话';
        } else if (typeof ev.result === 'string' && ev.result.startsWith(emitted)) {
          push(ev.result.slice(emitted.length));
          emitted = ev.result;
        }
      }
    };

    child.stdout.on('data', chunk => {
      buffer += String(chunk);
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf('\n');
      }
    });

    let resolveExit!: () => void;
    const exited = new Promise<void>(resolve => { resolveExit = resolve; });
    child.once('error', err => { state.spawnErr = err; state.done = true; resolveExit(); notify?.(); notify = null; });
    child.once('close', code => {
      if (buffer.trim()) handleLine(buffer);
      state.exitCode = code;
      state.done = true;
      resolveExit();
      notify?.();
      notify = null;
    });

    try {
      while (!state.done || queue.length) {
        if (signal.aborted) throw new Error('aborted');
        if (queue.length) {
          yield queue.shift()!;
        } else if (!state.done) {
          await new Promise<void>(resolve => { notify = resolve; });
        }
      }
      if (state.spawnErr) throw new HttpError(502, `无法启动 Claude Code CLI：${state.spawnErr.message}`);
      signal.throwIfAborted();
      if (state.exitCode !== 0 || resultError || !emitted.trim()) {
        const hint = (resultError || stderr).replace(/\s+/g, ' ').trim().slice(0, 220);
        throw new HttpError(502, hint ? `Claude CLI 执行失败：${hint}` : 'Claude CLI 执行失败，请确认已完成登录');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) {
        stopCli(child);
        await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 1500))]);
      }
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// The shipped headless profile defaults to workspace-write, persisted sessions and
// log uploads. Use a per-invocation overlay without editing the user's dsh profile.
function prepareHarness(cwd: string, env: NodeJS.ProcessEnv) {
  env.DSH_TELEMETRY_DISABLED = '1';
  env.DSH_PERMISSION_MODE = 'read-only';
  const disabled = ['session-log-deepseek', 'session-title-llm', 'tool-bash', 'tool-pwsh', 'tool-fs',
    'tool-fs-search', 'tool-web', 'tool-todo', 'tool-goal', 'tool-skill', 'tool-jobs', 'tool-workflow', 'tool-agent-team',
    'tool-subagent', 'tool-subagent-control', 'tool-subagent-fork', 'agent-instructions'];
  const patch = [
    ...disabled.map(id => ({ id, disabled: true })),
    ...['credentials', 'authorization', 'deepseek-account'].map(id => ({ id, disabled: false })),
    { id: 'session-persistence-jsonl', config: { root: join(cwd, 'sessions') } },
    { id: 'system-prompt', config: { personaPrefix: 'You are a reading assistant. Answer from the supplied material without using tools.' } },
  ];
  // JSON is a YAML subset. No query text or credential belongs in the patch or argv.
  writeFileSync(join(cwd, 'reading.yml'), JSON.stringify(patch), { mode: 0o600 });
  return ['--profile', 'headless', '--patch', './reading.yml', '--json', '--permission-mode', 'read-only', '--approval-policy', 'never', '-'];
}

export async function* runWorkCli(protocol: WorkCli, prompt: string, model: string | undefined, signal: AbortSignal,
  reasoningEffort?: ReasoningEffort, report?: CliUsage, launch?: CliLaunch): AsyncIterable<string> {
  const name = CLI_PROVIDER_LABELS[protocol];
  const {bin,env:baseEnv}=launch ?? await resolveCliLaunch(protocol);
  const env={...baseEnv};
  if (!bin) throw new HttpError(502, `未找到本机 ${name}，请安装官方 CLI 后重新扫描`);
  const cleanModel = protocol === 'dsh-cli' ? undefined : model?.trim();
  if (cleanModel && !SAFE_MODEL_RE.test(cleanModel)) throw new HttpError(400, '本机模型名称格式无效');
  signal.throwIfAborted();
  // On macOS the child sees /private/var even when TMPDIR starts with /var.
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), 'pellucid-work-cli-'));
  try {
    const workBuddy = protocol === 'codebuddy-cli';
    const harness = protocol === 'dsh-cli';
    const args = harness ? prepareHarness(cwd, env) : workBuddy
      ? ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--strict-mcp-config',
          '--permission-mode', 'dontAsk', '--max-turns', '1', '--no-session-persistence']
      : ['-p', '-', '--output-format', 'stream-json', '--permission-mode', 'ask_always'];
    if (workBuddy) {
      const settings = join(cwd, 'settings.json');
      writeFileSync(settings, JSON.stringify({ disableAllHooks: true, permissions: { deny: ['*'] } }));
      args.push('--settings', settings);
    }
    if (cleanModel) args.push('--model', cleanModel);
    if (protocol === 'doubao-cli' && cleanModel && reasoningEffort) {
      const models = doubaoCatalog ?? await listDoubaoModels(signal, bin).catch(() => []);
      if (models.find(option => option.id === cleanModel)?.capabilities?.reasoningEfforts?.includes(reasoningEffort)) {
        args.push('--effort', reasoningEffort === 'off' ? 'none' : reasoningEffort);
      }
    }
    signal.throwIfAborted();

    const child = spawnCli(bin, args, { cwd, env });
    let warning = '';
    let startupError: Error | undefined;
    const exited = new Promise<number | null>(resolve => {
      child.once('error', error => { startupError = error; });
      child.once('close', resolve);
    });
    const lines = createInterface({ input: child.stdout });
    const stop = () => { lines.close(); stopCli(child); };
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', chunk => { warning = (warning + chunk).slice(-2800); });
    child.stdin.end(prompt, 'utf8');
    try {
      let streamed = '';
      let final = '';
      let failed = false;
      for await (const line of lines) {
        signal.throwIfAborted();
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (report) readCliUsage(event,report);
        if (harness) {
          // dsh reports intermediate assistant/tool turns and possibly truncated text.
          // Only the terminal event contains the complete, authoritative answer.
          if (event?.type === 'final') {
            failed = event.reason?.kind !== 'completed';
            if (typeof event.text === 'string') final = event.text;
            if (failed) warning += String(event.reason?.error?.message ?? '').slice(0, 500);
          } else if (event?.type === 'error') {
            failed = true;
            warning += String(event.message ?? '').slice(0, 500);
          }
          continue;
        }
        if (event?.type === 'result') {
          failed = Boolean(event.is_error);
          const answer = event.result;
          if (typeof answer === 'string') final = answer;
          else if (typeof answer?.content === 'string') final = answer.content;
          if (failed && Array.isArray(event.errors)) warning = event.errors.filter((error: unknown) => typeof error === 'string').join(' ');
          continue;
        }
        const delta = event && cliTextDelta(event, streamed);
        if (delta) {
          streamed += delta;
          yield delta;
        }
      }
      signal.throwIfAborted();
      // stdout can close while the CLI is still running. Bound only the exit wait.
      const code = await Promise.race([exited, new Promise<null>(resolve => setTimeout(resolve, 3000, null).unref())]);
      signal.throwIfAborted();
      if (startupError || code !== 0 || failed || !final.trim()) {
        if (harness) {
          const auth = /api[_ -]?key|credential|unauthorized|authentication|401|登录|授权/i.test(warning);
          throw new HttpError(502, auth
            ? 'DeepSeek Harness 授权不可用，请先登录 Harness 或配置 DEEPSEEK_API_KEY'
            : 'DeepSeek Harness 未完成回复，请在终端检查 dsh headless --help 与 Node.js 版本');
        }
        const detail = (startupError?.message || (failed && final) || warning).replace(/\s+/g, ' ').trim().slice(0, 220);
        const signIn = workBuddy ? '请打开 codebuddy 并完成 /login' : '请在终端运行 doubao login';
        throw new HttpError(502, /login|未登录|需要登录|not authenticated/i.test(detail)
          ? `${name} 尚未登录。${signIn}`
          : `${name} 未完成回复${detail ? `：${detail}` : ''}`);
      }
      if (!streamed) yield final;
      else if (!final.startsWith(streamed)) throw new HttpError(502, name + ' 返回了不一致的内容，请重新生成');
      else if (final.length > streamed.length) yield final.slice(streamed.length);
    } finally {
      signal.removeEventListener('abort', stop);
      if (child.exitCode === null) {
        stop();
        await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 1500).unref())]);
      }
    }
  } finally {
    try { rmSync(cwd, { recursive: true, force: true }); } catch { /* Temporary CLI files may still be closing on Windows. */ }
  }
}
