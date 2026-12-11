/**
 * publish-readiness — 发布门「早发现」预览（kb-build-speedup R3.1/R3.3）
 *
 * 发布校验（kb-build-service.validateStagingDocs 的 source_not_covered）与
 * 构建中途预览（build_manifest 工作集首页 / build_checkpoint(status) /
 * build_request_publish 拒绝随附）共用同一份覆盖判定纯函数
 * （uncoveredWorksetTokens），不复制逻辑、不放宽门禁——预览只把发布时
 * 才暴露的「工作集未覆盖源」提前、只读、结构化地交给 Leader。
 *
 * 草稿未写完时「未覆盖」是正常中间态：classifyUncoveredSources 区分
 * - 真遗漏：已有覆盖项处置却无 sources 引用（processed_not_referenced，
 *   须补来源声明或 skipped，不会自愈），或构建已无任何在途写作分配
 *   （unassigned）；
 * - 在途（不提示，只计数）：仍存在活跃写作分配（已确认写者、未交接）
 *   且该源尚无覆盖项处置。
 *
 * kb-build-optimization-v2 W3（P0.2b）新增两件只读缓存，均挂在调用方传入
 * 的 state 上（同一 BuildRunState 共享，构建结束随 state 回收）：
 * - staging 草稿指纹缓存（draftFingerprints）：build_manifest /
 *   build_checkpoint(status) / kb_write_doc 已知路径集合每次都对
 *   staging/docs 全量 readFileSync + SHA-256（单次 manifest 3~4 遍）。现按
 *   lstat 身份（mtimeNs/ctimeNs/size/ino）命中即复用 contentHash 与标准头；
 *   写工具（kb_write_doc / kb_edit_doc / kb_delete_doc）落盘后主动失效对应
 *   路径。发布候选哈希与审查回执绑定等权威路径传 fresh 重读（不用缓存）。
 * - 源验证短缓存（sourceProbes）：只读元数据探测（manifest 条目装配、
 *   覆盖事实收集）在同一 state 内按 TTL 复用 readVerified 结果，消除翻页
 *   与 status 连续调用重复读取整册 Excel/CSV。实际读取源正文的工具
 *   （raw_read 等）、写入校验与最终发布核验仍走实时 readVerified。
 *
 * 本模块只依赖 kb 层（类型经结构化接口，不 import agent 层——与
 * build-actors 同款约束）；对 state 只读（仅维护上述两件缓存），不推进
 * 任何基线。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BuildActorStore } from './build-actors.js';
import type { RawSourceSnapshot } from './raw-source-snapshot.js';
import { isPermissionDeniedSourcePlaceholder, isUnresolvedSyncedReferencePlaceholder } from './source-availability.js';
import { isBlankWorkbookPlaceholder } from './blank-csv-coverage.js';
import { contentResourceHash } from './evidence-locator.js';
import { parseStdHeader } from './standard-kb-store.js';
import { MAX_STANDARD_DOC_BYTES } from './standard-doc-limits.js';

// ============================================================================
// P0.2b：staging 草稿指纹缓存与源验证短缓存（工具侧 I/O 减负）
// ============================================================================

/** 标准头解析结果（与 parseStdHeader 同形）。 */
export type StandardDocHeader = ReturnType<typeof parseStdHeader>;

/** 一篇 staging 草稿的只读指纹（清单哈希、标准头、体量）。 */
export interface StagingDraftFingerprint {
  /** POSIX 相对路径（相对 staging/docs） */
  path: string;
  /** 与 stagingDraftEntries 同口径：contentResourceHash(全文 UTF-8 解码) */
  contentHash: string;
  stdHeader: StandardDocHeader;
  /** stat.size（符号链接取目标文件大小；不可得时为 0） */
  size: number;
  /** 符号链接条目：永不入缓存（lstat 身份描述的是链接自身，不是目标内容） */
  symlink: boolean;
}

