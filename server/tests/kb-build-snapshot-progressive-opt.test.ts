/**
 * kb-build-optimization-v2 W1 专项回归：
 * - P0.1b 最终发布源快照基线豁免：非工作集、未被本轮写入文档引用的沿用源在
 *   构建期被修改 → 不报 source_changed_during_build，新 release 沿用基准冻结
 *   内容；工作集源 / 本轮新写文档引用源被修改 → 仍严格阻断。
 * - P0.2a 阶段发布：多篇同时过审合并为 1 次晋升；整批校验失败时回退逐篇隔离；
 *   防抖窗口合并多次触发；最终发布前排空防抖定时器。
 * - P1.1b 标准门禁增量构建：未触及存量沿用文档的历史声明问题归入 warnings，
 *   strictGates=true 下仍阻断。
 * 模式：真实 AgentToolService / BuildActorStore / KbBuildService（临时目录，纯
 * Markdown fixture + 真实 raw_read 回执 + 默认 diting 审查回执；不依赖 SQLite
 * 与真实模型）。入口：executeLeaderPublishRequest（最终发布）、
 * publishProgressiveIfReady / scheduleProgressivePublish（阶段发布）。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { AgentToolService, type BuildRunState } from '../src/agent/agent-tool-service.js';
import { BuildActorStore, V2_CHILD_ALL_TOOLS } from '../src/kb/build-actors.js';
import { KbBuildService } from '../src/kb/kb-build-service.js';
import { BuildCheckpointStore } from '../src/kb/build-checkpoint.js';
import { RawSourceSnapshot, computeSourceHash } from '../src/kb/raw-source-snapshot.js';
import { StandardKbStore } from '../src/kb/standard-kb-store.js';
import { computeCandidateHash } from '../src/kb/orchestration-contracts.js';
import { computeSnapshotHash } from '../src/kb/build-orchestration.js';
import { contentResourceHash } from '../src/kb/evidence-locator.js';
import type { RawSourceSnapshotEntry } from '../src/types/agent-knowledge.js';
import type { DocumentRecord } from '../src/types/index.js';
import type { KnowledgeManifest } from '../src/kb/knowledge-schema.js';

const RULES_HASH = 'c'.repeat(64);
const SOURCE_IDS = ['a', 'b', 'c', 'd', 'x', 'y', 'z', 'p1', 'p2', 'p3'];
const tokenOf = (id: string) => `tok_${id}`;
const sh = (bytes: string | Buffer) => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

let dataRoot: string;
let kbRoot: string;
let outputRoot: string;
let toolService: AgentToolService;
let buildService: KbBuildService;
const updates: Record<string, Array<Record<string, unknown>>> = {};

interface Fixture {
  buildId: string;
  state: BuildRunState;
  store: BuildActorStore;
  token: string;
  entry: Record<string, unknown>;
  stagingRoot: string;
}

function docRecord(id: string): Record<string, unknown> {
  return {
    objToken: tokenOf(id), wikiNodeToken: null, objType: 'docx', title: `源${id}`,
    localMdPath: `${id}.md`, localRelPath: `${id}.md`,
    lastSyncedModifyTime: '2026-01-01T00:00:00Z', lastSyncedAt: '2026-01-01T00:00:00Z', status: 'synced',
  };
}

function entryOf(id: string): RawSourceSnapshotEntry {
  return { objToken: tokenOf(id), objType: 'docx', title: `源${id}`, relPath: `${id}.md`,
    contentHash: computeSourceHash(path.join(kbRoot, `${id}.md`), [], kbRoot), objEditTime: null };
}

function snapshotOf(ids: string[]): RawSourceSnapshot {
  return RawSourceSnapshot.fromEntries(ids.map(entryOf), { knowledgeBaseRoot: kbRoot, sheetCsvPaths: () => [] });
}

function makeBuild(input: {
  name: string; mode: 'full' | 'incremental'; baseReleaseId: string | null; ids: string[];
  workset: Array<[string, 'added' | 'changed']>; writtenPaths?: string[]; gatePolicy?: { strict: boolean; version: 1 };
  debounceMs?: number;
}): Fixture {
  const buildId = `b_${input.name}`;
  const stagingRoot = path.join(outputRoot, '.staging', buildId);
  fs.mkdirSync(path.join(stagingRoot, 'docs'), { recursive: true });
  const store = new BuildActorStore({ buildId, stagingRoot, generation: 1 });
  store.load();
  const state: BuildRunState = {
    knowledgeBaseRoot: kbRoot, snapshot: snapshotOf(input.ids), mode: input.mode,
    workset: new Map(input.workset.map(([id, kind]) => [tokenOf(id), kind])), stagingRoot, finishInfo: null, units: [],
    writtenPaths: new Set(input.writtenPaths ?? []), docMeta: new Map(),
    v2: { actorStore: store, generation: 1 }, v2WorkflowRulesHash: RULES_HASH,
    ...(input.gatePolicy ? { gatePolicy: input.gatePolicy } : {}),
  };
  const { token } = toolService.createRunContext({
    runKind: 'build', buildId, outputRoot, knowledgeBaseRoot: kbRoot,
    allowedToolsOverride: [...V2_CHILD_ALL_TOOLS], buildState: state,
    orchestration: { mode: 'pi-amagi', buildId, generation: 1, credential: 'child', actorStore: store },
  });
  const entry: Record<string, unknown> = {
    id: buildId, buildState: state, checkpointReady: false, baseReleaseId: input.baseReleaseId,
    requestedMode: input.mode, orchestrationMode: 'pi-amagi', rebuildSelected: false,
    leaderPipelineContext: {
      effectiveMode: input.mode, sourceSnapshotHash: computeSnapshotHash(state.snapshot.entries),
      baseReleaseId: input.baseReleaseId, model: null,
      updateKbBuild: (patch: Record<string, unknown>) => { (updates[buildId] ??= []).push(patch); },
    },
    leaderRun: { generation: 1, spec: { publicationPolicy: 'auto', workflowRevision: RULES_HASH },
      publishLock: null, publishRequest: null, material: {} },
    cancelRequested: false, timedOut: false, events: [], nextSeq: 1, unitProgress: new Map(),
    singleBatches: [], singleCompleted: 0,
  };
  if (input.debounceMs !== undefined) (buildService as unknown as { progressiveDebounceMs: number }).progressiveDebounceMs = input.debounceMs;
  (buildService as unknown as { active: Map<string, unknown> }).active.set(buildId, entry);
  return { buildId, state, store, token, entry, stagingRoot };
}

/** 写一篇带对象声明 + 真实 raw_read 回执证据的草稿，并由独立 diting 审查 pass。 */
async function writeReviewedDoc(fixture: Fixture, input: {
  docPath: string; source: string; heading: string; text: string; tag: string; markdown?: string;
}): Promise<void> {
  const writer = `task-w-${input.tag}`;
  const reviewer = `task-r-${input.tag}`;
  const sourceId = tokenOf(input.source);
  fixture.store.registerTaskCreation({ nativeTaskId: writer, requestedRole: 'luban' });
  fixture.store.assignOutputs({ ownerTaskId: writer, targets: [input.docPath] });
  const read = await toolService.executeTool(fixture.token, 'raw_read', { objToken: sourceId },
    { toolCallId: `read-${input.tag}`, amagiTaskId: writer, amagiAgent: 'luban' });
  const receiptId = (read.details as Record<string, unknown>).readReceiptId as string;
  await toolService.executeTool(fixture.token, 'kb_write_doc', {
    path: input.docPath, title: input.heading, sources: [sourceId], summary: input.heading,
    operationId: `op-write-${input.tag}`,
    markdown: input.markdown ?? `## ${input.heading}\n\n${input.text}`,
    objects: [{
      clientKey: `obj_${input.tag}`, type: 'rule', title: input.heading, familyKey: `fam_${input.tag}`,
      variantKey: 'default', scopeKey: input.tag, scopeText: input.tag.toUpperCase(), headingPath: [input.heading],
      claims: [{ claimKey: `claim_${input.tag}`, riskCategory: 'normal' }],
    }],
    evidenceClaims: [{
      clientKey: `ev_${input.tag}`, objectKey: `obj_${input.tag}`, claimKey: `claim_${input.tag}`,
      sourceRef: { sourceId, resourceId: sourceId },
      selector: { kind: 'text_span', lineStart: 2, lineEnd: 2, colStart: 1, colEnd: 0 },
      role: 'supports', nature: 'direct', readReceiptId: receiptId,
    }],
  }, { amagiTaskId: writer, amagiAgent: 'luban' });
  fixture.store.registerTaskCreation({ nativeTaskId: reviewer, requestedRole: 'diting' });
  await toolService.executeTool(fixture.token, 'kb_submit_review', {
    operationId: `op-review-${input.tag}`, coverage: { sourceRefs: [sourceId] },
    checkedDimensions: ['事实与数值'], issues: [], uncheckedScope: [], conclusion: 'pass',
  }, { amagiTaskId: reviewer, amagiAgent: 'diting' });
  (fixture.state.writtenPaths ??= new Set<string>()).add(input.docPath);
}

