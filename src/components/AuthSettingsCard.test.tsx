import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { auth, setup } = vi.hoisted(() => ({ auth: vi.fn(), setup: vi.fn() }));
vi.mock('../hooks/useAuthStatus', () => ({ useAuthStatus: auth }));
vi.mock('../hooks/useLarkCliSetup', () => ({ useLarkCliSetup: setup }));
import { AuthSettingsCard } from './AuthSettingsCard';

beforeEach(() => {
  auth.mockReturnValue({
    authStatus: { ready: false, larkCliInstalled: true, account: { id: 'ou-current', name: '当前账号' }, verified: false, error: 'User token expired' },
    loading: false, ready: false, error: 'User token expired', refresh: vi.fn(),
  });
  setup.mockReturnValue({
    npmStatus: { npmAvailable: true }, missingAdditionalScopes: [],
    authPhase: 'idle', authMode: 'reauthorize', configInitPhase: 'idle', configInitNeeded: false,
    installing: false, startAuth: vi.fn(),
  });
});

describe('AuthSettingsCard reauthentication entry', () => {
  it('offers file download consent only when the basic account is ready and the grant is missing', () => {
    const button = '授权云空间文件下载';
    expect(renderToStaticMarkup(<AuthSettingsCard />)).not.toContain(button);
    auth.mockReturnValue({ ...auth(), ready: true, error: null, authStatus: { ready: true, currentScopes: [] } });
    expect(renderToStaticMarkup(<AuthSettingsCard />)).toContain(button);
    auth.mockReturnValue({ ...auth(), authStatus: { ready: true, currentScopes: ['drive:file:download'] } });
    expect(renderToStaticMarkup(<AuthSettingsCard />)).not.toContain(button);
  });

  it('shows an enabled reauthentication button next to switching for an expired account', () => {
    const html = renderToStaticMarkup(<AuthSettingsCard />);
    const button = html.match(/<button\b[\s\S]*?<\/button>/g)?.find((item) => item.endsWith('重新认证</button>'));
    expect(button).toBeDefined();
    expect(button).not.toContain(' disabled=');
    expect(html).toContain('切换飞书账号');
    expect(html).toContain('认证已过期');
    expect(html).not.toContain('开始飞书认证');
  });

  it('keeps the entry after a failed switching attempt', () => {
    setup.mockReturnValue({ ...setup(), authPhase: 'failed', authMode: 'switch_account', authError: '发起飞书认证超时' });
    const html = renderToStaticMarkup(<AuthSettingsCard />);
    expect(html).toContain('重新认证');
    expect(html).toContain('发起飞书认证超时');
    expect(html).toContain('重试切换账号');
  });

  it('uses the first-login label when no account is saved', () => {
    auth.mockReturnValue({ ...auth(), authStatus: { ready: false, larkCliInstalled: true }, error: '未认证' });
    expect(renderToStaticMarkup(<AuthSettingsCard />)).toContain('开始飞书认证');
  });

  it('shows the installed version and one diagnostic even when an old tool probe said missing', () => {
    auth.mockReturnValue({ ...auth(), ready: true, error: null, authStatus: { ready: true, larkCliVersion: '1.0.93' } });
    setup.mockReturnValue({ ...setup(), toolStatus: { larkCliInstalled: false },
      installResult: { ok: false, reason: 'npm_failed', error: 'Command failed', output: 'Command failed' } });
    const html = renderToStaticMarkup(<AuthSettingsCard />);
    expect(html).toContain('更新 lark-cli');
    expect(html).toContain('1.0.93');
    expect(html).not.toContain('一键安装');
    expect(html.match(/Command failed/g)).toHaveLength(1);
  });

  it('only offers installation for an explicitly missing executable', () => {
    auth.mockReturnValue({ ...auth(), authStatus: { ready: false }, error: '未找到有效 JSON 结构' });
    expect(renderToStaticMarkup(<AuthSettingsCard />)).not.toContain('一键安装');
    auth.mockReturnValue({ ...auth(), authStatus: { ready: false, larkCliInstalled: false } });
    expect(renderToStaticMarkup(<AuthSettingsCard />)).toContain('一键安装');
  });

  it('distinguishes sync readiness from incomplete additional grants', () => {
    auth.mockReturnValue({ ...auth(), ready: true, authStatus: { ready: true, account: { id: 'ou-current' } } });
    setup.mockReturnValue({ ...setup(), authPhase: 'success', authAccount: { id: 'ou-current' },
      missingAdditionalScopes: ['slides:presentation:screenshot'] });
    const html = renderToStaticMarkup(<AuthSettingsCard />);
    expect(html).toContain('未获得以下附加权限');
    expect(html).toContain('slides:presentation:screenshot');
    expect(html).not.toContain('认证成功');
  });

  it('prevents a second authentication while a flow is active', () => {
    setup.mockReturnValue({ ...setup(), authPhase: 'starting' });
    const html = renderToStaticMarkup(<AuthSettingsCard />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?重新认证<\/button>/);
  });
});