/** 缓存条目：指纹 + lstat 身份 + 稳定期标记（判据见 readStagingDocFingerprint）。 */
export interface StagingDraftFingerprintEntry extends StagingDraftFingerprint {
  identity: { mtimeNs: bigint; ctimeNs: bigint; size: bigint; ino: bigint };
  settled: boolean;
}

export type StagingDraftFingerprintCache = Map<string, StagingDraftFingerprintEntry>;

/** readVerified 的返回形态（RawSourceSnapshot.readVerified）。 */
export type VerifiedSourceRead = ReturnType<RawSourceSnapshot['readVerified']>;

export interface SourceProbeCacheEntry {
  /** 登记时刻（Date.now()） */
  at: number;
  verified: VerifiedSourceRead;
  /** 估算占用字节（主文档 + 附件文本长度），用于总量上限淘汰 */
  bytes: number;
}

export type SourceProbeCache = Map<string, SourceProbeCacheEntry>;

/**
 * 时钟粒度稳定期：文件 mtime 距读取时刻不足该窗口时，产生该时间戳的时钟
 * tick 可能尚未结束——同一 tick 内的同长度二次写入无法被 stat 区分。只有
 * 当读取时刻已超出 mtime 一个稳定期，此后的任何写入都必然落在更晚的 tick
 * （mtime/ctime 必变），该指纹身份才可被信任复用（settled）。取 100ms：
 * 覆盖 Windows 默认 15.6ms 时钟中断与 Linux HZ=100 的 10ms jiffies 粒度。
 */
export const STAGING_FINGERPRINT_SETTLE_MS = 100;

/** 只读元数据探测的源验证结果 TTL（ms）：仅消除同秒级连续调用的重复读盘。 */
export const SOURCE_PROBE_TTL_MS = 3_000;

/** 源验证缓存总量上限（估算字节）；超出时淘汰最早登记的条目。 */
export const SOURCE_PROBE_MAX_BYTES = 64 * 1024 * 1024;

/** 草稿指纹缓存所需的最小 state 面。 */
export interface StagingDraftStateLike {
  stagingRoot: string;
  draftFingerprints?: StagingDraftFingerprintCache;
}

/** 源验证缓存所需的最小 state 面。 */
export interface SourceProbeStateLike {
  knowledgeBaseRoot: string;
  snapshot: RawSourceSnapshot;
  sourceProbes?: SourceProbeCache;
}

function sameIdentity(a: StagingDraftFingerprintEntry['identity'], b: fs.BigIntStats): boolean {
  return a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size && a.ino === b.ino;
}

function fingerprintSettled(mtimeNs: bigint, now: number): boolean {
  // 系统时钟回拨使差值为负 → 永不稳定 → 每次重读（安全回退）。
  return BigInt(Math.trunc(now)) * 1_000_000n - mtimeNs >= BigInt(STAGING_FINGERPRINT_SETTLE_MS) * 1_000_000n;
}

function readDraftFingerprint(absPath: string, relPath: string, symlink: boolean, lstat: fs.BigIntStats): StagingDraftFingerprint {
  const text = fs.readFileSync(absPath, 'utf-8');
  let size = Number(lstat.size);
  if (symlink) {
    try { size = fs.statSync(absPath).size; } catch { size = 0; }
  }
  return { path: relPath, contentHash: contentResourceHash(text), stdHeader: parseStdHeader(text), size, symlink };
}

/**
 * 读取一篇草稿的指纹，命中缓存时不读全文、不重算哈希：
 * - 符号链接：直接读取（不入缓存）；
 * - fresh：权威路径（发布候选哈希 / 审查回执绑定）强制重读并刷新缓存；
 * - 命中判据：lstat 身份四元组逐一相等，且身份已过稳定期（见
 *   STAGING_FINGERPRINT_SETTLE_MS）；未过稳定期的缓存项不就地晋升（F03：
 *   同 tick 内同长度覆写无法被 stat 区分，未在稳定期后重读过的哈希不可信），
 *   复查时一律重读并按当前时刻重新判定 settled。
 */
