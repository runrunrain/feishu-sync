import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse as parseToml } from 'smol-toml';
import { Hono } from 'hono';
import { McpClientInstaller } from '../src/kb/mcp-client-installer.js';
import * as localBridge from '../src/kb/local-mcp-bridge-entry.js';
import { kbMcpInstallRoutes } from '../src/routes/kb-mcp-install.js';
import type { KbMcpInfoDto } from '../src/types/agent-knowledge.js';
import type { WslMcpSupport } from '../src/kb/wsl-mcp-install.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-install-'))); roots.push(root);
  const home = path.join(root, 'home'); const dataRoot = path.join(root, 'data');
  fs.mkdirSync(home); fs.mkdirSync(dataRoot);
  const info: KbMcpInfoDto = { available: true, command: 'app.exe', args: ['mcp.cjs', '--kb-root', 'old-root'], env: { ELECTRON_RUN_AS_NODE: '1' }, alternative: { command: 'node', args: [], note: '' }, snippet: '' };
  const installer = new McpClientInstaller({ homeDir: home, dataRoot, info: () => info });
  return { root, home, dataRoot, info, installer, agents: path.join(home, '.agents', '.mcp.json'), claude: path.join(home, '.claude.json'), codex: path.join(home, '.codex', 'config.toml'), antigravity: path.join(home, '.gemini', 'config', 'mcp_config.json') };
}
function read(file: string) { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
function wslFixture() {
  const f = fixture();
  const wslClaude = path.join(f.root, 'wsl-home', '.claude.json');
  const httpInfo: KbMcpInfoDto = { available: true, url: 'http://127.0.0.1:47392/mcp', headers: { Authorization: 'Bearer fixture-only' }, snippet: '' };
  const wsl: WslMcpSupport = {
    resolve: (client) => client === 'claude'
      ? { path: wslClaude, distro: 'Ubuntu-Fixture', linuxPath: '/home/fixture/.claude.json' }
      : { path: f.codex, distro: 'Ubuntu-Fixture', linuxPath: '/home/fixture/.codex/config.toml' },
    entry: () => ({ command: 'cmd.exe', args: ['/d', '/v:on', '/c', '!FEISHU_SYNC_BRIDGE_SHIM!'], env: { FEISHU_SYNC_BRIDGE_SHIM: 'C:\\app path\\kb-mcp-wsl.cmd', FEISHU_SYNC_BRIDGE_PORT: '47392', WSLENV: 'FEISHU_SYNC_BRIDGE_SHIM:FEISHU_SYNC_BRIDGE_PORT' } }),
  };
  const installer = new McpClientInstaller({ homeDir: f.home, dataRoot: f.dataRoot, info: () => httpInfo, wsl });
  return { ...f, installer, wsl, httpInfo, wslClaude };
}

describe('用户级 MCP 安装与清理', () => {
  it('显式接管 WSL Claude 已有桥接，随后按安装记录更新和清理', () => {
    const f = wslFixture();
    fs.mkdirSync(path.dirname(f.wslClaude));
    const bridge = { type: 'stdio', ...f.wsl.entry(f.httpInfo) };
    const profile = { projects: { '/game': { mcpServers: { 'feishu-kb': { command: 'project-server' } } } }, mcpServers: { other: { command: 'keep' } } };
    fs.writeFileSync(f.claude, '{"mcpServers":{"feishu-kb":{"command":"windows-only"}}}');
    const windowsBefore = fs.readFileSync(f.claude, 'utf8');
    const write = (entry: object) => fs.writeFileSync(f.wslClaude, JSON.stringify({ ...profile, mcpServers: { ...profile.mcpServers, 'feishu-kb': entry } }));
    const status = () => f.installer.status().find(({ target }) => target === 'claude-wsl');
    write({ ...bridge, args: ['foreign-script'] });
    expect(status()?.state).toBe('conflict');
    expect(() => f.installer.install('claude-wsl')).toThrow(/同名配置/);
    write({ type: 'http', url: f.httpInfo.url, headers: { Authorization: 'Bearer custom' } });
    expect(status()?.state).toBe('conflict');
    write({ type: 'http', url: f.httpInfo.url, headers: f.httpInfo.headers });
    expect(status()?.state).toBe('adoptable');
    write(bridge);
    expect(status()?.state).toBe('adoptable');
    f.installer.migrateManaged();
    expect(() => f.installer.remove('claude-wsl')).toThrow(/先将该连接纳入管理/);
    expect(f.installer.install('claude-wsl')).toMatchObject({ state: 'installed', path: f.wslClaude });
    const installed = read(f.wslClaude).mcpServers['feishu-kb'];
    expect(installed).toEqual({ ...bridge, env: { ...bridge.env, FEISHU_SYNC_MCP_INSTALL_ID: expect.any(String) } });
    expect(JSON.stringify(installed)).not.toContain('fixture-only');
    const updatedEnv = { ...bridge.env, FEISHU_SYNC_BRIDGE_SHIM: 'updated-shim.cmd' };
    const resolve = vi.fn(() => { throw new Error('must use the recorded WSL profile'); });
    f.wsl.resolve = resolve;
    f.wsl.entry = () => ({ command: bridge.command, args: bridge.args, env: updatedEnv });
    expect(status()?.state).toBe('needs_update');
    f.installer.migrateManaged();
    expect(status()?.state).toBe('installed');
    expect(read(f.wslClaude).mcpServers['feishu-kb'].env).toEqual({ ...updatedEnv, FEISHU_SYNC_MCP_INSTALL_ID: installed.env.FEISHU_SYNC_MCP_INSTALL_ID });
    expect(f.installer.remove('claude-wsl').state).toBe('not_installed');
    expect(resolve).not.toHaveBeenCalledWith('claude');
    expect(read(f.wslClaude)).toEqual(profile);
    expect(fs.readFileSync(f.claude, 'utf8')).toBe(windowsBefore);
  });

  it('WSL Claude 新装时创建用户配置，并拒绝写入与 Windows 共用的 Claude 配置', () => {
    const f = wslFixture();
    expect(f.installer.install('claude-wsl').state).toBe('installed');
    expect(Object.keys(read(f.wslClaude).mcpServers)).toEqual(['feishu-kb']);
    expect(f.installer.remove('claude-wsl').state).toBe('not_installed');
    expect(read(f.wslClaude)).toEqual({});
    f.wsl.resolve = () => ({ path: f.claude, distro: 'Ubuntu-Fixture', linuxPath: '/mnt/c/profile/.claude.json' });
    expect(() => f.installer.install('claude-wsl')).toThrow(/同一份 Claude Code 配置/);
    expect(fs.existsSync(f.claude)).toBe(false);
  });

  it('WSL 一键安装保留共用文件中的 Windows 和内网配置，迁移与清理只作用于 WSL 条目', () => {
    const f = wslFixture(); fs.mkdirSync(path.dirname(f.codex));
    vi.spyOn(localBridge, 'localMcpBridgeEntry').mockReturnValue({ command: 'native-bridge', args: [], env: {} });
    fs.writeFileSync(f.codex, '[mcp_servers.lan]\nurl = "http://192.168.1.10:47391/mcp"\n');
    expect(f.installer.install('codex').state).toBe('installed');
    const before = fs.readFileSync(f.codex, 'utf8');
    expect(f.installer.install('codex-wsl')).toMatchObject({ path: f.codex, state: 'installed' });
    let config: any = parseToml(fs.readFileSync(f.codex, 'utf8'));
    expect(config.mcp_servers['feishu-kb'].command).toBe('native-bridge');
    expect(config.mcp_servers.lan.url).toBe('http://192.168.1.10:47391/mcp');
    expect(config.mcp_servers['feishu-kb-wsl']).toMatchObject({ command: 'cmd.exe', args: ['/d', '/v:on', '/c', '!FEISHU_SYNC_BRIDGE_SHIM!'] });
    expect(JSON.stringify(config.mcp_servers['feishu-kb-wsl'])).not.toContain('fixture-only');
    f.installer.migrateManaged();
    config = parseToml(fs.readFileSync(f.codex, 'utf8'));
    expect(config.mcp_servers['feishu-kb-wsl'].command).toBe('cmd.exe');
    expect(f.installer.remove('codex-wsl').state).toBe('not_installed');
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(before);
    expect(f.installer.status().find((item) => item.target === 'codex')?.state).toBe('installed');
  });

  it('WSL 独立用户目录的安装不更改 Windows 配置，且未安装时后台迁移不会启动 WSL', () => {
    const f = wslFixture(); fs.mkdirSync(path.dirname(f.codex));
    fs.writeFileSync(f.codex, '[mcp_servers.windows]\ncommand = "keep"\n');
    const before = fs.readFileSync(f.codex, 'utf8');
    const separate = path.join(f.root, 'wsl-home', '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(separate), { recursive: true });
    const resolve = vi.fn(() => ({ path: separate, distro: 'Ubuntu-Fixture', linuxPath: '/home/fixture/.codex/config.toml' }));
    f.wsl.resolve = resolve;
    f.installer.migrateManaged();
    expect(resolve).not.toHaveBeenCalled();
    expect(f.installer.install('codex-wsl')).toMatchObject({ state: 'installed', path: separate });
    expect((parseToml(fs.readFileSync(separate, 'utf8')) as any).mcp_servers['feishu-kb-wsl'].command).toBe('cmd.exe');
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(before);
    f.installer.remove('codex-wsl');
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(before);
  });

  it('WSL 与 Windows 共用配置时安装到 Windows 用户配置，不依赖 WSL 默认环境变量', () => {
    const f = wslFixture(); fs.mkdirSync(path.dirname(f.codex));
    const original = '[mcp_servers."feishu-kb"]\nurl = "http://127.0.0.1:47392/mcp"\n';
    fs.writeFileSync(f.codex, original);
    f.wsl.resolve = () => { throw new Error('WSL environment should not be inspected'); };
    expect(f.installer.install('codex-wsl-shared')).toMatchObject({ state: 'installed', path: f.codex });
    const parsed: any = parseToml(fs.readFileSync(f.codex, 'utf8'));
    expect(parsed.mcp_servers['feishu-kb'].url).toBe('http://127.0.0.1:47392/mcp');
    expect(parsed.mcp_servers['feishu-kb-wsl'].command).toBe('cmd.exe');
    const oldBridge = f.wsl.entry(f.httpInfo);
    f.wsl.entry = () => ({ ...oldBridge, env: { ...oldBridge.env, FEISHU_SYNC_BRIDGE_SHIM: 'C:\\updated app\\kb-mcp-wsl.cmd' } });
    expect(f.installer.status().find((item) => item.target === 'codex-wsl-shared')?.state).toBe('needs_update');
    f.installer.migrateManaged();
    const migrated: any = parseToml(fs.readFileSync(f.codex, 'utf8'));
    expect(migrated.mcp_servers['feishu-kb-wsl'].env.FEISHU_SYNC_BRIDGE_SHIM).toBe('C:\\updated app\\kb-mcp-wsl.cmd');
    expect(migrated.mcp_servers['feishu-kb'].url).toBe('http://127.0.0.1:47392/mcp');
    f.installer.remove('codex-wsl-shared');
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(original);
  });

  it('拒绝接管 WSL 同名配置，且拒绝删除安装标记内新增的其他服务', () => {
    const f = wslFixture(); fs.mkdirSync(path.dirname(f.codex));
    const foreign = '[mcp_servers."feishu-kb-wsl"]\ncommand = "user-owned"\n'; fs.writeFileSync(f.codex, foreign);
    expect(f.installer.status().find((item) => item.target === 'codex-wsl')?.state).toBe('conflict');
    expect(() => f.installer.install('codex-wsl')).toThrow(/已有同名配置/);
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(foreign);
    fs.writeFileSync(f.codex, 'model = "fixture"\n'); f.installer.install('codex-wsl');
    const edited = fs.readFileSync(f.codex, 'utf8').replace('# feishu-sync-mcp end ', '[mcp_servers.keep]\ncommand = "user-owned"\n# feishu-sync-mcp end ');
    fs.writeFileSync(f.codex, edited);
    expect(f.installer.status().find((item) => item.target === 'codex-wsl')?.state).toBe('modified');
    expect(() => f.installer.remove('codex-wsl')).toThrow(/范围已被修改/);
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(edited);
  });

  it('WSL 不可用时返回诊断，不更改 Windows 配置', () => {
    const f = wslFixture(); fs.mkdirSync(path.dirname(f.codex));
    fs.writeFileSync(f.codex, 'model = "preserve"\n');
    f.wsl.resolve = () => { throw new Error('wsl unavailable'); };
    expect(f.installer.status().find((item) => item.target === 'codex-wsl')).toMatchObject({ state: 'invalid', message: expect.stringMatching(/WSL 默认发行版/) });
    expect(() => f.installer.install('codex-wsl')).toThrow(/WSL 默认发行版/);
    expect(fs.readFileSync(f.codex, 'utf8')).toBe('model = "preserve"\n');
  });

  it.each([false, true])('migrates managed Codex entries and receipts (bridge already staged: %s)', (staged) => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.codex));
    fs.writeFileSync(f.codex, '[mcp_servers.other]\ncommand = "another-tool"\n');
    for (const target of ['agents', 'claude', 'codex'] as const) f.installer.install(target);
    const url = 'http://127.0.0.1:47392/mcp';
    const headers = { Authorization: 'Bearer fixture-only' };
    const info = { available: true, url, headers, snippet: '' };
    const oldInstaller = new McpClientInstaller({ homeDir: f.home, dataRoot: f.dataRoot, info: () => info });
    // Build a managed HTTP entry with the same JSON format as the previous shared target.
    oldInstaller.install('claude');
    const registryFile = path.join(f.dataRoot, 'mcp-client-installs.json');
    const registry = read(registryFile);
    registry.entries.agents = { ...registry.entries.claude, path: f.agents };
    // Keep the legacy HTTP receipt, including when the bridge was staged separately.
    const { installId } = registry.entries.codex;
    const http = { http_headers: headers, url };
    registry.entries.codex.digest = createHash('sha256').update(JSON.stringify(http)).digest('hex');
    const transport = staged
      ? `command = "bridge"\nargs = ["fixture.cjs"]\n[mcp_servers."feishu-kb".env]\nFEISHU_SYNC_MCP_INSTALL_ID = "${installId}"`
      : `url = "${url}"\n[mcp_servers."feishu-kb".http_headers]\nAuthorization = "${headers.Authorization}"`;
    fs.writeFileSync(f.codex, `[mcp_servers.other]\ncommand = "another-tool"\n# feishu-sync-mcp begin ${installId}\n[mcp_servers."feishu-kb"]\n${transport}\n# feishu-sync-mcp end ${installId}\n`);
    fs.writeFileSync(registryFile, JSON.stringify(registry));
    fs.copyFileSync(f.claude, f.agents);
    vi.spyOn(localBridge, 'localMcpBridgeEntry').mockReturnValue({ command: 'bridge', args: ['fixture.cjs'], env: {} });
    const installer = new McpClientInstaller({
      homeDir: f.home, dataRoot: f.dataRoot, info: () => info,
    });
    expect(installer.status().find(({ target }) => target === 'codex')?.state).toBe('needs_update');
    installer.migrateManaged();
    expect(installer.status().map(({ state }) => state)).toEqual(['installed', 'installed', 'installed', 'not_installed']);
    expect(read(f.agents).mcpServers['feishu-kb']).toEqual({
      type: 'stdio', command: 'bridge', args: ['fixture.cjs'], env: { FEISHU_SYNC_MCP_INSTALL_ID: expect.any(String) },
    });
    expect(read(f.claude).mcpServers['feishu-kb']).toEqual({ type: 'http', url, headers });
    const config = parseToml(fs.readFileSync(f.codex, 'utf8')) as any;
    expect(config.mcp_servers['feishu-kb']).toEqual({ command: 'bridge', args: ['fixture.cjs'], env: { FEISHU_SYNC_MCP_INSTALL_ID: installId } });
    expect(fs.readFileSync(f.codex, 'utf8')).not.toContain(headers.Authorization);
    expect(config.mcp_servers.other.command).toBe('another-tool');
    installer.remove('codex');
    expect(fs.readFileSync(f.codex, 'utf8')).toBe('[mcp_servers.other]\ncommand = "another-tool"\n');
  });

  it('合并到 .agents 并只清理本应用条目，保留其他配置和换行格式', () => {
    const f = fixture(); fs.mkdirSync(path.dirname(f.agents));
    const original = '\uFEFF{\r\n  "notes": "keep exactly",\r\n  "mcpServers": {\r\n    "existing": { "command": "other", "args": ["a"] }\r\n  },\r\n  "unknown": {"x": 42}\r\n}\r\n';
    fs.writeFileSync(f.agents, original);
    expect(f.installer.status().find((item) => item.target === 'agents')?.state).toBe('not_installed');
    expect(f.installer.install('agents').state).toBe('installed');
    const installed = fs.readFileSync(f.agents, 'utf8');
    expect(installed.startsWith('\uFEFF')).toBe(true);
    expect(installed).toContain('"existing": { "command": "other", "args": ["a"] }');
    expect(installed).toContain('"unknown": {"x": 42}');
    expect(installed.replaceAll('\r\n', '')).not.toContain('\n');
    expect(read(f.agents).mcpServers['feishu-kb']).toEqual({ command: 'app.exe', args: f.info.args, env: { ...f.info.env, FEISHU_SYNC_MCP_INSTALL_ID: expect.any(String) } });
    expect(f.installer.install('agents').state).toBe('installed');
    const data = read(f.agents); data.userAdded = { enabled: true }; fs.writeFileSync(f.agents, JSON.stringify(data, null, 2));
    expect(f.installer.remove('agents').state).toBe('not_installed');
    expect(read(f.agents)).toEqual({ notes: 'keep exactly', mcpServers: { existing: { command: 'other', args: ['a'] } }, unknown: { x: 42 }, userAdded: { enabled: true } });
  });

  it('Claude 用户级位置是 ~/.claude.json，创建的空 MCP 容器可安全清除', () => {
    const f = fixture();
    fs.writeFileSync(f.claude, '{"projects":{"original":{"enabled":true}},"unknown":17}\n');
    expect(f.installer.install('claude')).toMatchObject({ path: f.claude, state: 'installed' });
    expect(read(f.claude).projects.original.enabled).toBe(true);
    expect(read(f.claude).mcpServers['feishu-kb'].args).toEqual(f.info.args);
    f.installer.remove('claude');
    expect(read(f.claude)).toEqual({ projects: { original: { enabled: true } }, unknown: 17 });
  });

  it('Codex TOML 安装、更新和清理保留其他服务与用户配置', () => {
    const f = fixture(); fs.mkdirSync(path.dirname(f.codex));
    const original = '# 用户原有配置\r\nmodel = "example"\r\n[mcp_servers.other]\r\ncommand = "other tool"\r\n';
    fs.writeFileSync(f.codex, original);
    f.info.command = '/应用/Feishu Sync'; f.info.args = ['含 空格', '引号"路径'];
    expect(f.installer.install('codex')).toMatchObject({ path: f.codex, state: 'installed' });
    let text = fs.readFileSync(f.codex, 'utf8');
    expect(text.startsWith(original)).toBe(true);
    expect(text.replaceAll('\r\n', '')).not.toContain('\n');
    let parsed: any = parseToml(text);
    expect(parsed.mcp_servers.other.command).toBe('other tool');
    expect(parsed.mcp_servers['feishu-kb']).toMatchObject({ command: f.info.command, args: f.info.args, env: { ELECTRON_RUN_AS_NODE: '1' } });
    f.info.args = ['new-root'];
    expect(f.installer.status().find((item) => item.target === 'codex')?.state).toBe('needs_update');
    f.installer.install('codex');
    text = fs.readFileSync(f.codex, 'utf8'); parsed = parseToml(text);
    expect(parsed.mcp_servers['feishu-kb'].args).toEqual(['new-root']);
    expect(f.installer.remove('codex').state).toBe('not_installed');
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(original);
  });

  it('Codex 同名配置或安装块被修改时拒绝覆盖和清理', () => {
    const f = fixture(); fs.mkdirSync(path.dirname(f.codex));
    const foreign = '[mcp_servers."feishu-kb"]\ncommand = "mine"\n'; fs.writeFileSync(f.codex, foreign);
    expect(f.installer.status().find((item) => item.target === 'codex')?.state).toBe('conflict');
    expect(() => f.installer.install('codex')).toThrow();
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(foreign);
    fs.writeFileSync(f.codex, 'model = "example"\n'); f.installer.install('codex');
    const modified = fs.readFileSync(f.codex, 'utf8').replace('command = "app.exe"', 'command = "my-command"');
    fs.writeFileSync(f.codex, modified);
    expect(f.installer.status().find((item) => item.target === 'codex')?.state).toBe('modified');
    expect(() => f.installer.remove('codex')).toThrow();
    expect(fs.readFileSync(f.codex, 'utf8')).toBe(modified);
  });

  it('Antigravity 支持空文件初始化、无 type 桥接迁移与清理', () => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.antigravity), { recursive: true });
    fs.writeFileSync(f.antigravity, '');
    const httpInfo: KbMcpInfoDto = { available: true, url: 'http://127.0.0.1:47392/mcp', headers: { Authorization: 'Bearer fixture-only' }, snippet: '' };
    const bridgeSpy = vi.spyOn(localBridge, 'localMcpBridgeEntry').mockReturnValue({
      command: 'cmd.exe',
      args: ['/d', '/v:on', '/c', '!FEISHU_SYNC_BRIDGE_SHIM!'],
      env: { FEISHU_SYNC_BRIDGE_SHIM: 'C:\\app\\kb-mcp-wsl.cmd', FEISHU_SYNC_BRIDGE_PORT: '47392' },
    });
    const installer = new McpClientInstaller({ homeDir: f.home, dataRoot: f.dataRoot, info: () => httpInfo });
    expect(installer.status().find(({ target }) => target === 'antigravity')).toMatchObject({ state: 'not_installed', path: f.antigravity });
    expect(installer.install('antigravity')).toMatchObject({ state: 'installed', path: f.antigravity });
    const installed = read(f.antigravity).mcpServers['feishu-kb'];
    expect(installed).not.toHaveProperty('type');
    expect(installed).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/v:on', '/c', '!FEISHU_SYNC_BRIDGE_SHIM!'],
      env: { FEISHU_SYNC_BRIDGE_SHIM: 'C:\\app\\kb-mcp-wsl.cmd', FEISHU_SYNC_BRIDGE_PORT: '47392', FEISHU_SYNC_MCP_INSTALL_ID: expect.any(String) },
    });
    expect(JSON.stringify(installed)).not.toContain('fixture-only');
    const installId = installed.env.FEISHU_SYNC_MCP_INSTALL_ID;
    bridgeSpy.mockReturnValue({
      command: 'cmd.exe',
      args: ['/d', '/v:on', '/c', '!FEISHU_SYNC_BRIDGE_SHIM!'],
      env: { FEISHU_SYNC_BRIDGE_SHIM: 'C:\\updated\\kb-mcp-wsl.cmd', FEISHU_SYNC_BRIDGE_PORT: '47392' },
    });
    expect(installer.status().find(({ target }) => target === 'antigravity')?.state).toBe('needs_update');
    installer.migrateManaged();
    expect(installer.status().find(({ target }) => target === 'antigravity')?.state).toBe('installed');
    expect(read(f.antigravity).mcpServers['feishu-kb'].env).toEqual({
      FEISHU_SYNC_BRIDGE_SHIM: 'C:\\updated\\kb-mcp-wsl.cmd',
      FEISHU_SYNC_BRIDGE_PORT: '47392',
      FEISHU_SYNC_MCP_INSTALL_ID: installId,
    });
    expect(installer.remove('antigravity').state).toBe('not_installed');
    expect(read(f.antigravity)).toEqual({});
  });

  it('Antigravity 创建嵌套目录、保留其他服务并拒绝冲突或非安全路径', () => {
    const f = fixture();
    expect(f.installer.status().find(({ target }) => target === 'antigravity')?.state).toBe('not_installed');
    expect(fs.existsSync(path.join(f.home, '.gemini'))).toBe(false);
    expect(f.installer.install('antigravity')).toMatchObject({ state: 'installed', path: f.antigravity });
    expect(read(f.antigravity).mcpServers['feishu-kb']).not.toHaveProperty('type');
    expect(f.installer.remove('antigravity').state).toBe('not_installed');
    const existing = { mcpServers: { 'sqlite-helper': { command: 'sqlite-mcp' } } };
    fs.writeFileSync(f.antigravity, JSON.stringify(existing));
    expect(f.installer.install('antigravity').state).toBe('installed');
    expect(read(f.antigravity).mcpServers['sqlite-helper']).toEqual(existing.mcpServers['sqlite-helper']);
    expect(f.installer.remove('antigravity').state).toBe('not_installed');
    expect(read(f.antigravity)).toEqual(existing);

    const conflict = '{"mcpServers":{"feishu-kb":{"command":"manual"}}}';
    fs.writeFileSync(f.antigravity, conflict);
    expect(f.installer.status().find(({ target }) => target === 'antigravity')?.state).toBe('conflict');
    expect(() => f.installer.install('antigravity')).toThrow(/已有同名配置/);
    expect(() => f.installer.remove('antigravity')).toThrow(/已有同名配置/);
    expect(fs.readFileSync(f.antigravity, 'utf8')).toBe(conflict);

    fs.writeFileSync(f.antigravity, '{bad');
    expect(f.installer.status().find(({ target }) => target === 'antigravity')?.state).toBe('invalid');
    expect(() => f.installer.install('antigravity')).toThrow(/有效的 JSON/);
    expect(fs.readFileSync(f.antigravity, 'utf8')).toBe('{bad');

    const unsafe = fixture();
    fs.writeFileSync(path.join(unsafe.home, '.gemini'), 'not-a-directory');
    expect(unsafe.installer.status().find(({ target }) => target === 'antigravity')?.state).toBe('invalid');
    expect(() => unsafe.installer.install('antigravity')).toThrow(/普通目录/);
  });

  it('用户在应用创建的 MCP 容器中新增条目后，清理保留该容器和新增条目', () => {
    const f = fixture(); f.installer.install('claude');
    const edited = read(f.claude); edited.mcpServers.other = { command: 'user-tool' }; fs.writeFileSync(f.claude, JSON.stringify(edited));
    f.installer.remove('claude');
    expect(read(f.claude)).toEqual({ mcpServers: { other: { command: 'user-tool' } } });
  });

  it.skipIf(process.platform === 'win32')('保留已有配置文件的权限位', () => {
    const f = fixture(); fs.writeFileSync(f.claude, '{"other":true}'); fs.chmodSync(f.claude, 0o640);
    f.installer.install('claude');
    expect(fs.statSync(f.claude).mode & 0o777).toBe(0o640);
    f.installer.remove('claude');
    expect(fs.statSync(f.claude).mode & 0o777).toBe(0o640);
  });

  it.skipIf(process.platform !== 'win32')('Windows 下安装与清理均保留原文件 ACL', () => {
    const f = fixture(); fs.writeFileSync(f.claude, '{"other":true}');
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = (script: string) => execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { SystemRoot: systemRoot, FEISHU_SYNC_TEST_ACL_FILE: f.claude }, windowsHide: true, encoding: 'utf8',
    }).trim();
    const before = command("$ErrorActionPreference='Stop'; $acl=Get-Acl -LiteralPath $env:FEISHU_SYNC_TEST_ACL_FILE; $acl.SetAccessRuleProtection($true,$false); $name=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name; $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($name,'FullControl','Allow'); $acl.SetAccessRule($rule); Set-Acl -LiteralPath $env:FEISHU_SYNC_TEST_ACL_FILE -AclObject $acl; (Get-Acl -LiteralPath $env:FEISHU_SYNC_TEST_ACL_FILE).Sddl");
    f.installer.install('claude');
    expect(command('(Get-Acl -LiteralPath $env:FEISHU_SYNC_TEST_ACL_FILE).Sddl')).toBe(before);
    f.installer.remove('claude');
    expect(command('(Get-Acl -LiteralPath $env:FEISHU_SYNC_TEST_ACL_FILE).Sddl')).toBe(before);
  });

  it('拒绝覆盖未由应用安装的同名条目，也不清除用户修改过的条目', () => {
    const f = fixture(); fs.mkdirSync(path.dirname(f.agents));
    const original = '{"mcpServers":{"feishu-kb":{"command":"mine"},"other":{"url":"https://example.org"}}}';
    fs.writeFileSync(f.agents, original);
    expect(f.installer.status()[0].state).toBe('conflict');
    expect(() => f.installer.install('agents')).toThrow(/已有同名配置/);
    expect(() => f.installer.remove('agents')).toThrow(/已有同名配置/);
    expect(fs.readFileSync(f.agents, 'utf8')).toBe(original);
    fs.writeFileSync(f.agents, '{"mcpServers":{"other":{"command":"other"}}}');
    f.installer.install('agents');
    const edited = read(f.agents); edited.mcpServers['feishu-kb'].args.push('--custom'); fs.writeFileSync(f.agents, JSON.stringify(edited));
    expect(f.installer.status()[0].state).toBe('modified');
    expect(() => f.installer.remove('agents')).toThrow(/已被其他程序或用户修改/);
    expect(read(f.agents)).toEqual(edited);
  });

  it('标准库位置变化后，只更新仍由应用管理的配置', () => {
    const f = fixture(); f.installer.install('claude');
    f.info.args = ['mcp.cjs', '--kb-root', 'new-root'];
    expect(f.installer.status()[1].state).toBe('needs_update');
    f.installer.install('claude');
    expect(read(f.claude).mcpServers['feishu-kb'].args).toEqual(f.info.args);
    expect(f.installer.status()[1].state).toBe('installed');
  });

  it('带空格、中文和引号的用户目录可安全安装与清理', () => {
    const f = fixture();
    const home = path.join(f.root, "用户 & '资料'"); fs.mkdirSync(home);
    const file = path.join(home, '.claude.json'); fs.writeFileSync(file, '{"other":"保留"}');
    const installer = new McpClientInstaller({ homeDir: home, dataRoot: f.dataRoot, info: () => f.info });
    installer.install('claude');
    expect(read(file).other).toBe('保留');
    installer.remove('claude');
    expect(read(file)).toEqual({ other: '保留' });
  });

  it('旧安装记录不能接管后来由用户新建的同名配置', () => {
    const f = fixture(); f.installer.install('claude');
    const old = read(f.claude).mcpServers['feishu-kb'];
    fs.writeFileSync(f.claude, JSON.stringify({ mcpServers: {} }));
    expect(f.installer.status()[1].state).toBe('not_installed');
    const userEntry = { command: old.command, args: old.args, env: { ...f.info.env } };
    fs.writeFileSync(f.claude, JSON.stringify({ mcpServers: { 'feishu-kb': userEntry } }));
    expect(f.installer.status()[1].state).toBe('modified');
    expect(() => f.installer.remove('claude')).toThrow();
    expect(read(f.claude).mcpServers['feishu-kb']).toEqual(userEntry);
  });

  it.each(['{bad', '{"mcpServers": []}', '{"mcpServers":{},"mcpServers":{}}', '{"mcpServers":{"feishu-kb":{},"feishu-kb":{}}}'])('拒绝无效或歧义的用户配置并保留原文件：%s', (text) => {
    const f = fixture(); fs.writeFileSync(f.claude, text);
    expect(f.installer.status()[1].state).toBe('invalid');
    expect(() => f.installer.install('claude')).toThrow();
    expect(fs.readFileSync(f.claude, 'utf8')).toBe(text);
  });

  it('拒绝包含无效 UTF-8 的配置，避免替换其他内容中的字节', () => {
    const f = fixture();
    const original = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
    fs.writeFileSync(f.claude, original);
    expect(f.installer.status()[1].state).toBe('invalid');
    expect(() => f.installer.install('claude')).toThrow(/UTF-8/);
    expect(fs.readFileSync(f.claude)).toEqual(original);
  });

  it('首次安装时其他程序抢先创建配置，不能覆盖其新文件', () => {
    const f = fixture();
    const link = fs.linkSync.bind(fs);
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to) === f.claude) fs.writeFileSync(f.claude, '{"external":true}');
      return link(from, to);
    });
    expect(() => f.installer.install('claude')).toThrow();
    expect(read(f.claude)).toEqual({ external: true });
  });

  it('写入安装记录失败时回滚刚写入的配置', () => {
    const f = fixture(); const original = '{"other":{"value":true}}'; fs.writeFileSync(f.claude, original);
    const link = fs.linkSync.bind(fs);
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to).endsWith('mcp-client-installs.json')) throw new Error('simulated failure');
      return link(from, to);
    });
    expect(() => f.installer.install('claude')).toThrow();
    expect(fs.readFileSync(f.claude, 'utf8')).toBe(original);
  });

  it('安装记录失败且用户已再次修改时，不用回滚覆盖用户的新内容', () => {
    const f = fixture(); fs.writeFileSync(f.claude, '{"other":true}');
    const link = fs.linkSync.bind(fs);
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to).endsWith('mcp-client-installs.json')) {
        fs.writeFileSync(f.claude, '{"externalEdit":true}');
        throw new Error('simulated failure');
      }
      return link(from, to);
    });
    expect(() => f.installer.install('claude')).toThrow();
    expect(fs.readFileSync(f.claude, 'utf8')).toBe('{"externalEdit":true}');
  });

  it('拒绝修改硬链接配置文件', () => {
    const f = fixture();
    const original = path.join(f.home, 'original.json'); fs.writeFileSync(original, '{"other":true}');
    fs.linkSync(original, f.claude);
    expect(f.installer.status()[1].state).toBe('invalid');
    expect(() => f.installer.install('claude')).toThrow();
    expect(fs.readFileSync(original, 'utf8')).toBe('{"other":true}');
  });

  it('用户目录不可用时安装功能报错，但不会阻止服务构造', () => {
    const f = fixture();
    const installer = new McpClientInstaller({ homeDir: path.join(f.root, 'missing-home'), dataRoot: f.dataRoot, info: () => f.info });
    expect(installer.status().map((item) => item.state)).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
    expect(() => installer.install('claude')).toThrow(/用户目录不可用/);
  });

  it('安装期间配置发生外部修改时拒绝覆盖', () => {
    const f = fixture(); fs.writeFileSync(f.claude, '{"original":true}');
    const fsync = fs.fsyncSync.bind(fs); let changed = false;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsync(fd);
      if (!changed) { changed = true; fs.writeFileSync(f.claude, '{"external":true}'); }
    });
    expect(() => f.installer.install('claude')).toThrow(/其他程序修改/);
    expect(fs.readFileSync(f.claude, 'utf8')).toBe('{"external":true}');
  });
});