/** 与真实增量构建同款：把基准 release 的 docs/ 复制进 staging 并写 .docid-map.json。 */
function carryBaseline(fixture: Fixture, baseReleaseId: string): void {
  const store = new StandardKbStore(outputRoot);
  const manifest = store.readManifest(baseReleaseId)!;
  const baseDocs = path.join(outputRoot, 'releases', baseReleaseId, 'docs');
  const docIdMap: Record<string, string> = {};
  for (const doc of manifest.docs) {
    const dest = path.join(fixture.stagingRoot, 'docs', doc.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(baseDocs, doc.path), dest);
    docIdMap[doc.path] = doc.docId;
  }
  fs.writeFileSync(path.join(fixture.stagingRoot, '.docid-map.json'), JSON.stringify(docIdMap, null, 2));
}

/** 与真实增量构建同款：从基准 knowledge.json 装载对象/证据/关系到 staging 草稿。 */
function seedBaseline(fixture: Fixture, baseReleaseId: string): KnowledgeManifest {
  const store = new StandardKbStore(outputRoot);
  const manifest = store.readManifest(baseReleaseId)!;
  const knowledge = JSON.parse(fs.readFileSync(path.join(outputRoot, 'releases', baseReleaseId, 'knowledge.json'), 'utf8')) as KnowledgeManifest;
  (buildService as unknown as { seedBaselineKnowledge: (...args: unknown[]) => number }).seedBaselineKnowledge(
    fixture.buildId, fixture.stagingRoot, knowledge, fixture.state.snapshot, kbRoot,
    path.join(outputRoot, 'releases', baseReleaseId), manifest.evidence?.hash ?? null);
  return knowledge;
}

