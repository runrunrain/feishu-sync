/**
 * LarkCliManager - 应用内 lark-cli 安装/更新/设备授权引导闭环
 *
 * 新用户引导三层职责（新用户引导需求 §1）：
 * - getToolStatus()        组合 checkAuthReady() + npm 可用性检测
 * - installOrUpdateLarkCli()  execFile(npm install -g @larksuite/cli@latest)，幂等
 * - startDeviceAuth()      `auth login --no-wait --json --scope <scopes>` 立即返回
 *                          { device_code, expires_in, 600, verification_url }（hint 忽略）
 * - completeDeviceAuth()   `auth login --device-code <code> --json` 等待授权并核对账号
 * - cancelDeviceAuth()     停止后台授权进程后释放会话
 *
 * 关键实现约束（勿改）：
 * - device flow 两条命令都【不走 LarkCliClient 的串行调用队列】。该队列
 *   串行化所有 lark-cli 子进程（见 lark-cli-client.ts 类头注释），
 *   `--device-code` 会阻塞最长约 10 分钟，一旦入队会卡死变更检测等全部
 *   功能。因此这里直接 execFile + resolveLarkCliExecutable +
 *   buildLarkCliEnvironment 绕过队列；`--no-wait` 同样直连保持对称。
 *   完成后的就绪校验才回到 larkCliClient.checkAuthReady()（两条快命令，
 *   走队列无碍）。
 * - 一律 execFile + 参数数组，禁止 shell 字符串拼接；deviceCode 入参做
 *   非空 + 长度 < 500 校验防注入。
 * - 单例进行中标记：同一时间只允许一个 device flow（start 冲突返回 409
 *   语义错误；complete 成功/失败/超时后清除标记）。
 */

import { execFile, spawn, type ChildProcess } from 'child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'util';
import {
  buildLarkCliEnvironment,
  LARK_CLI_SETUP_MESSAGE,
  findExecutableOnPath,
  getNodeRuntimeCandidateDirectories,
  missingLarkScopes,
  quoteWindowsExecutablePath,
  quoteWindowsShellArguments,
  resolveLarkCliExecutable,
  type LarkCliAuthReadiness,
} from './lark-cli-client.js';
import { DEFAULT_REQUIRED_SCOPES, RETIRED_REQUEST_SCOPES } from './config-manager.js';
import type { Config } from '../types/index.js';

const execFileAsync = promisify(execFile);

/** npm install -g 全局安装的最长等待（慢网络下 npm 可能数分钟）。 */
const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;
/** `--version` 验证命令超时。 */
const VERSION_CHECK_TIMEOUT_MS = 30_000;
/** `npm view @larksuite/cli version`（registry 元数据）的最长等待。 */
const LATEST_VERSION_CHECK_TIMEOUT_MS = 15_000;
/** `auth login --no-wait` 立即返回，给足 CLI 冷启动余量。 */
const DEVICE_AUTH_START_TIMEOUT_MS = 60_000;
/**
 * `auth login --device-code` 的服务端有效期是 expires_in=600s（10 分钟），
 * 超时取 600s + 1 分钟余量：CLI 在过期后自行退出，本端超时只是兜底。
 */
const DEVICE_AUTH_COMPLETE_TIMEOUT_MS = 11 * 60_000;
/** install 输出仅保留尾部 50 行，避免 npm 长日志撑爆响应体。 */
const INSTALL_OUTPUT_TAIL_LINES = 50;
/** deviceCode 防注入上限。 */
const MAX_DEVICE_CODE_LENGTH = 500;
/**
 * `config init --new` 输出验证 URL 的最长等待（CLI 冷启动 + 首次网络
 * 往返；对齐 DEVICE_AUTH_START_TIMEOUT_MS 量级）。
 */
const CONFIG_INIT_URL_TIMEOUT_MS = 90_000;
/** `config init --new` 阻塞等待浏览器完成配置的兑底超时（与 CLI 侧过期
 * 对齐，取 12 分钟；CLI 正常情况下过期/完成后自行退出）。 */
const CONFIG_INIT_COMPLETE_TIMEOUT_MS = 12 * 60_000;
/**
 * 从 `config init --new` 的流式输出中提取验证 URL。两种形态：
 * - 1.0.95 内嵌正则形态：`https://open.feishu.cn/app/<app_id>/auth?q=<code>`
 * - 1.0.97 实测形态（2026-10 本机采样）：CLI 先向 stdout 绘制 UTF-8 块字符
 *   二维码点阵，再输出 `https://open.feishu.cn/page/cli?user_code=<code>&lpv=…`
 *   （larksuite.com 域为海外品牌变体）。旧正则只认 app/auth 形态，在
 *   1.0.97 上永不命中 → config_init_url_timeout 90s 挂死（未配置态应用内
 *   认证断链的根因）。不用 g 标志：每次对累积 buffer 重新匹配；QR 块字符
 *   与 URL 混在同一 buffer，正则按 https 前缀锚定不受影响。
 */
const CONFIG_INIT_URL_RE = /https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/(?:app\/[^/\s"']+\/auth\?q=[^\s"'<>]+|page\/cli\?[^\s"'<>]+)/;
/**
 * 上游「整单 scope 无效」拒绝特征（2026-10 实测：请求集里混入未在 OAuth
 * 应用注册的 scope 名时，飞书 device authorization 直接拒绝整单）。命中
 * 且本次用的是并集请求集时，降级为最小必需集重试。
 */
const INVALID_SCOPE_RE = /invalid or malformed scopes/i;

/**
 * S12 写回 scope 集（设计 §7.6；S0-write-probe §③ D2 实测定稿）：v1 仅
 * 追加正文场景最小集。媒体回传需另加 docs:document.media:upload（实测
 * 通过，v1 不申请）；运行时遇 missing_scope 错误可读出 scope 名引导增量
 * 授权。`wiki:node:update` 不在本应用授予集，写 wiki 内 docx 走 docs 域
 * 命令、无需它。
 */
export const WRITE_SCOPES: readonly string[] = ['docx:document:write_only'];

// ----------------------------------------------------------------------------
// P1-B 可选读 scope 注册表（设计 §3.1/U37；P1-S1 SP-1 实测定型：
// slides 截图所需 scope 仅 slides:presentation:screenshot 一项，
// missing_scopes 错误原文已存档 fixtures/p1s1-lark-cli/）。
// ----------------------------------------------------------------------------

/** 可选读能力名：每项对应一个功能开关（Config 段位）与一组 scope。 */
export type OptionalReadFeature = 'slidesScreenshots';

/**
 * 可选读 scope 注册表。功能开关开启时对应 scope 才并入 device flow 请求
 * 基线（与 WRITE_SCOPES 同一位置），未开启/未授权不影响任何现有功能——
 * 读能力不挂在写授权上（U37）。
 */
