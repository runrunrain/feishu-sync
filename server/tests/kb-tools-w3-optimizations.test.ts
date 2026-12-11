/**
 * kb-tools-w3-optimizations.test.ts — kb-build-optimization-v2 W3（工具侧减负）
 *
 * P0.2b staging 草稿指纹缓存（lstat 身份命中复用、稳定期、写后失效）
 *       + 只读探测源验证 TTL 缓存（build_manifest 走 probe；读正文不经过）
 * P1.1a kb_edit_doc.retireObjects / pruneMissingSources（失效来源对象清退、
 *       悬空断言/证据/入边/覆盖映射清理、来源同步剔除）
 * P1.2  kb_edit_doc 纯声明模式（patches 省略/空数组）+ coverageUpdates.itemIds
 *       批量展开（kb_write_doc / kb_edit_doc，itemId XOR itemIds）
 * P1.3  build_issues_list path 别名；raw_csv_find 多附件列可用 resourceId；
 *       kb_evidence_unresolved 附已登记回执与行区间；build_handoff_submit
 *       acknowledgeUnchangedIssues（未触碰阻断问题拦截）
 * P2.2/P2.3 draft_read lineStart/lineEnd 行窗口 + includeBaselineDiff
 *
 * 模式：临时目录 + 手工快照（同 build-runtime-tools.test.ts），不依赖 SQLite。
 */

import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Ajv from 'ajv';
import { AgentToolService, type BuildRunState, ToolError } from '../src/agent/agent-tool-service.js';
import { RawSourceSnapshot, computeSourceHash } from '../src/kb/raw-source-snapshot.js';
import { BuildActorStore, V2_CHILD_ALL_TOOLS } from '../src/kb/build-actors.js';
import {
  BUILD_HANDOFF_SUBMIT_SPEC,
  BUILD_ISSUES_LIST_SPEC,
  DRAFT_READ_SPEC,
  KB_EDIT_DOC_SPEC,
  KB_WRITE_DOC_SPEC,
  V2_LEADER_TOOLS,
} from '../src/agent/tool-specs.js';
import {
  collectStagingDraftFingerprints,
  invalidateStagingDocFingerprint,
  probeVerifiedSource,
  clearSourceProbeCache,
  readStagingDocFingerprint,
  SOURCE_PROBE_TTL_MS,
  STAGING_FINGERPRINT_SETTLE_MS,
} from '../src/kb/publish-readiness.js';
import { contentResourceHash } from '../src/kb/evidence-locator.js';
import { currentPathCandidateBinding } from '../src/kb/review-authority.js';
import type { RawSourceSnapshotEntry } from '../src/types/agent-knowledge.js';

let dataRoot: string;
let kbRoot: string;
let outputRoot: string;
let service: AgentToolService;

const writeRaw = (rel: string, content: string): string => {
  const target = path.join(kbRoot, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
};

const RAW_A = '# 源A\n\n第一段内容，包含稳定锚点文本。\n\n## 甲节\n\n甲节内容行1\n甲节内容行2\n';
const RAW_B = '# 源B\n\nB 文档内容\n';
const RAW_OLD = '# 旧源\n\n旧规则一\n旧规则二\n';
const CSV1 = '甲表.csv';
const CSV2 = '乙表.csv';
const CSV1_CONTENT = '列,值\n1,一\n2,二\n';
const CSV2_CONTENT = 'k,v\na,1\nb,2\n';

function entry(objToken: string, relPath: string, csvPaths: string[] = []): RawSourceSnapshotEntry {
  return {
    objToken,
    objType: csvPaths.length > 0 ? 'sheet' : 'docx',
    title: relPath,
    relPath,
    contentHash: computeSourceHash(path.join(kbRoot, relPath), csvPaths, kbRoot),
    objEditTime: null,
  };
}

let CSV_PATHS: string[] = [];

function makeSnapshot(tokens: string[]): RawSourceSnapshot {
  const all = [
    entry('tokA', 'src-a.md'), entry('tokB', 'src-b.md'), entry('tokOLD', 'src-old.md'),
    entry('tokSHEET', 'sheet-two.md', CSV_PATHS),
  ];
  return RawSourceSnapshot.fromEntries(all.filter((item) => tokens.includes(item.objToken)), {
    knowledgeBaseRoot: kbRoot,
    sheetCsvPaths: (token) => (token === 'tokSHEET' ? CSV_PATHS : []),
  });
}

function makeBuildState(stagingName: string, store?: BuildActorStore, tokens = ['tokA', 'tokB']): BuildRunState {
  const stagingRoot = path.join(dataRoot, 'staging', stagingName);
  fs.mkdirSync(path.join(stagingRoot, 'docs'), { recursive: true });
  return {
    knowledgeBaseRoot: kbRoot,
    snapshot: makeSnapshot(tokens),
    mode: 'incremental',
    workset: new Map(tokens.map((token) => [token, 'added'] as const)),
    stagingRoot,
    finishInfo: null,
    docMeta: new Map(),
    ...(store ? { v2: { actorStore: store, generation: store.activeGeneration } } : {}),
  };
}

function plainToken(state: BuildRunState, outRoot = outputRoot): string {
  return service.createRunContext({ runKind: 'build', buildId: 'w3-plain', outputRoot: outRoot, knowledgeBaseRoot: kbRoot, buildState: state }).token;
}

interface V2Setup { leader: { token: string }; child: { token: string }; store: BuildActorStore; state: BuildRunState }

function makeV2(stagingName: string, options: { outRoot?: string; tokens?: string[] } = {}): V2Setup {
  const stagingRoot = path.join(dataRoot, 'staging', stagingName);
  const outRoot = options.outRoot ?? outputRoot;
  const store = new BuildActorStore({ buildId: stagingName, stagingRoot, generation: 1 });
  const state = makeBuildState(stagingName, store, options.tokens);
  const base = { runKind: 'build' as const, buildId: stagingName, outputRoot: outRoot, knowledgeBaseRoot: kbRoot, buildState: state };
  const leader = service.createRunContext({
    ...base, allowedToolsOverride: [...V2_LEADER_TOOLS],
    orchestration: { mode: 'pi-amagi', buildId: stagingName, generation: 1, credential: 'leader', actorStore: store },
  });
  const child = service.createRunContext({
    ...base, allowedToolsOverride: V2_CHILD_ALL_TOOLS,
    orchestration: { mode: 'pi-amagi', buildId: stagingName, generation: 1, credential: 'child', actorStore: store },
  });
  store.registerTaskCreation({ nativeTaskId: 'w1', requestedRole: 'luban' });
  return { leader: { token: leader.token }, child: { token: child.token }, store, state };
}

const meta = (taskId: string, agent: string) => ({ amagiTaskId: taskId, amagiAgent: agent });
const call = (token: string, tool: string, args: Record<string, unknown>, m?: { amagiTaskId?: string; amagiAgent?: string }) =>
  service.executeTool(token, tool, args, m);

const expectToolError = async (fn: () => unknown, code: string, pattern?: RegExp): Promise<string> => {
  try {
    await fn();
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    expect(error.code).toBe(code);
    if (pattern) expect(error.message).toMatch(pattern);
    return error.message;
  }
  throw new Error(`期望 ToolError(${code})，但未抛出`);
};

const readDraft = (state: BuildRunState): Record<string, any> =>
  JSON.parse(fs.readFileSync(path.join(state.stagingRoot, 'knowledge-draft.json'), 'utf8'));

const assignDoc = (setup: V2Setup, docPath: string, ownerTaskId = 'w1') =>
  call(setup.leader.token, 'build_assign_output', { ownerTaskId, targets: [docPath] });

beforeAll(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-tools-data-'));
  kbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-tools-kb-'));
  outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-tools-out-'));
  fs.mkdirSync(path.join(outputRoot, 'releases'), { recursive: true });
  writeRaw('src-a.md', RAW_A);
  writeRaw('src-b.md', RAW_B);
  writeRaw('src-old.md', RAW_OLD);
  writeRaw(CSV1, CSV1_CONTENT);
  writeRaw(CSV2, CSV2_CONTENT);
  writeRaw('sheet-two.md', '双表文档\n');
  CSV_PATHS = [CSV1, CSV2].map((name) => path.join(kbRoot, name));
  service = new AgentToolService({ dataRoot, documentsProvider: () => [] });
});
afterAll(() => {
  for (const dir of [dataRoot, kbRoot, outputRoot]) fs.rmSync(dir, { recursive: true, force: true });
});

