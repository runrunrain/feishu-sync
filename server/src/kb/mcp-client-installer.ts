/** Local user-level MCP configuration. Never accepts paths or commands from the renderer. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyEdits, findNodeAtLocation, modify, parseTree, type Node as JsonNode } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import type { KbMcpInfoDto } from '../types/agent-knowledge.js';
import { localMcpBridgeEntry, sharedBridgeHotfixEntry } from './local-mcp-bridge-entry.js';
import { WSL_CONFIG_FILES, type WslMcpClient, type WslMcpLocation, type WslMcpSupport } from './wsl-mcp-install.js';

export const MCP_CLIENT_TARGETS = ['agents', 'claude', 'codex', 'antigravity', 'claude-wsl', 'codex-wsl', 'codex-wsl-shared'] as const;
export type McpClientTarget = typeof MCP_CLIENT_TARGETS[number];
export type McpInstallState = 'not_installed' | 'installed' | 'needs_update' | 'adoptable' | 'conflict' | 'modified' | 'invalid';
export interface McpInstallStatus { target: McpClientTarget; path: string; state: McpInstallState; message?: string }
type OwnedEntry = { path: string; digest: string; createdServers: boolean; installId: string; wsl?: WslMcpLocation };
type Registry = { version: 1; entries: Partial<Record<McpClientTarget, OwnedEntry>> };
type Snapshot = { exists: boolean; text: string; mode: number };
const SERVER_NAME = 'feishu-kb';
const WSL_SERVER_NAME = 'feishu-kb-wsl';
const MAX_CONFIG_BYTES = 32 * 1024 * 1024;
const isWslCodex = (target: McpClientTarget): boolean => target === 'codex-wsl' || target === 'codex-wsl-shared';
const isCodex = (target: McpClientTarget): boolean => target === 'codex' || isWslCodex(target);
const serverName = (target: McpClientTarget): string => isWslCodex(target) ? WSL_SERVER_NAME : SERVER_NAME;
const wslClient = (target: string): WslMcpClient | undefined => target === 'claude-wsl' ? 'claude' : target === 'codex-wsl' ? 'codex' : undefined;
const isWslUnc = (file: string): boolean => /^\\\\wsl(?:\.localhost|\$)\\/i.test(file);

export class McpInstallError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const problem = (code: string, message: string): never => { throw new McpInstallError(code, message); };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}
function digest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
function snapshot(file: string, limit = MAX_CONFIG_BYTES): Snapshot {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
      return problem('unsafe_file', '配置文件不是安全的普通文件，或文件过大，请手动检查。');
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > limit) return problem('unsafe_file', '配置文件不安全，请手动检查。');
      const bytes = fs.readFileSync(fd);
      const text = bytes.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(bytes)) return problem('invalid_encoding', '配置文件不是有效的 UTF-8，原文件未修改。');
      return { exists: true, text, mode: opened.mode & 0o777 };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, text: '', mode: 0o600 };
    if (error instanceof McpInstallError) throw error;
    return problem('read_failed', '无法读取配置文件，请检查权限。');
  }
}
function sameSnapshot(a: Snapshot, b: Snapshot): boolean { return a.exists === b.exists && (!a.exists || (a.text === b.text && a.mode === b.mode)); }

/** Windows rename replaces the destination ACL. File.Replace keeps it. */
function windowsFileOperation(script: string, temporary: string, target: string, expectedHash = ''): void {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { SystemRoot: systemRoot, FEISHU_SYNC_MCP_TEMP: temporary, FEISHU_SYNC_MCP_TARGET: target, FEISHU_SYNC_MCP_HASH: expectedHash },
    stdio: 'ignore', windowsHide: true, timeout: 10_000,
  });
}