function currentCandidateHash(fixture: Fixture): string {
  const documents: Array<{ path: string; contentHash: string }> = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const child = path.join(dir, name);
      if (fs.statSync(child).isDirectory()) walk(child, `${prefix}${name}/`);
      else if (name.endsWith('.md')) documents.push({ path: `${prefix}${name}`, contentHash: contentResourceHash(fs.readFileSync(child, 'utf8')) });
    }
  };
  walk(path.join(fixture.stagingRoot, 'docs'), '');
  return computeCandidateHash({ documents });
}

async function publishFinal(fixture: Fixture, summary = '发布'): Promise<{ accepted: boolean; result: Record<string, unknown> }> {
  return (buildService as unknown as { executeLeaderPublishRequest: (req: unknown) => Promise<{ accepted: boolean; result: Record<string, unknown> }> })
    .executeLeaderPublishRequest({ buildId: fixture.buildId, generation: 1, candidateHash: currentCandidateHash(fixture),
      requestedRevision: null, summary, authorityLease: { validate: () => {} } });
}

const readCurrent = (): string | null => new StandardKbStore(outputRoot).readCurrent()?.releaseId ?? null;
const releaseDir = (releaseId: string) => path.join(outputRoot, 'releases', releaseId);
const readSourceContents = (releaseId: string): Record<string, string> =>
  JSON.parse(fs.readFileSync(path.join(releaseDir(releaseId), 'source-contents.json'), 'utf8'));
const logEvents = (fixture: Fixture, level?: string) => (fixture.entry.events as Array<{ event: string; data: Record<string, unknown> }>)
  .filter((item) => item.event === 'build_log' && (level === undefined || item.data.level === level))
  .map((item) => String(item.data.message));
const publishedEvents = (fixture: Fixture) => (fixture.entry.events as Array<{ event: string; data: Record<string, unknown> }>)
  .filter((item) => item.event === 'build_progressive_published').map((item) => item.data.paths as string[]);

beforeAll(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-snap-data-'));
  kbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-snap-kb-'));
  outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-snap-out-'));
  for (const id of SOURCE_IDS) fs.writeFileSync(path.join(kbRoot, `${id}.md`), `${id} 规则\n${id} 采用回合制；先手由速度决定。\n`, 'utf-8');
  const documents = SOURCE_IDS.map(docRecord) as unknown as DocumentRecord[];
  toolService = new AgentToolService({ dataRoot, documentsProvider: () => documents });
  buildService = new KbBuildService({
    dataRoot, documentsProvider: () => documents, sheetCsvPaths: () => [],
    configProvider: () => ({ standardKb: { outputRoot, retainReleases: 20 }, knowledgeBaseRoot: kbRoot }) as never,
    progressiveDebounceMs: 0,
  } as never);
});