// ============================================================================
// P0.2b：staging 草稿指纹缓存 + 源验证短缓存
// ============================================================================
describe('P0.2b staging 草稿指纹缓存与源验证短缓存', () => {
  it('指纹缓存：lstat 身份命中复用（不重读）、身份变化重算、显式失效后重算', () => {
    const state = makeBuildState('w3-fp-1');
    const docs = path.join(state.stagingRoot, 'docs');
    fs.mkdirSync(path.join(docs, '子目录'), { recursive: true });
    fs.writeFileSync(path.join(docs, 'a.md'), '# 甲\n正文一\n');
    fs.writeFileSync(path.join(docs, '子目录', 'b.md'), '# 乙\n正文二\n');
    const past = new Date(Date.now() - 1000);
    fs.utimesSync(path.join(docs, 'a.md'), past, past);
    fs.utimesSync(path.join(docs, '子目录', 'b.md'), past, past);
    const first = collectStagingDraftFingerprints(state);
    expect(first.map((item) => item.path)).toEqual(['a.md', '子目录/b.md']);
    expect(state.draftFingerprints!.size).toBe(2);
    // 第二次收集：命中缓存（同 lstat 身份且已过稳定期 → 条目对象同一引用）
    const firstEntryA = state.draftFingerprints!.get('a.md')!;
    const second = collectStagingDraftFingerprints(state);
    expect(second.find((item) => item.path === 'a.md')!.contentHash).toBe(firstEntryA.contentHash);
    expect(state.draftFingerprints!.get('a.md')).toBe(firstEntryA); // 缓存条目未被重读替换
    expect(first.find((item) => item.path === 'a.md')!.stdHeader).toBeNull(); // 无标准头的裸文件
    // 内容变化 → 身份（size）变化 → 重算哈希
    fs.writeFileSync(path.join(docs, 'a.md'), '# 甲\n正文一（改）\n');
    const third = collectStagingDraftFingerprints(state);
    expect(third.find((item) => item.path === 'a.md')!.contentHash).not.toBe(firstEntryA.contentHash);
    expect(state.draftFingerprints!.get('a.md')).not.toBe(firstEntryA);
    // 显式失效 → 即使身份相同也重读（写工具落盘后的保证）
    const cachedB = state.draftFingerprints!.get('子目录/b.md')!;
    invalidateStagingDocFingerprint(state, '子目录/b.md');
    expect(state.draftFingerprints!.has('子目录/b.md')).toBe(false);
    const fourth = collectStagingDraftFingerprints(state);
    expect(fourth.find((item) => item.path === '子目录/b.md')!.contentHash).toBe(cachedB.contentHash);
    expect(state.draftFingerprints!.get('子目录/b.md')).not.toBe(cachedB);
    // 删除文件后全量遍历清理陈旧缓存项
    fs.rmSync(path.join(docs, 'a.md'));
    collectStagingDraftFingerprints(state);
    expect([...state.draftFingerprints!.keys()]).toEqual(['子目录/b.md']);
  });

  it('指纹缓存：稳定期内（mtime 距今 <100ms）的身份不可信——同长度覆写也能被重读发现', () => {
    const state = makeBuildState('w3-fp-2');
    const docs = path.join(state.stagingRoot, 'docs');
    const target = path.join(docs, 'same.md');
    fs.writeFileSync(target, '# 同\n内容AAAA\n');
    const first = collectStagingDraftFingerprints(state);
    // 同长度覆写：若时钟粒度粗（同一 tick），mtime/size/ino 全同 → 只有稳定期判据能挡住陈旧命中
    fs.writeFileSync(target, '# 同\n内容BBBB\n');
    const second = collectStagingDraftFingerprints(state);
    expect(second[0]!.contentHash).not.toBe(first[0]!.contentHash);
    void invalidateStagingDocFingerprint;
  });

  it('F03：稳定期内缓存的指纹不就地晋升——过稳定期后非 fresh 读取必须重读，同长度覆写返回新哈希', () => {
    const state = makeBuildState('w3-fp-3');
    const docs = path.join(state.stagingRoot, 'docs');
    const target = path.join(docs, 'late.md');
    const contentA = '# 晚\n内容AAAA\n';
    const contentB = '# 晚\n内容BBBB\n';
    expect(Buffer.byteLength(contentA)).toBe(Buffer.byteLength(contentB));
    fs.writeFileSync(target, contentA);
    const realNow = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      // 固定同一 lstat 身份（模拟同一文件系统时钟 tick：mtime/ctime/size/ino 全同）
      const lstat = fs.lstatSync(target, { bigint: true });
      const first = readStagingDocFingerprint(state, target, 'late.md', { lstat });
      expect(first.contentHash).toBe(contentResourceHash(contentA));
      expect(state.draftFingerprints!.get('late.md')!.settled).toBe(false);
      // 同 tick 内同长度覆写：身份不变
      fs.writeFileSync(target, contentB);
      expect(fs.lstatSync(target, { bigint: true }).size).toBe(lstat.size);
      // 过稳定期后的非 fresh 读取：不得把未重读过的旧哈希晋升为 settled，必须重读
      now.mockReturnValue(realNow + STAGING_FINGERPRINT_SETTLE_MS * 5);
      const second = readStagingDocFingerprint(state, target, 'late.md', { lstat });
      expect(second.contentHash).toBe(contentResourceHash(contentB));
      expect(second.contentHash).not.toBe(first.contentHash);
      expect(state.draftFingerprints!.get('late.md')!.settled).toBe(true);
      // 已稳定的条目在身份不变时恢复命中（不重读）
      const third = readStagingDocFingerprint(state, target, 'late.md', { lstat });
      expect(third).toBe(second);
    } finally {
      now.mockRestore();
    }
  });

  it('源验证短缓存：TTL 内复用同一读取结果、失败不缓存、清空后重读；build_manifest 走 probe 而读正文不经过', async () => {
    const setup = makeV2('w3-probe-1');
    const v1 = probeVerifiedSource(setup.state, 'tokA');
    const v2 = probeVerifiedSource(setup.state, 'tokA');
    expect(v2).toBe(v1);
    expect(setup.state.sourceProbes!.size).toBe(1);
    // 过期：回拨登记时刻后不再命中（重读为新对象）
    setup.state.sourceProbes!.get('tokA')!.at = Date.now() - SOURCE_PROBE_TTL_MS - 1;
    const v3 = probeVerifiedSource(setup.state, 'tokA');
    expect(v3).not.toBe(v1);
    expect(v3.content).toBe(v1.content);
    // F03：系统时钟回拨（登记时刻在未来）→ TTL 永不自然过期，必须视为失效重读
    setup.state.sourceProbes!.get('tokA')!.at = Date.now() + 60_000;
    const v4 = probeVerifiedSource(setup.state, 'tokA');
    expect(v4).not.toBe(v3);
    expect(setup.state.sourceProbes!.get('tokA')!.at <= Date.now()).toBe(true);
    // 失败不缓存：不在快照内的 token 抛错且不留条目
    expect(() => probeVerifiedSource(setup.state, 'tokMISSING')).toThrow();
    expect(setup.state.sourceProbes!.has('tokMISSING')).toBe(false);
    clearSourceProbeCache(setup.state);
    expect(setup.state.sourceProbes!.size).toBe(0);
    // build_manifest 之后工作集源进入探测缓存
    await call(setup.leader.token, 'build_manifest', {});
    expect(setup.state.sourceProbes!.has('tokA')).toBe(true);
    // raw_read（真实读正文）不经过探测缓存：清空后读取不再填充
    clearSourceProbeCache(setup.state);
    await call(setup.child.token, 'raw_read', { objToken: 'tokA' }, meta('w1', 'luban'));
    expect(setup.state.sourceProbes!.size).toBe(0);
  });

  it('kb_write_doc 落盘后指纹缓存失效：清单按新标准头反映来源变化', async () => {
    const setup = makeV2('w3-inval');
    await assignDoc(setup, 'docs/a.md');
    await call(setup.child.token, 'kb_write_doc', { path: 'docs/a.md', title: 'A', markdown: '正文', sources: ['tokA'], summary: 's', operationId: 'op1' }, meta('w1', 'luban'));
    const m1 = JSON.parse((await call(setup.leader.token, 'build_manifest', {})).content[0]!.text);
    expect(m1.entries.find((e: { objToken: string }) => e.objToken === 'tokA').existingDocPaths).toEqual(['docs/a.md']);
    expect(setup.state.draftFingerprints!.has('docs/a.md')).toBe(true);
    await call(setup.child.token, 'kb_write_doc', { path: 'docs/a.md', title: 'A', markdown: '正文二', sources: ['tokB'], summary: 's', operationId: 'op2' }, meta('w1', 'luban'));
    const m2 = JSON.parse((await call(setup.leader.token, 'build_manifest', {})).content[0]!.text);
    expect(m2.entries.find((e: { objToken: string }) => e.objToken === 'tokA').existingDocPaths).toEqual([]);
    expect(m2.entries.find((e: { objToken: string }) => e.objToken === 'tokB').existingDocPaths).toEqual(['docs/a.md']);
    // kb_delete_doc 同样失效：删除后清单不再列出该文档
    await call(setup.child.token, 'kb_delete_doc', { path: 'docs/a.md', operationId: 'del1' }, meta('w1', 'luban'));
    expect(setup.state.draftFingerprints!.has('docs/a.md')).toBe(false);
  });
});

