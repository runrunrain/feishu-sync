/** App recovery policy: retire fenced dispatches after inspecting their process
 * namespace. Native task files remain intact; this is not a human attestation or
 * a claim that an unobserved child successfully completed. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readBirthIdentities } from './process-identity.js';
import type { ChildProcessFinding, TerminationOutcome } from './contracts.js';

export interface ScopedProcess { pid: number; ppid: number; uid: number }
export interface AutomaticRecoveryDeps {
  scan?: (homes: readonly string[]) => Promise<ScopedProcess[] | null>;
  birth?: (pids: readonly number[]) => Promise<Map<number, string>>;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Only exact inherited runtime-home labels identify roots. Arbitrary mentions
 * of a path in a shell command, another app, or this scanner do not identify it. */
export function parseScopedProcesses(raw: string, homes: readonly string[], uid: number,
  workingDirectories: ReadonlyMap<number, string> = new Map()): ScopedProcess[] | null {
  const rows = raw.split('\n').filter(line => line.trim()).map(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), command: m[4] } : null;
  });
  if (!rows.length || rows.some(row => row === null)) return null;
  const labels = homes.map(home => new RegExp(`(?:^|\\s)PI_CODING_AGENT_DIR=${escape(home)}(?=\\s|$)`));
  const scopes = homes.map(home => {
    try { return path.dirname(fs.realpathSync.native(home)); } catch { return path.dirname(path.resolve(home)); }
  });
  const inScope = (pid: number) => {
    const cwd = workingDirectories.get(pid);
    return cwd && scopes.some(scope => cwd === scope || cwd.startsWith(scope + path.sep));
  };
  const ours = new Set(rows.filter(row => row!.uid === uid && row!.pid !== process.pid
    && (inScope(row!.pid) || labels.some(label => label.test(row!.command)))).map(row => row!.pid));
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) if (row && row.uid === uid && row.pid !== process.pid && ours.has(row.ppid) && !ours.has(row.pid)) {
      ours.add(row.pid); changed = true;
    }
  }
  return rows.filter((row): row is NonNullable<typeof row> => !!row && ours.has(row.pid))
    .map(({ pid, ppid, uid: owner }) => ({ pid, ppid, uid: owner }));
}

// ── Windows：Win32_Process CIM 快照（PowerShell 单次查询）──

/** Win32_Process 快照行。CommandLine 可能含凭据：绝不写入日志或报告。 */
export interface WindowsProcessRow {
  pid: number;
  ppid: number;
  /** 可执行文件名（node.exe / pi.exe …）；不可得 → null。 */
  name: string | null;
  /** 完整命令行；权限受限或系统进程 → null。 */
  commandLine: string | null;
  /** CIM CreationDate UTC ticks（与 amagi `win32:<ticks>` 出生令牌同源）；不可得 → null。 */
  creationTicks: bigint | null;
}

/** 以 base64(UTF-8 JSON) 输出：规避控制台代码页/BOM 对非 ASCII 路径的破坏；
 * ticks 以字符串传输（Int64 超出 JS 安全整数）。自检：快照必须含 PowerShell
 * 自身，否则视为不完整 fail-closed。 */
const WINDOWS_SCOPED_PROCESS_TABLE = `
$ErrorActionPreference = 'Stop'
$processes = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate)
if ($PID -notin $processes.ProcessId) { throw 'Incomplete process table' }
$rows = @(foreach ($proc in $processes) {
  [pscustomobject]@{
    p = $proc.ProcessId
    pp = $proc.ParentProcessId
    n = $proc.Name
    c = $proc.CommandLine
    t = $(if ($proc.CreationDate) { [string]$proc.CreationDate.ToUniversalTime().Ticks } else { $null })
  }
})
$json = ConvertTo-Json -InputObject $rows -Compress
[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
`;

/** Pi / Node 形运行时可执行名（与 POSIX 侧 opaqueRuntimes 同集合）。 */
const WINDOWS_RUNTIME_NAME = /^(?:pi|node|nodejs|bun)(?:\.exe)?$/i;

/** Windows 路径归一：小写（大小写不敏感）、`/` 与 `\` 等价、去 `\\?\` 前缀与尾分隔符；
 * `\\?\UNC\server\share` 长路径形式还原为标准 UNC 双反斜杠 `\\server\share`（F04）。 */