export function readStagingDocFingerprint(
  state: StagingDraftStateLike,
  absPath: string,
  relPath: string,
  options: { fresh?: boolean; lstat?: fs.BigIntStats } = {},
): StagingDraftFingerprint {
  const lstat = options.lstat ?? fs.lstatSync(absPath, { bigint: true });
  const symlink = lstat.isSymbolicLink();
  const now = Date.now();
  const cache = state.draftFingerprints ?? (state.draftFingerprints = new Map());
  if (!options.fresh && !symlink) {
    const cached = cache.get(relPath);
    if (cached && cached.settled && sameIdentity(cached.identity, lstat)) return cached;
  }
  const fingerprint = readDraftFingerprint(absPath, relPath, symlink, lstat);
  if (symlink) {
    cache.delete(relPath);
    return fingerprint;
  }
  const entry: StagingDraftFingerprintEntry = {
    ...fingerprint,
    identity: { mtimeNs: lstat.mtimeNs, ctimeNs: lstat.ctimeNs, size: lstat.size, ino: lstat.ino },
    settled: fingerprintSettled(lstat.mtimeNs, now),
  };
  cache.set(relPath, entry);
  return entry;
}

/** 写工具落盘/删除后调用：对应路径的下一次读取必须重算指纹。 */
export function invalidateStagingDocFingerprint(state: StagingDraftStateLike, relPath: string): void {
  state.draftFingerprints?.delete(relPath);
}

export interface CollectStagingDraftsOptions {
  /** 跳过缓存强制重读（权威路径），并刷新缓存 */
  fresh?: boolean;
  /** 路径合规校验（与发布门同口径）：抛错的路径不读取、不计入 */
  validatePath?: (docPath: string) => void;
  /** 单个条目不可读（ readdir 后被删、权限等）时跳过而非抛错——只读预览用；
   * 缺省抛错（与旧 stagingDraftEntries 的 fail-closed 一致） */
  skipUnreadable?: boolean;
}

/**
 * 遍历 staging/docs 全部 .md 草稿并返回指纹（按路径字节序排序，空库为空
 * 数组）。目录项经 lstat 判别：符号链接目录不进入（与旧行为一致），名为
 * *.md 的符号链接按目标内容读取并标 symlink（清单哈希沿用旧行为；覆盖
 * 事实收集按发布门口径剔除）。
 */
export function collectStagingDraftFingerprints(
  state: StagingDraftStateLike,
  options: CollectStagingDraftsOptions = {},
): StagingDraftFingerprint[] {
  const entries: StagingDraftFingerprint[] = [];
  const docsDir = path.join(state.stagingRoot, 'docs');
  const visit = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const relPath = `${prefix}${name}`;
      const child = path.join(dir, name);
      let lstat: fs.BigIntStats;
      try {
        lstat = fs.lstatSync(child, { bigint: true });
      } catch (error) {
        if (options.skipUnreadable) continue;
        throw error;
      }
      if (lstat.isSymbolicLink()) {
        if (!name.endsWith('.md')) continue;
        try {
          entries.push(readStagingDocFingerprint(state, child, relPath, { lstat }));
        } catch (error) {
          if (!options.skipUnreadable) throw error;
        }
        continue;
      }
      if (lstat.isDirectory()) {
        visit(child, `${relPath}/`);
        continue;
      }
      if (!name.endsWith('.md')) continue;
      if (options.validatePath) {
        try { options.validatePath(relPath); } catch { continue; }
      }
      try {
        entries.push(readStagingDocFingerprint(state, child, relPath, { fresh: options.fresh, lstat }));
      } catch (error) {
        if (!options.skipUnreadable) throw error;
      }
    }
  };
  visit(docsDir, '');
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // 全量遍历（未经路径过滤）时顺带清理已不存在路径的缓存项；经
  // validatePath 过滤的遍历看不到被过滤的文件，不做清理以免反复失效。
  if (!options.validatePath && state.draftFingerprints && state.draftFingerprints.size > entries.length) {
    const present = new Set(entries.map((entry) => entry.path));
    for (const relPath of [...state.draftFingerprints.keys()]) {
      if (!present.has(relPath)) state.draftFingerprints.delete(relPath);
    }
  }
  return entries;
}