// ============================================================================
// P1.1a：kb_edit_doc.retireObjects / pruneMissingSources
// ============================================================================
const RETIRE_DOC = '战斗/清退.md';
const tokALine = (line: number) => ({ kind: 'text_span', lineStart: line, lineEnd: line });

/** 构建一：草稿声明三个对象（damage/holder 证据来自 tokA；legacy 证据来自 tokOLD）、
 * holder→legacy 关系、三条覆盖项（c1 映射 damage+legacy，c2 仅映射 legacy，c3 unresolved）。 */
async function seedRetireDraft(staging: string): Promise<BuildRunState> {
  const state = makeBuildState(staging, undefined, ['tokA', 'tokOLD']);
  const token = plainToken(state);
  await call(token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 });
  await call(token, 'raw_read', { objToken: 'tokOLD', offset: 0, limit: 10 });
  await call(token, 'kb_write_doc', {
    path: RETIRE_DOC, markdown: '## 倍率\n倍率 2.0。\n上限 500。\n旧规则一。\n',
    sources: ['tokA', 'tokOLD'], summary: '清退样例',
    objects: [
      { clientKey: 'damage', type: 'rule', title: '伤害', familyKey: 'damage', scopeText: '伤害规则', claims: [{ claimKey: 'multiplier' }] },
      { clientKey: 'holder', type: 'rule', title: '承载', familyKey: 'holder', scopeText: '承载规则', claims: [{ claimKey: 'cap' }] },
      { clientKey: 'legacy', type: 'rule', title: '旧规则', familyKey: 'legacy', scopeText: '旧规则', claims: [{ claimKey: 'old' }] },
    ],
    evidenceClaims: [
      { clientKey: 'ev_d', objectKey: 'damage', claimKey: 'multiplier', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(2) },
      { clientKey: 'ev_h', objectKey: 'holder', claimKey: 'cap', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(3) },
      { clientKey: 'ev_l', objectKey: 'legacy', claimKey: 'old', sourceRef: { sourceId: 'tokOLD', resourceId: 'tokOLD' }, selector: tokALine(2) },
    ],
    relations: [{ fromKey: 'holder', toKey: 'legacy', type: 'restates', scopeKey: 's1' }],
    coverageUpdates: [
      { itemId: 'c1', sourceId: 'tokA', category: 'rule', disposition: 'mapped', targetKeys: ['damage', 'legacy'] },
      { itemId: 'c2', sourceId: 'tokOLD', category: 'rule', disposition: 'mapped', targetKeys: ['legacy'] },
      { itemId: 'c3', sourceId: 'tokA', category: 'rule', disposition: 'unresolved', reason: '待核' },
    ],
  });
  return state;
}

/** 构建二：tokOLD 已不在快照；草稿正文与声明随携带进入新 staging（回执不携带）。 */
function carryToBuildWithoutOldSource(from: BuildRunState, staging: string, tokens: string[] = ['tokA']): V2Setup {
  const setup = makeV2(staging, { tokens });
  fs.cpSync(path.join(from.stagingRoot, 'docs'), path.join(setup.state.stagingRoot, 'docs'), { recursive: true });
  fs.copyFileSync(path.join(from.stagingRoot, 'knowledge-draft.json'), path.join(setup.state.stagingRoot, 'knowledge-draft.json'));
  const draft = readDraft(setup.state);
  setup.state.docMeta!.set(RETIRE_DOC, { title: '清退样例', summary: '清退样例', tags: [], sources: ['tokA', 'tokOLD'] });
  void draft;
  return setup;
}

/** F01（W5）种子：存活对象 damage/holder（tokA 证据），holder 另有一条 tokOLD 证据
 * ev_h_old；关系 damage→holder 同时引用 tokA+tokOLD 证据、holder→damage 仅引用
 * tokOLD 证据、holder→legacy（legacy 仅 tokOLD 证据，可供 retireObjects 清退）。 */
async function seedRelationEvidenceDraft(staging: string): Promise<BuildRunState> {
  const state = makeBuildState(staging, undefined, ['tokA', 'tokOLD']);
  const token = plainToken(state);
  await call(token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 });
  await call(token, 'raw_read', { objToken: 'tokOLD', offset: 0, limit: 10 });
  await call(token, 'kb_write_doc', {
    path: RETIRE_DOC, markdown: '## 倍率\n倍率 2.0。\n上限 500。\n旧规则一。\n',
    sources: ['tokA', 'tokOLD'], summary: '关系证据样例',
    objects: [
      { clientKey: 'damage', type: 'rule', title: '伤害', familyKey: 'damage', scopeText: '伤害规则', claims: [{ claimKey: 'multiplier' }] },
      { clientKey: 'holder', type: 'rule', title: '承载', familyKey: 'holder', scopeText: '承载规则', claims: [{ claimKey: 'cap' }, { claimKey: 'oldCap' }] },
      { clientKey: 'legacy', type: 'rule', title: '旧规则', familyKey: 'legacy', scopeText: '旧规则', claims: [{ claimKey: 'old' }] },
    ],
    evidenceClaims: [
      { clientKey: 'ev_d', objectKey: 'damage', claimKey: 'multiplier', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(2) },
      { clientKey: 'ev_h', objectKey: 'holder', claimKey: 'cap', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(3) },
      { clientKey: 'ev_h_old', objectKey: 'holder', claimKey: 'oldCap', sourceRef: { sourceId: 'tokOLD', resourceId: 'tokOLD' }, selector: tokALine(2) },
      { clientKey: 'ev_l', objectKey: 'legacy', claimKey: 'old', sourceRef: { sourceId: 'tokOLD', resourceId: 'tokOLD' }, selector: tokALine(2) },
    ],
    relations: [
      { fromKey: 'damage', toKey: 'holder', type: 'depends_on', scopeKey: 's1', evidenceKeys: ['ev_d', 'ev_h_old'] },
      { fromKey: 'holder', toKey: 'damage', type: 'applies_to', scopeKey: 's1', evidenceKeys: ['ev_h_old'] },
      { fromKey: 'holder', toKey: 'legacy', type: 'restates', scopeKey: 's1' },
    ],
  });
  return state;
}

