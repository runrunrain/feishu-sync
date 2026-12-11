/**
 * W2（kb-build-optimization-v2）构建运行时优化测试：
 * - P0.3 amagi-package.computePackageContentHash 逐文件 BigInt Stat 指纹增量缓存：
 *   输出与冷算/独立参考实现恒等、只重读变更文件、symlink/预算零放宽、trusted 窗口、按包根清理；
 * - P0.4a BuildActorStore.waitForConfirmation + GET /api/agent-internal/tools 短等创建事件确认；
 * - P0.4b guardTaskResume 死句柄拦截（dispatch_resume_session_unavailable）+ 扩展 v2-store 探针；
 * - P2.1 buildConcurrency 默认 4 + A2 弹性保留槽；
 * - P3.2 Leader 监督连续子任务失败退避冷却（LeaderRunProgressDto.rateLimitCooldown）。
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  AmagiPackageError, PACKAGE_HASH_RECENT_WRITE_GUARD_NS, clearPackageContentHashCache, computePackageContentHash,
  packageContentHashCacheStats,
} from '../src/agent/build-runtime/amagi-package.js';
import {
  freezeGuardConfig, guardTaskResume, guardTaskSubmit, resetDispatchGuardAdmissionState,
  type DispatchInflightSnapshot, type FrozenDispatchConfig,
} from '../src/agent/build-runtime/dispatch-guard.js';
import { RUNTIME_INTEGRITY_SCHEMA_VERSION, type RuntimeIntegrityRefs } from '../src/agent/build-runtime/runtime-integrity.js';
import { checkResumableHandleInV2Store } from '../src/agent/pi-extension/feishu-sync-agent.js';
import {
  ACTOR_CONFIRMATION_WAIT_DEFAULT_MS, ACTOR_CONFIRMATION_WAIT_WINDOW_MS, BuildActorStore,
} from '../src/kb/build-actors.js';
import { BuildLeaderSupervisor, freshLeaderRunState } from '../src/kb/build-leader-supervisor.js';
import { agentInternalRoutes } from '../src/routes/agent-internal.js';
import type { AgentToolService } from '../src/agent/agent-tool-service.js';
import { AgentProcessPool } from '../src/agent/agent-process-pool.js';
import {
  DEFAULT_BUILD_CONCURRENCY, buildDefaultStandardKbConfig, resolveBuildConcurrency,
} from '../src/types/agent-knowledge.js';
import type { BuildRunSpec, RateLimitCooldownState, RuntimeBinding, RuntimeEvent } from '../src/agent/build-runtime/contracts.js';

const roots: string[] = [];
function tempRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `w2-${tag}-`));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// ── P0.3：包内容哈希 Stat 指纹增量缓存 ──────────────────────────────────

const GUARD_MS = Number(PACKAGE_HASH_RECENT_WRITE_GUARD_NS / 1_000_000n);
/** 把文件 mtime/atime 拨到 trusted 窗口之外（模拟「安装数秒后」的冻结包文件）。 */
function ageFile(full: string, extraMs = 10_000): void {
  const past = new Date(Date.now() - GUARD_MS - extraMs);
  fs.utimesSync(full, past, past);
}
function writePackageFile(pkg: string, rel: string, content: string, aged = true): string {
  const full = path.join(pkg, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (aged) ageFile(full);
  return full;
}
function makePackage(root: string, files: Record<string, string>, name = 'pkg'): string {
  const pkg = path.join(root, name);
  for (const [rel, content] of Object.entries(files)) writePackageFile(pkg, rel, content);
  return pkg;
}
function coldHash(pkg: string): { contentHash: string; files: number; bytes: number } {
  clearPackageContentHashCache(pkg);
  return computePackageContentHash(pkg);
}
/** 返回 [结果, 本次真实读取的文件数]。 */
function withReadCount<T>(fn: () => T): [T, number] {
  const before = packageContentHashCacheStats().fileReads;
  const out = fn();
  return [out, packageContentHashCacheStats().fileReads - before];
}
/** 独立参考实现：按原算法 SHA-256(依次拼接 rel\0size\0sha256(bytes)\0) 冷算，证明缓存输出未改口径。 */
function referenceHash(pkg: string): { contentHash: string; files: number; bytes: number } {
  const rels: string[] = [];
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else rels.push(path.relative(pkg, full).split(path.sep).join('/'));
    }
  };
  walk(pkg);
  rels.sort();
  let chain = createHash('sha256');
  let bytes = 0;
  for (const rel of rels) {
    const buf = fs.readFileSync(path.join(pkg, rel));
    bytes += buf.length;
    chain = chain.update(`${rel}\0${buf.length}\0${createHash('sha256').update(buf).digest('hex')}\0`, 'utf-8');
  }
  return { contentHash: chain.digest('hex'), files: rels.length, bytes };
}