afterAll(() => {
  for (const dir of [dataRoot, kbRoot, outputRoot]) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// P0.1b 最终发布源快照基线豁免
// ---------------------------------------------------------------------------

describe('P0.1b 最终发布：源快照完整性校验对齐阶段发布的不可变基准语义', () => {
  let base: string;

  it('基准：full 构建发布 R1（文档 a/b 分别引用源 a/b）', async () => {
    const fixture = makeBuild({ name: 'p01b_base', mode: 'full', baseReleaseId: null, ids: ['a', 'b'],
      workset: [['a', 'added'], ['b', 'added']] });
    await writeReviewedDoc(fixture, { docPath: 'a.md', source: 'a', heading: '规则A', text: 'A 采用回合制。', tag: 'a' });
    await writeReviewedDoc(fixture, { docPath: 'b.md', source: 'b', heading: '规则B', text: 'B 采用回合制。', tag: 'b' });
    const result = await publishFinal(fixture);
    expect(result.accepted, JSON.stringify(result.result)).toBe(true);
    base = result.result.releaseId as string;
    expect(readCurrent()).toBe(base);
  });

  it('非工作集、未被本轮写入文档引用的沿用源在构建期被修改 → 不阻断，release 沿用基准冻结内容', async () => {
    const frozenA = entryOf('a').contentHash;
    const fixture = makeBuild({ name: 'p01b_exempt', mode: 'incremental', baseReleaseId: base, ids: ['a', 'b', 'c'],
      workset: [['c', 'added']], writtenPaths: ['c.md'] });
    carryBaseline(fixture, base);
    seedBaseline(fixture, base);
    await writeReviewedDoc(fixture, { docPath: 'c.md', source: 'c', heading: '规则C', text: 'C 采用回合制。', tag: 'c' });
    // 无关沿用源 a 在构建期间被外部改写（不在工作集、未被 c.md 引用）
    fs.writeFileSync(path.join(kbRoot, 'a.md'), 'a 规则（已被外部修改）\na 的内容变了。\n', 'utf-8');
    const result = await publishFinal(fixture, '增量发布');
    expect(result.accepted, JSON.stringify(result.result)).toBe(true);
    const releaseId = result.result.releaseId as string;
    expect(readCurrent()).toBe(releaseId);
    const baseContents = readSourceContents(base);
    const nextContents = readSourceContents(releaseId);
    // 豁免源：新 release 的 sourceContents 与基准字节一致（冻结哈希 == 基准哈希）
    expect(nextContents[tokenOf('a')]).toBe(baseContents[tokenOf('a')]);
    const manifest = new StandardKbStore(outputRoot).readManifest(releaseId)!;
    expect(manifest.sourceSnapshot.find((entry) => entry.objToken === tokenOf('a'))?.contentHash).toBe(frozenA);
    expect(manifest.docs.map((doc) => doc.path).sort()).toEqual(['a.md', 'b.md', 'c.md']);
    // 本轮源照常读当前磁盘内容
    expect(nextContents[tokenOf('c')]).toContain('c 采用回合制');
    // 留下 warn 构建日志说明豁免
    expect(logEvents(fixture, 'warn').some((message) => message.includes('沿用源在磁盘被修改') && message.includes('不可变快照'))).toBe(true);
    // 还原源 a，避免影响后续用例
    fs.writeFileSync(path.join(kbRoot, 'a.md'), 'a 规则\na 采用回合制；先手由速度决定。\n', 'utf-8');
  });

  it('工作集内源在构建期被修改 → 仍严格阻断 source_changed_during_build', async () => {
    const fixture = makeBuild({ name: 'p01b_workset', mode: 'incremental', baseReleaseId: base, ids: ['a', 'b', 'c', 'd'],
      workset: [['d', 'added']], writtenPaths: ['d.md'] });
    carryBaseline(fixture, base);
    await writeReviewedDoc(fixture, { docPath: 'd.md', source: 'd', heading: '规则D', text: 'D 采用回合制。', tag: 'd' });
    fs.writeFileSync(path.join(kbRoot, 'd.md'), 'd 规则（构建期被改）\n', 'utf-8');
    const before = readCurrent();
    try {
      const result = await publishFinal(fixture);
      expect(result.accepted).toBe(false);
      expect(result.result.reason).toBe('source_changed_during_build');
      expect(readCurrent()).toBe(before);
    } finally {
      fs.writeFileSync(path.join(kbRoot, 'd.md'), 'd 规则\nd 采用回合制；先手由速度决定。\n', 'utf-8');
    }
  });

  it('本轮新写文档引用的源（即使不在工作集）在构建期被修改 → 仍严格阻断', async () => {
    const fixture = makeBuild({ name: 'p01b_ref', mode: 'incremental', baseReleaseId: base, ids: ['a', 'b'],
      workset: [], writtenPaths: ['b2.md'] });
    carryBaseline(fixture, base);
    await writeReviewedDoc(fixture, { docPath: 'b2.md', source: 'b', heading: '规则B补遗', text: 'B 的补充说明。', tag: 'b2' });
    fs.writeFileSync(path.join(kbRoot, 'b.md'), 'b 规则（构建期被改）\n', 'utf-8');
    const before = readCurrent();
    try {
      const result = await publishFinal(fixture);
      expect(result.accepted).toBe(false);
      expect(result.result.reason).toBe('source_changed_during_build');
      expect(readCurrent()).toBe(before);
    } finally {
      fs.writeFileSync(path.join(kbRoot, 'b.md'), 'b 规则\nb 采用回合制；先手由速度决定。\n', 'utf-8');
    }
  });
});

// ---------------------------------------------------------------------------
// P0.2a 阶段发布防抖攒批与多篇合并单次晋升
// ---------------------------------------------------------------------------

/** 以当前 CURRENT 为基准搭一个「基准文档已沿用 + 新文档已过审」的阶段发布 fixture。 */
async function progressiveFixture(name: string, newDocs: string[], options: { debounceMs?: number; markdown?: Record<string, string> } = {}) {
  const base = readCurrent()!;
  const baseIds = new StandardKbStore(outputRoot).readManifest(base)!.sourceSnapshot.map((entry) => entry.objToken.slice(4));
  const fixture = makeBuild({ name, mode: 'incremental', baseReleaseId: base, ids: [...baseIds, ...newDocs],
    workset: newDocs.map((id) => [id, 'added' as const]), ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}) });
  carryBaseline(fixture, base);
  seedBaseline(fixture, base);
  for (const id of newDocs) {
    await writeReviewedDoc(fixture, { docPath: `${id}.md`, source: id, heading: `规则${id}`, text: `${id} 采用回合制。`, tag: id,
      ...(options.markdown?.[id] ? { markdown: options.markdown[id] } : {}) });
  }
  return { fixture, base };
}

