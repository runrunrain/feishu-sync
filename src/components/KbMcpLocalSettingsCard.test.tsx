// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import type { McpInstallStatus } from '../types/kb-mcp-install';

const api = vi.hoisted(() => ({ info: vi.fn(), status: vi.fn(), install: vi.fn(), remove: vi.fn(), getConfig: vi.fn(), saveConfig: vi.fn() }));
vi.mock('../api/client', () => ({ getKbMcpInfo: api.info, getKbMcpInstallStatus: api.status, installKbMcp: api.install, removeKbMcp: api.remove, getConfig: api.getConfig, saveConfig: api.saveConfig }));
vi.mock('../utils/clipboard', () => ({ writeClipboardText: vi.fn() }));
import { KbMcpLocalSettingsCard } from './KbMcpLocalSettingsCard';
import { SettingsDraftProvider, useSettingsDraft } from '../hooks/settingsDraft';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const targets: McpInstallStatus[] = [
  { target: 'agents', path: '/home/user/.agents/.mcp.json', state: 'not_installed' },
  { target: 'claude', path: '/home/user/.claude.json', state: 'not_installed' },
  { target: 'claude-wsl', path: '/home/wsl/.claude.json', state: 'adoptable' },
  { target: 'codex', path: '/home/user/.codex/config.toml', state: 'not_installed' },
  { target: 'antigravity', path: '/home/user/.gemini/config/mcp_config.json', state: 'not_installed' },
  { target: 'codex-wsl', path: '/home/wsl/.codex/config.toml', state: 'not_installed' },
  { target: 'codex-wsl-shared', path: 'C:\\Users\\demo\\.codex\\config.toml', state: 'not_installed' },
];
beforeEach(() => {
  vi.clearAllMocks();
  api.info.mockResolvedValue({ available: true, command: 'app', args: [], env: {}, snippet: '{}', alternative: { command: 'node', args: [], note: '' } });
  api.status.mockResolvedValue({ targets });
  api.install.mockImplementation(async (target: string) => ({ ...targets.find((item) => item.target === target), state: 'installed' }));
  api.remove.mockImplementation(async (target: string) => ({ ...targets.find((item) => item.target === target), state: 'not_installed' }));
});

it('可纳入管理 WSL Claude 的现有桥接，接管前不能清理', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="MCP 安装目标"]')!;
    await act(async () => { select.value = 'claude-wsl'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.textContent).toContain('/home/wsl/.claude.json');
    expect(container.textContent).toContain('可纳入管理');
    expect(container.textContent).not.toContain('手动配置');
    expect(button('清理').disabled).toBe(true);
    await act(async () => button('纳入管理').click());
    expect(api.install).toHaveBeenCalledWith('claude-wsl');
    expect(container.textContent).toContain('已安装');
    await act(async () => button('清理').click());
    expect(api.remove).toHaveBeenCalledWith('claude-wsl');
  } finally { act(() => root.unmount()); container.remove(); }
});

it('可选择 WSL 并安装桥接，避免展示不可用的 Windows 回环手动配置', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="MCP 安装目标"]')!;
    await act(async () => { select.value = 'codex-wsl'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.textContent).toContain('/home/wsl/.codex/config.toml');
    expect(container.textContent).toContain('复用本机 HTTP');
    expect(container.textContent).not.toContain('手动配置');
    const install = [...container.querySelectorAll('button')].find((item) => item.textContent === '一键安装')!;
    await act(async () => install.click());
    expect(api.install).toHaveBeenCalledWith('codex-wsl');
    expect(container.textContent).toContain('安装完成');
  } finally { act(() => root.unmount()); container.remove(); }
});

it('可为 WSL 桌面会话选择与 Windows 共用的配置', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="MCP 安装目标"]')!;
    await act(async () => { select.value = 'codex-wsl-shared'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.textContent).toContain('C:\\Users\\demo\\.codex\\config.toml');
    const install = [...container.querySelectorAll('button')].find((item) => item.textContent === '一键安装')!;
    await act(async () => install.click());
    expect(api.install).toHaveBeenCalledWith('codex-wsl-shared');
    expect(container.textContent).toContain('安装完成');
  } finally { act(() => root.unmount()); container.remove(); }
});

it('可选择 Antigravity 并通过本机桥接安装与清理', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="MCP 安装目标"]')!;
    await act(async () => { select.value = 'antigravity'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.textContent).toContain('/home/user/.gemini/config/mcp_config.json');
    expect(container.textContent).toContain('通过本机桥接连接知识库');
    await act(async () => button('一键安装').click());
    expect(api.install).toHaveBeenCalledWith('antigravity');
    expect(container.textContent).toContain('已安装');
    expect(container.textContent).toContain('安装完成');
    await act(async () => button('清理').click());
    expect(api.remove).toHaveBeenCalledWith('antigravity');
    expect(container.textContent).toContain('已清理');
  } finally { act(() => root.unmount()); container.remove(); }
});

it('可选择 Codex 并安装到其用户配置', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="MCP 安装目标"]')!;
    await act(async () => { select.value = 'codex'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.textContent).toContain('/home/user/.codex/config.toml');
    const install = [...container.querySelectorAll('button')].find((item) => item.textContent === '一键安装')!;
    await act(async () => install.click());
    expect(api.install).toHaveBeenCalledWith('codex');
  } finally { act(() => root.unmount()); container.remove(); }
});

it('独立运行开关随设置草稿保存', async () => {
  api.getConfig.mockResolvedValue({ allowStandaloneKbMcp: true });
  api.saveConfig.mockResolvedValue({ allowStandaloneKbMcp: false });
  function SaveButton() {
    const draft = useSettingsDraft()!;
    return <button type="button" onClick={() => void draft.save()}>保存设置</button>;
  }
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SettingsDraftProvider><KbMcpLocalSettingsCard /><SaveButton /></SettingsDraftProvider>));
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(api.saveConfig).not.toHaveBeenCalled();
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === '保存设置')!;
    await act(async () => save.click());
    expect(api.saveConfig).toHaveBeenCalledWith({ allowStandaloneKbMcp: false });
  } finally { act(() => root.unmount()); container.remove(); }
});

it('在知识库共享的本机安装卡中选择 Claude 并安装、清理', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => [...container.querySelectorAll('button')].find((item) => item.textContent?.includes(text))!;
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    expect(container.textContent).toContain('/home/user/.agents/.mcp.json');
    const select = container.querySelector<HTMLSelectElement>('[aria-label="MCP 安装目标"]')!;
    await act(async () => { select.value = 'claude'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.textContent).toContain('/home/user/.claude.json');
    await act(async () => button('一键安装').click());
    expect(api.install).toHaveBeenCalledWith('claude');
    expect(container.textContent).toContain('安装完成');
    expect(container.textContent).toContain('已安装');
    await act(async () => button('清理').click());
    expect(api.remove).toHaveBeenCalledWith('claude');
    expect(container.textContent).toContain('已清理');
  } finally { act(() => root.unmount()); container.remove(); }
});

it('已有未管理的同名配置时禁用安装与清理并说明原因', async () => {
  api.status.mockResolvedValue({ targets: [{ ...targets[0], state: 'conflict', message: '已有同名配置，应用不会覆盖或清理。' }, targets[1]] });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<KbMcpLocalSettingsCard />));
    expect(container.textContent).toContain('已有同名配置');
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.find((item) => item.textContent === '一键安装')?.disabled).toBe(true);
    expect(buttons.find((item) => item.textContent === '清理')?.disabled).toBe(true);
    expect(api.install).not.toHaveBeenCalled(); expect(api.remove).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); container.remove(); }
});