/**
 * 只读元数据探测用的源验证：TTL 内同一 state 复用上一次 readVerified 结果
 * （命中不再读盘/重算源哈希）。失败不缓存（下一次重新实时核验）。仅供
 * manifest 条目装配与覆盖事实收集；读正文工具与发布核验不经过本函数。
 */
export function probeVerifiedSource(state: SourceProbeStateLike, objToken: string): VerifiedSourceRead {
  const cache = state.sourceProbes ?? (state.sourceProbes = new Map());
  const now = Date.now();
  let total = 0;
  for (const [key, entry] of cache) {
    // F03：时钟回拨（now < entry.at）使 TTL 永不自然过期，同样视为失效重读。
    if (now - entry.at > SOURCE_PROBE_TTL_MS || now < entry.at) cache.delete(key);
    else total += entry.bytes;
  }
  const hit = cache.get(objToken);
  if (hit) return hit.verified;
  const verified = state.snapshot.readVerified(state.knowledgeBaseRoot, objToken);
  const bytes = verified.content.length + verified.attachments.reduce((sum, item) => sum + item.content.length, 0);
  cache.set(objToken, { at: now, verified, bytes });
  total += bytes;
  // Map 按插入序迭代：超限时淘汰最早登记者（最接近过期）。
  for (const [key, entry] of cache) {
    if (total <= SOURCE_PROBE_MAX_BYTES) break;
    cache.delete(key);
    total -= entry.bytes;
  }
  return verified;
}

/** 清空源验证缓存（源被改写后需要立即让只读探测反映实时状态时使用）。 */
export function clearSourceProbeCache(state: SourceProbeStateLike): void {
  state.sourceProbes?.clear();
}

// ============================================================================
// 覆盖判定（预览 = 发布门）
// ============================================================================

/** 覆盖判定所需的最小 state 面（BuildRunState 的结构化子集；只读）。 */
export interface CoverageBuildStateLike extends StagingDraftStateLike, SourceProbeStateLike {
  mode: 'full' | 'incremental';
  workset: Map<string, unknown>;
  finishInfo: { skipped: Array<{ objToken: string; reason: string }> } | null;
  unitDone?: Map<string, { skipped: Array<{ objToken: string; reason: string }> }>;
}

/** 覆盖判定的输入集合：发布门与预览都以同一形态喂给同一纯函数。 */
export interface WorksetCoverageSets {
  /** 工作集 token（迭代顺序即发布门 issue 顺序） */
  worksetTokens: Iterable<string>;
  /** 被 staging 草稿头 sources 引用（在快照内且非占位）的 token */
  referenced: ReadonlySet<string>;
  /** 已登记跳过（unitDone ∪ finishInfo ∪ 权限占位自动跳过） */
  skipped: ReadonlySet<string>;
  /** 空白工作簿占位 */
  blankWorkbooks: ReadonlySet<string>;
  /** 未展开同步引用占位 */
  unresolvedReferences: ReadonlySet<string>;
}

/**
 * 工作集未覆盖源判定（发布门 source_not_covered 的唯一真相）：
 * 既未被引用、也不在 skipped/空白/未展开引用中的工作集 token。
 * validateStagingDocs 与预览共用本函数，保证「预览=发布时拒绝」。
 */
export function uncoveredWorksetTokens(sets: WorksetCoverageSets): string[] {
  const uncovered: string[] = [];
  for (const token of sets.worksetTokens) {
    if (sets.referenced.has(token) || sets.skipped.has(token)
      || sets.blankWorkbooks.has(token) || sets.unresolvedReferences.has(token)) continue;
    uncovered.push(token);
  }
  return uncovered;
}