const internals = () => buildService as unknown as {
  publishProgressiveIfReady: (buildId: string, onlyPath?: string) => Promise<boolean>;
  scheduleProgressivePublish: (buildId: string) => void;
  progressiveJobs: Map<string, Promise<void>>;
  progressiveTimers: Map<string, ReturnType<typeof setTimeout>>;
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const countReleases = () => fs.readdirSync(path.join(outputRoot, 'releases')).length;

describe('P0.2a 阶段发布：多篇合并单次晋升、逐篇隔离回退与防抖攒批', () => {
  it('三篇同时过审 → 合并为 1 次阶段发布（1 个新 release，而非 N 次全库复制校验）', async () => {
    const { fixture, base } = await progressiveFixture('p02a_merge', ['p1', 'p2', 'p3']);
    const before = countReleases();
    expect(await internals().publishProgressiveIfReady(fixture.buildId)).toBe(true);
    const events = publishedEvents(fixture);
    expect(events).toHaveLength(1);
    expect(new Set(events[0])).toEqual(new Set(['p1.md', 'p2.md', 'p3.md']));
    expect(countReleases()).toBe(before + 1);
    expect(readCurrent()).not.toBe(base);
    const manifest = new StandardKbStore(outputRoot).readManifest(readCurrent()!)!;
    expect(manifest.publicationStage).toBe('progressive');
    expect(new Set(manifest.promotedPaths ?? [])).toEqual(new Set(['p1.md', 'p2.md', 'p3.md']));
    expect(logEvents(fixture).some((message) => message.includes('阶段发布完成：3 篇文档'))).toBe(true);
  });

  it('整批中 1 篇校验不通过 → 回退逐篇隔离：健康篇仍各自阶段发布，阻塞篇记 progressiveBlocked', async () => {
    const { fixture, base } = await progressiveFixture('p02a_fallback', ['p1', 'p2', 'p3'], {
      markdown: { p2: '## 规则p2\n\np2 采用回合制。详见[缺失文档](missing-doc.md)。\n' },
    });
    const before = countReleases();
    expect(await internals().publishProgressiveIfReady(fixture.buildId)).toBe(true);
    const events = publishedEvents(fixture);
    expect(events).toHaveLength(2);
    expect(new Set(events.flat())).toEqual(new Set(['p1.md', 'p3.md']));
    expect(countReleases()).toBe(before + 2);
    expect(readCurrent()).not.toBe(base);
    expect(fixture.state.progressiveBlocked?.has('p2.md')).toBe(true);
    expect(fixture.state.progressiveBlocked?.has('p1.md')).toBe(false);
    expect(logEvents(fixture, 'warn').some((message) => message.includes('阶段发布暂缓（p2.md）'))).toBe(true);
    // 阻塞篇未被任何一次阶段发布晋升（promotedPaths 仅含健康篇）
    expect(new Set(new StandardKbStore(outputRoot).readManifest(readCurrent()!)!.promotedPaths ?? [])).toEqual(new Set(['p1.md', 'p3.md']));
  });

  it('防抖窗口内多次触发只启动 1 次评估；窗口后合并发布且定时器排空', async () => {
    const { fixture } = await progressiveFixture('p02a_debounce', ['p1', 'p2'], { debounceMs: 40 });
    const service = internals();
    service.scheduleProgressivePublish(fixture.buildId);
    service.scheduleProgressivePublish(fixture.buildId);
    service.scheduleProgressivePublish(fixture.buildId);
    expect(service.progressiveTimers.size).toBe(1);
    expect(service.progressiveJobs.size).toBe(0);
    await sleep(10);
    expect(service.progressiveJobs.size).toBe(0);
    await sleep(60);
    await service.progressiveJobs.get(fixture.buildId);
    expect(service.progressiveTimers.size).toBe(0);
    expect(service.progressiveJobs.has(fixture.buildId)).toBe(false);
    const events = publishedEvents(fixture);
    expect(events).toHaveLength(1);
    expect(new Set(events[0])).toEqual(new Set(['p1.md', 'p2.md']));
  });

  it('最终发布前排空挂起的防抖定时器：阶段发布不再触发，直接由最终发布提交', async () => {
    const { fixture } = await progressiveFixture('p02a_finalize', ['p1'], { debounceMs: 40 });
    const service = internals();
    service.scheduleProgressivePublish(fixture.buildId);
    expect(service.progressiveTimers.has(fixture.buildId)).toBe(true);
    const result = await publishFinal(fixture);
    expect(result.accepted, JSON.stringify(result.result)).toBe(true);
    expect(service.progressiveTimers.size).toBe(0);
    await sleep(60);
    expect(publishedEvents(fixture)).toHaveLength(0);
    expect(readCurrent()).toBe(result.result.releaseId);
    expect(new StandardKbStore(outputRoot).readManifest(readCurrent()!)!.docs.some((doc) => doc.path === 'p1.md')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P1.1b 标准门禁增量构建：未触及存量文档的历史声明债务隔离
// ---------------------------------------------------------------------------

/** 在基准 release 的 knowledge.json 注入一条端点早已不存在的历史关系（模拟旧版规则下发布的遗留声明）。 */
function injectLegacyDanglingRelation(releaseId: string): void {
  const dir = releaseDir(releaseId);
  const knowledge = JSON.parse(fs.readFileSync(path.join(dir, 'knowledge.json'), 'utf8')) as KnowledgeManifest;
  const owner = knowledge.objects.find((object) => !object.tombstone && object.canonical)!;
  knowledge.relations.push({
    edgeId: 'rel_legacy_dangling', fromObjectId: owner.objectId, toObjectId: 'ko_removed_long_ago',
    type: 'depends_on', scopeKey: owner.scopeKey, evidenceIds: [],
  });
  const bytes = `${JSON.stringify(knowledge, null, 2)}\n`;
  fs.writeFileSync(path.join(dir, 'knowledge.json'), bytes);
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { organization: { hash: string } };
  manifest.organization.hash = sh(bytes);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

describe('P1.1b 标准门禁增量构建：未触及存量文档的历史声明债务隔离', () => {
  it('沿用文档中的历史悬空关系在 strict=false 下不阻断本轮发布，归入 report warnings', async () => {
    const base = readCurrent()!;
    injectLegacyDanglingRelation(base);
    const baseIds = new StandardKbStore(outputRoot).readManifest(base)!.sourceSnapshot.map((entry) => entry.objToken.slice(4));
    const fixture = makeBuild({ name: 'p11b_standard', mode: 'incremental', baseReleaseId: base, ids: [...baseIds, 'd'],
      workset: [['d', 'added']], writtenPaths: ['d.md'], gatePolicy: { strict: false, version: 1 } });
    carryBaseline(fixture, base);
    seedBaseline(fixture, base);
    await writeReviewedDoc(fixture, { docPath: 'd.md', source: 'd', heading: '规则D', text: 'D 采用回合制。', tag: 'd' });
    const result = await publishFinal(fixture, '标准门禁增量');
    expect(result.accepted, JSON.stringify(result.result)).toBe(true);
    expect(readCurrent()).toBe(result.result.releaseId);
    const report = JSON.parse(fs.readFileSync(path.join(outputRoot, '.builds', fixture.buildId, 'report.json'), 'utf8')) as {
      issues: Array<{ code: string; severity: string; demotedFrom?: string; rule?: string }>;
    };
    expect(report.issues.some((issue) => issue.code === 'kb_relation_invalid' && issue.demotedFrom === 'blocking' && issue.severity === 'warning')).toBe(true);
    expect(report.issues.some((issue) => issue.severity === 'blocking')).toBe(false);
    expect(logEvents(fixture, 'warn').some((message) => message.includes('历史声明问题') && message.includes('不阻断本轮发布'))).toBe(true);
  });

  it('strictGates=true 下同一历史问题仍阻断 kb_publish_blocked（CURRENT 不动）', async () => {
    const base = readCurrent()!;
    const baseIds = new StandardKbStore(outputRoot).readManifest(base)!.sourceSnapshot.map((entry) => entry.objToken.slice(4));
    const fixture = makeBuild({ name: 'p11b_strict', mode: 'incremental', baseReleaseId: base, ids: [...baseIds, 'x'],
      workset: [['x', 'added']], writtenPaths: ['x.md'], gatePolicy: { strict: true, version: 1 } });
    carryBaseline(fixture, base);
    seedBaseline(fixture, base);
    await writeReviewedDoc(fixture, { docPath: 'x.md', source: 'x', heading: '规则X', text: 'X 采用回合制。', tag: 'x' });
    const result = await publishFinal(fixture, '严格门禁增量');
    expect(result.accepted).toBe(false);
    expect(result.result.reason).toBe('kb_publish_blocked');
    expect(String(result.result.message)).toContain('kb_relation_invalid');
    expect(readCurrent()).toBe(base);
  });
});

// ---------------------------------------------------------------------------
// F02（W5）：confirm 模式 releaseConfirm 脱离内存后的门禁一致性
// ---------------------------------------------------------------------------

const buildInternals = () => buildService as unknown as { active: Map<string, unknown> };

/** confirm（manual）模式增量 fixture：以当前 CURRENT 为基准，新写 p1（工作集），其余文档沿用。 */
async function confirmFixture(name: string, gatePolicy: { strict: boolean; version: 1 }): Promise<Fixture> {
  const base = readCurrent()!;
  const baseIds = new StandardKbStore(outputRoot).readManifest(base)!.sourceSnapshot.map((entry) => entry.objToken.slice(4));
  const fixture = makeBuild({ name, mode: 'incremental', baseReleaseId: base, ids: [...baseIds, 'p1'],
    workset: [['p1', 'added']], writtenPaths: ['p1.md'], gatePolicy });
  (fixture.entry.leaderRun as { spec: { publicationPolicy: string } }).spec.publicationPolicy = 'manual';
  carryBaseline(fixture, base);
  seedBaseline(fixture, base);
  await writeReviewedDoc(fixture, { docPath: 'p1.md', source: 'p1', heading: '规则P1', text: 'P1 采用回合制。', tag: 'p1' });
  return fixture;
}

/** 检查点落盘（与 persistCheckpoint 同形；releaseConfirm 真实入口从 BuildCheckpointStore 读取）。 */
function persistConfirmCheckpoint(fixture: Fixture): void {
  const checkpoint = {
    schemaVersion: 1, buildId: fixture.buildId,
    knowledgeBaseRoot: kbRoot, gatePolicy: fixture.state.gatePolicy,
    baseReleaseId: fixture.entry.baseReleaseId as string, requestedMode: 'incremental', mode: 'incremental',
    snapshot: fixture.state.snapshot.entries, workset: [...fixture.state.workset], docMeta: [...(fixture.state.docMeta ?? [])],
    writtenPaths: [...(fixture.state.writtenPaths ?? [])], preservedDocs: [], requiredRewrites: [], baseDocPaths: [],
    finishInfo: { summary: 's', skipped: [] }, imageDescriptions: [], units: [], unitDone: [], claims: [],
    singleBatches: [], singleCompleted: 0, unitProgress: [], workerCount: 1, wordBudget: 0,
    progress: { stage: 'publishing', batchesDone: 0, batchesTotal: 1, docsWritten: 1, docsDeleted: 0 } as never, updatedAt: new Date().toISOString(),
    leaderRun: {
      schemaVersion: 2, orchestrationMode: 'pi-amagi', generation: 1,
      spec: { buildId: fixture.buildId, workflowRevision: RULES_HASH },
      material: { mode: 'incremental', sourceSnapshotHash: computeSnapshotHash(fixture.state.snapshot.entries), baseReleaseId: fixture.entry.baseReleaseId },
      eventCursor: {}, actors: [], binding: null, actorPayload: null, updatedAt: new Date().toISOString(),
    },
  };
  new BuildCheckpointStore(outputRoot).save(checkpoint as never, fixture.stagingRoot);
}

/** 带状态 mock DB（releaseConfirm 真实入口所需最小形状）。 */
function stateStore(): { store: { getKbBuild: () => Record<string, unknown>; updateKbBuild: (id: string, patch: Record<string, unknown>) => void }; status: () => string } {
  let status = 'awaiting_release';
  return {
    store: {
      getKbBuild: () => ({ status, model: 'm', id: 'row' }),
      updateKbBuild: (_id: string, patch: Record<string, unknown>) => { if (patch.status) status = String(patch.status); },
    },
    status: () => status,
  };
}

/** 模拟 60s 后 / 跨进程重启：内存 entry 清空 + 新 service 实例（无内存）。 */
function coldService(): KbBuildService {
  return new KbBuildService({
    dataRoot, documentsProvider: () => SOURCE_IDS.map(docRecord) as unknown as DocumentRecord[], sheetCsvPaths: () => [],
    configProvider: () => ({ standardKb: { outputRoot }, knowledgeBaseRoot: kbRoot }) as never,
  } as never);
}

describe('F02 confirm 模式：releaseConfirm 脱离内存（60s 清理 / 跨进程重启）后与 Leader 预检同一门禁', () => {
  it('非工作集沿用源外部改动 + 未触及沿用文档历史声明债务：预检通过进入待确认态，清空内存后 releaseConfirm 仍原子发布成功', async () => {
    const base = readCurrent()!;
    injectLegacyDanglingRelation(base);
    const fixture = await confirmFixture('f02_confirm', { strict: false, version: 1 });
    const baseIds = new StandardKbStore(outputRoot).readManifest(base)!.sourceSnapshot.map((entry) => entry.objToken.slice(4));
    // ① 非工作集、未被 p1.md 引用的沿用源在等待确认期间被外部改写
    const carried = baseIds[0]!;
    fs.writeFileSync(path.join(kbRoot, `${carried}.md`), `${carried} 规则（等待确认期间被外部修改）\n`, 'utf-8');
    try {
      // Leader 预检（manual）：与 releaseConfirm 同一门禁 → 通过并停在 awaiting_release，candidate.json 落盘
      const precheck = await publishFinal(fixture, '确认预检');
      expect(precheck.accepted, JSON.stringify(precheck.result)).toBe(true);
      expect(precheck.result.status).toBe('awaiting_release');
      expect(fs.existsSync(path.join(fixture.stagingRoot, 'candidate.json'))).toBe(true);
      // 检查点落盘后模拟 cleanupAfterPipeline 的 60s 清理 / 跨进程重启
      persistConfirmCheckpoint(fixture);
      buildInternals().active.delete(fixture.buildId);
      expect(buildInternals().active.has(fixture.buildId)).toBe(false);
      const db = stateStore();
      await coldService().releaseConfirm(db.store, fixture.buildId);
      expect(db.status()).toBe('published');
      const current = readCurrent()!;
      expect(current).not.toBe(base);
      expect(new StandardKbStore(outputRoot).readManifest(current)!.buildId).toBe(fixture.buildId);
      // ① 豁免源：新 release 的 sourceContents 与基准冻结字节一致（与预检同一豁免判定）
      expect(readSourceContents(current)[tokenOf(carried)]).toBe(readSourceContents(base)[tokenOf(carried)]);
      // ② 历史悬空关系：降级为 warning 写入 report，不阻断确认发布
      const report = JSON.parse(fs.readFileSync(path.join(outputRoot, '.builds', fixture.buildId, 'report.json'), 'utf8')) as {
        issues: Array<{ code: string; severity: string; demotedFrom?: string }>;
      };
      expect(report.issues.some((issue) => issue.code === 'kb_relation_invalid' && issue.demotedFrom === 'blocking' && issue.severity === 'warning')).toBe(true);
      expect(report.issues.some((issue) => issue.severity === 'blocking')).toBe(false);
    } finally {
      fs.writeFileSync(path.join(kbRoot, `${carried}.md`), `${carried} 规则\n${carried} 采用回合制；先手由速度决定。\n`, 'utf-8');
    }
  });

  it('工作集源在等待确认期间被外部改写 → 清空内存后 releaseConfirm 仍严格拒绝 source_changed_during_build（CURRENT 不动）', async () => {
    const fixture = await confirmFixture('f02_confirm_workset', { strict: false, version: 1 });
    const precheck = await publishFinal(fixture, '确认预检');
    expect(precheck.accepted, JSON.stringify(precheck.result)).toBe(true);
    expect(precheck.result.status).toBe('awaiting_release');
    persistConfirmCheckpoint(fixture);
    buildInternals().active.delete(fixture.buildId);
    fs.writeFileSync(path.join(kbRoot, 'p1.md'), 'p1 规则（等待确认期间被改）\n', 'utf-8');
    const before = readCurrent();
    try {
      const db = stateStore();
      await expect(coldService().releaseConfirm(db.store, fixture.buildId)).rejects.toMatchObject({ code: 'source_changed_during_build' });
      expect(readCurrent()).toBe(before);
      expect(db.status()).toBe('awaiting_release');
    } finally {
      fs.writeFileSync(path.join(kbRoot, 'p1.md'), 'p1 规则\np1 采用回合制；先手由速度决定。\n', 'utf-8');
    }
  });
});
