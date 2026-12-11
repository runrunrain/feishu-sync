import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseScopedProcesses, parseWindowsScopedProcessRows, parseWindowsScopedProcesses, recoverOrphanDispatches, scanScopedProcesses,
  type WindowsProcessRow } from '../src/agent/build-runtime/automatic-recovery.js';
import type { TerminationOutcome } from '../src/agent/build-runtime/contracts.js';
import { reconcileBuildRootResiduals } from '../src/agent/build-runtime/adapter.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function fixture() {
  const buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-orphan-')); roots.push(buildRoot);
  const home = path.join(buildRoot, 'epochs/e2/home');
  const taskId = 'old-dispatch'; const dir = path.join(home, 'amagi/v2-store', taskId);
  fs.mkdirSync(dir, { recursive: true });
  const record = { version: 1, taskId, specId: taskId, ownerId: 'old-leader', execution: 'running',
    processState: 'not-started', stateSeq: 3, revision: 0, launchIntent: { nonce: 'old-nonce', at: 1 } };
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify(record));
  const outcome: TerminationOutcome = { state: 'unconfirmed', at: '', leaderExit: null, note: 'missing anchor',
    children: [{ taskId, pid: 0, source: 'v2-store', verdict: 'unconfirmed', proof: 'none', detail: 'missing anchor' }] };
  const fence = vi.fn(() => true);
  return { buildId: 'build', buildRoot, homes: [home], outcome, fence, home, record, dir };
}