describe('P0.3 包内容哈希 Stat 指纹增量缓存', () => {
  it('包未变更：输出与冷算及独立参考实现恒等，且不再读取文件字节', () => {
    const pkg = makePackage(tempRoot('hash'), {
      'package.json': '{"name":"fixture","version":"1.0.0"}\n',
      'dist/index.js': `module.exports=${'x'.repeat(70_000)};\n`,
      'dist/deep/mod.js': 'module.exports = 1;\n',
      'README.md': '# fixture\n',
    });
    const [cold, coldReads] = withReadCount(() => coldHash(pkg));
    expect(coldReads).toBe(4);
    expect(cold).toEqual(referenceHash(pkg));
    const [warm, warmReads] = withReadCount(() => computePackageContentHash(pkg));
    expect(warmReads).toBe(0);
    expect(warm).toEqual(cold);
    const [warm2, warmReads2] = withReadCount(() => computePackageContentHash(pkg));
    expect(warmReads2).toBe(0);
    expect(warm2.contentHash).toBe(cold.contentHash);
  });

  it('修改 / 新增 / 删除：只重读变更文件，整包哈希始终与冷算恒等', () => {
    const pkg = makePackage(tempRoot('hash'), { 'a.js': 'aaa\n', 'b.js': 'bbb\n', 'c.js': 'ccc\n' });
    const base = coldHash(pkg);
    // 修改（尺寸变化）
    fs.writeFileSync(path.join(pkg, 'b.js'), 'BBB!\n');
    const [afterEdit, editReads] = withReadCount(() => computePackageContentHash(pkg));
    expect(editReads).toBe(1);
    expect(afterEdit.contentHash).not.toBe(base.contentHash);
    expect(afterEdit).toEqual(referenceHash(pkg));
    // 同尺寸篡改（mtime/ctime 变化）同样被检出
    ageFile(path.join(pkg, 'b.js'));
    computePackageContentHash(pkg); // 重新信任 b.js
    fs.writeFileSync(path.join(pkg, 'c.js'), 'xxx\n');
    const [afterSameSize, sameSizeReads] = withReadCount(() => computePackageContentHash(pkg));
    expect(sameSizeReads).toBe(1);
    expect(afterSameSize.contentHash).not.toBe(afterEdit.contentHash);
    expect(afterSameSize).toEqual(referenceHash(pkg));
    ageFile(path.join(pkg, 'c.js'));
    computePackageContentHash(pkg);
    // 新增：只读新文件
    writePackageFile(pkg, 'd.js', 'ddd\n');
    const [afterAdd, addReads] = withReadCount(() => computePackageContentHash(pkg));
    expect(addReads).toBe(1);
    expect(afterAdd.files).toBe(4);
    expect(afterAdd).toEqual(referenceHash(pkg));
    computePackageContentHash(pkg);
    // 删除：不读字节，哈希回到删除前
    fs.rmSync(path.join(pkg, 'd.js'));
    const [afterRemove, removeReads] = withReadCount(() => computePackageContentHash(pkg));
    expect(removeReads).toBe(0);
    expect(afterRemove).toEqual(afterSameSize);
  });

  it('trusted 窗口：刚写入的文件只读不信任（下次仍重读），拨到窗口外后命中', () => {
    const root = tempRoot('hash');
    const pkg = path.join(root, 'pkg');
    writePackageFile(pkg, 'fresh.js', 'fresh\n', false);
    const [, first] = withReadCount(() => computePackageContentHash(pkg));
    expect(first).toBe(1);
    const [, second] = withReadCount(() => computePackageContentHash(pkg));
    expect(second).toBe(1); // 指纹相同但 mtime 距读取不足 4s → 不信任，重读
    ageFile(path.join(pkg, 'fresh.js'));
    const [, third] = withReadCount(() => computePackageContentHash(pkg));
    expect(third).toBe(1); // 指纹变化（utimes）→ 重读并开始信任
    const [, fourth] = withReadCount(() => computePackageContentHash(pkg));
    expect(fourth).toBe(0);
  });

  it('symlink 与预算检查不经过缓存：热缓存下照常拒绝，拒绝不污染缓存', () => {
    const pkg = makePackage(tempRoot('hash'), { 'a.js': 'aaa\n', 'b.js': 'bbb\n' });
    coldHash(pkg);
    expect(withReadCount(() => computePackageContentHash(pkg))[1]).toBe(0); // 已热
    let linked = true;
    try { fs.symlinkSync(path.join(pkg, 'a.js'), path.join(pkg, 'link.js')); } catch { linked = false; }
    if (linked) {
      expect(() => computePackageContentHash(pkg)).toThrow(AmagiPackageError);
      try { computePackageContentHash(pkg); } catch (error) { expect((error as { code?: string }).code).toBe('amagi_symlink_in_package'); }
      fs.rmSync(path.join(pkg, 'link.js'));
      expect(withReadCount(() => computePackageContentHash(pkg))[1]).toBe(0); // 缓存未被拒绝路径破坏
    }
    fs.writeFileSync(path.join(pkg, 'c.js'), 'ccc\n');
    const codeOf = (fn: () => unknown): string => { try { fn(); return ''; } catch (error) { return (error as { code?: string }).code ?? ''; } };
    expect(codeOf(() => computePackageContentHash(pkg, { maxFiles: 2, maxTotalBytes: 1 << 20 }))).toBe('amagi_hash_budget_exceeded');
    expect(codeOf(() => computePackageContentHash(pkg, { maxFiles: 10, maxTotalBytes: 5 }))).toBe('amagi_hash_budget_exceeded');
  });

  it('clearPackageContentHashCache(root) 只清指定包根；缺省清全部', () => {
    const root = tempRoot('hash');
    const pkgA = makePackage(root, { 'a.js': 'aaa\n' }, 'pkg-a');
    const pkgB = makePackage(root, { 'b.js': 'bbb\n' }, 'pkg-b');
    coldHash(pkgA);
    coldHash(pkgB);
    const [hashA, readsA] = withReadCount(() => computePackageContentHash(pkgA));
    expect(readsA).toBe(0);
    clearPackageContentHashCache(pkgA);
    const [hashA2, readsA2] = withReadCount(() => computePackageContentHash(pkgA));
    expect(readsA2).toBe(1);
    expect(hashA2).toEqual(hashA);
    expect(withReadCount(() => computePackageContentHash(pkgB))[1]).toBe(0); // B 未受影响
    clearPackageContentHashCache();
    expect(withReadCount(() => computePackageContentHash(pkgB))[1]).toBe(1);
  });
});

// ── P0.4a：pending 身份等待创建事件确认 ──────────────────────────────────

function makeActorStore(root: string): BuildActorStore {
  return new BuildActorStore({ buildId: 'b_w2', stagingRoot: path.join(root, 'staging') });
}
const elapsed = async (fn: () => Promise<unknown>): Promise<number> => {
  const started = Date.now();
  await fn();
  return Date.now() - started;
};