/** 读取草稿中按族名定位的对象 ID 与关系（from 族 → to 族）。 */
function relationOf(draft: Record<string, any>, fromFamily: string, toFamily: string): { evidenceIds: string[] } | undefined {
  const idOf = (family: string) => draft.objects.find((o: { familyKey: string }) => o.familyKey === family)?.objectId as string | undefined;
  const from = idOf(fromFamily);
  const to = idOf(toFamily);
  if (!from || !to) return undefined;
  return draft.relations.find((r: { fromObjectId: string; toObjectId: string }) => r.fromObjectId === from && r.toObjectId === to);
}

describe('P1.1a kb_edit_doc.retireObjects / pruneMissingSources', () => {
  it('清退失效来源对象：对象/证据/入边/覆盖映射一并清理，失效来源自动从标准头剔除，纯声明不改正文', async () => {
    const seed = await seedRetireDraft('w3-retire-1');
    const setup = carryToBuildWithoutOldSource(seed, 'w3-retire-2');
    await assignDoc(setup, RETIRE_DOC);
    await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    const before = readDraft(setup.state);
    expect(before.objects.map((o: { clientKey?: string; familyKey: string }) => o.familyKey).sort()).toEqual(['damage', 'holder', 'legacy']);
    const bodyBefore = fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', RETIRE_DOC), 'utf8');
    const edit = await call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'retire-1',
      retireObjects: [{ objectKey: 'legacy', reason: '来源 tokOLD 已删除，旧规则失效' }],
    }, meta('w1', 'luban'));
    expect(edit.content[0]!.text).toContain(RETIRE_DOC);
    const details = (edit.details as { edit: Record<string, unknown> }).edit;
    expect(details.declarationOnly).toBe(true);
    expect(details.patches).toEqual([]);
    expect(details.retiredObjects).toEqual([{ objectKey: 'legacy', reason: '来源 tokOLD 已删除，旧规则失效', evidenceCount: 1 }]);
    expect(details.cleanedCoverageTargets).toBe(1);
    expect(details.prunedSources).toEqual(['tokOLD']);
    const after = readDraft(setup.state);
    expect(after.objects.map((o: { familyKey: string }) => o.familyKey).sort()).toEqual(['damage', 'holder']);
    expect(after.evidence.map((e: { objectId: string }) => e.objectId)).not.toContain(before.objects.find((o: { familyKey: string }) => o.familyKey === 'legacy').objectId);
    expect(after.relations.some((r: { toObjectId: string }) => r.toObjectId === before.objects.find((o: { familyKey: string }) => o.familyKey === 'legacy').objectId)).toBe(false);
    const legacyId = before.objects.find((o: { familyKey: string }) => o.familyKey === 'legacy').objectId;
    const damageId = before.objects.find((o: { familyKey: string }) => o.familyKey === 'damage').objectId;
    const c1 = after.coverage.find((item: { itemId: string }) => item.itemId === 'c1');
    expect(c1.disposition).toBe('mapped');
    expect(c1.targetObjectIds).toEqual([damageId]);
    // 仅映射被清退对象且来源已失效的覆盖项随来源一并丢弃（无法再裁定）
    expect(after.coverage.some((item: { itemId: string }) => item.itemId === 'c2')).toBe(false);
    expect(after.coverage.find((item: { itemId: string }) => item.itemId === 'c3').disposition).toBe('unresolved');
    expect(after.coverage.find((item: { itemId: string }) => item.itemId === 'c3').reason).toBe('待核');
    void legacyId;
    // 标准头来源同步剔除；正文未变（纯声明模式）
    const file = fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', RETIRE_DOC), 'utf8');
    expect(file).toMatch(/sources:\s*\n\s+- tokA\n/);
    expect(file).not.toContain('tokOLD');
    expect(file.slice(file.indexOf('\n# ') + 1)).toBe(bodyBefore.slice(bodyBefore.indexOf('\n# ') + 1));
    // 幂等重放返回同一结果
    const replay = await call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'retire-1',
      retireObjects: [{ objectKey: 'legacy', reason: '来源 tokOLD 已删除，旧规则失效' }],
    }, meta('w1', 'luban'));
    expect((replay.details as { idempotentReplay?: boolean }).idempotentReplay).toBe(true);
  });

  it('仍有快照内来源证据支撑的对象不能清退；不属于本篇的对象键拒绝；无任何证据的对象可凭理由清退', async () => {
    const seed = await seedRetireDraft('w3-retire-3');
    const setup = carryToBuildWithoutOldSource(seed, 'w3-retire-4');
    await assignDoc(setup, RETIRE_DOC);
    await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'retire-bad-1', retireObjects: [{ objectKey: 'damage', reason: '想删' }],
    }, meta('w1', 'luban')), 'kb_object_retire_invalid', /仍有来源在当前构建快照内（tokA）/);
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'retire-bad-2', retireObjects: [{ objectKey: 'ko_unknown', reason: '不存在' }],
    }, meta('w1', 'luban')), 'kb_object_retire_invalid', /不属于草稿/);
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'retire-bad-3', retireObjects: [{ objectKey: 'legacy', reason: '   ' }],
    }, meta('w1', 'luban')), 'invalid_request');
    // 无证据对象（支撑已移除）+ 显式理由 → 允许
    const draft = readDraft(setup.state);
    const holderId = draft.objects.find((o: { familyKey: string }) => o.familyKey === 'holder').objectId;
    draft.evidence = draft.evidence.filter((e: { objectId: string }) => e.objectId !== holderId);
    fs.writeFileSync(path.join(setup.state.stagingRoot, 'knowledge-draft.json'), JSON.stringify(draft));
    setup.state.knowledgeDraft = undefined;
    const edit = await call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'retire-ok', retireObjects: [{ objectKey: 'holder', reason: '支撑证据已全部移除，对象失去依据' }],
    }, meta('w1', 'luban'));
    expect((edit.details as { edit: { retiredObjects: unknown[] } }).edit.retiredObjects).toHaveLength(1);
    expect(readDraft(setup.state).objects.some((o: { objectId: string }) => o.objectId === holderId)).toBe(false);
  });

  it('pruneMissingSources 单独使用：剔除失效来源；全部失效时拒绝（至少保留一个有效来源）', async () => {
    const seed = await seedRetireDraft('w3-retire-5');
    const setup = carryToBuildWithoutOldSource(seed, 'w3-retire-6');
    await assignDoc(setup, RETIRE_DOC);
    await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    const edit = await call(setup.child.token, 'kb_edit_doc', { path: RETIRE_DOC, operationId: 'prune-1', pruneMissingSources: true }, meta('w1', 'luban'));
    const details = (edit.details as { edit: Record<string, unknown> }).edit;
    expect(details.declarationOnly).toBe(true);
    expect(details.prunedSources).toEqual(['tokOLD']);
    expect(fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', RETIRE_DOC), 'utf8')).not.toContain('tokOLD');
    // 不 prune 时保留既有行为：失效来源仍在标准头 → writeDocCore 拒绝（来源不在快照内），
    // 且草稿未被改动
    const seed2 = await seedRetireDraft('w3-retire-7');
    const setup2 = carryToBuildWithoutOldSource(seed2, 'w3-retire-8');
    await assignDoc(setup2, RETIRE_DOC);
    await call(setup2.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    const draftBefore = fs.readFileSync(path.join(setup2.state.stagingRoot, 'knowledge-draft.json'), 'utf8');
    await expectToolError(() => call(setup2.child.token, 'kb_edit_doc', { path: RETIRE_DOC, operationId: 'no-prune',
      patches: [{ anchor: { kind: 'exact_text', oldText: '旧规则一。' }, newText: '旧规则一（已核）。' }] }, meta('w1', 'luban')),
      'invalid_request', /来源不在快照内: tokOLD/);
    expect(fs.readFileSync(path.join(setup2.state.stagingRoot, 'knowledge-draft.json'), 'utf8')).toBe(draftBefore);
    // 元数据-only（无任何声明增量）仍按既有契约拒绝
    await expectToolError(() => call(setup2.child.token, 'kb_edit_doc', { path: RETIRE_DOC, operationId: 'meta-only', titleUpdate: '改名' }, meta('w1', 'luban')), 'invalid_request', /至少一项非空/);
    // 全部来源失效：构建快照里只剩 tokB
    const setup3 = carryToBuildWithoutOldSource(seed, 'w3-retire-9', ['tokB']);
    await assignDoc(setup3, RETIRE_DOC);
    await expectToolError(() => call(setup3.child.token, 'kb_edit_doc', { path: RETIRE_DOC, operationId: 'prune-all', pruneMissingSources: true }, meta('w1', 'luban')),
      'invalid_request', /没有任何仍在快照内的来源/);
  });

  it('F01：存活关系引用失效源证据——pruneMissingSources 同步剔除悬空证据并保留关系，不抛 kb_relation_invalid', async () => {
    const seed = await seedRelationEvidenceDraft('w3-f01-seed-1');
    const setup = carryToBuildWithoutOldSource(seed, 'w3-f01-prune');
    await assignDoc(setup, RETIRE_DOC);
    await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    const before = readDraft(setup.state);
    const evD = before.evidenceKeys.ev_d as string;
    const evHOld = before.evidenceKeys.ev_h_old as string;
    expect(relationOf(before, 'damage', 'holder')!.evidenceIds).toEqual([evD, evHOld]);
    expect(relationOf(before, 'holder', 'damage')!.evidenceIds).toEqual([evHOld]);
    const edit = await call(setup.child.token, 'kb_edit_doc', { path: RETIRE_DOC, operationId: 'f01-prune', pruneMissingSources: true }, meta('w1', 'luban'));
    expect((edit.details as { edit: { prunedSources: string[] } }).edit.prunedSources).toEqual(['tokOLD']);
    const after = readDraft(setup.state);
    // ① 混合证据：仅剔除失效源证据，保留 tokA 证据，关系存活
    expect(relationOf(after, 'damage', 'holder')!.evidenceIds).toEqual([evD]);
    // ② 仅失效源证据：关系保留且不再携带悬空证据（schema 不要求关系至少 1 条证据）
    expect(relationOf(after, 'holder', 'damage')!.evidenceIds).toEqual([]);
    expect(relationOf(after, 'holder', 'legacy')).toBeDefined();
    expect(after.evidence.map((e: { evidenceId: string }) => e.evidenceId)).toEqual(expect.arrayContaining([evD, before.evidenceKeys.ev_h]));
    expect(after.evidence.some((e: { evidenceId: string }) => e.evidenceId === evHOld)).toBe(false);
    expect(fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', RETIRE_DOC), 'utf8')).not.toContain('tokOLD');
  });

  it('F01：retireObjects 清退失效源对象时，存活关系的失效源证据同步剔除；模型显式传入无效 evidenceKeys 仍严格拒绝', async () => {
    const seed = await seedRelationEvidenceDraft('w3-f01-seed-2');
    const setup = carryToBuildWithoutOldSource(seed, 'w3-f01-retire');
    await assignDoc(setup, RETIRE_DOC);
    await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    const before = readDraft(setup.state);
    const evD = before.evidenceKeys.ev_d as string;
    const edit = await call(setup.child.token, 'kb_edit_doc', {
      path: RETIRE_DOC, operationId: 'f01-retire',
      retireObjects: [{ objectKey: 'legacy', reason: '来源 tokOLD 已删除，旧规则失效' }],
    }, meta('w1', 'luban'));
    expect((edit.details as { edit: { retiredObjects: unknown[] } }).edit.retiredObjects).toHaveLength(1);
    const after = readDraft(setup.state);
    expect(after.objects.some((o: { familyKey: string }) => o.familyKey === 'legacy')).toBe(false);
    expect(relationOf(after, 'holder', 'legacy')).toBeUndefined();
    expect(relationOf(after, 'damage', 'holder')!.evidenceIds).toEqual([evD]);
    expect(relationOf(after, 'holder', 'damage')!.evidenceIds).toEqual([]);
    // writeDocCore 对显式 relations[].evidenceKeys 的严格校验不因继承侧过滤而放宽
    await assignDoc(setup, 'docs/f01-strict.md');
    await expectToolError(() => call(setup.child.token, 'kb_write_doc', {
      path: 'docs/f01-strict.md', title: '严格', markdown: '# 严格\n正文\n', sources: ['tokA'], summary: 's', operationId: 'f01-strict',
      objects: [{ clientKey: 'a', type: 'rule', title: '甲', familyKey: 'f01a', scopeText: '甲', claims: [{ claimKey: 'c' }] },
        { clientKey: 'b', type: 'rule', title: '乙', familyKey: 'f01b', scopeText: '乙', claims: [{ claimKey: 'c' }] }],
      evidenceClaims: [{ clientKey: 'ev_x', objectKey: 'a', claimKey: 'c', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(2) }],
      relations: [{ fromKey: 'a', toKey: 'b', type: 'depends_on', scopeKey: 's1', evidenceKeys: ['ev_x', 'ev_not_registered'] }],
    }, meta('w1', 'luban')), 'kb_relation_invalid', /关系依据证据未注册: ev_not_registered/);
  });

  it('schema：retireObjects / pruneMissingSources 为可选增量，patches 不再 minItems 1（frozen 示例仍校验通过）', () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    const validate = ajv.compile(KB_EDIT_DOC_SPEC.parameters as object);
    expect(validate({ path: 'a.md', retireObjects: [{ objectKey: 'k', reason: 'r' }] })).toBe(true);
    expect(validate({ path: 'a.md', patches: [], pruneMissingSources: true })).toBe(true);
    expect(validate({ path: 'a.md', patches: [{ anchor: { kind: 'line_range', startLine: 1, endLine: 1 }, newText: 'x' }] })).toBe(true);
    expect(validate({ path: 'a.md', retireObjects: [{ objectKey: 'k' }] })).toBe(false);
    expect(validate({ path: 'a.md', retireObjects: [{ objectKey: 'k', reason: 'x'.repeat(501) }] })).toBe(false);
    expect(validate({ path: 'a.md', unknownField: 1 })).toBe(false);
  });
});