/**
 * 只读收集覆盖判定事实（构建中途可随时调用）：
 * - 占位扫描口径与 validateStagingDocs 相同（权限 40403 / 空白工作簿 /
 *   未展开引用；权限占位按发布时自动登记跳过等价排除，不落盘）；
 * - staging docs 头扫描口径与发布门一致（跳过符号链接/非 md/路径非法/
 *   超限/无头文件的来源贡献）；
 * - 源核验失败（构建期间被改等）按普通源降级，不让预览抛错——
 *   发布门另有 source_changed_during_build 独立拦截。
 *
 * W3（P0.2b）：源核验经 probeVerifiedSource 短缓存、草稿头经指纹缓存，
 * 与同轮 build_manifest 的重复读盘合并；判定口径不变。
 */
export function gatherWorksetCoverageFacts(
  state: CoverageBuildStateLike,
  validatePath?: (docPath: string) => void,
): WorksetCoverageSets {
  const permissionDenied = new Set<string>();
  const blankWorkbooks = new Set<string>();
  const unresolvedReferences = new Set<string>();
  for (const [token] of state.workset) {
    if (!state.snapshot.has(token)) continue;
    try {
      const source = probeVerifiedSource(state, token);
      const denied = isPermissionDeniedSourcePlaceholder(source.content);
      const blank = !denied && source.entry.objType === 'sheet' && isBlankWorkbookPlaceholder(source);
      const referenceOnly = !denied && source.entry.objType === 'docx'
        && isUnresolvedSyncedReferencePlaceholder(source.content);
      if (denied) permissionDenied.add(token);
      if (blank) blankWorkbooks.add(token);
      if (referenceOnly) unresolvedReferences.add(token);
    } catch { /* 只读预览：源无法核验时不作占位处理，发布门另行拦截 */ }
  }
  const referenced = new Set<string>();
  for (const doc of collectStagingDraftFingerprints(state, { validatePath, skipUnreadable: true })) {
    // 单文件不可读/超限/无标准头的草稿不贡献来源引用（与发布门同口径）。
    if (doc.symlink || doc.size > MAX_STANDARD_DOC_BYTES || !doc.stdHeader) continue;
    for (const token of doc.stdHeader.sources) {
      if (state.snapshot.has(token) && !permissionDenied.has(token)
        && !blankWorkbooks.has(token) && !unresolvedReferences.has(token)) {
        referenced.add(token);
      }
    }
  }
  const skipped = new Set<string>();
  for (const report of state.unitDone?.values() ?? []) {
    for (const item of report.skipped) skipped.add(item.objToken);
  }
  for (const item of state.finishInfo?.skipped ?? []) skipped.add(item.objToken);
  for (const token of permissionDenied) skipped.add(token);
  return { worksetTokens: [...state.workset.keys()], referenced, skipped, blankWorkbooks, unresolvedReferences };
}

/** 真遗漏条目：objToken + 标题 + 缺口成因。 */
export interface UncoveredWorksetSource {
  objToken: string;
  title: string;
  /** processed_not_referenced：覆盖项已处置但无 sources 引用（补来源或 skipped）；
   * unassigned：无任何在途写作分配负责该源。 */
  reason: 'processed_not_referenced' | 'unassigned';
}

/**
 * 未覆盖源分类：真遗漏 vs 在途写作。
 * 在途判定：存在「活跃分配 + 已确认写者 + 未提交交接」的写作任务——
 * 交接回执（build_handoff_submit）是子任务的收尾动作，已交接的持有者
 * 视为已完成，其残留分配不再抑制预览（实测 b_20261105233621：已接受
 * 任务的分配长期保持 active，Leader 需显式收回）。
 */
