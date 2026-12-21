/**
 * LarkCliManager + feishu device-auth routes tests
 *
 * 覆盖（需求 §5 + 2026-10 闭环补齐）：
 * - npm 不可用分支（installOrUpdateLarkCli → npm_not_found，不 spawn）
 * - install 成功 + `--version` 验证；npm 失败分类
 * - startDeviceAuth JSON 容错解析（日志前缀 / 尾随杂行）
 * - completeDeviceAuth deviceCode 校验（不 spawn 子进程）
 * - 单例进行中标记：重复 start 返回 409 语义冲突；complete 后清除
 * - complete 绕过 LarkCliClient 串行队列（直接 execFile）+ 超时契约
 * - config init 通道（安装→配置→认证闭环的中间环）：URL 流式提取 /
 *   单例 409 / 成功与失败退出 / 无进行中流程 400
 * - 路由层关键路径（status / install npm_not_found / start 409 / complete 400 /
 *   config-init 两端点）
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const { Hono } = require('hono');

// ---------------------------------------------------------------------------
// child_process mock：promisify 兼容（callback 最后一位），handler 可逐用例注入
// ---------------------------------------------------------------------------

type ExecHandlerResult = {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
};

const { execFileMock, setExecHandler } = vi.hoisted(() => {
  type Handler = (file: string, args: string[]) => ExecHandlerResult | Promise<ExecHandlerResult>;
  let handler: Handler = () => ({ stdout: '' });
  return {
    execFileMock: vi.fn(
      (
        file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
      ) => {
        Promise.resolve()
          .then(() => handler(file, args))
          .then((result) => {
            callback(result?.error ?? null, {
              stdout: result?.stdout ?? '',
              stderr: result?.stderr ?? '',
            });
          })
          .catch((error) => callback(error as Error));
      },
    ),
    setExecHandler: (next: Handler) => {
      handler = next;
    },
  };
});

vi.mock('child_process', () => ({ execFile: execFileMock, spawn: spawnMock }));

// ---------------------------------------------------------------------------
// spawn mock：config init 通道用（流式 stdout/stderr + close 事件）。用
// EventEmitter 模拟 ChildProcess 的最小面（manager 只用 .on('data')/
// .on('close')/.kill）。
// ---------------------------------------------------------------------------
class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): void {
    this.killed = true;
  }
}

const { spawnMock, setSpawnFactory } = vi.hoisted(() => {
  type FakeLike = Record<string, unknown>;
  let factory: () => FakeLike = () => {
    throw new Error('spawn factory not configured');
  };
  return {
    spawnMock: vi.fn(() => factory()),
    setSpawnFactory: (next: () => FakeLike) => {
      factory = next;
    },
  };
});

import {
  LarkCliManager,
  LarkCliManagerError,
  parseLenientDeviceAuthJson,
} from '../src/modules/lark-cli-manager.js';
import { feishuRoutes } from '../src/routes/feishu.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpRoot: string;

function makeBinDir(withNpm: boolean, withLarkCli = false): string {
  const binDir = path.join(tmpRoot, withNpm ? 'bin' : 'empty-bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (withNpm) {
    fs.writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\n', { mode: 0o755 });
  }
  if (withLarkCli) {
    fs.writeFileSync(path.join(binDir, 'lark-cli'), '#!/usr/bin/env node\n', { mode: 0o755 });
  }
  return binDir;
}

function createManager(options: {
  binDir?: string;
  platform?: NodeJS.Platform;
  authReadiness?: Record<string, unknown>;
  config?: Record<string, unknown>;
} = {}) {
  const client = {
    checkAuthReady: vi.fn(
      async () =>
        options.authReadiness ?? {
          ready: false,
          error: '未认证，请执行 lark-cli auth login',
        },
    ),
  };
  const config = {
    requiredScopes: ['wiki:node:retrieve', 'offline_access'],
    ...options.config,
  };
  const configManager = {
    getConfig: vi.fn(() => config),
    load: vi.fn(async () => config),
  };
  const manager = new LarkCliManager(client, configManager, {
    platform: options.platform ?? 'darwin',
    env: { PATH: options.binDir ?? path.join(tmpRoot, 'empty-bin') },
    homeDir: tmpRoot,
  });
  return { manager, client, configManager };
}

describe('getToolStatus latest version query', () => {
  it('surfaces latestLarkCliVersion from npm view and soft-fails to undefined', async () => {
    const binDir = makeBinDir(true);
    const client = {
      checkAuthReady: vi.fn(async () => ({
        ready: true,
        larkCliVersion: 'lark-cli version 1.0.89',
      })),
    };
    const configManager = {
      getConfig: vi.fn(() => ({ requiredScopes: ['offline_access'] })),
      load: vi.fn(async () => ({ requiredScopes: ['offline_access'] })),
    };
    const manager = new LarkCliManager(client, configManager, {
      platform: 'darwin',
      env: { PATH: binDir },
      homeDir: tmpRoot,
    });

    // 1. npm view 成功：输出裸版本号
    setExecHandler((file, args) => {
      if (args.includes('view')) return { stdout: '1.0.93\n', stderr: '' };
      throw new Error(`unexpected call: ${file} ${args.join(' ')}`);
    });
    const ok = await manager.getToolStatus();
    expect(ok.larkCliVersion).toBe('lark-cli version 1.0.89');
    expect(ok.latestLarkCliVersion).toBe('1.0.93');

    // 2. npm view 失败（网络/registry）：软缺省，不影响状态
    setExecHandler((file, args) => {
      if (args.includes('view')) {
        const error = new Error('Command failed: npm view') as Error & { stderr: string };
        error.stderr = 'network unreachable';
        return { error };
      }
      throw new Error(`unexpected call: ${file} ${args.join(' ')}`);
    });
    const degraded = await manager.getToolStatus();
    expect(degraded.latestLarkCliVersion).toBeUndefined();
    expect(degraded.larkCliInstalled).toBe(true);
  });
});

const AUTH_COMPLETE_JSON = JSON.stringify({ event: 'authorization_complete', user_open_id: 'ou-new', user_name: '新账号' });

const DEVICE_AUTH_JSON =
  '{"device_code":"dc-123","expires_in":600,"verification_url":"https://open.feishu.cn/device-verify?dc=dc-123","hint":"agent instructions, ignore"}';

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-sync-lark-cli-manager-'));
  vi.clearAllMocks();
  setExecHandler(() => ({ error: new Error('unexpected execFile call'), stdout: '' }));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// parseLenientDeviceAuthJson
// ---------------------------------------------------------------------------

describe('parseLenientDeviceAuthJson', () => {
  it('parses JSON with log prefix, ANSI codes and trailing junk', () => {
    const raw = '\u001b[32mINFO starting device flow\u001b[0m\n'
      + DEVICE_AUTH_JSON
      + '\nprogress: done';
    expect(parseLenientDeviceAuthJson(raw)).toMatchObject({
      device_code: 'dc-123',
      expires_in: 600,
      verification_url: 'https://open.feishu.cn/device-verify?dc=dc-123',
    });
  });

  it('rejects output without any JSON object', () => {
    try {
      parseLenientDeviceAuthJson('纯文本输出，没有 JSON');
      throw new Error('expected parse to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(LarkCliManagerError);
      expect((error as LarkCliManagerError).code).toBe('parse_failed');
    }
  });
});

// ---------------------------------------------------------------------------
// installOrUpdateLarkCli
// ---------------------------------------------------------------------------

describe('installOrUpdateLarkCli', () => {
  it('finds the Windows user prefix after a permission retry with a spaced path', async () => {
    const homeDir = path.join(tmpRoot, 'Test User');
    const prefix = path.join(homeDir, '.npm-global');
    const shim = path.join(prefix, 'lark-cli.cmd');
    const { client, configManager } = createManager();
    const manager = new LarkCliManager(client, configManager, {
      platform: 'win32', homeDir, env: { PATH: makeBinDir(true) },
    });
    setExecHandler((file, args) => {
      if (args.includes('--prefix')) {
        fs.mkdirSync(prefix, { recursive: true });
        fs.writeFileSync(shim, '@echo off', { mode: 0o755 });
        return { stdout: 'installed' };
      }
      if (args.includes('install')) return { error: new Error('EPERM') };
      return file === `"${shim}"` ? { stdout: '1.0.97' } : { error: new Error('wrong shim') };
    });
    await expect(manager.installOrUpdateLarkCli()).resolves.toMatchObject({ ok: true, version: '1.0.97' });
    expect(execFileMock.mock.calls[1][1]).toContain(`"${prefix}"`);
  });

  it('reports an empty-output timeout without repeating the failed command', async () => {
    const { manager } = createManager({ binDir: makeBinDir(true) });
    setExecHandler(() => ({ error: Object.assign(new Error('Command failed: npm install'), {
      killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '',
    }) }));
    const result = await manager.installOrUpdateLarkCli();
    expect(result.error).toContain('超时（5 分钟）');
    expect(result.error).toContain('SIGTERM');
    expect(result.error).toContain('_logs');
    expect(result.error).not.toContain('Command failed');
    expect(result.output).toBe('Command failed: npm install');
  });

  it('reports the actual exit code and stderr of the mirror retry once', async () => {
    const { manager } = createManager({ binDir: makeBinDir(true) });
    setExecHandler((_file, args) => {
      const stderr = args.some((s) => s.includes('registry=')) ? 'npm error EBUSY' : 'ENOTFOUND';
      return { error: Object.assign(new Error('Command failed\n' + stderr), { code: 17, stderr }) };
    });
    const result = await manager.installOrUpdateLarkCli();
    expect(result.error).toContain('退出码 17');
    expect(result.error).toContain('镜像');
    expect(result.output).toBe('npm error EBUSY');
  });

  it('E2BIG 回归：fnm multishells 累积海量目录时 env PATH 受限且以 npm 目录开头', async () => {
    // 2026-09 实测事故：重度用户机器上 fnm_multishells 累积 15 万个目录，
    // 全量拼入 PATH → spawn E2BIG，npm 更新永远失败。
    const binDir = makeBinDir(true);

    // 伪造 200 个 multishell 目录 + 差异化 mtime（旧→新）。
    const multiDir = path.join(tmpRoot, '.local', 'state', 'fnm_multishells');
    fs.mkdirSync(multiDir, { recursive: true });
    for (let i = 0; i < 200; i += 1) {
      const shellDir = path.join(multiDir, `shell_${String(i).padStart(4, '0')}`);
      fs.mkdirSync(shellDir, { recursive: true });
      const stamp = new Date(Date.now() - (200 - i) * 60_000);
      fs.utimesSync(shellDir, stamp, stamp);
    }

    const client = { checkAuthReady: vi.fn(async () => ({ ready: true })) };
    const configManager = {
      getConfig: vi.fn(() => ({ requiredScopes: ['offline_access'] })),
      load: vi.fn(async () => ({ requiredScopes: ['offline_access'] })),
    };
    const manager = new LarkCliManager(client, configManager, {
      platform: 'darwin',
      env: { PATH: binDir },
      homeDir: tmpRoot,
    });

    setExecHandler((_file, args) => {
      if (args.includes('install')) return { stdout: 'added 1 package in 1s', stderr: '' };
      if (args[0] === '--version') return { stdout: 'lark-cli/2.3.4\n' };
      return { stdout: '' };
    });

    const result = await manager.installOrUpdateLarkCli();
    expect(result.ok).toBe(true);

    // 捕获 npm install 的 env：PATH 必须以 npm 所在目录开头且总长受限。
    const installCall = execFileMock.mock.calls.find((call) =>
      (call[1] as string[]).includes('install'),
    ) as unknown as [string, string[], { env?: { PATH?: string } }] | undefined;
    expect(installCall).toBeDefined();
    const envPath = installCall![2]?.env?.PATH ?? '';
    expect(envPath.startsWith(binDir)).toBe(true);
    expect(envPath.length).toBeLessThan(5_000);
    // 注入段绝不能包含海量 multishell：最多允许限量后的少数几个。
    const multishellEntries = envPath
      .split(path.delimiter)
      .filter((entry) => entry.includes('fnm_multishells'));
    expect(multishellEntries.length).toBeLessThanOrEqual(8);
  });

  it('win32 regression: npm path with spaces is shell-quoted (C:\\Program\\...\\npm.cmd)', async () => {
    // 2026-09 Win 实测：spawn(shell:true) 裸拼含空格路径，cmd.exe 把
    // `C:\Program` 当命令 → 「不是内部或外部命令」→ npm_failed。
    const spacedDir = path.join(tmpRoot, 'Program Files', 'nodejs');
    fs.mkdirSync(spacedDir, { recursive: true });
    fs.writeFileSync(path.join(spacedDir, 'npm.cmd'), '@echo off\n', { mode: 0o755 });

    const client = { checkAuthReady: vi.fn(async () => ({ ready: true })) };
    const configManager = {
      getConfig: vi.fn(() => ({ requiredScopes: ['offline_access'] })),
      load: vi.fn(async () => ({ requiredScopes: ['offline_access'] })),
    };
    const manager = new LarkCliManager(client, configManager, {
      platform: 'win32',
      env: { PATH: spacedDir },
      homeDir: tmpRoot,
    });

    setExecHandler((_file, args) => {
      if (args.includes('install')) return { stdout: 'added 1 package in 1s', stderr: '' };
      if (args[0] === '--version') return { stdout: 'lark-cli/2.3.4\n' };
      return { stdout: '' };
    });

    const result = await manager.installOrUpdateLarkCli();
    expect(result.ok).toBe(true);

    const installCall = execFileMock.mock.calls.find((call) =>
      (call[1] as string[]).includes('install'),
    ) as unknown as [string] | undefined;
    expect(installCall).toBeDefined();
    // 关键断言：file 已被双引号包裹，cmd.exe 不再把 `C:\Program` 拆成命令。
    expect(installCall![0]).toBe(`"${path.join(spacedDir, 'npm.cmd')}"`);
  });

  it('returns npm_not_found without spawning when npm is unavailable', async () => {
    const binDir = makeBinDir(false);
    const { manager } = createManager({ binDir });
    // This case tests the install guard, not executable discovery. Linux
    // runners can find their real npm in common directories despite an
    // empty test PATH, so make the unavailable precondition explicit.
    vi.spyOn(manager, 'findNpm').mockReturnValue({ available: false, path: null });

    const result = await manager.installOrUpdateLarkCli();

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('npm_not_found');
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('installs via execFile argument array and verifies the installed version', async () => {
    const binDir = makeBinDir(true);
    const { manager } = createManager({ binDir });
    setExecHandler((_file, args) => {
      if (args.includes('install')) return { stdout: 'added 1 package in 2s', stderr: 'npm warn deprecated' };
      if (args[0] === '--version') return { stdout: 'lark-cli/2.3.4\n' };
      return { error: new Error(`unexpected args: ${args.join(' ')}`) };
    });

    const result = await manager.installOrUpdateLarkCli();

    expect(result.ok).toBe(true);
    expect(result.version).toBe('lark-cli/2.3.4');
    expect(result.output).toContain('added 1 package');
    // 安全红线：execFile + 参数数组（绝无 shell 字符串拼接）
    expect(execFileMock).toHaveBeenCalledWith(
      path.join(binDir, 'npm'),
      ['install', '-g', '@larksuite/cli@latest'],
      expect.objectContaining({ timeout: 5 * 60_000 }),
      expect.any(Function),
    );
  });

  it('classifies npm failure and verify failure distinctly', async () => {
    const binDir = makeBinDir(true);

    // npm 本身失败（非零退出码 → execFile error 携带 stderr）
    const failing = createManager({ binDir });
    setExecHandler((_file, args) => {
      if (args.includes('install')) {
        const error = new Error('Command failed: npm install -g @larksuite/cli@latest') as Error & {
          stderr: string;
        };
        error.stderr = 'EACCES: permission denied';
        return { error };
      }
      return { stdout: '' };
    });
    const npmFailed = await failing.manager.installOrUpdateLarkCli();
    expect(npmFailed.ok).toBe(false);
    expect(npmFailed.reason).toBe('npm_failed');
    expect(npmFailed.output).toContain('EACCES');

    // npm 成功但 lark-cli --version 验证失败
    const unverifiable = createManager({ binDir });
    setExecHandler((_file, args) => {
      if (args.includes('install')) return { stdout: 'added 1 package' };
      if (args[0] === '--version') return { error: new Error('spawn lark-cli ENOENT') };
      return { stdout: '' };
    });
    const verifyFailed = await unverifiable.manager.installOrUpdateLarkCli();
    expect(verifyFailed.ok).toBe(false);
    expect(verifyFailed.reason).toBe('verify_failed');
  });
});

// ---------------------------------------------------------------------------
// startDeviceAuth / completeDeviceAuth
// ---------------------------------------------------------------------------

describe('device auth flow', () => {
  it('requests file downloads only on explicit consent and verifies the grant after login', async () => {
    const { manager, client } = createManager();
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    const app = buildApp(manager);
    const request = (includeFileDownload: unknown) => app.request('/api/feishu/auth/device/start', {
      method: 'POST', body: JSON.stringify({ includeFileDownload, includeOptionalScopes: true }),
    });
    expect((await request('true')).status).toBe(400);
    const plain = await (await request(false)).json() as { requestedScopes: string[]; deviceCode: string };
    expect(plain.requestedScopes).not.toContain('drive:file:download');
    await manager.cancelDeviceAuth(plain.deviceCode);
    const session = await (await request(true)).json() as { requestedScopes: string[]; deviceCode: string };
    expect(session.requestedScopes).toEqual([...plain.requestedScopes, 'drive:file:download']);
    client.checkAuthReady.mockResolvedValue({
      ready: true, verified: true, account: { id: 'ou-new' }, currentScopes: plain.requestedScopes,
    });
    expect(await manager.completeDeviceAuth(session.deviceCode)).toMatchObject({
      ready: false, missingScopes: ['drive:file:download'],
    });
  });

  it('keeps enabled screenshot access when a stale grant fails and reports partial consent', async () => {
    const { manager, client } = createManager({
      platform: 'win32',
      authReadiness: { ready: false, account: { id: 'ou-new' }, currentScopes: ['legacy:read', 'docx:document:write_only'] },
      config: { sync: { slidesScreenshot: { enabled: true } } },
    });
    setExecHandler((_file, args) => {
      if (args.includes('--device-code')) return {
        stdout: '{"warning":"upgrade"}', stderr: '{"event":"progress"}\n' + AUTH_COMPLETE_JSON,
      };
      if (args.at(-1)?.includes('legacy:read')) return { stderr: 'invalid or malformed scopes' };
      return { stdout: DEVICE_AUTH_JSON };
    });
    const session = await manager.startDeviceAuth('reauthorize', { includeOptionalScopes: true });
    expect(session.skippedScopes).toEqual(['legacy:read']);
    expect(session.requestedScopes).toEqual([
      'wiki:node:retrieve', 'offline_access', 'docx:document:write_only', 'slides:presentation:screenshot',
    ]);
    expect(execFileMock.mock.calls[1][1].at(-1)).toBe(`"${session.requestedScopes.join(' ')}"`);
    client.checkAuthReady.mockResolvedValue({
      ready: true, verified: true, account: { id: 'ou-new' },
      currentScopes: ['wiki:node:retrieve', 'offline_access', 'docx:document:write_only'],
    });
    expect(await manager.completeDeviceAuth(session.deviceCode)).toMatchObject({
      ready: true, missingAdditionalScopes: ['legacy:read', 'slides:presentation:screenshot'],
    });
  });

  it.each([
    { scopeSet: 'read' as const, missing: 'offline_access' },
    { scopeSet: 'write' as const, missing: 'docx:document:write_only' },
  ])('checks the original $scopeSet request even if the latest status is ready', async ({ scopeSet, missing }) => {
    const { manager, client } = createManager();
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    const session = await manager.startDeviceAuth('reauthorize', { scopeSet });
    client.checkAuthReady.mockResolvedValue({
      ready: true, verified: true, account: { id: 'ou-new' },
      currentScopes: session.requestedScopes.filter((scope) => scope !== missing),
    });
    expect(await manager.completeDeviceAuth(session.deviceCode)).toMatchObject({
      ready: false, missingScopes: [missing], error: expect.stringContaining(missing),
    });
  });

  it('rejects accidental account changes during reauthorization', async () => {
    const { manager, client } = createManager({ authReadiness: { ready: false, account: { id: 'ou-old' } } });
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    const session = await manager.startDeviceAuth();
    client.checkAuthReady.mockResolvedValue({
      ready: true, verified: true, account: { id: 'ou-new' }, currentScopes: session.requestedScopes,
    });
    expect(await manager.completeDeviceAuth(session.deviceCode)).toMatchObject({
      ok: false, ready: false, error: expect.stringContaining('不同账号'),
    });
  });

  it('reauthenticates an expired account and confirms the same account online', async () => {
    const { manager, client } = createManager({ authReadiness: {
      ready: false, verified: false, account: { id: 'ou-new', name: '当前账号' },
      currentScopes: ['im:chat:read'], error: 'User token expired',
    } });
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    const session = await manager.startDeviceAuth('reauthorize');
    expect(session).toMatchObject({ mode: 'reauthorize', previousAccount: { id: 'ou-new' },
      requestedScopes: ['im:chat:read', 'wiki:node:retrieve', 'offline_access'] });
    expect(client.checkAuthReady).toHaveBeenLastCalledWith({ verify: false });
    client.checkAuthReady.mockResolvedValue({ ready: true, verified: true, account: { id: 'ou-new', name: '当前账号' }, currentScopes: session.requestedScopes });
    expect(await manager.completeDeviceAuth(session.deviceCode)).toMatchObject({
      ok: true, ready: true, verified: true, account: { id: 'ou-new' },
    });
    expect(client.checkAuthReady).toHaveBeenLastCalledWith({ verify: true });
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });

  it('guides unconfigured 1.0.9 users to initial setup', async () => {
    const { manager } = createManager();
    setExecHandler(() => ({ error: Object.assign(new Error('failed'), {
      stderr: JSON.stringify({ ok: false, error: { type: 'config', message: 'not configured' } }),
    }) }));
    await expect(manager.startDeviceAuth()).rejects.toThrow('初始化 lark-cli 配置');
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });

  it.each(['stdout', 'stderr'] as const)('surfaces nonzero CLI errors from %s and allows retry', async (stream) => {
    const { manager } = createManager();
    const error = Object.assign(new Error('Command failed: lark-cli auth login secret-device-code'), {
      [stream]: JSON.stringify({ ok: false, error: { message: '应用授权已被撤销，请联系管理员' } }),
    });
    setExecHandler(() => ({ error }));
    await expect(manager.startDeviceAuth()).rejects.toMatchObject({
      code: 'device_auth_start_failed', status: 502,
      message: '发起设备授权失败：应用授权已被撤销，请联系管理员',
    });
    expect(manager.hasPendingDeviceAuth()).toBe(false);
    setExecHandler(() => ({ stdout: DEVICE_AUTH_JSON }));
    await expect(manager.startDeviceAuth()).resolves.toMatchObject({ deviceCode: 'dc-123' });
    await manager.cancelDeviceAuth('dc-123');
  });

  it('keeps stdout authorization JSON intact when stderr contains a diagnostic JSON object', async () => {
    const { manager } = createManager();
    setExecHandler(() => ({ stdout: DEVICE_AUTH_JSON, stderr: '{"warning":"update available"}' }));
    await expect(manager.startDeviceAuth()).resolves.toMatchObject({ deviceCode: 'dc-123' });
    await manager.cancelDeviceAuth('dc-123');
  });

  it.each([
    { error: Object.assign(new Error('raw command secret-device-code'), { killed: true }), text: '超时' },
    { error: Object.assign(new Error('raw command secret-device-code'), { code: 'ENOENT' }), text: '未找到 lark-cli' },
    { error: new Error('raw command secret-device-code'), text: '检查网络' },
  ])('returns actionable start failures without leaking the command: $text', async ({ error, text }) => {
    const { manager } = createManager();
    setExecHandler(() => ({ error }));
    await expect(manager.startDeviceAuth()).rejects.toMatchObject({
      code: 'device_auth_start_failed', message: expect.stringContaining(text),
    });
    try { await manager.startDeviceAuth(); } catch (failure) {
      expect((failure as Error).message).not.toContain('secret-device-code');
    }
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });

  it('switches from a revoked account using only required scopes and verifies the new identity', async () => {
    const { manager, client } = createManager({ authReadiness: {
      ready: false, verified: false, account: { id: 'ou-old', name: '旧账号' },
      currentScopes: ['im:message:send_as_user'],
    } });
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    const session = await manager.startDeviceAuth('switch_account');
    expect(session).toMatchObject({ mode: 'switch_account', previousAccount: { id: 'ou-old' }, requestedScopes: ['wiki:node:retrieve', 'offline_access'] });
    expect(execFileMock.mock.calls[0][1].at(-1)).not.toContain('im:message');
    client.checkAuthReady.mockResolvedValue({ ready: true, verified: true, account: { id: 'ou-new' }, currentScopes: session.requestedScopes });
    expect(await manager.completeDeviceAuth('dc-123')).toMatchObject({ ok: true, ready: true, account: { id: 'ou-new' } });
    expect(client.checkAuthReady).toHaveBeenLastCalledWith({ verify: true });
  });

  it('rejects switching when the browser authorizes the old account again', async () => {
    const { manager } = createManager({ authReadiness: { ready: true, verified: true, account: { id: 'ou-new' } } });
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    await manager.startDeviceAuth('switch_account');
    expect(await manager.completeDeviceAuth('dc-123')).toMatchObject({ ok: false, ready: false, error: expect.stringContaining('原账号') });
  });

  it.each([
    { stdout: '{"ok":false,"error":{"message":"access denied"}}' },
    { stdout: 'authorized' },
    { error: new Error('device-code secret expired') },
  ])('does not report success from an old ready account after a failed flow: %j', async (completion) => {
    const { manager, client } = createManager({ authReadiness: { ready: true, verified: true, account: { id: 'ou-old' } } });
    setExecHandler((_file, args) => args.includes('--no-wait') ? { stdout: DEVICE_AUTH_JSON } : completion);
    await manager.startDeviceAuth('switch_account');
    expect(await manager.completeDeviceAuth('dc-123')).toMatchObject({ ok: false, ready: false });
    expect(client.checkAuthReady).toHaveBeenCalledTimes(1);
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });

  it.each([
    { ready: true, verified: true, account: { id: 'ou-unrelated' } },
    { ready: true, verified: false, account: { id: 'ou-new' } },
    { ready: false, verified: true, account: { id: 'ou-new' }, missingScopes: ['offline_access'] },
  ])('does not accept mismatched identity, unverified state or incomplete permissions: %j', async (readiness) => {
    const { manager, client } = createManager();
    setExecHandler((_file, args) => ({ stdout: args.includes('--no-wait') ? DEVICE_AUTH_JSON : AUTH_COMPLETE_JSON }));
    await manager.startDeviceAuth();
    client.checkAuthReady.mockResolvedValue(readiness);
    expect((await manager.completeDeviceAuth('dc-123')).ready).toBe(false);
  });

  it('rejects stale completion and concurrent starts, and cancellation allows immediate retry', async () => {
    const { manager } = createManager();
    setExecHandler(() => ({ stdout: DEVICE_AUTH_JSON }));
    const starting = manager.startDeviceAuth();
    await expect(manager.startDeviceAuth('switch_account')).rejects.toMatchObject({ status: 409 });
    await starting;
    await expect(manager.completeDeviceAuth('stale-code')).rejects.toMatchObject({ code: 'device_auth_session_mismatch' });
    expect(await manager.cancelDeviceAuth('stale-code')).toEqual({ cancelled: false });
    expect(manager.hasPendingDeviceAuth()).toBe(true);
    expect(await manager.cancelDeviceAuth('dc-123')).toEqual({ cancelled: true });
    await expect(manager.startDeviceAuth('switch_account')).resolves.toMatchObject({ mode: 'switch_account' });
    await manager.cancelDeviceAuth('dc-123');
  });

  it('expires an abandoned session so it cannot permanently block account switching', async () => {
    vi.useFakeTimers();
    try {
      const { manager } = createManager();
      setExecHandler(() => ({ stdout: DEVICE_AUTH_JSON }));
      await manager.startDeviceAuth();
      await vi.advanceTimersByTimeAsync(600_001);
      expect(manager.hasPendingDeviceAuth()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('waits for the cancelled poll to exit before allowing a new flow and ignores its late success', async () => {
    let finish!: (result: ExecHandlerResult) => void;
    const { manager, client } = createManager();
    setExecHandler((_file, args) => args.includes('--no-wait') ? { stdout: DEVICE_AUTH_JSON }
      : new Promise((resolve) => { finish = resolve; }));
    await manager.startDeviceAuth('switch_account');
    const completing = manager.completeDeviceAuth('dc-123');
    await Promise.resolve();
    const cancelling = manager.cancelDeviceAuth('dc-123');
    await expect(manager.startDeviceAuth()).rejects.toMatchObject({ status: 409 });
    client.checkAuthReady.mockResolvedValue({ ready: true, verified: true, account: { id: 'ou-new' } });
    finish({ stdout: AUTH_COMPLETE_JSON });
    expect(await completing).toMatchObject({ ok: false, ready: false });
    await cancelling;
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });

  it('keeps the full scope union in one Windows shell argument when reauthorizing', async () => {
    // 截图中的三项权限位于已授权列表之后；shell:true 裸 join 会导致
    // --scope 只收到 auth:user.id:read，其余变成 CLI 忽略的位置参数。
    const granted = ['auth:user.id:read', 'wiki:node:retrieve', 'offline_access'];
    const missing = ['wiki:space:retrieve', 'sheets:spreadsheet:read', 'slides:presentation:read'];
    const { manager } = createManager({
      platform: 'win32',
      config: { requiredScopes: ['wiki:node:retrieve', ...missing, 'offline_access'] },
      authReadiness: { ready: false, currentScopes: granted, missingScopes: missing },
    });
    setExecHandler(() => ({ stdout: DEVICE_AUTH_JSON }));

    const session = await manager.startDeviceAuth();
    const requested = [...granted, ...missing];
    expect(session.requestedScopes).toEqual(requested);
    const call = execFileMock.mock.calls[0];
    expect(call[1]).toEqual(['auth', 'login', '--no-wait', '--json', '--scope', `"${requested.join(' ')}"`]);
    expect((call[2] as { shell: boolean }).shell).toBe(true);
  });

  it('also quotes the Windows scope argument on the invalid-union fallback', async () => {
    const { manager } = createManager({
      platform: 'win32',
      authReadiness: { ready: false, currentScopes: ['im:chat:read'] },
    });
    setExecHandler((_file, args) => args.at(-1)?.includes('im:chat:read')
      ? { stdout: JSON.stringify({ ok: false, error: { message: 'invalid or malformed scopes' } }) }
      : { stdout: DEVICE_AUTH_JSON });

    const session = await manager.startDeviceAuth();
    expect(session.requestedScopes).toEqual(['wiki:node:retrieve', 'offline_access']);
    expect(execFileMock.mock.calls[1][1].at(-1)).toBe('"wiki:node:retrieve offline_access"');
  });

  it('starts with configured scopes and parses the no-wait JSON leniently', async () => {
    const { manager } = createManager();
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) {
        return {
          stdout: `INFO device flow initiated\n${DEVICE_AUTH_JSON}\nhint-line`,
          stderr: '',
        };
      }
      return { error: new Error(`unexpected args: ${args.join(' ')}`) };
    });

    const session = await manager.startDeviceAuth();

    expect(session).toEqual({
      mode: 'reauthorize', previousAccount: undefined,
      deviceCode: 'dc-123',
      verificationUrl: 'https://open.feishu.cn/device-verify?dc=dc-123',
      expiresIn: 600,
      requestedScopes: ['wiki:node:retrieve', 'offline_access'],
      // S12：device flow 会话携带本次请求的 scope 面（缺省 read）。
      scopeSet: 'read',
    });
    expect(execFileMock).toHaveBeenCalledWith(
      expect.any(String),
      ['auth', 'login', '--no-wait', '--json', '--scope', 'wiki:node:retrieve offline_access'],
      expect.objectContaining({ shell: false }),
      expect.any(Function),
    );
    expect(manager.hasPendingDeviceAuth()).toBe(true);
  });

  it('falls back to DEFAULT_REQUIRED_SCOPES when config has none', async () => {
    const binDir = makeBinDir(true);
    const { manager } = createManager({
      binDir,
      config: { requiredScopes: [] },
    });
    // getConfig 返回空 scopes → load 同样空 → DEFAULT（9 项）
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) return { stdout: DEVICE_AUTH_JSON };
      return { error: new Error('unexpected') };
    });

    await manager.startDeviceAuth();

    const scopeArg = execFileMock.mock.calls[0][1].at(-1) as string;
    expect(scopeArg.split(' ')).toContain('wiki:node:retrieve');
    expect(scopeArg.split(' ')).toContain('offline_access');
    // 2026-10：docs:document:read 已在上游失效（带上即整单被拒），从
    // DEFAULT 需求集退役；docx:document:readonly 始终有效。
    expect(scopeArg.split(' ')).not.toContain('docs:document:read');
    expect(scopeArg.split(' ')).toContain('docx:document:readonly');
    expect(scopeArg.split(' ')).toHaveLength(9);
  });

  it('filters retired scopes from a config that still carries them (2026-10 upstream invalidation)', async () => {
    const binDir = makeBinDir(true);
    // 手改配置/旧进程缓存回灌场景：requiredScopes 仍带已退役名字。
    const { manager } = createManager({
      binDir,
      config: {
        requiredScopes: ['wiki:node:retrieve', 'docs:document:read', 'offline_access'],
      },
    });
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) return { stdout: DEVICE_AUTH_JSON };
      return { error: new Error('unexpected') };
    });

    await manager.startDeviceAuth();

    const scopeArg = execFileMock.mock.calls[0][1].at(-1) as string;
    expect(scopeArg.split(' ')).toEqual(['wiki:node:retrieve', 'offline_access']);
  });

  it('requests the union of granted and required scopes (preserve existing grants, 2026-09-04)', async () => {
    const binDir = makeBinDir(true);
    // 用户案例：已授权 46 项里缺 sheets/slides；重授权必须并集而非最小集，
    // 否则 token 被降级，破坏其他 lark-cli 工作流。
    const { manager } = createManager({
      binDir,
      authReadiness: {
        ready: false,
        currentScopes: [
          'im:chat:read',
          'docx:document:readonly',
          // 旧 token 里的已退役名：不能混进请求集，否则整单被拒。
          'docs:document:read',
          'wiki:node:retrieve',
        ],
        missingScopes: ['offline_access'],
      },
    });
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) return { stdout: DEVICE_AUTH_JSON };
      return { error: new Error('unexpected') };
    });

    await manager.startDeviceAuth();

    const scopeArg = execFileMock.mock.calls[0][1].at(-1) as string;
    expect(scopeArg.split(' ')).toEqual([
      'im:chat:read',
      'docx:document:readonly',
      'wiki:node:retrieve',
      'offline_access',
    ]);
    expect(scopeArg.split(' ')).not.toContain('docs:document:read');
  });

  it('falls back to the minimal required set when the union request is rejected as invalid scopes', async () => {
    const binDir = makeBinDir(true);
    const { manager } = createManager({
      binDir,
      authReadiness: {
        ready: false,
        currentScopes: ['im:chat:read'],
        missingScopes: ['offline_access'],
      },
    });
    setExecHandler((_file, args) => {
      if (!args.includes('--no-wait')) return { error: new Error('unexpected') };
      const scopeArg = args.at(-1) as string;
      // 并集请求（含 im:chat:read）被上游整单拒绝：exit 0 + 错误 JSON。
      if (scopeArg.includes('im:chat:read')) {
        return {
          stdout: JSON.stringify({
            ok: false,
            error: {
              type: 'authentication',
              message: 'device authorization failed: Device authorization failed: The provided scope list contains invalid or malformed scopes. Please ensure all scopes are valid.',
            },
          }),
        };
      }
      return { stdout: DEVICE_AUTH_JSON };
    });

    const session = await manager.startDeviceAuth();

    expect(session.deviceCode).toBe('dc-123');
    // 降级后 requestedScopes 必须与实际发给 lark-cli 的最小必需集一致
    // （diting 审查 F2：否则前端「本次申请 N 项」提示会虚报并集数量）。
    expect(session.requestedScopes).toEqual(['wiki:node:retrieve', 'offline_access']);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    const secondScopeArg = execFileMock.mock.calls[1][1].at(-1) as string;
    expect(secondScopeArg).toBe('wiki:node:retrieve offline_access');
  });

  it('surfaces the upstream error message instead of the misleading missing-device_code fallback', async () => {
    const binDir = makeBinDir(true);
    const { manager } = createManager({ binDir });
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) {
        return {
          stdout: JSON.stringify({
            ok: false,
            error: { type: 'authentication', message: 'device authorization failed: boom' },
          }),
        };
      }
      return { error: new Error('unexpected') };
    });

    await expect(manager.startDeviceAuth()).rejects.toMatchObject({
      code: 'device_auth_start_failed',
      message: expect.stringContaining('boom'),
    });
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });

  it('rejects a second start while a flow is pending (409), and clears after complete', async () => {
    const { manager, client } = createManager();
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) return { stdout: DEVICE_AUTH_JSON };
      if (args.includes('--device-code')) return { stdout: AUTH_COMPLETE_JSON };
      return { error: new Error('unexpected') };
    });

    await manager.startDeviceAuth();

    // 进行中：重复 start → 409 语义冲突，且不再 spawn 子进程
    const callsBefore = execFileMock.mock.calls.length;
    await expect(manager.startDeviceAuth()).rejects.toMatchObject({
      code: 'device_auth_in_progress',
      status: 409,
    });
    expect(execFileMock.mock.calls.length).toBe(callsBefore);

    // complete 成功 → 清除标记
    client.checkAuthReady.mockResolvedValue({
      ready: true, verified: true, account: { id: 'ou-new', name: '新账号' },
      larkCliVersion: 'lark-cli/2.3.4',
      currentScopes: ['wiki:node:retrieve', 'offline_access'],
      missingScopes: [],
    });
    const result = await manager.completeDeviceAuth('dc-123');
    expect(result.ok).toBe(true);
    expect(result.ready).toBe(true);
    expect(manager.hasPendingDeviceAuth()).toBe(false);

    // 清除后可再次 start
    await expect(manager.startDeviceAuth()).resolves.toMatchObject({ deviceCode: 'dc-123' });
  });

  it('validates deviceCode before spawning anything', async () => {
    const { manager } = createManager();

    await expect(manager.completeDeviceAuth('')).rejects.toMatchObject({
      code: 'invalid_device_code',
      status: 400,
    });
    await expect(manager.completeDeviceAuth('x'.repeat(500))).rejects.toMatchObject({
      code: 'invalid_device_code',
      status: 400,
    });
    await expect(manager.completeDeviceAuth(42 as never)).rejects.toMatchObject({
      code: 'invalid_device_code',
      status: 400,
    });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('completes via direct execFile (bypassing the client queue) with an 11-minute timeout', async () => {
    const { manager, client } = createManager();
    const clientExecute = vi.fn(); // 若误走 LarkCliClient 队列会暴露（此处 client 根本没有 execute）
    void clientExecute;
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) return { stdout: DEVICE_AUTH_JSON };
      if (args.includes('--device-code')) return { stdout: AUTH_COMPLETE_JSON, stderr: '' };
      return { error: new Error('unexpected') };
    });

    await manager.startDeviceAuth();
    // startDeviceAuth 也会调一次 checkAuthReady（2026-09-04 并集重授权探测
    // granted scope）；这里记录基线，验证 complete 只额外再核对一次。
    const callsAfterStart = client.checkAuthReady.mock.calls.length;
    client.checkAuthReady.mockResolvedValue({
      ready: true, verified: true, account: { id: 'ou-new', name: '新账号' },
      missingScopes: [],
      currentScopes: ['wiki:node:retrieve', 'offline_access'],
    });

    const result = await manager.completeDeviceAuth('dc-123');

    expect(result).toMatchObject({ ok: true, ready: true, missingScopes: [] });
    expect(execFileMock).toHaveBeenCalledWith(
      expect.any(String),
      ['auth', 'login', '--device-code', 'dc-123', '--json'],
      expect.objectContaining({ timeout: 11 * 60_000 }),
      expect.any(Function),
    );
    // 最终就绪状态经 checkAuthReady 汇报（含 missingScopes 如实返回）
    expect(client.checkAuthReady).toHaveBeenCalledTimes(callsAfterStart + 1);
  });

  it('reports flow failure without borrowing old readiness and clears pending', async () => {
    const { manager, client } = createManager();
    setExecHandler((_file, args) => {
      if (args.includes('--no-wait')) return { stdout: DEVICE_AUTH_JSON };
      if (args.includes('--device-code')) {
        const error = new Error('device code expired') as Error & { stderr: string };
        error.stderr = 'verification expired after 600s';
        return { error };
      }
      return { error: new Error('unexpected') };
    });

    await manager.startDeviceAuth();
    client.checkAuthReady.mockResolvedValue({
      ready: false,
      error: '未认证，请执行 lark-cli auth login',
      missingScopes: ['wiki:node:retrieve', 'offline_access'],
    });

    const result = await manager.completeDeviceAuth('dc-123');

    expect(result.ok).toBe(false);
    expect(result.ready).toBe(false);
    expect(result.error).toContain('授权');
    expect(result.missingScopes).toBeUndefined();
    expect(manager.hasPendingDeviceAuth()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Routes（参照 config-routes.test.ts 的 Hono 直连模式）
// ---------------------------------------------------------------------------

function buildApp(manager: unknown) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.larkCliClient = { checkAuthReady: vi.fn(async () => ({ ready: false })) };
    if (manager) c.larkCliManager = manager;
    await next();
  });
  app.route('/', feishuRoutes);
  return app;
}

describe('feishu lark-cli routes', () => {
  it('defaults to reauthentication and preserves the detailed failure message', async () => {
    const startDeviceAuth = vi.fn(async () => {
      throw new LarkCliManagerError('发起飞书认证超时，请检查网络后重试认证', 'device_auth_start_failed', 502);
    });
    const app = buildApp({ startDeviceAuth });
    const response = await app.request('/api/feishu/auth/device/start', { method: 'POST', body: '{}' });
    expect(startDeviceAuth).toHaveBeenCalledWith('reauthorize', { scopeSet: 'read' });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'device_auth_start_failed', message: '发起飞书认证超时，请检查网络后重试认证',
    });
  });

  it('passes switch mode to the manager and rejects malformed auth requests', async () => {
    const startDeviceAuth = vi.fn(async () => ({ mode: 'switch_account' }));
    const app = buildApp({ startDeviceAuth });
    const post = (body: string) => app.request('/api/feishu/auth/device/start', { method: 'POST', body });
    expect((await post('{"mode":"switch_account"}')).status).toBe(200);
    expect(startDeviceAuth).toHaveBeenCalledWith('switch_account', { scopeSet: 'read' });
    for (const body of ['null', '[1]', '{', '{"mode":"unknown"}']) {
      expect((await post(body)).status).toBe(400);
    }
    expect(startDeviceAuth).toHaveBeenCalledTimes(1);
  });

  it('cancels only the requested device session through the route', async () => {
    const cancelDeviceAuth = vi.fn(async () => ({ cancelled: true }));
    const app = buildApp({ cancelDeviceAuth });
    const response = await app.request('/api/feishu/auth/device/cancel', { method: 'POST', body: '{"deviceCode":"dc-123"}' });
    expect(await response.json()).toEqual({ cancelled: true });
    expect(cancelDeviceAuth).toHaveBeenCalledWith('dc-123');
    expect((await app.request('/api/feishu/auth/device/cancel', { method: 'POST', body: '{}' })).status).toBe(400);
  });

  it('GET /api/feishu/lark-cli/status returns the composed tool status', async () => {
    const app = buildApp({
      getToolStatus: vi.fn(async () => ({
        larkCliInstalled: false,
        authReady: false,
        missingScopes: [],
        error: '未找到 lark-cli',
        npmAvailable: true,
        npmPath: '/usr/local/bin/npm',
      })),
    });

    const response = await app.fetch(new Request('http://x/api/feishu/lark-cli/status'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      larkCliInstalled: false,
      authReady: false,
      npmAvailable: true,
      npmPath: '/usr/local/bin/npm',
    });
  });

  it('returns only npm metadata without running another auth probe', async () => {
    const getToolStatus = vi.fn();
    const app = buildApp({ getToolStatus, getNpmStatus: async () => ({ npmAvailable: true }) });
    const response = await app.request('/api/feishu/lark-cli/status?npmOnly=1');
    expect(await response.json()).toEqual({ npmAvailable: true });
    expect(getToolStatus).not.toHaveBeenCalled();
  });

  it('POST /api/feishu/lark-cli/install surfaces npm_not_found as 200 environment state', async () => {
    const installOrUpdateLarkCli = vi.fn(async () => ({
      ok: false,
      reason: 'npm_not_found',
      output: '未找到可用的 npm。',
    }));
    const app = buildApp({ installOrUpdateLarkCli });

    const response = await app.fetch(
      new Request('http://x/api/feishu/lark-cli/install', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, reason: 'npm_not_found' });
    expect(installOrUpdateLarkCli).toHaveBeenCalledTimes(1);
  });

  it('POST /api/feishu/auth/device/start maps an in-progress conflict to 409', async () => {
    const app = buildApp({
      startDeviceAuth: vi.fn(async () => {
        throw new LarkCliManagerError(
          '已有进行中的设备授权流程，请先完成或等待其结束',
          'device_auth_in_progress',
          409,
        );
      }),
    });

    const response = await app.fetch(
      new Request('http://x/api/feishu/auth/device/start', { method: 'POST' }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'device_auth_in_progress' });
  });

  it('POST /api/feishu/auth/device/complete rejects malformed deviceCode with 400', async () => {
    const completeDeviceAuth = vi.fn();
    const app = buildApp({ completeDeviceAuth });

    const response = await app.fetch(new Request('http://x/api/feishu/auth/device/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: '' }),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_body' });
    expect(completeDeviceAuth).not.toHaveBeenCalled();
  });

  it('returns 500 dependencies_not_injected when the manager is missing', async () => {
    const app = buildApp(null);

    const response = await app.fetch(new Request('http://x/api/feishu/lark-cli/status'));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'dependencies_not_injected' });
  });
});

// ---------------------------------------------------------------------------
// config init 通道（安装→配置→认证闭环的中间环，2026-10 补齐）
// ---------------------------------------------------------------------------

const CONFIG_INIT_URL =
  'https://open.feishu.cn/app/cli_a0test/auth?q=test-verification-code';

describe('config init flow', () => {
  beforeEach(() => {
    setSpawnFactory(() => new FakeChild() as unknown as Record<string, unknown>);
    setExecHandler(() => ({ stdout: '' }));
  });

  function makeManagerWithLarkCli() {
    const binDir = makeBinDir(true, true);
    const { manager } = createManager({
      binDir,
      authReadiness: {
        ready: false,
        larkCliVersion: 'lark-cli version 1.0.95',
        error: 'lark-cli 已安装但尚未完成初始配置：请在终端执行 lark-cli config init --new',
      },
    });
    return manager;
  }

  it('startConfigInit streams the verification URL from lark-cli output', async () => {
    const manager = makeManagerWithLarkCli();
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const pending = manager.startConfigInit();
    // URL 分两个 chunk 到达（验证累积 buffer 重试匹配，防 chunk 边界切断）。
    child.stdout.emit('data', Buffer.from('Open this URL: https://open.feishu.cn/app/cli_a0'));
    child.stdout.emit('data', Buffer.from('test/auth?q=test-verification-code to continue\n'));
    const result = await pending;

    expect(result.verificationUrl).toBe(CONFIG_INIT_URL);
    expect(manager.hasPendingConfigInit()).toBe(true);
    // 子进程必须继续存活等待浏览器完成。
    expect(child.killed).toBe(false);
  });

  it('startConfigInit rejects and clears state when the process exits before a URL', async () => {
    const manager = makeManagerWithLarkCli();
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const pending = manager.startConfigInit();
    pending.catch(() => undefined); // 防未处理拒绝
    child.stderr.emit('data', Buffer.from('config init requires interactive mode\n'));
    child.emit('close', 1);

    await expect(pending).rejects.toMatchObject({ code: 'config_init_failed' });
    expect(manager.hasPendingConfigInit()).toBe(false);
  });

  it('second concurrent startConfigInit is rejected as 409 in-progress', async () => {
    const manager = makeManagerWithLarkCli();
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const first = manager.startConfigInit();
    first.catch(() => undefined);
    await expect(manager.startConfigInit()).rejects.toMatchObject({
      code: 'config_init_in_progress',
    });
    // 结束第一条流程（提前退出），避免悬挂轮询。
    child.emit('close', 1);
    await expect(first).rejects.toMatchObject({ code: 'config_init_failed' });
  });

  it('extracts the page/cli URL emitted after a UTF-8 QR block matrix (lark-cli 1.0.97 form)', async () => {
    const manager = makeManagerWithLarkCli();
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const start = manager.startConfigInit();
    // 1.0.97 实测：先绘制二维码点阵（块字符+空白的连续行），URL 随后输出。
    child.stdout.emit('data', Buffer.from('▆▆█▄▀▆▆\n█ ▄▄ █▀▄█\n▆▆█▄▀▆▆\n'));
    child.stdout.emit(
      'data',
      Buffer.from('  https://open.feishu.cn/page/cli?user_code=KNMV-MRVJ&lpv=1.0.97&ocv=1.0.97&from=cli\n'),
    );
    const result = await start;
    expect(result.verificationUrl).toBe(
      'https://open.feishu.cn/page/cli?user_code=KNMV-MRVJ&lpv=1.0.97&ocv=1.0.97&from=cli',
    );
    child.emit('close', 0);
    await manager.completeConfigInit();
  });

  it('completeConfigInit resolves ok on exit 0 and clears the pending state', async () => {
    const manager = makeManagerWithLarkCli();
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const start = manager.startConfigInit();
    child.stdout.emit('data', Buffer.from(CONFIG_INIT_URL));
    await start;

    const completing = manager.completeConfigInit();
    child.emit('close', 0);
    await expect(completing).resolves.toMatchObject({ ok: true });
    expect(manager.hasPendingConfigInit()).toBe(false);
  });

  it('completeConfigInit surfaces the failing exit code and output tail', async () => {
    const manager = makeManagerWithLarkCli();
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const start = manager.startConfigInit();
    child.stdout.emit('data', Buffer.from(CONFIG_INIT_URL));
    await start;

    const completing = manager.completeConfigInit();
    child.stderr.emit('data', Buffer.from('verification rejected\n'));
    child.emit('close', 2);
    const result = await completing;
    expect(result.ok).toBe(false);
    expect(result.error).toContain('exit 2');
    expect(result.output).toContain('verification rejected');
    expect(manager.hasPendingConfigInit()).toBe(false);
  });

  it('completeConfigInit without a pending flow is a 400 error', async () => {
    const manager = makeManagerWithLarkCli();
    await expect(manager.completeConfigInit()).rejects.toMatchObject({
      code: 'config_init_not_in_progress',
    });
  });

  it('startConfigInit fails fast when lark-cli is not resolvable (spawn error)', async () => {
    // binDir 无 lark-cli：resolveLarkCliPath 返回裸名，spawn 立即 error+close。
    const binDir = makeBinDir(true, false);
    const { manager } = createManager({ binDir });
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);

    const pending = manager.startConfigInit();
    pending.catch(() => undefined);
    child.emit('error', new Error('spawn lark-cli ENOENT'));
    child.emit('close', null);

    await expect(pending).rejects.toMatchObject({ code: 'config_init_spawn_failed' });
    expect(manager.hasPendingConfigInit()).toBe(false);
  });
});

describe('feishu config-init routes', () => {
  it('POST /api/feishu/lark-cli/config-init/start returns the session shape', async () => {
    const app = buildApp({
      startConfigInit: vi.fn(async () => ({ verificationUrl: CONFIG_INIT_URL })),
    });

    const response = await app.fetch(
      new Request('http://x/api/feishu/lark-cli/config-init/start', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ verificationUrl: CONFIG_INIT_URL });
  });

  it('POST config-init/start maps manager 409 semantics through errorResponse', async () => {
    const startConfigInit = vi.fn(async () => {
      throw new LarkCliManagerError('配置初始化已在进行中', 'config_init_in_progress', 409);
    });
    const app = buildApp({ startConfigInit });

    const response = await app.fetch(
      new Request('http://x/api/feishu/lark-cli/config-init/start', { method: 'POST' }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'config_init_in_progress' });
  });

  it('POST /api/feishu/lark-cli/config-init/complete returns the result shape', async () => {
    const app = buildApp({
      completeConfigInit: vi.fn(async () => ({ ok: true })),
    });

    const response = await app.fetch(
      new Request('http://x/api/feishu/lark-cli/config-init/complete', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('POST config-init/complete without a pending flow returns 400', async () => {
    const completeConfigInit = vi.fn(async () => {
      throw new LarkCliManagerError('没有进行中的配置初始化流程', 'config_init_not_in_progress', 400);
    });
    const app = buildApp({ completeConfigInit });

    const response = await app.fetch(
      new Request('http://x/api/feishu/lark-cli/config-init/complete', { method: 'POST' }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'config_init_not_in_progress' });
  });
});

// ---------------------------------------------------------------------------
// config init 取消通道与超时分支（diting B-1/B-2/B-3 修复的回归锁定）
// ---------------------------------------------------------------------------

describe('config init cancel and timeout branches', () => {
  beforeEach(() => {
    setSpawnFactory(() => new FakeChild() as unknown as Record<string, unknown>);
    setExecHandler(() => ({ stdout: '' }));
  });

  function makeManager() {
    const binDir = makeBinDir(true, true);
    const { manager } = createManager({ binDir });
    return manager;
  }

  async function startWithUrl(manager: ReturnType<typeof makeManager>) {
    const child = new FakeChild();
    setSpawnFactory(() => child as unknown as Record<string, unknown>);
    const start = manager.startConfigInit();
    child.stdout.emit('data', Buffer.from(
      'https://open.feishu.cn/app/cli_a0test/auth?q=cancel-case',
    ));
    await start;
    return child;
  }

  it('cancelConfigInit kills the child, frees the pending slot, and is idempotent', async () => {
    const manager = makeManager();
    const child = await startWithUrl(manager);
    expect(manager.hasPendingConfigInit()).toBe(true);

    await expect(manager.cancelConfigInit()).resolves.toEqual({ cancelled: true });
    expect(child.killed).toBe(true);
    expect(manager.hasPendingConfigInit()).toBe(false);

    // 幂等：无进行中流程不报错（服务端已自行回收后取消属正常时序）。
    await expect(manager.cancelConfigInit()).resolves.toEqual({ cancelled: false });
  });

  it('cancel then immediate restart is NOT 409-locked (diting B-1 regression)', async () => {
    const manager = makeManager();
    await startWithUrl(manager);

    await manager.cancelConfigInit();

    const child2 = new FakeChild();
    setSpawnFactory(() => child2 as unknown as Record<string, unknown>);
    const restart = manager.startConfigInit();
    child2.stdout.emit('data', Buffer.from(
      'https://open.feishu.cn/app/cli_a0test/auth?q=after-cancel-restart',
    ));
    // 取消后立即可重发（旧实现 409 锁死最长 12 分钟）。
    await expect(restart).resolves.toMatchObject({
      verificationUrl: 'https://open.feishu.cn/app/cli_a0test/auth?q=after-cancel-restart',
    });
  });

  it('orphaned pending self-recycles when the child exits without complete (diting B-2)', async () => {
    const manager = makeManager();
    const child = await startWithUrl(manager);
    expect(manager.hasPendingConfigInit()).toBe(true);

    // 用户搁置：子进程过期自行退出，无 complete 调用。
    child.emit('close', 1);
    // exit.then 回收是微任务级，flush 一轮微任务。
    await Promise.resolve();
    await Promise.resolve();
    expect(manager.hasPendingConfigInit()).toBe(false);
  });

  it('waitForConfigInitUrl rejects with url timeout when no URL ever appears (diting B-3)', async () => {
    vi.useFakeTimers();
    try {
      const manager = makeManager();
      const child = new FakeChild();
      setSpawnFactory(() => child as unknown as Record<string, unknown>);

      const pending = manager.startConfigInit();
      pending.catch(() => undefined);
      // 不发任何输出，推进到 90s URL 超时（200ms 轮询在 fake timers 内推进）。
      await vi.advanceTimersByTimeAsync(90_500);

      await expect(pending).rejects.toMatchObject({ code: 'config_init_url_timeout' });
      expect(manager.hasPendingConfigInit()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('completeConfigInit resolves the timeout branch and kills the child (diting B-3)', async () => {
    vi.useFakeTimers();
    try {
      const manager = makeManager();
      const child = new FakeChild();
      setSpawnFactory(() => child as unknown as Record<string, unknown>);
      // fake timers 下 URL 轮询（200ms interval）需手动推进才能提取。
      const start = manager.startConfigInit();
      child.stdout.emit('data', Buffer.from(
        'https://open.feishu.cn/app/cli_a0test/auth?q=timeout-branch',
      ));
      await vi.advanceTimersByTimeAsync(300);
      await start;

      const completing = manager.completeConfigInit();
      // 用户一直不完成浏览器操作：推进到 12 分钟服务端兜底超时。
      await vi.advanceTimersByTimeAsync(12 * 60_000 + 500);

      const result = await completing;
      expect(result.ok).toBe(false);
      expect(result.error).toContain('超时');
      expect(child.killed).toBe(true);
      expect(manager.hasPendingConfigInit()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