export const OPTIONAL_READ_SCOPES: ReadonlyArray<{
  feature: OptionalReadFeature;
  scopes: readonly string[];
}> = [
  { feature: 'slidesScreenshots', scopes: ['slides:presentation:screenshot'] },
];

/** 注册表中某能力所需的全部 scope（空集表示未知能力名）。 */
export function optionalScopesForFeature(feature: OptionalReadFeature): readonly string[] {
  return OPTIONAL_READ_SCOPES.find((entry) => entry.feature === feature)?.scopes ?? [];
}

/** 注册表中登记的全部可选读 scope（auth-status 的 granted/missing 分发用）。 */
export function allOptionalReadScopes(): string[] {
  return [...new Set(OPTIONAL_READ_SCOPES.flatMap((entry) => [...entry.scopes]))];
}

/**
 * 按配置功能开关求可选读 scope 并集。开关全关时返回空数组——device flow
 * 请求基线与既有行为字节一致（设计 §3.1 不变量：读能力新增的 scope 只在
 * 用户显式开启对应功能时请求）。
 */
export function enabledOptionalScopes(config: Pick<Config, 'sync'> | null | undefined): string[] {
  if (!config?.sync) return [];
  const enabled: string[] = [];
  if (config.sync.slidesScreenshot?.enabled === true) {
    enabled.push(...optionalScopesForFeature('slidesScreenshots'));
  }
  return [...new Set(enabled)];
}

/** Manager 级结构化错误：code 稳定，status 直接映射 HTTP 状态码。 */
export class LarkCliManagerError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 500,
  ) {
    super(message);
    this.name = 'LarkCliManagerError';
  }
}

export interface LarkCliToolStatus {
  larkCliInstalled: boolean;
  larkCliVersion?: string;
  /** registry 最新版（npm view，查询失败时缺省）；前端据其做版本对比着色。 */
  latestLarkCliVersion?: string;
  authReady: boolean;
  missingScopes?: string[];
  error?: string;
  npmAvailable: boolean;
  npmPath: string | null;
}

export interface LarkCliInstallResult {
  ok: boolean;
  /** 失败原因分类；npm_not_found 时前端引导安装 Node.js。 */
  reason?: 'npm_not_found' | 'npm_failed' | 'verify_failed';
  /** npm 原始输出（尾部截断）。 */
  output: string;
  version?: string;
  error?: string;
}

/** device flow 的 scope 面：read = 既有同步必需集；write = 必需集 ∪ WRITE_SCOPES（S12）。 */
export type DeviceAuthScopeSet = 'read' | 'write';

export interface DeviceAuthSession {
  verificationUrl: string;
  deviceCode: string;
  /** 秒；lark-cli 契约默认 600。 */
  expiresIn: number;
  /** 本次 device flow 实际请求的 scope 集（以最后一次有效请求为准）。
   * 供前端等待态提示「授权页需勾选全部 N 项权限」——2026-10 实测（新设备
   * 全新授权案例 + 同事 9 月案例交叉证实）：飞书授权页存在权限勾选列表，
   * 未勾选/未列出的 scope 会被服务端静默丢弃且流程仍报「授权成功」。 */
  requestedScopes: string[];
  /** 上游拒绝原请求后，本次未能继续申请的附加权限。 */
  skippedScopes?: string[];
  mode: DeviceAuthMode;
  /** 本次请求的 scope 面（S12；缺省 read。write = 请求基线含 WRITE_SCOPES）。 */
  scopeSet?: DeviceAuthScopeSet;
  previousAccount?: LarkCliAuthReadiness['account'];
}

export type DeviceAuthMode = 'reauthorize' | 'switch_account';

interface PendingDeviceAuth {
  deviceCode: string;
  requiredScopes: string[];
  expectedScopes: string[];
  mode: DeviceAuthMode;
  previousAccount?: LarkCliAuthReadiness['account'];
  controller: AbortController;
  completing: boolean;
  operation?: Promise<unknown>;
  child?: ChildProcess;
  expiryTimer?: ReturnType<typeof setTimeout>;
  cancelling?: Promise<void>;
}

export interface DeviceAuthCompleteResult {
  /** device flow 命令本身是否成功退出（用户完成授权）。 */
  ok: boolean;
  /** 授权后的最终就绪状态（device flow 只授予请求的 scope，缺失如实返回）。 */
  ready: boolean;
  larkCliVersion?: string;
  currentScopes?: string[];
  missingScopes?: string[];
  missingAdditionalScopes?: string[];
  identity?: string;
  error?: string;
  account?: LarkCliAuthReadiness['account'];
  verified?: boolean;
}

export interface ConfigInitStartResult {
  /** 浏览器完成 lark-cli 应用初始化配置的验证 URL（进程仍在后台阻塞等待）。 */
  verificationUrl: string;
}

export interface ConfigInitCompleteResult {
  /** `config init --new` 是否成功退出（用户在浏览器完成配置）。 */
  ok: boolean;
  /** 失败时的进程输出尾部（诊断用）。 */
  output?: string;
  error?: string;
}

/** 测试/未来扩展用：覆盖可执行文件发现环境（与 resolveLarkCliExecutable 的 options 对齐）。 */
export interface ExecDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

/** LarkCliClient 的最小依赖面（结构化类型，便于测试注入假实现）。 */
interface LarkCliClientLike {
  checkAuthReady(options?: { verify?: boolean }): Promise<LarkCliAuthReadiness>;
}

/** ConfigManager 的最小依赖面。 */
interface ConfigManagerLike {
  getConfig(): Config | null;
  load(): Promise<Config>;
}

