/**
 * AuthSettingsCard - 认证卡片（引导式，新用户引导需求 §4）
 *
 * 从「终端命令文案展示」升级为应用内闭环：
 * - 未安装 lark-cli：「一键安装 lark-cli」；npm 不可用时引导安装 Node.js
 * - 已装未认证/缺 scope：「开始飞书认证」→ Device Flow（自动开浏览器，
 *   卡片内展示可点击/可复制的授权 URL + 等待态 + 完成后自动刷新）
 * - 已就绪：原有 scope/版本展示 + 「更新 lark-cli」次要按钮（已安装即可见，
 *   与认证状态解耦——认证未就绪时往往是用户最需要更新 CLI 的时刻）
 * 依赖 useAuthStatus（就绪态 + scope 列表）与 useLarkCliSetup（引导状态机）。
 */

import { useState } from 'react';
import { writeClipboardText } from '../utils/clipboard';
import {
  RefreshCw,
  CheckCircle,
  AlertCircle,
  XCircle,
  KeyRound,
  Download,
  ExternalLink,
  Globe,
  Copy,
  RotateCcw,
} from 'lucide-react';
import { Card, CardHeader, CardBody } from './common/Card';
import { StatusBadge } from './common/StatusBadge';
import { Button } from './common/Button';
import { confirmAction } from './common/confirmAction';
import { useAuthStatus } from '../hooks/useAuthStatus';
import { useLarkCliSetup } from '../hooks/useLarkCliSetup';

const NODEJS_DOWNLOAD_URL = 'https://nodejs.org';

/** desktop bridge 优先（主进程 http/https 白名单），缺席时 window.open。 */
function openUrlInBrowser(url: string): void {
  const desktop = typeof window !== 'undefined' ? window.desktop : undefined;
  if (desktop?.openExternal) {
    void desktop
      .openExternal(url)
      .then((result) => {
        const ok =
          (result as { ok?: boolean } | null)?.ok === true
          || (result as { success?: boolean } | null)?.success === true;
        if (!ok) window.open(url, '_blank', 'noopener');
      })
      .catch(() => window.open(url, '_blank', 'noopener'));
    return;
  }
  window.open(url, '_blank', 'noopener');
}