describe('MCP 安装路由权限', () => {
  it('桌面令牌可安装 WSL 目标，不能提供自定义路径', async () => {
    const f = wslFixture(); fs.mkdirSync(path.dirname(f.codex));
    const app = new Hono(); app.route('/', kbMcpInstallRoutes({ installer: f.installer, desktopToken: 'desktop-secret' }));
    const post = (body: unknown) => app.request('/api/kb-mcp-install/install', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Desktop-Token': 'desktop-secret' }, body: JSON.stringify(body) });
    expect((await post({ target: 'codex-wsl', path: f.codex })).status).toBe(400);
    const response = await post({ target: 'codex-wsl' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ target: 'codex-wsl', state: 'installed' });
    expect((parseToml(fs.readFileSync(f.codex, 'utf8')) as any).mcp_servers['feishu-kb-wsl'].command).toBe('cmd.exe');
  });

  it('只接受桌面令牌和固定目标，不接受 CLI 身份或自定义路径', async () => {
    const f = fixture(); const app = new Hono();
    app.route('/', kbMcpInstallRoutes({ installer: f.installer, desktopToken: 'desktop-secret' }));
    const post = (body: unknown, headers: Record<string, string> = {}) => app.request('/api/kb-mcp-install/install', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    expect((await post({ target: 'claude' })).status).toBe(401);
    expect((await post({ target: 'claude' }, { 'X-Desktop-Token': 'desktop-secret', 'X-Feishu-Sync-Actor': 'cli' })).status).toBe(403);
    expect((await post({ target: 'claude', path: f.claude }, { 'X-Desktop-Token': 'desktop-secret' })).status).toBe(400);
    expect(fs.existsSync(f.claude)).toBe(false);
    expect((await post({ target: 'claude' }, { 'X-Desktop-Token': 'desktop-secret' })).status).toBe(200);
    expect(read(f.claude).mcpServers['feishu-kb'].command).toBe('app.exe');
    const agyRes = await post({ target: 'antigravity' }, { 'X-Desktop-Token': 'desktop-secret' });
    expect(agyRes.status).toBe(200);
    expect(await agyRes.json()).toMatchObject({ target: 'antigravity', state: 'installed' });
    expect(read(f.antigravity).mcpServers['feishu-kb'].command).toBe('app.exe');
  });
});
