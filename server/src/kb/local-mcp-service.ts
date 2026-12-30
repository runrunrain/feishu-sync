import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { serverDistRoot } from '../agent/agent-assets.js';
import { LanTokenStore, tokenDigest } from '../kb-lan/token-store.js';
import { runtimeExecutable } from '../modules/runtime-executable.js';
import type { KbMcpHttpInfo } from '../types/agent-knowledge.js';
import { rawCatalogPath } from './raw-mcp-catalog.js';

const LOOPBACK = '127.0.0.1';
const LOCAL_MCP_PORT = 47392;

const recoveryDefaults = {
  restartMs: [1000, 3000, 10_000],
  cooldownMs: 60_000,
  healthyMs: 60_000,
  pollMs: 2000,
};

// Managed exits in native/kb-mcp/src/{policy,main}.rs are not crashes.
const managedExit = new Map([
  [40, 'root_changed'], [41, 'desktop_unavailable'], [42, 'desktop_timeout'], [43, 'interrupt'],
]);

/** Owns the listener address and credentials. The detached reader owns its lifetime policy. */
export class LocalMcpService {
  private readonly url: string;
  private readonly tokens: LanTokenStore;
  private readonly artifact: string;
  private readonly native?: string;
  private failures = 0;
  private retryAt = 0;
  private fallbackUntil = 0;
  private healthySince = 0;
  private fallback?: ChildProcess;
  private candidate?: ChildProcess;
  private wake?: ReturnType<typeof setTimeout>;
  private update?: () => void;
  private child?: ChildProcess;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private ready = false;
  private closed = false;
  private token?: string;

  constructor(private readonly dataRoot: string, private readonly kbRoot: () => string,
    private readonly port = LOCAL_MCP_PORT, private readonly recovery = recoveryDefaults) {
    this.url = `http://${LOOPBACK}:${port}/mcp`;
    this.tokens = new LanTokenStore(dataRoot, 'kb-local-mcp.json');
    const root = serverDistRoot();
    const dist = path.basename(root) === 'src' ? path.join(root, '..', 'dist') : root;
    this.artifact = path.join(dist, 'mcp', 'kb-mcp-gateway.cjs');
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const override = process.env.FEISHU_KB_MCP_BIN;
    const packaged = resources && path.join(resources, 'native', process.platform === 'win32' ? 'feishu-kb-mcp.exe' : 'feishu-kb-mcp');
    const file = override ?? packaged;
    if (file && path.isAbsolute(file) && fs.existsSync(file) && fs.existsSync(path.join(dist, 'mcp', 'kb-tool-worker.cjs'))) {
      this.native = file;
    }
  }

  info(): KbMcpHttpInfo {
    const headers: Record<string, string> = this.token ? { Authorization: `Bearer ${this.token}` } : {};
    const entry = { type: 'http', url: this.url, headers };
    return {
      available: this.ready && !this.closed,
      url: this.url,
      headers,
      snippet: this.token ? JSON.stringify({ mcpServers: { 'feishu-kb': entry } }, null, 2) : '',
    };
  }