export function classifyUncoveredSources(input: {
  uncovered: readonly string[];
  snapshot: RawSourceSnapshot;
  actorStore: BuildActorStore | null;
  coverageSourceIds: ReadonlySet<string>;
}): { trueGaps: UncoveredWorksetSource[]; inFlightCount: number } {
  let liveWriterPresent = false;
  if (input.actorStore) {
    const handoffAuthors = new Set(input.actorStore.listReceipts()
      .filter((receipt) => receipt.kind === 'handoff').map((receipt) => receipt.authorTaskId));
    for (const assignment of input.actorStore.listAssignments()) {
      if (assignment.status !== 'active' || handoffAuthors.has(assignment.ownerTaskId)) continue;
      const actor = input.actorStore.lookupActor(assignment.ownerTaskId);
      if (actor && actor.status === 'confirmed'
        && input.actorStore.roleToolset(actor.role)?.canWriteDocs) {
        liveWriterPresent = true;
        break;
      }
    }
  }
  const trueGaps: UncoveredWorksetSource[] = [];
  let inFlightCount = 0;
  for (const token of input.uncovered) {
    const title = input.snapshot.get(token)?.title ?? token;
    if (input.coverageSourceIds.has(token)) {
      trueGaps.push({ objToken: token, title, reason: 'processed_not_referenced' });
      continue;
    }
    if (liveWriterPresent) {
      inFlightCount += 1;
      continue;
    }
    trueGaps.push({ objToken: token, title, reason: 'unassigned' });
  }
  return { trueGaps, inFlightCount };
}

/** knowledge-draft.json 的覆盖项 → 已处置源集合（processed 判定输入）。 */
export function coverageSourceIdsOf(
  draft: { coverage?: ReadonlyArray<{ sourceRef?: { sourceId?: unknown } }> } | null,
): Set<string> {
  return new Set((draft?.coverage ?? []).flatMap((item) =>
    typeof item.sourceRef?.sourceId === 'string' ? [item.sourceRef.sourceId] : []));
}

/** 发布就绪预览（manifest/checkpoint/拒绝随附同形）。计数项缺省不出现。 */
export interface PublishReadinessPreview {
  uncoveredWorksetSources: UncoveredWorksetSource[];
  inFlightWorksetSourceCount: number;
  openBlockingIssues?: number;
  identityGapCount?: number;
  pendingIndependentReviewPaths?: number;
  stageBlockedPaths?: number;
  note: string;
}

/** 组合入口：事实收集 → 共用判定 → 真遗漏/在途分类 → 计数。只读。 */
export function computePublishReadiness(input: {
  state: CoverageBuildStateLike;
  actorStore: BuildActorStore | null;
  coverageSourceIds: ReadonlySet<string>;
  validatePath?: (docPath: string) => void;
  counts?: { openBlockingIssues?: number; identityGapCount?: number; pendingIndependentReviewPaths?: number; stageBlockedPaths?: number };
}): PublishReadinessPreview {
  const facts = gatherWorksetCoverageFacts(input.state, input.validatePath);
  const uncovered = uncoveredWorksetTokens(facts);
  const { trueGaps, inFlightCount } = classifyUncoveredSources({
    uncovered,
    snapshot: input.state.snapshot,
    actorStore: input.actorStore,
    coverageSourceIds: input.coverageSourceIds,
  });
  return {
    uncoveredWorksetSources: trueGaps,
    inFlightWorksetSourceCount: inFlightCount,
    ...(input.counts?.openBlockingIssues !== undefined ? { openBlockingIssues: input.counts.openBlockingIssues } : {}),
    ...(input.counts?.identityGapCount !== undefined ? { identityGapCount: input.counts.identityGapCount } : {}),
    ...(input.counts?.pendingIndependentReviewPaths !== undefined ? { pendingIndependentReviewPaths: input.counts.pendingIndependentReviewPaths } : {}),
    ...(input.counts?.stageBlockedPaths !== undefined ? { stageBlockedPaths: input.counts.stageBlockedPaths } : {}),
    note: 'uncoveredWorksetSources 是当前确认的缺口（已剔除仍在写作中的来源：覆盖项已处置却无 sources 引用，或无任何在途写作分配）；inFlightWorksetSourceCount 是仍在写作中的未覆盖源。发布以 build_request_publish 实时校验为准。',
  };
}
