import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalAiProvider, ReasoningEffort } from '../../shared/protocol.ts';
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
    const res = await execQuick('where.exe', [name], 1500);
    if (res.ok) {
      const candidates = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const exe = candidates.find(p => p.toLowerCase().endsWith('.exe'));
      const cmd = candidates.find(p => p.toLowerCase().endsWith('.cmd'));
      if (exe) return exe;
      if (cmd) return cmd;
      if (candidates[0]) return candidates[0];
    }
    const npmCmd = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm', `${name}.cmd`);
    if (existsSync(npmCmd)) return npmCmd;
    return null;
  }
  const res = await execQuick('which', [name], 1500);
  return res.ok ? res.stdout.trim().split(/\r?\n/)[0] || null : null;
}

function readCodexConfigModel(): string | undefined {
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  try {
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, 'utf8');
    const match = text.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m);
    const val = match?.[1]?.trim();
    return val && SAFE_MODEL_RE.test(val) ? val : undefined;
  } catch {
    return undefined;
  }
}

function inspectCodexAuthFile(): { exists: boolean; mode?: 'chatgpt' | 'api-key' } {
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
  try {
    if (!existsSync(path)) return { exists: false };
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return { exists: false };
    if (parsed.tokens && typeof parsed.tokens === 'object') return { exists: true, mode: 'chatgpt' };
    if (typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim()) return { exists: true, mode: 'api-key' };
    return { exists: true };
  } catch {
    return { exists: false };
  }
}

export const CODEX_RECOMMENDED_MODELS = ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5-codex', 'gpt-5', 'o3'];
export const CLAUDE_CLI_RECOMMENDED_MODELS = ['sonnet', 'opus', 'haiku'];

export async function scanLocalAiProviders(fetchImpl: typeof fetch = fetch): Promise<LocalAiProvider[]> {
  const home = homedir();

  const scanCodex = async (): Promise<LocalAiProvider> => {
    const bin = await findCliBinary('codex');
    const configModel = readCodexConfigModel();
    const models = [...new Set([...(configModel ? [configModel] : []), ...CODEX_RECOMMENDED_MODELS])];
    if (!bin) {
      return {
        id: 'codex-cli',
        name: 'OpenAI Codex CLI',
        kind: 'cli',
        protocol: 'codex-cli',
        available: false,
        loggedIn: false,
        detail: '未检测到本机 codex 命令',
        models,
      };
    }
    const auth = inspectCodexAuthFile();
    let loggedIn = Boolean(auth.mode);
    let detail = auth.mode === 'chatgpt'
      ? '已检测到本机 ChatGPT 登录态，可直接免 Key 接入'
      : auth.mode === 'api-key'
        ? '已检测到本机 Codex API 凭据，可直接接入'
        : '已安装 Codex CLI';
    if (!loggedIn) {
      const status = await spawnCheck(bin, ['login', 'status'], 2000);
      const out = `${status.stdout}\n${status.stderr}`;
      if (status.ok && /logged in/i.test(out)) {
        loggedIn = true;
        detail = '已检测到本机 Codex 登录态，可直接免 Key 接入';
      } else {
        detail = '已安装 Codex CLI，但尚未检测到登录态（请先运行 codex login）';
      }
    }
    return {
      id: 'codex-cli',
      name: 'OpenAI Codex CLI',
      kind: 'cli',
      protocol: 'codex-cli',
      available: true,
      loggedIn,
      detail,
      models,
      defaultModel: configModel || 'gpt-5.4',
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
      name: 'OpenCode Zen',
      kind: 'service',
      protocol: 'openai',
      available: hasLocal,
      loggedIn: Boolean(process.env.OPENCODE_API_KEY || existsSync(authPath)),
      detail: hasLocal
        ? '已检测到 OpenCode 环境；接入 Claude 模型请选 Anthropic 协议，GPT/开源模型选 OpenAI 协议'
        : '可使用 OpenCode Zen 网关（https://opencode.ai/zen/v1）',
      baseUrl: 'https://opencode.ai/zen/v1',
      models: [],
    };
  };

  return Promise.all([scanCodex(), scanClaude(), scanOllama(), scanLmStudio(), scanOpenCode()]);
}

function spawnCheck(bin: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, args, { windowsHide: true, shell: useShell, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, stdout, stderr }); }, timeoutMs);
    child.stdout?.on('data', d => { stdout += String(d); });
    child.stderr?.on('data', d => { stderr += String(d); });
    child.once('error', () => { clearTimeout(timer); resolve({ ok: false, stdout, stderr }); });
    child.once('close', code => { clearTimeout(timer); resolve({ ok: code === 0, stdout, stderr }); });
  });
}