function normalizeWindowsPath(value: string): string {
  let text = value.startsWith('\\\\?\\UNC\\') ? `\\\\${value.slice(8)}` : value.startsWith('\\\\?\\') ? value.slice(4) : value;
  text = path.win32.normalize(text).toLowerCase();
  return text.length > 3 ? text.replace(/\\+$/, '') : text;
}

/** 解析 PowerShell 快照输出；任一行形状非法、pid 重复或空表 → null（不猜测）。 */
export function parseWindowsScopedProcessRows(raw: string): WindowsProcessRow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw.trim(), 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const seen = new Set<number>();
  const rows: WindowsProcessRow[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') return null;
    const { p, pp, n, c, t } = entry as Record<string, unknown>;
    if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 0 || p > 0xffffffff
      || typeof pp !== 'number' || !Number.isSafeInteger(pp) || pp < 0 || pp > 0xffffffff || seen.has(p)) return null;
    // CreationDate 缺失（系统进程偶见）→ null；存在但形状/范围非法 → 整表不可信（同 process-identity）
    if (t !== null && (typeof t !== 'string' || !/^[1-9]\d{0,18}$/.test(t) || BigInt(t) > 3155378975999999999n)) return null;
    seen.add(p);
    rows.push({
      pid: p, ppid: pp,
      name: typeof n === 'string' && n ? n : null,
      commandLine: typeof c === 'string' && c ? c : null,
      creationTicks: t === null ? null : BigInt(t),
    });
  }
  return rows;
}

/**
 * Windows 作用域根进程识别与后代闭包（纯函数，任意平台可用 fixture 单测）。
 * - 根：CommandLine 含构建专属目录 scopeDir = dirname(home)（epoch 目录或 legacy
 *   buildRoot），后接路径分隔符/引号/空白/行尾（防前缀误匹配：e1≠e10、b1≠b10）；
 *   大小写不敏感、`/` 与 `\` 等价。仅 shell 命令里随口提到路径的无关进程在
 *   POSIX 侧靠精确 env 标签排除；Windows 无 env 可读，CommandLine 锚点是唯一
 *   可证线索，与任务书 P3.1 口径一致。home 的原路径与 realpath 两种形式都作
 *   锚点（8.3 短名/长名、junction 目标等价：应用可能以任一形式启动 Pi）。
 * - 后代：沿 ParentProcessId 闭包，但子进程出生必须不早于当前占住该 PID 的
 *   父进程——Windows 保留已退出进程的父 PID 且 PID 复用积极，更早出生的
 *   "子进程" 其真实父进程是该 PID 的前任占用者，归属不可证 → 不纳入（绝不误杀）。
 * - 不可读 CommandLine 的 Pi/Node 形运行时无法排除（可能是隐藏 argv 的残留）
 *   → 与 POSIX 一致 fail-closed 返回 null。排除扫描自身（selfPid）。
 */