  private async probe(): Promise<'ready' | 'closed' | 'unavailable'> {
    if (!this.token) return 'closed';
    try {
      const response = await fetch(this.url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(500) });
      return response.status === 204 && response.headers.get('X-Feishu-Kb-Local') === tokenDigest(this.token)
        ? 'ready' : 'unavailable';
    } catch (error) {
      return (error as Error & { cause?: NodeJS.ErrnoException }).cause?.code === 'ECONNREFUSED'
        ? 'closed' : 'unavailable';
    }
  }

  start(onReady: () => void): void {
    if (this.timer || this.closed || !fs.existsSync(this.artifact)) return;
    this.tokens.ensure();
    this.token = this.tokens.reveal() ?? undefined;
    const update = () => {
      if (this.pending || this.closed) return;
      this.pending = this.reconcile(onReady).catch(() => {
        console.warn('[local MCP] Listener startup or managed configuration update failed');
      }).finally(() => { this.pending = undefined; });
    };
    this.update = update;
    this.timer = setInterval(update, this.recovery.pollMs);
    this.timer.unref();
    update();
  }

  private schedule(ms: number): void {
    clearTimeout(this.wake);
    this.retryAt = Date.now() + ms;
    this.wake = setTimeout(() => this.update?.(), ms);
    this.wake.unref();
  }

  private record(event: Record<string, unknown>): void {
    try {
      const dir = path.join(this.dataRoot, 'diagnostics');
      if (this.closed && !fs.existsSync(this.dataRoot)) return;
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'local-mcp.jsonl');
      const flag = fs.existsSync(file) && fs.statSync(file).size >= 262144 ? 'w' : 'a';
      fs.writeFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...event }) + '\n', { flag, mode: 0o600 });
    } catch { /* Diagnostics must not block recovery. */ }
  }

  private async reconcile(onReady: () => void): Promise<void> {
    const current = this.child;
    const status = await this.probe();
    if (this.closed || current !== this.child) return;
    if (status === 'ready') {
      if (!this.ready) { this.ready = true; onReady(); }
      if (current && current === this.fallback && this.fallbackUntil && Date.now() >= this.fallbackUntil) {
        const passed = await this.testNative();
        if (this.closed || current !== this.child) return;
        this.record({ reason: passed ? 'probe_passed' : 'probe_failed', pid: current.pid });
        this.fallbackUntil = Date.now() + this.recovery.cooldownMs;
        // Never stop a discovered listener. Only our own fallback can be replaced.
        if (passed && current.kill()) this.fallbackUntil = 0;
      } else if (current && current !== this.fallback) {
        this.healthySince ||= Date.now();
        if (Date.now() - this.healthySince >= this.recovery.healthyMs) this.failures = 0;
      }
      return;
    }
    this.ready = false;
    this.healthySince = 0;
    if (status !== 'closed' || current || !this.token || Date.now() < this.retryAt) return;
    const native = !this.fallbackUntil && this.native;
    const { args, env } = this.launchOptions(!!native, this.port);
    let child: ChildProcess;
    try {
      child = spawn(native || runtimeExecutable(), args, { detached: true, stdio: 'ignore', windowsHide: true, env });
    } catch {
      this.exited(!!native, undefined, null, null, true);
      return;
    }
    this.child = child;
    this.fallback = native ? undefined : child;
    child.once('error', () => {
      // A failed kill also emits error. Keep ownership while the process is alive.
      if (!child.pid && this.child === child) this.exited(!!native, child, null, null, true);
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) this.exited(!!native, child, code, signal, false);
    });
    child.unref();
  }

  private exited(native: boolean, child: ChildProcess | undefined, code: number | null,
    signal: NodeJS.Signals | null, spawnFailed: boolean): void {
    const managed = native && code !== null ? managedExit.get(code) : undefined;
    const switching = !native && child?.killed && !this.fallbackUntil && !this.closed;
    this.child = undefined;
    this.fallback = undefined;
    this.ready = false;
    this.healthySince = 0;
    let wait = 0;
    if (!this.closed) {
      if (native && !managed) {
        // An incompatible executable cannot be repaired by immediate restarts.
        const retry = spawnFailed || code === 126 || code === 127 ? undefined : this.recovery.restartMs[this.failures++];
        if (retry === undefined) {
          this.fallbackUntil = Date.now() + this.recovery.cooldownMs;
        } else {
          wait = retry;
        }
      } else if (!switching) {
        wait = this.recovery.pollMs;
      }
      this.schedule(wait);
    }
    const reason = managed ?? (this.closed ? 'shutdown' : switching ? 'restore_native'
      : spawnFailed ? 'spawn_failed' : code === 0 ? 'completed' : 'unexpected');
    this.record({ pid: child?.pid, native, code, signal, reason, wait,
      next: this.closed ? 'none' : this.native && !this.fallbackUntil ? 'rust' : 'gateway' });
  }

  private async testNative(): Promise<boolean> {
    if (!this.native) return false;
    const { args, env } = this.launchOptions(true, 0);
    env.KB_MCP_PROBE = '1';
    env.KB_LAN_TOKEN_SHA256 = randomBytes(32).toString('hex');
    try {
      const candidate = spawn(this.native, args, { stdio: 'ignore', windowsHide: true, env, timeout: 5000 });
      this.candidate = candidate;
      return await new Promise<boolean>((resolve) => {
        candidate.once('error', () => resolve(false));
        candidate.once('exit', (code) => resolve(code === 44));
      });
    } catch {
      return false;
    } finally {
      this.candidate = undefined;
    }
  }

  private launchOptions(native: boolean, port: number) {
    const env: NodeJS.ProcessEnv = { KB_LAN_TOKEN_SHA256: tokenDigest(this.token!) };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    for (const key of ['SystemRoot', 'KB_MCP_MAX_CHARS', 'FEISHU_KB_RANKER', 'FEISHU_KB_SCAN_BIN']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (native) env.KB_MCP_REPORT_EXIT = '1';
    if (native) env.KB_MCP_LOCALE = Intl.Collator().resolvedOptions().locale;
    const args = native ? [
      '--http', '--index', '--port', String(port), '--data-root', path.resolve(this.dataRoot),
      '--kb-root', path.resolve(this.kbRoot()), '--raw-catalog', path.resolve(rawCatalogPath(this.dataRoot)),
      '--runtime', runtimeExecutable(), '--worker', path.join(path.dirname(this.artifact), 'kb-tool-worker.cjs'),
    ] : [
      this.artifact, '--kb-root', this.kbRoot(), '--raw-catalog', rawCatalogPath(this.dataRoot),
      '--host', LOOPBACK, '--port', String(port), '--allow-cidrs', '127.0.0.1/32',
      '--local-data-root', this.dataRoot,
    ];
    return { args, env };
  }

  /** Presence is withdrawn first. An attached or previously detached reader will observe it. */
  async close(keepRunning: boolean): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.wake);
    this.candidate?.kill();
    await this.pending;
    if (keepRunning) return;
    for (let attempt = 0; attempt < 15 && await this.probe() === 'ready'; attempt++) await delay(100);
    // Use a child handle only for the process this instance created.
    if (this.child?.exitCode === null) this.child.kill();
  }
}