describe('application automatic orphan recovery', () => {
  it('matches exact private homes and their descendants, without exposing environments or touching unrelated processes', () => {
    const raw = '11 1 501 node PI_CODING_AGENT_DIR=/private/build/home SECRET=hidden\n'
      + '12 11 501 helper\n13 1 501 node PI_CODING_AGENT_DIR=/private/build/home-other\n'
      + '14 1 502 node PI_CODING_AGENT_DIR=/private/build/home\n15 1 501 rg /private/build/home';
    expect(parseScopedProcesses(raw, ['/private/build/home'], 501)).toEqual([
      { pid: 11, ppid: 1, uid: 501 }, { pid: 12, ppid: 11, uid: 501 },
    ]);
    expect(parseScopedProcesses('', ['/private/build/home'], 501)).toBeNull();
    expect(parseScopedProcesses('invalid output', ['/private/build/home'], 501)).toBeNull();
    // macOS pi process.title makes ps omit argv and environment entirely.
    expect(parseScopedProcesses('21 1 501 pi\n22 1 501 pi', ['/private/build/epochs/e2/home'], 501,
      new Map([[21, path.resolve('/private/build/epochs/e2/work')], [22, path.resolve('/private/build-other/epochs/e2/work')]])))
      .toEqual([{ pid: 21, ppid: 1, uid: 501 }]);
  });

  it('revokes old writes and retires missing-anchor records without human attestation or native success/exit mutation', async () => {
    const f = fixture(); const before = fs.readFileSync(path.join(f.dir, 'current.json'), 'utf8');
    const scan = vi.fn(async () => { expect(f.fence).toHaveBeenCalledOnce(); return []; });
    const result = await recoverOrphanDispatches(f, { scan, sleep: async () => {} });
    expect(result.state).toBe('confirmed'); expect(result.children[0]).toMatchObject({ verdict: 'abandoned', proof: 'scope-scan' });
    expect(scan).toHaveBeenCalledTimes(3);
    expect(fs.readFileSync(path.join(f.dir, 'current.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(f.dir, 'exit-attested.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(f.buildRoot, 'automatic-recovery.json'), 'utf8')))
      .toMatchObject({ physicalExitAsserted: false, taskIds: ['old-dispatch'] });
  });

  it('cleans only namespace processes whose birth identities still match', async () => {
    const f = fixture(); const scan = vi.fn().mockResolvedValueOnce([{ pid: 111, ppid: 1, uid: 501 }]).mockResolvedValue([]);
    const signal = vi.fn(); const birth = vi.fn(async () => new Map([[111, 'birth-1']]));
    const result = await recoverOrphanDispatches(f, { scan, signal, birth, sleep: async () => {} });
    expect(result.state).toBe('confirmed'); expect(signal).toHaveBeenCalledOnce(); expect(signal).toHaveBeenCalledWith(111, 'SIGTERM');
    const g = fixture(); const replaced = vi.fn().mockResolvedValueOnce(new Map([[111, 'old']])).mockResolvedValue(new Map([[111, 'new']]));
    signal.mockClear(); scan.mockClear().mockResolvedValueOnce([{ pid: 111, ppid: 1, uid: 501 }]).mockResolvedValue([]);
    await recoverOrphanDispatches(g, { scan, signal, birth: replaced, sleep: async () => {} });
    expect(signal).not.toHaveBeenCalled();
  });

  it('rechecks newly visible children and leaves technical failures retryable', async () => {
    const f = fixture(); const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ pid: 222, ppid: 1, uid: 501 }]);
    expect((await recoverOrphanDispatches(f, { scan, sleep: async () => {} })).state).toBe('unconfirmed');
    expect((await recoverOrphanDispatches(f, { scan: async () => null })).state).toBe('unconfirmed');
    f.fence.mockReturnValue(false); scan.mockClear();
    expect((await recoverOrphanDispatches(f, { scan })).state).toBe('unconfirmed'); expect(scan).not.toHaveBeenCalled();
  });

  it('does not retire corrupt native records or a known live/unknown Leader', async () => {
    const f = fixture(); const scan = vi.fn(async () => []);
    f.outcome.children.push({ taskId: null, pid: 333, source: 'ledger', verdict: 'unconfirmed', proof: 'none', detail: 'Leader alive' });
    expect((await recoverOrphanDispatches(f, { scan })).state).toBe('unconfirmed'); expect(f.fence).not.toHaveBeenCalled();
    f.outcome.children.pop(); fs.writeFileSync(path.join(f.dir, 'current.json'), '{}');
    expect((await recoverOrphanDispatches(f, { scan })).state).toBe('unconfirmed'); expect(scan).not.toHaveBeenCalled();
  });

  it('the build-root recovery path clears an old anchorless intent using the application fence', async () => {
    const f = fixture();
    const result = await reconcileBuildRootResiduals({ buildId: f.buildId, buildRoot: f.buildRoot, binding: null }, {
      reap: true, fenceBuildCredentials: f.fence, recoveryDeps: { scan: async () => [], sleep: async () => {} },
    });
    expect(f.fence).toHaveBeenCalledOnce(); expect(result?.state).toBe('confirmed');
    expect(result?.children.find(child => child.taskId === 'old-dispatch')?.verdict).toBe('abandoned');
  });

  it('detects and reaps an actual renamed Pi process in the private workspace', async ctx => {
    if (!['darwin', 'linux'].includes(process.platform)) { ctx.skip(); return; }
    const f = fixture(); const work = path.join(path.dirname(f.home), 'work'); fs.mkdirSync(work);
    const child = spawn(process.execPath, ['-e', "process.title='pi'; process.send('ready'); setInterval(()=>{},1000)"],
      { cwd: work, env: { ...process.env, PI_CODING_AGENT_DIR: f.home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const closed = once(child, 'exit');
    try {
      await once(child, 'message');
      expect(await scanScopedProcesses(f.homes)).toEqual(expect.arrayContaining([expect.objectContaining({ pid: child.pid })]));
      const result = await recoverOrphanDispatches(f);
      expect(result.state).toBe('confirmed'); expect(f.fence).toHaveBeenCalledOnce();
      expect((await closed)[1]).toBe('SIGTERM');
      expect(await scanScopedProcesses(f.homes)).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  }, 15_000);
});

describe('Windows 作用域进程扫描（Win32_Process CommandLine 锚点；纯函数 fixture 单测，任意平台可跑）', () => {
  const HOME = 'C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2\\home';
  const row = (pid: number, ppid: number, commandLine: string | null, name = 'node.exe', creationTicks: bigint | null = BigInt(pid) * 10n): WindowsProcessRow =>
    ({ pid, ppid, name, commandLine, creationTicks });
  const pids = (result: ReturnType<typeof parseWindowsScopedProcesses>) => { expect(result).not.toBeNull(); return result!.map(item => item.pid); };

  it('根进程按构建专属目录锚点识别（大小写不敏感、/ 与 \\ 等价、分隔符/行尾边界），并沿 ParentProcessId 闭包收集后代；uid 固定 0', () => {
    const rows = [
      row(11, 1, '"C:\\Program Files\\nodejs\\node.exe" pi.js --agent-dir C:\\Users\\BOB\\.feishu-sync\\AGENT\\builds\\b_abc123\\EPOCHS\\e2\\home', 'node.exe', 100n),
      row(12, 11, 'node.exe claude-bridge.cjs --skill C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2\\home\\amagi\\x', 'node.exe', 110n),
      row(13, 12, null, 'conhost.exe', 120n), // 后代（非 runtime，CommandLine 不可读不阻断）
      row(14, 1, 'node.exe C:/Users/Bob/.feishu-sync/agent/builds/b_abc123/epochs/e2/work/task.js', 'node.exe', 140n),
      row(15, 14, 'cmd.exe /c dir', 'cmd.exe', 150n),
      row(16, 1, 'node.exe server.js'), // 无关
      row(17, 1, 'node.exe child-policy.cjs --home=C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2', 'node.exe', 170n), // 作用域目录在行尾
      row(18, 1, 'powershell.exe -NoProfile -NonInteractive -Command Get-CimInstance Win32_Process', 'powershell.exe', 180n), // 扫描器自身进程
      row(19, 1, '"C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2\\home\\bin\\pi.exe" run', 'pi.exe', 190n), // 引号边界
    ];
    expect(parseWindowsScopedProcesses(rows, [HOME], 50)).toEqual([
      { pid: 11, ppid: 1, uid: 0 }, { pid: 12, ppid: 11, uid: 0 }, { pid: 13, ppid: 12, uid: 0 },
      { pid: 14, ppid: 1, uid: 0 }, { pid: 15, ppid: 14, uid: 0 }, { pid: 17, ppid: 1, uid: 0 }, { pid: 19, ppid: 1, uid: 0 },
    ]);
  });

  it('防前缀误匹配：e2≠e20、b_abc123≠b_abc1234、Bob≠Bobby；裸盘符根不是作用域；legacy 布局以 buildRoot 为作用域', () => {
    const siblings = [
      row(21, 1, 'node.exe --agent-dir C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e20\\home'),
      row(22, 1, 'node.exe --agent-dir C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc1234\\epochs\\e2\\home'),
      row(23, 1, 'node.exe --agent-dir C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2-other\\home'),
      row(24, 1, 'node.exe --agent-dir C:\\Users\\Bobby\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2\\home'),
      row(25, 1, 'node.exe --agent-dir C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2.bak\\home'),
    ];
    expect(parseWindowsScopedProcesses(siblings, [HOME], 50)).toEqual([]);
    expect(parseWindowsScopedProcesses(siblings, ['C:\\'], 50)).toEqual([]);
    expect(pids(parseWindowsScopedProcesses([row(26, 1, 'node.exe --workDir C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\work')], ['C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\home'], 50))).toEqual([26]);
    expect(parseWindowsScopedProcesses([row(27, 1, 'node.exe --workDir C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\work')], ['C:\\Users\\Bob\\.feishu-sync\\agent\\builds\\b_abc123\\epochs\\e2\\home'], 50)).toEqual([]);
  });

  it('F04：home 为 \\\\?\\UNC\\ 长路径形式时归一为标准 UNC 双反斜杠，与命令行里的 \\\\server\\share\\... 锚点匹配', () => {
    const uncHome = '\\\\?\\UNC\\server\\share\\kb\\builds\\b_unc1\\home';
    const rows = [
      row(71, 1, 'node.exe --agent-dir \\\\server\\share\\kb\\builds\\b_unc1\\home'),
      row(72, 1, 'node.exe --agent-dir \\\\SERVER\\share\\KB\\builds\\b_unc1\\home\\amagi'), // 大小写不敏感
      row(73, 1, 'node.exe --agent-dir \\\\server\\share\\kb\\builds\\b_unc10\\home'), // 兄弟构建不匹配
      row(74, 1, 'node.exe --agent-dir C:\\server\\share\\kb\\builds\\b_unc1\\home'), // 盘符下同名相对路径不是 UNC 作用域（单前导反斜杠的归一结果不得生效）
    ];
    expect(pids(parseWindowsScopedProcesses(rows, [uncHome], 0))).toEqual([71, 72]);
    // 标准 UNC 形式的 home 仍照常匹配（既有行为不变）
    expect(pids(parseWindowsScopedProcesses([row(75, 1, 'node.exe --agent-dir \\\\server\\share\\kb\\builds\\b_unc1\\home')], ['\\\\server\\share\\kb\\builds\\b_unc1\\home'], 0))).toEqual([75]);
  });

  it('排除扫描自身 selfPid（即使其命令行含作用域路径）', () => {
    const rows = [row(50, 1, `node.exe --agent-dir ${HOME}`), row(51, 50, `node.exe --agent-dir ${HOME}`), row(52, 51, 'node.exe bridge.cjs')];
    // selfPid=50：50 不入集合；51 自带锚点仍是根；52 经 51 闭包收入
    expect(pids(parseWindowsScopedProcesses(rows, [HOME], 50))).toEqual([51, 52]);
    // selfPid=51：51 不入集合 → 52 既无锚点也不可达；50 自带锚点与 selfPid 无关，仍是根
    expect(pids(parseWindowsScopedProcesses(rows, [HOME], 51))).toEqual([50]);
  });

  it('PID 复用防护：子进程出生早于当前占住父 PID 的进程 → 真实父进程是前任占用者，归属不可证不纳入；出生时间缺失同样不纳入', () => {
    const rows = [
      row(31, 1, `node.exe --agent-dir ${HOME}`, 'node.exe', 5000n),
      row(32, 31, 'node.exe bridge-old.cjs', 'node.exe', 4000n), // 早于父 → 排除
      row(33, 31, 'node.exe bridge-same.cjs', 'node.exe', 5000n), // 同 tick → 纳入
      row(34, 31, 'node.exe bridge-new.cjs', 'node.exe', 6000n), // 晚于父 → 纳入
      row(35, 31, 'node.exe bridge-unknown.cjs', 'node.exe', null), // 出生时间缺失 → 排除
      row(36, 35, 'node.exe grandchild.cjs', 'node.exe', 7000n), // 父未入集合 → 不可达
    ];
    expect(pids(parseWindowsScopedProcesses(rows, [HOME], 50))).toEqual([31, 33, 34]);
  });

  it('已存在的 home：原路径与 realpath 两种形式都是锚点（Windows 8.3 短名/长名等价）', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-scope-')); roots.push(root);
    const raw = path.join(root, 'epochs', 'e3', 'home'); fs.mkdirSync(raw, { recursive: true });
    const real = fs.realpathSync.native(raw);
    const viaReal = row(61, 1, `node.exe --agent-dir ${path.win32.join(real, 'amagi')}`);
    const viaRaw = row(62, 1, `node.exe --workDir ${path.win32.join(path.dirname(raw), 'work')}`);
    expect(pids(parseWindowsScopedProcesses([viaReal, viaRaw], [raw], 0))).toEqual([61, 62]);
    // 其它构建的 home 仍不匹配
    expect(parseWindowsScopedProcesses([viaReal], [path.join(root, 'epochs', 'e4', 'home')], 0)).toEqual([]);
  });

  it('fail-closed：作用域外存在 CommandLine 不可读的 Pi/Node 形运行时 → null；可读的无关运行时与非 runtime 不可读进程不阻断', () => {
    expect(parseWindowsScopedProcesses([row(41, 1, `node.exe --agent-dir ${HOME}`), row(42, 1, null, 'node.exe')], [HOME], 50)).toBeNull();
    expect(parseWindowsScopedProcesses([row(41, 1, `node.exe --agent-dir ${HOME}`), row(42, 1, null, 'nodejs.exe')], [HOME], 50)).toBeNull();
    expect(parseWindowsScopedProcesses([row(41, 1, `node.exe --agent-dir ${HOME}`), row(42, 1, null, 'bun')], [HOME], 50)).toBeNull();
    // 扫描自身是不可读 runtime 也豁免；系统进程与非 runtime 不阻断
    expect(parseWindowsScopedProcesses([row(50, 1, null, 'node.exe'), row(43, 1, null, 'System'), row(44, 1, null, 'conhost.exe')], [HOME], 50)).toEqual([]);
    expect(pids(parseWindowsScopedProcesses([row(41, 1, `node.exe --agent-dir ${HOME}`), row(44, 1, 'node.exe unrelated.js'), row(45, 1, 'pi.exe --help')], [HOME], 50))).toEqual([41]);
  });

  it('解析 base64(UTF-8 JSON) 快照：Int64 ticks 保精度、非 ASCII 命令行往返；空表/非 JSON/pid 重复/形状非法 → null', () => {
    const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');
    const commandLine = 'node.exe "D:\\知识库\\x.js" --agent-dir C:\\Users\\张三\\.feishu-sync\\agent\\builds\\b\\epochs\\e1\\home';
    const json = JSON.stringify([
      { p: 11, pp: 1, n: 'node.exe', c: commandLine, t: '639325604703358630' },
      { p: 12, pp: 11, n: 'conhost.exe', c: null, t: null },
      { p: 0, pp: 0, n: 'System Idle Process', c: null, t: null },
    ]);
    expect(parseWindowsScopedProcessRows(`${encode(json)}\r\n`)).toEqual([
      { pid: 11, ppid: 1, name: 'node.exe', commandLine, creationTicks: 639325604703358630n },
      { pid: 12, ppid: 11, name: 'conhost.exe', commandLine: null, creationTicks: null },
      { pid: 0, ppid: 0, name: 'System Idle Process', commandLine: null, creationTicks: null },
    ]);
    expect(parseWindowsScopedProcessRows('')).toBeNull();
    expect(parseWindowsScopedProcessRows(encode('[]'))).toBeNull();
    expect(parseWindowsScopedProcessRows(encode('not json'))).toBeNull();
    expect(parseWindowsScopedProcessRows(encode('{}'))).toBeNull();
    expect(parseWindowsScopedProcessRows(encode('[{"p":1,"pp":0},{"p":1,"pp":0}]'))).toBeNull(); // pid 重复
    expect(parseWindowsScopedProcessRows(encode('[{"p":1}]'))).toBeNull(); // 缺 ppid
    expect(parseWindowsScopedProcessRows(encode('[{"p":1,"pp":0,"t":"99999999999999999999"}]'))).toBeNull(); // ticks 超出 .NET 范围 → 整表不可信
    expect(parseWindowsScopedProcessRows(encode('[{"p":1,"pp":0,"t":"0"}]'))).toBeNull(); // 非法 tick → 整表不可信
    expect(parseWindowsScopedProcessRows(encode('[{"p":1,"pp":0,"t":5}]'))).toBeNull(); // 非字符串 tick（JS 数字已丢精度）→ 整表不可信
    expect(parseWindowsScopedProcessRows(encode('[{"p":1,"pp":0,"t":null}]'))).toEqual([{ pid: 1, ppid: 0, name: null, commandLine: null, creationTicks: null }]); // 显式 null = CreationDate 未知
    expect(parseWindowsScopedProcessRows(encode('[{"p":1,"pp":0}]'))).toBeNull(); // 缺 t 键：不符合快照输出契约 → 整表不可信
  });

  it('Windows 出生令牌（win32:<ticks>）逐信号 fresh 复核：令牌稳定 → TERM 后仍在 → KILL；令牌漂移 → 零信号且不假 confirmed', async () => {
    const f = fixture();
    const token = 'win32:639325604703358630';
    const scan = vi.fn().mockResolvedValueOnce([{ pid: 111, ppid: 1, uid: 0 }]).mockResolvedValueOnce([{ pid: 111, ppid: 1, uid: 0 }]).mockResolvedValue([]);
    const signal = vi.fn(); const birth = vi.fn(async (_pids: readonly number[]) => new Map([[111, token]]));
    const result = await recoverOrphanDispatches(f, { scan, signal, birth, sleep: async () => {} });
    expect(result.state).toBe('confirmed');
    expect(signal.mock.calls).toEqual([[111, 'SIGTERM'], [111, 'SIGKILL']]);
    expect(birth.mock.calls.map(call => call[0])).toEqual([[111], [111], [111]]); // 整批 + 每个信号前 fresh
    // 令牌漂移（PID 在扫描→信号之间换人）：一个信号都不发，进程仍在 → unconfirmed
    const g = fixture(); let ticks = 639325604703358630n;
    const driftSignal = vi.fn();
    const driftScan = vi.fn().mockResolvedValue([{ pid: 222, ppid: 1, uid: 0 }]);
    const driftBirth = vi.fn(async (_pids: readonly number[]) => new Map([[222, `win32:${ticks++}`]]));
    const drifted = await recoverOrphanDispatches(g, { scan: driftScan, signal: driftSignal, birth: driftBirth, sleep: async () => {} });
    expect(driftSignal).not.toHaveBeenCalled();
    expect(driftBirth.mock.calls.map(call => call[0])).toEqual([[222], [222], [222]]); // 整批 + TERM 前 + KILL 前均重采
    expect(drifted.state).toBe('unconfirmed');
    expect(drifted.note).toContain('仍在自动清理 1 个');
  });

  it.runIf(process.platform === 'win32')('Windows 真实链路：命令行携带 epoch 作用域路径的存活 node.exe 被扫描、围栏并回收，复核为空', async () => {
    const f = fixture();
    const work = path.join(path.dirname(f.home), 'work'); fs.mkdirSync(work);
    const child = spawn(process.execPath, ['-e', "process.send('ready'); setInterval(() => {}, 1000)", '--', path.join(work, 'task.md')],
      { env: { ...process.env, PI_CODING_AGENT_DIR: f.home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const closed = once(child, 'exit');
    try {
      await once(child, 'message');
      expect(await scanScopedProcesses(f.homes)).toEqual([expect.objectContaining({ pid: child.pid, ppid: process.pid, uid: 0 })]);
      const result = await recoverOrphanDispatches(f);
      expect(result.state).toBe('confirmed'); expect(f.fence).toHaveBeenCalledOnce();
      const [code, signal] = await closed; // Windows 上 process.kill 无条件终止：退出码而非 POSIX 信号
      expect(code !== null || signal !== null).toBe(true);
      expect(await scanScopedProcesses(f.homes)).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  }, 60_000);
});