// ============================================================================
// P1.2：纯声明模式 + coverageUpdates.itemIds 批量展开
// ============================================================================
const DECL_DOC = 'docs/decl.md';
async function seedDeclDoc(staging: string): Promise<V2Setup> {
  const setup = makeV2(staging);
  await assignDoc(setup, DECL_DOC);
  await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
  await call(setup.child.token, 'kb_write_doc', {
    path: DECL_DOC, title: '声明篇', markdown: '# 声明篇\n\n## 倍率\n倍率 2.0。\n', sources: ['tokA'], summary: 's', operationId: 'op1',
    objects: [{ clientKey: 'damage', type: 'rule', title: '伤害', familyKey: 'damage', scopeText: '伤害规则', claims: [{ claimKey: 'multiplier' }] }],
    evidenceClaims: [{ clientKey: 'ev_1', objectKey: 'damage', claimKey: 'multiplier', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(3) }],
    coverageUpdates: [{ itemIds: ['c1', 'c2'], sourceId: 'tokA', category: 'rule', disposition: 'unresolved', reason: '待核' }],
  }, meta('w1', 'luban'));
  return setup;
}

describe('P1.2 kb_edit_doc 纯声明模式与 itemIds 批量展开', () => {
  it('kb_write_doc 的 itemIds 展开为多条覆盖项；kb_edit_doc itemIds 批量重述；itemId 与 itemIds 互斥', async () => {
    const setup = await seedDeclDoc('w3-itemids');
    const draft = readDraft(setup.state);
    expect(draft.coverage.map((item: { itemId: string }) => item.itemId).sort()).toEqual(['c1', 'c2']);
    expect(draft.coverage.every((item: { disposition: string; reason: string }) => item.disposition === 'unresolved' && item.reason === '待核')).toBe(true);
    const edit = await call(setup.child.token, 'kb_edit_doc', {
      path: DECL_DOC, operationId: 'edit-1', patches: [],
      coverageUpdates: [{ itemIds: ['c1', 'c2'], disposition: 'excluded_template', reason: '模板内容' }],
    }, meta('w1', 'luban'));
    const details = (edit.details as { edit: Record<string, unknown> }).edit;
    expect(details.declarationOnly).toBe(true);
    const after = readDraft(setup.state).coverage as Array<{ itemId: string; disposition: string; reason?: string }>;
    expect(after.map((item) => [item.itemId, item.disposition, item.reason]).sort()).toEqual([['c1', 'excluded_template', '模板内容'], ['c2', 'excluded_template', '模板内容']]);
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', {
      path: DECL_DOC, operationId: 'edit-xor', patches: [],
      coverageUpdates: [{ itemId: 'c1', itemIds: ['c2'], disposition: 'unresolved', reason: 'x' }],
    }, meta('w1', 'luban')), 'invalid_request', /互斥/);
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', {
      path: DECL_DOC, operationId: 'edit-none', patches: [],
      coverageUpdates: [{ disposition: 'unresolved', reason: 'x' }],
    }, meta('w1', 'luban')), 'invalid_request', /itemId|itemIds/);
    // F06：单条 itemIds 运行时上限 200（与 tool-specs maxItems 对齐；schema 只是提示，服务端即时截断）
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', {
      path: DECL_DOC, operationId: 'edit-itemids-201', patches: [],
      coverageUpdates: [{ itemIds: Array.from({ length: 201 }, (_, index) => `c${index}`), disposition: 'unresolved', reason: 'x' }],
    }, meta('w1', 'luban')), 'invalid_request', /最多展开 200 项/);
    await expectToolError(() => call(setup.child.token, 'kb_write_doc', {
      path: DECL_DOC, title: '声明篇', markdown: '# 声明篇\n\n## 倍率\n倍率 2.0。\n', sources: ['tokA'], summary: 's', operationId: 'op-itemids-201',
      coverageUpdates: [{ itemIds: Array.from({ length: 201 }, (_, index) => `c${index}`), sourceId: 'tokA', category: 'rule', disposition: 'unresolved', reason: 'x' }],
    }, meta('w1', 'luban')), 'invalid_request', /最多展开 200 项/);
  });

  it('patches 省略或空数组 + 声明增量 → 不改正文只改声明；无任何增量 → 既有拒绝', async () => {
    const setup = await seedDeclDoc('w3-declonly');
    const bodyBefore = fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', DECL_DOC), 'utf8');
    const edit = await call(setup.child.token, 'kb_edit_doc', {
      path: DECL_DOC, operationId: 'decl-1',
      evidenceClaimsAdd: [{ clientKey: 'ev_2', objectKey: 'damage', claimKey: 'multiplier', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(5) }],
    }, meta('w1', 'luban'));
    const details = (edit.details as { edit: Record<string, unknown> }).edit;
    expect(details.declarationOnly).toBe(true);
    expect(details.patches).toEqual([]);
    expect(readDraft(setup.state).evidence).toHaveLength(2);
    expect(fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', DECL_DOC), 'utf8')).toBe(bodyBefore);
    await expectToolError(() => call(setup.child.token, 'kb_edit_doc', { path: DECL_DOC, operationId: 'decl-empty', patches: [] }, meta('w1', 'luban')),
      'invalid_request', /至少一项非空，且分别不超过 50\/50\/80\/20\/20 项/);
    // patches 与声明增量并存：正文改动照常
    const mixed = await call(setup.child.token, 'kb_edit_doc', {
      path: DECL_DOC, operationId: 'decl-mixed',
      patches: [{ anchor: { kind: 'exact_text', oldText: '倍率 2.0。' }, newText: '倍率 2.0（修订）。' }],
      evidenceClaimsAdd: [{ clientKey: 'ev_3', objectKey: 'damage', claimKey: 'multiplier', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(5) }],
    }, meta('w1', 'luban'));
    expect((mixed.details as { edit?: { declarationOnly?: boolean } }).edit?.declarationOnly).not.toBe(true);
    expect(fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', DECL_DOC), 'utf8')).toContain('倍率 2.0（修订）。');
  });

  it('schema：coverageUpdates 项支持 itemIds，patches 可省略（frozen 示例仍校验通过）', () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    const editValidate = ajv.compile(KB_EDIT_DOC_SPEC.parameters as object);
    expect(editValidate({ path: 'a.md', coverageUpdates: [{ itemIds: ['c1', 'c2'], disposition: 'unresolved', reason: 'r' }] })).toBe(true);
    const writeValidate = ajv.compile(KB_WRITE_DOC_SPEC.parameters as object);
    expect(writeValidate({ path: 'a.md', title: 't', markdown: 'm', sources: ['tokA'], summary: 's', operationId: 'op',
      coverageUpdates: [{ itemIds: ['c1'], sourceId: 'tokA', category: 'rule', disposition: 'unresolved', reason: 'r' }] })).toBe(true);
    expect(writeValidate({ path: 'a.md', title: 't', markdown: 'm', sources: ['tokA'], summary: 's', operationId: 'op',
      coverageUpdates: [{ itemIds: 'c1', disposition: 'unresolved', reason: 'r' }] })).toBe(false);
  });
});