function tailLines(text: string, lines: number): string {
  const parts = text.trim().split('\n');
  return parts.slice(Math.max(0, parts.length - lines)).join('\n');
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 合并进程输出用于识别错误类型，展示时另行去重。 */
function execErrorOutput(error: unknown): string {
  const candidate = error as { stdout?: unknown; stderr?: unknown } | null;
  const stdout = typeof candidate?.stdout === 'string' ? candidate.stdout : '';
  const stderr = typeof candidate?.stderr === 'string' ? candidate.stderr : '';
  return `${stderr}\n${stdout}\n${errorText(error)}`.trim();
}

/** execFile 的 message 常把命令和 stderr 再拼一遍，超时时则可能只有命令。 */
function npmFailure(error: unknown, retry?: string): LarkCliInstallResult {
  const err = error as { code?: string | number; signal?: string; killed?: boolean; stdout?: string; stderr?: string };
  const output = [err.stdout, err.stderr].filter(Boolean).join('\n').trim();
  const detail = output || errorText(error).trim();
  const facts: string[] = [];
  if (retry) facts.push(retry);
  if (err.killed && (err.code == null || err.code === 'ETIMEDOUT')) {
    facts.push(`安装超时（${NPM_INSTALL_TIMEOUT_MS / 60_000} 分钟），请检查 npm 源和网络连接`);
  }
  if (typeof err.code === 'number') facts.push(`退出码 ${err.code}`);
  if (typeof err.code === 'string') facts.push(`错误码 ${err.code}`);
  if (err.signal) facts.push(`终止信号 ${err.signal}`);
  if (!output && /^Command failed:[^\n]*$/.test(detail)) {
    facts.push('npm 未返回详细日志。可用 npm config get cache 查看缓存目录，再检查其中的 _logs 文件夹。');
  }
  return {
    ok: false, reason: 'npm_failed',
    error: facts.join('，') || undefined,
    output: tailLines(detail, INSTALL_OUTPUT_TAIL_LINES),
  };
}

/**
 * 为 npm install 提供完备的 Node 运行时环境变量。
 * 将 npm 所在目录及全平台 Node 候选目录（fnm, nvm, volta, pnpm, Homebrew 等）
 * 注入到 PATH 中，确保即使在 Finder 启动的精简环境下，npm 内部调用 `node` 脚本也能顺利执行。
 */
/**
 * PATH 总长安全上限：Windows CreateProcess 的环境块上限 32,767 字符，
 * 取保守余量 28,000；unix 虽 ARG_MAX 宽裕也守同值，避免病态环境。
 */
const PATH_SAFETY_LIMIT = 28_000;

function buildNpmExecutionEnvironment(
  npmPath: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === 'win32' && env.Path ? 'Path' : 'PATH';
  const currentPath = env[pathKey] ?? env.PATH ?? env.Path ?? '';
  const entries = currentPath.split(path.delimiter).filter(Boolean);
  const npmDir = path.dirname(path.resolve(npmPath));

  // 2026-09 E2BIG 修复：不再把全量版本管理器候选目录注入 PATH（重度
  // 用户机器上候选可达 15 万条，全量拼接直接 spawn E2BIG）。npm 的 shim
  // 只需要 `node` 可被 PATH 命中，而 node 与 npm 几乎总在同一目录——
  // 只注入 npm 所在目录 + fnm current 兑底即可，候选集仅供发现阶段使用。
  const minimalExtras = [
    npmDir,
    path.join(homeDir, '.local', 'share', 'fnm', 'current', 'bin'),
  ].filter(Boolean);

  const nextPath = Array.from(
    new Set([...minimalExtras, ...entries]),
  ).join(path.delimiter);

  if (nextPath.length > PATH_SAFETY_LIMIT) {
    // 病态长 PATH（用户系统本身超长）：退化为最小注入，绝不让环境块爆掉。
    const fallback = Array.from(new Set(minimalExtras)).join(path.delimiter);
    console.warn(
      `[lark-cli-manager] PATH exceeds safety limit (${nextPath.length} chars); using minimal injection`,
    );
    return { ...env, [pathKey]: fallback };
  }

  return { ...env, [pathKey]: nextPath };
}

/**
 * 容错解析 device flow 的 `--no-wait --json` 输出。
 * 输出可能混有非 JSON 行（日志、ANSI）：截取首个 `{` 到末尾后 JSON.parse；
 * 失败再退一步截到末个 `}`，兼容 JSON 之后尾随日志行的情况。
 * hint 字段（给 agent 的指令文本）随整体解析自然忽略，不单独处理。
 */
export function parseLenientDeviceAuthJson(raw: string): Record<string, unknown> {
  const cleaned = raw
    .replace(/^\uFEFF/, '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  if (start < 0) {
    throw new LarkCliManagerError(
      '无法从 lark-cli 输出中解析设备授权 JSON（未找到对象起点）',
      'parse_failed',
    );
  }
  const candidate = cleaned.slice(start);
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const lastBrace = candidate.lastIndexOf('}');
    if (lastBrace > 0) {
      try {
        return JSON.parse(candidate.slice(0, lastBrace + 1)) as Record<string, unknown>;
      } catch {
        // fall through to the structured error below
      }
    }
    // 部分 CLI 同时输出逐行 JSON 日志。只取授权结果，不能把日志或设备码回显给用户。
    for (const line of cleaned.split(/\r?\n/).reverse()) {
      try {
        const value = JSON.parse(line);
        if (value?.device_code || value?.event === 'authorization_complete' || value?.ok === false) return value;
      } catch { /* 跳过非 JSON 日志行。 */ }
    }
    throw new LarkCliManagerError('无法解析 lark-cli 设备授权输出', 'parse_failed');
  }
}

/**
 * 提取 lark-cli 失败响应里的上游错误文本（`{ok:false,error:{message}}`
 * 形态）。2026-09-04 实测：device authorization 被拒时 lark-cli 以 exit 0
 * 返回结构化错误 JSON，不透传 message 用户就只能看到「缺少 device_code」
 * 这类误导性兜底文案。
 */
