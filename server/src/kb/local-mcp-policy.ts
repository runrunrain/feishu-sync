import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, resolveInside } from '../agent/path-guard.js';

export const KB_MCP_INSTANCE_HEADER = 'X-Feishu-Sync-Mcp-Instance';
const PRESENCE_FILE = 'run/kb-mcp-desktop.json';

export function createDesktopMcpPresence(dataRoot: string) {
  const instanceId = randomUUID();
  let publishedFile: string | undefined;
  return {
    matches(candidate: string | undefined): boolean {
      return publishedFile !== undefined && candidate === instanceId;
    },
    publish(port: number): void {
      resolveInside(dataRoot, 'run', 'mkdir');
      const file = resolveInside(dataRoot, PRESENCE_FILE, 'write');
      atomicWriteFile(file, JSON.stringify({ port, instanceId }));
      publishedFile = file;
    },
    clear(): void {
      const file = publishedFile;
      publishedFile = undefined;
      if (!file) return;
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).instanceId === instanceId) fs.unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}

export function readLocalMcpConfig(dataRoot: string): {
  allowStandaloneKbMcp?: unknown;
  standardKb?: { outputRoot?: unknown };
} {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dataRoot, 'config.json'), 'utf8'));
    return config && typeof config === 'object' && !Array.isArray(config) ? config : { allowStandaloneKbMcp: false };
  } catch (error) {
    // No config preserves existing standalone use. Unreadable settings require a live desktop.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { allowStandaloneKbMcp: false };
  }
}

export type LocalMcpPolicyState = 'allow' | 'deny' | 'transient_error';

export interface LocalMcpProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LocalMcpPolicyMonitorOptions {
  dataRoot: string;
  intervalMs?: number;
  timeoutMs?: number;
  maxConsecutiveTransientFailures?: number;
  shouldStop?: () => boolean;
  probe?: (dataRoot: string, options?: LocalMcpProbeOptions) => Promise<LocalMcpPolicyState>;
  onDeny: () => void | Promise<void>;
}

export const DEFAULT_LOCAL_MCP_PROBE_TIMEOUT_MS = 2_500;
export const DEFAULT_LOCAL_MCP_TRANSIENT_FAILURE_LIMIT = 3;

const TRANSIENT_PROBE_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function isTransientProbeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (record.name === 'TimeoutError' || record.name === 'AbortError') return true;
  if (typeof record.code === 'string' && TRANSIENT_PROBE_ERROR_CODES.has(record.code)) return true;
  const cause = record.cause;
  if (cause && typeof cause === 'object') {
    const causeRecord = cause as { name?: unknown; code?: unknown };
    if (causeRecord.name === 'TimeoutError' || causeRecord.name === 'AbortError') return true;
    if (typeof causeRecord.code === 'string' && TRANSIENT_PROBE_ERROR_CODES.has(causeRecord.code)) return true;
  }
  return false;
}

export async function probeLocalMcpPolicy(
  dataRoot: string,
  options: LocalMcpProbeOptions = {},
): Promise<LocalMcpPolicyState> {
  const { allowStandaloneKbMcp } = readLocalMcpConfig(dataRoot);
  if (allowStandaloneKbMcp === undefined || allowStandaloneKbMcp === true) return 'allow';
  let port: unknown;
  let instanceId: unknown;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataRoot, PRESENCE_FILE), 'utf8'));
    port = parsed?.port;
    instanceId = parsed?.instanceId;
  } catch {
    return 'deny';
  }
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535
    || typeof instanceId !== 'string' || !/^[a-f0-9-]{36}$/.test(instanceId)) {
    return 'deny';
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_MCP_PROBE_TIMEOUT_MS;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
      method: 'HEAD',
      headers: { [KB_MCP_INSTANCE_HEADER]: instanceId },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok && response.headers.get(KB_MCP_INSTANCE_HEADER) === instanceId ? 'allow' : 'deny';
  } catch (error) {
    return isTransientProbeError(error) ? 'transient_error' : 'deny';
  }
}

export async function canRunLocalMcp(dataRoot: string, options?: LocalMcpProbeOptions): Promise<boolean> {
  return (await probeLocalMcpPolicy(dataRoot, options)) === 'allow';
}

/** Non-overlapping policy monitor; tolerates brief event-loop stalls while stopping immediately on definitive shutdown. */
export function startLocalMcpPolicyMonitor(options: LocalMcpPolicyMonitorOptions): () => void {
  const intervalMs = options.intervalMs ?? 1000;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_MCP_PROBE_TIMEOUT_MS;
  const limit = Math.max(1, options.maxConsecutiveTransientFailures ?? DEFAULT_LOCAL_MCP_TRANSIENT_FAILURE_LIMIT);
  const probe = options.probe ?? probeLocalMcpPolicy;
  let stopped = false;
  let consecutiveTransientFailures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => { void tick(); }, intervalMs);
    timer.unref();
  };

  const triggerDeny = () => {
    if (stopped) return;
    stopped = true;
    if (timer) { clearTimeout(timer); timer = undefined; }
    void Promise.resolve(options.onDeny()).catch(() => {});
  };

  const tick = async () => {
    timer = undefined;
    if (stopped) return;
    if (options.shouldStop?.()) {
      triggerDeny();
      return;
    }
    let state: LocalMcpPolicyState;
    try {
      state = await probe(options.dataRoot, { timeoutMs });
    } catch (error) {
      state = isTransientProbeError(error) ? 'transient_error' : 'deny';
    }
    if (stopped) return;
    if (state === 'allow') {
      consecutiveTransientFailures = 0;
      schedule();
      return;
    }
    if (state === 'deny') {
      triggerDeny();
      return;
    }
    consecutiveTransientFailures += 1;
    if (consecutiveTransientFailures >= limit) {
      triggerDeny();
      return;
    }
    schedule();
  };

  schedule();
  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}