// ============================================================================
// P1.3：参数别名与错误信息增强
// ============================================================================
describe('P1.3 别名与错误信息增强', () => {
  it('build_issues_list path → targetPath 别名：按路径过滤并记录别名提示', async () => {
    const setup = makeV2('w3-alias');
    await call(setup.leader.token, 'build_issues_submit', { summary: '初审', issues: [
      { issueKey: 'i1', severity: 'blocking', targetPath: 'docs/a.md', description: '补证据' },
      { issueKey: 'i2', severity: 'suggestion', targetPath: 'docs/b.md', description: '措辞' },
    ] });
    const listed = await call(setup.leader.token, 'build_issues_list', { path: 'docs/a.md' });
    expect(listed.details!.issues).toBe(1);
    expect(listed.content[0]!.text).toContain('docs/a.md');
    expect(listed.content[0]!.text).not.toContain('docs/b.md');
    expect(listed.content[0]!.text).toMatch(/"paramNotes"/);
    expect(listed.content[0]!.text).toMatch(/targetPath/);
    // 冻结 schema 面不变（skill 示例契约：properties 仅 targetPath）；path 仅经服务端规范化接受
    const listValidate = new Ajv({ strict: false }).compile(BUILD_ISSUES_LIST_SPEC.parameters as object);
    expect(Object.keys((BUILD_ISSUES_LIST_SPEC.parameters as { properties: Record<string, unknown> }).properties)).toEqual(['targetPath']);
    expect(listValidate({ path: 'docs/a.md' })).toBe(true);
  });

  it('raw_csv_find：多附件缺 resourceId 与不存在 resourceId 均列出可用 resourceId', async () => {
    const setup = makeV2('w3-csvfind', { tokens: ['tokSHEET'] });
    const ids = ['tokSHEET#csv:甲表.csv', 'tokSHEET#csv:乙表.csv'];
    const msg = await expectToolError(() => call(setup.child.token, 'raw_csv_find', { objToken: 'tokSHEET', queries: ['1,一'] }, meta('w1', 'luban')), 'invalid_request', /可用 resourceId: \[/);
    for (const id of ids) expect(msg).toContain(id);
    const msg2 = await expectToolError(() => call(setup.child.token, 'raw_csv_find', { objToken: 'tokSHEET', resourceId: 'tokSHEET#csv:不存在.csv', queries: ['1,一'] }, meta('w1', 'luban')), 'not_found', /可用 resourceId: \[/);
    expect(msg2).toContain('tokSHEET#csv:甲表.csv');
    // 指定正确 resourceId 可用
    const found = await call(setup.child.token, 'raw_csv_find', { objToken: 'tokSHEET', resourceId: ids[0], queries: ['2,二'] }, meta('w1', 'luban'));
    expect(JSON.stringify(found.details)).toContain('二');
  });

  it('kb_evidence_unresolved：未登记回执错误附本构建已登记回执与覆盖区间提示', async () => {
    const setup = makeV2('w3-hint');
    await assignDoc(setup, 'docs/hint.md');
    await call(setup.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    await expectToolError(() => call(setup.child.token, 'kb_write_doc', {
      path: 'docs/hint.md', title: 't', markdown: 'm', sources: ['tokA'], summary: 's', operationId: 'op1',
      objects: [{ clientKey: 'damage', type: 'rule', title: '伤害', familyKey: 'damage', scopeText: 'x', claims: [{ claimKey: 'k' }] }],
      evidenceClaims: [{ clientKey: 'ev_bogus', objectKey: 'damage', claimKey: 'k', readReceiptId: 'krr_stage_bogus', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(3) }],
    }, meta('w1', 'luban')), 'kb_evidence_unresolved', /readReceiptId 不在本构建回执登记[\s\S]*本构建已对资源 tokA 登记的读回执共 1 张[\s\S]*rr_/);
  });

  it('build_handoff_submit：未触碰的阻断问题缺省 409；显式确认、列入 openIssues 或修订正文后放行', async () => {
    const setup = makeV2('w3-handoff');
    setup.state.gatePolicy = { strict: false, version: 1 };
    const docPath = 'docs/h.md';
    await assignDoc(setup, docPath);
    await call(setup.child.token, 'kb_write_doc', { path: docPath, title: 'h', markdown: '# h\n正文', sources: ['tokA'], summary: 's', operationId: 'op1' }, meta('w1', 'luban'));
    await call(setup.leader.token, 'build_issues_submit', { summary: '初审', issues: [
      { issueKey: 'i-block', severity: 'blocking', targetPath: docPath, description: '补齐正文断言的源证据' },
    ] });
    // 无声明文件（knowledge-draft.json 不存在）时 currentPathCandidateBinding 为 null；
    // 登记改为正文哈希 + 声明哨兵的候选绑定，使「登记后是否触碰」仍可判定
    expect(currentPathCandidateBinding(setup.state.stagingRoot, docPath)).toBeNull();
    expect(setup.store.listIssueLists()[0]!.issues[0]!.originBinding).toMatchObject({ declarationHash: 'no-declarations' });
    const msg = await expectToolError(() => call(setup.child.token, 'build_handoff_submit', { summary: '完成', openIssues: [] }, meta('w1', 'luban')),
      'kb_blocking_issue_untouched', /i-block[\s\S]*补齐正文断言的源证据/);
    expect(msg).toContain('acknowledgeUnchangedIssues');
    expect(setup.store.listHandoffs({ taskId: 'w1' })).toHaveLength(0);
    const handoffValidate = new Ajv({ strict: false }).compile(BUILD_HANDOFF_SUBMIT_SPEC.parameters as object);
    expect(handoffValidate({ summary: '完成', openIssues: [], acknowledgeUnchangedIssues: true })).toBe(true);
    expect(handoffValidate({ summary: '完成', acknowledgeUnchangedIssues: 'yes' })).toBe(false);
    // 列入 openIssues（非空）→ 放行
    await call(setup.child.token, 'build_handoff_submit', { summary: '完成', openIssues: [{ description: '补齐正文断言的源证据', location: docPath }] }, meta('w1', 'luban'));
    // 显式确认 → 放行
    await call(setup.child.token, 'build_handoff_submit', { summary: '完成', openIssues: [], acknowledgeUnchangedIssues: true }, meta('w1', 'luban'));
    expect(setup.store.listHandoffs({ taskId: 'w1' })).toHaveLength(2);
    // 修订正文（哈希变化）→ 无需确认
    await call(setup.child.token, 'kb_edit_doc', { path: docPath, operationId: 'e1', patches: [{ anchor: { kind: 'exact_text', oldText: '正文' }, newText: '正文（已修订）' }] }, meta('w1', 'luban'));
    await call(setup.child.token, 'build_handoff_submit', { summary: '完成2', openIssues: [] }, meta('w1', 'luban'));
    expect(setup.store.listHandoffs({ taskId: 'w1' })).toHaveLength(3);
    // 仅修改声明（正文不变、声明哈希变化）同样视为已触碰
    const setup2 = makeV2('w3-handoff2');
    setup2.state.gatePolicy = { strict: false, version: 1 };
    await assignDoc(setup2, docPath);
    await call(setup2.child.token, 'raw_read', { objToken: 'tokA', offset: 0, limit: 10 }, meta('w1', 'luban'));
    await call(setup2.child.token, 'kb_write_doc', { path: docPath, title: 'h', markdown: '# h\n正文', sources: ['tokA'], summary: 's', operationId: 'op1',
      objects: [{ clientKey: 'damage', type: 'rule', title: '伤害', familyKey: 'damage', scopeText: 'x', claims: [{ claimKey: 'k' }] }],
      evidenceClaims: [{ clientKey: 'ev_1', objectKey: 'damage', claimKey: 'k', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(3) }],
    }, meta('w1', 'luban'));
    await call(setup2.leader.token, 'build_issues_submit', { summary: '初审', issues: [{ issueKey: 'i2', severity: 'blocking', targetPath: docPath, description: 'x' }] });
    expect(setup2.store.listIssueLists()[0]!.issues[0]!.originBinding).toEqual(currentPathCandidateBinding(setup2.state.stagingRoot, docPath));
    await expectToolError(() => call(setup2.child.token, 'build_handoff_submit', { summary: 'c', openIssues: [] }, meta('w1', 'luban')), 'kb_blocking_issue_untouched');
    await call(setup2.child.token, 'kb_edit_doc', { path: docPath, operationId: 'e1', patches: [],
      evidenceClaimsAdd: [{ clientKey: 'ev_2', objectKey: 'damage', claimKey: 'k', sourceRef: { sourceId: 'tokA', resourceId: 'tokA' }, selector: tokALine(5) }],
    }, meta('w1', 'luban'));
    await call(setup2.child.token, 'build_handoff_submit', { summary: 'c', openIssues: [] }, meta('w1', 'luban'));
    expect(setup2.store.listHandoffs({ taskId: 'w1' })).toHaveLength(1);
  });
});

// ============================================================================
// P2.2/P2.3：draft_read 行窗口 + 基线差异
// ============================================================================
const WINDOW_DOC = 'docs/window.md';
const WINDOW_MD = '# 窗口篇\n\n第一行\n第二行\n第三行\n';

async function seedWindowDoc(staging: string, outRoot?: string): Promise<V2Setup> {
  const setup = makeV2(staging, { outRoot });
  await assignDoc(setup, WINDOW_DOC);
  await call(setup.child.token, 'kb_write_doc', { path: WINDOW_DOC, title: '窗口篇', markdown: WINDOW_MD, sources: ['tokA'], summary: 's', operationId: 'op1' }, meta('w1', 'luban'));
  return setup;
}

/** 发布一份基线 release（布局同 build-runtime-tools 的迁移用例）。 */
function writeBaseline(outRoot: string, releaseId: string, docPath: string, body: string): void {
  fs.mkdirSync(path.join(outRoot, 'releases', releaseId, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(outRoot, 'CURRENT.json'), JSON.stringify({ releaseId, publishedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(outRoot, 'releases', releaseId, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, releaseId, buildId: 'prior-build', publishedAt: new Date().toISOString(),
    mode: 'full', baseReleaseId: null, model: null,
    docs: [{ path: docPath, docId: 'kd_base', title: '基线', summary: '基线文档', tags: [], contentHash: 'sha256:fixture', sources: ['tokA'], bytes: body.length }],
    sourceSnapshot: [],
  }));
  fs.writeFileSync(path.join(outRoot, 'releases', releaseId, 'knowledge.json'), JSON.stringify({
    schemaVersion: 1, documents: [], objects: [], evidence: [], presentations: [], relations: [], coverage: [], migrations: [],
  }));
  const docFile = path.join(outRoot, 'releases', releaseId, 'docs', docPath);
  fs.mkdirSync(path.dirname(docFile), { recursive: true });
  fs.writeFileSync(docFile, body);
}

describe('P2.2/P2.3 draft_read 行窗口与基线差异', () => {
  it('lineStart/lineEnd（1 基、含端点）只返回窗口行并标注 lines X-Y of N；缺省调用保持原样', async () => {
    const setup = await seedWindowDoc('w3-window');
    const full = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC }, meta('w1', 'luban'));
    expect(full.content[0]!.text.startsWith('lines ')).toBe(false);
    expect(full.details!.lineStart).toBeUndefined();
    const total = full.details!.totalLines as number;
    expect(total).toBeGreaterThanOrEqual(4);
    const win = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 4, lineEnd: 5 }, meta('w1', 'luban'));
    expect(win.content[0]!.text.startsWith(`lines 4-5 of ${total}`)).toBe(true);
    expect(win.content[0]!.text).toContain('第一行');
    expect(win.content[0]!.text).toContain('第二行');
    expect(win.content[0]!.text).not.toContain('第三行');
    expect(win.details!.lineStart).toBe(4);
    expect(win.details!.lineEnd).toBe(5);
    expect(win.details!.totalLines).toBe(total);
    // 单行窗口
    const single = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 4, lineEnd: 4 }, meta('w1', 'luban'));
    expect(single.content[0]!.text).toContain('第一行');
    expect(single.content[0]!.text).not.toContain('第二行');
    expect(single.details!.lineStart).toBe(4);
    expect(single.details!.lineEnd).toBe(4);
  });

  it('行窗口参数冲突与越界给出精确错误', async () => {
    const setup = await seedWindowDoc('w3-window-err');
    await expectToolError(() => call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 1, offset: 0 }, meta('w1', 'luban')), 'invalid_request', /lineStart|lineEnd/);
    await expectToolError(() => call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineEnd: 2, limit: 5 }, meta('w1', 'luban')), 'invalid_request', /lineStart|lineEnd/);
    await expectToolError(() => call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 1, metadataOnly: true }, meta('w1', 'luban')), 'invalid_request', /lineStart|lineEnd/);
    await expectToolError(() => call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 0 }, meta('w1', 'luban')), 'invalid_request');
    await expectToolError(() => call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 3, lineEnd: 2 }, meta('w1', 'luban')), 'invalid_request', /lineEnd/);
    // lineEnd 超出总行数 → 截断到末行（不报错）
    const clamped = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, lineStart: 2, lineEnd: 999 }, meta('w1', 'luban'));
    expect(clamped.details!.lineEnd).toBe(clamped.details!.totalLines);
    const ajv = new Ajv({ strict: false });
    const validate = ajv.compile(DRAFT_READ_SPEC.parameters as object);
    expect(validate({ path: 'a.md', lineStart: 1, lineEnd: 2 })).toBe(true);
    expect(validate({ path: 'a.md', includeBaselineDiff: true })).toBe(true);
    expect(validate({ path: 'a.md', lineStart: 0 })).toBe(false);
  });

  it('includeBaselineDiff（别名 diffAgainstBaseline）：对照已发布基线给出 changed/unchanged/无基线', async () => {
    const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-tools-base-'));
    const setup = await seedWindowDoc('w3-basediff', outRoot);
    // 无发布 → no_published_release
    const none = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, includeBaselineDiff: true }, meta('w1', 'luban'));
    expect(none.details!.baselineDiff).toMatchObject({ status: 'no_published_release' });
    // 发布一份旧基线 → changed（新增行）
    writeBaseline(outRoot, 'base-1', WINDOW_DOC, '# 窗口篇\n\n旧第一行\n');
    const changed = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, includeBaselineDiff: true }, meta('w1', 'luban'));
    const diff = changed.details!.baselineDiff as { status: string; additions: number; deletions: number; addedHeadings: string[] };
    expect(diff.status).toBe('changed');
    expect(diff.additions).toBeGreaterThan(0);
    expect(diff.deletions).toBeGreaterThan(0);
    expect(changed.content[0]!.text).toContain('<baseline_diff');
    // 别名
    const alias = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, diffAgainstBaseline: true }, meta('w1', 'luban'));
    expect((alias.details!.baselineDiff as { status: string }).status).toBe('changed');
    // 与基线完全一致 → unchanged
    const stagingFile = fs.readFileSync(path.join(setup.state.stagingRoot, 'docs', WINDOW_DOC), 'utf8');
    const body = stagingFile.slice(stagingFile.indexOf('-->') + 3).replace(/^\s*\n/, '');
    writeBaseline(outRoot, 'base-2', WINDOW_DOC, body);
    const same = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC, includeBaselineDiff: true }, meta('w1', 'luban'));
    expect((same.details!.baselineDiff as { status: string }).status).toBe('unchanged');
    // 缺省不带差异
    const plain = await call(setup.child.token, 'draft_read', { path: WINDOW_DOC }, meta('w1', 'luban'));
    expect(plain.details!.baselineDiff).toBeUndefined();
    expect(plain.content[0]!.text).not.toContain('<baseline_diff');
  });
});