describe('P0.4a BuildActorStore.waitForConfirmation', () => {
  it('已确认 → true；已撤销 → false；未登记 → false（均不等待）', async () => {
    const store = makeActorStore(tempRoot('actors'));
    expect(await elapsed(async () => expect(await store.waitForConfirmation('ghost')).toBe(false))).toBeLessThan(50);
    store.ensurePendingIdentity('task-ok', 'luban');
    store.registerTaskCreation({ nativeTaskId: 'task-ok', requestedRole: 'luban' });
    expect(await store.waitForConfirmation('task-ok')).toBe(true);
    store.ensurePendingIdentity('task-gone', 'diting');
    store.registerTaskCreation({ nativeTaskId: 'task-gone', requestedRole: 'diting' });
    store.revokeActor('task-gone', 'fixture');
    expect(await store.waitForConfirmation('task-gone')).toBe(false);
  });

  it('pending → 创建事件确认：提前唤醒为 true（不等满超时）', async () => {
    const store = makeActorStore(tempRoot('actors'));
    store.ensurePendingIdentity('task-early', 'luban');
    setTimeout(() => store.registerTaskCreation({ nativeTaskId: 'task-early', requestedRole: 'luban' }), 40);
    const ms = await elapsed(async () => expect(await store.waitForConfirmation('task-early', 5_000)).toBe(true));
    expect(ms).toBeGreaterThanOrEqual(30);
    expect(ms).toBeLessThan(2_000);
  });

  it('pending → 撤销 / 发布窗口关闭 / 换代：提前唤醒为 false', async () => {
    const store = makeActorStore(tempRoot('actors'));
    store.ensurePendingIdentity('task-a', 'luban');
    setTimeout(() => store.revokeActor('task-a', 'fixture'), 20);
    expect(await store.waitForConfirmation('task-a', 5_000)).toBe(false);
    store.ensurePendingIdentity('task-b', 'luban');
    const publish = store.beginPublishWindow('d'.repeat(64), null);
    setTimeout(() => store.settlePublishRequest(publish.requestId, 'accepted', { ok: true }), 20);
    const ms = await elapsed(async () => expect(await store.waitForConfirmation('task-b', 5_000)).toBe(false));
    expect(ms).toBeLessThan(2_000);

    store.ensurePendingIdentity('task-c', 'luban');
    setTimeout(() => store.rotateGeneration(2, 'fixture'), 20);
    expect(await store.waitForConfirmation('task-c', 5_000)).toBe(false);
    // 换代后旧代 pending 身份被账本撤销，不再可确认
    expect(store.lookupActor('task-c')?.status).toBe('revoked');
  });

  it('pending 直到超时 → false，不抛错；等待不改变账本状态', async () => {
    const store = makeActorStore(tempRoot('actors'));
    store.ensurePendingIdentity('task-late', 'luban');
    const ms = await elapsed(async () => expect(await store.waitForConfirmation('task-late', 60)).toBe(false));
    expect(ms).toBeGreaterThanOrEqual(50);
    expect(store.lookupActor('task-late')?.status).toBe('pending');
    // 默认上限受观测窗口约束：窗口已过 → 立即 false
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + ACTOR_CONFIRMATION_WAIT_WINDOW_MS + 1);
    expect(await store.waitForConfirmation('task-late')).toBe(false);
    expect(ACTOR_CONFIRMATION_WAIT_DEFAULT_MS).toBeLessThanOrEqual(ACTOR_CONFIRMATION_WAIT_WINDOW_MS);
  });

  it('F06：提前唤醒后立即释放超时定时器，不再持有等待闭包与账本引用', async () => {
    vi.useFakeTimers();
    const store = makeActorStore(tempRoot('actors'));
    store.ensurePendingIdentity('task-timer', 'luban');
    const waiting = store.waitForConfirmation('task-timer', 5_000);
    expect(vi.getTimerCount()).toBe(1);
    store.registerTaskCreation({ nativeTaskId: 'task-timer', requestedRole: 'luban' });
    expect(vi.getTimerCount()).toBe(0);
    await expect(waiting).resolves.toBe(true);
    // 撤销路径同样释放定时器
    store.ensurePendingIdentity('task-timer-b', 'luban');
    const waitingB = store.waitForConfirmation('task-timer-b', 5_000);
    expect(vi.getTimerCount()).toBe(1);
    store.revokeActor('task-timer-b', 'fixture');
    expect(vi.getTimerCount()).toBe(0);
    await expect(waitingB).resolves.toBe(false);
  });
});

function fakeToolService(store: BuildActorStore | null, onSpecs?: () => void): AgentToolService {
  const context = store
    ? { options: { orchestration: { mode: 'pi-amagi', credential: 'child', actorStore: store } } }
    : { options: {} };
  return {
    getContext: (token: string) => (token === 'tok' ? context : null),
    getToolSpecsForToken: (_token: string, identity: { amagiTaskId?: string }) => {
      onSpecs?.();
      return identity.amagiTaskId ? [{ name: 'kb_checkpoint_status', description: 'fixture', inputSchema: { type: 'object' } }] : [{ name: 'task_submit', description: 'fixture', inputSchema: { type: 'object' } }];
    },
    isReadOnlyTool: (name: string) => name === 'kb_checkpoint_status',
  } as unknown as AgentToolService;
}
async function getTools(app: ReturnType<typeof agentInternalRoutes>, headers: Record<string, string>): Promise<{ status: number; json: Array<{ name: string }> | { error: string } }> {
  const res = await app.fetch(new Request('http://127.0.0.1/api/agent-internal/tools', { headers: { 'X-Agent-Run-Token': 'tok', ...headers } }));
  return { status: res.status, json: await res.json() };
}