export function AuthSettingsCard() {
  const { authStatus, loading, ready, error, refresh } = useAuthStatus();
  const setup = useLarkCliSetup({ authStatus, refresh });
  const [urlCopied, setUrlCopied] = useState(false);
  const [installAction, setInstallAction] = useState<'安装' | '更新'>('更新');

  const installed = ready || !!authStatus?.larkCliVersion || authStatus?.larkCliInstalled === true;
  const larkCliMissing = !installed && authStatus?.larkCliInstalled === false;
  const npmMissing = setup.npmStatus?.npmAvailable === false;
  const result = setup.installResult;
  const installDetails = [...new Set([result?.error?.trim(), result?.output?.trim()].filter(Boolean))].join('\n');
  const authActive = ['starting', 'waiting', 'completing', 'cancelling'].includes(setup.authPhase);
  const configActive = ['starting', 'waiting', 'completing'].includes(setup.configInitPhase);
  const hasAccount = authStatus?.account != null;
  const authActionLabel = hasAccount || ready ? '重新认证' : '开始飞书认证';

  const StatusIcon = loading
    ? null
    : ready
      ? <CheckCircle className="w-5 h-5 text-jade" />
      : error
        ? <XCircle className="w-5 h-5 text-seal-2" />
        : <AlertCircle className="w-5 h-5 text-seal" />;

  const handleRecheck = () => {
    void setup.refreshStatus();
  };

  const handleInstall = () => {
    setInstallAction('安装');
    void setup.install();
  };

  const handleUpdate = async () => {
    if (await confirmAction('确认更新 lark-cli 到最新版本？更新期间同步将短暂不可用。')) {
      setInstallAction('更新');
      void setup.install();
    }
  };

  const handleStartAuth = () => {
    void setup.startAuth();
  };

  const handleCopyUrl = async () => {
    if (!setup.authSession) return;
    try {
      await writeClipboardText(setup.authSession.verificationUrl);
      setUrlCopied(true);
      setTimeout(() => setUrlCopied(false), 2000);
    } catch {
      // 剪贴板不可用时忽略：URL 本身仍是可点击链接。
    }
  };

  const helpText = (() => {
    if (loading) return '正在检测认证状态…';
    if (ready) return `已通过 lark-cli ${authStatus?.larkCliVersion || '未知版本'} 认证`;
    if (!authStatus) return '无法检查认证状态';

    const msg = error || authStatus.error || '';
    // 已安装但未配置：指向应用内初始化引导（面板在卡片下方）。
    if (msg.includes('尚未完成初始配置')) {
      return 'lark-cli 需要先完成一次初始配置（在浏览器中创建 CLI 应用授权），点击下方「初始化 lark-cli 配置」即可';
    }
    if (larkCliMissing) {
      return '如果已安装 lark-cli，请检查 PATH 后重新检测。';
    }
    if (msg.includes('not authenticated') || msg.includes('not logged in') || msg.startsWith('未认证')) {
      return `尚未登录飞书。请点击「${authActionLabel}」，在浏览器中核对账号和所需权限。`;
    }
    if (/expired|过期/i.test(msg)) {
      return `认证已过期。点击「${authActionLabel}」，在浏览器中确认当前飞书账号并同意授权。`;
    }
    if (authStatus.missingScopes?.length) {
      return `缺失必需权限：${authStatus.missingScopes.join('、')}。可点击「${authActionLabel}」补齐授权`;
    }
    return msg || '认证检查失败';
  })();

  return (
    <Card variant="elevated">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <KeyRound className="w-4 h-4 text-seal" />
          <h2 className="text-base font-kai font-medium text-ink">飞书认证</h2>
        </div>
        <div className="flex items-center gap-2">
          {installed && (
            <Button variant="secondary" size="sm" onClick={handleUpdate} loading={setup.installing} disabled={authActive || configActive}>
              <RotateCcw className="w-3.5 h-3.5" />
              更新 lark-cli
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={handleRecheck} loading={loading}>
            <RefreshCw className="w-3.5 h-3.5" />
            重新检测
          </Button>
        </div>
      </CardHeader>

      <CardBody className="space-y-4">
        <div className="flex items-center justify-between py-1.5 border-b border-line">
          <span className="text-sm text-ink-soft">当前账号状态</span>
          <div className="flex items-center gap-2">
            {StatusIcon}
            <StatusBadge status={loading ? 'loading' : ready ? 'success' : 'error'} size="sm">
              {loading ? '检测中…' : ready ? '已就绪' : '未就绪'}
            </StatusBadge>
          </div>
        </div>

        {authStatus?.account && (
          <div className="space-y-1 py-1.5 border-b border-line">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-ink-soft">当前账号</span>
              <span className="text-sm text-ink">{authStatus.account.name || '飞书用户'}</span>
            </div>
            <p className="text-xs font-mono text-ink-faint break-all">{authStatus.account.id}</p>
            <p className="text-xs text-ink-soft">{authStatus.verified ? '已通过联网验证' : '尚未通过联网验证'}</p>
          </div>
        )}
        {installed && !setup.configInitNeeded && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant={ready ? 'secondary' : 'primary'} size="sm" disabled={authActive || configActive || setup.installing} onClick={handleStartAuth}>
              <KeyRound className="w-3.5 h-3.5" />
              {authActionLabel}
            </Button>
            <Button variant="secondary" size="sm" disabled={authActive || configActive || setup.installing} onClick={() => void setup.startAuth('switch_account')}>
              切换飞书账号
            </Button>
            {ready && !authStatus?.currentScopes?.includes('drive:file:download') && (
              <Button variant="secondary" size="sm" disabled={authActive || configActive || setup.installing}
                title="同步上传的 PPTX 原件需要云空间文件下载权限（drive:file:download）"
                onClick={() => void setup.startAuth('file_download')}>
                授权云空间文件下载
              </Button>
            )}
          </div>
        )}

        {authStatus?.larkCliVersion && (
          <div className="flex items-center justify-between py-1.5 border-b border-line">
            <span className="text-sm text-ink-soft">lark-cli 版本</span>
            {(() => {
              // 版本对比着色（2026-09）：最新=绿 / 落后=琥珀+可更新 / 无最新信息=中性。
              const current = authStatus.larkCliVersion!.replace(/^lark-cli version\s*/i, '').replace(/^v/, '');
              const latest = setup.npmStatus?.latestLarkCliVersion?.replace(/^v/, '');
              const upToDate = latest != null && current === latest;
              const outdated = latest != null && current !== latest;
              const colorCls = upToDate
                ? 'text-jade bg-jade/10'
                : outdated
                  ? 'text-amber-700 bg-amber-500/10'
                  : 'text-ink-soft bg-paper-2';
              return (
                <span className={`text-sm font-mono px-2 py-0.5 rounded ${colorCls}`}>
                  {current}
                  {upToDate && <span className="ml-1.5 text-[11px]">已最新</span>}
                  {outdated && (
                    <span className="ml-1.5 text-[11px]">可更新至 {latest}</span>
                  )}
                </span>
              );
            })()}
          </div>
        )}

        {/* ── 引导面板：Device Flow 等待态 ─────────────────────────── */}
        {authActive && (
          <div className="p-3 rounded-md border border-seal/30 bg-seal/5 space-y-3">
            <div className="flex items-center gap-2">
              <RefreshCw className="w-4 h-4 text-seal animate-spin" />
              <p className="text-sm text-ink font-medium">
                {setup.authPhase === 'starting' && '正在发起飞书认证…'}
                {setup.authPhase === 'waiting' && '等待浏览器授权确认…（约 10 分钟内有效）'}
                {setup.authPhase === 'completing' && '正在确认授权结果…'}
                {setup.authPhase === 'cancelling' && '正在取消认证…'}
              </p>
            </div>
            {setup.authSession && (
              <>
            {setup.authMode !== 'switch_account' && setup.authSession.previousAccount && (
              <p className="text-sm text-ink leading-relaxed">
                请在浏览器授权页确认当前飞书账号
                {`（${setup.authSession.previousAccount.name || setup.authSession.previousAccount.id}）`}并同意授权。
              </p>
            )}
            {setup.authMode === 'switch_account' && (
              <p className="text-sm text-ink leading-relaxed">
                请在浏览器授权页选择新飞书账号
                {setup.authSession.previousAccount?.name ? `（原账号：${setup.authSession.previousAccount.name}）` : ''}。
                新账号须有应用使用权限。
              </p>
            )}
            <div className="flex items-center gap-2">
              <a
                href={setup.authSession.verificationUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 min-w-0 text-xs font-mono text-seal underline break-all"
              >
                {setup.authSession.verificationUrl}
              </a>
              <Button variant="ghost" size="sm" onClick={() => void handleCopyUrl()}>
                <Copy className="w-3.5 h-3.5" />
                {urlCopied ? '已复制' : '复制'}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => openUrlInBrowser(setup.authSession!.verificationUrl)}
              >
                <Globe className="w-3.5 h-3.5" />
                重新打开授权页
              </Button>
              <Button variant="ghost" size="sm" disabled={setup.authPhase === 'cancelling'} onClick={() => void setup.cancelAuth()}>
                取消认证
              </Button>
            </div>
            <p className="text-xs text-ink-soft leading-relaxed border-t border-seal/20 pt-2">
              请勾选授权页上的全部权限
              {setup.authSession.requestedScopes?.length
                ? `（本次申请 ${setup.authSession.requestedScopes.length} 项权限）`
                : ''}
              ，再点击「同意授权」。
            </p>
            {!!setup.authSession.skippedScopes?.length && (
              <p className="text-sm text-seal-2 break-words">
                飞书拒绝了原权限列表，本次未申请以下权限。请联系管理员核对应用权限后重新认证。
                {setup.authSession.skippedScopes.join('、')}
              </p>
            )}
              </>
            )}
          </div>
        )}

        {/* ── 引导面板：Device Flow 失败/成功态 ───────────────────── */}
        {!authActive && setup.authPhase === 'failed' && (
          <div className="p-3 rounded-md border border-seal-2/30 bg-seal-2/5 space-y-2">
            <p className="text-sm font-medium text-seal-2">
              {setup.authMode === 'switch_account' ? '本次切换账号未完成' : '本次认证未完成'}
            </p>
            <p className="text-sm text-seal-2">{setup.authError || '认证未完成'}</p>
            <div className="flex items-center gap-2">
              <Button variant="primary" size="sm" disabled={setup.installing || configActive || !installed} onClick={() => void setup.startAuth(setup.authMode)}>
                <RefreshCw className="w-3.5 h-3.5" />
                {setup.authMode === 'switch_account' ? '重试切换账号' : setup.authMode === 'file_download' ? '重试下载授权' : '重试认证'}
              </Button>
              <Button variant="ghost" size="sm" onClick={setup.resetAuth}>
                返回
              </Button>
            </div>
          </div>
        )}
        {!authActive && setup.authPhase === 'success' && ready && setup.authAccount?.id === authStatus?.account?.id && (
          <div className="p-3 rounded-md border border-jade/30 bg-jade/5">
            <p className="text-sm text-jade">
              {setup.missingAdditionalScopes.length ? '同步所需权限已就绪' : setup.authMode === 'switch_account' ? '账号切换成功' : '认证成功'}，
              已联网验证 {setup.authAccount?.name || setup.authAccount?.id || '当前账号'}。
            </p>
            {setup.missingAdditionalScopes.length > 0 && (
              <p className="text-sm text-seal-2 break-words">
                未获得以下附加权限，相关功能可能不可用。请重新认证并检查勾选项，若授权页没有对应选项，请联系管理员。
                {setup.missingAdditionalScopes.join('、')}
              </p>
            )}
            {setup.authMode === 'switch_account' && <p className="text-xs text-ink-soft mt-1">同步知识库还需要为新账号单独授予文档访问权限。</p>}
          </div>
        )}

        {/* ── 引导面板：未安装 lark-cli ───────────────────────────── */}
        {!authActive && larkCliMissing && (
          <div className="p-3 rounded-md border border-line bg-paper-2/60 space-y-3">
            {npmMissing ? (
              <>
                <p className="text-sm text-ink leading-relaxed">
                  需要 Node.js 环境：未检测到可用的 npm。请先安装 Node.js（内含 npm），
                  安装完成后回到此处一键安装 lark-cli。
                </p>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => openUrlInBrowser(NODEJS_DOWNLOAD_URL)}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  前往下载 Node.js
                </Button>
              </>
            ) : (
              <>
                <p className="text-sm text-ink leading-relaxed">
                  {setup.installing
                    ? '正在通过 npm 安装 lark-cli，可能需要数分钟，请勿关闭应用…'
                    : '未检测到 lark-cli。可通过 npm 一键安装。'}
                </p>
                <Button variant="primary" size="sm" onClick={handleInstall} loading={setup.installing}>
                  <Download className="w-3.5 h-3.5" />
                  一键安装 lark-cli
                </Button>
              </>
            )}
          </div>
        )}

        {/* ── 引导面板：已安装但未初始配置（not_configured） ────── */}
        {/* 未配置时必须优先于认证引导：auth login 在未配置态会被上游拒绝。 */}
        {!authActive && !larkCliMissing && setup.configInitNeeded && (
          <div className="p-3 rounded-md border border-seal/30 bg-seal/5 space-y-3">
            {['starting', 'waiting', 'completing'].includes(setup.configInitPhase) ? (
              <>
                <div className="flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 text-seal animate-spin" />
                  <p className="text-sm text-ink font-medium">
                    {setup.configInitPhase === 'starting' && '正在发起 lark-cli 初始化配置…'}
                    {setup.configInitPhase === 'waiting' && '已在浏览器打开初始化页面，等待完成配置…（可能需数分钟）'}
                    {setup.configInitPhase === 'completing' && '正在确认初始化结果…'}
                  </p>
                </div>
                {setup.configInitUrl && (
                  <div className="flex items-center gap-2">
                    <a
                      href={setup.configInitUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex-1 min-w-0 text-xs font-mono text-seal underline break-all"
                    >
                      {setup.configInitUrl}
                    </a>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void writeClipboardText(setup.configInitUrl ?? '').catch(() => undefined)}
                    >
                      <Copy className="w-3.5 h-3.5" />
                      复制
                    </Button>
                  </div>
                )}
                <p className="text-xs text-ink-faint">
                  此步骤会创建或绑定飞书 CLI 应用。
                </p>
                <Button variant="secondary" size="sm" onClick={setup.cancelConfigInit}>
                  取消
                </Button>
              </>
            ) : setup.configInitPhase === 'failed' ? (
              <>
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-seal-2 shrink-0" />
                  <p className="text-sm text-ink">
                    {setup.configInitError || '初始化配置失败，请重试。'}
                  </p>
                </div>
                <Button variant="primary" size="sm" onClick={() => void setup.startConfigInit()}>
                  <RotateCcw className="w-3.5 h-3.5" />
                  重试初始化
                </Button>
              </>
            ) : (
              <>
                <p className="text-sm text-ink leading-relaxed">
                  首次使用需在浏览器授权 CLI 应用。
                </p>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void setup.startConfigInit()}
                >
                  <Globe className="w-3.5 h-3.5" />
                  初始化 lark-cli 配置
                </Button>
              </>
            )}
          </div>
        )}

        {/* ── 引导面板：已安装未认证/缺 scope ─────────────────────── */}
        {!authActive
          && setup.authPhase !== 'failed'
          && setup.authPhase !== 'success'
          && installed
          && !setup.configInitNeeded
          && !ready && (
          <div className="p-3 rounded-md border border-line bg-paper-2/60 space-y-3">
            <p className="text-sm text-ink leading-relaxed">
              {authStatus?.missingScopes && authStatus.missingScopes.length > 0
                ? `已安装 lark-cli 但缺少必需权限：${authStatus.missingScopes.join('、')}。点击上方「${authActionLabel}」并在浏览器确认即可补齐。`
                : hasAccount
                  ? '请重新认证当前账号。'
                  : '请完成飞书认证。'}
            </p>
          </div>
        )}

        {setup.statusError && <p className="text-sm text-seal-2">无法检测 npm 状态。{setup.statusError}</p>}
        {/* 安装、更新共用一个反馈区，账号未就绪时也要展示诊断。 */}
        {result && !setup.installing && (
          <div
            className={`p-3 rounded-md border space-y-2 ${
              result.ok
                ? 'border-jade/30 bg-jade/5 text-jade'
                : 'border-seal-2/30 bg-seal-2/5 text-seal-2'
            }`}
          >
            <p className="text-sm font-medium">
              {result.ok
                ? `lark-cli ${installAction}成功（${result.version || '最新版本'}）`
                : `${installAction}失败（${result.reason ?? '未知原因'}）`}
            </p>
            {!result.ok && installDetails && (
              <pre className="max-h-48 overflow-auto text-xs font-mono text-ink-soft bg-paper border border-line rounded p-2 whitespace-pre-wrap break-words">
                {installDetails}
              </pre>
            )}
          </div>
        )}

        <div className="p-3 rounded-md border border-line bg-paper-2/60">
          <p className="text-sm text-ink leading-relaxed">{helpText}</p>
        </div>

        {authStatus?.currentScopes && authStatus.currentScopes.length > 0 && (
          <div>
            <p className="text-xs text-ink-faint mb-1.5 uppercase tracking-wide font-sans-ui">
              已授权权限
            </p>
            <div className="flex flex-wrap gap-1.5">
              {authStatus.currentScopes.map((s) => (
                <span
                  key={s}
                  className="px-2 py-0.5 text-[11px] bg-jade/10 text-jade border border-jade/20 rounded font-mono"
                >
                  {s}
                </span>
              ))}
            </div>
          </div>
        )}

        {authStatus?.missingScopes && authStatus.missingScopes.length > 0 && (
          <div>
            <p className="text-xs text-seal-2 mb-1.5 uppercase tracking-wide font-sans-ui">
              缺失必需权限
            </p>
            <div className="flex flex-wrap gap-1.5">
              {authStatus.missingScopes.map((s) => (
                <span
                  key={s}
                  className="px-2 py-0.5 text-[11px] bg-seal-2/10 text-seal-2 border border-seal-2/20 rounded font-mono"
                >
                  {s}
                </span>
              ))}
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