export function parseWindowsScopedProcesses(rows: readonly WindowsProcessRow[], homes: readonly string[], selfPid: number): ScopedProcess[] | null {
  const scopes = [...new Set(homes.flatMap(home => {
    const variants = [home];
    try { const real = fs.realpathSync.native(home); if (real !== home) variants.push(real); } catch { /* 不存在：按原路径归一 */ }
    return variants.map(dir => normalizeWindowsPath(path.win32.dirname(dir)));
  }))].filter(scope => scope.length > 3); // 裸盘符根不是构建专属目录
  const scopePatterns = scopes.map(scope => new RegExp(`${escape(scope)}(?=[\\\\"'\\s]|$)`));
  const lineOf = new Map<number, string>();
  for (const row of rows) if (row.commandLine) lineOf.set(row.pid, row.commandLine.toLowerCase().replace(/\//g, '\\'));
  const rowOf = new Map(rows.map(row => [row.pid, row]));
  const ours = new Set<number>();
  for (const row of rows) {
    if (row.pid === selfPid) continue;
    const line = lineOf.get(row.pid);
    if (line !== undefined && scopePatterns.some(pattern => pattern.test(line))) ours.add(row.pid);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) {
      if (ours.has(row.pid) || row.pid === selfPid || !ours.has(row.ppid)) continue;
      const parent = rowOf.get(row.ppid)!;
      if (row.creationTicks === null || parent.creationTicks === null || row.creationTicks < parent.creationTicks) continue;
      ours.add(row.pid); changed = true;
    }
  }
  for (const row of rows) {
    if (ours.has(row.pid) || row.pid === selfPid || row.commandLine || !WINDOWS_RUNTIME_NAME.test(row.name ?? '')) continue;
    return null;
  }
  return rows.filter(row => ours.has(row.pid)).map(({ pid, ppid }) => ({ pid, ppid, uid: 0 }));
}

async function scanWindowsScopedProcesses(homes: readonly string[]): Promise<ScopedProcess[] | null> {
  const raw = await new Promise<string | null>(resolve => {
    const powerShell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFile(powerShell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCOPED_PROCESS_TABLE],
      { encoding: 'utf8', timeout: 20_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout));
  });
  if (raw === null) return null;
  const rows = parseWindowsScopedProcessRows(raw);
  if (rows === null) return null;
  // Windows Win32_Process.CommandLine 读取目标进程用户态 PEB：正在退出瞬态的
  // node/pi 进程可能已被枚举但 PEB 已销毁（commandLine=null）。与 POSIX 侧
  // opaqueRuntimes 对齐：仅当该进程此刻已确证 ESRCH 退出才剔除瞬态尸体；仍存活或
  // EPERM 不可读则保留交由 parseWindowsScopedProcesses fail-closed 返回 null。
  const liveRows = rows.filter((row) => {
    if (row.pid === process.pid || row.commandLine || !WINDOWS_RUNTIME_NAME.test(row.name ?? '')) return true;
    try {
      process.kill(row.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  });
  return parseWindowsScopedProcesses(liveRows, homes, process.pid);
}

/** 本机构建作用域进程扫描：linux/macOS 走 ps（env 标签 + cwd），Windows 走
 * Win32_Process CommandLine 锚点；不可用 → null（fail-closed，不猜测）。 */
export async function scanScopedProcesses(homes: readonly string[]): Promise<ScopedProcess[] | null> {
  if (process.platform === 'win32') return scanWindowsScopedProcesses(homes);
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  const raw = await new Promise<string | null>(resolve => {
    const args = process.platform === 'linux'
      ? ['axeww', '-o', 'pid=,ppid=,uid=,args=']
      : ['eww', '-axo', 'pid=,ppid=,uid=,command='];
    execFile('ps', args,
      { encoding: 'utf8', timeout: 8_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout));
  });
  if (raw === null) return null;
  const uid = process.getuid?.() ?? -1;
  const candidates = raw.split('\n').map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match): match is RegExpMatchArray => !!match && Number(match[3]) === uid);
  const cwds = new Map<number, string>();
  if (process.platform === 'darwin') {
    // Pi overwrites process.title, and macOS then hides both argv and env from
    // ps. Inspect kernel cwd records too; an empty ps label search is not proof.
    const listing = await new Promise<string | null>(resolve => {
      execFile('/usr/sbin/lsof', ['-w', '-a', '-u', String(uid), '-d', 'cwd', '-Fpn'],
        { encoding: 'utf8', timeout: 8_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => resolve(error && !stdout ? null : stdout));
    });
    if (listing === null) return null;
    let pid = 0;
    for (const line of listing.split('\n')) {
      if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
      else if (line.startsWith('n/') && pid > 1) cwds.set(pid, line.slice(1));
    }
  } else {
    for (const match of candidates) {
      try { cwds.set(Number(match[1]), fs.readlinkSync(`/proc/${match[1]}/cwd`)); } catch { /* exited or inaccessible; checked below */ }
    }
  }
  const opaqueRuntimes = candidates.filter(match => /^(?:\S*\/)?(?:pi|node|nodejs|bun)(?:\s|$)/.test(match[4]));
  for (const match of opaqueRuntimes) {
    const pid = Number(match[1]);
    if (pid === process.pid || cwds.has(pid)) continue;
    try { process.kill(pid, 0); return null; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return null;
    }
  }
  // Never log or persist raw process environments (they may contain credentials).
  return parseScopedProcesses(raw, homes, uid, cwds);
}

function recoverable(finding: ChildProcessFinding, homes: readonly string[]): boolean {
  if (finding.source !== 'v2-store' || finding.pid !== 0 || !finding.taskId
    || !/^[A-Za-z0-9_-]{1,64}$/.test(finding.taskId)) return false;
  return homes.some(home => {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(home, 'amagi/v2-store', finding.taskId!, 'current.json'), 'utf8'));
      return run.version === 1 && run.taskId === finding.taskId && run.specId === finding.taskId
        && typeof run.ownerId === 'string' && run.ownerId.length > 0
        && ['queued', 'running', 'blocked', 'answering'].includes(run.execution)
        && ['not-started', 'unknown'].includes(run.processState) && !run.backendRunId;
    } catch { return false; }
  });
}