export function extractUpstreamAuthErrorMessage(parsed: Record<string, unknown>): string {
  const error = parsed.error as { message?: unknown; subtype?: unknown } | undefined;
  if (error?.subtype === 'not_configured' || error?.message === 'not configured') {
    return LARK_CLI_SETUP_MESSAGE;
  }
  if (error && typeof error === 'object' && typeof error.message === 'string'
    && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return '';
}

/** CLI 的 JSON 通常在 stdout，非零退出时也可能在 stderr；两者分开解析，
 * 避免诊断日志或重复错误对象破坏原本有效的 JSON。 */
function parseDeviceAuthOutput(output: { stdout?: string; stderr?: string }): Record<string, unknown> {
  for (const raw of [output.stdout, output.stderr]) {
    if (!raw?.trim()) continue;
    try {
      const parsed = parseLenientDeviceAuthJson(raw);
      if (parsed.device_code || parsed.event === 'authorization_complete'
        || parsed.ok === false || parsed.error || parsed.missing) return parsed;
    } catch { /* 继续尝试另一个输出流 */ }
  }
  throw new LarkCliManagerError('lark-cli 未返回有效的设备授权结果，请重新认证', 'device_auth_start_failed', 502);
}

/** 不把包含完整命令行/设备码的 execFile Error 直接交给路由和用户。 */
function deviceAuthStartError(error: unknown): LarkCliManagerError {
  if (error instanceof LarkCliManagerError) return error;
  const output = error as { stdout?: string; stderr?: string; code?: string; killed?: boolean } | null;
  try {
    const upstream = extractUpstreamAuthErrorMessage(parseDeviceAuthOutput(output ?? {}));
    if (upstream) return new LarkCliManagerError(`发起设备授权失败：${upstream}`, 'device_auth_start_failed', 502);
  } catch { /* 使用可操作且不含原始命令行的文案 */ }
  const message = output?.code === 'ENOENT'
    ? '未找到 lark-cli，请重新检测安装状态或更新 lark-cli 后重试认证'
    : output?.killed || output?.code === 'ETIMEDOUT'
      ? '发起飞书认证超时，请检查网络后重试认证'
      : '无法发起飞书认证，请检查网络及 lark-cli 应用配置后重试；若应用被停用，请联系管理员。';
  return new LarkCliManagerError(message, 'device_auth_start_failed', 502);
}

export class LarkCliManager {
  /** 单例进行中标记：未完成的 device flow 存在时拒绝再次 start。 */
  private pendingDeviceAuth: PendingDeviceAuth | null = null;

  /**
   * 进行中的 `config init --new` 子进程（应用内初始化配置引导）。URL
   * 提取成功前 verificationUrl 为空串；失败/完成后清空。与 device flow
   * 同理不进入 LarkCliClient 串行队列（阻塞最长十余分钟）。
   */
  private pendingConfigInit: {
    child: ChildProcess;
    verificationUrl: string;
    startedAt: number;
    exit: Promise<{ code: number | null; output: string }>;
  } | null = null;

  constructor(
    private readonly larkCliClient: LarkCliClientLike,
    private readonly configManager: ConfigManagerLike,
    private readonly discovery: ExecDiscoveryOptions = {},
  ) {}

  /** CLI 仍使用组合状态，设置页已有 auth-status，只需另查 npm。 */
  async getToolStatus(): Promise<LarkCliToolStatus> {
    const auth = await this.larkCliClient.checkAuthReady();
    return {
      larkCliInstalled: auth.larkCliInstalled !== false,
      larkCliVersion: auth.larkCliVersion,
      authReady: auth.ready === true,
      missingScopes: auth.missingScopes ?? [],
      error: auth.error,
      ...await this.getNpmStatus(),
    };
  }

  async getNpmStatus() {
    const npm = this.findNpm();
    return {
      npmAvailable: npm.available,
      npmPath: npm.path,
      // 最新版本对比（2026-09）：绿色只应留给真正最新的安装；落后时前端
      // 以琥珀色提示「可更新」。查询失败静默缺省，不影响状态卡片。
      latestLarkCliVersion: await this.queryLatestLarkCliVersion(npm),
    };
  }

  /**
   * `npm view @larksuite/cli version` 查询 registry 最新版（软失败）。
   * 输出形如 `"1.0.93\n"`（npm --json 下的字符串）或裸 `1.0.93`。
   */
  private async queryLatestLarkCliVersion(
    npm: { available: boolean; path: string | null },
  ): Promise<string | undefined> {
    if (!npm.available || !npm.path) return undefined;
    try {
      const { stdout } = await execFileAsync(
        quoteWindowsExecutablePath(npm.path, this.discovery.platform ?? process.platform),
        ['view', '@larksuite/cli', 'version'],
        {
          timeout: LATEST_VERSION_CHECK_TIMEOUT_MS,
          encoding: 'utf-8',
          windowsHide: true,
          shell: process.platform === 'win32',
          env: buildNpmExecutionEnvironment(
            npm.path,
            this.discovery.env ?? process.env,
            this.discovery.homeDir ?? os.homedir(),
            this.discovery.platform ?? process.platform,
          ),
        },
      );
      const match = /[0-9]+\.[0-9]+\.[0-9]+/.exec(stdout);
      return match ? match[0] : undefined;
    } catch {
      // 网络不通/registry 拒绝：最新版本信息缺席，前端退化为中性展示。
      return undefined;
    }
  }

  /**
   * npm 发现：win32 找 npm.cmd，其他找 npm；先 PATH，后常见安装位置
   * （镜像 resolveLarkCliExecutable 的发现模式——Finder 启动的应用拿不到
   * 用户 shell PATH）。复用 findExecutableOnPath：候选目录列表用
   * path.delimiter 拼接即可走同一条查找逻辑。
   */
  findNpm(): { available: boolean; path: string | null } {
    const platform = this.discovery.platform ?? process.platform;
    const env = this.discovery.env ?? process.env;
    const homeDir = this.discovery.homeDir ?? os.homedir();
    const names = platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm'];

    const fromPath = findExecutableOnPath(names, env.PATH ?? env.Path);
    if (fromPath) return { available: true, path: fromPath };

    const candidateDirectories = getNodeRuntimeCandidateDirectories(homeDir, env, platform);
    const fromCandidates = findExecutableOnPath(names, candidateDirectories.join(path.delimiter));
    if (fromCandidates) return { available: true, path: fromCandidates };

    return { available: false, path: null };
  }

  /**
   * 一键安装/更新（install 与 update 同命令，幂等）。全程 execFile + 参数
   * 数组；Windows 上 npm.cmd 需要经 shell 启动（与 execLarkCli 的
   * `.cmd` 处理一致），参数均为固定字面量，无注入面。
   *
   * 2026-09 鲁棒性增强：
   * 1. 注入完整的 Node 运行时环境（buildLarkCliEnvironment），解决从 Finder
   *    启动时 PATH 贫瘠导致 npm 找不到 `node` 的问题；
   * 2. 权限不足（EACCES/EPERM）时自动回退到用户免权限目录 `~/.npm-global`；
   * 3. 网络超时（ETIMEDOUT/fetch failed）时自动切换国内官方镜像重试；
   * 4. 输出诊断信息细化，彻底消除无因 `npm_failed`。
   */
  async installOrUpdateLarkCli(): Promise<LarkCliInstallResult> {
    const npm = this.findNpm();
    if (!npm.available || !npm.path) {
      return {
        ok: false,
        reason: 'npm_not_found',
        output: '未找到可用的 npm。请先安装 Node.js（https://nodejs.org）后重试。',
      };
    }

    const homeDir = this.discovery.homeDir ?? os.homedir();
    const platform = this.discovery.platform ?? process.platform;
    const execEnv = buildNpmExecutionEnvironment(
      npm.path,
      this.discovery.env ?? process.env,
      homeDir,
      platform,
    );
    let rawOutput = '';

    try {
      const { stdout, stderr } = await execFileAsync(
        quoteWindowsExecutablePath(npm.path, this.discovery.platform ?? process.platform),
        // 2026-09 包名修正：真正的 CLI 是 @larksuite/cli（registry 上的
        // `lark-cli` 是无关的 0.1.0 占位包，此前装错了包——「更新失败/
        // 可更新至 0.1.0」的根因）。
        ['install', '-g', '@larksuite/cli@latest'],
        {
          timeout: NPM_INSTALL_TIMEOUT_MS,
          encoding: 'utf-8',
          windowsHide: true,
          shell: process.platform === 'win32',
          env: execEnv,
        },
      );
      rawOutput = `${stdout}\n${stderr}`.trim();
    } catch (firstError) {
      const errOut = execErrorOutput(firstError);
      const isPermissionDenied = /EACCES|EPERM|permission denied/i.test(errOut);
      const isNetworkTimeout = /ETIMEDOUT|fetch failed|ECONNRESET|ENOTFOUND/i.test(errOut);

      if (isNetworkTimeout) {
        // 网络问题：尝试国内官方镜像源重试一次
        try {
          const { stdout, stderr } = await execFileAsync(
            quoteWindowsExecutablePath(npm.path, this.discovery.platform ?? process.platform),
            ['install', '-g', '@larksuite/cli@latest', '--registry=https://registry.npmmirror.com'],
            {
              timeout: NPM_INSTALL_TIMEOUT_MS,
              encoding: 'utf-8',
              windowsHide: true,
              shell: process.platform === 'win32',
              env: execEnv,
            },
          );
          rawOutput = `${stdout}\n${stderr}`.trim();
        } catch (mirrorError) {
          return npmFailure(mirrorError, '连接 npm 源失败，切换镜像后仍未成功');
        }
      } else if (isPermissionDenied) {
        // 权限问题：尝试安装至用户免权限目录 ~/.npm-global
        const homeDir = this.discovery.homeDir ?? os.homedir();
        const userPrefix = path.join(homeDir, '.npm-global');
        try {
          const { stdout, stderr } = await execFileAsync(
            quoteWindowsExecutablePath(npm.path, this.discovery.platform ?? process.platform),
            quoteWindowsShellArguments(['install', '-g', '--prefix', userPrefix, '@larksuite/cli@latest'], platform),
            {
              timeout: NPM_INSTALL_TIMEOUT_MS,
              encoding: 'utf-8',
              windowsHide: true,
              shell: process.platform === 'win32',
              env: execEnv,
            },
          );
          rawOutput = `${stdout}\n${stderr}\n(已自动切换至免权限目录: ${userPrefix})`.trim();
        } catch (prefixError) {
          return npmFailure(prefixError, 'npm 全局安装权限不足，改用用户目录后仍未成功');
        }
      } else {
        return npmFailure(firstError);
      }
    }

    // 装完必须验证：npm 成功但 lark-cli 不可执行（PATH 缺失/损坏安装）
    // 时如实报 verify_failed，前端可引导用户检查环境。
    try {
      const version = await this.detectLarkCliVersion();
      return {
        ok: true,
        output: tailLines(rawOutput, INSTALL_OUTPUT_TAIL_LINES),
        version,
      };
    } catch (error) {
      return {
        ok: false,
        reason: 'verify_failed',
        output: tailLines(rawOutput, INSTALL_OUTPUT_TAIL_LINES),
        error: errorText(error),
      };
    }
  }

  /** 同账号补授权保留并集；换号仅请求同步必需权限。流程不进入同步队列。
   *
   * S12（设计 §7.6）：options.scopeSet='write' 时把 WRITE_SCOPES 并入
   * 本次请求基线（写回授权入口）；缺省 'read'，既有读链路 argv 与行为
   * 字节不变。整单拒绝降级同样退到（含写集的）基线集。
   *
   * P1-B（设计 §3.4）：options.includeOptionalScopes=true 时把
   * enabledOptionalScopes(config) 并入本次请求集（可选读 scope 增量授权
   * 入口）。scopeSet 沿用当前值：调用方显式传入时以其为准，未传时按已授
   * 集合自动判定（已授包含 WRITE_SCOPES 全部 → write，否则 read），保证
   * 开启读功能既不会意外申请写权限，也不会把已授的写权限从请求里丢掉。
   * includeOptionalScopes 缺省 false：既有调用 argv 与行为字节不变。
   */
  async startDeviceAuth(
    mode: DeviceAuthMode = 'reauthorize',
    options: { scopeSet?: DeviceAuthScopeSet; includeOptionalScopes?: boolean; includeFileDownload?: boolean } = {},
  ): Promise<DeviceAuthSession> {
    if (mode !== 'reauthorize' && mode !== 'switch_account') {
      throw new LarkCliManagerError('未知认证模式', 'invalid_auth_mode', 400);
    }
    if (this.pendingDeviceAuth) {
      throw new LarkCliManagerError('已有进行中的设备授权流程，请先完成或取消', 'device_auth_in_progress', 409);
    }
    // await 前占位，防止双击产生两份同时改写 CLI 登录态的授权。
    const pending: PendingDeviceAuth = {
      deviceCode: '', mode, controller: new AbortController(), completing: false,
      requiredScopes: [], expectedScopes: [],
    };
    this.pendingDeviceAuth = pending;
    const includeOptionalScopes = options.includeOptionalScopes === true;
    try {
      // 下载上传的 PPTX 需要独立的云空间文件权限。只在用户主动申请时
      // 加到本次必需集，回退重试和完成核验都不能丢失这个授权目标。
      const required = [...new Set([
        ...await this.resolveRequiredScopes(),
        ...(options.includeFileDownload ? ['drive:file:download'] : []),
      ])];
      // 本地快照用于记录旧账号，不能把它当作通过联网验证的就绪状态。
      const before = await this.larkCliClient.checkAuthReady({ verify: false });
      pending.previousAccount = before.account;
      const granted = mode === 'reauthorize' ? before.currentScopes ?? [] : [];
      const scopeSet: DeviceAuthScopeSet = options.scopeSet === 'write'
        ? 'write'
        : options.scopeSet === 'read'
          ? 'read'
          : includeOptionalScopes
              && WRITE_SCOPES.every((scope) => granted.includes(scope))
            ? 'write'
            : 'read';
      const requestBase = scopeSet === 'write'
        ? [...new Set([...required, ...WRITE_SCOPES])]
        : required;
      // P1-B：可选读 scope 只在显式请求增量授权时并入，且同样剔除已退役名。
      const optional = includeOptionalScopes
        ? enabledOptionalScopes(await this.resolveOptionalScopeConfig())
        : [];
      const retired = new Set(RETIRED_REQUEST_SCOPES);
      const union = [...new Set([...granted, ...requestBase, ...optional].map((s) => s.trim()))]
        .filter((s) => s && !retired.has(s));
      // 显式写授权缺项必须失败。历史附加授权若未保留，单独告知，不能阻断同步。
      pending.requiredScopes = options.scopeSet === 'write' ? requestBase : required;
      pending.expectedScopes = union;
      const attempt = async (scopes: string[]) => {
        const args = ['auth', 'login', '--no-wait', '--json', '--scope', scopes.join(' ')];
        try {
          return await this.runDeviceAuthCommand(pending, args, DEVICE_AUTH_START_TIMEOUT_MS);
        } catch (error) {
          // 新 CLI 用非零退出码报告无效 scope；旧版用 exit 0 + JSON。
          if (!pending.controller.signal.aborted && INVALID_SCOPE_RE.test(execErrorOutput(error))) {
            const output = error as { stdout?: string; stderr?: string };
            return { stdout: output.stdout || '', stderr: output.stderr || '' };
          }
          throw error;
        }
      };
      let requestedScopes = union;
      let out = await attempt(union);
      // 历史权限失效时先保留已开启功能，再逐步收窄。仅明确拒绝 scope 时
      // 重试，不能在网络错误等结果不明时创建第二份授权会话。
      for (const candidate of [[...new Set([...requestBase, ...optional])], requestBase, pending.requiredScopes]) {
        if (!INVALID_SCOPE_RE.test(`${out.stdout}\n${out.stderr}`)) break;
        if (!requestedScopes.some((s) => !candidate.includes(s))) continue;
        requestedScopes = candidate;
        out = await attempt(requestedScopes);
      }
      if (INVALID_SCOPE_RE.test(`${out.stdout}\n${out.stderr}`)) {
        throw new LarkCliManagerError(
          `飞书拒绝了本次权限申请，请联系管理员核对应用已开通的权限：${requestedScopes.join('、')}`,
          'device_auth_start_failed', 502,
        );
      }
      const parsed = parseDeviceAuthOutput(out);
      const deviceCode = typeof parsed.device_code === 'string' ? parsed.device_code : '';
      const verificationUrl = typeof parsed.verification_url === 'string' ? parsed.verification_url : '';
      const expiresIn = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 600;
      if (!deviceCode || !verificationUrl || parsed.ok === false) {
        const upstream = extractUpstreamAuthErrorMessage(parsed);
        throw new LarkCliManagerError(upstream ? `发起设备授权失败：${upstream}` : '设备授权响应缺少 device_code 或 verification_url', 'device_auth_start_failed', 502);
      }
      if (pending.controller.signal.aborted) throw new Error('认证已取消');
      pending.deviceCode = deviceCode;
      pending.expiryTimer = setTimeout(() => {
        void this.cancelDeviceAuth(deviceCode).catch(() => undefined);
      }, Math.min(expiresIn * 1000, DEVICE_AUTH_COMPLETE_TIMEOUT_MS));
      pending.expiryTimer.unref?.();
      const skippedScopes = union.filter((s) => !requestedScopes.includes(s));
      return {
        verificationUrl, deviceCode, expiresIn, requestedScopes, mode, previousAccount: before.account,
        scopeSet: scopeSet === 'write' && WRITE_SCOPES.every((s) => requestedScopes.includes(s)) ? 'write' : 'read',
        ...(skippedScopes.length ? { skippedScopes } : {}),
      };
    } catch (error) {
      this.releaseDeviceAuth(pending);
      throw deviceAuthStartError(error);
    }
  }

  private runDeviceAuthCommand(pending: PendingDeviceAuth, args: string[], timeout: number) {
    if (pending.controller.signal.aborted) throw new Error('认证已取消');
    const executable = this.resolveLarkCliPath();
    const platform = this.discovery.platform ?? process.platform;
    const operation = execFileAsync(quoteWindowsExecutablePath(executable, platform),
      quoteWindowsShellArguments(args, platform), {
        timeout, encoding: 'utf-8', windowsHide: true,
        shell: platform === 'win32',
        signal: pending.controller.signal,
        env: buildLarkCliEnvironment(executable),
      });
    pending.operation = operation;
    pending.child = (operation as typeof operation & { child?: ChildProcess }).child;
    return operation;
  }

  private releaseDeviceAuth(pending: PendingDeviceAuth): void {
    clearTimeout(pending.expiryTimer);
    if (this.pendingDeviceAuth === pending && !pending.cancelling) this.pendingDeviceAuth = null;
  }

  /** 取消并收回整个 CLI 进程树，结束前不允许新流程覆盖登录态。 */
  async cancelDeviceAuth(deviceCode: string): Promise<{ cancelled: boolean }> {
    const pending = this.pendingDeviceAuth;
    if (!pending || pending.deviceCode !== deviceCode) return { cancelled: false };
    if (!pending.cancelling) {
      pending.cancelling = (async () => {
        clearTimeout(pending.expiryTimer);
        const child = pending.child;
        if (child?.pid && child.exitCode == null && child.signalCode == null) {
          if ((this.discovery.platform ?? process.platform) === 'win32') {
            try {
              await execFileAsync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 10_000 });
            } catch (error) {
              // Poll 可能恰好自行退出；已经退出的进程无需再终止。
              if (child.exitCode == null && child.signalCode == null) throw error;
            }
          } else {
            const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf-8', timeout: 5_000 });
            const rows = stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
            const descendants = (pid: number): number[] => rows.filter(([, parent]) => parent === pid)
              .flatMap(([id]) => [...descendants(id), id]);
            for (const pid of [...descendants(child.pid), child.pid]) {
              try { process.kill(pid, 'SIGTERM'); } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
              }
            }
          }
        }
        pending.controller.abort();
        await pending.operation?.catch(() => undefined);
      })();
    }
    try {
      await pending.cancelling;
      if (this.pendingDeviceAuth === pending) this.pendingDeviceAuth = null;
      return { cancelled: true };
    } catch (error) {
      pending.cancelling = undefined;
      throw new LarkCliManagerError(`未能停止授权进程，请稍后重试取消：${errorText(error)}`, 'device_auth_cancel_failed');
    }
  }

  async completeDeviceAuth(deviceCode: string): Promise<DeviceAuthCompleteResult> {
    if (typeof deviceCode !== 'string' || !deviceCode.trim() || deviceCode.length >= MAX_DEVICE_CODE_LENGTH) {
      throw new LarkCliManagerError('deviceCode 必须是非空且长度小于 500 的字符串', 'invalid_device_code', 400);
    }
    const pending = this.pendingDeviceAuth;
    if (!pending || pending.deviceCode !== deviceCode) {
      throw new LarkCliManagerError('授权会话已失效，请重新发起认证', 'device_auth_session_mismatch', 400);
    }
    if (pending.completing || pending.cancelling) {
      throw new LarkCliManagerError('正在处理此授权会话', 'device_auth_in_progress', 409);
    }
    pending.completing = true;
    try {
      // 必须确认本次流程成功及其账号，不能借用此前缓存的 ready。
      const output = await this.runDeviceAuthCommand(pending,
        ['auth', 'login', '--device-code', deviceCode, '--json'], DEVICE_AUTH_COMPLETE_TIMEOUT_MS);
      const parsed = parseDeviceAuthOutput(output);
      if (parsed.ok === false || parsed.event !== 'authorization_complete'
        || typeof parsed.user_open_id !== 'string' || !parsed.user_open_id.trim()) {
        return { ok: false, ready: false, error: extractUpstreamAuthErrorMessage(parsed) || '未收到本次授权成功及账号信息，请重新认证' };
      }
      // 设备码已使用，排队进行联网核验时不能再被设备码过期定时器取消。
      clearTimeout(pending.expiryTimer);
      const readiness = await this.larkCliClient.checkAuthReady({ verify: true });
      if (pending.controller.signal.aborted || pending.cancelling) {
        return { ok: false, ready: false, error: '认证已取消' };
      }
      if (!readiness.account?.id) {
        return { ...readiness, ok: false, ready: false, error: readiness.error || '无法联网确认本次授权账号，请重新检测。' };
      }
      if (readiness.account.id !== parsed.user_open_id) {
        return { ...readiness, ok: false, ready: false, error: '当前账号与本次授权账号不一致，请重新认证' };
      }
      if (pending.mode === 'switch_account' && pending.previousAccount?.id === readiness.account.id) {
        return { ...readiness, ok: false, ready: false, error: '仍然授权了原账号。请在浏览器切换到新飞书账号，再点击「重试切换账号」。' };
      }
      if (pending.mode === 'reauthorize' && pending.previousAccount?.id
        && pending.previousAccount.id !== readiness.account.id) {
        return { ...readiness, ok: false, ready: false, error: '浏览器授权了不同账号，原账号未完成重新认证。请核对当前账号，需要切回时请选择「切换飞书账号」。' };
      }
      if (!readiness.ready || !readiness.verified) return { ...readiness, ok: true, ready: false };
      const granted = readiness.currentScopes ?? [];
      const missingScopes = missingLarkScopes(pending.requiredScopes, granted);
      if (missingScopes.length) {
        return {
          ...readiness, ok: true, ready: false, missingScopes,
          error: `本次授权仍缺少权限：${missingScopes.join('、')}。请检查授权页勾选项和管理员批准状态。`,
        };
      }
      const missingAdditionalScopes = missingLarkScopes(pending.expectedScopes, granted);
      return {
        ...readiness, ok: true, ready: true,
        ...(missingAdditionalScopes.length ? { missingAdditionalScopes } : {}),
      };
    } catch (error) {
      // 不附加包含 deviceCode 的完整 Command failed 命令行。
      let message = '本次授权未完成，请重新认证；若账号或应用被停用，请联系管理员。';
      const output = error as { stdout?: string; stderr?: string };
      try {
        const parsed = parseDeviceAuthOutput(output);
        const missing = Array.isArray(parsed.missing) ? parsed.missing.filter((s) => typeof s === 'string') : [];
        message = extractUpstreamAuthErrorMessage(parsed)
          || (missing.length ? `本次授权仍缺少权限：${missing.join('、')}。请检查授权页勾选项和管理员批准状态。` : message);
      } catch { /* 保持不含敏感设备码的兜底文案 */ }
      return { ok: false, ready: false, error: pending.controller.signal.aborted ? '认证已取消' : message };
    } finally {
      this.releaseDeviceAuth(pending);
    }
  }

  /** 当前是否挂着未完成的 device flow（状态排查用）。 */
  hasPendingDeviceAuth(): boolean {
    return this.pendingDeviceAuth != null;
  }

  /** 当前是否挂着未完成的 config init（状态排查/测试用）。 */
  hasPendingConfigInit(): boolean {
    return this.pendingConfigInit != null;
  }

  /**
   * 发起 `lark-cli config init --new` 并立即返回浏览器验证 URL（进程在
   * 后台继续阻塞等待用户完成配置）。
   *
   * 为什么需要它（2026-10 实测链路）：全新机器上 lark-cli 装好后处于
   * not_configured 态——`auth status`/`auth login` 都会拒绝，必须先经
   * 浏览器完成应用初始化配置。此前应用内没有这一环，用户被逼去终端跑
   * `config init --new`，安装→认证闭环断链。
   *
   * 实现约束（勿改）：
   * - 用 spawn 而非 execFile：命令阻塞直到浏览器完成，要流式从输出中
   * 撷取验证 URL 先返回给前端，进程继续等。
   * - 与 device flow 同理【不进 LarkCliClient 串行队列】（阻塞十余分钟）。
   * - 单例标记同步占位（spawn 后立即赋值），并发 start 直接 409。
   * - URL 可能被 chunk 边界切断：轮询累积 buffer 重试匹配，而非逐 chunk
   *   单独匹配。
   */
  async startConfigInit(): Promise<ConfigInitStartResult> {
    if (this.pendingConfigInit) {
      throw new LarkCliManagerError(
        '配置初始化已在进行中，请等待完成或点击取消后再重试',
        'config_init_in_progress',
        409,
      );
    }

    const larkCliPath = this.resolveLarkCliPath();
    const platform = this.discovery.platform ?? process.platform;
    const child = spawn(
      quoteWindowsExecutablePath(larkCliPath, platform),
      ['config', 'init', '--new'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32',
        env: buildLarkCliEnvironment(larkCliPath),
      },
    );

    // 累积输出由闭包共享：URL 轮询与退出结果都用同一份 buffer。
    let output = '';
    const append = (chunk: unknown): void => {
      output += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf-8');
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const exit = new Promise<{ code: number | null; output: string }>((resolve) => {
      child.on('close', (code) => resolve({ code, output }));
    });

    // 同步占位：并发 start 在任何 await 前就被 409 拦截。
    this.pendingConfigInit = {
      child,
      verificationUrl: '',
      startedAt: Date.now(),
      exit,
    };

    // 【diting B-2 修复】孤儿自动回收：start 成功后若用户从未调 complete
    // （关闭页面/长时间搁置），子进程退出时（浏览器完成/过期/被 kill）
    // 自动清占位标记，否则 409 锁死到服务重启。completeConfigInit 正在
    // race 同一个 exit promise，本回收只是附带清理，不改变其结果。
    void exit.then(() => {
      if (this.pendingConfigInit?.child === child) {
        this.pendingConfigInit = null;
      }
    });

    try {
      const verificationUrl = await this.waitForConfigInitUrl(child, () => output);
      if (this.pendingConfigInit?.child === child) {
        this.pendingConfigInit.verificationUrl = verificationUrl;
      }
      return { verificationUrl };
    } catch (error) {
      // URL 未出现（超时/提前退出/spawn 失败）：回收子进程与占位标记。
      try { child.kill(); } catch { /* already exited */ }
      if (this.pendingConfigInit?.child === child) {
        this.pendingConfigInit = null;
      }
      throw error;
    }
  }

  /**
   * 轮询累积输出直到验证 URL 出现；超时/进程提前退出则拒绝。
   * 导出为静态纯函数便于单测 URL 提取正则（lark-cli 输出形状实测）。
   */
  private waitForConfigInitUrl(
    child: ChildProcess,
    collectOutput: () => string,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(urlTimer);
        child.removeListener('close', onClose);
        fn();
      };
      const tryExtract = (): void => {
        const match = CONFIG_INIT_URL_RE.exec(collectOutput());
        if (match) settle(() => resolve(match[0]));
      };
      const urlTimer = setTimeout(
        () => settle(() => reject(new LarkCliManagerError(
          `配置初始化超时：${CONFIG_INIT_URL_TIMEOUT_MS / 1000}s 内未输出验证 URL`,
          'config_init_url_timeout',
          504,
        ))),
        CONFIG_INIT_URL_TIMEOUT_MS,
      );
      const pollTimer = setInterval(tryExtract, 200);
      const onClose = (code: number | null): void => {
        const match = CONFIG_INIT_URL_RE.exec(collectOutput());
        if (match) {
          settle(() => resolve(match[0]));
          return;
        }
        settle(() => reject(new LarkCliManagerError(
          `配置初始化进程提前退出（exit ${code ?? 'unknown'}）：${tailLines(collectOutput(), INSTALL_OUTPUT_TAIL_LINES)}`,
          'config_init_failed',
          502,
        )));
      };
      child.on('close', onClose);
      // spawn 本身失败（如可执行不存在）：error 后通常紧跟 close，两者都
      // 兜住，但 error 分支给出更直接的文案。
      child.on('error', (err) => settle(() => reject(new LarkCliManagerError(
        `启动 lark-cli config init 失败：${errorText(err)}`,
        'config_init_spawn_failed',
        500,
      ))));
      tryExtract();
    });
  }

  /**
   * 阻塞等待 `config init --new` 退出（用户浏览器完成/过期/超时）。
   * 成功后 lark-cli 进入已配置态，后续 auth login device flow 可用；
   * 调用方（路由/前端）据此衔接认证引导。
   */
  async completeConfigInit(): Promise<ConfigInitCompleteResult> {
    const pending = this.pendingConfigInit;
    if (!pending) {
      throw new LarkCliManagerError(
        '没有进行中的配置初始化流程，请先发起初始化',
        'config_init_not_in_progress',
        400,
      );
    }

    const timeout = new Promise<'timeout'>((resolve) => {
      setTimeout(() => resolve('timeout'), CONFIG_INIT_COMPLETE_TIMEOUT_MS).unref?.();
    });
    const result = await Promise.race([pending.exit, timeout]);

    if (this.pendingConfigInit?.child === pending.child) {
      this.pendingConfigInit = null;
    }

    if (result === 'timeout') {
      try { pending.child.kill(); } catch { /* already exited */ }
      return { ok: false, error: `等待浏览器完成配置超时（${CONFIG_INIT_COMPLETE_TIMEOUT_MS / 60_000} 分钟），请重新发起初始化` };
    }
    if (result.code === 0) {
      return { ok: true };
    }
    return {
      ok: false,
      error: `配置初始化失败（exit ${result.code ?? 'unknown'}），请重试`,
      output: tailLines(result.output, INSTALL_OUTPUT_TAIL_LINES),
    };
  }

  /**
   * 取消进行中的 config init（【diting B-1 修复】服务端取消通道）。
   *
   * 此前「取消」按钮纯前端 abort：服务端 pendingConfigInit 仍挂着，
   * 重试 start 被 409 锁死最长约 12 分钟，且 409 文案指向不存在的取消
   * 操作。现在 kill 子进程 + 清占位标记，重试立即可发。
   *
   * 幂等语义：无进行中流程不报错（返回 cancelled:false）——前端在
   * 服务端已自行超时回收/重启后取消属正常时序，不应弹错。
   */
  async cancelConfigInit(): Promise<{ cancelled: boolean }> {
    const pending = this.pendingConfigInit;
    if (!pending) {
      return { cancelled: false };
    }
    this.pendingConfigInit = null;
    try {
      pending.child.kill();
    } catch {
      /* already exited */
    }
    // 若 completeConfigInit 正在 race pending.exit：kill 触发 close 后
    // 它会拿到非零/空退出码并如实返回失败，符合「用户已取消」语义。
    return { cancelled: true };
  }

  private resolveLarkCliPath(): string {
    // 复用 lark-cli-client 的 PATH/常见位置发现逻辑。lark-cli 路径已不可
    // 配置（2026-10 移除 config.larkCliPath）：与 LarkCliClient 一致，只走
    // 发现链 + LARK_CLI_PATH 环境变量。
    return resolveLarkCliExecutable(undefined, {
      env: this.discovery.env,
      homeDir: this.discovery.homeDir,
      platform: this.discovery.platform,
    });
  }

  /**
   * P1-B：可选读 scope 的配置源。getConfig 是内存缓存，可能与 resolveRequiredScopes
   * 一样在启动早期为空，兜底再 load 一次；两者都失败时返回 null（可选集为空，
   * 行为退回现状）。
   */
  private async resolveOptionalScopeConfig(): Promise<Config | null> {
    const cached = this.configManager.getConfig();
    if (cached) return cached;
    return this.configManager.load().catch(() => null);
  }

  private async resolveRequiredScopes(): Promise<string[]> {
    let config = this.configManager.getConfig();
    if (!config?.requiredScopes?.length) {
      // getConfig 是内存缓存；buildServer 已 load 过，这里兜底再 load 一次。
      config = await this.configManager.load().catch(() => null);
    }
    // 2026-10 兑底过滤：已在上游失效的 scope 名（如 docs:document:read）一旦
    // 进入 `auth login --scope` 请求集，整单 device authorization 会被拒
    // （实测：「The provided scope list contains invalid or malformed scopes」）。
    // 加载迁移已清理存量配置，这里再拦手改配置/旧进程缓存回灌的漏网之鱼。
    const retired = new Set(RETIRED_REQUEST_SCOPES);
    if (config?.requiredScopes?.length) {
      return config.requiredScopes.filter((s) => !retired.has(s));
    }
    return DEFAULT_REQUIRED_SCOPES;
  }

  /** `lark-cli --version` 验证（直连，30s 超时；失败抛错由调用方分类）。 */
  private async detectLarkCliVersion(): Promise<string> {
    const larkCliPath = this.resolveLarkCliPath();
    const { stdout } = await execFileAsync(quoteWindowsExecutablePath(larkCliPath, this.discovery.platform ?? process.platform), ['--version'], {
      timeout: VERSION_CHECK_TIMEOUT_MS,
      encoding: 'utf-8',
      windowsHide: true,
      shell: process.platform === 'win32',
      env: buildLarkCliEnvironment(larkCliPath),
    });
    const version = stdout.trim();
    if (!version) {
      throw new Error('lark-cli --version 输出为空');
    }
    return version;
  }
}
