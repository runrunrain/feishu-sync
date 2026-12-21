import { useEffect, useState } from 'react';
import { Copy, RefreshCw, Server } from 'lucide-react';
import { getKbMcpInfo, getKbMcpInstallStatus, installKbMcp, removeKbMcp } from '../api/client';
import type { KbMcpInfoDto } from '../types/agent';
import type { McpClientTarget, McpInstallState, McpInstallStatus } from '../types/kb-mcp-install';
import { writeClipboardText } from '../utils/clipboard';
import { Button } from './common/Button';
import { Toggle } from './common/Input';
import { StatusBadge } from './common/StatusBadge';
import { useSettingsDraft } from '../hooks/settingsDraft';

const STATE_LABELS: Record<McpInstallState, string> = {
  not_installed: '未安装', installed: '已安装', needs_update: '需要更新',
  adoptable: '可纳入管理', conflict: '存在同名配置', modified: '配置已被修改', invalid: '配置不可用',
};

/** Immediate local installation is separate from the general settings draft. */
export function KbMcpLocalSettingsCard() {
  const settings = useSettingsDraft();
  const [info, setInfo] = useState<KbMcpInfoDto | null>(null);
  const [targets, setTargets] = useState<McpInstallStatus[]>([]);
  const [target, setTarget] = useState<McpClientTarget>('agents');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);

  const refresh = async () => {
    setLoading(true);
    try {
      const [nextInfo, nextStatus] = await Promise.all([getKbMcpInfo(), getKbMcpInstallStatus()]);
      setInfo(nextInfo); setTargets(nextStatus.targets);
    } catch (error) {
      setTargets([]);
      setFeedback({ error: true, text: error instanceof Error ? error.message : '读取 MCP 配置失败，请重试。' });
    } finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);
  const selected = targets.find((item) => item.target === target);
  const manageable = selected?.state === 'installed' || selected?.state === 'needs_update';
  const canInstall = selected && ['not_installed', 'installed', 'needs_update', 'adoptable'].includes(selected.state) && info?.available;
  const usesLocalBridge = target === 'agents' || target === 'codex' || target === 'antigravity';
  const usesWslBridge = target === 'claude-wsl' || target === 'codex-wsl' || target === 'codex-wsl-shared';
  const apply = async (action: 'install' | 'remove') => {
    setBusy(true); setFeedback(null);
    try {
      const result = await (action === 'install' ? installKbMcp(target) : removeKbMcp(target));
      setTargets((current) => current.map((item) => item.target === target ? result : item));
      setFeedback({ error: false, text: action === 'install' ? '安装完成，重启对应客户端后生效。' : '已清理 MCP 配置，重新启动客户端后生效。' });
    } catch (error) {
      setFeedback({ error: true, text: error instanceof Error ? error.message : '操作失败，请刷新后重试。' });
      try { setTargets((await getKbMcpInstallStatus()).targets); } catch { /* Preserve the operation error. */ }
    } finally { setBusy(false); }
  };
  const copy = async () => {
    if (!info) return;
    try { await writeClipboardText(info.snippet); setFeedback({ error: false, text: '本地 MCP 配置已复制。' }); }
    catch { setFeedback({ error: true, text: '复制失败，请手动选择配置文本。' }); }
  };
  return (
    <section aria-label="本机 MCP 安装" className="rounded-md border border-line bg-card-bg shadow-sm overflow-hidden">
      <header className="px-4 py-3 border-b border-line/60 flex items-start gap-3">
        <Server className="w-4 h-4 mt-0.5 shrink-0 text-ink-soft" />
        <div><h3 className="text-sm font-kai font-medium text-ink">本机 MCP 安装</h3>
          <p className="mt-1 text-xs text-ink-soft">只读访问标准库与已同步原始文档。</p>
        </div>
      </header>
      <div className="p-4 space-y-3 text-xs text-ink-soft">
        <Toggle
          label="允许本机 MCP 独立运行"
          ariaLabel="允许本机 MCP 独立运行"
          checked={settings?.config?.allowStandaloneKbMcp ?? true}
          disabled={!settings?.config || settings.saving}
          onChange={(checked) => { void settings?.updateConfig({ allowStandaloneKbMcp: checked }); }}
          helperText="开启后，从托盘退出仍保留本机 HTTP 服务。关闭后，退出应用会停止服务。"
        />
        <div className="flex flex-wrap items-end gap-2">
          <label className="block min-w-44 space-y-1">
            <span>安装目标</span>
            <select aria-label="MCP 安装目标" value={target} disabled={busy} onChange={(event) => { setTarget(event.target.value as McpClientTarget); setFeedback(null); }} className="w-full rounded border border-line bg-paper px-2 py-2 text-sm text-ink">
              <option value="agents">.agents（兼容客户端）</option>
              <option value="antigravity">Antigravity（用户级）</option>
              <option value="claude">Claude Code（用户级）</option>
              {targets.some((item) => item.target === 'claude-wsl') ? <option value="claude-wsl">Claude Code（WSL 默认环境）</option> : null}
              <option value="codex">Codex（用户级）</option>
              {targets.some((item) => item.target === 'codex-wsl') ? <option value="codex-wsl">Codex（WSL 默认环境配置）</option> : null}
              {targets.some((item) => item.target === 'codex-wsl-shared') ? <option value="codex-wsl-shared">Codex（WSL 与 Windows 共用配置）</option> : null}
            </select>
          </label>
          <Button size="sm" disabled={loading || busy || !canInstall} onClick={() => void apply('install')}>
            {selected?.state === 'needs_update' ? '更新配置' : selected?.state === 'installed' ? '重新安装' : selected?.state === 'adoptable' ? '纳入管理' : '一键安装'}
          </Button>
          <Button size="sm" variant="secondary" disabled={loading || busy || !manageable} onClick={() => void apply('remove')}>清理</Button>
          <Button size="sm" variant="secondary" disabled={busy || loading} onClick={() => { setFeedback(null); void refresh(); }}><RefreshCw className="w-3.5 h-3.5" />刷新</Button>
        </div>
        {loading ? <p role="status">正在读取安装状态…</p> : selected ? <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={selected.state === 'installed' ? 'success' : selected.state === 'not_installed' ? 'neutral' : 'warning'}>{STATE_LABELS[selected.state]}</StatusBadge>
            <span className="break-all font-mono select-text">{selected.path}</span>
          </div>
          {selected.message ? <p role="note" className="text-seal">{selected.message}</p> : null}
          {info && !info.available ? <p role="note" className="text-seal">本机 MCP 尚未开始监听，请稍后刷新。</p> : null}
        </div> : null}
        <p>{usesLocalBridge ? '通过本机桥接连接知识库。HTTP 会话过期后自动重连并重试一次。' : usesWslBridge ? '通过 Windows 桥接复用本机 HTTP。需启用 WSL 互操作与 Windows PATH。' : '已有受管理的配置会迁移到本机 HTTP。'}迁移或安装后，请重新启动对应客户端。</p>
        {feedback ? <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-seal-2' : 'text-jade'}>{feedback.text}</p> : null}
        {!usesWslBridge && info?.snippet ? <details className="border-t border-line/60 pt-3">
          <summary className="cursor-pointer font-medium text-ink">手动配置</summary>
          <div className="relative mt-2">
            <pre aria-label="本地 MCP 配置" className="max-h-48 overflow-auto scrollbar-thin rounded border border-line bg-paper/50 p-3 text-[11px] leading-relaxed select-text">{info.snippet}</pre>
            <Button size="sm" variant="secondary" className="absolute right-2 top-2" onClick={() => void copy()}><Copy className="w-3.5 h-3.5" />复制</Button>
          </div>
        </details> : null}
      </div>
    </section>
  );
}