describe('P0.4a GET /api/agent-internal/tools 短等确认', () => {
  it('v2 child 身份 pending：创建事件在等待期内到达 → 确认后下发完整工具面', async () => {
    const store = makeActorStore(tempRoot('route'));
    const statuses: Array<string | undefined> = [];
    const app = agentInternalRoutes(fakeToolService(store, () => statuses.push(store.lookupActor('task-w2')?.status)), { confirmationWaitMs: 5_000 });
    store.ensurePendingIdentity('task-w2', 'luban');
    setTimeout(() => store.registerTaskCreation({ nativeTaskId: 'task-w2', requestedRole: 'luban' }), 50);
    const ms = await elapsed(async () => {
      const result = await getTools(app, { 'X-Amagi-Task-Id': 'task-w2', 'X-Amagi-Agent': 'luban' });
      expect(result.status).toBe(200);
      expect(result.json).toEqual([{ name: 'kb_checkpoint_status', description: 'fixture', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]);
    });
    expect(ms).toBeLessThan(2_000); // 提前唤醒，而非等满 5s
    expect(statuses).toEqual(['confirmed']);
  });

  it('v2 child 身份 pending：确认超时 → fail-closed，仍按账本（pending）下发只读面并登记触达', async () => {
    const store = makeActorStore(tempRoot('route'));
    const statuses: Array<string | undefined> = [];
    const app = agentInternalRoutes(fakeToolService(store, () => statuses.push(store.lookupActor('task-w2b')?.status)), { confirmationWaitMs: 80 });
    const ms = await elapsed(async () => {
      const result = await getTools(app, { 'X-Amagi-Task-Id': 'task-w2b', 'X-Amagi-Agent': 'luban' });
      expect(result.status).toBe(200);
    });
    expect(ms).toBeGreaterThanOrEqual(70);
    expect(statuses).toEqual(['pending']); // 路由等待不改变授权裁决
    expect(store.lookupActor('task-w2b')?.status).toBe('pending');
  });

  it('已确认身份 / 非 v2 child 上下文 / 无身份头 → 不等待', async () => {
    const store = makeActorStore(tempRoot('route'));
    store.registerTaskCreation({ nativeTaskId: 'task-done', requestedRole: 'luban' });
    const confirmedApp = agentInternalRoutes(fakeToolService(store), { confirmationWaitMs: 5_000 });
    expect(await elapsed(() => getTools(confirmedApp, { 'X-Amagi-Task-Id': 'task-done' }))).toBeLessThan(500);
    const plainApp = agentInternalRoutes(fakeToolService(null), { confirmationWaitMs: 5_000 });
    expect(await elapsed(() => getTools(plainApp, { 'X-Amagi-Task-Id': 'task-plain' }))).toBeLessThan(500);
    expect(await elapsed(() => getTools(plainApp, {}))).toBeLessThan(500);
  });
});

// ── P0.4b：task_resume 死句柄拦截 ──────────────────────────────────────

const WORK_DIR = '/data/builds/b_demo/work';
function makeIntegrity(): RuntimeIntegrityRefs {
  return {
    schemaVersion: RUNTIME_INTEGRITY_SCHEMA_VERSION,
    homeDir: '/data/builds/b_demo/home',
    expectedFiles: {
      settings: '{"packages":[]}\n',
      amagi: '{"agents":{}}\n',
      models: '{"providers":{}}\n',
      mcp: '{"mcpServers":{}}\n',
    },
    childPolicy: { fileName: `child-policy-${'a'.repeat(12)}.js`, sha256: 'b'.repeat(64) },
    amagiPackage: { packageRoot: '/data/agent/runtime-packages/amagi-pi@2.21.31/package', contentHash: 'c'.repeat(64) },
    workflowSkill: { path: '/data/skills/kb-build/SKILL.md', sha256: 'd'.repeat(64) },
  };
}
function makeConfig(overrides: Partial<FrozenDispatchConfig> = {}): FrozenDispatchConfig {
  return freezeGuardConfig({
    buildId: 'b_demo',
    generation: 2,
    workDir: WORK_DIR,
    forbiddenZones: ['/data/config.json', '/data/raw-lib', `${WORK_DIR}/amagi.json`, `${WORK_DIR}/.pi`],
    roles: {
      luban: { key: 'writer', models: ['zhipuai/glm-5.3-flash:low'], mcpTools: ['kb_read_sources', 'kb_submit_draft', 'kb_submit_review'] },
      diting: { key: 'reviewer', models: ['zhipuai/glm-5.3'], mcpTools: ['kb_read_sources', 'kb_submit_review'] },
      baize: { key: 'research', models: ['zhipuai/glm-5.3'], mcpTools: ['kb_read_sources'] },
    },
    integrity: makeIntegrity(),
    ...overrides,
  });
}
const DEAD_HANDLE = '7f3a9c2e-1b4d-4e6f-9a8b-0c1d2e3f4a5b';

describe('P0.4b guardTaskResume 死句柄拦截', () => {
  it('探针判定无可续接会话 → block dispatch_resume_session_unavailable，并给出改派路径', () => {
    const blocked = guardTaskResume(makeConfig(), { handle: DEAD_HANDLE, message: '续写' }, {
      checkResumableHandle: () => ({ ok: false, reason: 'v2-store 无任务目录' }),
    });
    expect(blocked.decision).toBe('block');
    if (blocked.decision === 'block') {
      expect(blocked.code).toBe('dispatch_resume_session_unavailable');
      expect(blocked.message).toContain(DEAD_HANDLE);
      expect(blocked.message).toContain('v2-store 无任务目录');
      expect(blocked.message).toContain('task_submit');
      expect(blocked.message).toContain('revisionFallback: "session_unavailable"');
      expect(blocked.audit.changes.join('\n')).toContain('resume 会话探针：v2-store 无任务目录');
    }
  });

  it('探针放行 / 未注入探针 → 行为与此前一致（放行）', () => {
    const config = makeConfig();
    expect(guardTaskResume(config, { handle: DEAD_HANDLE, message: 'x' }, { checkResumableHandle: () => ({ ok: true }) }).decision).toBe('allow');
    expect(guardTaskResume(config, { handle: DEAD_HANDLE, message: 'x' }).decision).toBe('allow');
  });

  it('缺 handle 仍先报 handle_missing；模型不在冻结集仍按 model_not_frozen 拒绝（探针不绕过既有校验）', () => {
    const probe = vi.fn(() => ({ ok: true }));
    const missing = guardTaskResume(makeConfig(), { message: 'x' }, { checkResumableHandle: probe });
    expect(missing.decision === 'block' && missing.code).toBe('dispatch_resume_handle_missing');
    expect(probe).not.toHaveBeenCalled();
    const wrongModel = guardTaskResume(makeConfig(), { handle: DEAD_HANDLE, message: 'x', model: 'openai/gpt-5' }, { checkResumableHandle: probe });
    expect(wrongModel.decision === 'block' && wrongModel.code).toBe('dispatch_model_not_frozen');
  });
});

describe('P0.4b 扩展 v2-store 只读探针 checkResumableHandleInV2Store', () => {
  function store(root: string, tasks: Record<string, Record<string, unknown>>): string {
    const home = path.join(root, 'home');
    for (const [taskId, current] of Object.entries(tasks)) {
      fs.mkdirSync(path.join(home, 'amagi', 'v2-store', taskId), { recursive: true });
      fs.writeFileSync(path.join(home, 'amagi', 'v2-store', taskId, 'current.json'), JSON.stringify(current));
    }
    return home;
  }

  it('homeDir 缺失 / 非法 handle / 无 v2-store → 不拦截', () => {
    expect(checkResumableHandleInV2Store('', DEAD_HANDLE)).toEqual({ ok: true });
    expect(checkResumableHandleInV2Store('/nonexistent/home', DEAD_HANDLE)).toEqual({ ok: true });
    expect(checkResumableHandleInV2Store(tempRoot('v2'), 'bad handle with spaces')).toEqual({ ok: true });
    expect(checkResumableHandleInV2Store(tempRoot('v2'), '../escape')).toEqual({ ok: true });
  });

  it('execution=error 且无 sessionId/sessionFile（启动阶段即失败）→ 拦截；唯一前缀同样命中', () => {
    const home = store(tempRoot('v2'), {
      [DEAD_HANDLE]: { version: 1, taskId: DEAD_HANDLE, execution: 'error', processState: 'exited', stateSeq: 2 },
    });
    expect(checkResumableHandleInV2Store(home, DEAD_HANDLE).ok).toBe(false);
    const byPrefix = checkResumableHandleInV2Store(home, DEAD_HANDLE.slice(0, 8));
    expect(byPrefix.ok).toBe(false);
    if (!byPrefix.ok) expect(byPrefix.reason).toContain('execution=error');
  });

  it('有 sessionId / sessionFile，或非 error 终态 → 不拦截', () => {
    const home = store(tempRoot('v2'), {
      'aaaaaaaa-0000-0000-0000-000000000001': { execution: 'error', sessionId: 'sess-1' },
      'bbbbbbbb-0000-0000-0000-000000000002': { execution: 'error', sessionFile: '/home/sessions/x.jsonl' },
      'cccccccc-0000-0000-0000-000000000003': { execution: 'running' },
      'dddddddd-0000-0000-0000-000000000004': { execution: 'cancelled' },
    });
    expect(checkResumableHandleInV2Store(home, 'aaaaaaaa-0000-0000-0000-000000000001')).toEqual({ ok: true });
    expect(checkResumableHandleInV2Store(home, 'bbbbbbbb-0000-0000-0000-000000000002')).toEqual({ ok: true });
    expect(checkResumableHandleInV2Store(home, 'cccccccc-0000-0000-0000-000000000003')).toEqual({ ok: true });
    expect(checkResumableHandleInV2Store(home, 'dddddddd-0000-0000-0000-000000000004')).toEqual({ ok: true });
  });

  it('v2-store 存在但无任务目录命中：taskId 形态 → 拦截；非 taskId 形态 / sessionId 前缀命中 / 前缀歧义 → 不拦截', () => {
    const home = store(tempRoot('v2'), {
      '11111111-aaaa-4bbb-8ccc-000000000001': { execution: 'running', sessionId: 'sess_abcdef123456' },
      '22222222-aaaa-4bbb-8ccc-000000000002': { execution: 'running', sessionId: 'sess_other' },
    });
    const dead = checkResumableHandleInV2Store(home, DEAD_HANDLE);
    expect(dead.ok).toBe(false);
    if (!dead.ok) expect(dead.reason).toContain('无句柄');
    expect(checkResumableHandleInV2Store(home, 'task-123')).toEqual({ ok: true }); // 非 taskId 形态：交 amagi 裁决
    expect(checkResumableHandleInV2Store(home, 'sess_abcdef')).toEqual({ ok: true }); // sessionId 前缀命中
    expect(checkResumableHandleInV2Store(home, '33333333').ok).toBe(false); // 8 字符 taskId 前缀无命中 → 死句柄
    expect(checkResumableHandleInV2Store(home, '3333333')).toEqual({ ok: true }); // <8 字符不参与目录匹配，非 taskId 形态 → 交 amagi
    const ambiguous = store(tempRoot('v2'), {
      'deadbeef-0001-0000-0000-000000000001': { execution: 'error' },
      'deadbeef-0002-0000-0000-000000000002': { execution: 'error' },
    });
    expect(checkResumableHandleInV2Store(ambiguous, 'deadbeef')).toEqual({ ok: true }); // 歧义交 amagi ambiguous-handle
  });
});

// ── P2.1：buildConcurrency 默认 4 + A2 弹性保留槽 ────────────────────────

describe('P2.1 buildConcurrency 默认值', () => {
  it('类型默认 / 解析回退 / 进程池回退 / 默认配置 同源为 4，越界仍钳制 1–6', () => {
    expect(DEFAULT_BUILD_CONCURRENCY).toBe(4);
    expect(resolveBuildConcurrency({})).toBe(4);
    expect(resolveBuildConcurrency({ buildConcurrency: NaN })).toBe(4);
    expect(resolveBuildConcurrency({ buildConcurrency: 0 })).toBe(1);
    expect(resolveBuildConcurrency({ buildConcurrency: 99 })).toBe(6);
    expect(buildDefaultStandardKbConfig('/tmp/data').buildConcurrency).toBe(4);
    expect(new AgentProcessPool().buildCapacity).toBe(4);
    expect(new AgentProcessPool({ buildConcurrency: 2 }).buildCapacity).toBe(2);
  });
});

describe('P2.1 A2 弹性保留槽', () => {
  const POOLS = {
    inflightStatePath: '/data/builds/b_demo/epochs/e1/dispatch-inflight.json',
    rolePoolKeys: { writer: 'zhipuai/glm-5.3-flash', reviewer: 'zhipuai/glm-5.3', research: 'zhipuai/glm-5.3' },
    poolCapacities: { 'zhipuai/glm-5.3-flash': 2, 'zhipuai/glm-5.3': 1 },
  };
  const WRITE_TASK = '【写作】方阵：参考定义 L100；目标规则 L140-L160';
  const snapshot = (partial: Partial<DispatchInflightSnapshot> = {}): DispatchInflightSnapshot => ({
    schemaVersion: 1, buildId: 'b_demo', generation: 2, seq: 1, updatedAt: new Date().toISOString(),
    inflight: [], pendingReview: 0, pendingRevision: 0, ...partial,
  });
  const config = (): FrozenDispatchConfig => makeConfig({ dispatch: POOLS });
  const submitWriter = (inflight: DispatchInflightSnapshot) => guardTaskSubmit(config(), { agent: 'luban', task: WRITE_TASK }, { inflight });
  const oneWriter = { role: 'luban', state: 'running' };

  it('积压 1 且无 reviewer 在途 → 为审查/修订保留 1 槽（写作上限 −1）', () => {
    resetDispatchGuardAdmissionState();
    const blocked = submitWriter(snapshot({ inflight: [oneWriter], pendingReview: 1 }));
    expect(blocked.decision).toBe('block');
    if (blocked.decision === 'block') {
      expect(blocked.code).toBe('dispatch_inflight_write_exhausted');
      expect(blocked.message).toContain('保留槽位');
      expect(blocked.audit.changes.join('\n')).toContain('无审查在途');
    }
    resetDispatchGuardAdmissionState();
    expect(submitWriter(snapshot({ inflight: [oneWriter], pendingRevision: 1 })).decision).toBe('block');
  });

  it('积压 1 且已有 reviewer 在途消化 → 不保留槽，写作可占满', () => {
    resetDispatchGuardAdmissionState();
    const allowed = submitWriter(snapshot({ inflight: [oneWriter, { role: 'diting', state: 'running' }], pendingReview: 1 }));
    expect(allowed.decision).toBe('allow');
    if (allowed.decision === 'allow') {
      expect(allowed.audit.changes.join('\n')).toContain('审查在途，不保留槽');
    }
    // F06：积压 1 但为待修订（task_resume 续接原作者，与在途 reviewer 无关）→ 仍保留 1 槽
    resetDispatchGuardAdmissionState();
    const revisionBacklog = submitWriter(snapshot({ inflight: [oneWriter, { role: 'diting', state: 'running' }], pendingRevision: 1 }));
    expect(revisionBacklog.decision).toBe('block');
    if (revisionBacklog.decision === 'block') {
      expect(revisionBacklog.code).toBe('dispatch_inflight_write_exhausted');
      expect(revisionBacklog.audit.changes.join('\n')).toContain('为审查与修订保留槽位');
    }
  });

  it('积压 ≥2 即使 reviewer 在途仍保留 1 槽；无积压不保留', () => {
    resetDispatchGuardAdmissionState();
    expect(submitWriter(snapshot({ inflight: [oneWriter, { role: 'diting', state: 'running' }], pendingReview: 1, pendingRevision: 1 })).decision).toBe('block');
    resetDispatchGuardAdmissionState();
    const noBacklog = submitWriter(snapshot({ inflight: [oneWriter] }));
    expect(noBacklog.decision).toBe('allow');
    if (noBacklog.decision === 'allow') expect(noBacklog.audit.changes.join('\n')).not.toContain('保留槽');
  });

  it('容量 ≤1：有积压也不保留（上限保持 1）', () => {
    const single = makeConfig({
      dispatch: {
        inflightStatePath: POOLS.inflightStatePath,
        rolePoolKeys: { writer: 'zhipuai/glm-5.3-flash', reviewer: 'zhipuai/glm-5.3-flash', research: 'zhipuai/glm-5.3-flash' },
        poolCapacities: { 'zhipuai/glm-5.3-flash': 1 },
      },
    });
    resetDispatchGuardAdmissionState();
    const allowed = guardTaskSubmit(single, { agent: 'luban', task: WRITE_TASK }, { inflight: snapshot({ pendingReview: 3 }) });
    expect(allowed.decision).toBe('allow');
    if (allowed.decision === 'allow') expect(allowed.audit.changes.join('\n')).toContain('容量 1 无槽可留，不保留槽');
  });
});

// ── P3.2：连续子任务失败退避冷却 ────────────────────────────────────────

function specFixture(buildId: string): BuildRunSpec {
  return {
    buildId,
    generation: 1,
    orchestrationMode: 'pi-amagi',
    mode: 'full',
    sourceManifestHash: 'a'.repeat(64),
    workflowRevision: 'f'.repeat(64),
    workflowSkillPath: '/tmp/skills/knowledge-build/SKILL.md',
    amagiPackage: { version: '2.21.31', installDir: '/tmp/amagi-pi@2.21.31', packageRoot: '/tmp/amagi-pi@2.21.31/package', contentHash: 'p'.repeat(64) },
    piVersion: '1.4.0',
    agentDirConfigHash: 'c'.repeat(64),
    models: { leader: 'zhipuai/glm-5.3', writer: 'zhipuai/glm-5.3-flash', reviewer: 'zhipuai/glm-5.3', research: 'zhipuai/glm-5.3-flash' },
    modelDescriptors: [
      { id: 'glm-5.3', baseUrl: 'https://fixture.example/v1', api: 'openai-completions' },
      { id: 'glm-5.3-flash', baseUrl: 'https://fixture.example/v1', api: 'openai-completions' },
    ],
    roles: { writer: 'luban', reviewer: 'diting', research: 'baize' },
    limits: { maxConcurrentAgents: 6, admissionPools: { writer: 4, reviewer: 2 } },
    autoRounds: { verify: false, continueRounds: 1, repairRounds: 1, implicitRetryRounds: 1 },
    publicationPolicy: 'auto',
  } as BuildRunSpec;
}

describe('P3.2 Leader 监督连续子任务失败退避冷却', () => {
  it('≥3 连续失败无成功 → 15s→30s→60s 冷却并提示；身份触达不算推进；成功结算即清零', async () => {
    const state = freshLeaderRunState(specFixture('b_w2cooldown'), { mode: 'full', sourceSnapshotHash: 'a'.repeat(64), baseReleaseId: null });
    const notices: Array<{ state: RateLimitCooldownState; message: string }> = [];
    const nudges: string[] = [];
    const logs: string[] = [];
    const seen: Array<RateLimitCooldownState | undefined> = [];
    let seq = 0;
    const ev = (type: 'task_state' | 'task_activity', taskId: string, status?: string, extra: Record<string, unknown> = {}): RuntimeEvent => ({
      source: 'leader-rpc', type, generation: 1, eventId: `e${++seq}`, taskId, receivedAt: new Date().toISOString(),
      payload: { nativeTaskId: taskId, ...(status ? { status } : {}), ...extra },
    } as RuntimeEvent);
    const supervisor = new BuildLeaderSupervisor({
      pool: new AgentProcessPool(),
      log: (level, message) => logs.push(`${level}:${message}`),
      persistCheckpoint: () => undefined,
      revokeCredentials: () => undefined,
      startLeader: async () => ({ buildId: 'b_w2cooldown', generation: 1, agentDir: '/tmp/ad', workDir: '/tmp/wd', leaderSessionId: 's1', leaderPid: null, resumeCapability: { session: true, artifact: true } } satisfies RuntimeBinding),
      cancelLeader: async () => ({ leaderExit: null, credentialsRevoked: true, residualNote: 'fixture' }),
      events: () => (async function* (): AsyncGenerator<RuntimeEvent> {
        yield ev('task_state', 't1', 'error');
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't2', 'failed');
        yield ev('task_state', 't3', 'failed');
        seen.push(supervisor.progress().rateLimitCooldown);
        // 限流退出的子任务也会先触达 tools/list（actor_pending → task_activity kind=actor_pending）：不算推进
        yield ev('task_activity', 't4', undefined, { kind: 'actor_pending' });
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't4', 'failed');
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't5', 'error');
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't6', 'failed');
        seen.push(supervisor.progress().rateLimitCooldown);
        // 真实推进（成果事件）→ 清零
        yield ev('task_activity', 't6', undefined, { kind: 'artifact_write_doc' });
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't7', 'done');
        seen.push(supervisor.progress().rateLimitCooldown);
      })(),
      nudge: async (_binding, message) => { nudges.push(message); },
      currentRuntimeFreeze: () => ({ piVersion: '1.4.0', amagiContentHash: 'p'.repeat(64), agentDirConfigHash: 'c'.repeat(64), workflowRevision: 'f'.repeat(64) }),
      actorSnapshot: () => ({ acceptedDocumentCount: 0, openBlockingCount: 0, activeAssignments: 0 }),
      noteRateLimitCooldown: (cooldownState, message) => notices.push({ state: cooldownState, message }),
    }, state, { idleGraceMs: 60_000 });
    await supervisor.run({ spec: state.spec, signal: new AbortController().signal, resumeMode: 'fresh' });

    expect(seen[0]).toEqual({ active: false, consecutiveFailures: 1, cooldownUntil: null, backoffMs: 0 });
    expect(seen[1]).toMatchObject({ active: true, consecutiveFailures: 3, backoffMs: 15_000 });
    expect(Date.parse(seen[1]!.cooldownUntil!)).toBeGreaterThan(Date.now());
    expect(seen[2]).toMatchObject({ active: true, consecutiveFailures: 3 }); // 身份触达不清零
    expect(seen[3]).toMatchObject({ active: true, consecutiveFailures: 4, backoffMs: 30_000 });
    expect(seen[4]).toMatchObject({ active: true, consecutiveFailures: 5, backoffMs: 60_000 });
    expect(seen[5]).toMatchObject({ active: true, consecutiveFailures: 6, backoffMs: 60_000 }); // 封顶末项
    expect(seen[6]).toEqual({ active: false, consecutiveFailures: 0, cooldownUntil: null, backoffMs: 0 }); // 推进即清零
    expect(seen[7]).toEqual({ active: false, consecutiveFailures: 0, cooldownUntil: null, backoffMs: 0 });
    // 每升一档提示一次（3/4/5 次），同档继续失败不重复 nudge
    expect(notices.map((notice) => notice.state.backoffMs)).toEqual([15_000, 30_000, 60_000]);
    expect(notices[0].message).toContain('连续 3 个子任务');
    expect(nudges).toHaveLength(3);
    expect(logs.filter((line) => line.startsWith('warn:') && line.includes('退避冷却')).length).toBeGreaterThanOrEqual(3);
  });

  it('F05：冷却中的 cancelled / interrupted / blocked 终态不算推进，不清零连续失败与冷却；仅 done 清零', async () => {
    const state = freshLeaderRunState(specFixture('b_w2cooldown2'), { mode: 'full', sourceSnapshotHash: 'a'.repeat(64), baseReleaseId: null });
    const seen: Array<RateLimitCooldownState | undefined> = [];
    let seq = 0;
    const ev = (type: 'task_state' | 'task_activity', taskId: string, status?: string, extra: Record<string, unknown> = {}): RuntimeEvent => ({
      source: 'leader-rpc', type, generation: 1, eventId: `f${++seq}`, taskId, receivedAt: new Date().toISOString(),
      payload: { nativeTaskId: taskId, ...(status ? { status } : {}), ...extra },
    } as RuntimeEvent);
    const supervisor = new BuildLeaderSupervisor({
      pool: new AgentProcessPool(),
      log: () => undefined,
      persistCheckpoint: () => undefined,
      revokeCredentials: () => undefined,
      startLeader: async () => ({ buildId: 'b_w2cooldown2', generation: 1, agentDir: '/tmp/ad', workDir: '/tmp/wd', leaderSessionId: 's1', leaderPid: null, resumeCapability: { session: true, artifact: true } } satisfies RuntimeBinding),
      cancelLeader: async () => ({ leaderExit: null, credentialsRevoked: true, residualNote: 'fixture' }),
      events: () => (async function* (): AsyncGenerator<RuntimeEvent> {
        yield ev('task_state', 't1', 'failed');
        yield ev('task_state', 't2', 'error');
        yield ev('task_state', 't3', 'failed');
        seen.push(supervisor.progress().rateLimitCooldown);
        // Leader 收回 / 限流退避引发的终态：既不计失败也不算推进
        yield ev('task_state', 't3', 'cancelled');
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't4', 'interrupted');
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't5', 'blocked');
        seen.push(supervisor.progress().rateLimitCooldown);
        yield ev('task_state', 't5', 'done');
        seen.push(supervisor.progress().rateLimitCooldown);
      })(),
      nudge: async () => undefined,
      currentRuntimeFreeze: () => ({ piVersion: '1.4.0', amagiContentHash: 'p'.repeat(64), agentDirConfigHash: 'c'.repeat(64), workflowRevision: 'f'.repeat(64) }),
      actorSnapshot: () => ({ acceptedDocumentCount: 0, openBlockingCount: 0, activeAssignments: 0 }),
      noteRateLimitCooldown: () => undefined,
    }, state, { idleGraceMs: 60_000 });
    await supervisor.run({ spec: state.spec, signal: new AbortController().signal, resumeMode: 'fresh' });

    expect(seen[0]).toMatchObject({ active: true, consecutiveFailures: 3, backoffMs: 15_000 });
    expect(seen[1]).toMatchObject({ active: true, consecutiveFailures: 3 }); // cancelled 不清零
    expect(seen[2]).toMatchObject({ active: true, consecutiveFailures: 3 }); // interrupted 不清零
    expect(seen[3]).toMatchObject({ active: true, consecutiveFailures: 3 }); // blocked 不清零
    expect(seen[4]).toEqual({ active: false, consecutiveFailures: 0, cooldownUntil: null, backoffMs: 0 }); // done 才清零
  });

  it('连续鉴权/策略拒绝（401/403）直接上报真实错误并提示一次，不进入限流冷却', async () => {
    const agentDir = tempRoot('auth-reject');
    const ids = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
      '77777777-7777-4777-8777-777777777777',
    ];
    for (const taskId of ids) {
      const dir = path.join(agentDir, 'amagi', 'artifacts', taskId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify({
        taskId,
        providerDiagnostic: { latest: { category: 'authentication', model: { id: 'gemini-4-hydrogen' } } },
      }));
      fs.writeFileSync(
        path.join(dir, 'result.md'),
        '403: {"message":"request blocked because it matches a configured non-Antigravity coding software keyword","code":"blocked_by_antigravity_coding_filter"}',
      );
    }

    const state = freshLeaderRunState(specFixture('b_w2auth'), { mode: 'full', sourceSnapshotHash: 'a'.repeat(64), baseReleaseId: null });
    const logs: string[] = [];
    const nudges: string[] = [];
    const cooldownNotices: RateLimitCooldownState[] = [];
    const cooldownSnapshots: Array<RateLimitCooldownState | undefined> = [];
    let seq = 0;
    const ev = (type: 'task_created' | 'task_state', taskId: string, extra: Record<string, unknown> = {}): RuntimeEvent => ({
      source: 'leader-rpc', type, generation: 1, eventId: `a${++seq}`, taskId, receivedAt: new Date().toISOString(),
      payload: { nativeTaskId: taskId, ...extra },
    } as RuntimeEvent);
    const supervisor = new BuildLeaderSupervisor({
      pool: new AgentProcessPool(),
      log: (level, message) => logs.push(`${level}:${message}`),
      persistCheckpoint: () => undefined,
      revokeCredentials: () => undefined,
      startLeader: async () => ({
        buildId: 'b_w2auth', generation: 1, runtimeEpoch: 1, agentDir, workDir: path.join(agentDir, 'work'),
        leaderSessionId: 's1', leaderPid: null, resumeCapability: { session: true, artifact: true },
      } satisfies RuntimeBinding),
      cancelLeader: async () => ({ leaderExit: null, credentialsRevoked: true, residualNote: 'fixture' }),
      events: () => (async function* (): AsyncGenerator<RuntimeEvent> {
        for (const taskId of ids.slice(0, 4)) {
          yield ev('task_created', taskId, { role: 'luban', execState: 'running' });
          yield ev('task_state', taskId, { status: 'error' });
          cooldownSnapshots.push(supervisor.progress().rateLimitCooldown);
        }
        yield ev('task_created', ids[4], { role: 'diting', execState: 'running' });
        yield ev('task_state', ids[4], { status: 'done' });
        for (const taskId of ids.slice(4)) {
          if (taskId === ids[4]) continue;
          yield ev('task_created', taskId, { role: 'luban', execState: 'running' });
          yield ev('task_state', taskId, { status: 'error' });
        }
        // 再凑齐第 3 个 auth 失败（ids[4] 之前的第 3 个在前面，这里再发第 3 个验证 done 后重置）
        yield ev('task_state', ids[0], { status: 'error' });
      })(),
      nudge: async (_binding, message) => { nudges.push(message); },
      currentRuntimeFreeze: () => ({ piVersion: '1.4.0', amagiContentHash: 'p'.repeat(64), agentDirConfigHash: 'c'.repeat(64), workflowRevision: 'f'.repeat(64) }),
      actorSnapshot: () => ({ acceptedDocumentCount: 0, openBlockingCount: 0, activeAssignments: 0 }),
      noteRateLimitCooldown: (cooldownState) => cooldownNotices.push(cooldownState),
    }, state, { idleGraceMs: 60_000 });
    await supervisor.run({ spec: state.spec, signal: new AbortController().signal, resumeMode: 'fresh' });

    for (const snap of cooldownSnapshots) {
      expect(snap).toEqual({ active: false, consecutiveFailures: 0, cooldownUntil: null, backoffMs: 0 });
    }
    expect(cooldownNotices).toHaveLength(0);
    expect(logs.some((line) => line.includes('限流冷却'))).toBe(false);
    expect(logs.some((line) => line.startsWith('warn:') && line.includes('鉴权/策略拒绝') && line.includes('gemini-4-hydrogen') && line.includes('blocked_by_antigravity_coding_filter'))).toBe(true);
    // 第一次连续 3 次通知 1 次（第 4 次不重发）；done 清零后再次连续 3 次再通知 1 次
    expect(logs.filter((line) => line.startsWith('error:') && line.includes('确定性拒绝'))).toHaveLength(2);
    expect(nudges).toHaveLength(2);
    expect(nudges[0]).toContain('401/403');
    expect(nudges[0]).toContain('build_issues_submit');
  });
});