/** Write beside the target, then atomically replace only the version we inspected. */
function replace(file: string, before: Snapshot, text: string | null): void {
  if (text === null) {
    if (!sameSnapshot(snapshot(file), before)) return problem('concurrent_change', '配置刚刚被其他程序修改，请刷新后重试。');
    if (before.exists) fs.unlinkSync(file);
    return;
  }
  const tmp = path.join(path.dirname(file), `.feishu-sync-mcp-${crypto.randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, before.exists ? before.mode : 0o600);
    if (process.platform === 'win32' && before.exists) {
      // Restrict the empty temporary file before writing potentially sensitive config.
      fs.closeSync(fd); fd = null;
      windowsFileOperation("$ErrorActionPreference='Stop'; $acl=Get-Acl -LiteralPath $env:FEISHU_SYNC_MCP_TARGET; Set-Acl -LiteralPath $env:FEISHU_SYNC_MCP_TEMP -AclObject $acl", tmp, file);
      fd = fs.openSync(tmp, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return problem('unsafe_file', '临时配置文件不安全，原文件未修改。');
    }
    fs.writeFileSync(fd, text, 'utf8');
    if (process.platform !== 'win32') fs.fchmodSync(fd, before.exists ? before.mode : 0o600);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    if (!sameSnapshot(snapshot(file), before)) return problem('concurrent_change', '配置刚刚被其他程序修改，请刷新后重试。');
    if (!before.exists) {
      // Hard-link creation is exclusive: a concurrently created file is never replaced.
      fs.linkSync(tmp, file);
    } else if (process.platform === 'win32') {
      const expectedHash = crypto.createHash('sha256').update(before.text, 'utf8').digest('hex').toUpperCase();
      windowsFileOperation("$ErrorActionPreference='Stop'; if ((Get-FileHash -LiteralPath $env:FEISHU_SYNC_MCP_TARGET -Algorithm SHA256).Hash -ne $env:FEISHU_SYNC_MCP_HASH) { exit 73 }; [System.IO.File]::Replace($env:FEISHU_SYNC_MCP_TEMP, $env:FEISHU_SYNC_MCP_TARGET, [System.Management.Automation.Language.NullString]::Value, $false)", tmp, file, expectedHash);
    } else {
      fs.renameSync(tmp, file);
    }
  } catch (error) {
    if (error instanceof McpInstallError) throw error;
    if ((error as { status?: number }).status === 73) return problem('concurrent_change', '配置刚刚被其他程序修改，请刷新后重试。');
    return problem('write_failed', '无法安全写入配置文件，请检查权限或其他程序是否正在使用该文件。');
  } finally {
    if (fd !== null) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* renamed, or no temporary file */ }
  }
}

function countProperty(node: JsonNode | undefined, key: string): number {
  return node?.children?.filter((child) => child.type === 'property' && child.children?.[0]?.value === key).length ?? 0;
}
function parseConfig(before: Snapshot, allowEmpty = false): { text: string; bom: string; data: Record<string, unknown>; servers: Record<string, unknown> } {
  const bom = before.exists && before.text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const raw = before.exists ? before.text.slice(bom.length) : '';
  const text = !before.exists || (allowEmpty && raw.trim() === '') ? '{}\n' : raw;
  let data: unknown;
  try { data = JSON.parse(text); } catch { return problem('invalid_json', '配置文件不是有效的 JSON；请修复后重试，原文件未修改。'); }
  if (!object(data) || (data.mcpServers !== undefined && !object(data.mcpServers))) {
    return problem('invalid_config', '配置文件或 mcpServers 不是对象；原文件未修改。');
  }
  const tree = parseTree(text);
  if (!tree || countProperty(tree, 'mcpServers') > 1 || countProperty(findNodeAtLocation(tree, ['mcpServers']), SERVER_NAME) > 1) {
    return problem('invalid_config', '配置中存在重复的 MCP 字段，请先手动检查。');
  }
  return { text, bom, data, servers: (data.mcpServers as Record<string, unknown> | undefined) ?? {} };
}
function patchConfig(text: string, entry: unknown, removeContainer = false): string {
  const pathParts = removeContainer ? ['mcpServers'] : ['mcpServers', SERVER_NAME];
  // Formatting the enclosing object would rewrite unrelated server entries.
  const changed = applyEdits(text, modify(text, pathParts, entry, {}));
  JSON.parse(changed); // Never replace the original with invalid JSON.
  return changed;
}

function parseCodex(before: Snapshot): { text: string; servers: Record<string, unknown> } {
  const text = before.exists ? before.text : '';
  let data: unknown;
  try { data = parseToml(text); } catch { return problem('invalid_config', 'Codex 配置不是有效的 TOML，原文件未修改。'); }
  if (!object(data) || (data.mcp_servers !== undefined && !object(data.mcp_servers))) {
    return problem('invalid_config', 'Codex 的 mcp_servers 不是表，原文件未修改。');
  }
  return { text, servers: (data.mcp_servers as Record<string, unknown> | undefined) ?? {} };
}

/** Only the uniquely marked block created by this installer may be changed. */
function codexBlockRange(text: string, installId: string, name: string): { start: number; end: number } | null {
  const begin = `# feishu-sync-mcp begin ${installId}`;
  const end = `# feishu-sync-mcp end ${installId}`;
  const lines = text.split(/(?<=\n)/);
  let offset = 0, start = -1, finish = -1, begins = 0, ends = 0;
  for (const line of lines) {
    const trimmed = line.replace(/\r?\n$/, '');
    if (trimmed === begin) { begins++; start = offset; }
    if (trimmed === end) { ends++; finish = offset + line.length; }
    offset += line.length;
  }
  if (begins !== 1 || ends !== 1 || start < 0 || finish <= start) return null;
  try {
    const data = parseToml(text.slice(start, finish));
    if (!object(data) || Object.keys(data).some((key) => key !== 'mcp_servers') || !object(data.mcp_servers)
      || Object.keys(data.mcp_servers).length !== 1 || !object(data.mcp_servers[name])) return null;
  } catch { return null; }
  return { start, end: finish };
}

function codexBlock(entry: Record<string, unknown>, installId: string, newline: string, name: string): string {
  return [
    `# feishu-sync-mcp begin ${installId}`,
    `[mcp_servers.${JSON.stringify(name)}]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = ${JSON.stringify(entry.args)}`,
    `[mcp_servers.${JSON.stringify(name)}.env]`,
    ...Object.entries(entry.env as Record<string, string>).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`),
    `# feishu-sync-mcp end ${installId}`,
    '',
  ].join(newline);
}

function patchCodex(text: string, entry: Record<string, unknown> | undefined, installId: string, existing: boolean, name: string): string {
  const range = existing ? codexBlockRange(text, installId, name) : null;
  if (existing && !range) return problem('modified', 'Codex 安装标记已被修改，应用不会覆盖或清理。');
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const block = entry ? codexBlock(entry, installId, newline, name) : '';
  const next = range ? text.slice(0, range.start) + block + text.slice(range.end)
    : text + (text && !text.endsWith('\n') ? newline : '') + block;
  parseCodex({ exists: true, text: next, mode: 0o600 });
  return next;
}

export class McpClientInstaller {
  private readonly home: string;
  private readonly registryFile: string;
  constructor(private readonly options: { dataRoot: string; homeDir?: string; info: () => KbMcpInfoDto; wsl?: WslMcpSupport }) {
    const home = options.homeDir ?? os.homedir();
    // A missing network-backed home must not prevent the rest of the app starting.
    try { this.home = fs.realpathSync(home); } catch { this.home = path.resolve(home); }
    this.registryFile = path.join(options.dataRoot, 'mcp-client-installs.json');
  }
  private targetLocation(target: McpClientTarget, owned?: OwnedEntry): { file: string; wsl?: WslMcpLocation } {
    if (target === 'codex-wsl-shared') {
      if (!this.options.wsl) return problem('wsl_unavailable', 'WSL 安装仅在 Windows 上可用。');
      return { file: path.join(this.home, '.codex', 'config.toml') };
    }
    const client = wslClient(target);
    if (client) {
      if (!this.options.wsl) return problem('wsl_unavailable', 'WSL 安装仅在 Windows 上可用。');
      try {
        const wsl = owned?.wsl ?? this.options.wsl.resolve(client);
        if (owned && (!owned.wsl || owned.path !== wsl.path)) return problem('registry_invalid', 'WSL 安装记录无效，未修改客户端配置。');
        if (client === 'claude' && path.win32.normalize(wsl.path).toLowerCase() === path.win32.join(this.home, '.claude.json').toLowerCase()) {
          return problem('wsl_shared_claude_config', 'WSL 与 Windows 使用同一份 Claude Code 配置。请为 WSL 设置独立的 CLAUDE_CONFIG_DIR。');
        }
        return { file: wsl.path, wsl };
      } catch (error) {
        if (error instanceof McpInstallError) throw error;
        return problem('wsl_unavailable', `无法读取 WSL 默认发行版的 ${client === 'claude' ? 'Claude Code' : 'Codex'} 配置，请检查 WSL 和互操作功能。`);
      }
    }
    if (target === 'agents') return { file: path.join(this.home, '.agents', '.mcp.json') };
    if (target === 'claude') return { file: path.join(this.home, '.claude.json') };
    if (target === 'codex') return { file: path.join(this.home, '.codex', 'config.toml') };
    if (target === 'antigravity') return { file: path.join(this.home, '.gemini', 'config', 'mcp_config.json') };
    return problem('invalid_target', '请选择 .agents、Antigravity、Claude Code 或 Codex。');
  }
  private checkTargetDirectory(target: McpClientTarget, create: boolean, file: string): void {
    try {
      if (!fs.statSync(this.home).isDirectory()) return problem('home_unavailable', '用户目录不可用，请检查后重试。');
    } catch (error) {
      if (error instanceof McpInstallError) throw error;
      return problem('home_unavailable', '用户目录不可用，请检查后重试。');
    }
    if (target === 'claude') return;
    const dirs = target === 'antigravity'
      ? [path.join(this.home, '.gemini'), path.join(this.home, '.gemini', 'config')]
      : [path.dirname(file)];
    for (const dir of dirs) {
      try {
        const stat = fs.lstatSync(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return problem('unsafe_directory', '客户端配置目录不是安全的普通目录，请手动检查。');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (!create) return;
        fs.mkdirSync(dir, { mode: 0o700 });
      }
    }
  }
  private registry(): { before: Snapshot; data: Registry } {
    const before = snapshot(this.registryFile, 64 * 1024);
    if (!before.exists) return { before, data: { version: 1, entries: {} } };
    let data: unknown;
    try { data = JSON.parse(before.text); } catch { return problem('registry_invalid', '安装记录无法读取，未修改客户端配置。'); }
    if (!object(data) || data.version !== 1 || !object(data.entries)) return problem('registry_invalid', '安装记录无效，未修改客户端配置。');
    for (const [target, entry] of Object.entries(data.entries)) {
      if (!object(entry) || typeof entry.path !== 'string' || typeof entry.digest !== 'string' || !/^[0-9a-f]{64}$/.test(entry.digest) || typeof entry.createdServers !== 'boolean' || typeof entry.installId !== 'string' || !/^[0-9a-f-]{36}$/.test(entry.installId)) {
        return problem('registry_invalid', '安装记录无效，未修改客户端配置。');
      }
      const client = wslClient(target);
      if (client && (!object(entry.wsl) || typeof entry.wsl.path !== 'string' || entry.wsl.path !== entry.path
        || typeof entry.wsl.linuxPath !== 'string' || !entry.wsl.linuxPath.startsWith('/') || !entry.wsl.linuxPath.endsWith('/' + WSL_CONFIG_FILES[client])
        || typeof entry.wsl.distro !== 'string' || !entry.wsl.distro || /[\0\r\n]/.test(entry.wsl.distro))) {
        return problem('registry_invalid', 'WSL 安装记录无效，未修改客户端配置。');
      }
    }
    return { before, data: data as unknown as Registry };
  }
  private entry(target: McpClientTarget, info: KbMcpInfoDto, installId: string): Record<string, unknown> {
    if (wslClient(target) || target === 'codex-wsl-shared') {
      if (!this.options.wsl) return problem('wsl_unavailable', 'WSL 安装仅在 Windows 上可用。');
      try {
        const bridge = this.options.wsl.entry(info);
        return { ...(target === 'claude-wsl' ? { type: 'stdio' } : {}), ...bridge, env: { ...bridge.env, FEISHU_SYNC_MCP_INSTALL_ID: installId } };
      } catch {
        return problem('wsl_bridge_unavailable', 'WSL 桥接程序不可用，请更新或重新构建应用。');
      }
    }
    if ('url' in info) {
      if (target === 'agents' || target === 'codex' || target === 'antigravity') {
        try {
          const bridge = localMcpBridgeEntry(info, this.options.dataRoot);
          return { ...(target === 'agents' ? { type: 'stdio' } : {}), ...bridge, env: { ...bridge.env, FEISHU_SYNC_MCP_INSTALL_ID: installId } };
        } catch {
          return problem('local_bridge_unavailable', '本机 MCP 桥接程序不可用，请更新或重新构建应用。');
        }
      }
      return { type: 'http', url: info.url, headers: info.headers };
    }
    // Per-install marker prevents an old registry record claiming a new user entry.
    return { command: info.command, args: info.args, env: { ...info.env, FEISHU_SYNC_MCP_INSTALL_ID: installId } };
  }
  private matchesOwnedEntry(target: McpClientTarget, current: unknown, owned: OwnedEntry, info: KbMcpInfoDto): boolean {
    const currentDigest = digest(current);
    if (currentDigest === owned.digest) return true;
    if (!info.available || !('url' in info)) return false;
    if (target === 'codex') {
      // A bridge staged before the app update can still carry the original HTTP receipt.
      return owned.digest === digest({ url: info.url, http_headers: info.headers })
        && currentDigest === digest(this.entry(target, info, owned.installId));
    }
    if (target !== 'agents') return false;
    // Require both the original installed HTTP receipt and the exact interim
    // launcher. Entries without our receipt or with user edits remain protected.
    if (owned.digest !== digest({ type: 'http', url: info.url, headers: info.headers })) return false;
    const hotfix = sharedBridgeHotfixEntry(this.options.dataRoot, new URL(info.url).port || '80');
    return !!hotfix && currentDigest === digest({ type: 'stdio', ...hotfix });
  }
  private canAdopt(target: McpClientTarget, current: unknown, info: KbMcpInfoDto): boolean {
    if (target !== 'claude-wsl' || !this.options.wsl || !info.available || !('url' in info)) return false;
    const currentDigest = digest(current);
    return currentDigest === digest({ type: 'http', url: info.url, headers: info.headers })
      || currentDigest === digest({ type: 'stdio', ...this.options.wsl.entry(info) });
  }
  private inspect(target: McpClientTarget, registry: Registry, info: KbMcpInfoDto, location?: { file: string; wsl?: WslMcpLocation }): McpInstallStatus {
    let file = '';
    try {
      file = (location ?? this.targetLocation(target, registry.entries[target])).file;
      this.checkTargetDirectory(target, false, file);
      const parsed = isCodex(target) ? parseCodex(snapshot(file)) : parseConfig(snapshot(file), target === 'antigravity');
      const current = parsed.servers[serverName(target)];
      if (current === undefined) return { target, path: file, state: 'not_installed' };
      const owned = registry.entries[target];
      if (!owned && this.canAdopt(target, current, info)) return { target, path: file, state: 'adoptable', message: '已识别现有飞书同步连接。纳入管理后可由应用更新和清理。' };
      if (!owned || owned.path !== file) return { target, path: file, state: 'conflict', message: '已有同名配置，应用不会覆盖或清理。' };
      if (!this.matchesOwnedEntry(target, current, owned, info)) return { target, path: file, state: 'modified', message: '配置已被其他程序或用户修改，应用不会覆盖或清理。' };
      if (isCodex(target) && !codexBlockRange(parsed.text, owned.installId, serverName(target))) return { target, path: file, state: 'modified', message: 'Codex 安装标记或其范围已被修改，应用不会覆盖或清理。' };
      const desired = digest(this.entry(target, info, owned.installId));
      return { target, path: file, state: owned.digest === desired && digest(current) === desired ? 'installed' : 'needs_update' };
    } catch (error) {
      return { target, path: file, state: 'invalid', message: error instanceof McpInstallError ? error.message : '无法读取配置文件。' };
    }
  }
  status(): McpInstallStatus[] {
    const { data } = this.registry();
    const info = this.options.info();
    const targets = this.options.wsl ? MCP_CLIENT_TARGETS : MCP_CLIENT_TARGETS.filter((target) => !wslClient(target) && target !== 'codex-wsl-shared');
    return targets.map((target) => this.inspect(target, data, info));
  }
  migrateManaged(): void {
    const registry = this.registry().data;
    const info = this.options.info();
    const targets: McpClientTarget[] = ['agents', 'claude', 'codex', 'antigravity'];
    // Merely starting the desktop app must not start an unused WSL distribution.
    if (this.options.wsl) {
      for (const target of ['claude-wsl', 'codex-wsl', 'codex-wsl-shared'] as const) {
        if (registry.entries[target]) targets.push(target);
      }
    }
    for (const { target, state } of targets.map((item) => this.inspect(item, registry, info))) {
      if (state !== 'needs_update') continue;
      try { this.install(target); }
      catch { console.warn(`[local MCP] Could not update the managed ${target} configuration`); }
    }
  }
  install(target: McpClientTarget): McpInstallStatus {
    const info = this.options.info();
    if (!info.available) return problem('mcp_unavailable', '本地 MCP 程序不可用，请先构建或更新应用。');
    const registry = this.registry();
    const location = this.targetLocation(target, registry.data.entries[target]);
    const file = location.file;
    const currentStatus = this.inspect(target, registry.data, info, location);
    if (currentStatus.state === 'conflict' || currentStatus.state === 'modified' || currentStatus.state === 'invalid') {
      return problem(currentStatus.state, currentStatus.message ?? '配置不可修改。');
    }
    this.checkTargetDirectory(target, !(location.wsl && isWslUnc(file) && this.options.wsl?.replace), file);
    const before = snapshot(file);
    const parsed = isCodex(target) ? parseCodex(before) : parseConfig(before, target === 'antigravity');
    // Recheck after directory creation so a newly created user entry is never overwritten.
    const present = parsed.servers[serverName(target)];
    const owned = registry.data.entries[target];
    if (present !== undefined && !(owned ? owned.path === file && this.matchesOwnedEntry(target, present, owned, info)
      : currentStatus.state === 'adoptable' && this.canAdopt(target, present, info))) return problem('concurrent_change', '配置刚刚发生变化，请刷新后重试。');
    const stillOwned = present !== undefined && owned?.path === file;
    const installId = stillOwned ? owned.installId : crypto.randomUUID();
    const entry = this.entry(target, info, installId);
    const nextText = isCodex(target) ? patchCodex(parsed.text, entry, installId, stillOwned, serverName(target)) : ('bom' in parsed ? parsed.bom : '') + patchConfig(parsed.text, entry);
    const next: Registry = { version: 1, entries: { ...registry.data.entries, [target]: { path: file, digest: digest(entry), installId, createdServers: stillOwned ? owned.createdServers : isCodex(target) ? false : (parsed as ReturnType<typeof parseConfig>).data.mcpServers === undefined, ...(location.wsl ? { wsl: location.wsl } : {}) } } };
    this.commit(file, before, nextText, registry.before, next, false, location.wsl);
    return this.inspect(target, next, info);
  }
  remove(target: McpClientTarget): McpInstallStatus {
    const registry = this.registry();
    const location = this.targetLocation(target, registry.data.entries[target]);
    const file = location.file;
    const info = this.options.info();
    const state = this.inspect(target, registry.data, info);
    if (state.state === 'adoptable') return problem('not_managed', '请先将该连接纳入管理。');
    if (state.state === 'conflict' || state.state === 'modified' || state.state === 'invalid') return problem(state.state, state.message ?? '配置不可清理。');
    const owned = registry.data.entries[target];
    if (!owned || owned.path !== file) return state;
    const before = snapshot(file);
    const parsed = isCodex(target) ? parseCodex(before) : parseConfig(before, target === 'antigravity');
    const current = parsed.servers[serverName(target)];
    if (current !== undefined && !this.matchesOwnedEntry(target, current, owned, info)) return problem('concurrent_change', '配置刚刚发生变化，请刷新后重试。');
    let nextText = before.text;
    if (current !== undefined) {
      const removeContainer = owned.createdServers && Object.keys(parsed.servers).length === 1;
      nextText = isCodex(target) ? patchCodex(parsed.text, undefined, owned.installId, true, serverName(target)) : ('bom' in parsed ? parsed.bom : '') + patchConfig(parsed.text, undefined, removeContainer);
    }
    const entries = { ...registry.data.entries }; delete entries[target];
    const next: Registry = { version: 1, entries };
    this.commit(file, before, current === undefined ? null : nextText, registry.before, next, current === undefined, location.wsl);
    return { target, path: file, state: 'not_installed' };
  }
  private commit(file: string, before: Snapshot, text: string | null, registryBefore: Snapshot, registry: Registry, skipTarget = false, wsl?: WslMcpLocation): void {
    const replaceTarget = (old: Snapshot, value: string | null) => {
      if (wsl && isWslUnc(file) && this.options.wsl?.replace) {
        try { this.options.wsl.replace(wsl, old, value); }
        catch (error) {
          if ((error as { status?: number }).status === 73) return problem('concurrent_change', '配置刚刚被其他程序修改，请刷新后重试。');
          return problem('write_failed', '无法安全写入 WSL 配置，请检查权限或其他程序是否正在使用该文件。');
        }
      } else replace(file, old, value);
    };
    if (!skipTarget) replaceTarget(before, text);
    try {
      replace(this.registryFile, registryBefore, JSON.stringify(registry, null, 2) + '\n');
    } catch (error) {
      if (!skipTarget) {
        try {
          const current = snapshot(file);
          if (current.exists && current.text === text) replaceTarget(current, before.exists ? before.text : null);
        } catch { /* Never overwrite a concurrent edit during rollback. */ }
      }
      throw error;
    }
  }
}