export async function recoverOrphanDispatches(input: {
  buildId: string; buildRoot: string; homes: string[]; outcome: TerminationOutcome;
  /** Must revoke old API tokens/leases before any cleanup or record retirement. */
  fence: () => boolean;
}, deps: AutomaticRecoveryDeps = {}): Promise<TerminationOutcome> {
  const pending = input.outcome.children.filter(child => child.verdict === 'unconfirmed');
  if (!pending.length || pending.some(child => !recoverable(child, input.homes))) return input.outcome;
  if (!input.fence()) return { ...input.outcome, note: `${input.outcome.note}；旧代次凭据撤销失败，自动恢复稍后重试` };
  const scan = deps.scan ?? scanScopedProcesses;
  const birth = deps.birth ?? readBirthIdentities;
  const signal = deps.signal ?? ((pid, value) => { process.kill(pid, value); });
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let processes = await scan(input.homes);
  if (!processes) return { ...input.outcome, note: `${input.outcome.note}；本机构建进程扫描不可用，自动恢复稍后重试` };
  // 每个信号前 fresh 重采出生令牌（POSIX：内核 birth；Windows：CIM CreationDate
  // `win32:<ticks>`，PID 复用积极故不可省）。Windows 上 process.kill 的 SIGTERM/
  // SIGKILL 均为无条件终止，TERM→等待→KILL 序列退化为"终止→等待→复核"。
  const identities = await birth(processes.map(row => row.pid));
  for (const value of ['SIGTERM', 'SIGKILL'] as const) {
    for (const row of processes) {
      const expected = identities.get(row.pid);
      if (!expected) continue;
      const fresh = await birth([row.pid]);
      if (fresh.get(row.pid) !== expected) continue;
      try { signal(row.pid, value); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    }
    if (processes.length) await sleep(value === 'SIGTERM' ? 500 : 100);
    const next = await scan(input.homes);
    if (!next) return { ...input.outcome, note: `${input.outcome.note}；清理后进程扫描不可用，自动恢复稍后重试` };
    processes = next;
    if (!processes.length) break;
  }
  // A second independent scan also covers a child that became visible while
  // its old Leader was closing. An old writer has already lost its API lease.
  await sleep(50);
  const final = await scan(input.homes);
  if (!final || final.length) return { ...input.outcome,
    note: `${input.outcome.note}；${final ? `仍在自动清理 ${final.length} 个本构建进程` : '进程复核暂不可用'}，稍后重试` };
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const recovered = new Set(pending.map(child => child.taskId));
  const outcome: TerminationOutcome = { ...input.outcome, state: 'confirmed', at,
    children: input.outcome.children.map(child => child.verdict === 'unconfirmed' && recovered.has(child.taskId)
      ? { ...child, verdict: 'abandoned', proof: 'scope-scan', detail: '旧代次写入资格已撤销；构建专属进程范围已清理并复核，孤立派发按未完成收回；保留原生记录，不伪造退出或成功' } : child),
    note: `已自动收回 ${pending.length} 条孤立派发；旧代次凭据已撤销，构建专属进程扫描与清理已完成，保留草稿继续恢复` };
  const audit = path.join(input.buildRoot, 'automatic-recovery.json');
  fs.writeFileSync(`${audit}.tmp`, JSON.stringify({ version: 1, buildId: input.buildId, at,
    taskIds: [...recovered], decision: 'abandoned-after-fence-and-scope-scan', physicalExitAsserted: false }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(`${audit}.tmp`, audit);
  return outcome;
}