function writeTempImages(dataUrls?: string[]): { dir?: string; files: string[] } {
  if (!dataUrls?.length) return { files: [] };
  const dir = mkdtempSync(join(tmpdir(), 'pellucid-cli-img-'));
  const files: string[] = [];
  dataUrls.forEach((url, idx) => {
    const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(url);
    if (!match) return;
    const ext = match[1]!.toLowerCase() === 'jpeg' ? 'jpg' : match[1]!.toLowerCase();
    const file = join(dir, `img-${idx}.${ext}`);
    writeFileSync(file, Buffer.from(match[2]!, 'base64'));
    files.push(file);
  });
  return { dir, files };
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

export async function* runCodexCli(
  prompt: string,
  model: string | undefined,
  signal: AbortSignal,
  images?: string[],
  reasoningEffort?: ReasoningEffort,
): AsyncIterable<string | { kind: 'thinking' | 'text'; text: string }> {
  const bin = await findCliBinary('codex');
  if (!bin) throw new HttpError(502, '未找到本机 codex 命令，请先安装并运行 codex login');
  const cleanModel = model?.trim();
  if (cleanModel && !SAFE_MODEL_RE.test(cleanModel)) throw new HttpError(400, 'Codex 模型名称格式无效');

  const workDir = mkdtempSync(join(tmpdir(), 'pellucid-codex-'));
  const { dir: imgDir, files: imgFiles } = writeTempImages(images);
  try {
    const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-C', workDir];
    if (cleanModel) args.push('-m', cleanModel);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort=${reasoningEffort}`);
    for (const file of imgFiles) args.push('-i', file);
    args.push('-');

    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, args, {
      cwd: workDir,
      windowsHide: true,
      shell: useShell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const onAbort = () => { child.kill(); };
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdin.write(prompt);
    child.stdin.end();

    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk).slice(0, 2000 - stderr.length); });

    let buffer = '';
    let emitted = '';
    let emittedReason = '';
    const queue: Array<string | { kind: 'thinking' | 'text'; text: string }> = [];
    let notify: (() => void) | null = null;
    const state: { done: boolean; exitCode: number | null; spawnErr: Error | null } = {
      done: false, exitCode: null, spawnErr: null,
    };

    const push = (chunk: string | { kind: 'thinking' | 'text'; text: string }) => {
      if (typeof chunk === 'string' ? !chunk : !chunk.text) return;
      queue.push(chunk);
      notify?.();
      notify = null;
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      const type = String(ev.type || '');
      if (type === 'item.completed' || type === 'item.updated') {
        const item = ev.item as Record<string, unknown> | undefined;
        if (item && item.type === 'reasoning') {
          const rText = extractCodexText(item);
          if (rText && rText.startsWith(emittedReason)) {
            const delta = rText.slice(emittedReason.length);
            emittedReason = rText;
            push({ kind: 'thinking', text: delta });
          } else if (rText && !emittedReason) {
            emittedReason = rText;
            push({ kind: 'thinking', text: rText });
          }
        } else if (item && (item.type === 'agent_message' || item.type === 'message')) {
          const text = extractCodexText(item);
          if (text) {
            if (text.startsWith(emitted)) {
              const delta = text.slice(emitted.length);
              emitted = text;
              push({ kind: 'text', text: delta });
            } else if (!emitted) {
              emitted = text;
              push({ kind: 'text', text });
            }
          }
        }
      } else if (type === 'agent_message_delta' && typeof ev.delta === 'string') {
        emitted += ev.delta;
        push({ kind: 'text', text: ev.delta });
      } else if (type === 'error' && typeof ev.message === 'string') {
        stderr = ev.message;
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

    child.once('error', err => { state.spawnErr = err; state.done = true; notify?.(); notify = null; });
    child.once('close', code => {
      if (buffer.trim()) handleLine(buffer);
      state.exitCode = code;
      state.done = true;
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
      if (state.spawnErr) throw new HttpError(502, `无法启动 Codex CLI：${state.spawnErr.message}`);
      if (state.exitCode !== 0 && !emitted) {
        const hint = stderr.replace(/\s+/g, ' ').trim().slice(0, 220);
        throw new HttpError(502, hint ? `Codex CLI 执行失败：${hint}` : 'Codex CLI 执行失败，请确认已完成 codex login');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) child.kill();
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (imgDir) try { rmSync(imgDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function* runClaudeCli(
  prompt: string,
  model: string | undefined,
  signal: AbortSignal,
): AsyncIterable<string> {
  const bin = await findCliBinary('claude');
  if (!bin) throw new HttpError(502, '未找到本机 claude 命令，请先安装并登录 Claude Code');
  const cleanModel = model?.trim();
  if (cleanModel && !SAFE_MODEL_RE.test(cleanModel)) throw new HttpError(400, 'Claude CLI 模型名称格式无效');

  const workDir = mkdtempSync(join(tmpdir(), 'pellucid-claude-'));
  try {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (cleanModel) args.push('--model', cleanModel);
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, args, {
      cwd: workDir,
      windowsHide: true,
      shell: useShell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const onAbort = () => { child.kill(); };
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdin.write(prompt);
    child.stdin.end();

    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk).slice(0, 2000 - stderr.length); });

    let buffer = '';
    let emitted = '';
    const queue: string[] = [];
    let notify: (() => void) | null = null;
    const state: { done: boolean; exitCode: number | null; spawnErr: Error | null } = {
      done: false, exitCode: null, spawnErr: null,
    };

    const push = (text: string) => {
      if (!text) return;
      queue.push(text);
      notify?.();
      notify = null;
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
        const content = (ev.message as { content?: unknown }).content;
        if (Array.isArray(content)) {
          const text = content
            .map(part => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string'
              ? (part as { text: string }).text : ''))
            .join('');
          if (text && text.startsWith(emitted)) {
            const delta = text.slice(emitted.length);
            emitted = text;
            push(delta);
          } else if (text && !emitted) {
            emitted = text;
            push(text);
          }
        }
      } else if (ev.type === 'result' && typeof ev.result === 'string' && !emitted) {
        emitted = ev.result;
        push(ev.result);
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

    child.once('error', err => { state.spawnErr = err; state.done = true; notify?.(); notify = null; });
    child.once('close', code => {
      if (buffer.trim()) handleLine(buffer);
      state.exitCode = code;
      state.done = true;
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
      if (state.exitCode !== 0 && !emitted) {
        const hint = stderr.replace(/\s+/g, ' ').trim().slice(0, 220);
        throw new HttpError(502, hint ? `Claude CLI 执行失败：${hint}` : 'Claude CLI 执行失败，请确认已完成登录');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) child.kill();
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
