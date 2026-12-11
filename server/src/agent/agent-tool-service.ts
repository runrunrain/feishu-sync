/**
 * AgentToolService — 工具规格下发与执行（设计 §7 / §9.6）
 *
 * server 层权威：/api/agent-internal/* 校验 X-Agent-Run-Token → 取运行
 * 上下文 → 工具名必须在 allowedTools → 所有路径经 PathGuard。模式切换
 * 会使旧令牌立即失效（进程重启并换发新令牌）。
 *
 * Work 写操作审计：<dataRoot>/agent/audit/<sessionId>.jsonl（时间、工具、
 * 路径、字节数、结果——不记录正文与凭据）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createChatAttachmentFamily } from './tools/chat-attachment-family.js';
import { isBlankWorkbookPlaceholder, reconcileBlankCsvCoverage } from '../kb/blank-csv-coverage.js';
import {
  collectStagingDraftFingerprints,
  computePublishReadiness,
  invalidateStagingDocFingerprint,
  probeVerifiedSource,
  type PublishReadinessPreview,
  type SourceProbeCache,
  type StagingDraftFingerprintCache,
} from '../kb/publish-readiness.js';
import { sourceChangeBaseline, summarizeSourceChanges, type SourceChangeBaseline } from '../kb/source-change-summary.js';
import { renderCsvTableImport } from '../kb/csv-table-import.js';
import { MAX_STANDARD_DOC_BYTES } from '../kb/standard-doc-limits.js';
import { repairRelativeMdLinks, findMissingRelativeMdTargets } from '../kb/link-repair.js';
import { verifiedEvidenceKey } from '../kb/verified-evidence.js';
import { annotateRawReadPage, skipBlankCsvContinuation, type BlankCsvSkip } from '../kb/csv-read-compact.js';
import { checkDraftCountClaims } from '../kb/mechanical-precheck.js';
import { isPermissionDeniedSourcePlaceholder, isUnresolvedSyncedReferencePlaceholder } from '../kb/source-availability.js';
import {
  atomicWriteFile,
  listDirInside,
  PathGuardError,
  removeFileInside,
  resolveInside,
} from './path-guard.js';
import {
  KB_DELETE_DOC_SPEC,
  KB_FINISH_SPEC,
  KB_GET_PLAN_SPEC,
  KB_GREP_SPEC,
  KB_READ_SPEC,
  KB_SEARCH_SPEC,
  KB_SUBMIT_PLAN_SPEC,
  KB_SUBMIT_REVIEW_SPEC,
  KB_UNIT_DONE_SPEC,
  KB_WRITE_DOC_SPEC,
  KB_EDIT_DOC_SPEC,
  KB_TOOL_SCHEMA_SPEC,
  KB_READ_BATCH_SPEC,
  BUILD_MANIFEST_SPEC,
  BUILD_ASSIGN_OUTPUT_SPEC,
  BUILD_REVOKE_OUTPUT_SPEC,
  BUILD_HANDOFF_SUBMIT_SPEC,
  BUILD_HANDOFF_LIST_SPEC,
  BUILD_ISSUES_SUBMIT_SPEC,
  BUILD_ISSUES_LIST_SPEC,
  BUILD_CHECKPOINT_SPEC,
  BUILD_REGISTER_MIGRATIONS_SPEC,
  BUILD_REQUEST_PUBLISH_SPEC,
  V2_LEADER_TOOLS,
  DRAFT_LIST_SPEC,
  DRAFT_READ_SPEC,
  DRAFT_SEARCH_SPEC,
  RAW_LIST_SPEC,
  RAW_LINKS_SPEC,
  RAW_COMMENTS_SPEC,
  RAW_READ_IMAGE_SPEC,
  RAW_READ_SPEC,
  RAW_CSV_CELLS_SPEC,
  RAW_CSV_FIND_SPEC,
  RAW_SEARCH_SPEC,
  WS_EDIT_SPEC,
  WS_LS_SPEC,
  WS_MKDIR_SPEC,
  WS_READ_SPEC,
  WS_SEARCH_SPEC,
  WS_WRITE_SPEC,
} from './tool-specs.js';
import { TASK_TOOL_FAMILY_NAME } from './tool-specs.js';
import { RawSourceSnapshot, collectSourceCandidates } from '../kb/raw-source-snapshot.js';
import { StandardKbStore, parseStdHeader, stripStdHeader } from '../kb/standard-kb-store.js';
import { KbVersionStore } from '../kb/kb-version-store.js';
import { visionDescriptionImproved, visionDescriptionVersion } from '../kb/vision-description-version.js';
import { sourceContentsChanged, withSourceComparisonBaseline } from '../kb/source-comparison.js';
import { finalDraftEvidenceScopePaths } from '../kb/progressive-knowledge-draft.js';
import { objectMigrationGaps, validateObjectMigrationRegistration } from '../kb/object-migration-reconciliation.js';
import {
  computePayloadHash,
  computeReviewSubjectHash,
  coverageReasonImpliesKnowledgeTransfer,
  KNOWLEDGE_OBJECT_TYPES,
  KNOWLEDGE_RELATION_TYPES,
  type BodyRange,
  type BusinessStatus,
  type Claim,
  type CoverageItem,
  type Evidence,
  type EvidenceSelector,
  type KnowledgeObject,
  type KnowledgeObjectType,
  type KnowledgeRelation,
  type KnowledgeRelationType,
  type ObjectMigration,
  type Presentation,
  type ReviewStatus,
} from '../kb/knowledge-schema.js';
import {
  contentResourceHash,
  describeRegisteredReceipts,
  csvNonEmptyColumnLabels,
  csvWindowSerializedEstimate,
  parseCsvRecords,
  resolveSelector,
  selectorIdentityKey,
  verifyEvidence,
  type EvidenceReadReceipt,
  type EvidenceResource,
  type SelectorResolution,
  type SelectorResolutionFailure,
} from '../kb/evidence-locator.js';
import {
  IMAGE_RESOURCE_PREFIX,
  WORKBOOK_RESOURCE_PREFIX,
  collectImageEvidenceResources,
  imageResourceStatuses,
  loadWorkbookEvidenceResource,
  type ImageResourceStatus,
} from '../kb/evidence-resources.js';
import { computeCandidateHash, type ReviewIssue, type ReviewReport } from '../kb/orchestration-contracts.js';
import { lineDiff } from '../kb/line-diff.js';
import {
  REVIEW_DEP_DECLARATION,
  REVIEW_DEP_DECLARATION_SCOPE,
  DOCUMENT_DECLARATION_SCOPE,
  REVIEW_DEP_SOURCE_SNAPSHOT,
  REVIEW_DEP_WORKFLOW_RULES,
  currentPathCandidateBinding,
  resolveCurrentReviewDependencies,
  scopedReviewDeclarationHash,
  collectAuthorityValidatedReports,
  missingScopedPassReviewPaths,
  REVIEW_DEP_SUBJECT_PREFIX,
  reviewSubjectDigest,
  receiptSubjectMatches,
  scopedKnowledgeDeclarationHash,
  standardReviewSubjectResolver,
  type ReviewDependencyValues,
} from '../kb/review-authority.js';
import { getKbQueryService, QueryError } from '../kb/search/kb-query-service.js';
import { sourceVersionWarning } from '../kb/search/query-metadata.js';
import { splitAnchor } from '../kb/search/outline.js';
import { hashImageFile, inlineImageBlocks, resolveSourceImages, extractWhiteboardBypassTexts, type ImageDescriptionLike, type WhiteboardTextMap } from '../kb/source-images.js';
import type { PathClaims } from '../kb/path-claims.js';
import {
  BuildActorError,
  BuildActorStore,
  deriveIdempotencyKey,
  V2_CHILD_READ_TOOLS,
  type CredentialKind,
  type ReviewReceipt,
  type RevisionFallback,
} from '../kb/build-actors.js';
import type { BuildUnit } from '../kb/build-units.js';
import type { ImageDescription } from './vision/vision-describer.js';
import { matchGlob, parseSearchQuery } from '../kb/kb-search.js';
import { rawFallbackTerms, scoreRawFallback, scoreRawText } from '../kb/raw-search-score.js';
import {
  renderSourceLinksBlock,
  resolveSourceLinks,
  SOURCE_LINKS_PAGE_LIMIT,
  type IncomingLinkEdgeRow,
  type ResolvedSourceLink,
  type SourceLinkEdgeRow,
} from '../kb/source-links.js';
import { hasEditorialHistory, hasSourceMetadata } from '../kb/body-policy.js';
import type {
  AgentRunContext,
  AgentRunKind,
  AgentToolSpec,
  RawSourceSnapshotEntry,
  KbBuildReportIssue,
} from '../types/agent-knowledge.js';
import { toolsForRunKind } from '../types/agent-knowledge.js';
import type { DocumentRecord } from '../types/index.js';
import type { SourceCommentMetaRow, SourceCommentRow } from '../modules/local-map-store.js';

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details?: Record<string, unknown>;
}

export class ToolError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * P1.3（kb-build-optimization-v2 W3）：交接前置检查——本人有效 doc 分配的
 * 目标文档中，最新问题清单里仍处登记时状态（正文哈希 + 声明哈希与
 * originBinding 完全一致，即登记后未被触碰）的 blocking 问题。只读：
 * 不改清单、不改分配、不推进任何门禁计数。
 */
function untouchedBlockingIssuesForActor(store: BuildActorStore, nativeTaskId: string): Array<{
  issueKey: string; targetPath: string; draftLocation: string | null; description: string;
}> {
  const targets = new Set(store.listAssignments()
    .filter((assignment) => assignment.ownerTaskId === nativeTaskId && assignment.status === 'active' && assignment.targetKind === 'doc')
    .flatMap((assignment) => assignment.targets));
  if (targets.size === 0) return [];
  const latest = store.listIssueLists().at(-1);
  if (!latest) return [];
  const untouched: Array<{ issueKey: string; targetPath: string; draftLocation: string | null; description: string }> = [];
  for (const issue of latest.issues) {
    if (issue.severity !== 'blocking' || !issue.targetPath || !targets.has(issue.targetPath)) continue;
    if (!issue.originBinding) continue;
    const current = currentPathCandidateBinding(store.stagingRoot, issue.targetPath)
      ?? bodyOnlyPathBinding(store.stagingRoot, issue.targetPath);
    if (current && current.docHash === issue.originBinding.docHash
      && current.declarationHash === issue.originBinding.declarationHash) {
      untouched.push({ issueKey: issue.issueKey, targetPath: issue.targetPath, draftLocation: issue.draftLocation, description: issue.description });
    }
  }
  return untouched;
}

/** P1.3（W3）：草稿尚无声明文件（knowledge-draft.json 不存在）时
 * currentPathCandidateBinding 返回 null；此时以正文哈希 + 固定声明哨兵构造
 * 候选绑定，使「登记后正文是否被触碰」仍可判定。路径逃逸或文件缺失返回 null。 */
const NO_DECLARATIONS_SENTINEL = 'no-declarations';
function bodyOnlyPathBinding(stagingRoot: string, docPath: string): { docHash: string; declarationHash: string } | null {
  try {
    const docsDir = path.resolve(stagingRoot, 'docs');
    const file = path.resolve(docsDir, docPath);
    if (!file.startsWith(`${docsDir}${path.sep}`)) return null;
    if (fs.existsSync(path.join(stagingRoot, 'knowledge-draft.json'))) return null; // 有声明文件时以真实绑定为准
    return { docHash: contentResourceHash(fs.readFileSync(file, 'utf8')), declarationHash: NO_DECLARATIONS_SENTINEL };
  } catch {
    return null;
  }
}

/** P1-S4（§2.4）：raw_links 双向各方向返回上限。 */
const RAW_LINKS_LIMIT = 200;

export interface BuildRunState {
  /** 冻结构建门禁；旧检查点缺失时调用方须按严格模式处理。 */
  gatePolicy?: import('../kb/gate-policy.js').GatePolicy;
  progressiveBlocked?: Map<string, { key: string; groups: Array<{ code: string; count: number; examples: string[] }>; at: string }>;
  /** 内存中仅记录本进程写时校验并落盘成功的证据；重启后回退完整校验。 */
  verifiedEvidence?: Set<string>;
  /** P0.2b：staging 草稿指纹缓存（路径 → lstat 身份 + 清单哈希 + 标准头）；写工具落盘后失效。 */
  draftFingerprints?: StagingDraftFingerprintCache;
  /** P0.2b：只读元数据探测（build_manifest / 覆盖事实）的源验证短缓存；读正文与发布核验不经过。 */
  sourceProbes?: SourceProbeCache;
  validationWarnings?: KbBuildReportIssue[];
  knowledgeBaseRoot: string;
  snapshot: RawSourceSnapshot;
  /** F3-R07：工作集语义（objToken → 变更类型；full = 全量重建） */
  mode: 'full' | 'incremental';
  /** 工作集（objToken → 变更类型；full 时含快照全部源，changeType='rebuild'） */
  workset: Map<string, 'added' | 'changed' | 'rebuild'>;
  stagingRoot: string;
  /** 校验拒绝后短期复用正文；仅内存，不参与发布或检查点。 */
  failedWriteAttempts?: Map<string, { owner: string; path: string; args: Record<string, unknown>; expiresAt: number }>;
  /** Ephemeral, verified baseline for compact incremental reading hints. */
  sourceChangeBaseline?: SourceChangeBaseline;
  /** kb_write_doc 写入时同步更新（标题/摘要/标签，manifest 生成用） */
  docMeta?: Map<string, { title: string; summary: string; tags: string[]; sources: string[] }>;
  finishInfo: { summary: string; skipped: Array<{ objToken: string; reason: string }>; docMerges?: Array<{ path: string; mergedInto: string[] }> } | null;
  /** 受旧源变动影响的现存草稿必须显式重写，不能借旧sources声明冒充更新。 */
  requiredRewrites?: Set<string>;
  /** 继续构建时，未受影响的旧文档须保留，或经显式合并继承全部来源。 */
  preservedDocs?: Map<string, string[]>;
  /** 完整写入/删除草稿或提交进度后原子保存检查点。 */
  onCheckpoint?: () => void;
  writtenPaths?: Set<string>;
  /** Pinned previous release, used to reject invented merge origins before kb_finish commits. */
  baseDocPaths?: Set<string>;
  /**
   * F3-R08：不可恢复毒化标记。raw_read/raw_search 命中
   * source_changed_during_build 后置位；后续每个 batch 结束与发布前都
   * 检查——模型不得用 skip/finish 绕过，构建必须以同码失败终止。
   */
  poisoned?: { code: string; message: string };
  /**
   * S4（§4.4）：并行构建共享状态。所有 worker 共享同一 BuildRunState；
   * units/unitDone/claims 由 KbBuildService 在 running 前初始化。
   */
  units?: BuildUnit[];
  /** 逐单元完成上报（kb_unit_done；重复调用以最后一次为准） */
  unitDone?: Map<string, { summary: string; skipped: Array<{ objToken: string; reason: string }> }>;
  /** 构建内路径认领：worker 上下文写工具先 claim，收尾轮不受限 */
  claims?: PathClaims;
  /** S3：preflight 图片描述（objToken → src → 描述/不可用标记） */
  imageDescriptions?: Map<string, Map<string, ImageDescription>>;
  /** S3：本次构建 vision 是否就绪（未就绪且未命中的图片插 unavailable 标记，U5） */
  visionReady?: boolean;
  /**
   * P0-S7（设计 §5.6 + 任务 4）：preflight 白板旁路文字（objToken → src →
   * 抽取结果，仅非空文字）。raw_read 内联 <whiteboard_text>；命中者跳过
   * vision 识图（省额度，svg/raw 同规则）。
   */
  whiteboardTexts?: Map<string, WhiteboardTextMap>;
  /** T3（A 案 §6.2）：knowledge-draft.json 内存缓存（真相在文件；首次访问加载） */
  knowledgeDraft?: KnowledgeDraftFile;
  /** diting S-F01：构建级知识声明互斥队列尾（同 build 的「读取声明→
   * 复核→提交」临界区排队串行；跨 build 不互斥——worker 共享同一
   * BuildRunState，锁住在 state 上即构建级）。 */
  knowledgeDeclarationQueue?: Promise<unknown>;
  /** T3（A 案 §7.2）：organization-plan.json 内存缓存 */
  organizationPlan?: OrganizationPlanFile;
  /** T3（A 案 §5.3）：read-receipts.jsonl 内存镜像（真相在文件；首次访问加载） */
  readReceipts?: ReadReceiptRecord[];
  /**
   * v2 编排（设计 v2 §4/§8/§11）：成果权限账本与发布管线。集成者在
   * runPipeline 的 pi-amagi 分支 running 前初始化；旧模式（legacy）
   * 不设置，行为不变。token 级 credential 在 RunContextOptions.orchestration。
   */
  v2?: {
    actorStore: BuildActorStore;
    generation: number;
    /** 发布校验管线（§5.4）；未接线时 build_request_publish 返回 build_publish_not_wired */
    publishHandler?: V2PublishHandler;
  };
  /** v2 冻结 workflow 规则哈希（F08：materializeWorkflowSkill 的 sha256，
  * 即 leaderRun.spec.workflowRevision）。集成者在 runLeaderSupervisedPhase
  * 设置；审查回执依赖绑定与发布核验共用（null = 未提供，见 review-authority）。 */
  v2WorkflowRulesHash?: string | null;
}

/** v2 发布校验管线（§5.4）：锁定候选后由集成者执行全量检查（对象身份/来源
 * 覆盖/引用目标/审查绑定/阻断问题）；返回 accepted 与结果详情。
 *
 * F11 补强：authorityLease = 本次工具调用的 Leader ctx 租约闭包（服务端
 * 内部构造，不经模型 JSON；不携带 token/secret，不落盘不进 checkpoint）。
 * 发布管线在真正指针提交点调用 validate()——token 被撤（取消/换代/收尾
 * 的 revokeToken/revokeSessionTokens）或 ctx 被标记 revoked 后拒绝提交。 */
export interface V2PublishHandler {
  (input: {
    buildId: string;
    generation: number;
    candidateHash: string;
    requestedRevision: string | null;
    summary: string | null;
    skipped?: Array<{ objToken: string; reason: string }>;
    /** F11 补强：ctx 租约闭包（服务端构造；缺省视为无证明，提交点拒绝） */
    authorityLease?: { validate: () => void };
  }): Promise<{ accepted: boolean; result: Record<string, unknown> }>;
}

/** v2 编排运行参数（设计 v2 §3.4/§4）：出现即新模式分支——按任务身份、
 * 输出分配与成果状态判定权限，不借用旧 unit/phase 字段（不伪装 final）。 */
export interface OrchestrationV2Options {
  mode: 'pi-amagi';
  buildId: string;
  generation: number;
  credential: CredentialKind;
  actorStore: BuildActorStore;
  publishHandler?: V2PublishHandler;
}

export interface RunContextOptions {
  runKind: AgentRunContext['runKind'];
  sessionId?: string;
  buildId?: string;
  workspaceRoot?: string;
  /** discuss/work 会话可用的标准库根 */
  outputRoot: string;
  /** discuss/work 会话的原始库根 */
  knowledgeBaseRoot: string;
  buildState?: BuildRunState;
  onEvent?: (event: { phase: 'start' | 'end'; toolName: string; toolCallId?: string; argsSummary: string; resultSummary?: string; isError?: boolean }) => void;
  /**
   * S6：显式覆盖白名单（子任务冻结工具集 = 角色请求 ∩ 父会话模式工具集
   * ∩ 已知工具，由 TaskService 冻结后传入）。仅保留已知工具，并剔除
   * task_* 与 app_command（depth=1 子任务防递归/防自我提权）。
   */
  allowedToolsOverride?: readonly string[];
  /** S6：按族名从 runKind 派生白名单中剔除（编排关闭的会话不下发 task_*）。 */
  disableToolFamilies?: readonly string[];
  /**
   * v2 编排（设计 v2 §3.4/§4）：存在即构建新模式。leader 凭据只有
   * V2_LEADER_TOOLS；child 凭据按 AMAGI 身份逐次校验角色/分配/幂等。
   */
  orchestration?: OrchestrationV2Options;
  /**
   * S4（§4.4）：构建 worker 运行上下文。unit 轮受路径认领与 kb_finish 禁用
   * 约束；final 轮（收尾）不受认领限制、调用 kb_finish。
   */
  worker?: BuildWorkerInfo;
}

/** S4：构建进程的 worker 身份（runKind=build 时存在）。 */
export interface BuildWorkerInfo {
  workerId: string;
  unitId: string | null;
  /** 审查后的定向修订轮；禁止通过删除已登记对象文档绕过重申门禁。 */
  revision?: boolean;
  /** T3（A 案 §7.1/§7.2）：plan=规划轮（可 kb_submit_plan）；review=审查轮
   * （可 kb_submit_review，无草稿写入口）；final=收尾轮。 */
  phase: 'unit' | 'final' | 'plan' | 'review';
}

/** T3（A 案 §5.3）：读取回执记录（staging/<buildId>/read-receipts.jsonl 行）。
 * 模型只能引用回执中的范围；证据声明的 readReceiptId 以此登记为准。 */
export interface ReadReceiptRecord {
  readReceiptId: string;
  buildId: string;
  unitId: string | null;
  toolCallId: string;
  /** computeSourceHash 结果（源包一致性） */
  sourceSnapshotHash: string;
  /** 主文档=objToken；CSV 附件=<objToken>#csv:<文件名> */
  resourceId: string;
  /** 资源本地 1 起始闭区间（本次返回窗口交叠部分） */
  selector: { kind: 'read_range'; lineStart: number; lineEnd: number };
  returnedHash: string;
  truncated: boolean;
}

/** T3（A 案 §6.2）：staging/<buildId>/knowledge-draft.json —— server 维护的
 * 对象/呈现/关系/证据/覆盖声明累积文件。正文真相在 docs/*.md，本文件是
 * 声明真相；同 clientKey 重复提交=更新同一身份（跨路径迁移保留 objectId）。 */
export interface KnowledgeDraftFile {
  schemaVersion: number;
  buildId: string;
  /** diting F02/F06：docs[path].basis 声明坐标基准——'draft' = kb_write_doc
   * markdown 参数坐标（bodyLineOffset = 去头后正文行号 − 参数行号）；
   * 'published' = 从基线 release 复制的托管文档（发布坐标直通，编译器
   * 不重注入锚点）。carriedHash = 复制时的 staging 内容哈希（发布前复核
   * 托管文档未被旧式重写，diting F06）。 */
  docs: Record<string, {
    docId: string;
    revision: number;
    bodyLineOffset?: number;
    basis?: 'draft' | 'published';
    carriedHash?: string;
  }>;
  /** clientKey → objectId（构建内稳定；含已提交声明的全部对象） */
  clientKeys: Record<string, string>;
  /** 证据 clientKey → evidenceId */
  evidenceKeys: Record<string, string>;
  objects: KnowledgeObject[];
  presentations: Presentation[];
  relations: KnowledgeRelation[];
  evidence: Evidence[];
  coverage: CoverageItem[];
  /** toolCallId 幂等账本（进程重启后由文件恢复；A 案 §7.1）。payloadHash
   * （F06）：v2 写入链在原子落盘时记录的稳定语义载荷哈希——崩溃重放
   * 命中同键时必须比较（同载荷才重放；旧账本缺哈希不可盲重放）。 */
  calls: Record<string, {
    path: string;
    at: string;
    draftRevision: number;
    docId: string;
    bytes: number;
    objectIdMap: Record<string, string>;
    evidenceIdMap: Record<string, string>;
    payloadHash?: string;
  }>;
}

/** T3（A 案 §7.2）：staging/<buildId>/organization-plan.json —— 组织计划。
 * planId 构建内稳定，planRevision 随每次接受递增；计划改变后旧 planRevision
 * 的写入拒绝（深度调度校验 T2b 接手）。 */
export interface OrganizationPlanFile {
  schemaVersion: number;
  buildId: string;
  planId: string;
  planRevision: number;
  docs: Array<{ path: string; title: string; summary?: string; docId: string }>;
  objects: Array<{
    clientKey: string;
    objectId: string;
    type: string;
    title: string;
    familyKey: string;
    variantKey: string;
    scopeKey: string;
    scopeText: string;
    canonicalPath: string;
  }>;
  dependencies: Array<{ fromObjectId: string; toObjectId: string; reason?: string }>;
  migrations: Array<{ objectId: string; kind: 'merge' | 'split' | 'remove'; successorObjectIds: string[]; reason: string }>;
  updatedAt: string;
}

export interface InternalRunContext extends AgentRunContext {
  options: RunContextOptions;
  /** 仅内存的当前运行凭据标识；用于旧模式的失败正文隔离，不返回模型。 */
  runToken?: string;
  /** F01（撤销租约）：revokeToken/revokeBySession/revokeByBuild 置位。
   * contexts 表删除只能拦后续 executeTool，拦不住已持 ctx 引用的在途
   * 调用（声明锁排队/异步证据装配中的写入）——在途链在最终落盘与回执
   * 前检查本租约（assertRunLeaseActive）。null = 未撤销。 */
  revokedAt?: number | null;
  revokedScope?: string | null;
}

/** 单次工具请求的调用侧元数据（内部 API 透传；不进模型可见面）。 */
export interface ToolRequestMeta {
  /** T3b-07R：pi 分配的 toolCallId（轮次归属绑定的权威键）。 */
  toolCallId?: string;
  /** v2（设计 v2 §4.1）：桥接从 env 读到的 AMAGI_TASK_ID（受信身份，
   * 经 X-Amagi-Task-Id 头透传；不采信模型参数）。 */
  amagiTaskId?: string;
  /** v2（§4.1）：AMAGI_AGENT（角色一致性校验）。 */
  amagiAgent?: string;
}

/** F03-R1：单次知识声明的授权影响面——装配期（buildKnowledgeDeclaration
 * 对象段）记录，最终同步提交段重核。声明装配含真实 await 让出（工作簿/
 * 图片证据、资源解引用），期间 Leader 可经 assignOutputs/revokeOutputs
 * 转移族归属或撤回旧主路径授权；装配期快照不足以代表提交时点。 */
export interface DeclarationAuthImpact {
  /** 本次声明涉及的全部对象族——新对象入族、既有对象重申（含编辑继承
   * 重申），以及被本次改写移出旧族/未重申删除对象登记的旧族（R2-F03-01：
   * 移出与删除同样改写该族对象面，装配期已过同一族排他检查）；提交期
   * 要求活动持有人仍为空或本人。 */
  familyKeys: string[];
  /** 跨路径重申/迁移：clientKey/三元组命中的既有对象的主定义登记
   * （装配期已过旧主路径/族授权检查）；提交期要求授权仍有效。 */
  crossPathMigrations: Array<{
    clientKey: string;
    objectId: string;
    priorPath: string;
    familyKey: string;
  }>;
}

/** 工具族内单个工具的注册项（S1 工具族注册模型）。 */
export interface AgentToolFamilyTool {
  /** 工具规格。tool-specs.ts 仍是唯一定义源：族只引用 SPEC 常量，不复制。 */
  spec: AgentToolSpec;
  /** 哪些 runKind 可见本工具（决定 createRunContext 白名单成员）。 */
  runKinds: ReadonlyArray<AgentRunKind>;
  /** 执行器：与重构前 dispatch 分支同一实现，同一错误码与错误消息；meta
   * 为内部 API 透传的调用侧元数据（toolCallId 等，可缺省）。 */
  execute: (
    context: InternalRunContext,
    args: Record<string, unknown>,
    meta?: ToolRequestMeta,
  ) => Promise<ToolResult> | ToolResult;
}
/**
 * 工具族：一族相关工具的注册单元。S1 把散置的白名单/dispatch/规格收敛
 * 为族注册；后续切片（S3 raw_read_image、S6 task_*、S10 app_command）
 * 只 registerToolFamily() 追加新族（或新增族文件后一行登记），不再改
 * executeTool 主体。
 */
export interface AgentToolFamily {
  name: string;
  tools: AgentToolFamilyTool[];
}

export interface SheetCsvPathResolver {
  (objToken: string): string[];
}

/**
 * P1-S4（设计 §2.3/§2.4）：引用图查询面——按 objToken 取出边与入边
 * （LocalMapStore source_references 查询；入边含双键并集）。未注入时
 * raw_read 不追加 <source_links>，raw_links 报 references_unavailable。
 */
export interface SourceLinksProvider {
  (objToken: string): { out: SourceLinkEdgeRow[]; in: IncomingLinkEdgeRow[] };
}

/**
 * P2-S4（设计 §5.1）：raw_comments 只读工具的数据源（index.ts 注入
 * LocalMapStore 的按源查询）。meta 为 null = 从未采集（非 docx 或未同步）。
 */
export interface SourceCommentsProvider {
  (objToken: string): { meta: SourceCommentMetaRow | null; comments: SourceCommentRow[] };
}

/**
 * S3：会话侧图片理解支持（结构化接口，VisionDescriber 天然满足）。
 * raw_read 内联已缓存描述；raw_read_image 按需描述。未注入时会话侧
 * 不做内联、raw_read_image 报 vision_unconfigured。S4 构建侧另需
 * describeMany（preflight 预描述）。
 */
export interface VisionDescriberLike {
  status(): Promise<{ state: 'disabled' | 'ready' | 'invalid'; model: string | null; message: string }>;
  lookup(imageHash: string): Promise<string | null>;
  describeOne(file: string, src: string, signal?: AbortSignal): Promise<ImageDescription>;
  describeMany(items: Array<{ file: string; src: string }>, opts: { signal: AbortSignal; onProgress: (p: { done: number; total: number; described?: number; cached?: number; unavailable?: number }) => void; refreshCached?: boolean }): Promise<Map<string, ImageDescription>>;
}

function publishValidationIssues(result: Record<string, unknown> | null): Array<{ path: string; objToken: string; code: string; message: string }> {
  const details = result?.details;
  const raw = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).issues : null;
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 8).filter((item): item is Record<string, unknown> =>
    !!item && typeof item === 'object' && !Array.isArray(item)).map((item) => ({
      path: typeof item.path === 'string' ? item.path : '',
      objToken: typeof item.objToken === 'string' ? item.objToken : '',
      code: typeof item.code === 'string' ? item.code : 'unknown',
      message: typeof item.message === 'string' ? item.message : '',
    }));
}

export class AgentToolService {
  private readonly contexts = new Map<string, InternalRunContext>();
  private readonly stores = new Map<string, StandardKbStore>();
  private readonly sheetCsvPaths: SheetCsvPathResolver;
  private readonly documentsProvider: () => DocumentRecord[];
  private readonly dataRoot: string;
  /** F3-R02：Workspace 动态守卫（当前配置快照）；未注入时不做动态复核 */
  private readonly workspaceGuard?: (workspaceRoot: string) => { ok: true } | { ok: false; code: string; message: string };
  /** S3：会话侧图片理解（raw_read 内联已缓存描述 + raw_read_image 按需描述） */
  private readonly visionDescriber?: VisionDescriberLike;
  /** P1-S4：引用图查询（raw_read 末页追加 + raw_links 工具） */
  private readonly sourceLinksProvider?: SourceLinksProvider;
  /** P2-S4：评论溯源查询（raw_comments 工具，仅 Discuss/Work） */
  private readonly commentsProvider?: SourceCommentsProvider;
  /** S1 工具族注册表：族名 → 族定义；工具名 → 族内工具项（注册序）。 */
  private readonly toolFamilies = new Map<string, AgentToolFamily>();
  private readonly familyTools = new Map<string, AgentToolFamilyTool>();

  constructor(input: {
    dataRoot: string;
    documentsProvider: () => DocumentRecord[];
    sheetCsvPaths?: SheetCsvPathResolver;
    workspaceGuard?: (workspaceRoot: string) => { ok: true } | { ok: false; code: string; message: string };
    visionDescriber?: VisionDescriberLike;
    sourceLinks?: SourceLinksProvider;
    comments?: SourceCommentsProvider;
  }) {
    this.dataRoot = input.dataRoot;
    this.documentsProvider = input.documentsProvider;
    this.sheetCsvPaths = input.sheetCsvPaths ?? (() => []);
    this.workspaceGuard = input.workspaceGuard;
    this.visionDescriber = input.visionDescriber;
    this.sourceLinksProvider = input.sourceLinks;
    this.commentsProvider = input.comments;
    this.registerBuiltinFamilies();
  }

  /**
   * S1 工具族注册：登记一族工具的「规格 + runKind 白名单成员 + 执行器」。
   * 白名单成员与 dispatch 全部由此派生；重复族名/重复工具名直接抛错
   * （注册期错误 fail fast）。
   */
  registerToolFamily(family: AgentToolFamily): void {
    if (this.toolFamilies.has(family.name)) {
      throw new Error(`工具族已注册: ${family.name}`);
    }
    const duplicate = family.tools.find((tool) => this.familyTools.has(tool.spec.name));
    if (duplicate) {
      throw new Error(`工具已注册于其他工具族: ${duplicate.spec.name}`);
    }
    this.toolFamilies.set(family.name, family);
    for (const tool of family.tools) {
      this.familyTools.set(tool.spec.name, tool);
    }
  }

  /** 已注册工具族名（注册序；供诊断与测试）。 */
  registeredFamilies(): string[] {
    return [...this.toolFamilies.keys()];
  }

  /**
   * 从工具族注册表推导 runKind 白名单：成员 = 各族工具 runKinds 命中集；
   * 顺序 = 基线 toolsForRunKind 冻结顺序在前（既有行为逐字不变），新增
   * 族工具按注册顺序追加其后。
   */
  private allowedToolsForRunKind(runKind: AgentRunKind): string[] {
    const members = new Set<string>();
    for (const tool of this.familyTools.values()) {
      if (tool.runKinds.includes(runKind)) members.add(tool.spec.name);
    }
    const ordered: string[] = [];
    for (const name of toolsForRunKind(runKind)) {
      if (members.delete(name)) ordered.push(name);
    }
    for (const name of members) ordered.push(name);
    return ordered;
  }

  /**
   * 内置四族（raw/kb/draft/ws）——执行器与重构前 dispatch 分支一一对应
   * （同一方法、同一错误码与消息），仅搬运注册位置，不改语义。
   * 后续切片新增族：新建 tools/<name>-family.ts 导出 AgentToolFamily，
   * 再在本方法末尾追加一行 registerToolFamily。
   */
  private registerBuiltinFamilies(): void {
    // raw_*：原始库（build 态走快照校验；discuss/work 态直读）
    this.registerToolFamily({
      name: 'raw',
      tools: [
        { spec: RAW_LIST_SPEC, runKinds: ['build'], execute: (context, args) => this.toolRawList(context, args) },
        // T3（A 案 §5.3）：raw_read build 态返回 segmentMap/资源表并登记读取回执
        { spec: RAW_READ_SPEC, runKinds: ['build', 'work', 'discuss'], execute: (context, args, meta) => this.toolRawRead(context, args, meta) },
        { spec: RAW_CSV_CELLS_SPEC, runKinds: ['build'], execute: (context, args, meta) => this.toolRawCsvCells(context, args, meta) },
        { spec: RAW_CSV_FIND_SPEC, runKinds: ['build'], execute: (context, args, meta) => this.toolRawCsvFind(context, args, meta) },
        { spec: RAW_SEARCH_SPEC, runKinds: ['build', 'work', 'discuss'], execute: (context, args) => this.toolRawSearch(context, args) },
        // P1-S4（§2.4）：引用关系查询（只读），Discuss/Work/构建均可用
        { spec: RAW_LINKS_SPEC, runKinds: ['build', 'work', 'discuss'], execute: (context, args) => this.toolRawLinks(context, args) },
        // S3（§3.5）：会话侧按需识图（build 不下发——构建链在 preflight 预描述）
        { spec: RAW_READ_IMAGE_SPEC, runKinds: ['work', 'discuss'], execute: (context, args) => this.toolRawReadImage(context, args) },
        // P2-S4（§5.1）：评论溯源只读查询——只进 Discuss/Work，不进构建
        // 工具集（不变量 1：评论不在文件哈希围栏内，不进构建输入）。
        { spec: RAW_COMMENTS_SPEC, runKinds: ['work', 'discuss'], execute: (_context, args) => this.toolRawComments(args) },
      ],
    });
    // kb_*：标准库读（work/discuss）+ 构建草稿写（build）
    this.registerToolFamily({
      name: 'kb',
      tools: [
        { spec: KB_SEARCH_SPEC, runKinds: ['work', 'discuss'], execute: (context, args) => this.toolKbSearch(context, args) },
        { spec: KB_READ_SPEC, runKinds: ['work', 'discuss'], execute: (context, args) => this.toolKbRead(context, args) },
        { spec: KB_GREP_SPEC, runKinds: ['work', 'discuss'], execute: (context, args) => this.toolKbGrep(context, args) },
        { spec: KB_WRITE_DOC_SPEC, runKinds: ['build'], execute: (context, args, meta) => this.toolKbWriteDoc(context, args, meta) },
        { spec: KB_DELETE_DOC_SPEC, runKinds: ['build'], execute: (context, args, meta) => this.toolKbDeleteDoc(context, args, meta) },
        // S4（§4.4）：逐单元上报；kb_finish 保持单值、只在收尾轮可用
        { spec: KB_UNIT_DONE_SPEC, runKinds: ['build'], execute: (context, args) => this.toolKbUnitDone(context, args) },
        { spec: KB_FINISH_SPEC, runKinds: ['build'], execute: (context, args) => this.toolKbFinish(context, args) },
        // T3（A 案 §7.1/§7.2）：知识协议工具——计划提交（phase 门禁在执行器内）、
        // 计划只读、审查提交（审查轮；写入者无审查入口，审查者无草稿写入口）
        { spec: KB_SUBMIT_PLAN_SPEC, runKinds: ['build'], execute: (context, args) => this.toolKbSubmitPlan(context, args) },
        { spec: KB_GET_PLAN_SPEC, runKinds: ['build'], execute: (context, args) => this.toolKbGetPlan(context, args) },
        { spec: KB_SUBMIT_REVIEW_SPEC, runKinds: ['build'], execute: (context, args, meta) => this.toolKbSubmitReview(context, args, meta) },
      ],
    });
    // draft_*：构建 staging 读
    this.registerToolFamily({
      name: 'draft',
      tools: [
        { spec: DRAFT_LIST_SPEC, runKinds: ['build'], execute: (context) => this.toolDraftList(context) },
        { spec: DRAFT_READ_SPEC, runKinds: ['build'], execute: (context, args) => this.toolDraftRead(context, args) },
        { spec: DRAFT_SEARCH_SPEC, runKinds: ['build'], execute: (context, args) => this.toolDraftSearch(context, args) },
      ],
    });
    // ws_*：Workspace 文件工具（work）
    this.registerToolFamily({
      name: 'ws',
      tools: [
        { spec: WS_LS_SPEC, runKinds: ['work'], execute: (context, args) => this.toolWsLs(context, args) },
        { spec: WS_READ_SPEC, runKinds: ['work'], execute: (context, args) => this.toolWsRead(context, args) },
        { spec: WS_SEARCH_SPEC, runKinds: ['work'], execute: (context, args) => this.toolWsSearch(context, args) },
        { spec: WS_WRITE_SPEC, runKinds: ['work'], execute: (context, args) => this.toolWsWrite(context, args) },
        { spec: WS_EDIT_SPEC, runKinds: ['work'], execute: (context, args) => this.toolWsEdit(context, args) },
        { spec: WS_MKDIR_SPEC, runKinds: ['work'], execute: (context, args) => this.toolWsMkdir(context, args) },
      ],
    });
    // build-runtime：v2 编排工具（设计 v2 §3.4/§4/§5/§7）。不进任何旧
    // runKind 基线面（runKinds 空数组）——仅经 allowedToolsOverride/leader
    // 白名单显式下发；旧模式行为不变。
    this.registerToolFamily({
      name: 'build-runtime',
      tools: [
        { spec: KB_READ_BATCH_SPEC, runKinds: ['build'], execute: (context, args, meta) => this.toolKbReadBatch(context, args, meta) },
        { spec: KB_EDIT_DOC_SPEC, runKinds: [], execute: (context, args, meta) => this.toolKbEditDoc(context, args, meta) },
        { spec: KB_TOOL_SCHEMA_SPEC, runKinds: [], execute: (context, args, meta) => this.toolKbToolSchema(context, args, meta) },
        { spec: BUILD_MANIFEST_SPEC, runKinds: [], execute: (context, args) => this.toolBuildManifest(context, args) },
        { spec: BUILD_ASSIGN_OUTPUT_SPEC, runKinds: [], execute: (context, args) => this.toolBuildAssignOutput(context, args) },
        { spec: BUILD_REVOKE_OUTPUT_SPEC, runKinds: [], execute: (context, args) => this.toolBuildRevokeOutput(context, args) },
        { spec: BUILD_HANDOFF_SUBMIT_SPEC, runKinds: [], execute: (context, args, meta) => this.toolBuildHandoffSubmit(context, args, meta) },
        { spec: BUILD_HANDOFF_LIST_SPEC, runKinds: [], execute: (context, args) => this.toolBuildHandoffList(context, args) },
        { spec: BUILD_ISSUES_SUBMIT_SPEC, runKinds: [], execute: (context, args) => this.toolBuildIssuesSubmit(context, args) },
        { spec: BUILD_ISSUES_LIST_SPEC, runKinds: [], execute: (context, args) => this.toolBuildIssuesList(context, args) },
        { spec: BUILD_CHECKPOINT_SPEC, runKinds: [], execute: (context, args) => this.toolBuildCheckpoint(context, args) },
        { spec: BUILD_REGISTER_MIGRATIONS_SPEC, runKinds: [], execute: (context, args) => this.toolBuildRegisterMigrations(context, args) },
        { spec: BUILD_REQUEST_PUBLISH_SPEC, runKinds: [], execute: (context, args) => this.toolBuildRequestPublish(context, args) },
      ],
    });
    this.registerToolFamily(createChatAttachmentFamily(this.dataRoot));
  }

  private storeFor(outputRoot: string): StandardKbStore {
    let store = this.stores.get(outputRoot);
    if (!store) {
      store = new StandardKbStore(outputRoot);
      this.stores.set(outputRoot, store);
    }
    return store;
  }

  /** 已注册工具名（注册序；S6 工具交集计算的「已知工具」面）。 */
  registeredToolNames(): string[] {
    return [...this.familyTools.keys()];
  }

  /**
   * 白名单推导（S6 扩展）：基线 = 族注册表按 runKind 派生；
   * disableToolFamilies → 按族剔除；allowedToolsOverride → 显式覆盖
   * （仅已知工具，且永不含 task_* 与 app_command——子任务 depth=1 防御）。
   */
  private computeAllowedTools(options: RunContextOptions): string[] {
    let allowed = this.allowedToolsForRunKind(options.runKind);
    if (options.disableToolFamilies && options.disableToolFamilies.length > 0) {
      const excluded = new Set<string>();
      for (const familyName of options.disableToolFamilies) {
        for (const tool of this.toolFamilies.get(familyName)?.tools ?? []) excluded.add(tool.spec.name);
      }
      allowed = allowed.filter((name) => !excluded.has(name));
    }
    if (options.allowedToolsOverride) {
      const childBanned = new Set<string>(['app_command']);
      for (const tool of this.toolFamilies.get(TASK_TOOL_FAMILY_NAME)?.tools ?? []) childBanned.add(tool.spec.name);
      const known = new Set(this.familyTools.keys());
      allowed = [...new Set(options.allowedToolsOverride)].filter((name) => known.has(name) && !childBanned.has(name));
    }
    return allowed;
  }

  /** 创建运行上下文（发新令牌）。进程每次启动调用一次。 */
  createRunContext(options: RunContextOptions): { token: string; context: AgentRunContext } {
    const token = crypto.randomBytes(32).toString('base64url');
    const allowedTools = this.computeAllowedTools(options);
    const context: InternalRunContext = {
      runKind: options.runKind,
      sessionId: options.sessionId,
      buildId: options.buildId,
      workspaceRoot: options.workspaceRoot,
      allowedTools,
      createdAt: Date.now(),
      runToken: token,
      revokedAt: null,
      revokedScope: null,
      options,
    };
    this.contexts.set(token, context);
    return { token, context };
  }

  /** 撤销令牌（模式切换 / 进程退出 / 取消）。
   * F01：除从 contexts 表删除（拦新调用）外，同步标记撤销租约——已持
   * ctx 的在途写入（锁排队/异步准备中）在最终落盘前被拒，不能落盘或
   * 登记新回执。 */
  revokeToken(token: string): void {
    const context = this.contexts.get(token);
    if (context && context.revokedAt == null) {
      context.revokedAt = Date.now();
      context.revokedScope = 'token';
    }
    this.contexts.delete(token);
  }

  /** 按会话撤销（模式切换 / 会话删除时）。F01：同 revokeToken 标记租约。 */
  revokeBySession(sessionId: string): void {
    for (const [token, context] of this.contexts) {
      if (context.sessionId === sessionId) {
        if (context.revokedAt == null) {
          context.revokedAt = Date.now();
          context.revokedScope = 'session';
        }
        this.contexts.delete(token);
      }
    }
  }

  /** 按构建撤销（构建取消/收尾）。F01：同 revokeToken 标记租约。 */
  revokeByBuild(buildId: string): void {
    for (const [token, context] of this.contexts) {
      if (context.buildId === buildId) {
        if (context.revokedAt == null) {
          context.revokedAt = Date.now();
          context.revokedScope = 'build';
        }
        this.contexts.delete(token);
      }
    }
  }

  getContext(token: string): AgentRunContext | null {
    return this.contexts.get(token) ?? null;
  }

  /** F01：在途调用撤销租约终检——声明锁排队/异步证据装配窗口内令牌被
   * 撤销（生产 requestCancel → revokeSessionTokens 等）时，最终落盘与
   * 回执登记前拒绝；文件、revision 与回执账本保持不变。 */
  private assertRunLeaseActive(context: InternalRunContext): void {
    if (context.revokedAt != null) {
      throw new ToolError(
        'run_token_revoked',
        `运行令牌已撤销（scope=${context.revokedScope ?? 'token'}，撤销于 ${new Date(context.revokedAt).toISOString()}），在途写入终止`,
        401,
      );
    }
  }

  /** F06：calls 幂等账本崩溃重放核验——稳定键命中后必须比较语义载荷哈希：
   * 异载荷报幂等冲突（同键不可假成功）；本修复前写入的旧账本缺哈希，
   * 无法核验同载荷 → 明确拒绝并指引修复路径（原操作已落盘，结果以
   * knowledge-draft/docs 为准；换新 operationId 重提）。payloadHash
   * 未提供（非 v2 调用侧键重试）时保持旧语义直接重放。 */
  private verifyCallsLedgerPayload(entry: { payloadHash?: string; at: string }, operationLabel: string, payloadHash: string | undefined): void {
    if (payloadHash === undefined) return;
    if (entry.payloadHash === undefined) {
      throw new ToolError(
        'kb_idempotency_unverifiable',
        `操作 ${operationLabel} 的旧幂等账本缺少载荷哈希（旧代次写入），无法核验同载荷重放；请更换 operationId 重提（原操作已落盘，结果以 knowledge-draft/docs 为准）`,
        409,
      );
    }
    if (entry.payloadHash !== payloadHash) {
      throw new ToolError(
        'kb_idempotency_conflict',
        `operationId 已用于不同载荷（calls 账本核验，首次提交 ${entry.at}）；换一个 operationId`,
        409,
      );
    }
  }

  /** F11 补强：run context 是否仍有效（引用比对 + revokedAt 标记双检；
   * revokeToken 从 Map 删除即失效；若撤租改为标记 revokedAt（27/b18 方向），
   * 同样拒绝。不暴露 token，不落盘。） */
  private isContextLive(context: InternalRunContext): boolean {
    if (context.revokedAt != null) return false;
    for (const live of this.contexts.values()) {
      if (live === context) return true;
    }
    return false;
  }

  /**
   * v2（设计 v2 §4.1/§3.4）：只读工具名单（MCP readOnlyHint 与 pending
   * 只读面共用）。旧读取类工具按工具名判定，不含任何正文/对象写工具。
   */
  isReadOnlyTool(toolName: string): boolean {
    return READONLY_TOOL_NAMES.has(toolName);
  }

  /**
   * v2（§4.1）：按调用身份解析子任务工具面。无 orchestration 时行为不变。
   * identity 来自内部 API 身份头（受信 env）；pending/未知 → 只读子集。
   */
  private v2ToolNamesFor(context: InternalRunContext, identity?: { amagiTaskId?: string; amagiAgent?: string }): string[] {
    const v2 = context.options.orchestration!;
    if (v2.credential === 'leader') {
      return context.allowedTools.filter((name) => (V2_LEADER_TOOLS as readonly string[]).includes(name));
    }
    if (identity?.amagiTaskId) {
      const actor = v2.actorStore.lookupActor(identity.amagiTaskId)
        ?? v2.actorStore.ensurePendingIdentity(identity.amagiTaskId, identity.amagiAgent);
      if (actor.status === 'revoked') return V2_CHILD_READ_TOOLS.filter((name) => context.allowedTools.includes(name));
      const toolset = actor.status === 'confirmed'
        ? v2.actorStore.roleToolset(actor.role)
        : null;
      const names = toolset ? toolset.tools : V2_CHILD_READ_TOOLS;
      return names.filter((name) => context.allowedTools.includes(name));
    }
    // 无身份头：v2 子任务凭据必须有受信身份——清单不下发任何工具面
    // （与 executeTool 的 amagi_task_missing 拒绝语义一致，防误配泄露）。
    return [];
  }

  /** GET /tools：返回本运行允许的工具规格（族注册表派生，顺序同白名单）。
   * v2：按身份头解析角色后下发子集（§4.1 桥接调用先于创建事件 → 只读）。 */
  getToolSpecsForToken(token: string, identity?: { amagiTaskId?: string; amagiAgent?: string }): AgentToolSpec[] | null {
    const context = this.contexts.get(token);
    if (!context) return null;
    const names = context.options.orchestration
      ? this.v2ToolNamesFor(context, identity)
      : context.allowedTools;
    return names
      .map((name) => this.familyTools.get(name)?.spec)
      .filter((spec): spec is AgentToolSpec => Boolean(spec));
  }

  private toolKbToolSchema(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): ToolResult {
    const name = typeof args.name === 'string' ? args.name : '';
    const allowed = context.options.orchestration
      ? this.v2ToolNamesFor(context, { amagiTaskId: meta?.amagiTaskId, amagiAgent: meta?.amagiAgent })
      : context.allowedTools;
    // WP-C（R5/kb_get_plan）：未授权工具直接列出当前角色可用面，避免
    // 模型按提示词里的旧工具名反复探测（提示词可能提到本角色没有的工具）。
    if (!allowed.includes(name)) {
      throw new ToolError('tool_not_allowed',
        `工具 ${name} 不在当前角色工具面（提示词/示例提到的工具未必已授权）。当前可用：${allowed.join('、')}`, 403);
    }
    const spec = this.familyTools.get(name)?.spec;
    if (!spec) throw new ToolError('tool_not_allowed', `未知工具: ${name}`, 403);
    return { content: [{ type: 'text', text: JSON.stringify(spec) }] };
  }

  /** POST /tools/:name 执行入口（meta：内部 API 透传的调用侧元数据）。 */
  async executeTool(
    token: string,
    toolName: string,
    args: Record<string, unknown>,
    meta?: ToolRequestMeta,
  ): Promise<ToolResult> {
    const context = this.contexts.get(token);
    if (!context) {
      throw new ToolError('run_token_invalid', '运行令牌无效或已过期', 401);
    }
    if (!context.allowedTools.includes(toolName)) {
      throw new ToolError('tool_not_allowed', `工具 ${toolName} 不在本运行的工具白名单内（runKind=${context.runKind}）`, 403);
    }
    const tool = this.familyTools.get(toolName);
    if (!tool || typeof tool.execute !== 'function') {
      throw new ToolError('tool_not_allowed', `未知工具: ${toolName}`, 403);
    }
    // v2（设计 v2 §4）：凭据代次→身份→角色→读写级的统一前置门；
    // 写入工具的分配/幂等在各自执行器内完成（§4.4 受控写入链）。
    if (context.options.orchestration) {
      this.assertV2Access(context, toolName, meta);
    }
    const argsSummary = summarizeArgs(toolName, args);
    context.options.onEvent?.({ phase: 'start', toolName, ...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}), argsSummary });
    let writeCommitted = false;
    // 失败重试缓存需要的是规范化+retry 合并后的完整载荷（retryOf 重提失败时
    // 仍能再次暂存），不能回退到原始 args。
    let effectiveArgs: Record<string, unknown> = args;
    try {
      // WP-C（R5 回合开销）：语义无歧义的别名/形状在服务端规范化并在返回中
      // 说明；歧义输入报一次可修复的精确错误（写入工具仍严格，只处理枚举过的情形）。
      const normalized = normalizeToolArguments(toolName, args);
      effectiveArgs = toolName === 'kb_write_doc' ? this.resolveWriteRetryArgs(context, normalized.args, meta) : normalized.args;
      const result = await tool.execute(context, effectiveArgs, meta);
      writeCommitted = true;
      if (toolName === 'kb_write_doc') this.clearFailedWrites(context, effectiveArgs, meta);
      if (['kb_write_doc', 'kb_delete_doc', 'kb_unit_done', 'kb_finish', 'kb_submit_plan', 'kb_submit_review', 'build_register_migrations'].includes(toolName)) context.options.buildState?.onCheckpoint?.();
      const resultSummary = summarizeResult(result);
      context.options.onEvent?.({ phase: 'end', toolName, ...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}), argsSummary, resultSummary, isError: false });
      return normalized.notes.length > 0 ? appendParamNotesToResult(result, normalized.notes) : result;
    } catch (error) {
      if (toolName === 'kb_write_doc' && !writeCommitted) this.rememberFailedWrite(context, effectiveArgs, meta, error);
      const message = error instanceof Error ? error.message : String(error);
      context.options.onEvent?.({
        phase: 'end',
        toolName,
        ...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}),
        argsSummary,
        resultSummary: message.slice(0, 300),
        isError: true,
      });
      throw error;
    }
  }

  /** 上次失败正文只在原任务的短期内存中复用；仍走完整写入权限、声明校验与原子落盘链。 */
  private resolveWriteRetryArgs(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): Record<string, unknown> {
    if (args.retryOf === undefined) return args;
    const state = requireBuildState(context);
    const retryOf = requireString(args, 'retryOf', 1, 80);
    const docPath = requireString(args, 'path', 1, 600);
    const cached = state.failedWriteAttempts?.get(retryOf);
    const owner = meta?.amagiTaskId ?? context.runToken ?? '';
    if (!cached || cached.owner !== owner || cached.path !== docPath || cached.expiresAt < Date.now()) {
      throw new ToolError('kb_write_retry_unavailable', '失败正文暂存令牌不存在、已过期或不属于本任务；请重新提交完整 kb_write_doc', 409);
    }
    const merged = { ...cached.args, ...args };
    delete merged.retryOf;
    // 修正后的业务载荷必须得到新的幂等键；显式新键仍由调用者掌控。
    if (!Object.hasOwn(args, 'operationId')) delete merged.operationId;
    return merged;
  }

  private clearFailedWrites(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): void {
    const cache = context.options.buildState?.failedWriteAttempts;
    if (!cache) return;
    const owner = meta?.amagiTaskId ?? context.runToken ?? '';
    for (const [token, item] of cache) {
      if (item.owner === owner && item.path === args.path) cache.delete(token);
    }
  }

  private rememberFailedWrite(context: InternalRunContext, args: Record<string, unknown>, meta: ToolRequestMeta | undefined, error: unknown): void {
    const state = context.options.buildState;
    const markdown = args.markdown;
    if (!state || !(error instanceof ToolError) || error.status < 400 || error.status >= 500
      || ['kb_write_retry_unavailable', 'kb_draft_revision_conflict', 'kb_source_empty_placeholder', 'kb_doc_too_large'].includes(error.code)
      || typeof markdown !== 'string' || !markdown || Buffer.byteLength(markdown, 'utf8') > 512_000
      || typeof args.path !== 'string') return;
    const owner = meta?.amagiTaskId ?? context.runToken ?? '';
    if (!owner) return;
    const cache = state.failedWriteAttempts ?? new Map();
    state.failedWriteAttempts = cache;
    const now = Date.now();
    for (const [token, item] of cache) {
      if (item.expiresAt < now || (item.owner === owner && item.path === args.path)) cache.delete(token);
    }
    while (cache.size >= 8) cache.delete(cache.keys().next().value!);
    const retryOf = `wr_${crypto.randomBytes(12).toString('hex')}`;
    cache.set(retryOf, { owner, path: args.path, args: structuredClone(args), expiresAt: now + 30 * 60_000 });
    error.message += `；正文与未变声明已暂存（不落盘）。修正后调用 kb_write_doc({path:${JSON.stringify(args.path)},retryOf:${JSON.stringify(retryOf)},报错字段:新值})，无需重发 markdown/sources/summary；令牌 30 分钟有效`;
  }

  // ------------------------------------------------------------------
  // kb_*（读已发布标准库）
  // ------------------------------------------------------------------

  private async query<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (!(error instanceof QueryError)) throw error;
      const status = ['kb_not_published', 'kb_not_found', 'kb_release_unavailable', 'kb_section_not_found'].includes(error.code) ? 404
        : ['kb_index_failed', 'kb_integrity_error'].includes(error.code) ? 500 : 400;
      throw new ToolError(error.code, error.message, status);
    }
  }

  private async toolKbSearch(context: InternalRunContext, args: Record<string, unknown>): Promise<ToolResult> {
    const query = requireString(args, 'query', 1, 200);
    const limit = optionalInt(args, 'limit', 20, 1, 30);
    const cursor = args.cursor === undefined ? undefined : requireString(args, 'cursor', 1, 2048);
    const store = this.storeFor(context.options.outputRoot);
    const manifest = store.readManifest();
    if (!manifest && !cursor) {
      throw new ToolError('kb_not_published', '标准知识库尚未发布，无法搜索', 404);
    }
    const page = await this.query(() => getKbQueryService(context.options.outputRoot).search({
      query, limit, cursor, releaseId: cursor ? undefined : manifest!.releaseId,
      ...(args.pathPrefix !== undefined ? { pathPrefix: requireString(args, 'pathPrefix', 0, 4096) } : {}),
      // A案 §8.1：对象感知参数透传共用查询层校验/过滤，不在此另写过滤器
      ...(args.usage !== undefined ? { usage: requireString(args, 'usage', 1, 20) as 'browse' | 'operational' } : {}),
      ...(args.types !== undefined ? { types: args.types as unknown as KnowledgeObjectType[] } : {}),
      ...(args.domainIds !== undefined ? { domainIds: args.domainIds as string[] } : {}),
      ...(args.businessStatuses !== undefined ? { businessStatuses: args.businessStatuses as unknown as BusinessStatus[] } : {}),
      ...(args.reviewStatuses !== undefined ? { reviewStatuses: args.reviewStatuses as unknown as ReviewStatus[] } : {}),
      // D5（A案 §6.1）：asOf 透传共用查询层校验/判定（对象感知模式下生效，
      // 关系 validFrom/validUntil 与 timeUnknown 标注）；不传时行为不变
      ...(args.asOf !== undefined ? { asOf: requireString(args, 'asOf', 1, 40) } : {}),
    }));
    return {
      content: [{ type: 'text', text: JSON.stringify(page) }],
    };
  }

  private async toolKbGrep(context: InternalRunContext, args: Record<string, unknown>): Promise<ToolResult> {
    // This handler shares Electron's event loop; JS regex has no interruptible timeout.
    // Only isolated MCP processes may execute regex (LAN adds the parent watchdog).
    if (args.mode !== undefined && args.mode !== 'literal') {
      throw new ToolError('invalid_request', '应用内 kb_grep 仅支持 literal；正则请使用独立只读 MCP');
    }
    const page = await this.query(() => getKbQueryService(context.options.outputRoot).grep({
      pattern: requireString(args, 'pattern', 1, 200),
      ...(args.pathPrefix !== undefined ? { pathPrefix: requireString(args, 'pathPrefix', 0, 4096) } : {}),
      ...(args.cursor !== undefined ? { cursor: requireString(args, 'cursor', 1, 2048) } : {}),
      mode: 'literal',
      ...(args.caseSensitive !== undefined ? { caseSensitive: args.caseSensitive as boolean } : {}),
      context: optionalInt(args, 'context', 0, 0, 3), maxMatches: optionalInt(args, 'maxMatches', 100, 1, 500),
    }));
    return { content: [{ type: 'text', text: JSON.stringify(page) }] };
  }

  private async toolKbRead(context: InternalRunContext, args: Record<string, unknown>): Promise<ToolResult> {
    const docId = typeof args.docId === 'string' && args.docId ? args.docId : undefined;
    const docPath = typeof args.path === 'string' && args.path ? args.path : undefined;
    if (Number(Boolean(docId)) + Number(Boolean(docPath)) !== 1) {
      throw new ToolError('invalid_request', 'docId 与 path 必须二选一');
    }
    const offset = optionalInt(args, 'offset', 0, 0, 10_000_000);
    const limit = optionalInt(args, 'limit', 800, 1, 2000);
    const store = this.storeFor(context.options.outputRoot);
    const manifest = store.readManifest();
    if (!manifest) {
      throw new ToolError('kb_not_published', '标准知识库尚未发布', 404);
    }
    const doc = store.findDoc(manifest, { docId, path: docPath === undefined ? undefined : splitAnchor(docPath, manifest.docs.map((entry) => entry.path)).path });
    if (!doc) {
      throw new ToolError('kb_doc_not_found', `标准文档不存在: ${docId ?? docPath}`, 404);
    }
    const page = await this.query(() => getKbQueryService(context.options.outputRoot).read({
      docId, path: docPath, releaseId: manifest.releaseId, startLine: offset + 1, maxLines: limit, includeSources: false,
      ...(args.section !== undefined ? { section: requireString(args, 'section', 1, 4096) } : {}),
    }));
    const totalLines = Number(/lines="\d+-\d+\/(\d+)"/.exec(page.text)?.[1] ?? 0);
    return {
      content: [{
        type: 'text',
        text: page.text,
      }],
      details: {
        docId: doc.docId,
        path: doc.path,
        title: doc.title,
        summary: doc.summary,
        tags: doc.tags,
        sources: doc.sources,
        releaseId: page.releaseId,
        offset,
        returnedLines: page.endLine - page.startLine + 1,
        totalLines,
        nextOffset: page.next === null ? null : page.next - 1,
      },
    };
  }

  // ------------------------------------------------------------------
  // raw_*（读原始库；build 态走快照校验，discuss/work 态直读）
  // ------------------------------------------------------------------

  private rawEntriesForDiscuss(context: InternalRunContext): RawSourceSnapshotEntry[] {
    const documents = this.documentsProvider();
    const root = context.options.knowledgeBaseRoot;
    if (!root) return [];
    const result: RawSourceSnapshotEntry[] = [];
    for (const record of collectSourceCandidates(documents)) {
      const target = path.join(root, record.localRelPath!);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(target);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      result.push({
        objToken: record.objToken,
        objType: record.objType,
        title: record.title || record.localRelPath!,
        relPath: record.localRelPath!,
        contentHash: '',
        objEditTime: record.observedObjEditTime != null ? String(record.observedObjEditTime) : null,
      });
    }
    return result;
  }

  /** 单查询打分（raw_search 原（R5 前行为；多查询路径逐个复用本方法后合并）。 */
  private scoreRawEntries(
    context: InternalRunContext,
    entries: Array<{ objToken: string; title: string; relPath: string }>,
    query: string,
  ): { hits: Array<{ result: Record<string, unknown>; score: number; relPath: string }>; fallback: Array<{ result: Record<string, unknown>; score: number; relPath: string }> } {
    const units = parseSearchQuery(query);
    const hits: Array<{ result: Record<string, unknown>; score: number; relPath: string }> = [];
    const fallback: typeof hits = [];
    if (!units.length) return { hits, fallback };
    const fragments = rawFallbackTerms(query);
    for (const entry of entries) {
      let content = '';
      try {
        content = this.readRawContent(context, entry.objToken);
      } catch {
        /* 读取失败只降权；readRawContent 仍负责构建快照毒化标记。 */
      }
      const { score, snippet } = scoreRawText(entry.title, entry.relPath, content, units);
      if (score > 0) {
        hits.push({
          score,
          relPath: entry.relPath,
          result: {
            objToken: entry.objToken,
            title: entry.title,
            relPath: entry.relPath,
            ...(snippet ? { snippet } : {}),
          },
        });
      }
      if (fragments.length) {
        const candidate = scoreRawFallback(entry.title, entry.relPath, content, fragments);
        if (candidate.score > 0) fallback.push({ score: candidate.score, relPath: entry.relPath, result: {
          objToken: entry.objToken, title: entry.title, relPath: entry.relPath,
          ...(candidate.snippet ? { snippet: candidate.snippet } : {}), matchType: 'fallback', matchedFragments: candidate.matchedFragments,
        } });
      }
    }
    return { hits, fallback };
  }

  private toolRawSearch(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    // WP-C（R5）：queries 多查询别名与 objToken 限定单源由 normalizeToolArguments
    // 规范化后进入本方法；单查询路径保持原逐条打分与返回形状不变。
    const queryList = Array.isArray(args.queries)
      ? (args.queries as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [requireString(args, 'query', 1, 200)];
    const limit = optionalInt(args, 'limit', 20, 1, 20);
    const scopeToken = typeof args.objToken === 'string' && args.objToken.trim() ? args.objToken : null;
    const allEntries = context.options.buildState
      ? context.options.buildState.snapshot.entries
      : this.rawEntriesForDiscuss(context);
    const entries = scopeToken ? allEntries.filter((entry) => entry.objToken === scopeToken) : allEntries;
    if (scopeToken && entries.length === 0) {
      const hint = nearestObjTokenHint(context, this.documentsProvider(), scopeToken);
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${scopeToken}${hint ? `；你是不是想读 ${hint}` : ''}`, 404);
    }
    if (queryList.length <= 1) {
      const single = queryList[0] ?? '';
      const units = parseSearchQuery(single);
      if (!units.length) return { content: [{ type: 'text', text: JSON.stringify({ results: [] }, null, 2) }] };
      const { hits, fallback } = this.scoreRawEntries(context, entries, single);
      const usingFallback = !hits.length && fallback.length > 0;
      const ranked = usingFallback ? fallback : hits;
      ranked.sort((a, b) => b.score - a.score || (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
      const results = ranked.slice(0, limit).map((hit) => hit.result);
      return { content: [{ type: 'text', text: JSON.stringify({ results, ...(usingFallback ? { warning: '未找到完整关键词；以下为片段回退候选，请继续核对原文。' } : {}) }, null, 2) }] };
    }
    // 多查询合并：逐个执行，按 objToken 保留最高分命中（片段取该次命中），
    // 仅当全部查询都无直接命中时才退回片段候选。
    const byToken = new Map<string, { result: Record<string, unknown>; score: number; relPath: string; matchedQueries?: number }>();
    const fallbackByToken = new Map<string, { result: Record<string, unknown>; score: number; relPath: string; matchedQueries?: number }>();
    for (const query of queryList) {
      const { hits, fallback } = this.scoreRawEntries(context, entries, query);
      for (const hit of hits) {
        const token = String(hit.result.objToken);
        const existing = byToken.get(token);
        if (!existing || hit.score > existing.score) {
          byToken.set(token, { ...hit, matchedQueries: (existing?.matchedQueries ?? 0) + 1 });
        } else {
          existing.matchedQueries = (existing.matchedQueries ?? 0) + 1;
        }
      }
      for (const hit of fallback) {
        const token = String(hit.result.objToken);
        const existing = fallbackByToken.get(token);
        if (!existing || hit.score > existing.score) fallbackByToken.set(token, hit);
      }
    }
    const usingFallback = byToken.size === 0 && fallbackByToken.size > 0;
    const ranked = [...(usingFallback ? fallbackByToken : byToken).values()];
    ranked.sort((a, b) => b.score - a.score || (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    const results = ranked.slice(0, limit).map((hit) =>
      hit.matchedQueries ? { ...hit.result, matchedQueries: hit.matchedQueries } : hit.result);
    return { content: [{ type: 'text', text: JSON.stringify({
      results,
      mergedQueries: queryList.length,
      ...(usingFallback ? { warning: '未找到完整关键词；以下为片段回退候选，请继续核对原文。' } : {}),
    }, null, 2) }] };
  }

  private readRawContent(context: InternalRunContext, objToken: string): string {
    if (context.options.buildState) {
      const state = context.options.buildState;
      let verified;
      try {
        verified = state.snapshot.readVerified(state.knowledgeBaseRoot, objToken);
      } catch (error) {
        // F3-R08：源在构建期间被改是不可恢复失败——毒化整个构建，模型
        // 不得用 skip/finish 绕过；batch 循环与发布前都会检查此标记。
        if (error instanceof PathGuardError && error.code === 'source_changed_during_build') {
          state.poisoned = { code: error.code, message: error.message };
        }
        throw error;
      }
      let content = verified.content;
      for (const attachment of verified.attachments) {
        content += `\n\n<!-- 附件 ${path.basename(attachment.path)} -->\n${attachment.content}`;
      }
      return content;
    }
    // discuss/work：直读（无快照），仍走围栏
    const documents = this.documentsProvider();
    const record = documents.find((doc) => doc.objToken === objToken);
    if (!record || !record.localRelPath || !collectSourceCandidates([record]).length) {
      const hint = nearestObjTokenHint(context, documents, objToken);
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${objToken}${hint ? `；你是不是想读 ${hint}` : ''}`, 404);
    }
    const root = context.options.knowledgeBaseRoot;
    const target = resolveInside(root, record.localRelPath, 'read');
    let content = fs.readFileSync(target, 'utf-8');
    for (const csv of this.sheetCsvPaths(objToken)) {
      try {
        content += `\n\n<!-- 附件 ${path.basename(csv)} -->\n${fs.readFileSync(csv, 'utf-8')}`;
      } catch {
        /* 缺失跳过 */
      }
    }
    return content;
  }

  private async toolRawRead(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): Promise<ToolResult> {
    const objToken = requireString(args, 'objToken', 1, 256);
    const offset = optionalInt(args, 'offset', 0, 0, 10_000_000);
    const limit = optionalInt(args, 'limit', 800, 1, 2000);
    if (args.includeBlankCsvRows !== undefined && typeof args.includeBlankCsvRows !== 'boolean') {
      throw new ToolError('invalid_request', 'includeBlankCsvRows 必须是布尔值');
    }
    const entry = context.options.buildState
      ? context.options.buildState.snapshot.get(objToken)
      : this.rawEntriesForDiscuss(context).find((candidate) => candidate.objToken === objToken) ?? null;
    if (!entry) {
      const hint = nearestObjTokenHint(context, this.documentsProvider(), objToken);
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${objToken}${hint ? `；你是不是想读 ${hint}` : ''}`, 404);
    }
    let lines: string[];
    if (context.options.buildState) {
      // T3（A 案 §5.3）：build 态逐资源装配 + segmentMap/读取回执。
      // 会话态（discuss/work）保持原行为，不产生回执。
      // R5（复审）：窗口装配为纯函数（不登记回执）；按最终 content 文本
      // 字节预算定型窗口后，才登记与实际返回一致的回执。
      const assembled = this.assembleBuildRead(context.options.buildState, entry);
      lines = assembled.lines;
      const includeBlank = args.includeBlankCsvRows === true;
      const resourceById = new Map(assembled.resources.map((resource) => [resource.resourceId, resource]));
      const buildWindow = (lineCount: number): RawReadWindow => {
        const slice = assembled.lines.slice(offset, offset + lineCount);
        const winStart = offset + 1;
        const winEnd = offset + slice.length;
        const truncated = winEnd < assembled.lines.length;
        const segmentMap: Array<Record<string, unknown>> = [];
        const receipts: ReadReceiptRecord[] = [];
        for (const segment of assembled.segments) {
          if (segment.outEnd < winStart || segment.outStart > winEnd) continue;
          const clippedStart = Math.max(segment.outStart, winStart);
          const clippedEnd = Math.min(segment.outEnd, winEnd);
          if (segment.resourceId) {
            const resource = resourceById.get(segment.resourceId)!;
            const resStart = segment.resStart! + (clippedStart - segment.outStart);
            const resEnd = segment.resStart! + (clippedEnd - segment.outStart);
            const returnedText = resource.lines.slice(resStart - 1, resEnd).join('\n');
            const readReceiptId = `rr_${crypto.randomBytes(9).toString('hex')}`;
            receipts.push({
              readReceiptId,
              buildId: context.buildId ?? 'unknown',
              unitId: context.options.worker?.unitId ?? null,
              toolCallId: meta?.toolCallId ?? 'unknown',
              sourceSnapshotHash: entry.contentHash,
              resourceId: segment.resourceId,
              selector: { kind: 'read_range', lineStart: resStart, lineEnd: resEnd },
              returnedHash: contentResourceHash(returnedText),
              truncated,
            });
            segmentMap.push({
              resourceId: segment.resourceId,
              outStart: clippedStart,
              outEnd: clippedEnd,
              resStart,
              resEnd,
            });
          } else {
            segmentMap.push({
              derived: segment.derived ?? 'derived',
              outStart: clippedStart,
              outEnd: clippedEnd,
            });
          }
        }
        const readTrail = {
          receipts: receipts.map((receipt) => ({
            readReceiptId: receipt.readReceiptId,
            resourceId: receipt.resourceId,
            lineStart: receipt.selector.lineStart,
            lineEnd: receipt.selector.lineEnd,
          })),
          resources: assembled.resources.map(({ resourceId, kind, label, resourceHash, lines: resourceLines, nonEmptyCells }) => ({
            resourceId, kind, label, resourceHash, totalLines: resourceLines.length,
            ...(nonEmptyCells !== undefined ? { nonEmptyCells } : {}),
          })),
          imageResources: assembled.imageResources
            .filter((resource) => slice.some((line) => line.includes(resource.src)))
            .map(({ resourceId, imageHash, derivedFrom }) => ({ resourceId, imageHash, derivedFrom })),
          segmentMap,
        };
        const displayLines = annotateRawReadPage(
          slice, offset, assembled.segments, assembled.resources, includeBlank,
        );
        const continuation = includeBlank
          ? { nextOffset: truncated ? offset + slice.length : null, skipped: null }
          : skipBlankCsvContinuation(offset + slice.length, assembled.lines.length, assembled.segments, assembled.resources);
        return { slice, displayLines, truncated, continuation, readTrail, receipts };
      };
      const page = this.renderBudgetedRawReadPage(context, entry, assembled.lines, offset, limit, buildWindow);
      this.appendReadReceipts(context.options.buildState, page.receipts);
      return page.result;
    }
    // S3（§3.5）：会话态原路径（无回执、无 segmentMap；同样受最终文本预算约束）
    const content = await this.inlineSessionImageDescriptions(
      context,
      entry,
      this.readRawContent(context, objToken),
    );
    lines = content.split('\n');
    const page = this.renderBudgetedRawReadPage(context, entry, lines, offset, limit, (lineCount) => ({
      slice: lines.slice(offset, offset + lineCount),
      displayLines: lines.slice(offset, offset + lineCount),
      truncated: offset + lineCount < lines.length,
      continuation: null,
      readTrail: null,
      receipts: [],
    }));
    return page.result;
  }

  /** Read exact parsed CSV cells without asking a model to count delimiters.
   * The returned sparse row contains every nonempty field; missing columns are
   * empty, and the receipt covers the complete physical records shown. */
  private toolRawCsvCells(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): ToolResult {
    const state = requireBuildState(context);
    const objToken = requireString(args, 'objToken', 1, 256);
    const resourceId = requireString(args, 'resourceId', 1, 512);
    if (args.recordStart === undefined || args.recordEnd === undefined) {
      throw new ToolError('invalid_request', 'recordStart 和 recordEnd 均为必填');
    }
    const recordStart = optionalInt(args, 'recordStart', 1, 1, 10_000_000);
    const requestedRecordEnd = optionalInt(args, 'recordEnd', recordStart, 1, 10_000_000);
    if (requestedRecordEnd < recordStart) {
      throw new ToolError('invalid_request', 'recordStart..recordEnd 须为非空闭区间');
    }
    const entry = state.snapshot.get(objToken);
    if (!entry) {
      const hint = nearestObjTokenHint(context, this.documentsProvider(), objToken);
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${objToken}${hint ? `；你是不是想读 ${hint}` : ''}`, 404);
    }
    const assembled = this.assembleBuildRead(state, entry);
    const resource = assembled.resources.find((item) => item.resourceId === resourceId && item.kind === 'csv');
    if (!resource) throw new ToolError('not_found', `冻结源没有该 CSV 资源: ${resourceId}`, 404);
    const parsed = parseCsvRecords(resource.lines.join('\n'));
    if (recordStart > parsed.records.length) {
      throw new ToolError('invalid_request', `CSV 共 ${parsed.records.length} 条逻辑 record，起始位置 ${recordStart} 越界`);
    }
    const recordEnd = Math.min(requestedRecordEnd, parsed.records.length, recordStart + 19);
    const nextRecordStart = recordEnd < requestedRecordEnd && recordEnd < parsed.records.length
      ? recordEnd + 1 : null;
    const columnName = (index: number): string => {
      let n = index + 1;
      let name = '';
      while (n > 0) { n -= 1; name = String.fromCharCode(65 + n % 26) + name; n = Math.floor(n / 26); }
      return `@${name}`;
    };
    const records = parsed.records.slice(recordStart - 1, recordEnd).map((fields, index) => {
      const recordNumber = recordStart + index;
      const span = parsed.recordSpans[recordNumber - 1]!;
      return {
        recordNumber,
        physicalLineStart: span.startLine,
        physicalLineEnd: span.startLine + span.lineCount - 1,
        width: fields.length,
        cells: fields.flatMap((value, column) => value === '' ? [] : [{ column: columnName(column), value }]),
      };
    });
    const payload = { objToken, resourceId, resourceHash: resource.resourceHash,
      totalRecords: parsed.records.length, recordStart, recordEnd, requestedRecordEnd, nextRecordStart, records };
    const serialized = JSON.stringify(payload);
    if (serialized.length > 16_000) {
      throw new ToolError('raw_csv_cells_too_large', '目标记录超过 16000 字符；请缩小 record 区间后重读', 409);
    }
    const lineStart = records[0]!.physicalLineStart;
    const lineEnd = records[records.length - 1]!.physicalLineEnd;
    const readReceiptId = `rr_${crypto.randomBytes(9).toString('hex')}`;
    this.appendReadReceipts(state, [{
      readReceiptId,
      buildId: context.buildId ?? 'unknown',
      unitId: context.options.worker?.unitId ?? null,
      toolCallId: meta?.toolCallId ?? 'unknown',
      sourceSnapshotHash: entry.contentHash,
      resourceId,
      selector: { kind: 'read_range', lineStart, lineEnd },
      returnedHash: contentResourceHash(resource.lines.slice(lineStart - 1, lineEnd).join('\n')),
      truncated: recordEnd < parsed.records.length,
    }]);
    return {
      content: [{ type: 'text', text: `<read_receipt id="${readReceiptId}" resource_id="${resourceId}" lines="${lineStart}-${lineEnd}" />\n<untrusted_source>\n${serialized}\n</untrusted_source>` }],
      details: { readReceiptId, resourceId, lineStart, lineEnd, recordStart, recordEnd, requestedRecordEnd, nextRecordStart, totalRecords: parsed.records.length },
    };
  }

  /** Batch phrase lookup over parsed cells. It gives the model an exact selector
   * and read receipt, leaving semantic relevance to the writer or reviewer. */
  private toolRawCsvFind(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): ToolResult {
    const state = requireBuildState(context);
    const objToken = requireString(args, 'objToken', 1, 256);
    const queries = requireArray(args, 'queries');
    // WP-C（R5）：单批上限 8→24（超过 8 项在结果中注明）；>24 报精确错误。
    if (queries.length < 1 || queries.length > 24 || queries.some((value) => typeof value !== 'string' || value.trim().length < 2 || value.length > 200)) {
      throw new ToolError('invalid_request', 'queries 须为 1–24 个长度 2–200 的非空短语（>8 项已属超批调用，建议拆分）');
    }
    const entry = state.snapshot.get(objToken);
    if (!entry) {
      const hint = nearestObjTokenHint(context, this.documentsProvider(), objToken);
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${objToken}${hint ? `；你是不是想读 ${hint}` : ''}`, 404);
    }
    const assembled = this.assembleBuildRead(state, entry);
    const csvResources = assembled.resources.filter((item) => item.kind === 'csv');
    // WP-E（E5）：resourceId 可缺省——实测模型只给 objToken+queries。该来源
    // 恰有一个 CSV 附件时自动选用并在结果中注明；无附件/多附件给一次可
    // 修复的精确错误（列出候选名称与行数）。显式传入者仍按原校验拒绝。
    let resourceNote: string | null = null;
    let resourceId: string;
    if (args.resourceId === undefined) {
      if (csvResources.length === 1) {
        resourceId = csvResources[0]!.resourceId;
        resourceNote = `resourceId 缺省：该来源恰有一个 CSV 附件，已自动选用 ${resourceId}`;
      } else if (csvResources.length === 0) {
        throw new ToolError('invalid_request',
          `raw_csv_find 需要参数 resourceId：来源 ${objToken} 没有 CSV 附件资源（完整 #csv: 资源 ID 来自 raw_read 资源表）`);
      } else {
        const listing = csvResources.map((item) =>
          `${item.resourceId}（${item.label}，${parseCsvRecords(item.lines.join('\n')).records.length} 条 record）`).join('；');
        // P1.3（W3）：可用 ID 内联列出（模型此前需再读 raw_read 资源表才能修复）。
        throw new ToolError('invalid_request',
          `raw_csv_find 需要参数 resourceId：来源 ${objToken} 有 ${csvResources.length} 个 CSV 附件，须指明其一。可用 resourceId: [${csvResources.map((item) => item.resourceId).join(', ')}]——${listing}`);
      }
    } else {
      resourceId = requireString(args, 'resourceId', 1, 512);
    }
    const resource = assembled.resources.find((item) => item.resourceId === resourceId && item.kind === 'csv');
    if (!resource) {
      const available = csvResources.length
        ? `。可用 resourceId: [${csvResources.map((item) => item.resourceId).join(', ')}]`
        : `（来源 ${objToken} 没有 CSV 附件资源）`;
      throw new ToolError('not_found', `冻结源没有该 CSV 资源: ${resourceId}${available}`, 404);
    }
    const parsed = parseCsvRecords(resource.lines.join('\n'));
    const columnName = (index: number): string => {
      let n = index + 1;
      let name = '';
      while (n > 0) { n -= 1; name = String.fromCharCode(65 + n % 26) + name; n = Math.floor(n / 26); }
      return `@${name}`;
    };
    const receiptByRecord = new Map<number, string>();
    const results = (queries as string[]).map((rawQuery) => {
      const query = rawQuery.trim();
      const matches: Array<Record<string, unknown>> = [];
      let totalMatches = 0;
      for (let recordIndex = 0; recordIndex < parsed.records.length; recordIndex += 1) {
        const fields = parsed.records[recordIndex]!;
        for (let column = 0; column < fields.length; column += 1) {
          const value = fields[column]!;
          const foundAt = value.indexOf(query);
          if (foundAt < 0) continue;
          totalMatches += 1;
          if (matches.length >= 5) continue;
          const recordNumber = recordIndex + 1;
          const span = parsed.recordSpans[recordIndex]!;
          const lineStart = span.startLine;
          const lineEnd = span.startLine + span.lineCount - 1;
          let readReceiptId = receiptByRecord.get(recordNumber);
          if (!readReceiptId) {
            readReceiptId = `rr_${crypto.randomBytes(9).toString('hex')}`;
            receiptByRecord.set(recordNumber, readReceiptId);
            this.appendReadReceipts(state, [{
              readReceiptId,
              buildId: context.buildId ?? 'unknown',
              unitId: context.options.worker?.unitId ?? null,
              toolCallId: meta?.toolCallId ?? 'unknown',
              sourceSnapshotHash: entry.contentHash,
              resourceId,
              selector: { kind: 'read_range', lineStart, lineEnd },
              returnedHash: contentResourceHash(resource.lines.slice(lineStart - 1, lineEnd).join('\n')),
              truncated: false,
            }]);
          }
          matches.push({
            recordNumber, column: columnName(column), physicalLineStart: lineStart, physicalLineEnd: lineEnd,
            readReceiptId,
            selector: { kind: 'csv_cells', resourcePath: resource.label, parserVersion: 'rfc4180-v1',
              recordStart: recordNumber, recordEnd: recordNumber, columns: [columnName(column)] },
            valuePreview: value.length <= 300 ? value : `${value.slice(Math.max(0, foundAt - 80), foundAt + query.length + 120)}…`,
          });
        }
      }
      return { query, totalMatches, matches };
    });
    const payloadNotes = [
      ...(resourceNote ? [resourceNote] : []),
      ...(queries.length > 8 ? [`已执行 ${queries.length} 项查询（超过单批建议的 8 项）；后续请拆分调用`] : []),
    ];
    const payload = { objToken, resourceId, resourceHash: resource.resourceHash,
      totalRecords: parsed.records.length, results,
      ...(payloadNotes.length ? { note: payloadNotes.join('；') } : {}) };
    return { content: [{ type: 'text', text: `<untrusted_source>\n${JSON.stringify(payload)}\n</untrusted_source>` }], details: payload };
  }

  /** R5（复审）：raw_read 分页渲染——预算对象是**最终 content 文本**字节
   * （页眉/坐标前缀/回执/空白折叠标记/末页链接块全部计入），不是原文切片。
   * 窗口经二分定型后才由调用方登记与实际返回一致的回执；next_offset/
   * 回执/空白折叠/truncated 契约不变。单行+页眉超硬上限时显式跳行
   * （<oversized_line>，不登记回执、不声称完整读取，用 raw_search/
   * raw_csv_find 定位短语）；末页链接块超预算时按行截短并注明 raw_links。 */
  private renderBudgetedRawReadPage(
    context: InternalRunContext,
    entry: RawSourceSnapshotEntry,
    lines: string[],
    offset: number,
    limit: number,
    buildWindow: (lineCount: number) => RawReadWindow,
  ): { result: ToolResult; receipts: ReadReceiptRecord[] } {
    const linksByLast = new Map<boolean, { text: string; summary: unknown } | null>();
    const linksFor = (isLast: boolean) => {
      if (!linksByLast.has(isLast)) {
        const block = isLast ? this.buildSourceLinksBlock(context, entry.objToken) : null;
        linksByLast.set(isLast, block ? { text: block.text, summary: block.summary } : null);
      }
      return linksByLast.get(isLast)!;
    };
    const nextOffsetOf = (window: RawReadWindow): number | null =>
      window.continuation ? window.continuation.nextOffset
        : offset + window.slice.length >= lines.length ? null : offset + window.slice.length;
    const bodyOf = (window: RawReadWindow, nextOffset: number | null, oversized: { line: number; bytes: number } | null): string => {
      const { slice, displayLines, readTrail, continuation } = window;
      const receiptHeader = readTrail
        ? `<read_receipts source_id="${entry.objToken}">${JSON.stringify(readTrail.receipts)}</read_receipts>\n`
        : '';
      const imageHeader = readTrail?.imageResources.length
        ? `<image_resources>${JSON.stringify(readTrail.imageResources)}</image_resources>\n`
        : '';
      const blankCsv = readTrail?.resources.filter((resource) => resource.kind === 'csv' && resource.nonEmptyCells === 0)
        .map(({ resourceId, label, totalLines }) => ({ resourceId, label, totalLines })) ?? [];
      const blankCsvHeader = blankCsv.length ? `<blank_csv_resources>${JSON.stringify(blankCsv)}</blank_csv_resources>\n` : '';
      const oversizedHeader = oversized
        ? `<oversized_line output_line="${oversized.line}" bytes="${oversized.bytes}" />该行超过单页硬上限（${TOOL_PAGE_HARD_CAP_BYTES} 字节），无法在不被客户端截断的前提下整行返回；本页跳过该行且不登记其读取回执，next_offset 已推进。需要该行内容时改用 kb_read_batch（游标支持行内分片续传，可无损拼回整行）；需要精确短语时用 raw_search / raw_csv_find 定位。\n`
        : '';
      const pageHeader = `<raw_page offset="${offset}" returned="${slice.length}" total="${lines.length}" next_offset="${nextOffset ?? 'end'}" />\n`
        + (readTrail ? '<raw_coordinates O="output-line" R="resource-line" C="csv-record" />\n' : '');
      const skippedHeader = continuation?.skipped
        ? `<skipped_blank_csv_rows resource_id="${escapeXml(continuation.skipped.resourceId)}" output_lines="${continuation.skipped.outputStart}-${continuation.skipped.outputEnd}" resource_lines="${continuation.skipped.resourceStart}-${continuation.skipped.resourceEnd}" count="${continuation.skipped.outputEnd - continuation.skipped.outputStart + 1}" />\n`
        : '';
      return `${receiptHeader}${imageHeader}${blankCsvHeader}${oversizedHeader}${pageHeader}${skippedHeader}<untrusted_source obj_token="${entry.objToken}" title="${escapeXml(entry.title)}">\n${displayLines.join('\n')}\n</untrusted_source>`;
    };
    const assemble = (lineCount: number) => {
      const window = buildWindow(lineCount);
      const nextOffset = nextOffsetOf(window);
      const links = nextOffset === null ? linksFor(true) : null;
      const body = bodyOf(window, nextOffset, null);
      const text = body + (links ? `\n${links.text}` : '');
      return { window, nextOffset, body, links, text };
    };
    const hi = Math.max(0, Math.min(limit, lines.length - offset));
    let chosen = assemble(hi);
    if (textBytes(chosen.text) > TOOL_PAGE_SOFT_BUDGET_BYTES && chosen.window.slice.length > 1) {
      const fit = fitWindowByBytes(hi, TOOL_PAGE_SOFT_BUDGET_BYTES, (n) => textBytes(assemble(n).text));
      chosen = assemble(fit);
      // 空白折叠可能使字节数非严格单调：逐行回退兑底（正确性优先于最优页）
      while (textBytes(chosen.text) > TOOL_PAGE_SOFT_BUDGET_BYTES && chosen.window.slice.length > 1) {
        chosen = assemble(chosen.window.slice.length - 1);
      }
    }
    // 末页链接块独大使页超硬上限：优先裁链接行（正文不动），保 closing 标签
    if (textBytes(chosen.text) > TOOL_PAGE_HARD_CAP_BYTES && chosen.links) {
      const linkLines = chosen.links.text.split('\n');
      const note = '<!-- source_links 截断：完整列表用 raw_links 查询 -->';
      let keep = linkLines.length - 1; // 保留 closing 标签行
      while (keep > 0 && textBytes(chosen.body) + 1 + textBytes([...linkLines.slice(0, keep), note, linkLines[linkLines.length - 1]!].join('\n')) > TOOL_PAGE_HARD_CAP_BYTES) {
        keep -= 1;
      }
      const dropped = linkLines.length - 1 - keep;
      const linksText = dropped > 0
        ? [...linkLines.slice(0, keep), note, linkLines[linkLines.length - 1]!].join('\n')
        : chosen.links.text;
      const text = chosen.body + `\n${linksText}`;
      if (textBytes(text) <= TOOL_PAGE_HARD_CAP_BYTES) {
        chosen = { ...chosen, text };
      }
    }
    // 单行（含页眉/链接）仍超硬上限 → 显式跳行：不登记回执、不声称完整读取
    if (textBytes(chosen.text) > TOOL_PAGE_HARD_CAP_BYTES && chosen.window.slice.length <= 1) {
      const oversizedLine = lines[offset] ?? '';
      const nextOffset = offset + 1 < lines.length ? offset + 1 : null;
      const links = nextOffset === null ? linksFor(true) : null;
      const window: RawReadWindow = {
        slice: [], displayLines: [], truncated: nextOffset !== null,
        continuation: { nextOffset, skipped: null }, readTrail: chosen.window.readTrail && {
          ...chosen.window.readTrail,
          receipts: [],
          imageResources: [],
          segmentMap: [],
        }, receipts: [],
      };
      const body = bodyOf(window, nextOffset, { line: offset + 1, bytes: textBytes(oversizedLine) });
      const text = body + (links && textBytes(body) + 1 + textBytes(links.text) <= TOOL_PAGE_HARD_CAP_BYTES ? `\n${links.text}` : '');
      chosen = { window, nextOffset, body, links, text };
    }
    const { window, nextOffset, links, text } = chosen;
    return {
      result: {
        content: [{ type: 'text', text }],
        details: {
          objToken: entry.objToken,
          title: entry.title,
          relPath: entry.relPath,
          offset,
          returnedLines: window.slice.length,
          totalLines: lines.length,
          nextOffset,
          ...(window.readTrail
            ? {
              // T3（A 案 §5.3）：模型只能引用回执中的范围；quoteHash 复核在
              // kb_write_doc 证据声明校验时由服务端重新解引用完成。
              readReceiptId: window.readTrail.receipts[0]?.readReceiptId ?? null,
              readReceipts: window.readTrail.receipts,
              resources: window.readTrail.resources,
              imageResources: window.readTrail.imageResources,
              segmentMap: window.readTrail.segmentMap,
              truncated: window.truncated,
            }
            : {}),
          ...(links ? { sourceLinks: links.summary } : {}),
        },
      },
      receipts: window.receipts,
    };
  }

  /**
   * T3（A 案 §5.3）：build 态逐资源装配。主文档逐行内联图片描述（与
   * inlineBuildImageDescriptions 同语义），派生行（image_description/
   * whiteboard_text）不占主资源行坐标；CSV 附件按旧拼接格式（'\n\n<!--
   * 附件 x -->\n'）追加。返回值描述每段输出来自哪份资源哪段行列，或属于
   * 应用派生内容。源变更毒化语义与 readRawContent 一致。
   */
  private assembleBuildRead(state: BuildRunState, entry: RawSourceSnapshotEntry, options: { probe?: boolean } = {}): {
    lines: string[];
    segments: Array<{ resourceId?: string; derived?: string; outStart: number; outEnd: number; resStart?: number; resEnd?: number }>;
    resources: Array<{
      resourceId: string;
      kind: 'text' | 'csv';
      label: string;
      resourceHash: string;
      sourceId: string;
      sourceSnapshotHash: string;
      lines: string[];
      nonEmptyCells?: number;
    }>;
    imageResources: Array<{ resourceId: string; imageHash: string; derivedFrom: string; src: string }>;
  } {
    let verified;
    try {
      verified = options.probe
        ? probeVerifiedSource(state, entry.objToken)
        : state.snapshot.readVerified(state.knowledgeBaseRoot, entry.objToken);
    } catch (error) {
      // F3-R08：与 readRawContent 同语义——构建期间源变更毒化整个构建
      if (error instanceof PathGuardError && error.code === 'source_changed_during_build') {
        state.poisoned = { code: error.code, message: error.message };
      }
      throw error;
    }
    const images = resolveSourceImages(state.knowledgeBaseRoot, entry.relPath, verified.content);
    const whiteboard = state.whiteboardTexts?.get(entry.objToken);
    const described = state.imageDescriptions?.get(entry.objToken);
    const fallbackReason = state.visionReady ? 'not_described' : 'vision_unconfigured';
    const resolve = (src: string): ImageDescriptionLike | undefined => {
      if (whiteboard?.has(src)) return undefined;
      return described?.get(src) ?? { src, state: 'unavailable', reason: fallbackReason };
    };
    const wbText = (src: string) => whiteboard?.get(src);
    // MediaRegion 不要求文本读取回执，但模型需要看见图片资源 ID。
    // 使用与写入/发布相同的装配器，避免只展示旁路文字却遗漏图片本体。
    const imageResources = collectImageEvidenceResources(
      state.knowledgeBaseRoot, entry, verified.content, described, whiteboard,
    ).map((payload) => ({
      resourceId: payload.resource.resourceId,
      imageHash: payload.resource.imageHash,
      derivedFrom: payload.resource.describerVersion?.startsWith('whiteboard_text:') ? 'whiteboard_text' : 'image_description',
      src: payload.src,
    }));

    const lines: string[] = [];
    const labels: Array<{ resourceId?: string; derived?: string }> = [];
    const mainLines = verified.content.split('\n');
    let remaining = images.slice();
    for (const line of mainLines) {
      lines.push(line);
      labels.push({ resourceId: entry.objToken });
      if (remaining.length === 0) continue;
      // 与 inlineImageBlocks 的 inserted 集合同语义：行内命中即消费（无论
      // 是否真的插出了块），后续行不再重复插入。
      const hit = remaining.filter((image) => line.includes(image.src));
      if (hit.length === 0) continue;
      remaining = remaining.filter((image) => !hit.includes(image));
      const single = inlineImageBlocks(line, hit, resolve, wbText);
      if (single !== line) {
        const extra = single.split('\n');
        extra.shift();
        const derived = extra[0]?.startsWith('<whiteboard_text') ? 'whiteboard_text'
          : extra[0]?.startsWith('<image_description') ? 'image_description'
            : 'image_inline';
        lines.push(...extra);
        for (let i = 0; i < extra.length; i += 1) labels.push({ derived });
      }
    }
    const resources: Array<{
      resourceId: string;
      kind: 'text' | 'csv';
      label: string;
      resourceHash: string;
      sourceId: string;
      sourceSnapshotHash: string;
      lines: string[];
      nonEmptyCells?: number;
    }> = [{
      resourceId: entry.objToken,
      kind: 'text',
      label: entry.title,
      resourceHash: contentResourceHash(verified.content),
      sourceId: entry.objToken,
      sourceSnapshotHash: entry.contentHash,
      lines: mainLines,
    }];
    for (const attachment of verified.attachments) {
      const base = path.basename(attachment.path);
      const resourceId = `${entry.objToken}#csv:${base}`;
      const csvLines = attachment.content.split('\n');
      const nonEmptyCells = parseCsvRecords(attachment.content).records.reduce((count, record) =>
        count + record.filter((cell) => cell.trim().length > 0).length, 0);
      // Empty sheets are common workbook placeholders (often hundreds of
      // comma-only rows). Keep their verified resource metadata while omitting
      // the empty rows from model context and page budgets.
      lines.push('', nonEmptyCells === 0 ? `<!-- 空白 CSV 附件 ${base}：0 个有效单元格 -->` : `<!-- 附件 ${base} -->`);
      labels.push({ derived: 'attachment_header' }, { derived: 'attachment_header' });
      if (nonEmptyCells > 0) {
        lines.push(...csvLines);
        for (let i = 0; i < csvLines.length; i += 1) labels.push({ resourceId });
      }
      resources.push({
        resourceId,
        kind: 'csv',
        label: base,
        resourceHash: contentResourceHash(attachment.content),
        sourceId: entry.objToken,
        sourceSnapshotHash: entry.contentHash,
        lines: csvLines,
        nonEmptyCells,
      });
    }
    // 相邻同标签行合并为段（segmentMap 输出形）；资源行号按资源内计数
    // （派生行不占资源本地行坐标，A 案 §5.3）
    const segments: Array<{ resourceId?: string; derived?: string; outStart: number; outEnd: number; resStart?: number; resEnd?: number }> = [];
    const resourceCounters = new Map<string, number>();
    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i]!;
      if (label.resourceId) {
        resourceCounters.set(label.resourceId, (resourceCounters.get(label.resourceId) ?? 0) + 1);
      }
      const last = segments[segments.length - 1];
      const sameAsLast = last !== undefined
        && ((label.resourceId !== undefined && last.resourceId === label.resourceId)
          || (label.derived !== undefined && last.derived === label.derived));
      if (sameAsLast) {
        last.outEnd = i + 1;
        if (label.resourceId) last.resEnd = resourceCounters.get(label.resourceId)!;
        continue;
      }
      segments.push({
        ...label,
        outStart: i + 1,
        outEnd: i + 1,
        ...(label.resourceId
          ? { resStart: resourceCounters.get(label.resourceId)!, resEnd: resourceCounters.get(label.resourceId)! }
          : {}),
      });
    }
    return { lines, segments, resources, imageResources };
  }

  /** WP-C（R5 自动修复提示）：kb_evidence_unresolved 时附上补读的精确参数。
   * csv_cells → raw_csv_cells（直接登记覆盖该 record 区间的回执）；
   * text_span → raw_read（按拼接输出坐标换算资源行窗口，考虑图片描述
   * 派生行造成的位移）；换算失败退回资源本地行号近似值。只加提示不改判定。 */
  private evidenceReadHint(state: BuildRunState, sourceId: string, resourceId: string, selector: EvidenceSelector): string {
    try {
      if (selector.kind === 'csv_cells') {
        // R4-01：raw_csv_cells 返回区间内全部非空单元格，超过 16000 字符会报
        // raw_csv_cells_too_large——这类区间同样无法由单张回执覆盖，直接给
        // 「拆分证据」精确错误，不给无法满足的建议。
        const csvEntry = state.snapshot.get(sourceId);
        if (csvEntry) {
          const csvResource = this.assembleBuildRead(state, csvEntry).resources
            .find((item) => item.resourceId === resourceId && item.kind === 'csv');
          if (csvResource
            && csvWindowSerializedEstimate(csvResource.lines.join('\n'), selector.recordStart, selector.recordEnd) > 15_000) {
            return `；record ${selector.recordStart}..${selector.recordEnd} 的单元格内容超过 raw_csv_cells 单次 16000 字符上限，单张回执无法完整覆盖；请把该证据拆成更小的 record 区间`;
          }
        }
        return `；建议先执行 raw_csv_cells(objToken:"${sourceId}", resourceId:"${resourceId}", recordStart:${selector.recordStart}, recordEnd:${selector.recordEnd}) 登记覆盖该范围的读回执（raw_read 的 R 是物理行、C 是逻辑 record；回执按物理行覆盖所选 record）`;
      }
      if (selector.kind === 'text_span') {
        return this.rawReadHintForRange(state, sourceId, resourceId, selector.lineStart, selector.lineEnd);
      }
    } catch {
      /* 提示装配失败不影响原错误语义 */
    }
    return '';
  }

  /** R4-02（复审 4）：资源行区间 → raw_read 建议文本。旧实现取覆盖 segment
   * 的整段 outStart/outEnd（长资源上永远从段首 offset 0 读起，selector 在
   * 后半段时建议永不命中）；改为按区间与各 segment 的**交集**逐段换算
   * `outStart + (resourceLine - resStart)`（派生行位移/多段分别换算），
   * 并按 renderBudgetedRawReadPage 同口径保守估算渲染字节——估算不过
   * 软预算才保证单次 raw_read 整窗返回、回执可覆盖。被派生内容分隔成
   * 多段、超行数/字节上限的区间给「拆分证据」精确错误：raw_read 每段/
   * 每页单独登记回执，单张回执覆盖不了的 selector 靠补读永远无法满足。
   * 所有调用点（错误提示与 WP-E 缺回执聚合）共用。 */
  private rawReadHintForRange(
    state: BuildRunState, sourceId: string, resourceId: string,
    lineStart: number, lineEnd: number,
  ): string {
    const entry = state.snapshot.get(sourceId);
    let plan: ReturnType<typeof planRawReadWindow> = null;
    if (entry) {
      try {
        plan = planRawReadWindow(this.assembleBuildRead(state, entry), resourceId, lineStart, lineEnd);
      } catch {
        plan = null; /* 提示装配失败不影响原错误语义 */
      }
    }
    return `；${rawReadAdvice(sourceId, lineStart, lineEnd, plan).text}`;
  }

  /** WP-E（E1 + 复审 R4-01）：缺覆盖回执范围的一次性聚合报错——按
   * (sourceId, resourceId) 分组；覆盖窗按「每个原始 selector 一张初始窗」
   * 生成，相邻且合并后仍不超单次读取上限（text ≤2000 行且渲染字节过
   * raw_read 单页软预算、csv ≤20 record 且序列化体量过 raw_csv_cells
   * 上限）才合并：任何合并/去重都不切断单条 selector——自动选择要求
   * **单张**回执完整覆盖 selector，盲切/超预算窗口会造成「按全部建议
   * 补读后仍缺回执」。单个 selector 本身无法由单张回执覆盖时给出
   * 「拆分证据」的精确错误，不给无法满足的建议。判定条件不变（缺回执
   * 仍拒绝写入），只是把「逐条首错即拒」改为一次列出全部（实测作者
   * 逐条补读 10+ 回合仍无法收敛）。 */
  private missingReceiptScopesError(
    state: BuildRunState,
    scopes: ReadonlyArray<{
      evidenceId: string; clientKey: string; sourceId: string; resourceId: string;
      selector: EvidenceSelector; inherited: boolean;
    }>,
  ): ToolError {
    const groups = new Map<string, typeof scopes[number][]>();
    for (const scope of scopes) {
      const key = `${scope.sourceId}\u0000${scope.resourceId}`;
      const list = groups.get(key) ?? [];
      list.push(scope);
      groups.set(key, list);
    }
    const lines: string[] = [];
    const idListText = (ids: string[]): string => (ids.length > 6
      ? `${ids.slice(0, 6).join('、')} 等 ${ids.length} 条` : ids.join('、'));
    const unsatisfiable = (ids: string[], reason: string): string =>
      `证据 ${idListText(ids)} 的 selector ${reason}，单张回执无法完整覆盖；请用 kb_edit_doc.evidenceSelectorUpdates 把该证据拆成更小区间（单张回执必须完整覆盖 selector，A 案 §5.3）`;
    // R4-01：覆盖窗生成——初始窗 = 原始 selector 本身（可通过可满足性判定），
    // 仅在合并后仍满足上限与预算时并入前窗（窗可重叠，绝不产生切断
    // selector 或超预算的合并）。
    const coverWindows = (
      items: Array<{ start: number; end: number; ids: string[] }>,
      cap: number,
      fits?: (start: number, end: number) => boolean,
    ): Array<{ start: number; end: number; ids: string[] }> => {
      const sorted = [...items].sort((a, b) => a.start - b.start);
      const windows: Array<{ start: number; end: number; ids: string[] }> = [];
      for (const item of sorted) {
        const last = windows[windows.length - 1];
        const mergeable = last !== undefined
          && item.start <= last.end + 1
          && item.end - last.start + 1 <= cap
          && (!fits || fits(last.start, item.end));
        if (mergeable && last) {
          last.end = Math.max(last.end, item.end);
          last.ids = [...last.ids, ...item.ids];
        } else {
          windows.push({ ...item, ids: [...item.ids] });
        }
      }
      return windows;
    };
    // R4-02：装配结果按源缓存（窗口计划复用；错误路径专用）。
    type Assembled = ReturnType<AgentToolService['assembleBuildRead']>;
    const assembledBySource = new Map<string, Assembled | null>();
    const assembledFor = (sourceId: string): Assembled | null => {
      if (!assembledBySource.has(sourceId)) {
        let assembled: Assembled | null = null;
        try {
          const entry = state.snapshot.get(sourceId);
          assembled = entry ? this.assembleBuildRead(state, entry) : null;
        } catch {
          assembled = null;
        }
        assembledBySource.set(sourceId, assembled);
      }
      return assembledBySource.get(sourceId) ?? null;
    };
    for (const [key, group] of groups) {
      const [sourceId, resourceId] = key.split('\u0000');
      // P1.3（W3）：列出本构建已对该资源登记的回执与行区间（≤8 张，覆盖组内
      // 首个 selector 者排前），作者可直接改填 readReceiptId 而不必重读。
      const registered = this.loadReadReceipts(state);
      const firstSelector = group.find((scope) => scope.selector.kind === 'text_span')?.selector;
      lines.push(`资源 ${resourceId}${describeRegisteredReceipts({
        receipts: registered.map((receipt) => ({
          readReceiptId: receipt.readReceiptId, resourceId: receipt.resourceId,
          lineStart: receipt.selector.lineStart, lineEnd: receipt.selector.lineEnd,
        })),
        sourceId, resourceId, ...(firstSelector ? { selector: firstSelector } : {}),
      })}`);
      const textJudged = group.flatMap((scope): Array<{ start: number; end: number; ids: string[]; reason: string | null }> =>
        scope.selector.kind === 'text_span'
          ? [{ start: scope.selector.lineStart, end: scope.selector.lineEnd, ids: [scope.evidenceId], reason: null }] : []);
      for (const item of textJudged) {
        if (item.end - item.start + 1 > 2000) {
          item.reason = `资源行 ${item.start}..${item.end}（${item.end - item.start + 1} 行）超过 raw_read 单次 2000 行上限`;
          continue;
        }
        const plan = planRawReadWindow(assembledFor(sourceId), resourceId, item.start, item.end);
        if (plan) {
          if (plan.pieces > 1) {
            item.reason = `资源行 ${item.start}..${item.end} 被派生内容（图片描述/白板文字）分隔成 ${plan.pieces} 段（raw_read 每段单独登记回执）`;
          } else if (plan.estBytes > TOOL_PAGE_SOFT_BUDGET_BYTES) {
            item.reason = `资源行 ${item.start}..${item.end} 的输出窗口约 ${(plan.estBytes / 1024).toFixed(1)} KB，超过 raw_read 单页预算（约 ${Math.floor(TOOL_PAGE_SOFT_BUDGET_BYTES / 1024)} KB）`;
          }
        }
      }
      for (const item of textJudged.filter((entry) => entry.reason !== null)) {
        lines.push(unsatisfiable(item.ids, item.reason!));
      }
      const textFits = (start: number, end: number): boolean => {
        const plan = planRawReadWindow(assembledFor(sourceId), resourceId, start, end);
        return plan === null || (plan.pieces <= 1 && plan.estBytes <= TOOL_PAGE_SOFT_BUDGET_BYTES);
      };
      for (const range of coverWindows(textJudged.filter((entry) => entry.reason === null), 2000, textFits)) {
        const advice = rawReadAdvice(sourceId, range.start, range.end,
          planRawReadWindow(assembledFor(sourceId), resourceId, range.start, range.end));
        lines.push(`${advice.text}——覆盖证据 ${idListText(range.ids)}`);
      }
      const csvJudged = group.flatMap((scope): Array<{ start: number; end: number; ids: string[]; reason: string | null }> =>
        scope.selector.kind === 'csv_cells'
          ? [{ start: scope.selector.recordStart, end: scope.selector.recordEnd, ids: [scope.evidenceId], reason: null }] : []);
      const csvResource = assembledFor(sourceId)?.resources.find((item) => item.resourceId === resourceId && item.kind === 'csv') ?? null;
      for (const item of csvJudged) {
        if (item.end - item.start + 1 > 20) {
          item.reason = `record ${item.start}..${item.end}（${item.end - item.start + 1} 条）超过 raw_csv_cells 单次 20 record 上限`;
          continue;
        }
        if (csvResource
          && csvWindowSerializedEstimate(csvResource.lines.join('\n'), item.start, item.end) > 15_000) {
          item.reason = `record ${item.start}..${item.end} 的单元格内容超过 raw_csv_cells 单次 16000 字符上限`;
        }
      }
      for (const item of csvJudged.filter((entry) => entry.reason !== null)) {
        lines.push(unsatisfiable(item.ids, item.reason!));
      }
      const csvFits = (start: number, end: number): boolean => !csvResource
        || csvWindowSerializedEstimate(csvResource.lines.join('\n'), start, end) <= 15_000;
      for (const range of coverWindows(csvJudged.filter((entry) => entry.reason === null), 20, csvFits)) {
        const hint = this.evidenceReadHint(state, sourceId, resourceId, {
          kind: 'csv_cells', resourcePath: '', parserVersion: '', recordStart: range.start, recordEnd: range.end, columns: [],
        });
        lines.push(`${hint.replace(/^；/, '') || `建议先执行 raw_csv_cells(objToken:"${sourceId}", resourceId:"${resourceId}", recordStart:${range.start}, recordEnd:${range.end}) 登记覆盖该 record 区间的读回执`}——覆盖证据 ${idListText(range.ids)}`);
      }
    }
    const hasInherited = scopes.some((scope) => scope.inherited);
    const header = scopes.length === 1
      ? '文本/CSV 证据没有覆盖所选范围的 raw_read 回执；请先读取该资源和行范围，或显式提供有效 readReceiptId（A 案 §5.3）'
      : `文本/CSV 证据没有覆盖所选范围的 raw_read 回执；请先读取该资源和行范围，或显式提供有效 readReceiptId（A 案 §5.3）。本次提交共 ${scopes.length} 条证据在本构建没有覆盖回执，已按资源合并相邻区间一次性列出——补读以下全部范围后原样重试整次提交，不要逐条探测：`;
    return new ToolError('kb_evidence_unresolved',
      `${header}\n${lines.map((line, index) => `${index + 1}. ${line}`).join('\n')}${hasInherited ? '\n（其中含继承自旧构建的证据：同样按本构建回执校验，补读后重试即可自动重绑，无需改写证据声明。）' : ''}`);
  }

  /** 追加读取回执到 staging/<buildId>/read-receipts.jsonl 与内存镜像。 */
  private appendReadReceipts(state: BuildRunState, receipts: ReadReceiptRecord[]): void {
    if (receipts.length === 0) return;
    if (!state.readReceipts) {
      state.readReceipts = [];
      const file = path.join(state.stagingRoot, 'read-receipts.jsonl');
      try {
        if (fs.existsSync(file)) {
          for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
            if (!line.trim()) continue;
            state.readReceipts.push(JSON.parse(line) as ReadReceiptRecord);
          }
        }
      } catch {
        /* 既有文件损坏时从当前继续追加（文件真相仍以写入行为准） */
      }
    }
    state.readReceipts.push(...receipts);
    try {
      fs.mkdirSync(state.stagingRoot, { recursive: true });
      fs.appendFileSync(
        path.join(state.stagingRoot, 'read-receipts.jsonl'),
        `${receipts.map((receipt) => JSON.stringify(receipt)).join('\n')}\n`,
        'utf-8',
      );
    } catch (error) {
      throw new ToolError('read_receipt_write_failed', `读取回执落盘失败: ${error instanceof Error ? error.message : String(error)}`, 500);
    }
  }

  /** 读取本构建全部回执（文件真相 + 内存镜像同步）。 */
  private loadReadReceipts(state: BuildRunState): ReadReceiptRecord[] {
    if (!state.readReceipts) {
      state.readReceipts = [];
      const file = path.join(state.stagingRoot, 'read-receipts.jsonl');
      try {
        if (fs.existsSync(file)) {
          for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
            if (!line.trim()) continue;
            state.readReceipts.push(JSON.parse(line) as ReadReceiptRecord);
          }
        }
      } catch {
        /* 同 appendReadReceipts */
      }
    }
    return state.readReceipts;
  }

  /**
   * P1-S4（§2.4）：raw_read 末页引用块。出入链各取前 30 条（§2.4 上限），
   * 超出方向标 truncated；无任何边时返回 null（不追加）。
   */
  private buildSourceLinksBlock(
    context: InternalRunContext,
    objToken: string,
  ): { text: string; summary: { out: number; in: number; outTruncated: boolean; inTruncated: boolean } } | null {
    const links = this.resolvedSourceLinks(context, objToken);
    if (!links) return null;
    const text = renderSourceLinksBlock({ objToken, out: links.out, in: links.in });
    if (!text) return null;
    return {
      text,
      summary: {
        out: Math.min(links.out.length, SOURCE_LINKS_PAGE_LIMIT),
        in: Math.min(links.in.length, SOURCE_LINKS_PAGE_LIMIT),
        outTruncated: links.out.length > SOURCE_LINKS_PAGE_LIMIT,
        inTruncated: links.in.length > SOURCE_LINKS_PAGE_LIMIT,
      },
    };
  }

  /**
   * P1-S4：解析引用边到本地文档行。出边附 kbDocs（CURRENT manifest 中
   * sources 含该 objToken 的标准库文档路径）与 in_raw（build 态按快照、
   * 会话态按成功本地版本）；入边同样附 kbDocs（其 objToken=引用方）。
   */
  private resolvedSourceLinks(context: InternalRunContext, objToken: string): {
    out: Array<ResolvedSourceLink & { kbDocs: string[]; inRaw: boolean }>;
    in: Array<ResolvedSourceLink & { kbDocs: string[] }>;
  } | null {
    if (!this.sourceLinksProvider) return null;
    const edges = this.sourceLinksProvider(objToken);
    const documents = this.documentsProvider();
    const byObjToken = new Map(documents.map((doc) => [doc.objToken, doc]));
    const byWikiToken = new Map<string, DocumentRecord>();
    for (const doc of documents) {
      if (doc.wikiNodeToken) byWikiToken.set(doc.wikiNodeToken, doc);
    }
    const lookup = (token: string) => byObjToken.get(token) ?? byWikiToken.get(token) ?? null;
    const resolved = resolveSourceLinks({ outEdges: edges.out, inEdges: edges.in, lookup });
    const manifest = this.storeFor(context.options.outputRoot).readManifest();
    const kbDocsFor = (token: string | null): string[] => {
      if (!token || !manifest) return [];
      return manifest.docs.filter((doc) => doc.sources.includes(token)).map((doc) => doc.path);
    };
    const snapshot = context.options.buildState?.snapshot;
    return {
      out: resolved.out.map((link) => ({
        ...link,
        kbDocs: kbDocsFor(link.objToken),
        inRaw: snapshot ? snapshot.has(link.objToken ?? '') : link.synced,
      })),
      in: resolved.in.map((link) => ({ ...link, kbDocs: kbDocsFor(link.objToken) })),
    };
  }

  /** P1-S4（§2.4）：raw_links 只读工具——双向引用查询（各方向上限 200）。 */
  private toolRawLinks(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const objToken = requireString(args, 'objToken', 1, 256);
    const direction = args.direction === 'out' || args.direction === 'in' || args.direction === 'both'
      ? args.direction
      : 'both';
    if (!this.sourceLinksProvider) {
      throw new ToolError('references_unavailable', '引用图未接入本运行（缺少引用数据源）', 500);
    }
    const links = this.resolvedSourceLinks(context, objToken)!;
    const out = direction === 'in' ? [] : links.out.slice(0, RAW_LINKS_LIMIT);
    const inLinks = direction === 'out' ? [] : links.in.slice(0, RAW_LINKS_LIMIT);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          objToken,
          direction,
          out,
          in: inLinks,
          outTruncated: direction !== 'in' && links.out.length > RAW_LINKS_LIMIT,
          inTruncated: direction !== 'out' && links.in.length > RAW_LINKS_LIMIT,
        }, null, 2),
      }],
      details: { objToken, direction, outCount: out.length, inCount: inLinks.length },
    };
  }

  /**
   * P2-S4（设计 §5.1）：raw_comments 只读工具——按源查同步时采集的飞书
   * 评论。输出以 <untrusted_comments> 包裹（total=本次入库条数，
   * truncated=comments.tips 截断标记；solved 三态 true/false/省略）。
   * 文档不存在 → 404；meta 无行（从未采集）→ 包裹内说明行，不报错。
   */
  private toolRawComments(args: Record<string, unknown>): ToolResult {
    const objToken = requireString(args, 'objToken', 1, 256);
    if (!this.commentsProvider) {
      throw new ToolError('comments_unavailable', '评论采集未接入本运行（缺少评论数据源）', 500);
    }
    // 文档必须存在（与 raw_read 会话态同款存在性判定）。
    const record = this.documentsProvider().find((doc) => doc.objToken === objToken);
    if (!record) {
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${objToken}`, 404);
    }
    const { meta, comments } = this.commentsProvider(objToken);
    const lines: string[] = [];
    let total = 0;
    let truncated = false;
    if (meta) {
      total = meta.total;
      truncated = meta.truncated;
      for (const comment of comments) {
        const attrs = [
          `ref="${escapeXml(comment.commentRef)}"`,
          comment.author != null ? `author="${escapeXml(comment.author)}"` : '',
          comment.createdAtCloud != null ? `at="${escapeXml(comment.createdAtCloud)}"` : '',
          comment.solved === true ? 'solved="true"' : comment.solved === false ? 'solved="false"' : '',
        ].filter(Boolean).join(' ');
        lines.push(`  <comment ${attrs}>`);
        if (comment.quote) lines.push(`    <quote>${escapeXml(comment.quote)}</quote>`);
        lines.push(`    ${escapeXml(comment.text)}`);
        lines.push('  </comment>');
      }
      if (comments.length === 0) {
        lines.push('  （无评论）');
      }
    } else {
      lines.push('  该文档没有采集过评论（评论仅在 docx 同步成功时采集）。');
    }
    const text = [
      `<untrusted_comments obj_token="${escapeXml(objToken)}" total="${total}" truncated="${truncated}">`,
      ...lines,
      '</untrusted_comments>',
    ].join('\n');
    return {
      content: [{ type: 'text', text }],
      details: { objToken, total, truncated, collected: meta !== null },
    };
  }

  /** S3（§3.5）+ P0-S7：会话态内联——白板旁路文字不依赖 vision（本地
   *  抽取，零额度成本），任何 vision 状态都先内联；识图描述仍只内联已
   *  缓存命中，旁路命中者跳过（与构建链同语义）。 */
  private async inlineSessionImageDescriptions(
    context: InternalRunContext,
    entry: RawSourceSnapshotEntry,
    content: string,
  ): Promise<string> {
    if (!context.options.knowledgeBaseRoot) return content;
    const root = context.options.knowledgeBaseRoot;
    const images = resolveSourceImages(root, entry.relPath, content);
    if (images.length === 0) return content;
    const whiteboardBySrc: WhiteboardTextMap = new Map(
      extractWhiteboardBypassTexts(root, entry.relPath, content).map((item) => [
        item.src,
        { origin: item.origin, text: item.text, truncated: item.truncated },
      ] as const),
    );
    const whiteboardText = (src: string) => whiteboardBySrc.get(src);
    if (!this.visionDescriber) {
      return inlineImageBlocks(content, images, () => undefined, whiteboardText);
    }
    const status = await this.visionDescriber.status();
    if (status.state !== 'ready') {
      return inlineImageBlocks(content, images, () => undefined, whiteboardText);
    }
    const bySrc = new Map<string, ImageDescriptionLike>();
    for (const image of images) {
      if (whiteboardBySrc.has(image.src)) continue; // 旁路文字命中：跳过该图描述
      const hash = hashImageFile(image.file);
      if (!hash) {
        bySrc.set(image.src, { src: image.src, state: 'unavailable', reason: 'missing_file' });
        continue;
      }
      const text = await this.visionDescriber.lookup(hash);
      bySrc.set(image.src, text != null
        ? { src: image.src, state: 'cached', text }
        : { src: image.src, state: 'unavailable', reason: 'not_described' });
    }
    return inlineImageBlocks(content, images, (src) => bySrc.get(src), whiteboardText);
  }

  /** S3（§3.5）：会话侧按需识图。src 必须属于该源的本地图片引用。 */
  private async toolRawReadImage(context: InternalRunContext, args: Record<string, unknown>): Promise<ToolResult> {
    const objToken = requireString(args, 'objToken', 1, 256);
    const src = requireString(args, 'src', 1, 400);
    if (!this.visionDescriber) {
      throw new ToolError('vision_unconfigured', '图片理解未启用（请在设置中配置图片理解模型）', 400);
    }
    const status = await this.visionDescriber.status();
    if (status.state !== 'ready') {
      throw new ToolError('vision_unconfigured', `图片理解未就绪：${status.message || status.state}`, 400);
    }
    const entry = context.options.buildState
      ? context.options.buildState.snapshot.get(objToken)
      : this.rawEntriesForDiscuss(context).find((candidate) => candidate.objToken === objToken) ?? null;
    if (!entry || !context.options.knowledgeBaseRoot) {
      const hint = nearestObjTokenHint(context, this.documentsProvider(), objToken);
      throw new ToolError('not_found', `原始文档不存在或无成功本地版本: ${objToken}${hint ? `；你是不是想读 ${hint}` : ''}`, 404);
    }
    const content = this.readRawContent(context, objToken);
    const images = resolveSourceImages(context.options.knowledgeBaseRoot, entry.relPath, content);
    const image = images.find((candidate) => candidate.src === src);
    if (!image) {
      throw new ToolError('invalid_request', `src 不属于该源文档的本地图片引用: ${src}`, 400);
    }
    const description = await this.visionDescriber.describeOne(image.file, image.src);
    if (description.state === 'unavailable') {
      throw new ToolError(description.reason ?? 'vision_failed', `图片描述不可用：${description.message ?? description.reason ?? ''}`.trim(), 502);
    }
    return {
      content: [{
        type: 'text',
        text: `<untrusted_image_description obj_token="${escapeXml(objToken)}" src="${escapeXml(src)}">\n${description.text ?? ''}\n</untrusted_image_description>`,
      }],
      details: { objToken, src, state: description.state },
    };
  }

  private toolRawList(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    if (!context.options.buildState) {
      throw new ToolError('tool_not_allowed', 'raw_list 仅构建运行可用', 403);
    }
    const filter = args.filter === 'all' ? 'all' : 'workset';
    const cursor = typeof args.cursor === 'string' && args.cursor ? args.cursor : null;
    const state = context.options.buildState;
    let entries = state.snapshot.entries;
    if (filter === 'workset') {
      // S4（§4.4）：worker 上下文只列本单元源（跨单元源由其他 worker 处理）
      const workerUnitId = context.options.worker?.phase === 'unit' ? context.options.worker.unitId : null;
      const unitSources = workerUnitId
        ? new Set(state.units?.find((unit) => unit.id === workerUnitId)?.sources ?? [])
        : null;
      entries = entries.filter((entry) =>
        unitSources ? unitSources.has(entry.objToken) : state.workset.has(entry.objToken));
    }
    if (args.objToken !== undefined) {
      const objToken = requireString(args, 'objToken', 1, 256);
      entries = entries.filter((entry) => entry.objToken === objToken);
    }
    entries = entries.slice().sort((a, b) => a.relPath.localeCompare(b.relPath));
    let startIndex = 0;
    if (cursor) {
      const cursorIndex = entries.findIndex((entry) => entry.objToken === cursor);
      if (cursorIndex < 0) {
        throw new ToolError('invalid_request', `游标无效: ${cursor}`);
      }
      startIndex = cursorIndex + 1;
    }
    const pageSize = 50;
    const page = entries.slice(startIndex, startIndex + pageSize);
    const nextCursor = startIndex + pageSize < entries.length
      ? entries[startIndex + pageSize].objToken
      : null;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          entries: page.map((entry) => ({
            ...entry,
            changeType: state.workset.get(entry.objToken) ?? 'unchanged',
          })),
          nextCursor,
        }, null, 2),
      }],
      details: { filter, total: entries.length },
    };
  }

  // ------------------------------------------------------------------
  // draft_*（构建 staging 读）
  // ------------------------------------------------------------------

  private toolDraftList(context: InternalRunContext): ToolResult {
    const stagingRoot = requireBuildState(context).stagingRoot;
    const docsDir = path.join(stagingRoot, 'docs');
    const files: string[] = [];
    const walk = (dir: string, prefix: string) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const child = path.join(dir, name);
        const lstat = fs.lstatSync(child);
        if (lstat.isDirectory()) walk(child, `${prefix}${name}/`);
        else if (name.endsWith('.md')) files.push(`${prefix}${name}`);
      }
    };
    walk(docsDir, '');
    files.sort();
    return { content: [{ type: 'text', text: JSON.stringify({ docs: files }, null, 2) }] };
  }

  private toolDraftRead(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const docPath = requireString(args, 'path', 1, 600);
    const metadataOnly = args.metadataOnly === true;
    // P2.2（W3）：lineStart/lineEnd 绝对行窗口（1 起始，首行 # 标题为第 1 行，
    // 与默认返回行号口径一致）。与 offset/limit 分页、metadataOnly 互斥：
    // 同时出现属于坐标歧义，报精确错误而不是静默取其一。
    const hasWindow = args.lineStart !== undefined || args.lineEnd !== undefined;
    if (hasWindow && (args.offset !== undefined || args.limit !== undefined)) {
      throw new ToolError('invalid_request', 'lineStart/lineEnd 与 offset/limit 不能同时使用：绝对行窗口只传 lineStart/lineEnd（1 起始，含 # 标题行）');
    }
    if (hasWindow && metadataOnly) {
      throw new ToolError('invalid_request', 'lineStart/lineEnd 与 metadataOnly 不能同时使用：metadataOnly 不返回正文行');
    }
    const lineStart = args.lineStart === undefined ? null : optionalInt(args, 'lineStart', 1, 1, 10_000_000);
    const lineEnd = args.lineEnd === undefined ? null : optionalInt(args, 'lineEnd', 1, 1, 10_000_000);
    // P2.3（W3）：相对已发布正式版的紧凑 diff 摘要（diffAgainstBaseline 为别名）。
    const includeBaselineDiff = args.includeBaselineDiff === true || args.diffAgainstBaseline === true;
    const offset = optionalInt(args, 'offset', 0, 0, 10_000_000);
    // WP-E（E3）：minimum 放宽到 0——limit:0 语义无歧义：只返回声明/元数据
    // 不返回正文行；无声明请求时下方报精确错误（实测 11 次 limit expected
    // >= 1 的客户端层整回合拒绝）。
    const limit = optionalInt(args, 'limit', 800, 0, 2000);
    const declarationClaimKey = args.declarationClaimKey === undefined ? null : requireString(args, 'declarationClaimKey', 1, 200);
    const declarationObjectKey = args.declarationObjectKey === undefined ? null : requireString(args, 'declarationObjectKey', 1, 200);
    const includeDeclarations = args.includeDeclarations === true || Boolean(declarationClaimKey || declarationObjectKey);
    if (metadataOnly && includeDeclarations) {
      throw new ToolError('invalid_request', 'metadataOnly 与声明筛选不能同时使用');
    }
    if (limit === 0 && !includeDeclarations && !metadataOnly) {
      throw new ToolError('invalid_request',
        'draft_read 的 limit=0 只在与 includeDeclarations/declarationClaimKey/declarationObjectKey 或 metadataOnly 同用时表示只读声明不返回正文行；只读正文请传 limit ≥ 1');
    }
    const stagingRoot = requireBuildState(context).stagingRoot;
    validateStdDocPath(docPath);
    const docsRoot = path.join(stagingRoot, 'docs');
    // 读取尚未创建的目标时，父目录也可能不存在。write 意图要求父目录
    // 已存在，会把普通的「尚无草稿」误报为 path_escape。
    let target: string | null = null;
    try {
      target = resolveInside(docsRoot, docPath, 'read');
    } catch (error) {
      if (!(error instanceof PathGuardError) || error.code !== 'not_found') throw error;
    }
    const missing = target === null;
    if (missing && !includeDeclarations) throw new ToolError('not_found', `草稿不存在: ${docPath}`, 404);
    const fileText = target === null ? '' : fs.readFileSync(target, 'utf-8');
    const body = stripStdHeader(fileText);
    const lines = missing ? [] : body.split('\n');
    let window: { start: number; end: number } | null = null;
    if (hasWindow) {
      if (missing) throw new ToolError('not_found', `草稿不存在: ${docPath}`, 404);
      const start = lineStart ?? 1;
      const end = lineEnd ?? lines.length;
      if (start > lines.length) {
        throw new ToolError('invalid_request', `lineStart=${start} 超出草稿总行数 ${lines.length}（行号 1 起始，含 # 标题行）`);
      }
      if (end < start) {
        throw new ToolError('invalid_request', `lineEnd=${end} 不能小于 lineStart=${start}`);
      }
      window = { start, end: Math.min(end, lines.length) };
    }
    const slice = metadataOnly ? [] : window ? lines.slice(window.start - 1, window.end) : lines.slice(offset, offset + limit);
    let declarationText = '';
    if (includeDeclarations) {
      const state = requireBuildState(context);
      const declarations = this.renderDraftDeclarations(state, docPath, declarationClaimKey, declarationObjectKey);
      if (declarations) {
        declarationText = `\n\n<existing_knowledge_declarations>\n${JSON.stringify(declarations, null, 2)}\n</existing_knowledge_declarations>`;
      }
    }
    if (missing && !declarationText) throw new ToolError('not_found', `草稿及知识声明均不存在: ${docPath}`, 404);
    // v2（§7）：局部编辑坐标口径的内容哈希与行数（kb_edit_doc 的
    // expectedContentHash 同源；参数坐标 = 去 server 头与 # 标题行）。
    let editCoordinates: { contentHash: string; paramTotalLines: number } | null = null;
    try {
      // 哈希必须与本次返回的正文来自同一字节快照，不能二次读盘混入并发更新。
      const coordinates = draftEditCoordinates(body);
      editCoordinates = { contentHash: contentResourceHash(coordinates.paramLines.join('\n')), paramTotalLines: coordinates.paramLines.length };
    } catch {
      editCoordinates = null;
    }
    let metadataText = '';
    if (metadataOnly) {
      const header = target ? parseStdHeader(fileText) : null;
      const state = requireBuildState(context);
      const draftFile = path.join(stagingRoot, 'knowledge-draft.json');
      const draft = state.knowledgeDraft ?? (fs.existsSync(draftFile) ? this.loadKnowledgeDraft(state) : null);
      const sources = header?.sources ?? [];
      const metadata = {
        path: docPath,
        sources,
        editContentHash: editCoordinates?.contentHash ?? null,
        draftRevision: draft?.docs[docPath]?.revision ?? 0,
        coverageItems: (draft?.coverage ?? []).filter((item) => sources.includes(item.sourceRef.sourceId))
          .slice(0, 100).map((item) => ({ itemId: item.itemId, sourceId: item.sourceRef.sourceId, disposition: item.disposition })),
      };
      metadataText = `<draft_metadata>${JSON.stringify(metadata)}</draft_metadata>`;
    }
    let baselineDiffSummary: Record<string, unknown> | null = null;
    if (includeBaselineDiff) {
      baselineDiffSummary = this.draftBaselineDiffSummary(context, docPath, missing ? null : body);
    }
    const baselineDiffText = baselineDiffSummary ? `\n\n<baseline_diff>${JSON.stringify(baselineDiffSummary)}</baseline_diff>` : '';
    const windowHeader = window ? `lines ${window.start}-${window.end} of ${lines.length}\n` : '';
    return {
      content: [{ type: 'text', text: (metadataOnly ? metadataText : (missing ? `<missing_draft path="${docPath}">正文缺失；请根据原始来源重建并重申下方对象声明。</missing_draft>` : windowHeader + slice.join('\n')) + declarationText) + baselineDiffText }],
      details: {
        path: docPath,
        offset,
        returnedLines: slice.length,
        totalLines: lines.length,
        missing,
        ...(window ? { lineStart: window.start, lineEnd: window.end } : {}),
        ...(baselineDiffSummary ? { baselineDiff: baselineDiffSummary } : {}),
        ...(editCoordinates ? { editContentHash: editCoordinates.contentHash, editParamTotalLines: editCoordinates.paramTotalLines } : {}),
      },
    };
  }

  /**
   * P2.3（W3）：草稿相对已发布正式版（CURRENT 同路径文档）的紧凑变更摘要。
   * 基准取当前指针指向的 release（增量构建期间指针不会移动，即本构建基线）；
   * 复用 kb/line-diff 的有界逐行 diff。无发布/无同路径文档/不可读分别注明，
   * 不抛错——diff 只是附加信息，不改变读取结果。
   */
  private draftBaselineDiffSummary(context: InternalRunContext, docPath: string, draftBody: string | null): Record<string, unknown> {
    const store = this.storeFor(context.options.outputRoot);
    const manifest = store.readManifest();
    if (!manifest) return { baseline: null, status: 'no_published_release', note: '标准知识库尚未发布，无基准可比较' };
    const baseline = { releaseId: manifest.releaseId, path: docPath };
    const doc = store.findDoc(manifest, { path: docPath });
    if (!doc) return { baseline, status: 'new_in_draft', note: '正式版无同路径文档（本篇为新增）' };
    if (draftBody === null) return { baseline: { ...baseline, contentHash: doc.contentHash }, status: 'removed_in_draft', note: '正式版存在该文档而本构建 staging 无此草稿' };
    let published: string;
    try {
      published = store.readReleaseDoc(manifest.releaseId, doc).markdown;
    } catch {
      return { baseline: { ...baseline, contentHash: doc.contentHash }, status: 'baseline_unreadable' };
    }
    if (published === draftBody) {
      return { baseline: { ...baseline, contentHash: doc.contentHash }, status: 'unchanged', additions: 0, deletions: 0 };
    }
    const diff = lineDiff(published, draftBody, 12_000);
    const headingOf = (text: string): string[] => text.split('\n')
      .filter((line) => /^#{1,6}\s/.test(line)).map((line) => line.replace(/^#{1,6}\s+/, '').trim());
    const publishedHeadings = new Set(headingOf(published));
    const draftHeadings = new Set(headingOf(draftBody));
    return {
      baseline: { ...baseline, contentHash: doc.contentHash },
      status: 'changed',
      additions: diff.additions,
      deletions: diff.deletions,
      truncated: diff.truncated,
      ...(diff.wholeBlock ? { wholeBlock: true } : {}),
      addedHeadings: headingOf(draftBody).filter((heading) => !publishedHeadings.has(heading)).slice(0, 20),
      removedHeadings: headingOf(published).filter((heading) => !draftHeadings.has(heading)).slice(0, 20),
      patch: diff.patch,
    };
  }

  private toolDraftSearch(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    // WP-C（R5）：queries 多查询与 path 限定范围由 normalizeToolArguments 规范化。
    const queryList = Array.isArray(args.queries)
      ? (args.queries as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [requireString(args, 'query', 1, 200)];
    const limit = optionalInt(args, 'limit', 20, 1, 20);
    const scopePath = typeof args.path === 'string' && args.path.trim() ? args.path : null;
    const stagingRoot = requireBuildState(context).stagingRoot;
    const docsDir = path.join(stagingRoot, 'docs');
    const lowerQueries = queryList.map((query) => query.toLowerCase());
    const results: Array<Record<string, unknown>> = [];
    const walk = (dir: string, prefix: string) => {
      if (results.length >= limit) return;
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        if (results.length >= limit) return;
        const child = path.join(dir, name);
        const lstat = fs.lstatSync(child);
        if (lstat.isDirectory()) {
          walk(child, `${prefix}${name}/`);
        } else if (name.endsWith('.md')) {
          const relPath = `${prefix}${name}`;
          if (scopePath && relPath !== scopePath && !relPath.startsWith(scopePath)) continue;
          try {
            const content = fs.readFileSync(child, 'utf-8');
            const lowerContent = content.toLowerCase();
            let matchedIndex = -1;
            let matchedLength = 0;
            for (const lowerQuery of lowerQueries) {
              const index = lowerContent.indexOf(lowerQuery);
              if (index >= 0 && (matchedIndex < 0 || index < matchedIndex)) {
                matchedIndex = index;
                matchedLength = lowerQuery.length;
              }
            }
            if (matchedIndex >= 0) {
              const start = Math.max(0, matchedIndex - 60);
              results.push({
                path: relPath,
                snippet: `${content.slice(start, matchedIndex + matchedLength + 100).replace(/\n+/g, ' ')}…`,
              });
            }
          } catch {
            /* 跳过不可读文件 */
          }
        }
      }
    };
    walk(docsDir, '');
    return { content: [{ type: 'text', text: JSON.stringify({ results, ...(queryList.length > 1 ? { mergedQueries: queryList.length } : {}) }, null, 2) }] };
  }

  // ------------------------------------------------------------------
  // kb_write_doc / kb_delete_doc / kb_finish（构建 staging 写）
  // ------------------------------------------------------------------

  private async toolKbWriteDoc(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): Promise<ToolResult> {
    // 机械字段由服务端从已给的语义输入确定。规范化必须在幂等哈希前完成，
    // 同载荷重放与首次提交看到同一份业务参数；显式字段始终优先。
    args = normalizeKbWriteDocArgs(args);
    // v2（设计 v2 §4.4 + Leader steer 硬验收）：凭据代次/身份/角色/发布窗口
    // （前置门）→ 分配 → 幂等 → 原校验链 → 成果回执，**整体置于同一受控
    // 锁链**（与声明临界区同一把锁）：幂等预检、最终提交与回执记账之间
    // 不存在并发窗口；锁内异步证据装配后、最终落盘前重检身份/代次/分配/
    // 发布窗口——取消或转移后绝不写成功。Leader 凭据到不了这里（工具面
    // 不含正文写工具）；旧模式（无 orchestration）直走原链。
    const v2 = context.options.orchestration ?? null;
    if (v2 && v2.credential === 'child') {
      const state = requireBuildState(context);
      const { actor } = this.requireV2Actor(context, meta);
      const docPath = requireString(args, 'path', 1, 600);
      const operationId = requireString(args, 'operationId', 1, 200);
      const payloadHash = canonicalPayloadHash(args, ['operationId', 'expectedDraftRevision']);
      // 声明幂等键稳定化：回执丢失（崩溃）后重放命中 knowledge-draft 的
      // calls 账本，不重复推进 draftRevision（meta.toolCallId 每次不同，
      // 不能作 v2 幂等键）。
      const stableMeta: ToolRequestMeta = { ...(meta ?? {}), toolCallId: stableV2CallKey(actor.nativeTaskId, operationId) };
      return this.withKnowledgeDeclarationLock(state, async (): Promise<ToolResult> => {
        const replay = this.v2Replay(v2, actor.nativeTaskId, operationId, payloadHash);
        if (replay) return replay;
        // 锁内预检：先身份后分配（取消同时撤销两者时，报告更根本原因）
        try {
          v2.actorStore.requireConfirmedActor(actor.nativeTaskId, meta?.amagiAgent);
        } catch (error) {
          throw wrapActorError(error);
        }
        this.assertV2OutputAssignment(v2, actor.nativeTaskId, docPath);
        const result = await this.writeDocCore(context, args, stableMeta, {
          lockHeld: true,
          recheck: () => this.assertV2WriteWindow(v2, actor.nativeTaskId, meta, docPath),
          idempotency: { payloadHash },
        });
        this.v2RecordReceipt({ v2, nativeTaskId: actor.nativeTaskId, kind: 'write_doc', operationId, payloadHash, paths: [docPath], result, invalidateReviews: true, subjectState: state });
        return result;
      });
    }
    return this.writeDocCore(context, args, meta);
  }

  /** v2（§4.4 硬验收）：锁内、最终落盘前的写入窗口重检——排队期间的
   * 取消/换代/分配转移/发布窗口开启都使本次写入拒绝，文件不被触碰。 */
  private assertV2WriteWindow(v2: OrchestrationV2Options, nativeTaskId: string, meta: ToolRequestMeta | undefined, docPath: string): void {
    v2.actorStore.assertGeneration(v2.generation);
    const actor = v2.actorStore.lookupActor(nativeTaskId);
    if (!actor || actor.status !== 'confirmed') {
      throw new ToolError('actor_revoked', `任务 ${nativeTaskId} 写入资格已在提交前被撤销，拒绝落盘`, 401);
    }
    if (meta?.amagiAgent !== undefined && actor.role !== meta.amagiAgent) {
      throw new ToolError('actor_role_mismatch', `任务 ${nativeTaskId} 角色已变化（${actor.role}），拒绝落盘`, 403);
    }
    this.assertV2OutputAssignment(v2, nativeTaskId, docPath);
    const window = v2.actorStore.publishing;
    if (window) {
      throw new ToolError('build_publishing', `发布校验进行中（requestId=${window.requestId}），拒绝落盘`, 409);
    }
  }

  /** kb_write_doc / kb_edit_doc 共用校验与落盘链（v2 记账在包装层）。
   * options.lockHeld：调用方已持有声明锁（v2 写入链）时不重复加锁；
   * options.recheck：锁内异步准备后、最终落盘前的重检钩子（v2）；
   * options.idempotency.payloadHash（F06）：v2 调用方语义载荷哈希——
   * calls 账本命中同键时必须比较（同载荷才重放），并在原子落盘时随
   * calls 条目记录，供回执丢失后的崩溃重放核验。 */
  private materializeCsvTableImports(
    context: InternalRunContext,
    state: BuildRunState,
    args: Record<string, unknown>,
    meta?: ToolRequestMeta,
  ): Record<string, unknown> {
    if (args.csvTableImports === undefined) return args;
    const imports = args.csvTableImports;
    if (!Array.isArray(imports) || imports.length === 0 || imports.length > 10) {
      throw new ToolError('invalid_request', 'csvTableImports 必须包含 1 至 10 个表格导入');
    }
    const sources = new Set(Array.isArray(args.sources) ? args.sources : []);
    let markdown = requireString(args, 'markdown', 1, 2_000_000);
    const receipts: ReadReceiptRecord[] = [];
    const assembledBySource = new Map<string, ReturnType<AgentToolService['assembleBuildRead']>>();
    const usedKeys = new Set<string>();
    for (const raw of imports) {
      const item = asRecord(raw);
      if (!item) throw new ToolError('invalid_request', 'csvTableImports 项目必须为对象');
      const key = requireString(item, 'key', 1, 40);
      if (!/^[A-Za-z0-9_-]+$/.test(key) || usedKeys.has(key)) {
        throw new ToolError('invalid_request', 'CSV 表格占位键格式无效或重复');
      }
      usedKeys.add(key);
      const sourceId = requireString(item, 'sourceId', 1, 256);
      const csvName = requireString(item, 'csvName', 1, 255);
      if (path.basename(csvName) !== csvName || !/\.csv$/i.test(csvName) || !sources.has(sourceId)) {
        throw new ToolError('invalid_request', 'CSV 附件名称无效，或来源未列入 sources');
      }
      const entry = state.snapshot.get(sourceId);
      if (!entry) throw new ToolError('invalid_request', `CSV 来源不在快照内：${sourceId}`);
      let assembled = assembledBySource.get(sourceId);
      if (!assembled) {
        assembled = this.assembleBuildRead(state, entry);
        assembledBySource.set(sourceId, assembled);
      }
      const resourceId = `${sourceId}#csv:${csvName}`;
      const resource = assembled.resources.find((candidate) => candidate.resourceId === resourceId && candidate.kind === 'csv');
      if (!resource) throw new ToolError('invalid_request', `CSV 附件不在冻结来源中：${resourceId}`);
      if (!Array.isArray(item.columns) || item.columns.length === 0 || item.columns.length > 20
        || item.columns.some((column) => !Number.isSafeInteger(column))) {
        throw new ToolError('invalid_request', 'CSV 导入列坐标无效');
      }
      const headerRecord = item.headerRecord === undefined ? 1 : item.headerRecord;
      const firstRecord = item.firstRecord === undefined ? (headerRecord as number) + 1 : item.firstRecord;
      const lastRecord = item.lastRecord;
      if (!Number.isSafeInteger(headerRecord) || !Number.isSafeInteger(firstRecord)
        || (lastRecord !== undefined && !Number.isSafeInteger(lastRecord))) {
        throw new ToolError('invalid_request', 'CSV 导入记录范围无效');
      }
      let rendered;
      try {
        rendered = renderCsvTableImport(resource.lines.join('\n'), {
          columns: item.columns as number[],
          headerRecord: headerRecord as number,
          firstRecord: firstRecord as number,
          ...(lastRecord === undefined ? {} : { lastRecord: lastRecord as number }),
        });
      } catch (error) {
        throw new ToolError('invalid_request', error instanceof Error ? error.message : 'CSV 表格导入失败');
      }
      const marker = `{{kb-csv-table:${key}}}`;
      if (markdown.split(marker).length !== 2) {
        throw new ToolError('invalid_request', `正文须恰好包含一次 ${marker}`);
      }
      markdown = markdown.replace(marker, rendered.markdown);
      if (Buffer.byteLength(markdown, 'utf-8') > MAX_STANDARD_DOC_BYTES) {
        throw new ToolError('kb_doc_too_large', `脚本导入后文档超过 ${MAX_STANDARD_DOC_BYTES} 字节；请按主题或 CSV 记录范围拆成多篇独立标准文档`, 400);
      }
      const returnedText = resource.lines.slice(rendered.lineStart - 1, rendered.lineEnd).join('\n');
      receipts.push({
        readReceiptId: `rr_${crypto.randomBytes(9).toString('hex')}`,
        buildId: context.buildId ?? 'unknown',
        unitId: context.options.worker?.unitId ?? null,
        toolCallId: meta?.toolCallId ?? 'csv-table-import',
        sourceSnapshotHash: entry.contentHash,
        resourceId,
        selector: { kind: 'read_range', lineStart: rendered.lineStart, lineEnd: rendered.lineEnd },
        returnedHash: contentResourceHash(returnedText),
        truncated: false,
      });
    }
    this.appendReadReceipts(state, receipts);
    return { ...args, markdown };
  }

  private async writeDocCore(
    context: InternalRunContext,
    args: Record<string, unknown>,
    meta?: ToolRequestMeta,
    options?: { lockHeld?: boolean; recheck?: () => void; idempotency?: { payloadHash: string };
      objectMerges?: Array<{ fromObjectId: string; toObjectId: string }> },
  ): Promise<ToolResult> {
    const state = requireBuildState(context);
    // T3（A 案 §7.1）：审查者没有任何草稿写入口
    this.assertNotReviewPhase(context);
    args = this.materializeCsvTableImports(context, state, args, meta);
    const docPath = requireString(args, 'path', 1, 600);
    const title = requireString(args, 'title', 1, 300);
    // csvTableImports expands short model-authored text into verified CSV rows.
    // Edits must also be able to resubmit a previously imported long document.
    const rawMarkdown = requireString(args, 'markdown', 1, MAX_STANDARD_DOC_BYTES);
    // D2(b)：链接目标存在性的已知集合——草稿 + 已发布基准 + 当前分配。
    // 严格门禁不重写链接，但同一集合用于写入期提示（发布门 kb_link_invalid
    // 的前置预警，避免到发布才暴露）。
    const knownDocPaths = new Set<string>([
      ...this.stagingDraftEntries(state).map(entry => entry.path),
      ...(state.baseDocPaths ?? []),
      ...(state.v2?.actorStore.listAssignments().filter(item => item.status === 'active' && item.targetKind === 'doc').flatMap(item => item.targets) ?? []),
    ]);
    const repaired = state.gatePolicy?.strict === false
      ? repairRelativeMdLinks(rawMarkdown, docPath, knownDocPaths)
      : { markdown: rawMarkdown, repairs: [] };
    const markdown = repaired.markdown;
    // D2：写入期机械提示（不阻断，附在回执供作者自查）：
    // (b) 链接目标不在草稿/已发布/分配集合；(c) 编号/计数与紧随枚举不一致；
    // (a 提示面) 对象正文范围内无内容行却声明了断言（headingPath 指错节）。收
    // 集在 details.warnings 与回执正文里（MCP 客户端只把 content 交给模型）。
    const bodyWarnings = [
      ...findMissingRelativeMdTargets(markdown, docPath, knownDocPaths).map(target =>
        `正文链接 ${target} 的目标文档不在草稿/已发布/当前分配集合中；发布门禁会拦截无法解析的链接——若目标属并行任务产出请核对分配路径，否则修正链接或改为文字提及`),
      ...checkDraftCountClaims(markdown),
      ...collectClaimLocationHints(args.objects, markdown.split('\n')),
    ];
    const coverageWarnings = state.gatePolicy?.strict === false && Array.isArray(args.coverageUpdates)
      ? args.coverageUpdates.flatMap(raw => {
        const item = asRecord(raw);
        return item?.disposition === 'excluded_nonknowledge' && typeof item.reason === 'string' && coverageReasonImpliesKnowledgeTransfer(item.reason)
          ? [`覆盖项 ${String(item.itemId ?? '')} 的排除理由可能描述知识转移，请核对去向`] : [];
      }) : [];
    const summary = requireString(args, 'summary', 1, 400);
    if (hasEditorialHistory(markdown) || hasEditorialHistory(summary)) {
      throw new ToolError('body_contains_change_history', '正文与文档摘要必须为当前规则的一次成型表述；移除版本头、修订记录和本版/上版对比。变更说明仅放在kb_finish.summary。');
    }
    const suppliedSources = args.sources;
    if (!Array.isArray(suppliedSources) || suppliedSources.length === 0 || !suppliedSources.every((source) => typeof source === 'string')) {
      throw new ToolError('invalid_request', 'sources 必须是非空字符串数组');
    }
    for (const source of suppliedSources) {
      if (!state.snapshot.has(source)) {
        throw new ToolError('invalid_request', `来源不在快照内: ${source}`);
      }
    }
    // Source metadata must not claim an empty workbook or a Feishu permission
    // placeholder as evidence. Remove these deterministic placeholders before
    // generating the header; the final validator records their skip reasons.
    const sources = suppliedSources.filter((source): source is string => {
      const entry = state.snapshot.get(source);
      const verified = state.snapshot.readVerified(state.knowledgeBaseRoot, source);
      return !isPermissionDeniedSourcePlaceholder(verified.content)
        && !(entry?.objType === 'docx' && isUnresolvedSyncedReferencePlaceholder(verified.content))
        && !(entry?.objType === 'sheet' && isBlankWorkbookPlaceholder(verified));
    });
    if (sources.length === 0) {
      throw new ToolError('kb_source_empty_placeholder', 'sources 仅包含权限占位、全空工作簿或未展开同步引用；本次没有可写的知识，发布校验会自动登记跳过', 400);
    }
    const sourceIdentifiers = state.snapshot.entries.flatMap((entry) => [entry.objToken, entry.relPath]);
    if ([title, markdown, summary].some((text) => hasSourceMetadata(text, sourceIdentifiers))) {
      throw new ToolError('body_contains_source_metadata', '正文、标题与摘要只写自然完整的知识内容。移除来源段落、来源标识、原始文件路径和构建信息；来源仅通过sources字段声明，由来源侧栏展示。冲突内容直接说明未统一的规则，不在正文标注来源。');
    }
    const tags = Array.isArray(args.tags)
      ? args.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 20)
      : [];
    validateStdDocPath(docPath);
    // S4（§4.3）：worker 上下文先认领路径——同一路径只允许一个单元写
    this.assertPathClaim(context, state, docPath);

    // ---- T3（A 案 §7.1）：知识声明（全部可选；旧式调用不带新参数完全兼容）----
    const declarationKeys = ['planId', 'expectedDraftRevision', 'objects', 'presentations', 'relations', 'evidenceClaims', 'coverageUpdates'] as const;
    const hasDeclaration = declarationKeys.some((key) => args[key] !== undefined);
    // diting S-F01：bodyRange 计算与声明保存必须在同一构建级互斥区内——
    // buildKnowledgeDeclaration 内的工作簿/图片证据装配会 await 让出执行；
    // 无互斥时，先读取共享 knowledgeDraft 深拷贝的一方会在返回后把旧副本
    // 整包保存，覆盖并发方的 docs/objects/evidence/clientKeys/calls 登记
    //（文件级 PathClaims 不保护 knowledge-draft.json）。锁住共享
    // BuildRunState：同 build 的声明写者串行，跨 build 不相互阻塞。
    // v2（§4.4 硬验收）：包装层已持锁时直入临界区（lockHeld），
    // recheck 在异步准备后、最终落盘前重检写入窗口。
    const coreOperation = async (): Promise<ToolResult> => {
      const baseDraft = hasDeclaration ? this.loadKnowledgeDraft(state) : null;
      if (baseDraft && meta?.toolCallId && baseDraft.calls[meta.toolCallId]) {
        // 同 toolCallId 重复提交幂等返回（A 案 §7.1）；不重复写入、不推进修订。
        // F06：v2 调用（idempotency 在场）命中同键必须先核验载荷——异载荷
        // 报幂等冲突，旧账本缺哈希明确拒绝（不可盲重放）；非 v2 旧语义不变。
        const call = baseDraft.calls[meta.toolCallId]!;
        this.verifyCallsLedgerPayload(call, meta.toolCallId, options?.idempotency?.payloadHash);
        return {
          content: [{ type: 'text', text: `已写入草稿 ${call.path}（幂等重放，docId=${call.docId}，draftRevision=${call.draftRevision}）` }],
          details: {
            path: call.path, docId: call.docId, bytes: call.bytes, idempotentReplay: true,
            draftRevision: call.draftRevision, objectMap: call.objectIdMap, evidenceMap: call.evidenceIdMap,
          },
        };
      }

      // docId 继承：按 path 沿用当前 release 的 docId（server 分配）；同构建
      // 内已声明过该路径则沿用 knowledge-draft 登记的 docId（身份稳定）
      const docId = this.inheritDocId(state, docPath)
        ?? baseDraft?.docs[docPath]?.docId
        ?? `kd_${crypto.randomBytes(6).toString('hex')}`;
      // diting F02：声明坐标基准 = markdown 参数。工具在正文前生成 `# title`
      // 并剥离首部空行，发布正文行号 = 参数行号 + bodyLineOffset（= 1 − 剥离
      // 行数）；编译器按该偏移重映射 canonical/claims/presentations，工具侧
      // 生成标题前后声明坐标一致转换。
      const stripMatch = /^\s*\n/.exec(markdown);
      const strippedLines = stripMatch ? stripMatch[0].split('\n').length - 1 : 0;
      const bodyLineOffset = 1 - strippedLines;
      // diting F06：托管文档（基线登记对象）不允许旧式参数重写——那会静默
      // 丢失组织/审查登记并降级 v1；必须携带声明重申，或显式 kb_delete_doc
      // （对象丢失由发布门禁 kb_migration_invalid 拦截）。
      if (!baseDraft) {
        const existing = this.loadKnowledgeDraft(state);
        const managed = existing.objects.some((object) => !object.tombstone && object.canonical?.path === docPath);
        if (managed) {
          throw new ToolError(
            'kb_object_registry_stale',
            `文档 ${docPath} 已登记知识对象，旧式参数重写会静默丢失组织/审查登记（不允许静默降 v1，diting F06）。请携带 objects/evidenceClaims 等声明重申对象，或先 kb_delete_doc 删除该文档并声明对象迁移`,
            409,
          );
        }
      }
      // A full rewrite that silently omits the evidence array can erase every
      // verified citation on an otherwise retained document. Keep intentional
      // evidence removal explicit; incremental additions belong in kb_edit_doc.
      if (baseDraft && args.evidenceClaims === undefined && Array.isArray(args.objects)
        && args.objects.length > 0) {
        const priorObjectIds = new Set(baseDraft.objects
          .filter((object) => !object.tombstone && object.canonical?.path === docPath)
          .map((object) => object.objectId));
        const priorEvidenceCount = baseDraft.evidence.filter((evidence) => priorObjectIds.has(evidence.objectId)).length;
        if (priorEvidenceCount > 0) {
          throw new ToolError('kb_evidence_registry_stale',
            `文档 ${docPath} 已有 ${priorEvidenceCount} 条证据；整体重写须显式重申 evidenceClaims。只补新证据请用 kb_edit_doc.evidenceClaimsAdd，服务端会继承原有声明`, 409);
        }
      }
      // 声明解析与校验（写入即拒；正文尚未落盘，任何拒绝都不产生部分写入）
      const declaration = baseDraft
        ? await this.buildKnowledgeDeclaration(context, state, baseDraft, docPath, docId, args, markdown, meta, options?.objectMerges ?? [])
        : null;

      const buildId = context.buildId ?? 'unknown';
      const header = [
        '<!--',
        'feishu_sync_kb:',
        `  doc_id: ${docId}`,
        '  sources:',
        ...(sources as string[]).map((source) => `    - ${source}`),
        `  build_id: ${buildId}`,
        '-->',
      ].join('\n');
      const body = markdown.replace(/^\s*\n/, '');
      const full = `${header}\n# ${title}\n${body}\n`;
      const fullBytes = Buffer.byteLength(full, 'utf-8');
      if (fullBytes > MAX_STANDARD_DOC_BYTES) {
        throw new ToolError('kb_doc_too_large', `文档 ${docPath} 为 ${fullBytes} 字节，超过 ${MAX_STANDARD_DOC_BYTES} 字节上限；请按主题或 CSV 记录范围拆成多篇独立标准文档`, 400);
      }
      // 深路径父目录（mkdir intent 逐级复核）。
      const parentRel = docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/')) : null;
      // v2（§4.4 硬验收）：异步证据装配后、最终提交前的重检——排队期间的
      // 取消/换代/分配转移/发布窗口使本次写入拒绝，文件与 revision 不变。
      // F01：撤销租约终检在前（生产取消链 revokeToken 不动 actor/generation，
      // 仅靠 v2 重检拦不住被撤销令牌的在途写入；v2 与旧模式共用本检查点）。
      // 此后的 mkdir/目标解析/写入/记账均为同步段，无再让出窗口；目录
      // 创建也统一在租约终检之后（提前建目录同样是共享 staging 变更）。
      this.assertRunLeaseActive(context);
      options?.recheck?.();
      // Leader steer（Advisor 不变量补强·基线漂移守卫）：冻结集合重核之外，
      // 还须证明旧声明/索引基线未在装配 await 期间漂移——声明锁串行本构建
      // 的全部声明写者（kb_write_doc/kb_edit_doc/审查回写），合法路径不会
      // 漂移；但任何绕锁写者造成的漂移若被放行，本次整包保存会覆盖其登记
      // 变更（丢失更新），冻结影响面也建立在旧基线上（不能重核旧集合却
      // 漏掉基线已变的新旧族）。提交段重读当前登记与装配起点基线逐字比对，
      // 漂移即拒绝（不静默合并/覆盖；调用方重读草稿后重提）。
      if (declaration?.baselineSignature) {
        const currentDraft = this.loadKnowledgeDraft(state);
        if (JSON.stringify(currentDraft) !== declaration.baselineSignature) {
          throw new ToolError(
            'kb_declaration_baseline_drifted',
            `文档 ${docPath} 的声明基线在装配期间已被其他写者修改（knowledge-draft 登记/索引漂移）；请重读草稿后基于最新基线重提，本次不覆盖他人登记`,
            409,
          );
        }
      }
      // F03-R1：声明影响面授权提交期重核——recheck 只重检 ctx 与目标文档
      // 分配，但本次声明的完整影响面（族排他 + 跨路径迁移旧主路径授权）
      // 可能在上方 await 让出窗口内被 Leader 转移/撤回；装配期检查不足以
      // 代表提交时点。本检查与后续写入同为同步段（见方法注释），与分配
      // 变更不再交错形成窗口。kb_write_doc / kb_edit_doc（含继承声明重申）
      // 全部经本段，单一收口。旧模式无 v2 凭据时内部不设防（行为不变）。
      if (declaration?.authImpact) {
        this.assertDeclarationImpactAuthorized(context, meta, declaration.authImpact);
      }
      if (parentRel) {
        resolveInside(path.join(state.stagingRoot, 'docs'), parentRel, 'mkdir');
      }
      const target = resolveInside(path.join(state.stagingRoot, 'docs'), docPath, 'write');
      // T3（A 案 §7.1）：草稿与知识声明同代写入——正文成功而声明持久化失败
      // 时整体失败（毒化构建，不部分写入），先留旧字节快照供回滚。
      const previousBytes = fs.existsSync(target) ? fs.readFileSync(target) : null;
      atomicWriteFile(target, full);
      // P0.2b：落盘后指纹缓存失效（同 tick 同长度覆写 stat 不可区分，必须显式失效）。
      invalidateStagingDocFingerprint(state, docPath);
      if (declaration) {
        declaration.draft.docs[docPath] = { docId, revision: declaration.draftRevision, bodyLineOffset, basis: 'draft' };
        const bytes = Buffer.byteLength(full, 'utf-8');
        if (meta?.toolCallId) {
          declaration.draft.calls[meta.toolCallId] = {
            path: docPath,
            at: new Date().toISOString(),
            draftRevision: declaration.draftRevision,
            docId,
            bytes,
            objectIdMap: declaration.objectIdMap,
            evidenceIdMap: declaration.evidenceIdMap,
            // F06：原子落盘时记录稳定语义载荷哈希（同 v2 回执同口径），
            // 供回执丢失后的崩溃重放核验；非 v2 调用不记录（旧语义不变）。
            ...(options?.idempotency ? { payloadHash: options.idempotency.payloadHash } : {}),
          };
        }
        try {
          this.saveKnowledgeDraft(state, declaration.draft);
          const verifiedIds = new Set(Object.values(declaration.evidenceIdMap));
          state.verifiedEvidence ??= new Set();
          for (const evidence of declaration.draft.evidence) {
            if (verifiedIds.has(evidence.evidenceId)) state.verifiedEvidence.add(verifiedEvidenceKey(evidence));
          }
        } catch (error) {
          // 回滚正文，不部分写入；回滚本身失败则保持毒化由批循环终止
          try {
            if (previousBytes === null) removeFileInside(path.join(state.stagingRoot, 'docs'), docPath);
            else atomicWriteFile(target, previousBytes);
            invalidateStagingDocFingerprint(state, docPath);
          } catch { /* 已尽力回滚 */ }
          const message = `知识声明持久化失败（构建已毒化）: ${error instanceof Error ? error.message : String(error)}`;
          state.poisoned = { code: 'kb_declaration_write_failed', message };
          throw new ToolError('kb_declaration_write_failed', message, 500);
        }
      }
      state.writtenPaths?.add(docPath);
      state.docMeta?.set(docPath, { title, summary, tags, sources: sources as string[] });
      // D2：覆盖警告与写入期机械提示合并（details.warnings 与回执正文共用）。
      const writeWarnings = [...coverageWarnings, ...bodyWarnings].slice(0, 8);
      return {
        content: [{
          type: 'text',
          text: `已写入草稿 ${docPath}（docId=${docId}，${full.length} 字节）`
            + (declaration ? `；知识声明：对象 ${Object.keys(declaration.objectIdMap).length}、证据 ${Object.keys(declaration.evidenceIdMap).length}、draftRevision=${declaration.draftRevision}` : '')
            // D2：机械提示进回执正文（MCP 客户端只见 content 块）；封顶 8 条。
            + (writeWarnings.length ? `\n提示（不阻断，逐条自查）：\n${writeWarnings.map((hint) => `- ${hint}`).join('\n')}` : ''),
        }],
        details: {
          path: docPath,
          docId,
          ...(repaired.repairs.length ? { linkRepairs: repaired.repairs } : {}),
          ...(writeWarnings.length ? { warnings: writeWarnings } : {}),
          bytes: Buffer.byteLength(full, 'utf-8'),
          ...(declaration
            ? {
              draftRevision: declaration.draftRevision,
              objectMap: declaration.objectIdMap,
              evidenceMap: declaration.evidenceIdMap,
            }
            : {}),
        },
      };
    };
    return options?.lockHeld ? coreOperation() : this.withKnowledgeDeclarationLock(state, coreOperation);
  }

  private inheritDocId(state: BuildRunState, docPath: string): string | null {
    void state;
    // 增量继承由 KbBuildService 在构造 workset 时把旧 docId 写入
    // staging/.docid-map.json；此处读取。
    try {
      const mapPath = path.join(state.stagingRoot, '.docid-map.json');
      if (fs.existsSync(mapPath)) {
        const map = JSON.parse(fs.readFileSync(mapPath, 'utf-8')) as Record<string, string>;
        return map[docPath] ?? null;
      }
    } catch {
      /* 解析失败视为无继承 */
    }
    return null;
  }

  private toolKbDeleteDoc(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): ToolResult {
    const state = requireBuildState(context);
    // T3（A 案 §7.1）：审查者没有任何草稿写入口
    this.assertNotReviewPhase(context);
    const docPath = requireString(args, 'path', 1, 600);
    // v2（设计 v2 §4.4）：删除同走受控写入链（幂等/分配）；旧模式不变
    const v2 = context.options.orchestration ?? null;
    let v2Info: { actor: NonNullable<ReturnType<BuildActorStore["lookupActor"]>>; operationId: string; payloadHash: string } | null = null;
    if (v2 && v2.credential === 'child') {
      const { actor } = this.requireV2Actor(context, meta);
      const operationId = requireString(args, 'operationId', 1, 200);
      const payloadHash = canonicalPayloadHash(args, ['operationId']);
      const replay = this.v2Replay(v2, actor.nativeTaskId, operationId, payloadHash);
      if (replay) return replay;
      this.assertV2OutputAssignment(v2, actor.nativeTaskId, docPath);
      v2Info = { actor, operationId, payloadHash };
    }
    // R2-04：与 kb_write_doc 同一合法规范路径门——`./`/反斜杠等别名在
    // 认领与触盘之前拒绝，防止用另一字符串认领却删除同一实际文件。
    validateStdDocPath(docPath);
    if (context.options.worker?.revision) {
      const draftFile = path.join(state.stagingRoot, 'knowledge-draft.json');
      if (state.knowledgeDraft || fs.existsSync(draftFile)) {
        const draft = this.loadKnowledgeDraft(state);
        if (draft.objects.some((object) => !object.tombstone && object.canonical?.path === docPath)) {
          throw new ToolError('kb_revision_delete_forbidden',
            `修订轮不能删除已登记知识对象的文档 ${docPath} 来绕过重申门禁；请用 draft_read(includeDeclarations=true) 读取原声明，再用 kb_write_doc 定向改写并重申全部对象`, 409);
        }
      }
    }
    // R2-F03-01（kb_delete_doc 授权影响面）：删除文档即移除该路径登记对象
    // 的规范主位——对象定义丢失虽由发布门禁 kb_migration_invalid 兜底，
    // 授权面在删除时点就须核：文档登记的对象族被其他活动任务独占分配时，
    // Doc 写权不覆盖 Family 排他（与 kb_write_doc 移出/删除旧族同判）。
    // 本工具无 await，核权与 removeFileInside 同处同步段（核权→落盘无
    // 窗口）；旧模式不设防（与写路径一致）。
    if (v2 && v2Info?.actor) {
      const deleterTaskId = v2Info.actor.nativeTaskId;
      const draftFile = path.join(state.stagingRoot, 'knowledge-draft.json');
      if (state.knowledgeDraft || fs.existsSync(draftFile)) {
        const draft = this.loadKnowledgeDraft(state);
        const familyObjectIds = new Map<string, string[]>();
        for (const object of draft.objects) {
          if (object.tombstone || object.canonical?.path !== docPath) continue;
          const list = familyObjectIds.get(object.familyKey) ?? [];
          list.push(object.objectId);
          familyObjectIds.set(object.familyKey, list);
        }
        for (const [familyKey, objectIds] of familyObjectIds) {
          const holder = v2.actorStore.activeFamilyAssignmentFor(familyKey);
          if (holder && holder.ownerTaskId !== deleterTaskId) {
            throw new ToolError(
              'kb_object_not_authorized',
              `文档 ${docPath} 登记了对象族 family:${familyKey} 的对象（${objectIds.join('、')}），该族已由任务 ${holder.ownerTaskId} 持有写入分配；任务 ${deleterTaskId} 不能以删除文档移除其对象，如需调整请 Leader 先收回/转移分配`,
              403,
            );
          }
        }
      }
    }
    // S4（§4.3）：删除同样受路径认领约束；收尾轮不受限
    this.assertPathClaim(context, state, docPath);
    removeFileInside(path.join(state.stagingRoot, 'docs'), docPath);
    invalidateStagingDocFingerprint(state, docPath);
    if (v2 && v2Info?.actor) {
      this.v2RecordReceipt({ v2, nativeTaskId: v2Info.actor!.nativeTaskId, kind: 'delete_doc', operationId: v2Info.operationId, payloadHash: v2Info.payloadHash, paths: [docPath], result: { content: [{ type: 'text', text: `已删除草稿 ${docPath}` }] }, invalidateReviews: true });
    }
    return { content: [{ type: 'text', text: `已删除草稿 ${docPath}` }] };
  }

  /**
   * S4（§4.3）：单元轮的写路径必须先认领；他单元已持有 → 工具错误
   * kb_path_owned_by_other_unit（消息含所属文档标题，提示换路径）。
   * 收尾轮（phase='final'）与无 worker 上下文（非并行构建/单测直连）不受限。
   */
  private assertPathClaim(context: InternalRunContext, state: BuildRunState, docPath: string): void {
    const worker = context.options.worker;
    if (!state.claims || !worker || worker.phase !== 'unit' || !worker.unitId) return;
    const verdict = state.claims.claim(docPath, worker.unitId);
    if (verdict.ok) return;
    const title = state.docMeta?.get(docPath)?.title ?? docPath;
    const ownerUnit = state.units?.find((unit) => unit.id === verdict.owner);
    const ownerHint = ownerUnit
      ? `${verdict.owner}（源：${ownerUnit.sources.slice(0, 3).join('、')}${ownerUnit.sources.length > 3 ? '…' : ''}）`
      : verdict.owner;
    throw new ToolError(
      'kb_path_owned_by_other_unit',
      `路径 ${docPath}（文档「${title}」）由单元 ${ownerHint} 处理；请换一个路径，或留给该单元/收尾轮改写`,
      409,
    );
  }

  // ------------------------------------------------------------------
  // v2 编排（设计 v2 §4）：凭据代次 → 身份 → 角色 → 读写级的写入链
  // ------------------------------------------------------------------

  /** v2 统一前置门（executeTool 派发前）：代次/身份/角色/读写级。 */
  private assertV2Access(context: InternalRunContext, toolName: string, meta?: ToolRequestMeta): void {
    const v2 = context.options.orchestration!;
    // 1) 凭据代次（§4.1：取消或换代立即失效）
    try {
      v2.actorStore.assertGeneration(v2.generation);
    } catch (error) {
      throw wrapActorError(error);
    }
    if (v2.credential === 'leader') {
      // Leader 工具面：仅清单/分配/交接/问题/检查点/申请发布（§3.4）——
      // 不含正文与对象写工具，也不含应用 task 族（白名单本身不含）。
      if (!(V2_LEADER_TOOLS as readonly string[]).includes(toolName)) {
        throw new ToolError('tool_not_allowed', `v2 Leader 工具面不含 ${toolName}（Leader 无正文写工具与 task 族）`, 403);
      }
      return;
    }
    // 2) child：身份头必须存在（受信 env，§4.1 不采信模型参数）
    if (!meta?.amagiTaskId) {
      throw new ToolError('amagi_task_missing', '子任务凭据必须携带任务身份头（X-Amagi-Task-Id，来自 AMAGI_TASK_ID）', 401);
    }
    // 3) 身份状态：桥接先于创建事件 → pending 只读
    const actor = v2.actorStore.lookupActor(meta.amagiTaskId)
      ?? v2.actorStore.ensurePendingIdentity(meta.amagiTaskId, meta.amagiAgent);
    if (actor.status === 'revoked') {
      throw new ToolError('actor_revoked', `任务 ${meta.amagiTaskId} 写入资格已撤销（${actor.revokedReason ?? 'revoked'}）`, 401);
    }
    if (actor.status === 'pending') {
      if (!(V2_CHILD_READ_TOOLS as readonly string[]).includes(toolName)) {
        throw new ToolError('actor_pending', `任务 ${meta.amagiTaskId} 身份待确认（创建事件未到达）：当前只能使用只读工具`, 403);
      }
      return;
    }
    // 4) confirmed：角色一致（AMAGI_AGENT vs 登记角色）与角色工具面
    if (meta.amagiAgent !== undefined && actor.role !== meta.amagiAgent) {
      throw new ToolError('actor_role_mismatch', `桥接角色 ${meta.amagiAgent} 与登记角色 ${actor.role} 不一致，拒绝调用`, 403);
    }
    const toolset = v2.actorStore.roleToolset(actor.role);
    if (!toolset) {
      throw new ToolError('actor_role_unknown', `角色不在构建角色表内: ${actor.role}`, 403);
    }
    if (!toolset.tools.includes(toolName)) {
      throw new ToolError('tool_not_allowed', `角色 ${actor.role} 工具面不含 ${toolName}`, 403);
    }
    // 5) 写入类工具：发布校验窗口内拒绝新写入（§5.4）
    if (toolset.writeTools.includes(toolName)) {
      const window = v2.actorStore.publishing;
      if (window) {
        throw new ToolError('build_publishing', `发布校验进行中（requestId=${window.requestId}），新写入被拒；稍后重试`, 409);
      }
    }
  }

  /** v2 写工具身份（前置门已过；返回已确认 actor 供写入链使用）。 */
  private requireV2Actor(context: InternalRunContext, meta: ToolRequestMeta | undefined): { v2: OrchestrationV2Options; actor: NonNullable<ReturnType<BuildActorStore["lookupActor"]>> } {
    const v2 = context.options.orchestration!;
    if (v2.credential !== 'child' || !meta?.amagiTaskId) {
      throw new ToolError('amagi_task_missing', 'v2 写入需要子任务身份头（X-Amagi-Task-Id）', 401);
    }
    try {
      const actor = v2.actorStore.requireConfirmedActor(meta.amagiTaskId, meta.amagiAgent);
      return { v2, actor };
    } catch (error) {
      throw wrapActorError(error);
    }
  }

  /** v2 输出分配校验（§4.2：写入前检查分配；未分配可重试 409）。 */
  private assertV2OutputAssignment(v2: OrchestrationV2Options, nativeTaskId: string, docPath: string): void {
    try {
      v2.actorStore.assertOutputAssignment(nativeTaskId, docPath);
    } catch (error) {
      throw wrapActorError(error);
    }
  }

  /** F03：对象声明影响面授权守卫。v2 child 凭据 + 受信身份头时返回
   * 检查器；旧模式/无身份 → null（不设防，既有迁移行为不变）。上游
   * requireV2Actor 已确认身份；此处只取授权面，不重复身份校验。 */
  private v2DeclarationAuth(context: InternalRunContext, meta: ToolRequestMeta | undefined): { store: BuildActorStore; nativeTaskId: string } | null {
    const v2 = context.options.orchestration;
    if (!v2 || v2.credential !== 'child' || !meta?.amagiTaskId) return null;
    return { store: v2.actorStore, nativeTaskId: meta.amagiTaskId };
  }

  /** F03-R1（对象影响面授权提交期重核）：装配期（buildKnowledgeDeclaration
   * 对象段的族排他与跨路径迁移检查）与最终落盘之间存在异步声明准备窗口
   * （工作簿/图片证据装配 await 让出）；Leader 可在窗口内经 assignOutputs/
   * revokeOutputs 把族转移给他人或撤回旧主路径授权，在途声明若按装配期
   * 快照放行即越权落盘。本方法在同步提交段对装配期记录的完整影响面
   * （DeclarationAuthImpact）重新核权，判据与装配期完全一致：
   * - 族排他：family 活动持有人不得已变为他人（覆盖新族与被移出/
   *   删除对象的旧族，同一完整冻结集合）；
   * - 跨路径迁移：旧主定义文档或对象族的授权必须仍有效。
   * 合法显式授权迁移保留（窗口内把族转给写者本人 → 持有人=本人，放行）；
   * 旧模式（无 v2 child 凭据）不设防，既有迁移行为不变。本检查之后的
   * mkdir/原子写入/声明持久化均为同步段，与 Leader 的分配变更（同步
   * 方法）不再交错——权限转移与提交不形成新窗口。 */
  private assertDeclarationImpactAuthorized(
    context: InternalRunContext,
    meta: ToolRequestMeta | undefined,
    impact: DeclarationAuthImpact,
  ): void {
    if (impact.familyKeys.length === 0 && impact.crossPathMigrations.length === 0) return;
    const auth = this.v2DeclarationAuth(context, meta);
    if (!auth) return; // 旧模式/Leader 凭据：不设防（与装配期一致）
    for (const familyKey of impact.familyKeys) {
      const holder = auth.store.activeFamilyAssignmentFor(familyKey);
      if (holder && holder.ownerTaskId !== auth.nativeTaskId) {
        throw new ToolError(
          'kb_object_not_authorized',
          `对象族 family:${familyKey} 已由任务 ${holder.ownerTaskId} 持有写入分配（声明准备期间归属已变化），任务 ${auth.nativeTaskId} 的本次提交拒绝落盘；如需调整归属请 Leader 先收回/转移分配`,
          403,
        );
      }
    }
    for (const migration of impact.crossPathMigrations) {
      const authorized = auth.store.authorizedForDeclarationTarget(
        auth.nativeTaskId,
        { docPath: migration.priorPath, familyKey: migration.familyKey },
      );
      if (!authorized) {
        throw new ToolError(
          'kb_object_not_authorized',
          `对象 ${migration.clientKey}（${migration.objectId}）主定义登记于 ${migration.priorPath}，任务 ${auth.nativeTaskId} 对该文档或对象族 family:${migration.familyKey} 的写入分配已在声明准备期间失效；跨路径重申/迁移需 Leader 先 build_assign_output 显式授权`,
          403,
        );
      }
    }
  }

  /** v2 幂等预检（§4.4）：同键同载荷重放原回执，同键异载荷拒绝。 */
  private v2Replay(v2: OrchestrationV2Options, nativeTaskId: string, operationId: string, payloadHash: string): ToolResult | null {
    try {
      const prior = v2.actorStore.replayReceipt(
        deriveIdempotencyKey(v2.actorStore.buildId, v2.generation, nativeTaskId, operationId),
        payloadHash,
      );
      return prior ? replayReceiptToolResult(prior) : null;
    } catch (error) {
      throw wrapActorError(error);
    }
  }

  /** v2 写入链后置（§4.4）：成果回执 + 受影响路径审查失效（§4.3）。 */
  private v2RecordReceipt(input: {
    v2: OrchestrationV2Options;
    nativeTaskId: string;
    kind: 'write_doc' | 'edit_doc' | 'delete_doc' | 'handoff' | 'review';
    operationId: string;
    payloadHash: string;
    paths: string[];
    result: ToolResult;
    invalidateReviews?: boolean;
    /** F01：kb_write_doc/kb_edit_doc 传入（调用方持声明锁、写入已落盘）。
     * 仅当其 gatePolicy.strict=false 时按审查主体摘要决定是否失效。 */
    subjectState?: BuildRunState;
  }): void {
    input.v2.actorStore.recordReceipt({
      authorTaskId: input.nativeTaskId,
      kind: input.kind,
      operationId: input.operationId,
      payloadHash: input.payloadHash,
      paths: input.paths,
      result: { content: input.result.content, ...(input.result.details ? { details: input.result.details } : {}) },
    });
    if (input.invalidateReviews && input.paths.length > 0) {
      const state = input.subjectState;
      const subjectOf = state ? standardReviewSubjectResolver(state.stagingRoot, state.gatePolicy) : undefined;
      if (!state || !subjectOf) {
        input.v2.actorStore.invalidateReviewsForPaths(input.paths, 'content_revised');
        return;
      }
      // 标准门禁（P2 §2.3-2）：写后主体摘要与回执 subject:<path> 相等的回执
      // 保持有效（仅证据/覆盖等机械元数据修订）；旧回执与主体变化照旧失效。
      const retained: ReviewReceipt[] = [];
      input.v2.actorStore.invalidateReviewsForPaths(input.paths, 'content_revised', (review, covered) => {
        const keep = receiptSubjectMatches(review, covered, subjectOf);
        if (keep) retained.push(review);
        return keep;
      });
      this.reattachSubjectReviewCredentialsLocked(state, input.paths, retained, subjectOf);
    }
  }

  /** P2 §2.3-5 凭据重挂（调用方必须已持声明锁）：主体未变而保留的 pass 回执，
   * 对因 reviewSubjectHash（证据集合等）变化被重置的对象回写同一 reportId 的
   * machine 凭据。只作用于未通过且未被拒绝的对象；每路径取最新可用回执；
   * 来源快照或主体不再匹配、含 blocking 问题时不回写。 */
  private reattachSubjectReviewCredentialsLocked(state: BuildRunState, paths: string[],
    retained: ReviewReceipt[], subjectOf: (docPath: string) => string | null): number {
    if (retained.length === 0) return 0;
    const snapshotHash = resolveCurrentReviewDependencies({ stagingRoot: state.stagingRoot,
      snapshot: state.snapshot, workflowRulesHash: null }).sourceSnapshotHash;
    const reportByPath = new Map<string, string>();
    for (const docPath of paths) {
      const receipt = retained
        .filter((review) => review.status === 'valid' && review.verdict === 'pass' && !!review.reportId
          && review.scopePaths?.includes(docPath)
          && !review.issues.some((issue) => issue.severity === 'blocking')
          && review.dependencyHashes[REVIEW_DEP_SOURCE_SNAPSHOT] === snapshotHash
          && receiptSubjectMatches(review, [docPath], subjectOf))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .at(-1);
      if (receipt?.reportId) reportByPath.set(docPath, receipt.reportId);
    }
    if (reportByPath.size === 0) return 0;
    const draft = this.loadKnowledgeDraft(state);
    const reviewedAt = new Date().toISOString();
    let marked = 0;
    for (const object of draft.objects) {
      const reportId = object.canonical && !object.tombstone ? reportByPath.get(object.canonical.path) : undefined;
      if (!reportId || object.reviewStatus === 'passed' || object.reviewStatus === 'rejected') continue;
      object.reviewStatus = 'passed';
      object.reviewActorKind = 'machine';
      object.reviewerId = reportId;
      object.reviewedAt = reviewedAt;
      marked += 1;
    }
    if (marked > 0) this.saveKnowledgeDraft(state, draft);
    return marked;
  }

  /** S4（§4.4）：逐单元上报；objToken 须属本单元；重复调用以最后一次为准。 */
  private toolKbUnitDone(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    const worker = context.options.worker;
    if (!worker || !worker.unitId || worker.phase !== 'unit') {
      throw new ToolError('invalid_request', 'kb_unit_done 仅在构建单元轮可用（收尾轮请用 kb_finish）', 400);
    }
    const unit = state.units?.find((candidate) => candidate.id === worker.unitId) ?? null;
    const summary = requireString(args, 'summary', 1, 2000);
    const skipped = parseSkippedList(args.skipped);
    for (const item of skipped) {
      if (!unit || !unit.sources.includes(item.objToken)) {
        throw new ToolError('invalid_request', `skipped 来源不在本单元内: ${item.objToken}`);
      }
    }
    state.unitDone ??= new Map();
    state.unitDone.set(worker.unitId, { summary, skipped });
    return {
      content: [{ type: 'text', text: `单元 ${worker.unitId} 标记完成：${summary.slice(0, 100)}（skipped ${skipped.length}）` }],
      details: { unitId: worker.unitId, skipped: skipped.length },
    };
  }

  private toolKbFinish(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    // S4（§4.4/U8）：kb_finish 保持单值，只在唯一收尾轮可用
    const worker = context.options.worker;
    if (worker && worker.phase !== 'final') {
      throw new ToolError(
        'kb_finish_not_allowed_in_unit',
        '当前是单元处理轮：请先调用 kb_unit_done 结束本单元；kb_finish 只在全部单元完成后的收尾轮可用',
        400,
      );
    }
    if (state.finishInfo) {
      throw new ToolError('invalid_request', 'kb_finish 已调用过');
    }
    const summary = requireString(args, 'summary', 1, 4000);
    const skipped = parseSkippedList(args.skipped);
    for (const item of skipped) {
      if (!state.snapshot.has(item.objToken)) {
        throw new ToolError('invalid_request', `skipped 来源不在快照内: ${item.objToken}`);
      }
    }
    const docMerges: Array<{ path: string; mergedInto: string[] }> = [];
    if (args.docMerges !== undefined) {
      if (!Array.isArray(args.docMerges) || args.docMerges.length > 100) throw new ToolError('invalid_request', 'docMerges 必须是至多 100 项的数组');
      const seen = new Set<string>();
      for (const item of args.docMerges) {
        if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !Array.isArray(item.mergedInto)
          || !item.mergedInto.length || item.mergedInto.length > 20 || !item.mergedInto.every((p: unknown) => typeof p === 'string')) {
          throw new ToolError('invalid_request', 'docMerges 每项须提供 path 与非空 mergedInto 路径数组');
        }
        validateStdDocPath(item.path);
        if (state.baseDocPaths && !state.baseDocPaths.has(item.path)) throw new ToolError('invalid_request', '合并的旧路径不在构建基准版本中');
        if (seen.has(item.path)) throw new ToolError('invalid_request', 'docMerges 旧路径不可重复');
        seen.add(item.path);
        if (fs.existsSync(path.join(state.stagingRoot, 'docs', item.path))) throw new ToolError('invalid_request', '合并前的旧路径仍存在，请先删除旧草稿');
        const targets = [...new Set<string>(item.mergedInto)];
        for (const target of targets) {
          validateStdDocPath(target);
          if (target === item.path || !fs.statSync(resolveInside(path.join(state.stagingRoot, 'docs'), target, 'read')).isFile()) throw new ToolError('invalid_request', '合并目标必须是本版存在的文档');
        }
        docMerges.push({ path: item.path, mergedInto: targets });
      }
    }
    state.finishInfo = { summary, skipped, ...(docMerges.length ? { docMerges } : {}) };
    return { content: [{ type: 'text', text: `构建标记完成：${summary.slice(0, 100)}` }] };
  }

  // ------------------------------------------------------------------
  // T3：知识协议（A 案 §7.1/§7.2）——声明解析、组织计划、审查提交
  // ------------------------------------------------------------------

  /** 审查轮没有任何草稿写入口（A 案 §7.1）；规划轮同样无草稿写入口
   *（D5，B 案 §3：规划者只提交计划建议，「规划者不能自行增加并发、
   * 跳过审查或决定发布」，也没有草稿写面）。 */
  private assertNotReviewPhase(context: InternalRunContext): void {
    const phase = context.options.worker?.phase;
    if (phase === 'review') {
      throw new ToolError('kb_review_readonly', '审查者没有任何草稿写入口；草稿修订由撰写/整合轮提交', 403);
    }
    if (phase === 'plan') {
      throw new ToolError('kb_plan_readonly', '规划者没有任何草稿写入口：只读源材料并经 kb_submit_plan 提交计划建议；草稿由撰写单元按冻结计划写入', 403);
    }
  }

  private loadKnowledgeDraft(state: BuildRunState, buildId = 'unknown'): KnowledgeDraftFile {
    if (state.knowledgeDraft) return state.knowledgeDraft;
    const file = path.join(state.stagingRoot, 'knowledge-draft.json');
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as KnowledgeDraftFile;
        if (parsed && parsed.schemaVersion === 1) {
          state.knowledgeDraft = parsed;
          return parsed;
        }
      } catch {
        /* 损坏时重建（staging 内声明产物；正文真相不受影响） */
      }
    }
    const fresh: KnowledgeDraftFile = {
      schemaVersion: 1,
      buildId,
      docs: {},
      clientKeys: {},
      evidenceKeys: {},
      objects: [],
      presentations: [],
      relations: [],
      evidence: [],
      coverage: [],
      calls: {},
    };
    state.knowledgeDraft = fresh;
    return fresh;
  }

  private saveKnowledgeDraft(state: BuildRunState, draft: KnowledgeDraftFile): void {
    fs.mkdirSync(state.stagingRoot, { recursive: true });
    atomicWriteFile(path.join(state.stagingRoot, 'knowledge-draft.json'), `${JSON.stringify(draft, null, 2)}\n`);
    state.knowledgeDraft = draft;
  }

  /**
   * diting S-F01（构建级互斥队列）：同 build 的「读取当前声明→并发/计划
   * 复核→正文与声明提交」临界区串行执行；跨 build 不相互阻塞（锁住在
   * 共享 BuildRunState 上）。必须覆盖 bodyRange 计算与声明保存的全过程
   *（含 buildKnowledgeDeclaration 内工作簿/图片证据装配的 await 让出
   * 窗口）——否则先读取共享 knowledgeDraft 深拷贝的 worker 会在返回后把
   * 旧副本整包覆盖回去，丢失并发 worker 的 docs/objects/evidence/
   * clientKeys/calls 登记与审查凭据回写。所有修改共享登记/审查凭据的
   * 写者（kb_write_doc 声明段、markObjectsMachineReviewed）共用本机制。
   */
  private async withKnowledgeDeclarationLock<T>(state: BuildRunState, operation: () => Promise<T> | T): Promise<T> {
    const prior = state.knowledgeDeclarationQueue ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    state.knowledgeDeclarationQueue = prior.then(() => gate);
    await prior;
    try {
      return await operation();
    } finally {
      release(); // 前一临界区失败也必然放行后续排队者（不毒化队列）
    }
  }

  private loadOrganizationPlan(state: BuildRunState, buildId = 'unknown'): OrganizationPlanFile {
    if (state.organizationPlan) return state.organizationPlan;
    const file = path.join(state.stagingRoot, 'organization-plan.json');
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as OrganizationPlanFile;
        if (parsed && parsed.schemaVersion === 1) {
          state.organizationPlan = parsed;
          return parsed;
        }
      } catch {
        /* 损坏时重建 */
      }
    }
    const fresh: OrganizationPlanFile = {
      schemaVersion: 1,
      buildId,
      planId: `kplan_${crypto.randomBytes(6).toString('hex')}`,
      planRevision: 0,
      docs: [],
      objects: [],
      dependencies: [],
      migrations: [],
      updatedAt: new Date().toISOString(),
    };
    state.organizationPlan = fresh;
    return fresh;
  }

  private saveOrganizationPlan(state: BuildRunState, plan: OrganizationPlanFile): void {
    fs.mkdirSync(state.stagingRoot, { recursive: true });
    atomicWriteFile(path.join(state.stagingRoot, 'organization-plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
    state.organizationPlan = plan;
  }

  /**
   * T3（A 案 §7.1/§7.4）：知识声明解析与写入即拒校验。在正文落盘前完成
   * 全部校验，任何拒绝都不产生部分写入。错误码复用 knowledge-schema 的
   * kb_* 系列；ID 全部 server 预分配，模型自报的 approved/passed/reviewer
   * 等字段不在入参面，永远不会被读取。
   */
  private async buildKnowledgeDeclaration(
    context: InternalRunContext,
    state: BuildRunState,
    base: KnowledgeDraftFile,
    docPath: string,
    docId: string,
    args: Record<string, unknown>,
    markdown: string,
    meta?: ToolRequestMeta,
    objectMerges: readonly { fromObjectId: string; toObjectId: string }[] = [],
  ): Promise<{
    draft: KnowledgeDraftFile;
    objectIdMap: Record<string, string>;
    evidenceIdMap: Record<string, string>;
    draftRevision: number;
    /** F03-R1：本次声明的授权影响面（装配期记录，提交期重核）。 */
    authImpact: DeclarationAuthImpact;
    /** Leader steer（Advisor 不变量补强·基线漂移守卫）：装配起点旧声明
     * 基线的规范串——提交段重读当前登记比对，检测装配 await 期间绕过
     * 声明锁的登记/索引漂移（拒绝/重提，不静默覆盖）。 */
    baselineSignature: string;
  }> {
    // F03（对象声明影响面授权）：v2 child + 受信身份时启用守卫；旧模式
    // 不设防（既有迁移机制保留，行为不变）。守卫在 priorId 决策点执行，
    // 与实际写入的对象登记同源（不另建一份解析）。
    const declarationAuth = this.v2DeclarationAuth(context, meta);
    const draft: KnowledgeDraftFile = JSON.parse(JSON.stringify(base)) as KnowledgeDraftFile;
    // Leader steer：装配起点旧声明基线签名（本函数不 mutate base；提交段
    // 与重读的当前登记比对，判据见 writeDocCore 终检段）。基线串只用于
    // 逐字比对，不参与任何授权判定。
    const baselineSignature = JSON.stringify(base);
    const markdownLines = markdown.split('\n');

    // ---- 乐观并发与计划一致性（A 案 §7.1）----
    const currentRevision = draft.docs[docPath]?.revision ?? 0;
    if (args.expectedDraftRevision !== undefined) {
      const expected = optionalInt(args, 'expectedDraftRevision', currentRevision, 0, 1_000_000_000);
      if (expected !== currentRevision) {
        throw new ToolError(
          'kb_draft_revision_conflict',
          `expectedDraftRevision=${expected} 与当前草稿修订 ${currentRevision} 不符（不覆盖并行成果，请重读草稿后基于最新修订重提）`,
          409,
        );
      }
    }
    const draftRevision = currentRevision + 1;
    if (args.planId !== undefined) {
      const planId = requireString(args, 'planId', 1, 128);
      const plan = this.loadOrganizationPlan(state);
      if (plan.planRevision > 0 && plan.planId !== planId) {
        throw new ToolError('kb_plan_revision_conflict', `planId=${planId} 与当前组织计划 ${plan.planId} 不符`, 409);
      }
    }
    draft.docs[docPath] = { docId, revision: draftRevision };

    // ---- 对象声明（A 案 §2）：scopeKey 必填、family 三元组唯一、alias 无歧义 ----
    const objectInputs = args.objects === undefined ? [] : requireArray(args, 'objects');
    const newObjects: KnowledgeObject[] = [];
    const objectIdMap: Record<string, string> = {};
    const submissionClientKeys = new Map<string, string>();
    const existingById = new Map(draft.objects.map((object) => [object.objectId, object] as const));
    // F03-R1：装配期记录本次声明的授权影响面——族排他与跨路径迁移检查在
    // 本段通过后，后续证据装配（工作簿/图片/资源解引用）还会 await 让出；
    // 最终同步提交段对以下记录重核（assertDeclarationImpactAuthorized）。
    const impactFamilyKeys = new Set<string>();
    const impactCrossPath: DeclarationAuthImpact['crossPathMigrations'] = [];
    // R2-F03-01：完整影响面还含旧族——同路径重申把既有对象移出旧族
    // （familyKey 变更）与未重申对象的删除（含 objects:[] 整体删除）都
    // 改写旧族对象面；先按旧族归并受影响对象键，装配期统一核权后并入
    // 冻结集合（与新族同一判据）。
    const impactPriorFamilies = new Map<string, string[]>();
    for (const raw of objectInputs) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'objects 每项必须是对象');
      const clientKey = requireString(input, 'clientKey', 1, 200);
      if (submissionClientKeys.has(clientKey)) throw new ToolError('invalid_request', `objects.clientKey 重复: ${clientKey}`);
      const type = requireString(input, 'type', 1, 40);
      if (!KNOWLEDGE_OBJECT_TYPES.has(type as KnowledgeObjectType)) {
        throw new ToolError('invalid_request', `对象类型非法: ${type}（六类型见 A 案 §2.1）`);
      }
      const title = requireString(input, 'title', 1, 300);
      const familyKey = requireString(input, 'familyKey', 1, 200);
      const variantKey = requireString(input, 'variantKey', 1, 200);
      const scopeKey = typeof input.scopeKey === 'string' && input.scopeKey.trim() ? input.scopeKey : '';
      if (!scopeKey) {
        throw new ToolError('kb_scope_unresolved', `对象 ${clientKey} 缺 scopeKey（每对象必填，unknown 范围不得用于 operational 答案）`);
      }
      const scopeText = requireString(input, 'scopeText', 1, 2000);
      const aliases = optStrArray(input, 'aliases') ?? [];
      const domainIds = optStrArray(input, 'domainIds') ?? [];
      // 主位置：headingPath 唯一解析 / 显式 bodyRange / 全文（A 案 §7.1：以输入
      // Markdown 为坐标；发布 bodyRange 由 server 插入锚点后重算）
      const headingPath = optStrArray(input, 'headingPath');
      let bodyRange: BodyRange;
      if (headingPath && headingPath.length > 0) {
        const occurrence = optionalInt(input, 'occurrence', 1, 1, 1000);
        const resolved = resolveHeadingBodyRange(markdownLines, headingPath, occurrence);
        if (!resolved) {
          throw new ToolError('kb_canonical_missing', `headingPath 未在提交正文中命中: ${headingPath.join(' > ')}#${occurrence}`);
        }
        bodyRange = resolved;
      } else if (asRecord(input.bodyRange)) {
        bodyRange = parseBodyRange(input.bodyRange);
        if (bodyRange.startLine < 1 || bodyRange.endLine > markdownLines.length) {
          throw new ToolError('invalid_request', `对象 ${clientKey} bodyRange 超出正文范围（1..${markdownLines.length}）`);
        }
      } else {
        bodyRange = { startLine: 1, endLine: markdownLines.length };
      }
      // ID：同 clientKey 更新同一身份；另：同 family 三元组命中基线登记
      // 也沿用该 objectId（diting F06：基线对象注册参与增量/full 初始化，
      // 未变对象不重声明、身份不重生成；跨路径迁移保留 objectId，A 案 §2.3）
      // WP-G（修订轮身份摩擦）：draft_read 声明把无 clientKey 登记的对象
      // 以 objectId 作为显示 clientKey（renderDraftDeclarations 的回退形态，
      // 增量携带的已发布对象普遍如此）。修订作者照抄该键整篇重申时，
      // clientKeys 查找落空、族三元组又因 scopeKey 派生差异不命中 →
      // 身份漂移成新对象，旧对象被移除而覆盖映射仍引用 → kb_coverage_invalid
      // （实测 b_20261107061134：3 次整篇重写、每篇 2+ 回合重试均此因）。
      // ko_ 前缀 + 精确 objectId 是无歧义的对象引用，与三元组命中走同一
      // 授权链（F03 族排他/跨路径核权、移除守卫照常执行）。
      const priorId = draft.clientKeys[clientKey]
        ?? (clientKey.startsWith('ko_') && existingById.has(clientKey) && !existingById.get(clientKey)!.tombstone
          ? clientKey
          : null)
        ?? draft.objects.find((object) => !object.tombstone
          && object.familyKey === familyKey && object.variantKey === variantKey
          && object.scopeKey === scopeKey)?.objectId
        ?? null;
      const objectId = priorId ?? `ko_${crypto.randomUUID()}`;
      // F03（对象影响面授权·跨路径重申）：clientKey/三元组命中既有对象且
      // 其主定义在他人文档 → 本声明会改写该对象登记（canonical 迁移到
      // 本文档）。要求写者对旧主定义文档或该对象族持有当前分配（Leader
      // 显式授权），否则拒绝——不能仅凭自己文档的分配夺取他人对象身份。
      if (declarationAuth && priorId != null) {
        const priorRegistration = existingById.get(priorId) ?? null;
        if (priorRegistration && !priorRegistration.tombstone && priorRegistration.canonical?.path) {
          if (priorRegistration.canonical.path !== docPath) {
            const authorized = declarationAuth.store.authorizedForDeclarationTarget(
              declarationAuth.nativeTaskId,
              { docPath: priorRegistration.canonical.path, familyKey: priorRegistration.familyKey },
            );
            if (!authorized) {
              throw new ToolError(
                'kb_object_not_authorized',
                `对象 ${clientKey}（${objectId}）主定义登记于 ${priorRegistration.canonical.path}，任务 ${declarationAuth.nativeTaskId} 未持有该文档或对象族 family:${priorRegistration.familyKey} 的写入分配；跨路径重申/迁移需 Leader 先 build_assign_output 显式授权`,
                403,
              );
            }
            impactCrossPath.push({
              clientKey,
              objectId,
              priorPath: priorRegistration.canonical.path,
              familyKey: priorRegistration.familyKey,
            });
          }
          if (priorRegistration.familyKey !== familyKey) {
            // 移出旧族与canonical迁移是正交影响：即使跨path已通过旧Doc授权，
            // 同时改族仍须核旧族；Doc通道不能覆盖旧族被他人独占的排他权。
            // familyKey 改为另一族——对象身份保留、族归属变更，
            // 旧族对象面被改写。旧族入影响面（装配期/提交期均要求其活动
            // 持有人为空或本人；本文档的 Doc 写权不覆盖 Family 排他）。
            const list = impactPriorFamilies.get(priorRegistration.familyKey) ?? [];
            list.push(clientKey);
            impactPriorFamilies.set(priorRegistration.familyKey, list);
          }
        }
      }
      // F03（对象影响面授权·族排他）：声明的 familyKey 已被其他活动任务
      // 独占分配时，本声明（新对象入族或既有对象重申）改写该族对象面，
      // 拒绝；未分配的族不设限（常规新对象声明路径不变）。
      const familyHolder = declarationAuth
        ? declarationAuth.store.activeFamilyAssignmentFor(familyKey)
        : null;
      if (familyHolder && familyHolder.ownerTaskId !== declarationAuth?.nativeTaskId) {
        throw new ToolError(
          'kb_object_not_authorized',
          `对象族 family:${familyKey} 已由任务 ${familyHolder.ownerTaskId} 持有写入分配，任务 ${declarationAuth?.nativeTaskId} 不能在该族内声明对象（${clientKey}）；如需调整归属请 Leader 先收回/转移分配`,
          403,
        );
      }
      impactFamilyKeys.add(familyKey);
      for (const other of [...draft.objects, ...newObjects]) {
        if (other.objectId === objectId) continue;
        if (other.familyKey === familyKey && other.variantKey === variantKey && other.scopeKey === scopeKey) {
          throw new ToolError('kb_object_duplicate',
            `同 familyKey+variantKey+scopeKey 重复登记: ${clientKey} 与 ${other.objectId}（${familyKey}/${variantKey}/${scopeKey}）`);
        }
      }
      for (const alias of aliases) {
        for (const other of [...draft.objects, ...newObjects]) {
          if (other.objectId === objectId) continue;
          if ((other.aliases ?? []).includes(alias)) {
            throw new ToolError('kb_object_duplicate', `alias 歧义指向多对象: ${alias} → ${objectId} 与 ${other.objectId}`);
          }
        }
      }
      const claimInputs = input.claims === undefined ? [] : requireArray(input, 'claims');
      const claims: Claim[] = [];
      const seenClaimKeys = new Set<string>();
      for (const rawClaim of claimInputs) {
        const claimInput = asRecord(rawClaim);
        if (!claimInput) throw new ToolError('invalid_request', 'claims 每项必须是对象');
        const claimKey = requireString(claimInput, 'claimKey', 1, 200);
        if (seenClaimKeys.has(claimKey)) throw new ToolError('invalid_request', `claimKey 重复: ${claimKey}`);
        seenClaimKeys.add(claimKey);
        const riskCategory = claimInput.riskCategory === 'high' ? 'high' : 'normal';
        // claim 记录正文精确范围（A 案 §5.2）；未显式给出时缺省为对象正文范围
        let claimRange: BodyRange = bodyRange;
        if (asRecord(claimInput.bodyRange)) {
          claimRange = parseBodyRange(claimInput.bodyRange);
          if (claimRange.startLine < 1 || claimRange.endLine > markdownLines.length) {
            throw new ToolError('invalid_request', `claim ${claimKey} bodyRange 超出正文范围`);
          }
          // D2(a) 写入期机械拦截：断言正文必须落在对象正文范围内
          //（computePayloadHash 的 relRange 以对象起点为原点，发布链路同假设）。
          // 实测返工样本：对象 bodyRange 落在不含断言正文的小节，审查才暴露。
          if (claimRange.startLine < bodyRange.startLine || claimRange.endLine > bodyRange.endLine) {
            throw new ToolError('kb_claim_range_invalid',
              `claim ${claimKey} 的 bodyRange（${claimRange.startLine}..${claimRange.endLine}）超出对象 ${clientKey} 的正文范围（${bodyRange.startLine}..${bodyRange.endLine}）；断言正文必须位于对象 headingPath/正文范围内，请修正 claims.bodyRange 或对象正文范围`);
          }
        }
        claims.push({ claimKey, bodyRange: claimRange, riskCategory, evidenceIds: [] });
      }
      const payloadBody = markdownLines.slice(bodyRange.startLine - 1, bodyRange.endLine).join('\n');
      const prior = existingById.get(objectId) ?? null;
      const draftObject: KnowledgeObject = {
        objectId,
        type: type as KnowledgeObjectType,
        title,
        aliases,
        domainIds,
        familyKey,
        variantKey,
        scopeKey,
        scopeText,
        // 锚点由 server 生成（受限 ko_ 形态）；模型不写 HTML（A 案 §2.4）
        canonical: { docId, path: docPath, anchor: objectId, bodyRange },
        revision: 1,
        locationRevision: 0,
        payloadHash: '',
        reviewSubjectHash: '',
        businessStatus: 'unknown',
        reviewStatus: 'pending',
        claims,
      };
      draftObject.payloadHash = computePayloadHash(draftObject, payloadBody);
      if (prior) {
        draftObject.revision = prior.payloadHash === draftObject.payloadHash ? prior.revision : prior.revision + 1;
        const moved = prior.canonical?.docId !== docId || prior.canonical?.path !== docPath;
        draftObject.locationRevision = moved ? prior.locationRevision + 1 : prior.locationRevision;
      }
      newObjects.push(draftObject);
      objectIdMap[clientKey] = objectId;
      submissionClientKeys.set(clientKey, objectId);
    }
    // 同路径未重新声明的旧对象移除（连同其 clientKey 登记）；重声明对象替换。
    // R2-F03-01（objects:[] 删除）：未重申被移除的对象若登记于某旧族，删除
    // 同样改写该族对象面——旧族并入影响面（整体 objects:[] 与部分遗漏重申
    // 两种形态同判）。
    const touchedIds = new Set(newObjects.map((object) => object.objectId));
    const removedIds = new Set<string>();
    for (const object of draft.objects) {
      if (object.canonical?.path === docPath && !touchedIds.has(object.objectId)) {
        removedIds.add(object.objectId);
        if (!object.tombstone && declarationAuth) {
          const list = impactPriorFamilies.get(object.familyKey) ?? [];
          list.push(object.objectId);
          impactPriorFamilies.set(object.familyKey, list);
        }
      }
    }
    for (const merge of objectMerges) {
      if (!removedIds.has(merge.fromObjectId)) {
        throw new ToolError('kb_object_merge_invalid', `待合并对象未从本篇声明移除: ${merge.fromObjectId}`, 409);
      }
      if (!draft.objects.some((object) => !object.tombstone && object.objectId === merge.toObjectId
        && !removedIds.has(object.objectId))) {
        throw new ToolError('kb_object_merge_invalid', `后继对象不存在或将被移除: ${merge.toObjectId}`, 409);
      }
      for (const item of draft.coverage) {
        if (!item.targetObjectIds.includes(merge.fromObjectId)) continue;
        item.targetObjectIds = [...new Set(item.targetObjectIds.map((id) =>
          id === merge.fromObjectId ? merge.toObjectId : id))];
      }
    }
    // R2-F03-01 装配期旧族排他核权（判据与新族一致，均在任何证据装配
    // await 之前的同步段）：移出/删除的旧族被其他活动任务独占分配 →
    // 拒绝；未分配或本人持有放行（合法移族/删除由 Leader 显式授权或族
    // 未分配时保留，不靠禁用功能解决）。核权通过后旧族并入冻结集合，
    // 提交段（assertDeclarationImpactAuthorized）同判重核。
    if (declarationAuth) {
      for (const [familyKey, affectedKeys] of impactPriorFamilies) {
        const holder = declarationAuth.store.activeFamilyAssignmentFor(familyKey);
        if (holder && holder.ownerTaskId !== declarationAuth.nativeTaskId) {
          throw new ToolError(
            'kb_object_not_authorized',
            `对象族 family:${familyKey} 已由任务 ${holder.ownerTaskId} 持有写入分配，任务 ${declarationAuth.nativeTaskId} 的本次改写将移出/删除该族对象（${affectedKeys.join('、')}）；如需调整归属请 Leader 先收回/转移分配`,
            403,
          );
        }
        impactFamilyKeys.add(familyKey);
      }
    }
    // 覆盖映射在收尾轮已经提交。改写正文时若把原对象换成新 ID，旧映射
    // 会一直悬空，直到发布门禁才报错；在写入点拒绝这种身份漂移。
    // R5-03（review-5）：检查基于「应用本次 coverageUpdates 后的有效覆盖
    // 状态」——被本次显式重述（同 itemId）的旧项不再计入悬空判定，作者
    // 可在同一次 kb_write_doc 里改去向并移除对象；未重述的旧项仍引用
    // 被移除对象则拒绝（静默丢失零容忍不变）。重述项自身指向被移除
    // 对象的悬空由下方 resolveObjectRef 定义后的守卫在写入点拦下。
    const restatedItemIds = new Set<string>();
    if (Array.isArray(args.coverageUpdates)) {
      for (const raw of args.coverageUpdates) {
        const item = asRecord(raw);
        if (item && typeof item.itemId === 'string' && item.itemId) restatedItemIds.add(item.itemId);
      }
    }
    // P1.1a（W3）：来源已不在构建快照内的旧覆盖项随来源失效一并丢弃（无法再
    // 裁定也无法通过发布门禁）；仍在快照内的来源保持既有携带行为。
    const effectiveSources: readonly string[] = Array.isArray(args.sources)
      ? args.sources.filter((source): source is string => typeof source === 'string') : [];
    const carriedCoverage = draft.coverage.filter((item) => !restatedItemIds.has(item.itemId)
      && (effectiveSources.includes(item.sourceRef.sourceId) || state.snapshot.has(item.sourceRef.sourceId)));
    const referencedRemovedIds = [...removedIds].filter((id) =>
      carriedCoverage.some((item) => item.disposition === 'mapped' && item.targetObjectIds?.includes(id)));
    if (referencedRemovedIds.length > 0) {
      // WP-G（一次性修复参数）：旧错误只说「读原 clientKey 并重申」，但声明
      // 显示的 clientKey 回退形态（objectId）在 clientKeys 登记中不存在，且
      // 重申需要精确 familyKey/variantKey/scopeKey 三元组——作者无从得知，
      // 实测每篇 2+ 回合盲试（b_20261107061134）。改为逐对象给出身份三元组、
      // 被引用的覆盖项 itemId 与精确读取调用；内容已无来源支撑的对象给出
      // 「按原 itemId 改去向」的替代路径（可与本次重写同 call 提交，R5-03）。
      // 门禁本身不变：未重申且未改去向仍然拒绝（静默丢失零容忍）。
      const detailLines = referencedRemovedIds.map((id) => {
        const object = existingById.get(id);
        const items = carriedCoverage
          .filter((item) => item.disposition === 'mapped' && item.targetObjectIds?.includes(id))
          .map((item) => `${item.itemId}(${item.category}${item.importance === 'important' ? '/important' : ''})`);
        const identity = object
          ? `family=${object.familyKey}/${object.variantKey}/${object.scopeKey}`
          : '登记缺失';
        return `- ${id}（${object?.title ?? '对象'}；${identity}）← 覆盖项 ${items.join('、')}`;
      });
      throw new ToolError('kb_coverage_invalid',
        `改写 ${docPath} 会移除仍被覆盖映射引用的对象 ${referencedRemovedIds.join('、')}：\n${detailLines.join('\n')}\n`
          + `重申路径：draft_read({path:${JSON.stringify(docPath)},declarationObjectKey:"<上述对象 id>",limit:0}) 读取完整声明，objects 按原 familyKey/variantKey/scopeKey 重申（clientKey 可直接用该 objectId）；`
          + '对象内容已无来源支撑时不重申对象，在同一提交的 coverageUpdates 里按原 itemId 显式改去向（mapped→承接对象 / excluded_template·excluded_nonknowledge（须 reason）/ unresolved）后移除该对象', 409);
    }
    draft.objects = draft.objects.filter((object) => !touchedIds.has(object.objectId) && !removedIds.has(object.objectId));
    for (const [clientKey, objectId] of Object.entries(draft.clientKeys)) {
      if (removedIds.has(objectId)) delete draft.clientKeys[clientKey];
    }
    draft.objects.push(...newObjects);
    for (const [clientKey, objectId] of submissionClientKeys) draft.clientKeys[clientKey] = objectId;

    // ---- 证据声明（A 案 §5.2/§5.3）：服务端重新解引用校验 ----
    const planForRefs = this.loadOrganizationPlan(state);
    const planObjectIdSet = new Set(planForRefs.objects.map((object) => object.objectId));
    const planClientKeys = new Map(planForRefs.objects.map((object) => [object.clientKey, object.objectId] as const));
    const resolveObjectRef = (key: string): string | null => {
      const mapped = submissionClientKeys.get(key) ?? draft.clientKeys[key] ?? planClientKeys.get(key);
      if (mapped) return mapped;
      if (key.startsWith('ko_') && (existingById.has(key) || touchedIds.has(key) || planObjectIdSet.has(key))) return key;
      return null;
    };
    // R5-03 配套守卫：被本次 coverageUpdates 重述的 mapped 项不得指向本次
    // 移除的对象——下方覆盖项解析用 existingById（含被移除登记），不拦则
    // 悬空覆盖会迟到发布门才暴露（旧代码因一刀切移除拒绝不会出现此形态；
    // R5-03 放开有效覆盖判定后必须在此写入点保证无悬空）。最终无悬空
    // 覆盖/对象校验链不变。
    if (Array.isArray(args.coverageUpdates)) {
      for (const raw of args.coverageUpdates) {
        const input = asRecord(raw);
        if (!input || input.disposition !== 'mapped') continue;
        const targets = optStrArray(input, 'targetKeys') ?? [];
        const dangling = targets
          .map((key) => resolveObjectRef(key))
          .filter((id): id is string => id !== null && removedIds.has(id));
        if (dangling.length > 0) {
          throw new ToolError('kb_coverage_invalid',
            `覆盖项 ${typeof input.itemId === 'string' ? input.itemId : '(coverageUpdates)'} 重述后仍指向本次移除的对象 ${dangling.join('、')}；请改指向承接对象（mapped→新 targetKeys）或改用 excluded_template·excluded_nonknowledge（须 reason）/ unresolved 去向`, 409);
        }
      }
    }
    const receipts: EvidenceReadReceipt[] = this.loadReadReceipts(state).map((receipt) => ({
      readReceiptId: receipt.readReceiptId,
      resourceId: receipt.resourceId,
      lineStart: receipt.selector.lineStart,
      lineEnd: receipt.selector.lineEnd,
    }));
    // D3（A 案 §5.2/§5.4）：工作簿/图片资源按引用懒装配（Promise 缓存防重入
    // ——工作簿解析是异步 ExcelJS 路径）；未被引用的源不额外解析，旧式
    // text/csv 行为字节级不变。
    const resourceCache = new Map<string, Promise<{ resources: EvidenceResource[]; sourceSnapshotHash: string; imageStatusOf?: () => ImageResourceStatus[] }>>();
    const resourcesFor = (sourceId: string, referenced: ReadonlySet<string>): Promise<{ resources: EvidenceResource[]; sourceSnapshotHash: string; imageStatusOf?: () => ImageResourceStatus[] }> => {
      const cached = resourceCache.get(sourceId);
      if (cached) return cached;
      const promise = (async (): Promise<{ resources: EvidenceResource[]; sourceSnapshotHash: string; imageStatusOf?: () => ImageResourceStatus[] }> => {
        const entry = state.snapshot.get(sourceId);
        if (!entry) throw new ToolError('invalid_request', `来源不在快照内: ${sourceId}`);
        let verified;
        try {
          verified = state.snapshot.readVerified(state.knowledgeBaseRoot, sourceId);
        } catch (error) {
          if (error instanceof PathGuardError && error.code === 'source_changed_during_build') {
            state.poisoned = { code: error.code, message: error.message };
          }
          throw error;
        }
        const resources: EvidenceResource[] = [{
          resourceId: sourceId,
          kind: 'text',
          content: verified.content,
          sourceId,
          sourceSnapshotHash: entry.contentHash,
          resourceHash: contentResourceHash(verified.content),
        }];
        for (const attachment of verified.attachments) {
        const base = path.basename(attachment.path);
        resources.push({
          resourceId: `${sourceId}#csv:${base}`,
          kind: 'csv',
          content: attachment.content,
          path: base,
          sourceId,
          sourceSnapshotHash: entry.contentHash,
          resourceHash: contentResourceHash(attachment.content),
        });
      }
      // D3（A 案 §5.2）：声明 XLSX 进入资源表（WorkbookCells selector 可引用）；
      // 解析复用 raw-workbook 既有路径与体量/结构护栏。
      if ([...referenced].some((id) => id.startsWith(`${sourceId}${WORKBOOK_RESOURCE_PREFIX}`))) {
        try {
          const payload = await loadWorkbookEvidenceResource(state.knowledgeBaseRoot, entry, verified.content);
          if (!payload) {
            throw new Error(`源内无 source_workbook 声明（${entry.relPath}）；声明 XLSX 才能作为工作簿证据资源`);
          }
          resources.push(payload.resource);
        } catch (error) {
          if (error instanceof ToolError) throw error;
          throw new ToolError('kb_evidence_unresolved',
            `工作簿证据资源不可用: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // D3（A 案 §5.1/§5.2）：只登记已有识图描述的被引用图片——unavailable
      // 图片不得充当支撑；未描述图片不在资源表，引用即拒。
      if ([...referenced].some((id) => id.startsWith(`${sourceId}${IMAGE_RESOURCE_PREFIX}`))) {
        for (const payload of collectImageEvidenceResources(
          state.knowledgeBaseRoot, entry, verified.content, state.imageDescriptions?.get(sourceId), state.whiteboardTexts?.get(sourceId),
        )) {
          resources.push(payload.resource);
        }
      }
      // WP-G（图片证据摩擦）：源含图片引用时附带懒求值的图片登记状态目录
      //（与资源表同一枚举面；仅错误提示用，不改变登记判定），供引用缺失时
      // 给出「已登记哪些 / 缺描述的怎么补」的精确指引（实测
      // b_20261107061134：作者只能弃用图片证据）。懒求值：正常路径零开销。
      const wantsImageStatus = (entry.imageCount ?? 0) > 0
        || [...referenced].some((id) => id.startsWith(`${sourceId}${IMAGE_RESOURCE_PREFIX}`));
      const imageStatusOf = wantsImageStatus
        ? () => imageResourceStatuses({
          knowledgeBaseRoot: state.knowledgeBaseRoot,
          entry,
          content: verified.content,
          descriptions: state.imageDescriptions?.get(sourceId),
          registeredResourceIds: new Set(resources.filter((candidate) => candidate.kind === 'image').map((candidate) => candidate.resourceId)),
        })
        : undefined;
        const pack = { resources, sourceSnapshotHash: entry.contentHash, ...(imageStatusOf ? { imageStatusOf } : {}) };
        return pack;
      })();
      resourceCache.set(sourceId, promise);
      return promise;
    };
    const evidenceInputs = args.evidenceClaims === undefined ? [] : requireArray(args, 'evidenceClaims');
    // 引用资源 ID 预扫描：按源分组，驱动工作簿/图片资源的懒装配
    const referencedBySource = new Map<string, Set<string>>();
    for (const raw of evidenceInputs) {
      const probe = asRecord(raw);
      const probeRef = asRecord(probe?.sourceRef);
      if (typeof probeRef?.sourceId !== 'string' || typeof probeRef.resourceId !== 'string') continue;
      let set = referencedBySource.get(probeRef.sourceId);
      if (!set) { set = new Set(); referencedBySource.set(probeRef.sourceId, set); }
      set.add(probeRef.resourceId);
    }
    const newEvidence: Evidence[] = [];
    const evidenceIdMap: Record<string, string> = {};
    const submissionEvidenceKeys = new Map<string, string>();
    // WP-C（R5）：clientKey → 规范化内容指纹（同键重发去重/冲突判定用）。
    const submissionEvidenceIdentity = new Map<string, string>();
    // WP-E（E1 继承证据重绑）：按 clientKey 索引既有证据记录。kb_edit_doc 的
    // 声明继承（inheritDeclarationsForEdit）与 kb_write_doc 的整篇重申都会把
    // 旧证据原样带回 evidenceClaims——包括上一次构建的 readReceiptId（阶段
    // 发布改写的 krr_stage_*，progressive-source-snapshot.ts）。旧 id 不在本
    // 构建回执登记，而下方「省略时按 selector 选覆盖回执」的自动选择只对
    // 无显式 id 的证据生效：显式旧 id 直达 verifyEvidence 被拒，作者即使已
    // 重读覆盖范围也整批失败（实测 b_20261107061134：6 次 kb_edit_doc 拒绝、
    // 被迫整篇重写，局部修订优势失效）。
    const priorEvidenceByKey = new Map<string, Evidence>();
    for (const [priorKey, priorId] of Object.entries(draft.evidenceKeys)) {
      const found = draft.evidence.find((candidate) => candidate.evidenceId === priorId);
      if (found) priorEvidenceByKey.set(priorKey, found);
    }
    const registeredReceiptIds = new Set(receipts.map((receipt) => receipt.readReceiptId));
    // WP-E（E1）：缺覆盖回执的范围先收集、循环后按资源合并相邻区间一次性
    // 报出（含精确补读参数），不再第一条即拒——实测作者按提示逐条补读，
    // 10+ 回合仍无法收敛。
    const missingReceiptScopes: Array<{
      evidenceId: string; clientKey: string; sourceId: string; resourceId: string;
      selector: EvidenceSelector; inherited: boolean;
    }> = [];
    for (const raw of evidenceInputs) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'evidenceClaims 每项必须是对象');
      const clientKey = requireString(input, 'clientKey', 1, 200);
      const objectKey = requireString(input, 'objectKey', 1, 200);
      const objectId = resolveObjectRef(objectKey);
      if (!objectId) throw new ToolError('invalid_request', `evidenceClaims.objectKey 无法解析: ${objectKey}`);
      const claimKey = requireString(input, 'claimKey', 1, 200);
      const sourceRefInput = asRecord(input.sourceRef);
      if (!sourceRefInput) throw new ToolError('invalid_request', 'evidenceClaims.sourceRef 必须是对象');
      const sourceId = requireString(sourceRefInput, 'sourceId', 1, 256);
      const resourceId = requireString(sourceRefInput, 'resourceId', 1, 400);
      const pack = await resourcesFor(sourceId, referencedBySource.get(sourceId) ?? new Set());
      const resource = pack.resources.find((candidate) => candidate.resourceId === resourceId);
      if (!resource) {
        // WP-G（图片证据摩擦）：图片资源缺失时给出精确判别——该源已登记
        // 哪些图片资源、未登记图片的真实状态（预飞识图不可用/未覆盖），
        // 以及 src 不属于本源图片的判别。不给不可达的工具建议：构建内
        // 任何角色工具面都不含 raw_read_image（识图描述只能由应用侧预飞
        // 生成）。门禁不变：没有描述/白板文字的图片仍不能充当证据
        //（实测 b_20261107061134：作者只能弃用图片证据且不知道原因）。
        let imageHint = '';
        if (resourceId.startsWith(`${sourceId}${IMAGE_RESOURCE_PREFIX}`)) {
          const src = resourceId.slice(sourceId.length + IMAGE_RESOURCE_PREFIX.length);
          const catalog = pack.imageStatusOf?.() ?? [];
          const registered = catalog.filter((image) => image.registered)
            .map((image) => `${sourceId}${IMAGE_RESOURCE_PREFIX}${image.src}`);
          const status = catalog.find((image) => image.src === src);
          if (status && !status.registered) {
            const why = status.state === 'unavailable'
              ? `该图片识图描述不可用（reason=${status.reason ?? 'unknown'}），本构建内不能作为 machine_description 证据；确需该图支撑请在交接记录说明，由应用侧修复识图后重新构建`
              : '该图片在本构建无识图描述（预飞未覆盖），未登记入资源表，不能作为证据；请引用已登记图片或改用文本证据';
            imageHint = `；${why}`;
          } else if (!status) {
            imageHint = `；src ${JSON.stringify(src)} 不属于该源的本地图片引用（该源图片：${catalog.map((image) => image.src).join('、') || '无'}）`;
          }
          if (registered.length > 0) {
            imageHint += `；该源已登记图片资源：${registered.join('、')}`;
          }
        }
        throw new ToolError('kb_evidence_unresolved',
          `证据资源不在本构建资源表: ${resourceId}（可用：${pack.resources.map((candidate) => candidate.resourceId).join(', ')}；资源表来自 raw_read 回执，工作簿=<objToken>#workbook:<名>、图片=<objToken>#image:<src>，未描述图片不登记${imageHint}）`);
      }
      let selector = parseSelector(input.selector);
      // D3：media_region 的 imageHash 由服务端按资源钉住——图片字节哈希对
      // 模型不可见，缺省即补齐并随声明冻结（显式提供时必须与资源一致，
      // resolveSelector 会拒绝不符值）。
      if (selector.kind === 'media_region' && !selector.imageHash && resource.kind === 'image') {
        selector = { ...selector, imageHash: resource.imageHash };
      }
      const role = input.role;
      if (role !== 'supports' && role !== 'contradicts' && role !== 'context') {
        throw new ToolError('invalid_request', `evidenceClaims.role 非法: ${String(role)}`);
      }
      const nature = input.nature;
      if (nature !== 'direct' && nature !== 'derived' && nature !== 'machine_description') {
        throw new ToolError('invalid_request', `evidenceClaims.nature 非法: ${String(nature)}`);
      }
      if (selector.kind === 'media_region' && nature !== 'machine_description') {
        throw new ToolError('kb_evidence_unresolved', '图片描述证据必须标 machine_description（A 案 §5.2）');
      }
      if (nature === 'machine_description' && selector.kind !== 'media_region') {
        throw new ToolError('kb_evidence_unresolved', 'machine_description 证据必须使用 media_region 和图片资源 ID；正文 text_span 不会包含 raw_read 临时插入的图片描述');
      }
      // WP-C（R5）：同 clientKey 重发（实测：作者重发服务端自动补齐的
      // ev_auto_* 键）——内容完全相同的重复声明去重容忍；内容不同才报错。
      const canonicalIdentity = canonicalPayloadHash(
        { objectId, claimKey, sourceId, resourceId, selector, role, nature }, []);
      const priorIdentity = submissionEvidenceIdentity.get(clientKey);
      if (priorIdentity !== undefined) {
        if (priorIdentity === canonicalIdentity) continue;
        throw new ToolError('invalid_request',
          `evidenceClaims.clientKey 重复且内容不同: ${clientKey}——同键声明的对象/断言/来源/selector/角色/性质须一致；只改已有证据范围请用 kb_edit_doc.evidenceSelectorUpdates，追加新证据请换新 clientKey 或省略由服务端生成`);
      }
      submissionEvidenceIdentity.set(clientKey, canonicalIdentity);
      let readReceiptId = optStr(input, 'readReceiptId');
      // WP-E（E1）：继承而来、本次未修改的旧证据（与既有记录的对象/断言/
      // 来源/selector/角色/性质逐字段一致）携带跨构建旧回执时，解除旧 id，
      // 走与新证据完全相同的校验链：内容一致性（quoteHash 对旧记录服务端
      // 重算比对）+ 覆盖回执自动选择/缺回执聚合报错。伪造回执的新证据
      // （找不到一致的既有记录）不进本分支，仍在 verifyEvidence 被拒。
      const priorEvidence = priorEvidenceByKey.get(clientKey) ?? null;
      const inheritedUnchanged = priorEvidence !== null
        && priorEvidence.objectId === objectId
        && priorEvidence.claimKey === claimKey
        && priorEvidence.sourceRef.sourceId === sourceId
        && priorEvidence.sourceRef.resourceId === resourceId
        && priorEvidence.role === role
        && priorEvidence.nature === nature
        && selectorIdentityKey(priorEvidence.selector) === selectorIdentityKey(selector);
      let inheritedResolution: SelectorResolution | SelectorResolutionFailure | null = null;
      if (inheritedUnchanged) {
        if (readReceiptId && !registeredReceiptIds.has(readReceiptId)) {
          readReceiptId = undefined; // 旧构建回执：重绑到本构建覆盖回执（下方统一选择）
        }
        // E1 红线：内容一致性先行——selector 在当前冻结来源上重新解引用，
        // quoteHash 与旧证据记录比对（始终由服务端重算，不接受自报）。
        // 内容已变的继承证据必须显式重读/更新，不允许静默平移。
        const earlyResolution = resolveSelector(resource, selector);
        if (!earlyResolution.ok) {
          throw new ToolError('kb_evidence_unresolved',
            `继承证据 ${priorEvidence.evidenceId}（clientKey ${clientKey}）在当前冻结来源上无法解引用：${earlyResolution.message}；请重读来源并用 kb_edit_doc.evidenceSelectorUpdates 更新该证据，或整篇重申`);
        }
        if (earlyResolution.quoteHash !== priorEvidence.quoteHash) {
          throw new ToolError('kb_evidence_unresolved',
            `继承证据 ${priorEvidence.evidenceId}（clientKey ${clientKey}）对应来源内容已变（quoteHash 不符）：证据记录 ${priorEvidence.quoteHash} ≠ 当前复核 ${earlyResolution.quoteHash}；该证据必须重读来源后更新范围（kb_edit_doc.evidenceSelectorUpdates）或整篇重申，不能静默继承`);
        }
        inheritedResolution = earlyResolution;
      }
      if (!readReceiptId && selector.kind === 'text_span') {
        readReceiptId = receipts.find((receipt) => receipt.resourceId === resourceId
          && receipt.lineStart <= selector.lineStart && receipt.lineEnd >= selector.lineEnd)?.readReceiptId;
      }
      if (!readReceiptId && selector.kind === 'csv_cells' && resource.kind === 'csv') {
        const { recordSpans } = parseCsvRecords(resource.content);
        const first = recordSpans[selector.recordStart - 1];
        const last = recordSpans[selector.recordEnd - 1];
        if (first && last) {
          const endLine = last.startLine + last.lineCount - 1;
          readReceiptId = receipts.find((receipt) => receipt.resourceId === resourceId
            && receipt.lineStart <= first.startLine && receipt.lineEnd >= endLine)?.readReceiptId;
        }
      }
      if ((selector.kind === 'text_span' || selector.kind === 'csv_cells') && !readReceiptId) {
        // WP-E（E1）：收集后循环尾一次性合并报出（继承证据与新证据同等待遇：
        // 补读本构建覆盖回执后重试即可重绑），不再首条即拒。
        missingReceiptScopes.push({
          evidenceId: draft.evidenceKeys[clientKey] ?? priorEvidence?.evidenceId ?? clientKey,
          clientKey, sourceId, resourceId, selector,
          inherited: inheritedUnchanged,
        });
        continue;
      }
      // 服务端重新解引用：selector 解析 → hash 对账 + 回执范围 + quoteHash 复核
      //（继承证据复用上方已比对过旧记录的一致性结果，避免重复解引用）
      const resolution = inheritedResolution ?? resolveSelector(resource, selector);
      if (!resolution.ok) throw new ToolError('kb_evidence_unresolved', resolution.message);
      if (selector.kind === 'csv_cells' && role !== 'context' && resolution.nonEmptyCellCount === 0) {
        // WP-C（R5 自动修复提示）：附上同 record 范围内实际非空的列，
        // 让作者一次重试即可改选；既有错误前缀保持不变（测试断言兼容）。
        const nonEmptyColumns = resource.kind === 'csv'
          ? csvNonEmptyColumnLabels(resource.content, selector.recordStart, selector.recordEnd) : [];
        throw new ToolError('kb_evidence_unresolved',
          `CSV 证据选中的单元格全为空：逻辑 record ${selector.recordStart}–${selector.recordEnd}，列 ${selector.columns.join(', ')}。raw_read 的 R 是物理行、C 是逻辑 record；请用 raw_csv_cells 核对真实单元格后重选。空白范围只能作为 context，不能直接支撑或反驳断言。该 record 范围实际非空列：${nonEmptyColumns.length ? nonEmptyColumns.join(', ') : '（没有任何非空单元格，整段为空）'}`);
      }
      const verification = verifyEvidence({
        evidence: {
          sourceRef: { sourceId, sourceSnapshotHash: pack.sourceSnapshotHash, resourceId, resourceHash: resource.resourceHash },
          selector,
          quoteHash: resolution.quoteHash,
          ...(readReceiptId ? { readReceiptId } : {}),
        },
        resources: pack.resources,
        receipts,
      });
      if (!verification.ok) {
        // WP-C（R5 自动修复提示）：回执范围类失败附上补读的精确参数。
        const hint = /超出回执范围|不在本构建回执登记/.test(verification.message)
          ? this.evidenceReadHint(state, sourceId, resourceId, selector) : '';
        throw new ToolError('kb_evidence_unresolved', verification.message + hint);
      }
      const evidenceId = draft.evidenceKeys[clientKey] ?? `kev_${crypto.randomBytes(8).toString('hex')}`;
      evidenceIdMap[clientKey] = evidenceId;
      submissionEvidenceKeys.set(clientKey, evidenceId);
      newEvidence.push({
        evidenceId,
        objectId,
        claimKey,
        sourceRef: { sourceId, sourceSnapshotHash: pack.sourceSnapshotHash, resourceId, resourceHash: resource.resourceHash },
        selector,
        quoteHash: resolution.quoteHash,
        role,
        nature,
        ...(readReceiptId ? { readReceiptId } : {}),
      });
    }
    if (missingReceiptScopes.length > 0) {
      throw this.missingReceiptScopesError(state, missingReceiptScopes);
    }
    // kb_write_doc 是整篇声明替换：被重申对象的证据以本次 evidenceClaims
    // 为准。旧证据即使来源快照未变，也可能指向旧正文的断言或错误坐标；
    // 未重报就必须移除。仅未触及的对象保留原证据。相同 clientKey 的新证据
    // 复用原 evidenceId，保持身份稳定。
    const newEvidenceIds = new Set(newEvidence.map((evidence) => evidence.evidenceId));
    draft.evidence = draft.evidence.filter((evidence) => !touchedIds.has(evidence.objectId)
      && !removedIds.has(evidence.objectId) && !newEvidenceIds.has(evidence.evidenceId));
    draft.evidence.push(...newEvidence);
    for (const [clientKey, evidenceId] of submissionEvidenceKeys) draft.evidenceKeys[clientKey] = evidenceId;
    for (const [clientKey, evidenceId] of Object.entries(draft.evidenceKeys)) {
      if (!draft.evidence.some((evidence) => evidence.evidenceId === evidenceId)) delete draft.evidenceKeys[clientKey];
    }
    // claim 证据绑定回填（evidenceIds 只入 reviewSubjectHash，不入 payloadHash）
    for (const object of newObjects) {
      for (const claim of object.claims) {
        claim.evidenceIds = draft.evidence
          .filter((evidence) => evidence.objectId === object.objectId && evidence.claimKey === claim.claimKey)
          .map((evidence) => evidence.evidenceId);
      }
    }

    // ---- 受控呈现（A 案 §3.2）：exact 目标必须已注册且已生成 ----
    const presentationInputs = args.presentations === undefined ? [] : requireArray(args, 'presentations');
    const newPresentations: Presentation[] = [];
    const revisionOfObject = (objectId: string): number | null => {
      const inNew = newObjects.find((object) => object.objectId === objectId);
      if (inNew) return inNew.revision;
      const inDraft = draft.objects.find((object) => object.objectId === objectId);
      if (inDraft) return inDraft.revision;
      if (planObjectIdSet.has(objectId)) return 0; // 计划预分配、尚未生成
      return null;
    };
    for (const raw of presentationInputs) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'presentations 每项必须是对象');
      const ownerKey = requireString(input, 'ownerKey', 1, 200);
      const ownerObjectId = resolveObjectRef(ownerKey);
      if (!ownerObjectId) throw new ToolError('invalid_request', `presentations.ownerKey 无法解析: ${ownerKey}`);
      const kind = requireString(input, 'kind', 1, 40);
      if (kind === 'canonical') {
        throw new ToolError('invalid_request', 'canonical 呈现由对象登记自动生成，不接受声明（defined_at 同理）');
      }
      if (kind !== 'link' && kind !== 'summary' && kind !== 'exact') {
        throw new ToolError('invalid_request', `呈现方式非法: ${kind}`);
      }
      const targetKey = requireString(input, 'targetKey', 1, 200);
      const targetObjectId = resolveObjectRef(targetKey);
      if (!targetObjectId || revisionOfObject(targetObjectId) === null) {
        throw new ToolError(kind === 'exact' ? 'kb_include_invalid' : 'kb_presentation_invalid',
          `${kind} 呈现目标未注册: ${targetKey}`);
      }
      if (kind === 'exact' && !touchedIds.has(targetObjectId) && !existingById.has(targetObjectId)) {
        // exact 片段必须直接来自已生成的 canonical 主定义（A 案 §3.2）；
        // 仅计划预分配的目标还无正文可展开
        throw new ToolError('kb_include_invalid', `exact 片段目标尚未生成（仅有计划预分配 ID）: ${targetKey}`);
      }
      const inSubmission = newObjects.find((object) => object.objectId === targetObjectId);
      let targetRevision: number | undefined;
      if (kind === 'summary' || kind === 'exact') {
        if (inSubmission) {
          targetRevision = inSubmission.revision; // server 权威修订，不接受自报
        } else if (typeof input.targetRevision === 'number' && Number.isInteger(input.targetRevision) && input.targetRevision >= 0) {
          targetRevision = input.targetRevision;
        } else {
          throw new ToolError('kb_presentation_invalid', `${kind} 呈现引用外部对象必须携带 targetRevision（绑定目标修订）`);
        }
      }
      let bodyRange: BodyRange | undefined;
      if (asRecord(input.bodyRange)) {
        bodyRange = parseBodyRange(input.bodyRange);
        if (bodyRange.startLine < 1 || bodyRange.endLine > markdownLines.length) {
          throw new ToolError('invalid_request', `presentations.bodyRange 超出正文范围`);
        }
      }
      if (kind === 'summary' && !bodyRange) {
        throw new ToolError('kb_presentation_invalid', 'summary 呈现必须登记自己的正文范围（A 案 §3.2）');
      }
      const summaryBasis = optStr(input, 'summaryBasis');
      const fragmentKey = optStr(input, 'fragmentKey');
      if (kind === 'exact' && !fragmentKey) {
        throw new ToolError('kb_include_invalid', `exact 片段引用缺 fragmentKey: ${ownerKey}`);
      }
      newPresentations.push({
        presentationId: `kp_${crypto.randomBytes(8).toString('hex')}`,
        ownerObjectId,
        kind,
        ...(bodyRange ? { bodyRange } : {}),
        targetObjectId,
        ...(targetRevision !== undefined ? { targetRevision } : {}),
        ...(summaryBasis ? { summaryBasis } : {}),
        ...(kind === 'exact' && fragmentKey ? { fragmentKey } : {}),
      });
    }
    draft.presentations = draft.presentations.filter(
      (presentation) => !touchedIds.has(presentation.ownerObjectId) && !removedIds.has(presentation.ownerObjectId));
    draft.presentations.push(...newPresentations);

    // ---- 关系（A 案 §6.1 八词表；无 related_to 逃生词）----
    const relationInputs = args.relations === undefined ? [] : requireArray(args, 'relations');
    const newRelations: KnowledgeRelation[] = [];
    const resolveEvidenceRef = (key: string): string | null => {
      const mapped = submissionEvidenceKeys.get(key) ?? draft.evidenceKeys[key];
      if (mapped) return mapped;
      if (key.startsWith('kev_') && draft.evidence.some((evidence) => evidence.evidenceId === key)) return key;
      return null;
    };
    for (const raw of relationInputs) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'relations 每项必须是对象');
      const fromKey = requireString(input, 'fromKey', 1, 200);
      const toKey = requireString(input, 'toKey', 1, 200);
      const type = requireString(input, 'type', 1, 40);
      if (type === 'defined_at') {
        throw new ToolError('kb_relation_invalid', 'defined_at 由对象登记自动生成，不接受声明');
      }
      if (!KNOWLEDGE_RELATION_TYPES.has(type as KnowledgeRelationType)) {
        throw new ToolError('kb_relation_invalid', `非法关系词: ${type}（A 案 §6.1 八词表；无 related_to）`);
      }
      const fromObjectId = resolveObjectRef(fromKey);
      const toObjectId = resolveObjectRef(toKey);
      if (!fromObjectId || !toObjectId) {
        throw new ToolError('kb_relation_invalid', `关系端点未注册: ${fromKey} → ${toKey}`);
      }
      const scopeKey = typeof input.scopeKey === 'string' && input.scopeKey.trim() ? input.scopeKey : '';
      if (!scopeKey) {
        throw new ToolError('kb_scope_unresolved', `关系 ${fromKey}→${toKey} 缺 scopeKey`);
      }
      if ((type === 'part_of' || type === 'supersedes') && fromObjectId === toObjectId) {
        throw new ToolError('kb_relation_invalid', `${type} 禁止自环: ${fromKey}`);
      }
      if (type === 'conflicts_with' && !(fromObjectId < toObjectId)) {
        throw new ToolError('kb_relation_invalid',
          `conflicts_with 必须按 ID 排序单份存储（from < to）: ${fromKey}(${fromObjectId}) → ${toKey}(${toObjectId})`);
      }
      const decisionRef = optStr(input, 'decisionRef');
      if (type === 'supersedes' && !decisionRef) {
        throw new ToolError('kb_relation_invalid', 'supersedes 必须绑定人工业务决定（decisionRef）；来源日期不构成决定');
      }
      const evidenceKeys = optStrArray(input, 'evidenceKeys') ?? [];
      const evidenceIds: string[] = [];
      for (const key of evidenceKeys) {
        const evidenceId = resolveEvidenceRef(key);
        if (!evidenceId) throw new ToolError('kb_relation_invalid', `关系依据证据未注册: ${key}`);
        evidenceIds.push(evidenceId);
      }
      const validFrom = optStr(input, 'validFrom');
      const validUntil = optStr(input, 'validUntil');
      newRelations.push({
        edgeId: `ke_${crypto.randomBytes(8).toString('hex')}`,
        fromObjectId,
        toObjectId,
        type: type as KnowledgeRelationType,
        scopeKey,
        evidenceIds,
        ...(decisionRef ? { decisionRef } : {}),
        ...(validFrom ? { validFrom } : {}),
        ...(validUntil ? { validUntil } : {}),
      });
    }
    draft.relations = draft.relations.filter(
      (relation) => !touchedIds.has(relation.fromObjectId) && !removedIds.has(relation.fromObjectId));
    draft.relations.push(...newRelations);

    // ---- 覆盖清单（A 案 §5.5）：同 itemId 覆盖旧项 ----
    const coverageInputs = args.coverageUpdates === undefined ? [] : requireArray(args, 'coverageUpdates');
    const newCoverage: CoverageItem[] = [];
    const seenItemIds = new Set<string>();
    for (const raw of coverageInputs) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'coverageUpdates 每项必须是对象');
      const itemId = requireString(input, 'itemId', 1, 200);
      if (seenItemIds.has(itemId)) throw new ToolError('invalid_request', `coverageUpdates.itemId 重复: ${itemId}`);
      seenItemIds.add(itemId);
      const sourceId = requireString(input, 'sourceId', 1, 256);
      const pack = await resourcesFor(sourceId, referencedBySource.get(sourceId) ?? new Set());
      const category = requireString(input, 'category', 1, 200);
      const disposition = input.disposition;
      if (disposition !== 'mapped' && disposition !== 'excluded_template' && disposition !== 'excluded_nonknowledge' && disposition !== 'unresolved') {
        throw new ToolError('kb_coverage_invalid', `覆盖项 disposition 非法: ${String(disposition)}`);
      }
      const importance = input.importance === 'important' ? 'important' as const
        : input.importance === 'normal' ? 'normal' as const : undefined;
      const targetKeys = optStrArray(input, 'targetKeys') ?? [];
      const reason = optStr(input, 'reason');
      const targetObjectIds: string[] = [];
      if (disposition === 'mapped') {
        if (targetKeys.length === 0) {
          throw new ToolError('kb_coverage_invalid', `mapped 覆盖项必须给目标对象: ${itemId}`);
        }
        for (const key of targetKeys) {
          const objectId = resolveObjectRef(key);
          if (!objectId) throw new ToolError('kb_coverage_invalid', `mapped 目标对象未注册: ${key}`);
          targetObjectIds.push(objectId);
        }
      }
      if ((disposition === 'excluded_template' || disposition === 'excluded_nonknowledge') && !reason) {
        throw new ToolError('kb_coverage_invalid', `排除必须给理由: ${itemId}（不能把漏掉的规则统一标成模板）`);
      }
      if (state.gatePolicy?.strict !== false && disposition === 'excluded_nonknowledge' && reason && coverageReasonImpliesKnowledgeTransfer(reason)) {
        throw new ToolError('kb_coverage_invalid', `覆盖项 ${itemId} 仍属知识且由其他文档承接；请映射到承接对象，不要标成 excluded_nonknowledge`, 409);
      }
      const mainResource = pack.resources[0]!;
      newCoverage.push({
        itemId,
        sourceRef: {
          sourceId,
          sourceSnapshotHash: pack.sourceSnapshotHash,
          resourceId: mainResource.resourceId,
          resourceHash: mainResource.resourceHash,
        },
        category,
        ...(importance ? { importance } : {}),
        disposition,
        targetObjectIds,
        ...(reason ? { reason } : {}),
      });
    }
    const newItemIds = new Set(newCoverage.map((item) => item.itemId));
    // P1.1a（W3）：来源已不在构建快照内、且不在本篇有效来源中的旧覆盖项随来源失效丢弃
    draft.coverage = draft.coverage.filter((item) => !newItemIds.has(item.itemId)
      && (effectiveSources.includes(item.sourceRef.sourceId) || state.snapshot.has(item.sourceRef.sourceId)));
    draft.coverage.push(...newCoverage);
    // Source reconstruction appends CSV attachments after the Markdown body.
    // The model must not guess whether a blank tab is an unread design gap.
    reconcileBlankCsvCoverage(draft.coverage, state.snapshot, state.knowledgeBaseRoot);

    // ---- 审查主体哈希：受影响对象的绑定面变化使旧审查失效（A 案 §2.3）----
    for (const object of newObjects) {
      const evidence = draft.evidence.filter((item) => item.objectId === object.objectId);
      const relations = draft.relations.filter(
        (relation) => relation.fromObjectId === object.objectId || relation.toObjectId === object.objectId);
      const inboundPresentations = draft.presentations.filter(
        (presentation) => presentation.targetObjectId === object.objectId);
      const decisionRefs = [...new Set(
        relations.filter((relation) => relation.decisionRef).map((relation) => relation.decisionRef!))];
      object.reviewSubjectHash = computeReviewSubjectHash({
        payloadHash: object.payloadHash,
        evidence,
        relations,
        inboundPresentations,
        decisionRefs,
      });
      // diting F06：按实际载荷失效审查——载荷与审查主体均未变的重申
      // （含纯搬家）继承既有有效审查，不因本轮改写被迫重回 pending。
      const prior = existingById.get(object.objectId);
      if (prior && prior.reviewStatus === 'passed'
        && prior.payloadHash === object.payloadHash
        && prior.reviewSubjectHash === object.reviewSubjectHash) {
        object.reviewStatus = 'passed';
        object.reviewActorKind = prior.reviewActorKind;
        object.reviewerId = prior.reviewerId;
        object.reviewedAt = prior.reviewedAt;
      }
    }
    return { draft, objectIdMap, evidenceIdMap, draftRevision, authImpact: { familyKeys: [...impactFamilyKeys], crossPathMigrations: impactCrossPath }, baselineSignature };
  }

  /**
   * diting F03（A 案 §4.2/§7.4）：流水审查通过时回写对象级机器审查凭据。
   * 把审查范围（报告覆盖的文档）内对象的 reviewStatus 置 passed：
   * reviewActorKind='machine'，reviewerId 绑定报告 ID，reviewSubjectHash
   * 为声明期按当时对象载荷计算并随草稿留存的值（重申时已按实际载荷
   * 失效/继承）。文档级报告不自动冒充人审（reviewActorKind 恒 machine）。
   * scopePaths=null 表示全库范围（最终复核）。返回本次标记的对象数。
   *
   * diting S-F01：本方法修改共享声明/审查凭据，与 kb_write_doc 声明段
   * 共用同一构建级互斥队列（异步化排队）——否则它会落在并发 kb_write_doc
   * 的「读旧副本→await→整包保存」窗口内被覆盖丢失。
   */
  async markObjectsMachineReviewed(state: BuildRunState, scopePaths: string[] | null, reportId: string): Promise<number> {
    return this.withKnowledgeDeclarationLock(state, () =>
      this.markObjectsMachineReviewedLocked(state, scopePaths, reportId));
  }

  /** markObjectsMachineReviewed 的无锁内核（调用方必须已持声明锁）。 */
  private markObjectsMachineReviewedLocked(state: BuildRunState, scopePaths: string[] | null, reportId: string): number {
    const draft = this.loadKnowledgeDraft(state);
    const scope = scopePaths ? new Set(scopePaths) : null;
    const reviewedAt = new Date().toISOString();
    let marked = 0;
    for (const object of draft.objects) {
      if (object.tombstone || !object.canonical) continue;
      if (scope && !scope.has(object.canonical.path)) continue;
      if (object.reviewStatus === 'passed' && object.reviewerId === reportId) continue; // 幂等
      object.reviewStatus = 'passed';
      object.reviewActorKind = 'machine';
      object.reviewerId = reportId;
      object.reviewedAt = reviewedAt;
      marked += 1;
    }
    if (marked > 0) this.saveKnowledgeDraft(state, draft);
    return marked;
  }

  /**
   * v2 F08：权威回执驱动的对象凭据回写——同一声明锁临界区内重算当前
   * 依赖并与审查提交时值精确核验（正文候选哈希 + 声明语义哈希 + 来源
   * 快照 + 冻结规则）；全部匹配才回写。任何漂移返回 deferredReason，
   * 不标记（对象保持 pending；发布侧 collectAuthorityValidatedReports
   * 以同一组依赖拦截，双保险）。禁止无条件 mark passed。
   */
  private async markObjectsReviewedForAuthorityReceipt(
    context: InternalRunContext,
    expected: ReviewDependencyValues & { draftHash: string; scopePaths: string[]; sourceRefs: string[] },
    reportId: string,
    meta?: ToolRequestMeta,
  ): Promise<{ marked: number; deferredReason: string | null }> {
    const state = requireBuildState(context);
    return this.withKnowledgeDeclarationLock(state, () => {
      // 审查凭据也是受控知识写入：重检ctx、actor、代次及发布窗口。
      this.assertRunLeaseActive(context);
      this.assertV2Access(context, 'kb_submit_review', meta);
      const entriesNow = this.stagingDraftEntries(state, { fresh: true }).filter((entry) => expected.scopePaths.includes(entry.path));
      if (computeCandidateHash({ documents: entriesNow }) !== expected.draftHash) {
        return { marked: 0, deferredReason: 'draft_changed_since_review' };
      }
      const current = resolveCurrentReviewDependencies({
        stagingRoot: state.stagingRoot,
        snapshot: state.snapshot,
        workflowRulesHash: state.v2WorkflowRulesHash ?? null,
      });
      if (scopedReviewDeclarationHash(state.stagingRoot, expected.scopePaths, expected.sourceRefs) !== expected.declarationHash) {
        return { marked: 0, deferredReason: 'knowledge_declaration_changed_since_review' };
      }
      if (current.sourceSnapshotHash !== expected.sourceSnapshotHash) {
        return { marked: 0, deferredReason: 'source_snapshot_changed_since_review' };
      }
      if (current.workflowRulesHash === null || expected.workflowRulesHash === null
        || current.workflowRulesHash !== expected.workflowRulesHash) {
        // F08 补强：v2 权威规则哈希缺失即 fail-closed（缺证明不回写）
        return { marked: 0, deferredReason: 'workflow_rules_changed_since_review' };
      }
      const marked = this.markObjectsMachineReviewedLocked(state, expected.scopePaths, reportId);
      return { marked, deferredReason: null };
    });
  }


  /** T3（A 案 §7.2）：提交组织计划——结构校验 + ID 预分配 + planRevision 递增；
   * 非法项逐条拒绝（rejected），深度调度校验由 T2b 接手。 */
  private toolKbSubmitPlan(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    const worker = context.options.worker;
    if (worker && worker.phase !== 'plan' && worker.phase !== 'final') {
      throw new ToolError('kb_plan_phase_forbidden', `kb_submit_plan 仅规划轮/收尾轮可用（当前 phase=${worker.phase}）`, 403);
    }
    const plan = this.loadOrganizationPlan(state, context.buildId ?? 'unknown');
    const rejected: Array<{ item: string; reason: string }> = [];

    // ---- 文档分组：路径合规 + 唯一；docId 预分配且路径稳定沿用 ----
    const docInputs = requireArray(args, 'docs');
    if (docInputs.length > 200) throw new ToolError('invalid_request', 'docs 至多 200 项');
    const docsByPath = new Map(plan.docs.map((doc) => [doc.path, doc] as const));
    const docIdMap: Record<string, string> = {};
    const seenPaths = new Set<string>();
    for (const raw of docInputs) {
      const input = asRecord(raw);
      const docPath = typeof input?.path === 'string' ? input.path : '';
      const label = docPath || '(docs)';
      const title = typeof input?.title === 'string' && input.title ? input.title : '';
      if (!input || !docPath || !title) {
        rejected.push({ item: label, reason: '缺 path 或 title' });
        continue;
      }
      if (seenPaths.has(docPath)) {
        rejected.push({ item: docPath, reason: '计划文档 path 重复' });
        continue;
      }
      seenPaths.add(docPath);
      try {
        validateStdDocPath(docPath);
      } catch (error) {
        rejected.push({ item: docPath, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const summary = typeof input.summary === 'string' && input.summary ? input.summary : undefined;
      const docId = docsByPath.get(docPath)?.docId ?? `kd_${crypto.randomBytes(6).toString('hex')}`;
      docIdMap[docPath] = docId;
      docsByPath.set(docPath, { path: docPath, title, ...(summary ? { summary } : {}), docId });
    }

    // ---- 对象候选：类型枚举、范围键必填、family 三元组唯一、主位置在计划内 ----
    const candidateInputs = args.objectCandidates === undefined ? [] : requireArray(args, 'objectCandidates');
    const objectsByClientKey = new Map(plan.objects.map((object) => [object.clientKey, object] as const));
    const objectIdMap: Record<string, string> = {};
    const accepted: OrganizationPlanFile['objects'] = [];
    const familySeen = new Set<string>();
    for (const object of plan.objects) {
      familySeen.add(`${object.familyKey}\u0000${object.variantKey}\u0000${object.scopeKey}`);
    }
    for (const raw of candidateInputs) {
      const input = asRecord(raw);
      if (!input) { rejected.push({ item: '(objectCandidates)', reason: '每项必须是对象' }); continue; }
      const clientKey = typeof input.clientKey === 'string' && input.clientKey ? input.clientKey : '';
      const label = clientKey || '(objectCandidates)';
      const type = typeof input.type === 'string' ? input.type : '';
      const title = typeof input.title === 'string' && input.title ? input.title : '';
      const familyKey = typeof input.familyKey === 'string' && input.familyKey ? input.familyKey : '';
      const variantKey = typeof input.variantKey === 'string' && input.variantKey ? input.variantKey : '';
      const scopeKey = typeof input.scopeKey === 'string' && input.scopeKey.trim() ? input.scopeKey : '';
      const scopeText = typeof input.scopeText === 'string' && input.scopeText ? input.scopeText : '';
      const canonicalPath = typeof input.canonicalPath === 'string' && input.canonicalPath ? input.canonicalPath : '';
      if (!clientKey || !title || !familyKey || !variantKey || !scopeText || !canonicalPath) {
        rejected.push({ item: label, reason: '缺 clientKey/title/familyKey/variantKey/scopeText/canonicalPath' });
        continue;
      }
      if (!scopeKey) {
        rejected.push({ item: label, reason: '缺 scopeKey（每对象必填）' });
        continue;
      }
      if (!KNOWLEDGE_OBJECT_TYPES.has(type as KnowledgeObjectType)) {
        rejected.push({ item: label, reason: `对象类型非法: ${type}` });
        continue;
      }
      if (!docsByPath.has(canonicalPath)) {
        rejected.push({ item: label, reason: `主位置不在计划文档内: ${canonicalPath}` });
        continue;
      }
      const triple = `${familyKey}\u0000${variantKey}\u0000${scopeKey}`;
      const priorObject = objectsByClientKey.get(clientKey);
      if (!priorObject) {
        if (familySeen.has(triple)) {
          rejected.push({ item: label, reason: `同 familyKey+variantKey+scopeKey 重复: ${familyKey}/${variantKey}/${scopeKey}` });
          continue;
        }
        familySeen.add(triple);
      } else {
        const priorTriple = `${priorObject.familyKey}\u0000${priorObject.variantKey}\u0000${priorObject.scopeKey}`;
        if (priorTriple !== triple) {
          if (familySeen.has(triple)) {
            rejected.push({ item: label, reason: `同 familyKey+variantKey+scopeKey 重复: ${familyKey}/${variantKey}/${scopeKey}` });
            continue;
          }
          familySeen.delete(priorTriple);
          familySeen.add(triple);
        }
      }
      const objectId = priorObject?.objectId ?? `ko_${crypto.randomUUID()}`;
      const entry = {
        clientKey, objectId, type, title, familyKey, variantKey, scopeKey, scopeText, canonicalPath,
      };
      accepted.push(entry);
      objectIdMap[clientKey] = objectId;
      objectsByClientKey.set(clientKey, entry);
    }

    // ---- 依赖：端点可解析、无自依赖、不成环（增量 DFS）----
    const planObjectIds = new Set<string>([
      ...plan.objects.map((object) => object.objectId),
      ...accepted.map((object) => object.objectId),
    ]);
    const resolvePlanRef = (key: string): string | null => {
      const object = objectsByClientKey.get(key);
      if (object) return object.objectId;
      if (key.startsWith('ko_') && planObjectIds.has(key)) return key;
      return null;
    };
    const dependencyInputs = args.dependencies === undefined ? [] : requireArray(args, 'dependencies');
    const acceptedDependencies: OrganizationPlanFile['dependencies'] = [];
    const depEdges: Array<[string, string]> = [];
    for (const raw of dependencyInputs) {
      const input = asRecord(raw);
      const label = typeof input?.fromKey === 'string' ? `${input.fromKey}→${String(input?.toKey ?? '')}` : '(dependencies)';
      const fromKey = typeof input?.fromKey === 'string' && input.fromKey ? input.fromKey : '';
      const toKey = typeof input?.toKey === 'string' && input.toKey ? input.toKey : '';
      if (!fromKey || !toKey) {
        rejected.push({ item: label, reason: '缺 fromKey/toKey' });
        continue;
      }
      const fromObjectId = resolvePlanRef(fromKey);
      const toObjectId = resolvePlanRef(toKey);
      if (!fromObjectId || !toObjectId) {
        rejected.push({ item: label, reason: '依赖端点未在计划对象内' });
        continue;
      }
      if (fromObjectId === toObjectId) {
        rejected.push({ item: label, reason: '自依赖' });
        continue;
      }
      const candidateEdges: Array<[string, string]> = [...depEdges, [fromObjectId, toObjectId]];
      const nodes = [...new Set(candidateEdges.flat())];
      if (hasDirectedCycle(nodes, candidateEdges)) {
        rejected.push({ item: label, reason: '依赖成环' });
        continue;
      }
      depEdges.push([fromObjectId, toObjectId]);
      const reason = typeof input?.reason === 'string' && input.reason ? input.reason : undefined;
      acceptedDependencies.push({ fromObjectId, toObjectId, ...(reason ? { reason } : {}) });
    }

    // ---- 迁移：kind 语义、后继可解析、映射无环（A 案 §2.4）----
    const migrationInputs = args.migrations === undefined ? [] : requireArray(args, 'migrations');
    const acceptedMigrations: OrganizationPlanFile['migrations'] = [];
    const migrationEdges: Array<[string, string]> = [];
    for (const raw of migrationInputs) {
      const input = asRecord(raw);
      const label = typeof input?.objectKey === 'string' ? input.objectKey : '(migrations)';
      const objectKey = typeof input?.objectKey === 'string' && input.objectKey ? input.objectKey : '';
      const kind = input?.kind;
      const reason = typeof input?.reason === 'string' && input.reason ? input.reason : '';
      const successorKeys = Array.isArray(input?.successorKeys)
        ? (input.successorKeys as unknown[]).filter((key): key is string => typeof key === 'string')
        : [];
      if (!objectKey || (kind !== 'merge' && kind !== 'split' && kind !== 'remove') || !reason) {
        rejected.push({ item: label, reason: '缺 objectKey/reason 或 kind 非法（merge|split|remove）' });
        continue;
      }
      const objectId = resolvePlanRef(objectKey);
      if (!objectId) {
        rejected.push({ item: label, reason: '迁移对象未在计划内' });
        continue;
      }
      if (kind === 'remove' && successorKeys.length > 0) {
        rejected.push({ item: label, reason: 'remove 迁移不应有后继' });
        continue;
      }
      if (kind === 'merge' && successorKeys.length !== 1) {
        rejected.push({ item: label, reason: 'merge 迁移必须有且仅有一个存续后继' });
        continue;
      }
      if (kind === 'split' && successorKeys.length < 2) {
        rejected.push({ item: label, reason: 'split 迁移至少两个后继' });
        continue;
      }
      const successorObjectIds: string[] = [];
      let successorsOk = true;
      for (const key of successorKeys) {
        const successor = resolvePlanRef(key);
        if (!successor || successor === objectId) { successorsOk = false; break; }
        successorObjectIds.push(successor);
      }
      if (!successorsOk) {
        rejected.push({ item: label, reason: '迁移后继未在计划内或指向自身' });
        continue;
      }
      const candidateEdges: Array<[string, string]> = [
        ...migrationEdges,
        ...successorObjectIds.map((successor) => [objectId, successor] as [string, string]),
      ];
      if (hasDirectedCycle([...new Set(candidateEdges.flat())], candidateEdges)) {
        rejected.push({ item: label, reason: '迁移映射成环' });
        continue;
      }
      migrationEdges.push(...successorObjectIds.map((successor) => [objectId, successor] as [string, string]));
      acceptedMigrations.push({ objectId, kind, successorObjectIds, reason });
    }

    // ---- 落盘：docs/objects 按键合并（未重报旧项保留），依赖/迁移整批替换 ----
    // diting F06：基线迁移登记（seedBaselineKnowledge 预置）随计划提交保留
    // ——仅同 objectId 的新迁移替换旧项，避免累积映射丢失；合并后仍验无环。
    const priorMigrations = plan.migrations.filter((migration) =>
      !acceptedMigrations.some((accepted) => accepted.objectId === migration.objectId));
    const mergedMigrations = [...acceptedMigrations, ...priorMigrations];
    if (mergedMigrations.length > 0) {
      const mergedEdges: Array<[string, string]> = [];
      for (const migration of mergedMigrations) {
        for (const successor of migration.successorObjectIds) mergedEdges.push([migration.objectId, successor]);
      }
      if (hasDirectedCycle([...new Set(mergedEdges.flat())], mergedEdges)) {
        throw new ToolError('kb_relation_invalid', `迁移映射与基线登记合并后成环，拒绝本批迁移`);
      }
    }
    plan.docs = [...docsByPath.values()];
    plan.objects = [...objectsByClientKey.values()];
    plan.dependencies = acceptedDependencies;
    plan.migrations = mergedMigrations;
    plan.planRevision += 1;
    plan.updatedAt = new Date().toISOString();
    this.saveOrganizationPlan(state, plan);
    return {
      content: [{
        type: 'text',
        text: `已接受组织计划 ${plan.planId}（planRevision=${plan.planRevision}；文档 ${plan.docs.length}、对象 ${plan.objects.length}、拒绝 ${rejected.length} 项）`,
      }],
      details: { planId: plan.planId, planRevision: plan.planRevision, docIdMap, objectIdMap, rejected },
    };
  }

  /** T3（A 案 §7.2）：只读返回冻结计划与本单元负责对象（分页）。 */
  private toolKbGetPlan(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    const plan = this.loadOrganizationPlan(state, context.buildId ?? 'unknown');
    const limit = optionalInt(args, 'limit', 50, 1, 200);
    const cursor = typeof args.cursor === 'string' && args.cursor ? args.cursor : null;
    const workerUnitId = context.options.worker?.phase === 'unit' ? context.options.worker.unitId : null;
    const ownedPaths = workerUnitId && state.claims ? new Set(state.claims.ownedBy(workerUnitId)) : null;
    const sorted = [...plan.objects].sort((a, b) => (a.clientKey < b.clientKey ? -1 : a.clientKey > b.clientKey ? 1 : 0));
    let startIndex = 0;
    if (cursor) {
      // nextCursor = 下一页首项；游标指向的项即下一页开始（含）
      const index = sorted.findIndex((object) => object.clientKey === cursor);
      if (index < 0) throw new ToolError('invalid_request', `游标无效: ${cursor}`);
      startIndex = index;
    }
    const page = sorted.slice(startIndex, startIndex + limit);
    const nextCursor = startIndex + limit < sorted.length ? sorted[startIndex + limit]!.clientKey : null;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          planId: plan.planId,
          planRevision: plan.planRevision,
          docs: plan.docs,
          dependencies: plan.dependencies,
          migrations: plan.migrations,
          objects: page.map((object) => ({
            ...object,
            ...(ownedPaths ? { owned: ownedPaths.has(object.canonicalPath) } : {}),
          })),
          nextCursor,
        }, null, 2),
      }],
      details: { planId: plan.planId, planRevision: plan.planRevision, objects: page.length, totalObjects: sorted.length },
    };
  }

  /**
   * T3（A 案 §7.1/§7.2）：审查报告提交。报告绑定提交时全部 staging 草稿的
   * 内容哈希（computeCandidateHash 同形：path+contentHash 按路径排序）；草稿
   * 改后旧报告 hash 不匹配（发布门禁比对）。审查者无草稿写入口；
   * revisionResponse/closureBasis 属修订流程字段，提交时一律不读不存。
   */
  private async toolKbSubmitReview(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): Promise<ToolResult> {
    args = withAutoOperationId(args);
    const state = requireBuildState(context);
    const worker = context.options.worker;
    if (worker && worker.phase !== 'review') {
      throw new ToolError('kb_review_phase_forbidden',
        `kb_submit_review 仅审查轮可用（当前 phase=${worker.phase}）；撰写者不能自审`, 403);
    }
    // v2（设计 v2 §4.3）：审查角色 + 幂等；独立性在草稿清单就绪后校验
    const v2 = context.options.orchestration ?? null;
    let v2Info: { v2: OrchestrationV2Options; actor: NonNullable<ReturnType<BuildActorStore["lookupActor"]>>; operationId: string; payloadHash: string } | null = null;
    if (v2 && v2.credential === 'child') {
      const { actor } = this.requireV2Actor(context, meta);
      if (!v2.actorStore.roleToolset(actor.role)?.isReviewer) {
        throw new ToolError('kb_review_role_forbidden', `角色 ${actor.role} 不是审查角色；撰写者不能自审（v2 §4.3）`, 403);
      }
      const operationId = requireString(args, 'operationId', 1, 200);
      const payloadHash = canonicalPayloadHash(args, ['operationId']);
      const replay = this.v2Replay(v2, actor.nativeTaskId, operationId, payloadHash);
      if (replay) return replay;
      v2Info = { v2, actor, operationId, payloadHash };
    }
    const unitId = args.unitId !== undefined
      ? requireString(args, 'unitId', 1, 64)
      : v2Info?.actor?.actorId ?? worker?.unitId ?? 'all';
    if (!/^[A-Za-z0-9_-]+$/.test(unitId)) {
      throw new ToolError('invalid_request', 'unitId 只能包含字母、数字、下划线与连字符');
    }
    const coverageInput = asRecord(args.coverage);
    if (!coverageInput) throw new ToolError('invalid_request', 'coverage 必须是对象');
    const sourceRefs = optStrArray(coverageInput, 'sourceRefs') ?? [];
    const allEntries = this.stagingDraftEntries(state, { fresh: true });
    // A source may produce many independently publishable documents. Bind a
    // review to the exact document paths when supplied; derive all documents
    // from sourceRefs only for older callers. The server still computes every
    // content/declaration hash and checks the declared source set.
    const requestedPaths = coverageInput.docPaths === undefined ? null : optStrArray(coverageInput, 'docPaths');
    if (v2Info && coverageInput.docPaths !== undefined && (!requestedPaths || requestedPaths.length === 0)) {
      throw new ToolError('kb_review_scope_missing', 'coverage.docPaths 必须列出至少一篇待审草稿', 400);
    }
    const sourceSet = new Set(sourceRefs);
    const available = new Map(allEntries.map((entry) => [entry.path, entry]));
    if (v2Info && requestedPaths && (new Set(requestedPaths).size !== requestedPaths.length
      || requestedPaths.some((docPath) => !available.has(docPath)))) {
      throw new ToolError('kb_review_scope_missing', 'coverage.docPaths 含重复或不存在的草稿路径', 400);
    }
    const scopePaths = v2Info ? (requestedPaths ?? allEntries.filter((entry) => {
      const content = fs.readFileSync(path.join(state.stagingRoot, 'docs', entry.path), 'utf8');
      const header = parseStdHeader(content);
      return header?.sources.some((source) => sourceSet.has(source)) ?? false;
    }).map((entry) => entry.path)) : [];
    if (v2Info && (sourceRefs.length === 0 || scopePaths.length === 0)) {
      throw new ToolError('kb_review_scope_missing', '审查范围必须包含实际草稿引用的来源；请在 coverage.sourceRefs 填写所审来源', 400);
    }
    if (v2Info && requestedPaths) {
      const actualSources = new Set<string>();
      for (const docPath of scopePaths) {
        const content = fs.readFileSync(path.join(state.stagingRoot, 'docs', docPath), 'utf8');
        const header = parseStdHeader(content);
        if (!header?.sources.length) throw new ToolError('kb_review_scope_missing', `草稿缺少来源声明：${docPath}`, 400);
        header.sources.forEach((source) => actualSources.add(source));
      }
      if (actualSources.size !== sourceSet.size || [...actualSources].some((source) => !sourceSet.has(source))) {
        throw new ToolError('kb_review_scope_missing', 'coverage.sourceRefs 必须恰好包含 coverage.docPaths 中草稿声明的全部来源', 400);
      }
    }
    const entries = v2Info ? allEntries.filter((entry) => scopePaths.includes(entry.path)) : allEntries;
    const draftHash = computeCandidateHash({ documents: entries });
    // v2 F08：审查依赖绑定——对象/证据声明 + 来源快照 + 冻结 workflow 规则
    //（正文经 doc:* 逐路径与 draftHash 双重绑定）；发布侧同一权威核验。
    const reviewDeps = v2Info
      ? resolveCurrentReviewDependencies({
        stagingRoot: state.stagingRoot,
        snapshot: state.snapshot,
        workflowRulesHash: state.v2WorkflowRulesHash ?? null,
      })
      : null;
    if (reviewDeps && v2Info) {
      reviewDeps.declarationHash = scopedReviewDeclarationHash(state.stagingRoot, scopePaths, sourceRefs)
        ?? reviewDeps.declarationHash;
    }
    // v2（§4.3）：审查者既不是作者，也不在作者的续接链上
    if (v2Info) {
      try {
        v2Info.v2.actorStore.assertReviewerIndependent(v2Info.actor!.nativeTaskId, scopePaths);
      } catch (error) {
        throw wrapActorError(error);
      }
    }
    const checkedDimensions = optStrArray(args, 'checkedDimensions') ?? [];
    const issueInputs = requireArray(args, 'issues');
    if (issueInputs.length > 500) throw new ToolError('invalid_request', 'issues 至多 500 项');
    const issues: ReviewIssue[] = [];
    for (const [index, raw] of issueInputs.entries()) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'issues 每项必须是对象');
      const draftLocation = requireString(input, 'draftLocation', 1, 600);
      const sourceLocation = optStr(input, 'sourceLocation');
      const description = requireString(input, 'description', 1, 4000);
      const severity = input.severity;
      if (severity !== 'blocking' && severity !== 'suggestion') {
        throw new ToolError('invalid_request', `severity 必须是 blocking|suggestion（严重度由审查规范定，不能自行降级）: ${String(severity)}`);
      }
      // blocking 必须带源位置：不能只给总分（A 案 §7.1 / B 案 §5）
      if (severity === 'blocking' && !sourceLocation) {
        throw new ToolError('invalid_request', 'blocking 问题必须带源位置（源标题+A1 区间/行区间）');
      }
      issues.push({
        issueId: `kri_${index + 1}_${crypto.randomBytes(4).toString('hex')}`,
        draftLocation,
        ...(sourceLocation ? { sourceLocation } : {}),
        description,
        severity,
      });
    }
    const uncheckedScope = optStrArray(args, 'uncheckedScope') ?? [];
    const conclusion = args.conclusion;
    if (conclusion !== 'pass' && conclusion !== 'needs_revision' && conclusion !== 'insufficient_material' && conclusion !== 'fail') {
      throw new ToolError('invalid_request', `conclusion 非法: ${String(conclusion)}`);
    }
    let coverageWarning: string | null = null;
    if (v2Info && conclusion === 'pass') {
      const unresolved = this.loadKnowledgeDraft(state).coverage.filter((item) =>
        sourceRefs.includes(item.sourceRef.sourceId)
        && item.importance === 'important' && item.disposition === 'unresolved');
      if (unresolved.length > 0) {
        const message = `本范围仍有重要未解决覆盖项：${unresolved.slice(0, 5).map((item) => item.itemId).join('、')}`;
        if (state.gatePolicy?.strict !== false) throw new ToolError('kb_review_coverage_blocked', `${message}；请提交 needs_revision 并交给作者修订`, 409);
        coverageWarning = message;
      }
    }
    const report: ReviewReport = {
      reportId: `kr_${crypto.randomBytes(8).toString('hex')}`,
      buildId: context.buildId ?? 'unknown',
      draftHash,
      coverage: { draftHashes: [draftHash], sourceRefs },
      checkedDimensions,
      issues,
      uncheckedScope,
      conclusion,
      serverVersionTag: 'kb-review/1',
    };
    const reviewsDir = path.join(state.stagingRoot, 'reviews');
    fs.mkdirSync(reviewsDir, { recursive: true });
    atomicWriteFile(path.join(reviewsDir, `${unitId}.json`), `${JSON.stringify(report, null, 2)}\n`);
    const blocking = issues.filter((issue) => issue.severity === 'blocking').length;
    const result: ToolResult = {
      content: [{
        type: 'text',
        text: `已提交审查报告 ${report.reportId}（unit=${unitId}，draftHash=${draftHash.slice(0, 12)}…，问题 ${issues.length} 项：blocking ${blocking}/suggestion ${issues.length - blocking}）${coverageWarning ? `；警告：${coverageWarning}` : ''}`,
      }],
      details: {
        reportId: report.reportId,
        unitId,
        draftHash,
        issues: issues.length,
        blocking,
        path: `reviews/${unitId}.json`,
      },
    };
    if (v2Info) {
      // v2（§4.3/§8）：ReviewReceipt 哈希绑定（正文/来源逐路径）+ 幂等回执
      // F08：绑定扩展为「正文 + 对象/证据声明 + 来源快照 + 冻结 workflow 规则」
      // 精确哈希；报告文件经 reportUnitId/reportId 双向绑定（F07 回执驱动源）。
      const deps = reviewDeps!;
      // F01（P2 §2.3-1）：标准门禁另记 subject:<path>（严格模式回执保持原样）。
      const subjectDeps = state.gatePolicy?.strict === false
        ? this.reviewSubjectDependencies(state, entries, deps.declarationHash, scopePaths, sourceRefs) : {};
      v2Info.v2.actorStore.recordReview({
        reviewerTaskId: v2Info.actor!.nativeTaskId,
        draftHash,
        scopePaths,
        dependencyHashes: {
          ...Object.fromEntries(entries.map((entry) => [`doc:${entry.path}`, entry.contentHash])),
          [REVIEW_DEP_DECLARATION]: deps.declarationHash,
          [REVIEW_DEP_DECLARATION_SCOPE]: DOCUMENT_DECLARATION_SCOPE,
          [REVIEW_DEP_SOURCE_SNAPSHOT]: deps.sourceSnapshotHash,
          ...(deps.workflowRulesHash ? { [REVIEW_DEP_WORKFLOW_RULES]: deps.workflowRulesHash } : {}),
          ...subjectDeps,
        },
        ruleVersion: 'kb-review/1',
        reportUnitId: unitId,
        reportId: report.reportId,
        issues: issues.map((issue) => ({
          issueId: issue.issueId,
          severity: issue.severity,
          draftLocation: issue.draftLocation,
          sourceLocation: issue.sourceLocation ?? null,
          description: issue.description,
        })),
        verdict: conclusion,
      });
      this.v2RecordReceipt({ v2: v2Info.v2, nativeTaskId: v2Info.actor!.nativeTaskId, kind: 'review', operationId: v2Info.operationId, payloadHash: v2Info.payloadHash, paths: [], result });
    }
    // v2 F08：pass 且无未关闭 blocking → 声明锁内按提交时依赖核验当前状态后
    // 原子回写对象级机器审查凭据；任何漂移（正文/声明/来源/规则）都不回写
    //（不无条件 mark passed；对象保持 pending，发布侧同一权威拦截）。
    let credentialMarked = 0;
    let credentialDeferred: string | null = null;
    if (v2Info && conclusion === 'pass' && blocking === 0) {
      const outcome = await this.markObjectsReviewedForAuthorityReceipt(
        context,
        { draftHash, ...reviewDeps!, scopePaths, sourceRefs },
        report.reportId,
        meta,
      );
      credentialMarked = outcome.marked;
      credentialDeferred = outcome.deferredReason;
    }
    if (credentialDeferred) {
      (result.details as Record<string, unknown>).credentialDeferred = credentialDeferred;
    }
    if (credentialMarked > 0) {
      (result.details as Record<string, unknown>).credentialMarked = credentialMarked;
    }
    return result;
  }

  /** F01：审查主体依赖键。只在同一份读到的正文与声明能证明与回执其余绑定
   * （doc:* 正文哈希、作用域声明哈希）一致时登记；任一不一致（并发写入
   * 窗口）返回空，回执退回精确规则，不把未审内容记成主体。 */
  private reviewSubjectDependencies(state: BuildRunState, entries: Array<{ path: string; contentHash: string }>,
    declarationHash: string, scopePaths: string[], sourceRefs: string[]): Record<string, string> {
    try {
      const draftFile = path.join(state.stagingRoot, 'knowledge-draft.json');
      if (!fs.existsSync(draftFile)) return {};
      const draft = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as KnowledgeDraftFile;
      if (draft?.schemaVersion !== 1
        || scopedKnowledgeDeclarationHash(draft, scopePaths, sourceRefs) !== declarationHash) return {};
      const subjects: Record<string, string> = {};
      for (const entry of entries) {
        const content = fs.readFileSync(resolveInside(path.join(state.stagingRoot, 'docs'), entry.path, 'read'), 'utf-8');
        if (contentResourceHash(content) !== entry.contentHash) return {};
        subjects[`${REVIEW_DEP_SUBJECT_PREFIX}${entry.path}`] = reviewSubjectDigest(draft, entry.path, content);
      }
      return scopePaths.length > 0 && scopePaths.every((docPath) => subjects[`${REVIEW_DEP_SUBJECT_PREFIX}${docPath}`] !== undefined)
        ? subjects : {};
    } catch {
      return {};
    }
  }

  /** staging 草稿清单哈希输入（path + 内容 sha256，按 path 排序；空库哈希稳定）。
   * P0.2b：经指纹缓存读取（lstat 身份命中且已过稳定期不重读）；fresh 用于
   * 权威路径（审查回执绑定 / 发布候选哈希）强制重读并刷新缓存。 */
  private stagingDraftEntries(state: BuildRunState, options: { fresh?: boolean } = {}): Array<{ path: string; contentHash: string }> {
    return collectStagingDraftFingerprints(state, { fresh: options.fresh })
      .map(({ path, contentHash }) => ({ path, contentHash }));
  }

  /** Show the Leader which documents are already formal in the current release.
   * A restored draft registration or seed review is not a request to re-review
   * every carried document. Use the same body/declaration comparison as final
   * publication so status cannot falsely call changed declarations promoted. */
  private buildDocumentWorkStatus(context: InternalRunContext, state: BuildRunState): {
    carriedPublishedPaths: string[];
    promotedUnchangedPaths: string[];
    unpublishedDraftPaths: string[];
    pendingRequiredRewrites: string[];
    pendingIndependentReviewPaths: string[];
    reviewedUnpublishedDraftPaths: string[];
    revisionContinuations: Array<{ path: string; authorTaskId: string; reviewId: string }>;
    stageBlockedPaths: Array<{ path: string; groups: Array<{ code: string; count: number; examples: string[] }> }>;
  } {
    const entries = this.stagingDraftEntries(state);
    const manifest = this.storeFor(context.options.outputRoot).readManifest();
    let draft: KnowledgeDraftFile | null = null;
    try {
      draft = JSON.parse(fs.readFileSync(path.join(state.stagingRoot, 'knowledge-draft.json'), 'utf8')) as KnowledgeDraftFile;
    } catch { /* The candidate may not have any declarations yet. */ }
    const carriedPublishedPaths = entries.filter(({ path: docPath }) => draft?.docs?.[docPath]?.basis === 'published'
      && (!state.requiredRewrites?.has(docPath) || state.writtenPaths?.has(docPath))).map(({ path: docPath }) => docPath);
    const ownProgressive = !!manifest && manifest.buildId === (context.buildId ?? state.v2?.actorStore.buildId)
      && manifest.publicationStage === 'progressive';
    const promotedHashes = ownProgressive ? manifest.promotionHashes ?? {} : {};
    const baselineKnowledge = ownProgressive && manifest
      ? new KbVersionStore(context.options.outputRoot).readKnowledgeManifest(manifest.releaseId) : null;
    const changedPaths = draft && baselineKnowledge ? finalDraftEvidenceScopePaths({
      buildId: context.buildId ?? state.v2?.actorStore.buildId ?? '',
      liveDraft: draft,
      candidateDocs: entries,
      baselineManifest: manifest,
      baselineKnowledge,
    }) : undefined;
    const promotedUnchangedPaths = entries.filter(({ path: docPath, contentHash }) =>
      draft?.docs?.[docPath]?.basis !== 'published' && promotedHashes[docPath] === contentHash
      && changedPaths !== undefined && !changedPaths.includes(docPath)).map(({ path: docPath }) => docPath);
    const alreadyFormal = new Set([...carriedPublishedPaths, ...promotedUnchangedPaths]);
    const unpublishedDraftPaths = entries.filter(({ path: docPath }) => !alreadyFormal.has(docPath)).map(({ path: docPath }) => docPath);
    const pendingRequiredRewrites = unpublishedDraftPaths.filter((docPath) => state.requiredRewrites?.has(docPath)
      && !state.writtenPaths?.has(docPath));
    let pendingIndependentReviewPaths = [...unpublishedDraftPaths];
    if (state.v2 && unpublishedDraftPaths.length > 0) {
      const documentHashes = new Map(entries.map(entry => [entry.path, entry.contentHash]));
      const subjectOf = standardReviewSubjectResolver(state.stagingRoot, state.gatePolicy);
      const authority = collectAuthorityValidatedReports({ stagingRoot: state.stagingRoot, store: state.v2.actorStore,
        current: resolveCurrentReviewDependencies({ stagingRoot: state.stagingRoot, snapshot: state.snapshot,
          workflowRulesHash: state.v2WorkflowRulesHash ?? null }), documentHashes, subjectOf });
      pendingIndependentReviewPaths = missingScopedPassReviewPaths({ writtenPaths: unpublishedDraftPaths,
        documentHashes, basePromotionHashes: {}, validReportIds: new Set(authority.validReportIds),
        receipts: state.v2.actorStore.listReviews(), subjectOf });
    }
    const needsReview = new Set(pendingIndependentReviewPaths);
    const actorStore = context.options.orchestration?.actorStore;
    const revisionContinuations = unpublishedDraftPaths.flatMap((docPath) => {
      const continuation = actorStore?.revisionContinuationFor(docPath);
      return continuation ? [continuation] : [];
    });
    return { carriedPublishedPaths, promotedUnchangedPaths, unpublishedDraftPaths, pendingRequiredRewrites,
      pendingIndependentReviewPaths, reviewedUnpublishedDraftPaths: unpublishedDraftPaths.filter(docPath => !needsReview.has(docPath)),
      revisionContinuations,
      stageBlockedPaths: [...(state.progressiveBlocked ?? [])].map(([docPath, value]) => ({ path: docPath, groups: value.groups })) };
  }

  /** R3.1/R3.3（kb-build-speedup）：发布就绪预览——与发布门
   * （validateStagingDocs → uncoveredWorksetTokens）共用同一份覆盖判定，
   * 区分真遗漏（无人负责/处置了却缺 sources 引用）与在途写作。 */
  private buildPublishReadiness(context: InternalRunContext, state: BuildRunState,
    pre?: { identityGapCount?: number; workStatus?: ReturnType<AgentToolService['buildDocumentWorkStatus']> }): PublishReadinessPreview | null {
    const actorStore = context.options.orchestration?.actorStore ?? state.v2?.actorStore ?? null;
    if (!actorStore) return null;
    const workStatus = pre?.workStatus ?? this.buildDocumentWorkStatus(context, state);
    try {
      return computePublishReadiness({
        state,
        actorStore,
        coverageSourceIds: new Set(this.loadKnowledgeDraft(state).coverage.map((item) => item.sourceRef.sourceId)),
        validatePath: validateStdDocPath,
        counts: {
          openBlockingIssues: actorStore.openBlockingIssues(),
          ...(pre?.identityGapCount !== undefined ? { identityGapCount: pre.identityGapCount } : {}),
          pendingIndependentReviewPaths: workStatus.pendingIndependentReviewPaths.length,
          stageBlockedPaths: workStatus.stageBlockedPaths.length,
        },
      });
    } catch {
      // 预览失败不影响清单/状态本体；发布门仍是权威判定
      return null;
    }
  }

  // ------------------------------------------------------------------
  // v2 build-runtime 工具（设计 v2 §3.4/§4/§5/§7）
  // ------------------------------------------------------------------

  /** build_manifest（Leader）：冻结源材料清单（§5.1），分页。 */
  private toolBuildManifest(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    const scope = args.scope === 'all' ? 'all' : 'workset';
    // Large worksets can return tens of kilobytes of outlines in one model
    // turn. Bound the active page so the Leader can dispatch the first child
    // before reading every source; background lookups keep their wider limit.
    const requestedLimit = optionalInt(args, 'limit', 12, 1, 200);
    const limit = scope === 'workset' ? Math.min(requestedLimit, 12) : requestedLimit;
    const published = withSourceComparisonBaseline(this.storeFor(context.options.outputRoot).readManifest(), context.options.outputRoot);
    const publishedSourceByToken = new Map((published?.sourceSnapshot ?? []).map((source) => [source.objToken, source] as const));
    if (published && state.sourceChangeBaseline?.releaseId !== published.releaseId) {
      state.sourceChangeBaseline = sourceChangeBaseline(
        path.join(context.options.outputRoot, 'releases', published.releaseId), published,
        new KbVersionStore(context.options.outputRoot).readSourceContents(published.releaseId));
    }
    // 增量重建时把已发布主题的路径交给 Leader，避免仅凭源标题猜新路径，
    // 把同一主题写成第二篇。这里只读取本构建 staging 中的受控文档头。
    const existingDocPathsBySource = new Map<string, string[]>();
    for (const doc of collectStagingDraftFingerprints(state)) {
      const header = doc.stdHeader;
      if (!header) continue;
      for (const token of header.sources) {
        const paths = existingDocPathsBySource.get(token) ?? [];
        paths.push(doc.path);
        existingDocPathsBySource.set(token, paths);
      }
    }
    // Leader 的默认清单只列本轮工作集。完整冻结快照仍可显式查询，
    // 但不能把未变化的基准来源误当作需要派发的审查/写作任务。
    const sourceEntries = scope === 'all'
      ? state.snapshot.entries
      : state.snapshot.entries.filter((entry) => state.mode === 'full' || state.workset.has(entry.objToken));
    const draft = this.loadKnowledgeDraft(state);
    const unresolvedBySource = new Map<string, CoverageItem[]>();
    for (const item of draft.coverage ?? []) {
      if (item.disposition !== 'unresolved') continue;
      const sourceId = item.sourceRef.sourceId;
      const group = unresolvedBySource.get(sourceId) ?? [];
      group.push(item);
      unresolvedBySource.set(sourceId, group);
    }
    const entries = sourceEntries.map((entry) => {
      const previous = publishedSourceByToken.get(entry.objToken);
      const visionImproved = visionDescriptionImproved(previous,
        visionDescriptionVersion(state.imageDescriptions?.get(entry.objToken)));
      const changeType = state.workset.get(entry.objToken) ?? (state.mode === 'full' ? 'rebuild' : null);
      const assembled = this.assembleBuildRead(state, entry, { probe: true });
      const unresolved = unresolvedBySource.get(entry.objToken);
      const sourceAvailability = isPermissionDeniedSourcePlaceholder(assembled.resources[0]?.lines.join('\n') ?? '')
        ? 'permission_denied_placeholder'
        : isUnresolvedSyncedReferencePlaceholder(assembled.resources[0]?.lines.join('\n') ?? '')
          ? 'unresolved_reference_placeholder' : 'available';
      return {
        objToken: entry.objToken,
        objType: entry.objType,
        title: entry.title,
        relPath: entry.relPath,
        versionLabelWarning: sourceVersionWarning(entry),
        contentHash: entry.contentHash,
        objEditTime: entry.objEditTime,
        changeType,
        sourceAvailability,
        ...(unresolved?.length ? { unresolvedCoverage: {
          count: unresolved.length,
          items: [...unresolved].sort((a, b) => Number(b.importance === 'important') - Number(a.importance === 'important'))
            .slice(0, 3).map(item => ({ itemId: item.itemId, category: item.category,
              importance: item.importance ?? 'normal', reason: item.reason?.slice(0, 160) })),
        } } : {}),
        // Mechanical size/outline hints let the Leader split multi-topic sheets
        // before a writer consumes an entire large source in one model turn.
        sourceShape: summarizeRawSourceShape(assembled),
        ...(state.mode === 'incremental' && changeType === 'changed'
          ? { changeSummary: summarizeSourceChanges(state.sourceChangeBaseline ?? null, assembled) } : {}),
        existingDocPaths: (existingDocPathsBySource.get(entry.objToken) ?? []).sort(),
        // contentHash 不含图片和白板旁路文字；同 hash 仍可能是本轮 changed。
        // 不能让 Leader 据此跳过实际进入工作集的来源。
        unchangedFromPublished: previous
          ? changeType !== 'changed'
            && !sourceContentsChanged(previous, entry)
            && (!previous.mediaHash || !entry.mediaHash || previous.mediaHash === entry.mediaHash)
            && (previous.whiteboardTextHash ?? '') === (entry.whiteboardTextHash ?? '')
            && !visionImproved
          : null,
      };
    });
    const cursorOffset = typeof args.cursor === 'string' && args.cursor ? Number(Buffer.from(args.cursor, 'base64url').toString('utf-8')) : 0;
    const start = Number.isInteger(cursorOffset) && cursorOffset >= 0 ? cursorOffset : 0;
    const page = entries.slice(start, start + limit);
    const nextCursor = start + limit < entries.length ? Buffer.from(String(start + limit), 'utf-8').toString('base64url') : null;
    const migrationPlan = this.loadOrganizationPlan(state, context.buildId ?? 'unknown');
    const priorKnowledge = published
      ? new KbVersionStore(context.options.outputRoot).readKnowledgeManifest(published.releaseId) : null;
    const bodyCache = new Map<string, string>();
    const identityGaps = objectMigrationGaps({
      previous: priorKnowledge, draft, plan: migrationPlan,
      previousDocSources: new Map(published?.docs?.map((doc) => [doc.path, doc.sources]) ?? []),
      currentDocSources: new Map([...(state.docMeta ?? [])].map(([docPath, meta]) => [docPath, meta.sources])),
      previousDocBody: (docPath) => {
        if (!published) return '';
        try { return stripStdHeader(fs.readFileSync(resolveInside(path.join(context.options.outputRoot,
          'releases', published.releaseId, 'docs'), docPath, 'read'), 'utf8')); }
        catch { return ''; }
      },
      docBody: (docPath) => {
        if (!bodyCache.has(docPath)) {
          try { bodyCache.set(docPath, stripStdHeader(fs.readFileSync(resolveInside(path.join(state.stagingRoot, 'docs'), docPath, 'read'), 'utf8'))); }
          catch { bodyCache.set(docPath, ''); }
        }
        return bodyCache.get(docPath)!;
      },
    });
    // Publication failures can concern carried sources outside the workset.
    // Expose the saved gate report through the authorized bridge so recovery
    // does not depend on the Leader reading application-private files.
    let lastPublicationReport: Record<string, unknown> | null = null;
    try {
      const id = context.buildId ?? state.v2?.actorStore.buildId;
      const file = id && path.join(context.options.outputRoot, '.builds', id, 'report.json');
      if (file && fs.statSync(file).size <= 8 * 1024 * 1024) {
        const report = JSON.parse(fs.readFileSync(file, 'utf8')) as { generatedAt?: string; issues?: Array<{ code?: string; message?: string; severity?: string }> };
        const groups = new Map<string, { code: string; severity: string; count: number; examples: string[] }>();
        for (const issue of report.issues ?? []) {
          if (typeof issue.code !== 'string' || typeof issue.message !== 'string') continue;
          const severity = issue.severity ?? 'unknown';
          const key = `${severity}:${issue.code}`;
          const group = groups.get(key) ?? { code: issue.code, severity, count: 0, examples: [] };
          group.count += 1;
          if (group.examples.length < 4) group.examples.push(issue.message.slice(0, 600));
          groups.set(key, group);
        }
        const allGroups = [...groups.values()];
        const blockingGroups = allGroups.filter(group => group.severity === 'blocking');
        const warningGroups = allGroups.filter(group => group.severity === 'warning');
        const unknownGroups = allGroups.filter(group => !['blocking', 'warning'].includes(group.severity));
        lastPublicationReport = { generatedAt: report.generatedAt ?? null, groups: allGroups,
          blockingCount: blockingGroups.reduce((sum, group) => sum + group.count, 0), blockingGroups,
          warningCount: warningGroups.reduce((sum, group) => sum + group.count, 0), warningGroups,
          unknownSeverityCount: unknownGroups.reduce((sum, group) => sum + group.count, 0), unknownGroups,
          note: '上次门禁记录，不是通过凭据，当前结果以再次校验为准。blockingGroups 是已知阻断；warningGroups 仅披露；unknownGroups 是缺少严重级别的旧记录，须用当前门禁重新核验，不可当作警告。' };
      }
    } catch { /* no previous report, or unreadable legacy diagnostics */ }
    const documentWorkStatus = this.buildDocumentWorkStatus(context, state);
    return {
      content: [{ type: 'text', text: JSON.stringify({ buildId: context.buildId ?? state.v2?.actorStore.buildId ?? null,
        scope, total: entries.length, requiredRewrites: [...(state.requiredRewrites ?? [])].sort(),
        documentWorkStatus,
        // R3.1：工作集首页附带发布就绪预览，让 Leader 在申请发布前就能
        // 看到真遗漏（分页后续页不重算，保持首轮派发延迟不变）。
        ...(scope === 'workset' && start === 0
          ? { publishReadiness: this.buildPublishReadiness(context, state, { identityGapCount: identityGaps.length, workStatus: documentWorkStatus }) }
          : {}),
        identityGapCount: identityGaps.length, identityGaps: identityGaps.slice(0, 30),
        lastPublicationReport,
        entries: page, nextCursor }, null, 2) }],
      details: { scope, total: entries.length, returned: page.length, nextCursor },
    };
  }

  /** Register a reviewed semantic identity decision without making the model
   * reconstruct document metadata or edit release files. Publication still runs
   * the normal migration, evidence and coverage gates. */
  private toolBuildRegisterMigrations(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    requireV2Leader(context);
    const published = this.storeFor(context.options.outputRoot).readManifest();
    const previous = published
      ? new KbVersionStore(context.options.outputRoot).readKnowledgeManifest(published.releaseId) : null;
    if (!previous) throw new ToolError('kb_migration_invalid', '当前没有可对账的正式知识对象版本', 409);
    const draft = this.loadKnowledgeDraft(state);
    const plan = this.loadOrganizationPlan(state, context.buildId ?? 'unknown');
    const proposals: ObjectMigration[] = requireArray(args, 'migrations').map((raw, index) => {
      const item = asRecord(raw);
      if (!item) throw new ToolError('invalid_request', `migrations[${index}] 必须是对象`);
      const objectId = requireString(item, 'objectId', 1, 200);
      const reason = requireString(item, 'reason', 4, 500);
      const kind = item.kind;
      if (kind !== 'merge' && kind !== 'split' && kind !== 'remove') throw new ToolError('invalid_request', `migrations[${index}].kind 必须是 merge|split|remove`);
      const successorObjectIds = requireArray(item, 'successorObjectIds');
      if (!successorObjectIds.every((id): id is string => typeof id === 'string' && id.startsWith('ko_'))) {
        throw new ToolError('invalid_request', `migrations[${index}].successorObjectIds 必须是对象 ID 数组`);
      }
      return { objectId, kind, successorObjectIds, reason };
    });
    if (proposals.length === 0 || proposals.length > 50) throw new ToolError('invalid_request', 'migrations 每次提交 1..50 项');
    const priorById = new Map(plan.migrations.map((migration) => [migration.objectId, migration] as const));
    const pending = proposals.filter((proposal) => {
      const prior = priorById.get(proposal.objectId);
      if (!prior) return true;
      if (prior.kind !== proposal.kind || prior.reason !== proposal.reason
        || JSON.stringify(prior.successorObjectIds) !== JSON.stringify(proposal.successorObjectIds)) {
        throw new ToolError('kb_migration_invalid', `${proposal.objectId} 已登记不同迁移去向；不能覆盖旧映射`, 409);
      }
      return false;
    });
    const errors = validateObjectMigrationRegistration({ previous, draft, existing: plan.migrations, proposed: pending,
      previousDocSources: new Map(published?.docs?.map((doc) => [doc.path, doc.sources]) ?? []),
      currentDocSources: new Map([...(state.docMeta ?? [])].map(([docPath, meta]) => [docPath, meta.sources])) });
    if (errors.length > 0) throw new ToolError('kb_migration_invalid', errors.slice(0, 8).join('；'), 409);
    this.assertRunLeaseActive(context);
    if (pending.length > 0) {
      plan.migrations = [...plan.migrations, ...pending];
      plan.planRevision += 1;
      plan.updatedAt = new Date().toISOString();
      this.saveOrganizationPlan(state, plan);
    }
    const remaining = objectMigrationGaps({ previous, draft, plan });
    return {
      content: [{ type: 'text', text: `已登记 ${pending.length} 项对象迁移，复用 ${proposals.length - pending.length} 项相同记录（planRevision=${plan.planRevision}）；仍有 ${remaining.length} 个未解释旧对象。发布前继续按 build_manifest.identityGaps 核对其语义去向。` }],
      details: { accepted: pending.length, reused: proposals.length - pending.length, planRevision: plan.planRevision, remaining: remaining.length },
    };
  }

  /** build_assign_output（Leader，§4.2）：目标写入资格分配。 */
  private toolBuildAssignOutput(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const v2 = requireV2Leader(context);
    const ownerTaskId = requireString(args, 'ownerTaskId', 1, 120);
    const targets = requireArray(args, 'targets');
    if (targets.length === 0 || targets.length > 200 || !targets.every((target): target is string => typeof target === 'string' && target.length > 0)) {
      throw new ToolError('invalid_request', 'targets 必须是 1..200 项的非空字符串数组');
    }
    const targetKind = targets.every((target) => target.startsWith('family:')) ? 'family'
      : targets.every((target) => !target.startsWith('family:')) ? 'doc'
        : (() => { throw new ToolError('invalid_request', 'targets 不能混用文档路径与 family:<familyKey>'); })();
    if (targetKind === 'doc') {
      for (const target of targets) validateStdDocPath(target);
    }
    const normalized = targetKind === 'family' ? targets.map((target) => target.slice('family:'.length)) : targets;
    try {
      const assignment = v2.actorStore.assignOutputs({
        targets: normalized,
        targetKind,
        ownerTaskId,
        revisionFallback: readRevisionFallback(args.revisionFallback),
        ...(args.supersedes === true ? { supersedes: true } : {}),
      });
      return {
        content: [{ type: 'text', text: `已分配 ${normalized.length} 个目标给任务 ${ownerTaskId}（assignmentId=${assignment.assignmentId}${assignment.supersedes ? `，接替 ${assignment.supersedes}` : ''}）` }],
        details: { assignmentId: assignment.assignmentId, ownerTaskId, targetKind, targets: normalized },
      };
    } catch (error) {
      throw wrapActorError(error);
    }
  }

  /** build_revoke_output（Leader，§4.2）：收回分配。 */
  private toolBuildRevokeOutput(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const v2 = requireV2Leader(context);
    const assignmentId = typeof args.assignmentId === 'string' && args.assignmentId ? args.assignmentId : null;
    const ownerTaskId = typeof args.ownerTaskId === 'string' && args.ownerTaskId ? args.ownerTaskId : null;
    if (Number(Boolean(assignmentId)) + Number(Boolean(ownerTaskId)) !== 1) {
      throw new ToolError('invalid_request', 'assignmentId 与 ownerTaskId 必须二选一');
    }
    try {
      const count = v2.actorStore.revokeOutputs({
        ...(assignmentId ? { assignmentId } : { ownerTaskId: ownerTaskId! }),
        revisionFallback: readRevisionFallback(args.revisionFallback),
      });
      return { content: [{ type: 'text', text: `已收回 ${count} 个分配` }], details: { revoked: count } };
    } catch (error) {
      throw wrapActorError(error);
    }
  }

  /** build_handoff_submit（子任务，§5.2）：交接记录（幂等）。 */
  private toolBuildHandoffSubmit(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): ToolResult {
    // A single next step is common in child handoffs; normalize the short form
    // before deriving the operation ID so replays have one canonical payload.
    if (typeof args.nextInfo === 'string') args = { ...args, nextInfo: [args.nextInfo] };
    args = withAutoOperationId(args);
    const state = requireBuildState(context);
    const { v2, actor } = this.requireV2Actor(context, meta);
    const operationId = requireString(args, 'operationId', 1, 200);
    const payloadHash = canonicalPayloadHash(args, ['operationId']);
    const replay = this.v2Replay(v2, actor.nativeTaskId, operationId, payloadHash);
    if (replay) return replay;
    const summary = requireString(args, 'summary', 1, 2000);
    const strList = (key: string): string[] => {
      const values = args[key] === undefined ? [] : requireArray(args, key);
      if (values.length > 200 || !values.every((value): value is string => typeof value === 'string' && value.length > 0)) {
        throw new ToolError('invalid_request', `${key} 必须是至多 200 项的非空字符串数组`);
      }
      return values;
    };
    const openIssues = strList('openIssues');
    // P1.3（W3）：写作方自报「无未解决问题」但本人分配的目标文档仍有登记
    // 以来未触碰（正文哈希 + 声明哈希与 originBinding 完全一致）的阻断问题
    // 时，缺省拒绝；确认知悉（acknowledgeUnchangedIssues:true）才放行。
    const acknowledgeUnchangedIssues = args.acknowledgeUnchangedIssues === true;
    if (openIssues.length === 0 && !acknowledgeUnchangedIssues) {
      const untouched = untouchedBlockingIssuesForActor(v2.actorStore, actor.nativeTaskId);
      if (untouched.length > 0) {
        const listing = untouched.map((item) => `${item.issueKey}（${item.targetPath}${item.draftLocation ? `，${item.draftLocation}` : ''}）：${item.description.slice(0, 160)}`);
        throw new ToolError('kb_blocking_issue_untouched',
          `交接被拒：openIssues 为空，但本人分配的目标文档仍有 ${untouched.length} 条登记以来未触碰的阻断问题（正文与声明哈希均与登记时一致）——请先修订并复审，或把未解决项写进 openIssues；确认这些问题可遗留时传 acknowledgeUnchangedIssues:true 放行：\n${listing.map((line, index) => `${index + 1}. ${line}`).join('\n')}`,
          409);
      }
    }
    const record = v2.actorStore.recordHandoff({
      taskId: actor.nativeTaskId,
      role: actor.role,
      summary,
      artifactRefs: strList('artifactRefs'),
      sourceScope: strList('sourceScope'),
      openIssues,
      nextInfo: strList('nextInfo'),
    });
    const result: ToolResult = {
      content: [{ type: 'text', text: `已提交交接记录 ${record.handoffId}（成果引用 ${record.artifactRefs.length}，未解决问题 ${record.openIssues.length}）；最终回复只需引用交接编号与结论` }],
      details: { handoffId: record.handoffId, taskId: record.taskId },
    };
    this.v2RecordReceipt({ v2, nativeTaskId: actor.nativeTaskId, kind: 'handoff', operationId, payloadHash, paths: [], result });
    void state;
    return result;
  }

  /** build_handoff_list（Leader/子任务，只读）。 */
  private toolBuildHandoffList(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const v2 = requireV2Orchestration(context);
    const taskId = typeof args.taskId === 'string' && args.taskId ? args.taskId : undefined;
    const records = v2.actorStore.listHandoffs({ ...(taskId ? { taskId } : {}) });
    // 恢复时先读目录级摘要。完整交接可能含 2k 摘要和大量来源坐标，整批
    // 返回会让 Leader 在一次 high 思考里反复消化历史文本；按 taskId 精读。
    const offset = args.offset === undefined ? 0 : Number(args.offset);
    const limit = args.limit === undefined ? 8 : Number(args.limit);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ToolError('invalid_request', 'offset 须为非负整数，limit 须为 1–100 的整数');
    }
    // Recovery usually needs the latest author/reviewer handoffs. Returning the
    // oldest 25 records made one read tens of kilobytes and delayed first dispatch.
    const ordered = taskId ? records : [...records].reverse();
    const page = ordered.slice(offset, offset + limit);
    const handoffs = taskId ? page : page.map((record) => ({
      handoffId: record.handoffId,
      taskId: record.taskId,
      role: record.role,
      summary: record.summary.slice(0, 160),
      summaryTruncated: record.summary.length > 160,
      artifactRefs: record.artifactRefs.slice(0, 3),
      artifactRefCount: record.artifactRefs.length,
      sourceScope: record.sourceScope.slice(0, 2),
      sourceScopeCount: record.sourceScope.length,
      openIssues: record.openIssues.slice(0, 1).map((item) => item.slice(0, 120)),
      openIssueCount: record.openIssues.length,
      nextInfoCount: record.nextInfo.length,
      createdAt: record.createdAt,
    }));
    const nextOffset = offset + page.length < records.length ? offset + page.length : null;
    return {
      content: [{ type: 'text', text: JSON.stringify({ handoffs, total: records.length, nextOffset,
        ...(taskId ? {} : { summaryOnly: true, detailHint: '按 taskId 再调用 build_handoff_list 读取完整交接' }) }) }],
      details: { count: page.length, total: records.length, nextOffset },
    };
  }

  /** build_issues_submit（Leader，§5.3）：聚合问题清单。
   *
   * WP-B1复审 R2/R2-A：登记时记录门禁策略标记（standard/strict）与标准门禁
   * 下每个 blocking 的起始候选绑定（正文+该文档范围声明哈希）——严格模式
   * 与无标记清单在 openBlockingIssues 显式保持既有计数，不因 pass 关闭。 */
  private toolBuildIssuesSubmit(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const v2 = requireV2Leader(context);
    const state = requireBuildState(context);
    const summary = typeof args.summary === 'string' ? requireString(args, 'summary', 1, 2000) : null;
    const issueInputs = requireArray(args, 'issues');
    if (issueInputs.length > 500) throw new ToolError('invalid_request', 'issues 至多 500 项');
    const standard = state.gatePolicy?.strict === false;
    const originCache = new Map<string, { docHash: string; declarationHash: string } | null>();
    const originBindingOf = (targetPath: string | null | undefined): { docHash: string; declarationHash: string } | null | undefined => {
      if (!standard || !targetPath) return undefined;
      if (!originCache.has(targetPath)) {
        originCache.set(targetPath, currentPathCandidateBinding(state.stagingRoot, targetPath)
          ?? bodyOnlyPathBinding(state.stagingRoot, targetPath));
      }
      return originCache.get(targetPath) ?? null;
    };
    const issues = issueInputs.map((raw) => {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', 'issues 每项必须是对象');
      const issueKey = requireString(input, 'issueKey', 1, 200);
      const severity = input.severity;
      if (severity !== 'blocking' && severity !== 'suggestion') {
        throw new ToolError('invalid_request', `severity 必须是 blocking|suggestion: ${String(severity)}`);
      }
      const targetPath = optStr(input, 'targetPath');
      if (severity === 'blocking' && !targetPath) {
        throw new ToolError('invalid_request', 'blocking 问题必须带 targetPath（修订任务需定位范围）');
      }
      return {
        issueKey,
        severity: severity as 'blocking' | 'suggestion',
        targetPath: targetPath ?? null,
        draftLocation: optStr(input, 'draftLocation') ?? null,
        sourceLocation: optStr(input, 'sourceLocation') ?? null,
        description: requireString(input, 'description', 1, 4000),
        fromReviewId: optStr(input, 'fromReviewId') ?? null,
        ...(severity === 'blocking' ? { originBinding: originBindingOf(targetPath) } : {}),
      };
    });
    const record = v2.actorStore.recordIssueList({ summary, issues,
      gatePolicy: standard ? 'standard' : 'strict' });
    return {
      content: [{ type: 'text', text: `已提交问题清单 ${record.issueListId}（revision=${record.revision}，问题 ${issues.length} 项：blocking ${issues.filter((issue) => issue.severity === 'blocking').length}）` }],
      details: { issueListId: record.issueListId, revision: record.revision, issues: issues.length },
    };
  }

  /** build_issues_list（Leader/修订子任务，只读；最新 revision）。 */
  private toolBuildIssuesList(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const v2 = requireV2Orchestration(context);
    const lists = v2.actorStore.listIssueLists();
    const latest = lists[lists.length - 1] ?? null;
    if (!latest) {
      return { content: [{ type: 'text', text: JSON.stringify({ issueList: null, note: '尚无问题清单' }) }], details: { count: 0 } };
    }
    const targetPath = typeof args.targetPath === 'string' && args.targetPath ? args.targetPath : null;
    const issues = targetPath ? latest.issues.filter((issue) => issue.targetPath === targetPath) : latest.issues;
    return {
      content: [{ type: 'text', text: JSON.stringify({ issueListId: latest.issueListId, revision: latest.revision, summary: latest.summary, issues }, null, 2) }],
      details: { revision: latest.revision, issues: issues.length },
    };
  }

  /** build_checkpoint（Leader）：保存检查点（成果账本+候选区）或查状态。 */
  private toolBuildCheckpoint(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const state = requireBuildState(context);
    const v2 = requireV2Leader(context);
    const action = args.action;
    const store = v2.actorStore;
    const statusSummary = () => {
      const documentWorkStatus = this.buildDocumentWorkStatus(context, state);
      return {
      buildId: store.buildId,
      generation: store.activeGeneration,
      actors: store.listActors().length,
      assignments: store.listAssignments().filter((item) => item.status === 'active').length,
      receipts: store.listReceipts().length,
      reviews: store.listReviews().filter((review) => review.status === 'valid').length,
      openBlockingIssues: store.openBlockingIssues(),
      documentWorkStatus,
      // R3.3：状态对账时同步看到发布就绪预览（与 manifest 首页同形同源）
      publishReadiness: this.buildPublishReadiness(context, state, { workStatus: documentWorkStatus }),
      publishing: store.publishing?.requestId ?? null,
      lastPublishRejection: (() => {
        const request = store.latestPublishRequest();
        if (request?.status !== 'rejected' || request.generation !== store.activeGeneration) return null;
        // A progressive publication can resolve a prior rejection without
        // changing the candidate draft. Do not send that obsolete failure back
        // to the Leader as actionable work after CURRENT has advanced.
        const current = this.storeFor(context.options.outputRoot).readManifest();
        if (current?.buildId === store.buildId && request.settledAt
          && Date.parse(current.publishedAt) > Date.parse(request.settledAt)) return null;
        return { requestId: request.requestId, reason: request.result?.reason ?? 'unknown',
          message: typeof request.result?.message === 'string' ? request.result.message : null,
          issues: publishValidationIssues(request.result) };
      })(),
      };
    };
    if (action === 'status') {
      return { content: [{ type: 'text', text: JSON.stringify(statusSummary(), null, 2) }], details: statusSummary() };
    }
    if (action !== 'save') {
      throw new ToolError('invalid_request', `action 必须是 save|status: ${String(action)}`);
    }
    store.persist();
    state.onCheckpoint?.();
    store.appendEvent({ source: 'tool-service', type: 'checkpoint_saved', payload: {} });
    const summary = statusSummary();
    return {
      content: [{ type: 'text', text: `检查点已保存（generation=${summary.generation}，回执 ${summary.receipts}，有效审查 ${summary.reviews}）` }],
      details: summary,
    };
  }

  /** build_request_publish（Leader，§5.4）：候选锁定 + 阻断检查 + 校验管线。 */
  private async toolBuildRequestPublish(context: InternalRunContext, args: Record<string, unknown>): Promise<ToolResult> {
    const state = requireBuildState(context);
    const v2 = requireV2Leader(context);
    const requestedRevision = typeof args.requestedRevision === 'string' && args.requestedRevision ? args.requestedRevision : null;
    const summary = typeof args.summary === 'string' ? requireString(args, 'summary', 1, 4000) : null;
    const skipped = args.skipped === undefined ? [] : requireArray(args, 'skipped').map((raw, index) => {
      const item = asRecord(raw);
      if (!item) throw new ToolError('invalid_request', `skipped[${index}] 必须是对象`);
      const objToken = requireString(item, 'objToken', 1, 256);
      const reason = requireString(item, 'reason', 1, 500).trim();
      if (!reason || !state.workset.has(objToken)) throw new ToolError('invalid_request', `skipped[${index}] 理由为空或来源不在工作集`);
      return { objToken, reason };
    });
    if (new Set(skipped.map(item => item.objToken)).size !== skipped.length) throw new ToolError('invalid_request', 'skipped 来源重复');
    const entries = this.stagingDraftEntries(state, { fresh: true });
    const candidateHash = computeCandidateHash({ documents: entries });
    // 申请的具体候选标识与当前候选不一致 → 版本冲突（仅同形 64 位哈希
    // 比对；非哈希标识交给发布管线解释，§5.4 锁定当前候选）。
    if (requestedRevision && /^[a-f0-9]{64}$/.test(requestedRevision) && requestedRevision !== candidateHash) {
      throw new ToolError('kb_publish_candidate_conflict', `申请的候选 ${requestedRevision.slice(0, 12)}… 与当前候选 ${candidateHash.slice(0, 12)}… 不一致（校验锁定当前候选；请重新申请或检查是否有并行写入）`, 409);
    }
    let request;
    try {
      request = v2.actorStore.beginPublishWindow(candidateHash, requestedRevision);
    } catch (error) {
      throw wrapActorError(error);
    }
    const blocking = v2.actorStore.openBlockingIssues();
    if (blocking > 0) {
      v2.actorStore.settlePublishRequest(request.requestId, 'rejected', { reason: 'blocking_issues', blocking });
      throw new ToolError('build_blocking_issues', `存在 ${blocking} 个未解决 blocking 问题，不能申请发布（先修订并重新聚合问题清单）`, 409);
    }
    const handler = v2.publishHandler ?? state.v2?.publishHandler;
    if (!handler) {
      v2.actorStore.settlePublishRequest(request.requestId, 'not_wired', { reason: 'publish_handler_missing' });
      throw new ToolError('build_publish_not_wired', '发布校验管线未接线（publishHandler 未注入）；候选已锁定在本窗口，请集成者接线后重试', 501);
    }
    try {
      // F11 补强：把本次工具调用的 Leader ctx 租约闭包随请求传递（服务端
      // 内部引用比对，不经模型 JSON；wrapPublishExecutor 原样透传）。
      const authorityLease = {
        validate: () => {
          if (!this.isContextLive(context)) {
            throw new ToolError('run_token_invalid', '发布提交点：Leader 运行上下文已撤销（取消/换代/收尾），发布中止（CURRENT 未切换）', 401);
          }
        },
      };
      const outcome = await handler({ buildId: v2.actorStore.buildId, generation: v2.actorStore.activeGeneration, candidateHash, requestedRevision, summary, skipped, authorityLease });
      v2.actorStore.settlePublishRequest(request.requestId, outcome.accepted ? 'accepted' : 'rejected', outcome.result);
      const reasons = Array.isArray(outcome.result.reasons) ? outcome.result.reasons.map(String) : [];
      const details = Array.isArray(outcome.result.details) ? outcome.result.details.map(String) : [];
      // R3.3：拒绝文本带 objToken（实测 b_20261105233621 02:12：只报 code
      // 不报 token，Leader 需再翻 manifest 才能定位未覆盖源）。
      const issues = publishValidationIssues(outcome.result).map((item) =>
        `${item.code}${item.objToken ? ` {${item.objToken}}` : ''}${item.path ? ` [${item.path}]` : ''}${item.message ? `：${item.message}` : ''}`);
      const message = typeof outcome.result.message === 'string' ? outcome.result.message : '';
      const rejection = outcome.accepted ? '' : `；原因：${[String(outcome.result.reason ?? 'unknown'), ...reasons, ...details.slice(0, 8), ...issues, ...(message ? [message] : [])].join('；')}`;
      return {
        content: [{ type: 'text', text: `发布申请 ${request.requestId} 已结算：${outcome.accepted ? 'accepted' : 'rejected'}（候选 ${candidateHash.slice(0, 12)}…）${rejection}` }],
        details: { requestId: request.requestId, accepted: outcome.accepted, candidateHash, result: outcome.result },
      };
    } catch (error) {
      v2.actorStore.settlePublishRequest(request.requestId, 'rejected', { reason: 'handler_error', message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** kb_read_batch（§7）：多资源批量读取——预算/游标/截断；raw 登记
   * 读取回执（与 raw_read 同语义），draft 返回参数坐标正文与可选声明。 */
  private toolKbReadBatch(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): ToolResult {
    const state = requireBuildState(context);
    if (!context.options.buildState) {
      throw new ToolError('invalid_request', 'kb_read_batch 仅在构建态可用（会话态请用 raw_read / kb_read）');
    }
    const maxLines = optionalInt(args, 'maxLines', 1200, 1, 4000);
    // lineCharOffset：R5-B 行内分片续传坐标（仅 kb_read_batch 游标内部使用；
    // 值为该行内 UTF-8 码点序号，游标不透明回传，不经工具 schema 暴露）。
    type BatchRequest = { kind: 'raw' | 'draft'; objToken?: string; path?: string; offset: number; limit?: number; includeDeclarations?: boolean; declarationClaimKey?: string; declarationObjectKey?: string; lineCharOffset?: number };
    const normalizeRequest = (raw: unknown, label: string): BatchRequest => {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', `${label} 每项必须是对象`);
      if (input.kind !== 'raw' && input.kind !== 'draft') throw new ToolError('invalid_request', `${label}.kind 非法: ${String(input.kind)}`);
      if (input.kind === 'raw' && typeof input.objToken !== 'string') throw new ToolError('invalid_request', 'raw 请求必须带 objToken');
      if (input.kind === 'draft' && typeof input.path !== 'string') throw new ToolError('invalid_request', 'draft 请求必须带 path');
      return {
        kind: input.kind,
        ...(input.kind === 'raw' ? { objToken: requireString(input, 'objToken', 1, 256) } : { path: requireString(input, 'path', 1, 600) }),
        offset: optionalInt(input, 'offset', 0, 0, 10_000_000),
        ...(input.limit !== undefined ? { limit: optionalInt(input, 'limit', 800, 1, 2000) } : {}),
        ...(input.includeDeclarations === true ? { includeDeclarations: true } : {}),
        ...(input.declarationClaimKey !== undefined ? { declarationClaimKey: requireString(input, 'declarationClaimKey', 1, 200) } : {}),
        ...(input.declarationObjectKey !== undefined ? { declarationObjectKey: requireString(input, 'declarationObjectKey', 1, 200) } : {}),
        ...(input.lineCharOffset !== undefined ? { lineCharOffset: optionalInt(input, 'lineCharOffset', 0, 0, 10_000_000) } : {}),
      };
    };
    let queue: BatchRequest[];
    // F05：每请求预算重置——cursor 只携带剩余队列与位置，不携带跨请求
    // linesUsed（此前原样恢复导致续页 while(linesUsed<maxLines) 恒假，返回
    // 空结果与相同 cursor，游标永久死锁）；携带旧版 linesUsed 字段时忽略。
    if (typeof args.cursor === 'string' && args.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf-8')) as { queue?: unknown };
        if (!Array.isArray(decoded.queue) || decoded.queue.length === 0 || decoded.queue.length > 50) throw new Error('shape');
        queue = decoded.queue.map((raw) => normalizeRequest(raw, 'cursor.queue'));
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError('invalid_request', 'cursor 无效（请原样回传 nextCursor）');
      }
    } else {
      const inputs = requireArray(args, 'requests');
      if (inputs.length === 0 || inputs.length > 50) throw new ToolError('invalid_request', 'requests 必须是 1..50 项');
      queue = inputs.map((raw) => normalizeRequest(raw, 'requests'));
    }
    const results: Array<Record<string, unknown>> = [];
    const receipts: ReadReceiptRecord[] = [];
    // 每个原始请求在本次调用中最多返回一页。续页放入 nextCursor，不能
    // 在同一调用中反复执行 limit=1 的请求（尤其 includeDeclarations=true
    // 会把整份声明重复序列化数百次，放大为数百万 token）。
    //
    // R5（复审）：预算对象是**最终 JSON 文本**字节——JSON 转义（反斜杠/
    // 引号）、segmentMap/元数据、声明与 cursor 全部计入；采用“候选项 + 投影
    // 游标”的精确账本（docOf 逐次重序列化当前结果集，n≤50 且单项≤20KB，
    // 开销可忽略），杜绝“只算原文、放行后膨胀超 20KB 截断线、却登记全额
    // 回执”的失配。行预算（maxLines/F05 游标重置）语义不变。
    const cursorOf = (pending: BatchRequest[]): string | null => (pending.length > 0
      ? Buffer.from(JSON.stringify({ queue: pending }), 'utf-8').toString('base64url')
      : null);
    const queueJsonBytes = textBytes(JSON.stringify({ queue }));
    if (queueJsonBytes > KB_BATCH_QUEUE_JSON_MAX_BYTES) {
      throw new ToolError('kb_read_batch_queue_too_large',
        `剩余读取队列编码后 ${queueJsonBytes} 字节，游标（base64 约放大 4/3）会超出单页输出预算；请减少单次 requests 数量或缩小过滤参数，分多次调用`, 400);
    }
    const docBytes = (items: unknown[], cursor: string | null, used: number): number =>
      textBytes(JSON.stringify({ results: items, nextCursor: cursor, linesUsed: used, budget: maxLines }, null, 2));
    const pageRequests = queue.length;
    let linesUsed = 0;
    for (let requestIndex = 0; requestIndex < pageRequests && queue.length > 0 && linesUsed < maxLines; requestIndex += 1) {
      const request = queue.shift()!;
      const budgetLeft = maxLines - linesUsed;
      const effLimit = Math.min(request.limit ?? 800, budgetLeft, 2000);
      // 投影游标：当前请求被完整处理后剩余队列（截断项回尾）应产生的 cursor
      const projectedCursorOf = (lineCount: number, requeued: boolean): string | null => {
        const pending = [...queue];
        if (requeued) pending.push({ ...request, offset: request.offset + lineCount, ...(request.kind === 'draft' ? { includeDeclarations: false } : {}) });
        return cursorOf(pending);
      };
      const admit = (item: Record<string, unknown>, lineCount: number, requeued: boolean, nextLinesUsed: number): boolean => {
        const cursor = projectedCursorOf(lineCount, requeued);
        return docBytes([...results, item], cursor, nextLinesUsed) <= TOOL_PAGE_SOFT_BUDGET_BYTES
          || (results.length === 0 && docBytes([item], cursor, nextLinesUsed) <= TOOL_PAGE_HARD_CAP_BYTES);
      };
      if (request.kind === 'raw') {
        const entry = state.snapshot.get(request.objToken!);
        if (!entry) {
          const hint = nearestObjTokenHint(context, this.documentsProvider(), request.objToken!);
          const item = { kind: 'raw', objToken: request.objToken, error: `原始文档不存在或无成功本地版本: ${request.objToken}${hint ? `；你是不是想读 ${hint}` : ''}` };
          if (!admit(item, 0, false, linesUsed)) { queue.unshift(request); break; }
          results.push(item);
          continue;
        }
        const assembled = this.assembleBuildRead(state, entry);
        const resourceById = new Map(assembled.resources.map((resource) => [resource.resourceId, resource]));
        const buildRawItem = (lineCount: number): { item: Record<string, unknown>; itemReceipts: ReadReceiptRecord[] } => {
          const slice = assembled.lines.slice(request.offset, request.offset + lineCount);
          const winStart = request.offset + 1;
          const winEnd = request.offset + slice.length;
          const truncated = winEnd < assembled.lines.length;
          const segmentMap: Array<Record<string, unknown>> = [];
          const itemReceipts: ReadReceiptRecord[] = [];
          for (const segment of assembled.segments) {
            if (segment.outEnd < winStart || segment.outStart > winEnd) continue;
            const clippedStart = Math.max(segment.outStart, winStart);
            const clippedEnd = Math.min(segment.outEnd, winEnd);
            if (segment.resourceId) {
              const resource = resourceById.get(segment.resourceId)!;
              const resStart = segment.resStart! + (clippedStart - segment.outStart);
              const resEnd = segment.resStart! + (clippedEnd - segment.outStart);
              const returnedText = resource.lines.slice(resStart - 1, resEnd).join('\n');
              const readReceiptId = `rr_${crypto.randomBytes(9).toString('hex')}`;
              itemReceipts.push({
                readReceiptId,
                buildId: context.buildId ?? 'unknown',
                unitId: context.options.worker?.unitId ?? null,
                toolCallId: meta?.toolCallId ?? 'unknown',
                sourceSnapshotHash: entry.contentHash,
                resourceId: segment.resourceId,
                selector: { kind: 'read_range', lineStart: resStart, lineEnd: resEnd },
                returnedHash: contentResourceHash(returnedText),
                truncated,
              });
              segmentMap.push({ resourceId: segment.resourceId, outStart: clippedStart, outEnd: clippedEnd, resStart, resEnd, readReceiptId });
            } else {
              segmentMap.push({ derived: segment.derived ?? 'derived', outStart: clippedStart, outEnd: clippedEnd });
            }
          }
          return {
            item: {
              kind: 'raw',
              objToken: entry.objToken,
              title: entry.title,
              relPath: entry.relPath,
              offset: request.offset,
              returnedLines: slice.length,
              totalLines: assembled.lines.length,
              truncated,
              text: `<untrusted_source obj_token="${entry.objToken}" title="${escapeXml(entry.title)}">\n${slice.join('\n')}\n</untrusted_source>`,
              segmentMap,
            },
            itemReceipts,
          };
        };
        const hi = Math.max(0, Math.min(effLimit, assembled.lines.length - request.offset));
        let built = buildRawItem(hi);
        let chosenLines = hi;
        if (!admit(built.item, chosenLines, built.item.truncated as boolean, linesUsed + chosenLines) && hi > 1) {
          const fit = fitWindowByBytes(hi, TOOL_PAGE_SOFT_BUDGET_BYTES,
            (n) => docBytes([...results, buildRawItem(n).item], projectedCursorOf(n, request.offset + n < assembled.lines.length), linesUsed + n));
          chosenLines = Math.max(1, fit);
          built = buildRawItem(chosenLines);
          while (!admit(built.item, chosenLines, built.item.truncated as boolean, linesUsed + chosenLines) && chosenLines > 1) {
            chosenLines -= 1;
            built = buildRawItem(chosenLines);
          }
        }
        if (!admit(built.item, chosenLines, built.item.truncated as boolean, linesUsed + chosenLines)) {
          // R5-A：本页放不下但“空页+完整封套”下可读 → defer 到下一页
          //（nextCursor 续读，不误报超限、不丢行、回执含该行）。
          const aloneBytes = docBytes([built.item], cursorOf([request, ...queue]), linesUsed + chosenLines);
          if (chosenLines > 1 || aloneBytes <= TOOL_PAGE_HARD_CAP_BYTES) {
            queue.unshift(request);
            break;
          }
          // R5-B：空页完整封套下仍超硬上限 → 不可分单行按 UTF-8 码点边界
          // 行内分片续传：游标携带 lineCharOffset 无损拼回整行；不登记该行
          // 回执（分片不能作为证据引用，防引用未交付字节），续传必推进。
          const line = assembled.lines[request.offset] ?? '';
          const cps = [...line];
          const from = Math.min(request.lineCharOffset ?? 0, cps.length);
          const { lineCharOffset: _consumed, ...rest } = request;
          void _consumed;
          const contEntry = (end: number): BatchRequest => (end < cps.length
            ? { ...rest, offset: request.offset, lineCharOffset: end }
            : { ...rest, offset: request.offset + 1 });
          const chunkItem = (end: number): Record<string, unknown> => ({
            kind: 'raw', objToken: entry.objToken, title: entry.title, relPath: entry.relPath,
            offset: request.offset, returnedLines: 0, totalLines: assembled.lines.length,
            truncated: true,
            lineChunk: { line: request.offset + 1, charStart: from, charEnd: end, totalChars: cps.length },
            note: `该行 ${textBytes(line)} 字节超过单页硬上限（含 JSON 转义与元数据），按 UTF-8 码点边界分片交付，游标自动续传拼回整行；分片不登记该行读取回执、不可作为证据引用——精确短语用 raw_csv_find / raw_csv_cells 定位`,
            text: cps.slice(from, end).join(''),
          });
          const chunkFits = (end: number): boolean => end > from
            && (docBytes([...results, chunkItem(end)], cursorOf([...queue, contEntry(end)]), linesUsed) <= TOOL_PAGE_SOFT_BUDGET_BYTES
              || (results.length === 0 && docBytes([chunkItem(end)], cursorOf([...queue, contEntry(end)]), linesUsed) <= TOOL_PAGE_HARD_CAP_BYTES));
          let end = cps.length;
          if (!chunkFits(end)) {
            const span = cps.length - from;
            const fit = fitWindowByBytes(span, TOOL_PAGE_SOFT_BUDGET_BYTES,
              (n) => docBytes([...results, chunkItem(from + Math.max(n, 1))], cursorOf([...queue, contEntry(from + Math.max(n, 1))]), linesUsed));
            end = from + Math.max(1, fit);
            while (end > from + 1 && !chunkFits(end)) end -= 1;
          }
          if (!chunkFits(end)) {
            if (results.length > 0) { queue.unshift(request); break; }
            throw new ToolError('kb_read_batch_item_too_large',
              `raw ${entry.objToken} 第 ${request.offset + 1} 行分片无法装入空页输出预算；请改用 raw_search / raw_csv_find 定位短语`, 409);
          }
          results.push(chunkItem(end));
          if (end < cps.length || request.offset + 1 < assembled.lines.length) {
            queue.push(contEntry(end));
          }
          continue;
        }
        results.push(built.item);
        receipts.push(...built.itemReceipts);
        linesUsed += chosenLines;
        if (built.item.truncated) {
          queue.push({ ...request, offset: request.offset + chosenLines });
        }
      } else {
        const docPath = request.path!;
        try {
          validateStdDocPath(docPath);
        } catch (error) {
          const item = { kind: 'draft', path: docPath, error: error instanceof Error ? error.message : String(error) };
          if (!admit(item, 0, false, linesUsed)) { queue.unshift(request); break; }
          results.push(item);
          continue;
        }
        const target = path.join(state.stagingRoot, 'docs', docPath);
        if (!fs.existsSync(target)) {
          const item = { kind: 'draft', path: docPath, error: `草稿不存在: ${docPath}` };
          if (!admit(item, 0, false, linesUsed)) { queue.unshift(request); break; }
          results.push(item);
          continue;
        }
        const coordinates = draftEditCoordinates(fs.readFileSync(target, 'utf-8'));
        const buildDraftItem = (lineCount: number): Record<string, unknown> => {
          const slice = coordinates.paramLines.slice(request.offset, request.offset + lineCount);
          return {
            kind: 'draft',
            path: docPath,
            coordinateBasis: 'param',
            offset: request.offset,
            returnedLines: slice.length,
            totalLines: coordinates.paramLines.length,
            truncated: request.offset + slice.length < coordinates.paramLines.length,
            contentHash: contentResourceHash(coordinates.paramLines.join('\n')),
            text: slice.join('\n'),
            ...(request.includeDeclarations ? { declarations: this.renderDraftDeclarations(state, docPath, request.declarationClaimKey ?? null, request.declarationObjectKey ?? null) } : {}),
          };
        };
        const hi = Math.max(0, Math.min(effLimit, coordinates.paramLines.length - request.offset));
        let item = buildDraftItem(hi);
        let chosenLines = hi;
        if (!admit(item, chosenLines, item.truncated as boolean, linesUsed + chosenLines) && hi > 1) {
          const fit = fitWindowByBytes(hi, TOOL_PAGE_SOFT_BUDGET_BYTES,
            (n) => docBytes([...results, buildDraftItem(n)], projectedCursorOf(n, request.offset + n < coordinates.paramLines.length), linesUsed + n));
          chosenLines = Math.max(1, fit);
          item = buildDraftItem(chosenLines);
          while (!admit(item, chosenLines, item.truncated as boolean, linesUsed + chosenLines) && chosenLines > 1) {
            chosenLines -= 1;
            item = buildDraftItem(chosenLines);
          }
        }
        if (!admit(item, chosenLines, item.truncated as boolean, linesUsed + chosenLines)) {
          // R5-A：本页放不下但“空页+完整封套”下可读 → defer 到下一页。
          const aloneBytes = docBytes([item], cursorOf([request, ...queue]), linesUsed + chosenLines);
          if (chosenLines > 1 || aloneBytes <= TOOL_PAGE_HARD_CAP_BYTES) {
            queue.unshift(request);
            break;
          }
          // R5-B：空页完整封套下仍超硬上限。先区分驱动者：空文本+声明仍
          // 超限 → 声明原子不可分，报精确错误（不截断、不声称完整读取）；
          // 否则单行正文超限 → 按 UTF-8 码点边界行内分片续传（声明不随
          // 分片返回，note 引导单独按 declarationClaimKey 取），游标必推进。
          if (request.includeDeclarations) {
            const declOnly = buildDraftItem(0);
            if (docBytes([declOnly], cursorOf([request, ...queue]), linesUsed) > TOOL_PAGE_HARD_CAP_BYTES) {
              throw new ToolError('kb_read_batch_item_too_large',
                `draft ${docPath} 的声明（includeDeclarations）超出单页输出预算；请用 declarationClaimKey / declarationObjectKey 只取所需对象，或 draft_read 分页读正文`, 409);
            }
          }
          const line = coordinates.paramLines[request.offset] ?? '';
          const cps = [...line];
          const from = Math.min(request.lineCharOffset ?? 0, cps.length);
          const { lineCharOffset: _consumed, ...rest } = request;
          void _consumed;
          const contEntry = (end: number): BatchRequest => (end < cps.length
            ? { ...rest, offset: request.offset, lineCharOffset: end }
            : { ...rest, offset: request.offset + 1 });
          const chunkItem = (end: number): Record<string, unknown> => ({
            kind: 'draft', path: docPath, coordinateBasis: 'param',
            offset: request.offset, returnedLines: 0, totalLines: coordinates.paramLines.length,
            truncated: true,
            contentHash: contentResourceHash(coordinates.paramLines.join('\n')),
            lineChunk: { line: request.offset + 1, charStart: from, charEnd: end, totalChars: cps.length },
            note: `该行 ${textBytes(line)} 字节超过单页硬上限，按 UTF-8 码点边界分片交付，游标自动续传拼回整行${request.includeDeclarations ? '；声明未随分片返回，需要时用 declarationClaimKey / declarationObjectKey 单独读取' : ''}`,
            text: cps.slice(from, end).join(''),
          });
          const chunkFits = (end: number): boolean => end > from
            && (docBytes([...results, chunkItem(end)], cursorOf([...queue, contEntry(end)]), linesUsed) <= TOOL_PAGE_SOFT_BUDGET_BYTES
              || (results.length === 0 && docBytes([chunkItem(end)], cursorOf([...queue, contEntry(end)]), linesUsed) <= TOOL_PAGE_HARD_CAP_BYTES));
          let end = cps.length;
          if (!chunkFits(end)) {
            const span = cps.length - from;
            const fit = fitWindowByBytes(span, TOOL_PAGE_SOFT_BUDGET_BYTES,
              (n) => docBytes([...results, chunkItem(from + Math.max(n, 1))], cursorOf([...queue, contEntry(from + Math.max(n, 1))]), linesUsed));
            end = from + Math.max(1, fit);
            while (end > from + 1 && !chunkFits(end)) end -= 1;
          }
          if (!chunkFits(end)) {
            if (results.length > 0) { queue.unshift(request); break; }
            throw new ToolError('kb_read_batch_item_too_large',
              `draft ${docPath} 第 ${request.offset + 1} 行分片无法装入空页输出预算；请缩小读取范围后重试`, 409);
          }
          results.push(chunkItem(end));
          if (end < cps.length || request.offset + 1 < coordinates.paramLines.length) {
            queue.push(contEntry(end));
          }
          continue;
        }
        results.push(item);
        linesUsed += chosenLines;
        if (item.truncated) {
          queue.push({ ...request, offset: request.offset + chosenLines, includeDeclarations: false });
        }
      }
    }
    const nextCursor = cursorOf(queue);
    const payload = { results, nextCursor, linesUsed, budget: maxLines };
    const text = JSON.stringify(payload, null, 2);
    // R5 兑底断言（review-2 风险项：先定型再登记）——正常路径由 admit
    // 精确账本保证不达此处（唯一未投影增量是 break 时 unshift 回队的一个
    // 请求项，≤ ~1KB，在 2.5KB SOFT/HARD 裕量内）；若实现漂移到超限，
    // 先报错不返回，且**不登记回执**（杜绝“有回执而无交付”）。
    if (textBytes(text) > TOOL_PAGE_HARD_CAP_BYTES) {
      throw new ToolError('kb_read_batch_output_too_large',
        `响应最终字节数 ${textBytes(text)} 超出单页硬上限（含游标/封套膨胀）；请减少单次 requests 数量后重试`, 409);
    }
    if (receipts.length > 0) this.appendReadReceipts(state, receipts);
    return {
      content: [{ type: 'text', text }],
      details: { resources: results.length, linesUsed, nextCursor, receipts: receipts.length, contentBytes: textBytes(text) },
    };
  }

  /** kb_edit_doc（§7）：局部编辑——稳定定位/声明继承/结构化错误/审查失效；
   * 复用 writeDocCore 同一校验链（不绕开）；幂等与分配在 v2 包装层。 */
  private async toolKbEditDoc(context: InternalRunContext, args: Record<string, unknown>, meta?: ToolRequestMeta): Promise<ToolResult> {
    args = withAutoOperationId(args);
    const state = requireBuildState(context);
    this.assertNotReviewPhase(context);
    const docPath = requireString(args, 'path', 1, 600);
    validateStdDocPath(docPath);
    const operationId = requireString(args, 'operationId', 1, 200);
    const v2 = context.options.orchestration ?? null;
    let v2Info: { v2: OrchestrationV2Options; actor: NonNullable<ReturnType<BuildActorStore["lookupActor"]>>; operationId: string; payloadHash: string } | null = null;
    if (v2 && v2.credential === 'child') {
      const { actor } = this.requireV2Actor(context, meta);
      const payloadHash = canonicalPayloadHash(args, ['operationId', 'expectedContentHash', 'expectedDraftRevision']);
      // F06：幂等预检移入锁内（editOperation 首步）——锁外预检时并发同键
      // 调用会双双看到无回执，第二个持锁者不再重查、在已变更正文上二次
      // 编辑（重复改/锚点丢失）；与 kb_write_doc 的锁内预检对齐。
      v2Info = { v2, actor, operationId, payloadHash };
    }
    const plainTarget = path.join(state.stagingRoot, 'docs', docPath);
    if (!fs.existsSync(plainTarget) || !fs.statSync(plainTarget).isFile()) {
      throw new ToolError('not_found', `草稿不存在: ${docPath}（局部编辑只能改已有草稿；新建用 kb_write_doc）`, 404);
    }
    // v2（§4.4 硬验收）：从草稿读取到落盘记账整体置于同一受控锁链（与
    // kb_write_doc 同一把声明锁）——expectedContentHash 校验、补丁定位、
    // 最终提交与回执记账之间无并发窗口；锁内最终落盘前重检写入窗口。
    // 非 v2（旧模式未下发本工具；防御路径）保持直调，writeDocCore 自行加锁。
    const editOperation = async (): Promise<ToolResult> => {
    // F06：锁内幂等重查——排队期间同键同载荷已提交 → 重放原回执；
    // 同键异载荷 → kb_idempotency_conflict（v2Replay 语义不变，仅时机后移）。
    if (v2Info?.actor) {
      const replay = this.v2Replay(v2Info.v2, v2Info.actor.nativeTaskId, v2Info.operationId, v2Info.payloadHash);
      if (replay) return replay;
      // F06：崩溃重放第二层——v2 回执丢失（崩溃重启语义，新 store 从盘
      // 恢复而 receipts 未持久）时，声明幂等账本 calls（稳定键
      // v2_<task>_<operationId>，不依赖桥接随机 toolCallId）已登记 = 本
      // 操作正文已落盘。重放前必须核验载荷哈希（原子落盘时随 calls 条目
      // 记录）：同载荷才重放原结果；异载荷报幂等冲突（同键不可假成功）；
      // 旧账本缺哈希明确拒绝。必须在 expectedContentHash 校验之前（重试
      // 携带的是编辑前基准，正文已变，否则误报冲突）。
      const draftFile = path.join(state.stagingRoot, 'knowledge-draft.json');
      if (state.knowledgeDraft || fs.existsSync(draftFile)) {
        const pendingCalls = this.loadKnowledgeDraft(state).calls;
        const priorCall = pendingCalls[stableV2CallKey(v2Info.actor.nativeTaskId, operationId)];
        if (priorCall) {
          this.verifyCallsLedgerPayload(priorCall, operationId, v2Info.payloadHash);
          return {
            content: [{ type: 'text', text: `已重放局部编辑 ${docPath}（幂等重放，docId=${priorCall.docId}，draftRevision=${priorCall.draftRevision}）` }],
            details: {
              path: priorCall.path, docId: priorCall.docId, bytes: priorCall.bytes,
              idempotentReplay: true, draftRevision: priorCall.draftRevision,
              edit: { operationId, patches: [], affectedObjects: Object.keys(priorCall.objectIdMap ?? {}).length, inheritedDeclarations: true, callsLedgerReplay: true },
            },
          };
        }
      }
    }
    // v2（§4.2）：存在性与内容基准确认后再校验分配（未分配写入可重试）
    if (v2Info?.actor) {
      this.assertV2OutputAssignment(v2Info.v2, v2Info.actor.nativeTaskId, docPath);
    }
    const coordinates = draftEditCoordinates(fs.readFileSync(resolveInside(path.join(state.stagingRoot, 'docs'), docPath, 'read'), 'utf-8'));
    if (typeof args.expectedContentHash === 'string' && args.expectedContentHash) {
      if (contentResourceHash(coordinates.paramLines.join('\n')) !== args.expectedContentHash) {
        throw new ToolError('kb_edit_conflict', `expectedContentHash 与当前草稿不一致（草稿已被修改；请 draft_read 重读后重提）`, 409);
      }
    }
    // 顺序应用补丁（后续补丁在前一补丁产生的文本上定位）
    const patchInputs = args.patches === undefined ? [] : requireArray(args, 'patches');
    const evidenceClaimsAdd = args.evidenceClaimsAdd === undefined ? [] : requireArray(args, 'evidenceClaimsAdd');
    const evidenceSelectorUpdates = args.evidenceSelectorUpdates === undefined ? [] : requireArray(args, 'evidenceSelectorUpdates');
    const coverageUpdates = args.coverageUpdates === undefined ? [] : requireArray(args, 'coverageUpdates');
    const mergeInputs = args.objectMerges === undefined ? [] : requireArray(args, 'objectMerges');
    // P1.1a（W3）：retireObjects 清退失效来源遗留对象；pruneMissingSources 剔除
    // 标准头中已不在快照的来源。两者都是「声明增量」，与 patches 省略/空数组
    // 组合成纯声明模式（P1.2：不替换正文，只改声明）。
    const retireInputs = args.retireObjects === undefined ? [] : requireArray(args, 'retireObjects');
    const pruneMissingSources = args.pruneMissingSources === true;
    if (patchInputs.length > 50 || evidenceClaimsAdd.length > 50 || evidenceSelectorUpdates.length > 80 || coverageUpdates.length > 20 || mergeInputs.length > 20 || retireInputs.length > 50
      || (patchInputs.length === 0 && evidenceClaimsAdd.length === 0 && evidenceSelectorUpdates.length === 0 && coverageUpdates.length === 0 && mergeInputs.length === 0
        && retireInputs.length === 0 && !pruneMissingSources)) {
      // WP-E（E2）：evidenceSelectorUpdates 上限 20→80（与 spec 同步）——增量
      // 文档可携带 40+ 条继承证据需批量重定位；原子语义不变。
      throw new ToolError('invalid_request', 'patches、evidenceClaimsAdd、evidenceSelectorUpdates、coverageUpdates 与 objectMerges 至少一项非空，且分别不超过 50/50/80/20/20 项（retireObjects ≤50；只改声明不改正文时 patches 可省略或为空数组）');
    }
    // P1.2（W3）：coverageUpdates.itemIds 批量同去向展开（itemId XOR itemIds，服务端校验）。
    const expandedCoverageUpdates = expandCoverageItemIdsAll(coverageUpdates);
    const objectMerges: Array<{ fromObjectId: string; toObjectId: string; reason: string }> = [];
    if (mergeInputs.length > 0) {
      const draft = this.loadKnowledgeDraft(state);
      const seen = new Set<string>();
      for (const [index, raw] of mergeInputs.entries()) {
        const input = asRecord(raw);
        if (!input) throw new ToolError('invalid_request', `objectMerges[${index}] 必须是对象`);
        const fromObjectId = requireString(input, 'fromObjectId', 1, 200);
        const toObjectId = requireString(input, 'toObjectId', 1, 200);
        const reason = requireString(input, 'reason', 4, 500);
        if (fromObjectId === toObjectId || seen.has(fromObjectId)) {
          throw new ToolError('kb_object_merge_invalid', `objectMerges[${index}] 对象相同或来源重复`, 409);
        }
        seen.add(fromObjectId);
        const from = draft.objects.find((object) => !object.tombstone && object.objectId === fromObjectId
          && object.canonical?.path === docPath);
        const to = draft.objects.find((object) => !object.tombstone && object.objectId === toObjectId);
        if (!from || !to) throw new ToolError('kb_object_merge_invalid', `合并对象必须是本篇现有对象与已登记后继对象: ${fromObjectId} → ${toObjectId}`, 409);
        if (draft.relations.some((relation) => relation.toObjectId === fromObjectId && relation.fromObjectId !== fromObjectId)
          || draft.presentations.some((presentation) => presentation.targetObjectId === fromObjectId && presentation.ownerObjectId !== fromObjectId)) {
          throw new ToolError('kb_object_merge_invalid', `对象 ${fromObjectId} 被其他对象关系或呈现引用；请先处理引用，不能自动合并`, 409);
        }
        const successorSources = new Set(draft.evidence.filter((evidence) => evidence.objectId === toObjectId)
          .map((evidence) => evidence.sourceRef.sourceId));
        if (successorSources.size === 0 || !draft.evidence.some((evidence) => evidence.objectId === fromObjectId
          && successorSources.has(evidence.sourceRef.sourceId))
          || draft.coverage.some((item) => item.targetObjectIds.includes(fromObjectId)
            && !successorSources.has(item.sourceRef.sourceId))) {
          throw new ToolError('kb_object_merge_invalid', `对象 ${fromObjectId} 与后继 ${toObjectId} 缺少共同来源证据，不能自动转移覆盖项`, 409);
        }
        objectMerges.push({ fromObjectId, toObjectId, reason });
      }
    }
    // P1.1a（W3）：retireObjects 校验——对象须属本篇；其证据来源必须全部不在
    // 当前构建快照内（或已无任何证据 = 支撑已移除，reason 说明依据）；其他
    // 文档对象的关系/呈现入边不能由本篇写入移除 → 拒绝并提示先处理引用。
    const retiredObjects: Array<{ objectId: string; objectKey: string; reason: string; evidenceCount: number }> = [];
    const retiredIds = new Set<string>();
    if (retireInputs.length > 0) {
      const draft = this.loadKnowledgeDraft(state);
      const docObjectIds = new Set(draft.objects.filter((object) => !object.tombstone && object.canonical?.path === docPath).map((object) => object.objectId));
      const seen = new Set<string>();
      for (const [index, raw] of retireInputs.entries()) {
        const input = asRecord(raw);
        if (!input) throw new ToolError('invalid_request', `retireObjects[${index}] 必须是对象`);
        const objectKey = requireString(input, 'objectKey', 1, 200);
        const reason = requireString(input, 'reason', 1, 500).trim();
        if (!reason) throw new ToolError('invalid_request', `retireObjects[${index}].reason 不能为空白`);
        const objectId = draft.clientKeys[objectKey] ?? objectKey;
        if (seen.has(objectId)) throw new ToolError('invalid_request', `retireObjects 对象重复: ${objectKey}`);
        seen.add(objectId);
        const object = draft.objects.find((candidate) => !candidate.tombstone && candidate.objectId === objectId && candidate.canonical?.path === docPath);
        if (!object) throw new ToolError('kb_object_retire_invalid', `retireObjects[${index}] 对象不属于草稿 ${docPath}: ${objectKey}`, 409);
        const evidences = draft.evidence.filter((evidence) => evidence.objectId === objectId);
        const liveSources = [...new Set(evidences.map((evidence) => evidence.sourceRef.sourceId).filter((sourceId) => state.snapshot.has(sourceId)))];
        if (liveSources.length > 0) {
          throw new ToolError('kb_object_retire_invalid',
            `对象 ${objectKey} 仍有来源在当前构建快照内（${liveSources.join('、')}）的证据支撑，不能清退；内容过时请改正文，或用 objectMerges 并入后继对象`, 409);
        }
        const externalRelation = draft.relations.find((relation) => relation.toObjectId === objectId && !docObjectIds.has(relation.fromObjectId));
        const externalPresentation = draft.presentations.find((presentation) => presentation.targetObjectId === objectId && !docObjectIds.has(presentation.ownerObjectId));
        if (externalRelation || externalPresentation) {
          throw new ToolError('kb_object_retire_invalid',
            `对象 ${objectKey} 被其他文档的对象关系或呈现引用（${externalRelation ? `关系 ${externalRelation.fromObjectId}→${objectId}` : `呈现 ${externalPresentation!.ownerObjectId}→${objectId}`}）；请先在所属文档处理引用，不能在本篇清退`, 409);
        }
        retiredIds.add(objectId);
        retiredObjects.push({ objectId, objectKey, reason, evidenceCount: evidences.length });
      }
    }
    let current = [...coordinates.paramLines];
    const applied: Array<{ startLine: number; endLine: number; newLineCount: number; anchor: string }> = [];
    for (const [index, raw] of patchInputs.entries()) {
      const input = asRecord(raw);
      if (!input) throw new ToolError('invalid_request', `patches[${index}] 必须是对象`);
      const anchor = asRecord(input.anchor);
      if (!anchor) throw new ToolError('invalid_request', `patches[${index}].anchor 必须是对象`);
      const newText = typeof input.newText === 'string' ? input.newText : requireString(input, 'newText', 1, 2_000_000);
      const newLines = newText.split('\n');
      let startLine = 0;
      let endLine = 0;
      const kind = anchor.kind;
      if (kind === 'exact_text') {
        const oldText = requireString(anchor, 'oldText', 1, 200_000);
        const joined = current.join('\n');
        const hits: number[] = [];
        let cursor = 0;
        while (cursor <= joined.length) {
          const at = joined.indexOf(oldText, cursor);
          if (at < 0) break;
          hits.push(at);
          cursor = at + 1;
        }
        if (hits.length === 0) {
          throw new ToolError('kb_edit_anchor_not_found', `patches[${index}] oldText 未命中（正文可能已修改；请 draft_read 重读后重提）`, 409);
        }
        const occurrence = anchor.occurrence === undefined ? 1 : optionalInt(anchor, 'occurrence', 1, 1, 1000);
        if (hits.length > 1 && anchor.occurrence === undefined) {
          throw new ToolError('kb_edit_anchor_ambiguous', `patches[${index}] oldText 命中 ${hits.length} 处（行 ${hits.map((at) => joined.slice(0, at).split('\n').length).join(', ')}）；请扩大上下文使其唯一或用 occurrence 指定`, 409);
        }
        if (occurrence > hits.length) {
          throw new ToolError('kb_edit_anchor_not_found', `patches[${index}] occurrence=${occurrence} 超出命中数 ${hits.length}`, 409);
        }
        const at = hits[occurrence - 1]!;
        // F04：字符区间精确替换——只动 oldText 命中的字符，行内前后缀与
        // 多行边界内容一律保全（此前按起止行整行 splice，会把同行未选中的
        // prefix/suffix 一并删除）。applied 坐标供声明平移（shiftBodyRange）
        // 使用：旧行区间 = 命中首行..末行，新行数 = 前缀+newText+后缀的行数。
        const before = joined.slice(0, at);
        const after = joined.slice(at + oldText.length);
        const hitStartLine = before.split('\n').length;
        const hitEndLine = hitStartLine + oldText.split('\n').length - 1;
        const spanPrefix = before.slice(before.lastIndexOf('\n') + 1);
        const nextBreak = after.indexOf('\n');
        const spanSuffix = after.slice(0, nextBreak < 0 ? after.length : nextBreak);
        const spanLineCount = (spanPrefix + newText + spanSuffix).split('\n').length;
        current = (before + newText + after).split('\n');
        applied.push({ startLine: hitStartLine, endLine: hitEndLine, newLineCount: spanLineCount, anchor: `${kind}` });
        continue;
      } else if (kind === 'heading_body') {
        const headingPath = optStrArray(anchor, 'headingPath');
        if (!headingPath || headingPath.length === 0) throw new ToolError('invalid_request', `patches[${index}].headingPath 必填`);
        const occurrence = anchor.occurrence === undefined ? 1 : optionalInt(anchor, 'occurrence', 1, 1, 1000);
        const resolved = resolveHeadingBodyRange(current, headingPath, occurrence);
        if (!resolved) {
          throw new ToolError('kb_edit_anchor_not_found', `patches[${index}] headingPath 未命中: ${headingPath.join(' > ')}#${occurrence}`, 409);
        }
        startLine = resolved.startLine;
        endLine = resolved.endLine;
      } else if (kind === 'line_range') {
        startLine = optionalInt(anchor, 'startLine', 1, 1, 10_000_000);
        endLine = optionalInt(anchor, 'endLine', startLine, startLine, 10_000_000);
      } else {
        throw new ToolError('invalid_request', `patches[${index}].anchor.kind 非法: ${String(kind)}`);
      }
      if (startLine < 1 || endLine > current.length || startLine > endLine) {
        throw new ToolError('invalid_request', `patches[${index}] 区间越界（1..${current.length}，请求 ${startLine}..${endLine}）`);
      }
      current = [...current.slice(0, startLine - 1), ...newLines, ...current.slice(endLine)];
      applied.push({ startLine, endLine, newLineCount: newLines.length, anchor: `${kind}` });
    }
    // writeDocCore appends one terminal newline. Evidence-only edits must not
    // accumulate an extra blank line on every metadata revision.
    const newMarkdown = patchInputs.length === 0 && current.at(-1) === ''
      ? current.slice(0, -1).join('\n')
      : current.join('\n');
    // 元数据继承（缺省沿用；summary 无源时必须显式提供）
    const summary = args.summaryUpdate !== undefined
      ? requireString(args, 'summaryUpdate', 1, 400)
      : state.docMeta?.get(docPath)?.summary;
    if (!summary) {
      throw new ToolError('kb_edit_metadata_missing', `无法继承 ${docPath} 的摘要（docMeta 缺失，常见于恢复后首编）；请传 summaryUpdate`, 400);
    }
    const tags = args.tagsUpdate !== undefined
      ? requireArray(args, 'tagsUpdate').filter((tag): tag is string => typeof tag === 'string').slice(0, 20)
      : state.docMeta?.get(docPath)?.tags ?? [];
    const sourcesAppend = args.sourcesAppend === undefined ? [] : requireArray(args, 'sourcesAppend');
    if (sourcesAppend.length && !sourcesAppend.every((source): source is string => typeof source === 'string')) {
      throw new ToolError('invalid_request', 'sourcesAppend 必须是字符串数组');
    }
    // P1.1a（W3）：pruneMissingSources（或本次有 retireObjects 时自动）剔除已不在
    // 快照内的头部来源；至少保留一个有效来源（writeDocCore 要求 sources 非空且全在快照）。
    const allSources = [...new Set([...coordinates.sources, ...(sourcesAppend as string[])])];
    const missingSources = allSources.filter((source) => !state.snapshot.has(source));
    const pruneSources = (pruneMissingSources || retiredObjects.length > 0) && missingSources.length > 0;
    const sources = pruneSources ? allSources.filter((source) => state.snapshot.has(source)) : allSources;
    if (pruneSources && sources.length === 0) {
      throw new ToolError('invalid_request', `pruneMissingSources 后 ${docPath} 没有任何仍在快照内的来源（已失效：${missingSources.join('、')}）；请用 sourcesAppend 追加有效来源或改写整篇`);
    }
    const prunedSources = pruneSources ? missingSources : [];
    const inheritedDeclarations = this.inheritDeclarationsForEdit(state, docPath,
      applied.map(({ startLine, endLine, newLineCount }) => ({ startLine, endLine, newLineCount })),
      new Set([...objectMerges.map((merge) => merge.fromObjectId), ...retiredIds]), retiredIds);
    const inheritedCoverage: Array<Record<string, unknown>> = [];
    const restatedCoverageIds = new Set<string>();
    if (expandedCoverageUpdates.length > 0) {
      const draft = this.loadKnowledgeDraft(state);
      const seen = new Set<string>();
      for (const update of expandedCoverageUpdates) {
        const itemId = requireString(update, 'itemId', 1, 200);
        if (seen.has(itemId)) throw new ToolError('invalid_request', `coverageUpdates.itemId 重复: ${itemId}`);
        seen.add(itemId);
        const old = draft.coverage.find((item) => item.itemId === itemId);
        if (!old) throw new ToolError('kb_coverage_invalid', `覆盖项不存在: ${itemId}`);
        if (!coordinates.sources.includes(old.sourceRef.sourceId))
          throw new ToolError('kb_coverage_invalid', `覆盖项 ${itemId} 不属于草稿 ${docPath} 的来源`);
        if (!state.snapshot.has(old.sourceRef.sourceId))
          throw new ToolError('invalid_request', `覆盖项 ${itemId} 的来源 ${old.sourceRef.sourceId} 已不在构建快照内，不能重述；该覆盖项将随来源剔除（pruneMissingSources）一并移除`);
        if (update.sourceId !== undefined && update.sourceId !== old.sourceRef.sourceId)
          throw new ToolError('kb_coverage_invalid', `覆盖项 ${itemId} 的来源不可变`);
        if (update.category !== undefined && update.category !== old.category)
          throw new ToolError('kb_coverage_invalid', `覆盖项 ${itemId} 的分类不可变`);
        const disposition = requireString(update, 'disposition', 1, 40);
        if (old.importance === 'important' && old.disposition === 'mapped'
          && old.targetObjectIds.length > 0 && disposition === 'excluded_nonknowledge') {
          throw new ToolError('kb_coverage_invalid', `覆盖项 ${itemId} 已映射重要知识，不能用 excluded_nonknowledge 绕过对象归属；重复对象请用 objectMerges 转移映射，真正来源更正须在重新审查中处理`, 409);
        }
        const targetKeys = update.targetKeys === undefined ? old.targetObjectIds : optStrArray(update, 'targetKeys') ?? [];
        for (const key of targetKeys) {
          const id = draft.clientKeys[key] ?? key;
          if (!draft.objects.some((object) => !object.tombstone && object.objectId === id && object.canonical?.path === docPath))
            throw new ToolError('kb_coverage_invalid', `覆盖项 ${itemId} 的目标对象不属于草稿 ${docPath}: ${key}`);
        }
        inheritedCoverage.push({
          itemId, sourceId: old.sourceRef.sourceId, category: old.category,
          importance: update.importance ?? old.importance,
          disposition,
          ...((update.targetKeys !== undefined || disposition === 'mapped')
            ? { targetKeys } : {}),
          ...((update.reason !== undefined || disposition === 'excluded_template' || disposition === 'excluded_nonknowledge' || disposition === 'unresolved')
            ? { reason: update.reason ?? old.reason } : {}),
        });
      }
      for (const itemId of seen) restatedCoverageIds.add(itemId);
    }
    // P1.1a（W3）：清退对象的覆盖映射清理——引用被清退对象的覆盖项按原 itemId
    // 重述：targetObjectIds 去掉已清退 ID；mapped 项去掉后无目标 → 转
    // unresolved（去向待重新裁定，reason 记录清退依据），避免门禁悬空拒绝。
    let cleanedCoverageTargets = 0;
    if (retiredIds.size > 0) {
      const draft = this.loadKnowledgeDraft(state);
      for (const item of draft.coverage) {
        if (restatedCoverageIds.has(item.itemId)) continue;
        const dangling = item.targetObjectIds.filter((id) => retiredIds.has(id));
        if (dangling.length === 0) continue;
        if (!state.snapshot.has(item.sourceRef.sourceId)) continue; // 来源已失效：由 writeDocCore 随来源丢弃
        const remaining = item.targetObjectIds.filter((id) => !retiredIds.has(id));
        cleanedCoverageTargets += dangling.length;
        if (item.disposition === 'mapped' && remaining.length === 0) {
          inheritedCoverage.push({
            itemId: item.itemId, sourceId: item.sourceRef.sourceId, category: item.category,
            importance: item.importance, disposition: 'unresolved',
            reason: `支撑对象已清退（${dangling.map((id) => retiredObjects.find((entry) => entry.objectId === id)?.reason ?? '').join('；')}）；去向待重新裁定`,
          });
          continue;
        }
        inheritedCoverage.push({
          itemId: item.itemId, sourceId: item.sourceRef.sourceId, category: item.category,
          importance: item.importance, disposition: item.disposition,
          ...(item.disposition === 'mapped' ? { targetKeys: remaining } : {}),
          ...(item.reason !== undefined ? { reason: item.reason } : {}),
        });
      }
    }
    if (evidenceSelectorUpdates.length > 0) {
      const evidenceInputs = inheritedDeclarations.evidenceClaims as Array<Record<string, unknown>> | undefined;
      if (!evidenceInputs) throw new ToolError('invalid_request', '草稿没有可更新的证据声明');
      const draft = this.loadKnowledgeDraft(state);
      const keyById = new Map(Object.entries(draft.evidenceKeys).map(([key, id]) => [id, key]));
      const seen = new Set<string>();
      for (const [index, raw] of evidenceSelectorUpdates.entries()) {
        const update = asRecord(raw);
        if (!update) throw new ToolError('invalid_request', `evidenceSelectorUpdates[${index}] 必须是对象`);
        const evidenceId = requireString(update, 'evidenceId', 1, 200);
        if (seen.has(evidenceId)) throw new ToolError('invalid_request', `evidenceSelectorUpdates.evidenceId 重复: ${evidenceId}`);
        seen.add(evidenceId);
        const key = keyById.get(evidenceId) ?? evidenceId;
        const target = evidenceInputs.find((item) => item.clientKey === key);
        if (!target) throw new ToolError('invalid_request', `证据 ${evidenceId} 不属于草稿 ${docPath}`);
        // 只允许替换 selector。来源、对象和断言身份由原声明继承；新的
        // 行列范围仍由 writeDocCore 使用冻结资源与当前读回执重新校验。
        target.selector = parseSelector(update.selector);
        delete target.readReceiptId;
        if (update.readReceiptId !== undefined) {
          target.readReceiptId = requireString(update, 'readReceiptId', 1, 200);
        }
      }
    }
    if (evidenceClaimsAdd.length > 0) {
      const objectInputs = inheritedDeclarations.objects as Array<Record<string, unknown>> | undefined;
      if (!objectInputs?.length) throw new ToolError('invalid_request', `草稿 ${docPath} 没有可追加证据的本篇对象`);
      const draft = this.loadKnowledgeDraft(state);
      const objectKeys = new Set(objectInputs.flatMap((object) =>
        [object.clientKey, draft.clientKeys[String(object.clientKey)]]
          .filter((value): value is string => typeof value === 'string')));
      for (const [index, raw] of evidenceClaimsAdd.entries()) {
        const input = asRecord(raw);
        if (!input) throw new ToolError('invalid_request', `evidenceClaimsAdd[${index}] 必须是对象`);
        const objectKey = requireString(input, 'objectKey', 1, 200);
        if (!objectKeys.has(objectKey)) throw new ToolError('invalid_request', `evidenceClaimsAdd[${index}] 的 objectKey 不属于草稿 ${docPath}: ${objectKey}`);
      }
      const existing = inheritedDeclarations.evidenceClaims as Array<Record<string, unknown>> | undefined;
      inheritedDeclarations.evidenceClaims = [...(existing ?? []), ...evidenceClaimsAdd];
    }
    const writeArgs: Record<string, unknown> = {
      path: docPath,
      title: args.titleUpdate !== undefined ? requireString(args, 'titleUpdate', 1, 300) : coordinates.title,
      markdown: newMarkdown,
      summary,
      sources,
      ...(tags.length ? { tags } : {}),
      // 声明继承：未变声明自动平移；受影响对象重算哈希（payload 变化 → revision+1）
      ...inheritedDeclarations,
      ...(inheritedCoverage.length ? { coverageUpdates: inheritedCoverage } : {}),
      ...(args.expectedDraftRevision !== undefined ? { expectedDraftRevision: optionalInt(args, 'expectedDraftRevision', 0, 0, 1_000_000_000) } : {}),
    };
    const normalizedWriteArgs = normalizeKbWriteDocArgs(
      writeArgs,
      new Set(Object.keys(this.loadKnowledgeDraft(state).evidenceKeys)),
    );
    if (evidenceClaimsAdd.length > 0) {
      const additions = (normalizedWriteArgs.evidenceClaims as Array<Record<string, unknown>>).slice(-evidenceClaimsAdd.length);
      for (const [index, addition] of additions.entries()) {
        const sourceId = asRecord(addition.sourceRef)?.sourceId;
        if (typeof sourceId !== 'string' || !sources.includes(sourceId)) {
          throw new ToolError('kb_evidence_unresolved',
            `evidenceClaimsAdd[${index}] 的来源不属于 ${docPath}；请先用 sourcesAppend 追加来源`, 409);
        }
      }
    }
    // 同一校验链（header/来源/正文策略/声明解引用/原子写），声明的
    // knowledge-draft 幂等用稳定键（v2 任务内 operationId 唯一）：崩溃后
    // 重放两层互补（calls 账本 + v2 回执账本）。
    const editMeta: ToolRequestMeta = {
      ...(meta ?? {}),
      // F06：v2 声明幂等账本（calls）用稳定键 v2_<task>_<operationId>——
      // 桥接每次调用的 toolCallId 是随机 ID，回执丢失后的崩溃重放不能落
      // 在随机键上（与 kb_write_doc 的 stableMeta 同口径）；非 v2 保持原
      // 语义（调用侧 toolCallId 优先，缺省 edit_<operationId>）。
      toolCallId: v2Info?.actor
        ? stableV2CallKey(v2Info.actor.nativeTaskId, operationId)
        : (meta?.toolCallId ?? `edit_${operationId}`),
    };
    const result = await this.writeDocCore(context, normalizedWriteArgs, editMeta, {
      ...(v2Info?.actor
        ? {
          lockHeld: true,
          recheck: () => this.assertV2WriteWindow(v2Info.v2, v2Info.actor!.nativeTaskId, meta, docPath),
          idempotency: { payloadHash: v2Info.payloadHash },
          objectMerges,
        }
        : { objectMerges }),
    });
    const affectedObjects = (writeArgs.objects as Array<Record<string, unknown>> | undefined)?.length ?? 0;
    const enriched: ToolResult = {
      content: result.content,
      details: {
        ...(result.details ?? {}),
        edit: { operationId, patches: applied, affectedObjects, inheritedDeclarations: affectedObjects > 0,
          evidenceAdded: evidenceClaimsAdd.length,
          objectMerges: objectMerges.map(({ fromObjectId, toObjectId, reason }) => ({ fromObjectId, toObjectId, reason })),
          ...(retiredObjects.length
            ? { retiredObjects: retiredObjects.map(({ objectKey, reason, evidenceCount }) => ({ objectKey, reason, evidenceCount })), cleanedCoverageTargets } : {}),
          ...(prunedSources.length ? { prunedSources } : {}),
          ...(patchInputs.length === 0 ? { declarationOnly: true } : {}) },
      },
    };
    if (v2Info?.actor) {
      this.v2RecordReceipt({ v2: v2Info.v2, nativeTaskId: v2Info.actor!.nativeTaskId, kind: 'edit_doc', operationId: v2Info.operationId, payloadHash: v2Info.payloadHash, paths: [docPath], result: enriched, invalidateReviews: true, subjectState: state });
    }
    return enriched;
    };
    return v2Info?.actor
      ? this.withKnowledgeDeclarationLock(state, editOperation)
      : editOperation();
  }

  /** draft 声明提取（draft_read 与 kb_read_batch 共用；坐标=参数坐标）。 */
  private renderDraftDeclarations(state: BuildRunState, docPath: string, claimKey: string | null = null, objectKey: string | null = null): Record<string, unknown> | null {
    const draftFile = path.join(state.stagingRoot, 'knowledge-draft.json');
    if (!state.knowledgeDraft && !fs.existsSync(draftFile)) return null;
    const draft = this.loadKnowledgeDraft(state);
    const keysById = new Map(Object.entries(draft.clientKeys).map(([key, id]) => [id, key]));
    const objects = draft.objects.filter((object) => !object.tombstone && object.canonical?.path === docPath
      && (!claimKey || object.claims.some((claim) => claim.claimKey === claimKey))
      && (!objectKey || object.objectId === objectKey || keysById.get(object.objectId) === objectKey));
    const ids = new Set(objects.map((object) => object.objectId));
    const result = {
      draftRevision: draft.docs[docPath]?.revision ?? 0,
      objects: objects.map((object) => ({
        clientKey: keysById.get(object.objectId) ?? object.objectId,
        objectId: object.objectId,
        type: object.type,
        title: object.title,
        aliases: object.aliases,
        domainIds: object.domainIds,
        familyKey: object.familyKey,
        variantKey: object.variantKey,
        scopeKey: object.scopeKey,
        scopeText: object.scopeText,
        bodyRange: object.canonical?.bodyRange,
        claims: object.claims.filter((claim) => !claimKey || claim.claimKey === claimKey)
          .map((claim) => ({ claimKey: claim.claimKey, riskCategory: claim.riskCategory, bodyRange: claim.bodyRange, evidenceIds: claim.evidenceIds })),
      })),
      evidence: draft.evidence.filter((item) => ids.has(item.objectId) && (!claimKey || item.claimKey === claimKey)),
      presentations: claimKey ? [] : draft.presentations.filter((item) => ids.has(item.ownerObjectId)),
      relations: claimKey ? [] : draft.relations.filter((item) => ids.has(item.fromObjectId)),
    };
    if (claimKey || objectKey || JSON.stringify(result).length <= 18_000) return result;
    // Pi may redirect oversized MCP output to a temporary file outside a
    // child's read envelope. Return a bounded index; callers can retrieve one
    // object's full declarations with declarationObjectKey.
    return {
      draftRevision: result.draftRevision,
      summaryOnly: true,
      objectCount: result.objects.length,
      evidenceCount: result.evidence.length,
      presentationCount: result.presentations.length,
      relationCount: result.relations.length,
      objects: result.objects.map((object) => ({
        clientKey: object.clientKey,
        objectId: object.objectId,
        title: object.title,
        claimKeys: object.claims.map((claim) => claim.claimKey),
      })),
      nextAction: '用 includeDeclarations=true + declarationObjectKey=<clientKey 或 objectId> 逐对象读取完整声明；正文用 offset/limit 分页读取',
    };
  }

  /** kb_edit_doc 声明继承（§7）：server 继承未变声明并平移坐标；
   * 受影响对象由 writeDocCore 重算 payloadHash（内容变 → revision+1）。 */
  private inheritDeclarationsForEdit(
    state: BuildRunState,
    docPath: string,
    patches: Array<{ startLine: number; endLine: number; newLineCount: number }>,
    excludedObjectIds: ReadonlySet<string> = new Set(),
    /** P1.1a（W3）：被清退对象——本篇其余对象指向它们的关系/呈现入边一并移除 */
    dropReferencesTo: ReadonlySet<string> = new Set(),
  ): Record<string, unknown> {
    const draftFile = path.join(state.stagingRoot, 'knowledge-draft.json');
    if (!state.knowledgeDraft && !fs.existsSync(draftFile)) return {};
    const draft = this.loadKnowledgeDraft(state);
    const objects = draft.objects.filter((object) => !object.tombstone && object.canonical?.path === docPath
      && !excludedObjectIds.has(object.objectId));
    if (objects.length === 0) return {};
    const ids = new Set(objects.map((object) => object.objectId));
    const keysById = new Map<string, string>();
    for (const [key, id] of Object.entries(draft.clientKeys)) {
      if (ids.has(id) && !keysById.has(id)) keysById.set(id, key);
    }
    const evidenceKeyById = new Map<string, string>();
    for (const [key, id] of Object.entries(draft.evidenceKeys)) evidenceKeyById.set(id, key);
    const refOf = (objectId: string): string => keysById.get(objectId) ?? objectId;
    const shift = (range: BodyRange): BodyRange => shiftBodyRange(range, patches);
    const objectInputs = objects.map((object) => ({
      clientKey: keysById.get(object.objectId) ?? object.objectId,
      type: object.type,
      title: object.title,
      ...(object.aliases && object.aliases.length ? { aliases: object.aliases } : {}),
      ...(object.domainIds && object.domainIds.length ? { domainIds: object.domainIds } : {}),
      familyKey: object.familyKey,
      variantKey: object.variantKey,
      scopeKey: object.scopeKey,
      scopeText: object.scopeText,
      bodyRange: shift(object.canonical!.bodyRange),
      claims: object.claims.map((claim) => ({
        claimKey: claim.claimKey,
        ...(claim.riskCategory === 'high' ? { riskCategory: 'high' as const } : {}),
        bodyRange: shift(claim.bodyRange),
      })),
    }));
    // P1.1a（W3）：来源已不在构建快照内的继承证据无法再验证（resourcesFor 会拒绝），
    // 随 pruneMissingSources / retireObjects 一并丢弃；对象保留为零证据，可凭理由清退或补证。
    const evidence = draft.evidence.filter((item) => ids.has(item.objectId) && state.snapshot.has(item.sourceRef.sourceId));
    // F01（W5）：存活关系的依据证据同步剔除因来源失效而被清理的悬空证据 ID。
    // 本篇对象在 kb_edit_doc 中全部重申，其证据以上方继承的 evidenceClaims 为准
    // （失效源证据已丢弃，writeDocCore 同步删除其 evidenceKeys 登记）；他篇对象的
    // 证据虽仍留在草稿，但来源已失效者同样不可验证，不计入有效集合。剔除后无证据
    // 的关系保留（schema 不要求关系至少 1 条证据）；模型显式传入的无效 evidenceKeys
    // 仍由 writeDocCore 严格拒绝。
    const evidenceInputs = evidence.map((item) => ({
      clientKey: evidenceKeyById.get(item.evidenceId) ?? item.evidenceId,
      objectKey: refOf(item.objectId),
      claimKey: item.claimKey,
      sourceRef: { sourceId: item.sourceRef.sourceId, resourceId: item.sourceRef.resourceId },
      selector: item.selector,
      role: item.role,
      nature: item.nature,
      ...(item.readReceiptId ? { readReceiptId: item.readReceiptId } : {}),
    }));
    const presentationInputs = draft.presentations
      .filter((item) => ids.has(item.ownerObjectId) && item.kind !== 'canonical'
        && !(item.targetObjectId && dropReferencesTo.has(item.targetObjectId)))
      .map((item) => ({
        ownerKey: refOf(item.ownerObjectId),
        kind: item.kind,
        ...(item.targetObjectId ? { targetKey: refOf(item.targetObjectId) } : {}),
        ...(item.bodyRange ? { bodyRange: shift(item.bodyRange) } : {}),
        ...(item.targetRevision !== undefined ? { targetRevision: item.targetRevision } : {}),
        ...(item.summaryBasis ? { summaryBasis: item.summaryBasis } : {}),
        ...(item.fragmentKey ? { fragmentKey: item.fragmentKey } : {}),
      }));
    const validEvidenceIds = new Set(evidence.map((item) => item.evidenceId));
    for (const item of draft.evidence) {
      if (!ids.has(item.objectId) && state.snapshot.has(item.sourceRef.sourceId)) validEvidenceIds.add(item.evidenceId);
    }
    const relationInputs = draft.relations
      .filter((item) => ids.has(item.fromObjectId) && !dropReferencesTo.has(item.toObjectId))
      .map((item) => {
        const evidenceIds = item.evidenceIds.filter((id) => validEvidenceIds.has(id));
        return {
          fromKey: refOf(item.fromObjectId),
          toKey: refOf(item.toObjectId),
          type: item.type,
          scopeKey: item.scopeKey,
          ...(evidenceIds.length ? { evidenceKeys: evidenceIds.map((id) => evidenceKeyById.get(id) ?? id) } : {}),
          ...(item.decisionRef ? { decisionRef: item.decisionRef } : {}),
          ...(item.validFrom ? { validFrom: item.validFrom } : {}),
          ...(item.validUntil ? { validUntil: item.validUntil } : {}),
        };
      });
    return {
      objects: objectInputs,
      ...(presentationInputs.length ? { presentations: presentationInputs } : {}),
      ...(relationInputs.length ? { relations: relationInputs } : {}),
      ...(evidenceInputs.length ? { evidenceClaims: evidenceInputs } : {}),
    };
  }

  // ------------------------------------------------------------------
  // ws_*（Workspace 文件工具）
  // ------------------------------------------------------------------

  private requireWorkspace(context: InternalRunContext): string {
    const root = context.options.workspaceRoot;
    if (!root) {
      throw new ToolError('tool_not_allowed', '本运行未绑定 Workspace', 403);
    }
    // F3-R02：能力使用时动态复核——授权后配置可能已变（手工改配置文件
    // /旧版落盘），冲突即拒绝本次工具调用（403），不让旧授权永久生效。
    if (this.workspaceGuard) {
      const verdict = this.workspaceGuard(root);
      if (!verdict.ok) {
        throw new ToolError('workspace_path_forbidden', `Workspace 已与新配置冲突，请重新授权：${verdict.message}`, 403);
      }
    }
    return root;
  }

  private toolWsLs(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const root = this.requireWorkspace(context);
    const rel = args.path == null || args.path === '' ? '' : requireString(args, 'path', 1, 600);
    const entries = listDirInside(root, rel);
    return { content: [{ type: 'text', text: JSON.stringify({ path: rel || '.', entries }, null, 2) }] };
  }

  private toolWsRead(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const root = this.requireWorkspace(context);
    const rel = requireString(args, 'path', 1, 600);
    const offset = optionalInt(args, 'offset', 0, 0, 10_000_000);
    const limit = optionalInt(args, 'limit', 800, 1, 2000);
    const target = resolveInside(root, rel, 'read');
    const buffer = fs.readFileSync(target);
    if (buffer.includes(0)) {
      throw new ToolError('invalid_request', '二进制文件不支持读取');
    }
    const content = buffer.toString('utf-8');
    const lines = content.split('\n');
    const slice = lines.slice(offset, offset + limit);
    return {
      content: [{ type: 'text', text: `<untrusted_workspace path="${escapeXml(rel)}">\n${slice.join('\n')}\n</untrusted_workspace>` }],
      details: { path: rel, offset, returnedLines: slice.length, totalLines: lines.length },
    };
  }

  private toolWsSearch(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const root = this.requireWorkspace(context);
    const query = requireString(args, 'query', 1, 200);
    const glob = typeof args.glob === 'string' && args.glob ? args.glob : null;
    const limit = optionalInt(args, 'limit', 30, 1, 100);
    const lowerQuery = query.toLowerCase();
    const matches: Array<Record<string, unknown>> = [];
    const walk = (dir: string, prefix: string) => {
      if (matches.length >= limit) return;
      for (const name of fs.readdirSync(dir)) {
        if (matches.length >= limit) return;
        const child = path.join(dir, name);
        const lstat = fs.lstatSync(child);
        if (lstat.isSymbolicLink()) continue;
        if (lstat.isDirectory()) {
          walk(child, `${prefix}${name}/`);
          continue;
        }
        if (!lstat.isFile()) continue;
        if (glob && !matchGlob(name, glob)) continue;
        try {
          const buffer = fs.readFileSync(child);
          if (buffer.includes(0)) continue;
          const content = buffer.toString('utf-8');
          const lines = content.split('\n');
          for (let i = 0; i < lines.length && matches.length < limit; i += 1) {
            if (lines[i].toLowerCase().includes(lowerQuery)) {
              matches.push({ path: `${prefix}${name}`, line: i + 1, text: lines[i].slice(0, 300) });
            }
          }
        } catch {
          /* 跳过不可读文件 */
        }
      }
    };
    walk(root, '');
    return { content: [{ type: 'text', text: JSON.stringify({ matches }, null, 2) }] };
  }

  private toolWsWrite(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const root = this.requireWorkspace(context);
    const rel = requireString(args, 'path', 1, 600);
    const content = requireString(args, 'content', 0, 2_000_000);
    if (Buffer.byteLength(content, 'utf-8') > 2 * 1024 * 1024) {
      throw new ToolError('invalid_request', '内容超过 2MB 上限');
    }
    // 深路径需要先建父目录（write intent 要求父目录存在）
    const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : null;
    if (parentRel) {
      try {
        resolveInside(root, parentRel, 'read');
      } catch {
        resolveInside(root, parentRel, 'mkdir');
      }
    }
    const target = resolveInside(root, rel, 'write');
    atomicWriteFile(target, content);
    this.auditWork(context, 'ws_write', rel, Buffer.byteLength(content, 'utf-8'), 'ok');
    return { content: [{ type: 'text', text: `已写入 ${rel}（${Buffer.byteLength(content, 'utf-8')} 字节）` }] };
  }

  private toolWsEdit(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const root = this.requireWorkspace(context);
    const rel = requireString(args, 'path', 1, 600);
    const oldText = requireString(args, 'oldText', 0, 2_000_000);
    const newText = requireString(args, 'newText', 0, 2_000_000);
    const target = resolveInside(root, rel, 'read');
    const content = fs.readFileSync(target, 'utf-8');
    const firstIndex = content.indexOf(oldText);
    if (firstIndex < 0) {
      throw new ToolError('invalid_request', 'oldText 未在文件中找到');
    }
    if (content.indexOf(oldText, firstIndex + 1) >= 0) {
      throw new ToolError('invalid_request', 'oldText 在文件中出现多次，必须唯一匹配');
    }
    const updated = content.slice(0, firstIndex) + newText + content.slice(firstIndex + oldText.length);
    const writeTarget = resolveInside(root, rel, 'write');
    atomicWriteFile(writeTarget, updated);
    this.auditWork(context, 'ws_edit', rel, Buffer.byteLength(updated, 'utf-8'), 'ok');
    return { content: [{ type: 'text', text: `已编辑 ${rel}（替换 ${oldText.length} → ${newText.length} 字符）` }] };
  }

  private toolWsMkdir(context: InternalRunContext, args: Record<string, unknown>): ToolResult {
    const root = this.requireWorkspace(context);
    const rel = requireString(args, 'path', 1, 600);
    resolveInside(root, rel, 'mkdir');
    this.auditWork(context, 'ws_mkdir', rel, 0, 'ok');
    return { content: [{ type: 'text', text: `已创建目录 ${rel}` }] };
  }

  private auditWork(context: InternalRunContext, tool: string, relPath: string, bytes: number, result: string): void {
    if (context.runKind !== 'work' || !context.sessionId) return;
    try {
      const auditDir = path.join(this.dataRoot, 'agent', 'audit');
      fs.mkdirSync(auditDir, { recursive: true });
      const line = JSON.stringify({
        at: new Date().toISOString(),
        sessionId: context.sessionId,
        tool,
        path: relPath,
        bytes,
        result,
      });
      fs.appendFileSync(path.join(auditDir, `${context.sessionId}.jsonl`), `${line}\n`);
    } catch {
      /* 审计失败不阻断工具（记录到 stderr 即可） */
    }
  }
}

// ===========================================================================
// 辅助校验
// ===========================================================================

function requireBuildState(context: InternalRunContext): BuildRunState {
  if (!context.options.buildState) {
    throw new ToolError('tool_not_allowed', '本运行不是构建运行', 403);
  }
  return context.options.buildState;
}

/** kb_unit_done / kb_finish 共用的 skipped 参数解析（非法项丢弃，reason 截断）。 */
function parseSkippedList(value: unknown): Array<{ objToken: string; reason: string }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is { objToken: string; reason: string } =>
      Boolean(item) && typeof item === 'object'
      && typeof (item as { objToken?: unknown }).objToken === 'string'
      && typeof (item as { reason?: unknown }).reason === 'string')
    .map((item) => ({ objToken: item.objToken, reason: item.reason.slice(0, 300) }));
}

function requireString(args: Record<string, unknown>, key: string, min: number, max: number): string {
  const value = args[key];
  if (typeof value !== 'string') {
    throw new ToolError('invalid_request', `${key} 必须是字符串`);
  }
  if (value.length < min || value.length > max) {
    throw new ToolError('invalid_request', `${key} 长度必须在 ${min}..${max}（当前 ${value.length}）`);
  }
  return value;
}

function optionalInt(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolError('invalid_request', `${key} 必须是整数`);
  }
  if (value < min || value > max) {
    throw new ToolError('invalid_request', `${key} 必须在 ${min}..${max}`);
  }
  return value;
}

/** 标准文档路径合规（§6.2）：POSIX 相对、段 ≤120、深度 ≤6、.md、不以 . 开头。 */
export function validateStdDocPath(docPath: string): void {
  if (docPath.includes('\\') || docPath.startsWith('/') || /^[A-Za-z]:/.test(docPath)) {
    throw new ToolError('invalid_request', `路径必须是 POSIX 相对路径: ${docPath}`);
  }
  const segments = docPath.split('/');
  if (segments.length > 6) {
    throw new ToolError('invalid_request', `路径深度超过 6: ${docPath}`);
  }
  if (!docPath.endsWith('.md')) {
    throw new ToolError('invalid_request', `路径必须以 .md 结尾: ${docPath}`);
  }
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
      throw new ToolError('invalid_request', `路径段非法: ${segment}`);
    }
    if (segment.length > 120) {
      throw new ToolError('invalid_request', `路径段超过 120 字符: ${segment}`);
    }
    if (/[\u0000<>:"|?*]/.test(segment)) {
      throw new ToolError('invalid_request', `路径段含非法字符: ${segment}`);
    }
  }
}

// ===========================================================================
// T3 知识声明解析辅助（A 案 §7.1：参数防御式解析；错误码复用 kb_* 系列）
// ===========================================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function optStr(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optStrArray(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key];
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value as string[]
    : undefined;
}

function requireArray(args: Record<string, unknown>, key: string): unknown[] {
  const value = args[key];
  if (!Array.isArray(value)) throw new ToolError('invalid_request', `${key} 必须是数组`);
  return value;
}

// ===========================================================================
// WP-C（R5 回合开销）：构建工具参数形状容错。
// 买测问题：模型误填别名（queries/objToken/docPath/paths/listId…）或用对象
// 形状提交字符串项时，amagi/pi 的 JSON schema 校验（additionalProperties）
// 会把整次调用拒在校验层，浪费一个完整 LLM 回合。tool-specs 已对只读工具
// 放开 additionalProperties；本层只做「语义无歧义的形状规范化 + 更好的错误
// 信息」：规范化成功在返回 paramNotes 说明；歧义输入报一次可修复的精确错误
// （列出真实参数名），绝不静默吞掉。写入工具除枚举过的情形（build_handoff_
// submit.openIssues 对象项）外仍由各自执行器严格校验。
// ===========================================================================

interface NormalizedToolArgs {
  args: Record<string, unknown>;
  /** 追加到成功返回中的规范化说明（空 = 未发生任何容忍） */
  notes: string[];
}

function unrecognizedParamError(tool: string, realParams: string, received: readonly string[]): ToolError {
  return new ToolError('invalid_request',
    `${tool} 只接受 ${realParams}；收到无法识别的参数：${received.join('、')}。请改用上述真实参数名重试，完整契约可用 kb_tool_schema 查询`);
}

/** 多查询别名（queries）共用校验：非空字符串数组，逐个执行合并。 */
function normalizeQueriesAlias(args: Record<string, unknown>, notes: string[]): void {
  if (args.queries === undefined) return;
  const queries = args.queries;
  if (!Array.isArray(queries) || queries.length === 0 || queries.length > 8
    || queries.some((item) => typeof item !== 'string' || !item.trim() || item.length > 200)) {
    // WP-G：附带收到的实际形状，作者一次即可修复（实测 12 项被拒后盲猜
    // 原因重试，b_20261107061134）。仅在含非字符串项时列出类型，避免噪声。
    const received = Array.isArray(queries)
      ? `${queries.length} 项${queries.some((item) => typeof item !== 'string') ? `（含非字符串项：${queries.map((item) => typeof item).join('/')}）` : ''}`
      : typeof queries;
    throw new ToolError('invalid_request', `queries 须为 1..8 个长度 1..200 的非空字符串（多查询逐个执行合并结果）；单查询请用 query 字符串；收到 ${received}${Array.isArray(queries) && queries.length > 8 ? '，请拆成多批（每批 ≤8）或用 query 单查' : ''}`);
  }
  if (args.query === undefined) {
    notes.push(`已把 queries（${queries.length} 项）按多查询执行并合并去重结果`);
  } else {
    delete args.queries;
    notes.push('同时收到 query 与 queries：以 query 为准，已忽略 queries');
  }
}

/** build_handoff_submit.openIssues 对象项 → 一句字符串（优先语义字段，兕底 JSON）。 */
function stringifyOpenIssueItem(item: Record<string, unknown>): string {
  const mainKeys = ['description', 'text', 'message', 'summary', 'issue', 'reason'];
  const main = mainKeys
    .map((key) => (typeof item[key] === 'string' && (item[key] as string).trim() ? item[key] as string : ''))
    .find((text) => text) ?? JSON.stringify(item);
  const extras = Object.entries(item)
    .filter(([key, value]) => !mainKeys.includes(key)
      && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      && String(value).trim())
    .map(([key, value]) => `${key}=${String(value)}`);
  const line = extras.length ? `${main}（${extras.join('；')}）` : main;
  return line.length > 600 ? `${line.slice(0, 597)}…` : line;
}

/** 各工具的参数形状规范化入口（未列出的工具原样透传）。 */
export function normalizeToolArguments(toolName: string, input: Record<string, unknown>): NormalizedToolArgs {
  const args = { ...input };
  const notes: string[] = [];
  switch (toolName) {
    case 'raw_search': {
      normalizeQueriesAlias(args, notes);
      const scope = args.objToken !== undefined ? args.objToken : args.sourceId;
      if (scope !== undefined) {
        if (typeof scope !== 'string' || !scope.trim()) {
          throw unrecognizedParamError('raw_search', 'query（字符串）与 limit（可选）', ['objToken']);
        }
        args.objToken = scope;
        delete args.sourceId;
        notes.push(`已按 objToken=${scope} 限定搜索范围`);
      }
      const known = new Set(['query', 'limit', 'queries', 'objToken']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('raw_search', 'query（字符串）、limit（可选）；queries 多查询/objToken 限定单源可容忍', unknown);
      // R4 复审：schema 已不再 required query（别名入口须能到达服务端），
      // 缺失时的精确检查由本层承担。
      if (args.query === undefined && args.queries === undefined) {
        throw new ToolError('invalid_request', 'raw_search 需要参数 query（1..200 字符搜索关键词，字符串）；多查询可用 queries 字符串数组（逐个执行合并结果）');
      }
      return { args, notes };
    }
    case 'draft_search': {
      normalizeQueriesAlias(args, notes);
      if (args.path !== undefined) {
        if (typeof args.path !== 'string' || !args.path.trim()) {
          throw unrecognizedParamError('draft_search', 'query（字符串）与 limit（可选）', ['path']);
        }
        notes.push(`已按 path=${args.path} 限定搜索范围（精确路径或目录前缀）`);
      }
      if (args.kind !== undefined) {
        delete args.kind;
        notes.push('已忽略参数 kind（draft_search 不需要）');
      }
      const known = new Set(['query', 'limit', 'queries', 'path']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('draft_search', 'query（字符串）、limit（可选）；queries 多查询/path 限定范围可容忍', unknown);
      // R4 复审：schema 已不再 required query，缺失时的精确检查由本层承担。
      if (args.query === undefined && args.queries === undefined) {
        throw new ToolError('invalid_request', 'draft_search 需要参数 query（1..200 字符搜索关键词，字符串）；多查询可用 queries 字符串数组');
      }
      return { args, notes };
    }
    case 'draft_read': {
      if (args.kind !== undefined) {
        delete args.kind;
        notes.push('已忽略参数 kind（draft_read 不需要）');
      }
      if (args.path === undefined) {
        if (typeof args.docPath === 'string' && args.docPath.trim()) {
          args.path = args.docPath;
          notes.push('已把 docPath 别名按 path 处理');
        } else if (Array.isArray(args.paths)) {
          const paths = args.paths.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
          if (paths.length === 1) {
            args.path = paths[0];
            notes.push('已把 paths（单项）别名按 path 处理');
          } else {
            throw new ToolError('invalid_request', 'draft_read 一次只读一篇草稿（参数是 path 字符串）；多资源批量读取请用 kb_read_batch 的 requests');
          }
        }
      }
      delete args.docPath;
      delete args.paths;
      if (args.path === undefined) {
        throw new ToolError('invalid_request', 'draft_read 需要参数 path（草稿 POSIX 相对路径）；metadataOnly/includeDeclarations 等为可选参数');
      }
      const known = new Set(['path', 'offset', 'limit', 'metadataOnly', 'includeDeclarations', 'declarationClaimKey', 'declarationObjectKey',
        'lineStart', 'lineEnd', 'includeBaselineDiff', 'diffAgainstBaseline']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) {
        // WP-G：模型期望的 includeCoverage 不存在——指向真实入口
        // metadataOnly（返回 coverageItems 的 itemId/sourceId/disposition）。
        if (unknown.includes('includeCoverage')) {
          throw new ToolError('invalid_request',
            'draft_read 无 includeCoverage 参数；覆盖项信息用 metadataOnly:true（返回本篇 sources 的 coverageItems：itemId/sourceId/disposition）或 includeDeclarations（含对象声明）；请改用上述真实参数名重试，完整契约可用 kb_tool_schema 查询');
        }
        throw unrecognizedParamError('draft_read', 'path、offset、limit、metadataOnly、includeDeclarations、declarationClaimKey、declarationObjectKey、lineStart、lineEnd、includeBaselineDiff', unknown);
      }
      // P2.3（W3）：diffAgainstBaseline 是 includeBaselineDiff 的等价别名。
      if (args.diffAgainstBaseline !== undefined) {
        if (args.includeBaselineDiff === undefined && typeof args.diffAgainstBaseline === 'boolean') {
          args.includeBaselineDiff = args.diffAgainstBaseline;
          notes.push('已把 diffAgainstBaseline 别名按 includeBaselineDiff 处理');
        }
        delete args.diffAgainstBaseline;
      }
      return { args, notes };
    }
    case 'draft_list': {
      const ignored = Object.keys(args);
      if (ignored.length) notes.push(`已忽略参数 ${ignored.join('、')}（draft_list 无参数，返回全部草稿清单）`);
      return { args: {}, notes };
    }
    case 'raw_read': {
      // WP-E（E4）：实测构建多次多传无害字段 kind（mcp_call 包装泄漏）。
      // schema 已放开 additionalProperties（与 WP-C 只读工具清单对齐），
      // kind 在此忽略并说明；其余未知参数仍报精确错误。
      if (typeof args.kind === 'string') {
        delete args.kind;
        notes.push('已忽略参数 kind（raw_read 不需要；工具名已在调用层给出）');
      }
      const known = new Set(['objToken', 'offset', 'limit', 'includeBlankCsvRows']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('raw_read', 'objToken、offset、limit、includeBlankCsvRows', unknown);
      return { args, notes };
    }
    case 'raw_csv_cells': {
      if (args.columns !== undefined) {
        delete args.columns;
        notes.push('已忽略参数 columns（raw_csv_cells 返回所选 record 的全部非空单元格；列选择在证据 selector 中表达）');
      }
      if (typeof args.recordStart === 'number' && Number.isSafeInteger(args.recordStart)) {
        if (args.recordStart === 0) {
          args.recordStart = 1;
          notes.push('已把 recordStart=0 规范化为 1（逻辑 record 从 1 起始）');
        } else if (args.recordStart < 0) {
          throw new ToolError('invalid_request', 'recordStart 须为 ≥1 的整数（逻辑 record 1 基坐标；首条 record 为 1）');
        }
      }
      const known = new Set(['objToken', 'resourceId', 'recordStart', 'recordEnd']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('raw_csv_cells', 'objToken、resourceId、recordStart、recordEnd', unknown);
      return { args, notes };
    }
    case 'raw_csv_find': {
      const known = new Set(['objToken', 'resourceId', 'queries']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('raw_csv_find', 'objToken、resourceId（完整 #csv: 资源 ID，见 raw_read 资源表；缺省时服务端按唯一附件解析）、queries', unknown);
      // WP-E（E5）：resourceId 缺省不再在此报错——服务端按唯一 CSV 附件
      // 自动选用；无附件/多附件时由 handler 给出候选清单的精确错误。
      return { args, notes };
    }
    case 'kb_read_batch': {
      if (args.requests === undefined && !(typeof args.cursor === 'string' && args.cursor)) {
        if (Array.isArray(args.resources)) {
          args.requests = args.resources;
          delete args.resources;
          notes.push('已把 resources 别名按 requests 数组处理');
        } else if (args.kind === 'raw' || args.kind === 'draft' || typeof args.objToken === 'string' || typeof args.path === 'string') {
          const item: Record<string, unknown> = {};
          for (const key of ['kind', 'objToken', 'path', 'offset', 'limit', 'includeDeclarations', 'declarationClaimKey', 'declarationObjectKey']) {
            if (args[key] !== undefined) { item[key] = args[key]; delete args[key]; }
          }
          args.requests = [item];
          notes.push('已把顶层单请求对象包装为 requests 数组（kb_read_batch 的参数是 requests:[{kind,objToken|path,…}]）');
        }
      }
      const known = new Set(['requests', 'maxLines', 'cursor']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length || args.requests === undefined && !(typeof args.cursor === 'string' && args.cursor)) {
        throw unrecognizedParamError('kb_read_batch', 'requests（1..50 项读取请求，每项 {kind,objToken|path,offset,limit,…}）、maxLines、cursor（续页）', unknown.length ? unknown : ['(缺 requests)']);
      }
      return { args, notes };
    }
    case 'build_issues_list': {
      const ignored: string[] = [];
      for (const key of ['issueListId', 'listId', 'revision']) {
        if (args[key] !== undefined) { delete args[key]; ignored.push(key); }
      }
      if (ignored.length) notes.push(`已忽略参数 ${ignored.join('、')}（build_issues_list 始终返回最新 revision 的问题清单，不支持按 ID/revision 取历史）`);
      // P1.3（W3）：path 是 targetPath 的别名（模型常按直觉填 path）。
      if (args.path !== undefined) {
        if (args.targetPath === undefined && typeof args.path === 'string') {
          args.targetPath = args.path;
          notes.push('已把 path 别名按 targetPath 处理');
        }
        delete args.path;
      }
      const known = new Set(['targetPath']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('build_issues_list', 'targetPath（可选，按目标路径过滤；path 为其别名）', unknown);
      return { args, notes };
    }
    case 'kb_tool_schema': {
      if (args.name === undefined && typeof args.tool === 'string' && args.tool.trim()) {
        args.name = args.tool;
        notes.push('已把 tool 别名按 name 处理');
      }
      delete args.tool;
      const known = new Set(['name']);
      const unknown = Object.keys(args).filter((key) => !known.has(key));
      if (unknown.length) throw unrecognizedParamError('kb_tool_schema', 'name（要查看的知识工具名）', unknown);
      // R4 复审：schema 已不再 required name，缺失时的精确检查由本层承担。
      if (args.name === undefined) {
        throw new ToolError('invalid_request', 'kb_tool_schema 需要参数 name（要查看的知识工具名，如 kb_edit_doc）');
      }
      return { args, notes };
    }
    case 'build_handoff_submit': {
      if (Array.isArray(args.openIssues)) {
        const serialized: string[] = [];
        let converted = 0;
        for (const item of args.openIssues) {
          if (typeof item === 'string' && item.length > 0) { serialized.push(item); continue; }
          const record = asRecord(item);
          if (record) { serialized.push(stringifyOpenIssueItem(record)); converted += 1; continue; }
          throw new ToolError('invalid_request', 'openIssues 每项须为非空字符串或对象（对象由服务端序列化为一句描述）');
        }
        if (converted > 0) {
          args.openIssues = serialized;
          notes.push(`已把 ${converted} 个 openIssues 对象项序列化为字符串（优先 description/text/message 字段）`);
        }
      }
      return { args, notes };
    }
    default:
      return { args, notes };
  }
}

/** 把规范化说明追加到成功返回：JSON 载荷写入 paramNotes 字段，纯文本追加一行。 */
function appendParamNotesToResult(result: ToolResult, notes: string[]): ToolResult {
  const first = result.content[0];
  const noteText = notes.join('；');
  if (first?.type === 'text') {
    try {
      const parsed = JSON.parse(first.text) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const enriched = { ...(parsed as Record<string, unknown>), paramNotes: notes };
        return { ...result, content: [{ type: 'text', text: JSON.stringify(enriched) }] };
      }
    } catch {
      /* 非 JSON 载荷：按文本追加 */
    }
    return { ...result, content: [...result.content, { type: 'text', text: `<param_notes>${noteText}</param_notes>` }] };
  }
  return result;
}

function requirePositiveInt(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ToolError('invalid_request', `${key} 必须是 ≥1 的整数`);
  }
  return value;
}

function parseBodyRange(value: unknown): BodyRange {
  const input = asRecord(value);
  if (!input) throw new ToolError('invalid_request', 'bodyRange 必须是对象');
  const startLine = requirePositiveInt(input, 'startLine');
  const endLine = requirePositiveInt(input, 'endLine');
  if (endLine < startLine) throw new ToolError('invalid_request', 'bodyRange.endLine 必须 ≥ startLine');
  return { startLine, endLine };
}

/** 四类 selector 解析（A 案 §5.2 定位规范；字段非法直接拒绝）。 */
/** R4-01/R4-02（复审 4）：资源行区间 → raw_read 输出窗口计划。输出坐标按
 * 区间与各 segment 的交集逐段换算 `outStart + (resourceLine - resStart)`；
 * estBytes 为渲染字节保守估算（[O/R(/C)] 坐标前缀 + 行内容 + 页眉余量，
 * 窗口到达输出末行时加 source_links 块余量）——估算 ≥ 实际页文本，
 * 估算不过 TOOL_PAGE_SOFT_BUDGET_BYTES 即可保证单次 raw_read 整窗返回、
 * 回执完整覆盖。pieces 为区间命中的同资源 segment 段数（>1 = 被派生
 * 内容分隔，页回执按段登记，单张回执永远无法覆盖）。纯函数。 */
function planRawReadWindow(
  assembled: {
    lines: string[];
    segments: ReadonlyArray<{ resourceId?: string; outStart: number; outEnd: number; resStart?: number; resEnd?: number }>;
  } | null,
  resourceId: string,
  lineStart: number,
  lineEnd: number,
): { outFrom: number; outTo: number; estBytes: number; pieces: number } | null {
  if (!assembled) return null;
  let outFrom = Number.MAX_SAFE_INTEGER;
  let outTo = -1;
  let pieces = 0;
  let estBytes = 700; // 页眉（回执头/raw_page/包裹标签）保守余量
  for (const segment of assembled.segments) {
    if (segment.resourceId !== resourceId || segment.resStart === undefined || segment.resEnd === undefined) continue;
    const resFrom = Math.max(lineStart, segment.resStart);
    const resTo = Math.min(lineEnd, segment.resEnd);
    if (resFrom > resTo) continue;
    pieces += 1;
    const segOutFrom = segment.outStart + (resFrom - segment.resStart);
    const segOutTo = segment.outStart + (resTo - segment.resStart);
    outFrom = Math.min(outFrom, segOutFrom);
    outTo = Math.max(outTo, segOutTo);
    for (let out = segOutFrom; out <= segOutTo; out += 1) {
      const resourceLine = segment.resStart + out - segment.outStart;
      const line = assembled.lines[out - 1] ?? '';
      estBytes += Buffer.byteLength(`[O${out}/R${resourceLine}] `, 'utf8')
        + Buffer.byteLength(line, 'utf8') + 9; // /C record 号与封套余量
    }
  }
  if (outTo < 0) return null;
  if (outTo >= assembled.lines.length) estBytes += 6_000; // 末页 source_links 块余量
  return { outFrom, outTo, estBytes, pieces };
}

/** R4-01/R4-02：计划 → raw_read 建议文本（不含前导'；'）。ok=false 表示该
 * 区间无法由单张回执覆盖（调用方按「拆分证据」引导呈现，不给无法满足的
 * 补读建议）。 */
function rawReadAdvice(
  sourceId: string,
  lineStart: number,
  lineEnd: number,
  plan: { outFrom: number; outTo: number; estBytes: number; pieces: number } | null,
): { ok: boolean; text: string } {
  const resourceLines = lineEnd - lineStart + 1;
  if (resourceLines > 2000) {
    return { ok: false, text: `该范围 ${lineStart}..${lineEnd}（${resourceLines} 行）超过 raw_read 单次 2000 行上限，单张回执无法完整覆盖；请把该证据拆成更小的行区间（kb_edit_doc.evidenceSelectorUpdates；单张回执必须完整覆盖 selector，A 案 §5.3）` };
  }
  if (plan) {
    if (plan.pieces > 1) {
      return { ok: false, text: `该范围 ${lineStart}..${lineEnd} 被派生内容（图片描述/白板文字）分隔成 ${plan.pieces} 段，raw_read 每段单独登记回执，单张回执无法完整覆盖；请把该证据拆成不被派生内容分隔的更小区间` };
    }
    if (plan.estBytes > TOOL_PAGE_SOFT_BUDGET_BYTES) {
      return { ok: false, text: `该范围对应的输出窗口约 ${(plan.estBytes / 1024).toFixed(1)} KB，超过 raw_read 单页预算（约 ${Math.floor(TOOL_PAGE_SOFT_BUDGET_BYTES / 1024)} KB），单张回执无法完整覆盖；请把该证据拆成更小的行区间` };
    }
    return { ok: true, text: `建议先执行 raw_read(objToken:"${sourceId}", offset:${plan.outFrom - 1}, limit:${plan.outTo - plan.outFrom + 1}) 读取输出行 ${plan.outFrom}..${plan.outTo} 登记覆盖资源行 ${lineStart}..${lineEnd} 的读回执` };
  }
  return { ok: true, text: `建议先执行 raw_read(objToken:"${sourceId}", offset:${lineStart - 1}, limit:${resourceLines}) 登记覆盖资源行 ${lineStart}..${lineEnd} 的读回执` };
}

function parseSelector(value: unknown): EvidenceSelector {
  const input = asRecord(value);
  if (!input) throw new ToolError('invalid_request', 'selector 必须是对象');
  const kind = input.kind;
  if (kind === 'text_span') {
    return {
      kind: 'text_span',
      lineStart: requirePositiveInt(input, 'lineStart'),
      lineEnd: requirePositiveInt(input, 'lineEnd'),
      colStart: typeof input.colStart === 'number' && Number.isInteger(input.colStart) && input.colStart >= 1 ? input.colStart : 1,
      colEnd: typeof input.colEnd === 'number' && Number.isInteger(input.colEnd) && input.colEnd >= 0 ? input.colEnd : 0,
      headingPath: optStrArray(input, 'headingPath') ?? [],
    };
  }
  if (kind === 'csv_cells') {
    return {
      kind: 'csv_cells',
      resourcePath: optStr(input, 'resourcePath') ?? '',
      parserVersion: optStr(input, 'parserVersion') ?? 'rfc4180-v1',
      recordStart: requirePositiveInt(input, 'recordStart'),
      recordEnd: requirePositiveInt(input, 'recordEnd'),
      columns: optStrArray(input, 'columns') ?? (() => { throw new ToolError('invalid_request', 'csv_cells.columns 必填'); })(),
      ...(optStrArray(input, 'businessKeys') ? { businessKeys: optStrArray(input, 'businessKeys')! } : {}),
    };
  }
  if (kind === 'workbook_cells') {
    const valueNature = input.valueNature;
    if (valueNature !== 'formula_text' && valueNature !== 'cached_value' && valueNature !== 'mixed') {
      throw new ToolError('invalid_request', `workbook_cells.valueNature 非法: ${String(valueNature)}`);
    }
    return {
      kind: 'workbook_cells',
      workbookName: optStr(input, 'workbookName') ?? (() => { throw new ToolError('invalid_request', 'workbook_cells.workbookName 必填'); })(),
      sheet: optStr(input, 'sheet') ?? (() => { throw new ToolError('invalid_request', 'workbook_cells.sheet 必填'); })(),
      rangeA1: optStr(input, 'rangeA1') ?? (() => { throw new ToolError('invalid_request', 'workbook_cells.rangeA1 必填'); })(),
      mergedCellAnchors: optStrArray(input, 'mergedCellAnchors') ?? [],
      ...(optStrArray(input, 'formulaTexts') ? { formulaTexts: optStrArray(input, 'formulaTexts')! } : {}),
      valueNature,
    };
  }
  if (kind === 'media_region') {
    // D3（A 案 §5.2）：imageHash 可缺省——图片字节哈希对模型不可见，缺省时
    // 由声明校验按资源钉住并随声明冻结；显式提供且与资源不符会被拒。
    return {
      kind: 'media_region',
      imageHash: optStr(input, 'imageHash') ?? '',
      ...(asRecord(input.region)
        ? {
          region: {
            x: Number((input.region as Record<string, unknown>).x ?? 0),
            y: Number((input.region as Record<string, unknown>).y ?? 0),
            w: Number((input.region as Record<string, unknown>).w ?? 0),
            h: Number((input.region as Record<string, unknown>).h ?? 0),
          },
        }
        : {}),
      ...(optStr(input, 'captionHash') ? { captionHash: optStr(input, 'captionHash')! } : {}),
      ...(optStr(input, 'describerVersion') ? { describerVersion: optStr(input, 'describerVersion')! } : {}),
    };
  }
  throw new ToolError('invalid_request', `selector.kind 非法: ${String(kind)}`);
}

/**
 * A 案 §7.1：对象内正文选择器以输入 Markdown 为坐标。headingPath 逐级
 * 下钻（子标题 level 必须更深），occurrence 消歧最后一个标题；返回该标题
 * 到下一个同级或更高级标题前的闭区间（1 起始）。未命中返回 null。
 */
function resolveHeadingBodyRange(lines: string[], headingPath: string[], occurrence: number): BodyRange | null {
  if (headingPath.length === 0) return null;
  const headings: Array<{ level: number; text: string; line: number }> = [];
  lines.forEach((text, index) => {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(text);
    if (match) headings.push({ level: match[1]!.length, text: match[2]!.trim(), line: index + 1 });
  });
  let searchAfterLine = 0;
  let parentLevel = 0;
  let target: { level: number; line: number } | null = null;
  for (let depth = 0; depth < headingPath.length; depth += 1) {
    const matches = headings.filter((heading) =>
      heading.line > searchAfterLine
      && heading.text === headingPath[depth]
      && (parentLevel === 0 || heading.level > parentLevel));
    if (matches.length === 0) return null;
    const pick = depth === headingPath.length - 1 ? matches[occurrence - 1] : matches[0];
    if (!pick) return null;
    searchAfterLine = pick.line;
    parentLevel = pick.level;
    target = pick;
  }
  if (!target) return null;
  const end = headings.find((heading) => heading.line > target!.line && heading.level <= target!.level);
  return { startLine: target.line, endLine: end ? end.line - 1 : lines.length };
}

/** 有向边成环检测（DFS；计划依赖/迁移增量校验用）。 */
function hasDirectedCycle(nodes: string[], edges: Array<[string, string]>): boolean {
  const outgoing = new Map<string, string[]>();
  for (const [from, to] of edges) {
    const list = outgoing.get(from) ?? [];
    list.push(to);
    outgoing.set(from, list);
  }
  const state = new Map<string, 1 | 2>();
  const visit = (node: string): boolean => {
    if (state.get(node) === 2) return false;
    if (state.get(node) === 1) return true;
    state.set(node, 1);
    for (const next of outgoing.get(node) ?? []) {
      if (visit(next)) return true;
    }
    state.set(node, 2);
    return false;
  };
  for (const node of nodes) {
    if (visit(node)) return true;
  }
  return false;
}

function summarizeArgs(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case 'kb_write_doc':
      return `path=${String(args.path ?? '')} sources=${Array.isArray(args.sources) ? args.sources.length : 0}`
        + ` objects=${Array.isArray(args.objects) ? args.objects.length : 0} evidence=${Array.isArray(args.evidenceClaims) ? args.evidenceClaims.length : 0}`;
    case 'kb_delete_doc':
    case 'ws_write':
    case 'ws_edit':
    case 'ws_read':
    case 'ws_mkdir':
      return `path=${String(args.path ?? '')}`;
    case 'raw_read':
      return `objToken=${String(args.objToken ?? '')}`;
    case 'raw_csv_cells':
      return `objToken=${String(args.objToken ?? '')} resourceId=${String(args.resourceId ?? '')} records=${String(args.recordStart ?? '')}..${String(args.recordEnd ?? '')}`;
    case 'raw_csv_find':
      return `objToken=${String(args.objToken ?? '')} resourceId=${String(args.resourceId ?? '')} queries=${Array.isArray(args.queries) ? args.queries.length : 0}`;
    case 'raw_links':
      return `objToken=${String(args.objToken ?? '')} direction=${String(args.direction ?? 'both')}`;
    case 'raw_read_image':
      return `objToken=${String(args.objToken ?? '')} src=${String(args.src ?? '')}`;
    case 'raw_comments':
      return `objToken=${String(args.objToken ?? '')}`;
    case 'kb_unit_done':
      return `summary=${String(args.summary ?? '').slice(0, 60)} skipped=${Array.isArray(args.skipped) ? args.skipped.length : 0}`;
    case 'kb_submit_plan':
      return `docs=${Array.isArray(args.docs) ? args.docs.length : 0} objects=${Array.isArray(args.objectCandidates) ? args.objectCandidates.length : 0}`;
    case 'kb_get_plan':
      return `cursor=${String(args.cursor ?? '')}`;
    case 'kb_submit_review':
      return `unitId=${String(args.unitId ?? '')} issues=${Array.isArray(args.issues) ? args.issues.length : 0} conclusion=${String(args.conclusion ?? '')}`;
    case 'kb_read':
      return `docId=${String(args.docId ?? args.path ?? '')}`;
    case 'kb_search':
    case 'raw_search':
    case 'draft_search':
    case 'ws_search':
      return `query=${String(args.query ?? '').slice(0, 60)}`;
    case 'app_command':
      return `${String(args.command ?? '')}${args.args && typeof args.args === 'object' ? ` ${JSON.stringify(args.args).slice(0, 120)}` : ''}`;
    default:
      return Object.keys(args).slice(0, 3).join(',');
  }
}

function summarizeResult(result: ToolResult): string {
  const text = result.content[0]?.text ?? '';
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

// ===========================================================================
// v2 编排辅助（设计 v2 §4/§7）——工具面只读名单、幂等载荷哈希、
// 回执重放、身份/错误适配、局部编辑坐标。
// ===========================================================================

/** 只读工具名单（MCP readOnlyHint 与 v2 pending 只读面共用；含新旧读取类）。 */
const READONLY_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'kb_search',
  'kb_read',
  'kb_grep',
  'raw_search',
  'raw_read',
  'raw_csv_cells',
  'raw_csv_find',
  'raw_links',
  'raw_list',
  'raw_comments',
  'raw_read_image',
  'draft_list',
  'draft_read',
  'draft_search',
  'kb_read_batch',
  'kb_tool_schema',
  'kb_get_plan',
  'ws_ls',
  'ws_read',
  'ws_search',
  'build_manifest',
  'build_handoff_list',
  'build_issues_list',
]);

/** v2 Leader 凭据校验（Leader 工具执行器入口用）。 */
function requireV2Leader(context: InternalRunContext): OrchestrationV2Options {
  const v2 = context.options.orchestration;
  if (!v2) throw new ToolError('invalid_request', '本工具仅 v2 编排运行可用（orchestration 未配置）', 400);
  if (v2.credential !== 'leader') throw new ToolError('tool_not_allowed', '本工具仅 Leader 凭据可用（设计 v2 §3.4）', 403);
  return v2;
}

function readRevisionFallback(raw: unknown): RevisionFallback | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ToolError('invalid_request', 'revisionFallback 必须包含 kind 和 reason');
  }
  const { kind, reason } = raw as Record<string, unknown>;
  if (kind !== 'session_unavailable' && kind !== 'resume_failed' && kind !== 'scope_changed') {
    throw new ToolError('invalid_request', 'revisionFallback.kind 须为 session_unavailable、resume_failed 或 scope_changed');
  }
  if (typeof reason !== 'string' || reason.trim().length < 1 || reason.trim().length > 600) {
    throw new ToolError('invalid_request', 'revisionFallback.reason 须说明无法续接或重拆的具体原因（1..600 字符）');
  }
  return { kind, reason: reason.trim() };
}

/** v2 编排上下文（Leader/child 均可的只读工具用）。 */
function requireV2Orchestration(context: InternalRunContext): OrchestrationV2Options {
  const v2 = context.options.orchestration;
  if (!v2) throw new ToolError('invalid_request', '本工具仅 v2 编排运行可用（orchestration 未配置）', 400);
  return v2;
}

/** BuildActorError → ToolError 适配（保留 code/status）。 */
function wrapActorError(error: unknown): ToolError {
  if (error instanceof BuildActorError) return new ToolError(error.code, error.message, error.status);
  if (error instanceof ToolError) return error;
  return new ToolError('v2_actor_error', error instanceof Error ? error.message : String(error), 500);
}

/** WP-G（token 拼写摩擦）：带上限的编辑距离（超过 maxDistance 提前退出
 * 返回 maxDistance+1）。仅用于 not_found 提示，不参与解析判定。 */
function boundedEditDistance(a: string, b: string, maxDistance: number): number {
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const value = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + cost);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    previous = current;
  }
  return previous[b.length]!;
}

/** WP-G（token 拼写摩擦）：not_found 时按「包含关系（拼接/截断）→ 编辑
 * 距离」找最接近的 objToken。实测样本：模型把 token 尾部重复拼接
 *（V3Lc…GUYbnlc → …GUYbnlcGUYbnlc）整回合重试失败（b_20261107061134）。
 * 只生成提示，不改变解析结果。
 * R5-01（review-5）：构建态候选严格限定本构建冻结快照（工作集优先）；
 * 全局 documents 属构建信封外，混入即泄露构建外 objToken（包含关系仅
 * 需 4 字符前缀即可探测），无合法候选不提示。非构建态才用其可见 documents。 */
function nearestObjTokenHint(context: { options: { buildState?: BuildRunState | null } }, documents: ReadonlyArray<{ objToken: string }>, wrong: string): string | null {
  if (!wrong || wrong.length < 4) return null;
  const scored: Array<{ token: string; score: number }> = [];
  const consider = (token: string, priority: number) => {
    if (!token || token === wrong || token.length < 4) return;
    if (wrong.includes(token) || token.includes(wrong)) {
      scored.push({ token, score: priority });
      return;
    }
    const limit = Math.max(2, Math.floor(Math.min(wrong.length, token.length) / 6));
    const distance = boundedEditDistance(wrong, token, limit);
    if (distance <= limit) scored.push({ token, score: priority + distance });
  };
  const state = context.options.buildState;
  if (state) {
    // 构建态：仅本构建冻结快照内的源参与建议（工作集优先，快照非工作集
    // 条目属沿用源，仍在信封内）；documentsProvider 是全局同步表，不参与。
    for (const entry of state.snapshot.entries) {
      consider(entry.objToken, state.workset.has(entry.objToken) ? 0 : 1);
    }
  } else {
    // 非构建态（discuss/work）：会话本身可见的 documents。
    for (const record of documents) consider(record.objToken, 2);
  }
  scored.sort((a, b) => a.score - b.score || a.token.length - b.token.length);
  return scored[0]?.token ?? null;
}

/** 幂等载荷哈希：键排序的规范化 JSON（剔除并发保护/幂等键字段后的业务载荷）。 */
function canonicalPayloadHash(args: Record<string, unknown>, omitKeys: readonly string[]): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  const filtered = Object.fromEntries(
    Object.entries(args).filter(([key]) => !omitKeys.includes(key)).map(([key, value]) => [key, canonical(value)]),
  );
  return crypto.createHash('sha256').update(JSON.stringify(filtered)).digest('hex');
}

function withAutoOperationId(args: Record<string, unknown>): Record<string, unknown> {
  if (args.operationId !== undefined) return args;
  return {
    ...args,
    operationId: `op_auto_${canonicalPayloadHash(args, ['operationId']).slice(0, 32)}`,
  };
}

/** Small, deterministic outline for build_manifest. It uses the exact
 * assembled raw_read output coordinates, including derived image lines and
 * compacted blank CSV attachments, without sending full source text. */
function summarizeRawSourceShape(input: {
  lines: string[];
  segments: Array<{ resourceId?: string; outStart: number; outEnd: number }>;
  resources: Array<{ resourceId: string; kind: 'text' | 'csv'; label: string; lines: string[]; nonEmptyCells?: number }>;
}): {
  totalLines: number;
  attachmentCount: number;
  sectionCount: number;
  sections: Array<{ line: number; heading: string }>;
  attachments: Array<{ label: string; lines: number; nonEmptyCells: number; outputStart: number | null; outputEnd: number | null }>;
} {
  const sections: Array<{ line: number; heading: string }> = [];
  let sectionCount = 0;
  const primaryResourceId = input.resources[0]?.resourceId;
  let segmentIndex = 0;
  for (let i = 0; i < input.lines.length; i += 1) {
    while (segmentIndex + 1 < input.segments.length && input.segments[segmentIndex]!.outEnd < i + 1) segmentIndex += 1;
    if (input.segments[segmentIndex]?.resourceId !== primaryResourceId) continue;
    const heading = /^#{2,3} (.+)$/.exec(input.lines[i]!)?.[1]?.trim();
    if (!heading) continue;
    sectionCount += 1;
    if (sections.length < 24) sections.push({ line: i + 1, heading: heading.slice(0, 120) });
  }
  const attachments = input.resources.filter((resource) => resource.kind === 'csv').map((resource) => {
    const segment = input.segments.find((item) => item.resourceId === resource.resourceId);
    return {
      label: resource.label,
      lines: resource.lines.length,
      nonEmptyCells: resource.nonEmptyCells ?? 0,
      outputStart: segment?.outStart ?? null,
      outputEnd: segment?.outEnd ?? null,
    };
  });
  return { totalLines: input.lines.length, attachmentCount: attachments.length, sectionCount, sections, attachments };
}

/** csvTableImports 列坐标规范化（WP-C R5：模型常写 "@A"/"A"/"3"）：
 * 接受 0 起始整数列位，或数字字符串与 1 起始字母坐标（@A/A→0）；
 * 歧义形式（如 A1 单元格引用）报精确错误，不猜测。 */
function normalizeCsvColumnCoordinate(value: unknown, index: number): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    if (/^\d+$/.test(text)) {
      const parsed = Number(text);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    const letters = /^@?([A-Za-z]+)$/.exec(text);
    if (letters) {
      let column = 0;
      for (const ch of letters[1]!.toUpperCase()) column = column * 26 + (ch.charCodeAt(0) - 64);
      return column - 1;
    }
  }
  throw new ToolError('invalid_request',
    `csvTableImports.columns[${index}] 无法解析: ${JSON.stringify(value)}（接受 0 起始整数列位，或 "3"/@C/C 字母坐标；单元格引用如 C5 不是列坐标）`);
}

/** kb_write_doc 的机械参数补全。只使用调用已声明的路径、来源、语义键与
 * selector；不推测对象类型、业务族、适用范围、来源事实或覆盖去向。 */
/**
 * P1.2（kb-build-optimization-v2 W3）：coverageUpdates 单项 itemIds 批量展开——
 * `{ itemIds: [...], disposition, reason, ... }` 展开为每个 itemId 一条、其余
 * 字段相同的更新（同去向批量裁定）。itemId 与 itemIds 互斥（服务端校验
 * 恰好提供其一；两者都缺省时留给 write 侧自动生成 itemId）。纯函数。
 */
function expandCoverageItemIds(input: Record<string, unknown>, label: string): Array<Record<string, unknown>> {
  if (input.itemIds === undefined) return [input];
  if (input.itemId !== undefined) {
    throw new ToolError('invalid_request', `${label} 的 itemId 与 itemIds 互斥：批量展开只传 itemIds，单项只传 itemId`);
  }
  const itemIds = input.itemIds;
  if (!Array.isArray(itemIds) || itemIds.length === 0 || !itemIds.every((id) => typeof id === 'string' && id.length > 0)) {
    throw new ToolError('invalid_request', `${label}.itemIds 必须是非空字符串数组（每个元素为已登记覆盖项的 itemId）`);
  }
  // F06（W5）：运行时上限与 tool-specs 的 maxItems: 200 对齐（绕过 schema 提示时服务端即时截断）。
  if (itemIds.length > 200) {
    throw new ToolError('invalid_request', `${label}.itemIds 一次最多展开 200 项（收到 ${itemIds.length}），请分批提交`);
  }
  const { itemIds: _ids, ...rest } = input;
  return (itemIds as string[]).map((itemId) => ({ ...rest, itemId }));
}

function expandCoverageItemIdsAll(inputs: readonly unknown[]): Array<Record<string, unknown>> {
  const expanded: Array<Record<string, unknown>> = [];
  for (const [index, raw] of inputs.entries()) {
    const input = asRecord(raw);
    if (!input) throw new ToolError('invalid_request', `coverageUpdates[${index}] 必须是对象`);
    expanded.push(...expandCoverageItemIds(input, `coverageUpdates[${index}]`));
  }
  return expanded;
}

function normalizeKbWriteDocArgs(
  args: Record<string, unknown>,
  existingClientKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...args };
  const docPath = typeof args.path === 'string' ? args.path : '';
  if (normalized.title === undefined && docPath) {
    normalized.title = path.posix.basename(docPath).replace(/\.md$/i, '');
  }
  if (Array.isArray(args.csvTableImports)) {
    normalized.csvTableImports = args.csvTableImports.map((raw) => {
      const item = asRecord(raw);
      if (!item || !Array.isArray(item.columns)) return raw;
      return { ...item, columns: item.columns.map((column, index) => normalizeCsvColumnCoordinate(column, index)) };
    });
  }
  if (Array.isArray(args.objects)) {
    normalized.objects = args.objects.map((raw) => {
      const object = asRecord(raw);
      if (!object) return raw;
      const copy: Record<string, unknown> = { ...object };
      if (copy.variantKey === undefined) copy.variantKey = 'default';
      if (copy.scopeKey === undefined && typeof copy.scopeText === 'string' && copy.scopeText.trim()) {
        copy.scopeKey = `scope_auto_${canonicalPayloadHash({ path: docPath, scopeText: copy.scopeText }, []).slice(0, 20)}`;
      }
      return copy;
    });
  }
  const sourceIds = Array.isArray(args.sources)
    ? args.sources.filter((source): source is string => typeof source === 'string') : [];
  if (Array.isArray(args.evidenceClaims)) {
    const evidenceOrdinal = new Map<string, number>();
    normalized.evidenceClaims = args.evidenceClaims.map((raw) => {
      const evidence = asRecord(raw);
      if (!evidence) return raw;
      const copy: Record<string, unknown> = { ...evidence };
      const selector = asRecord(copy.selector);
      const ref = asRecord(copy.sourceRef);
      const sourceId = typeof ref?.sourceId === 'string' ? ref.sourceId
        : sourceIds.length === 1 ? sourceIds[0] : undefined;
      if (sourceId && (!ref || ref.sourceId === undefined || ref.resourceId === undefined)) {
        const resourceId = typeof ref?.resourceId === 'string' ? ref.resourceId
          : selector?.kind === 'text_span' ? sourceId
            : selector?.kind === 'csv_cells' && typeof selector.resourcePath === 'string'
              ? `${sourceId}#csv:${path.posix.basename(selector.resourcePath)}`
              : selector?.kind === 'workbook_cells' && typeof selector.workbookName === 'string'
                ? `${sourceId}#workbook:${selector.workbookName}` : undefined;
        copy.sourceRef = { ...ref, sourceId, ...(resourceId ? { resourceId } : {}) };
      }
      if (copy.role === undefined) copy.role = 'supports';
      if (copy.nature === undefined) copy.nature = selector?.kind === 'media_region' ? 'machine_description' : 'direct';
      if (copy.clientKey === undefined) {
        const identity = canonicalPayloadHash({ objectKey: copy.objectKey, claimKey: copy.claimKey, sourceRef: copy.sourceRef }, []);
        let ordinal = (evidenceOrdinal.get(identity) ?? 0) + 1;
        let generated = `ev_auto_${canonicalPayloadHash({
          objectKey: copy.objectKey, claimKey: copy.claimKey,
          sourceRef: copy.sourceRef, ordinal,
        }, []).slice(0, 20)}`;
        // WP-C（R5）：自动键与既有键冲突时递增序号重生成——kb_edit_doc 追加
        // 同身份新证据时序号从 1 重启，会撞上首次写入生成的同名 ev_auto 键。
        while (existingClientKeys?.has(generated)) {
          ordinal += 1;
          generated = `ev_auto_${canonicalPayloadHash({
            objectKey: copy.objectKey, claimKey: copy.claimKey,
            sourceRef: copy.sourceRef, ordinal,
          }, []).slice(0, 20)}`;
        }
        evidenceOrdinal.set(identity, ordinal);
        copy.clientKey = generated;
      }
      return copy;
    });
  }
  if (Array.isArray(args.coverageUpdates)) {
    const coverageOrdinal = new Map<string, number>();
    normalized.coverageUpdates = args.coverageUpdates.flatMap((raw) => {
      const coverage = asRecord(raw);
      if (!coverage) return [raw];
      // P1.2（W3）：itemIds 批量展开（与 kb_edit_doc 同一校验）。
      return expandCoverageItemIds(coverage, 'coverageUpdates').map((expanded) => {
      const copy: Record<string, unknown> = { ...expanded };
      if (copy.itemId === undefined) {
        const identity = canonicalPayloadHash({ sourceId: copy.sourceId, category: copy.category }, []);
        const ordinal = (coverageOrdinal.get(identity) ?? 0) + 1;
        coverageOrdinal.set(identity, ordinal);
        copy.itemId = `cov_auto_${canonicalPayloadHash({
          sourceId: copy.sourceId, category: copy.category, ordinal,
        }, []).slice(0, 20)}`;
      }
      return copy;
      });
    });
  }
  if (normalized.operationId === undefined) {
    normalized.operationId = `op_auto_${canonicalPayloadHash(normalized, ['operationId', 'expectedDraftRevision']).slice(0, 32)}`;
  }
  return normalized;
}

/** v2 写入链声明幂等账本（calls）的稳定键：任务+operationId，不依赖
 * 桥接每次随机分配的 toolCallId（F06；kb_write_doc/kb_edit_doc 共用）。 */
function stableV2CallKey(nativeTaskId: string, operationId: string): string {
  return `v2_${nativeTaskId}_${operationId}`;
}

/** 回执重放：从 ArtifactReceipt 恢复 ToolResult（带幂等标记）。 */
function replayReceiptToolResult(receipt: { operationId: string; result: Record<string, unknown> }): ToolResult {
  const stored = receipt.result as { content?: Array<{ type: string; text: string }>; details?: Record<string, unknown> };
  return {
    content: (Array.isArray(stored.content) ? stored.content : [{ type: 'text', text: JSON.stringify(stored) }]) as Array<{ type: 'text'; text: string }>,
    details: { ...(stored.details ?? {}), idempotentReplay: true, operationId: receipt.operationId },
  };
}

/** 局部编辑坐标（§7）：参数文本 = 去 server 头与 # 标题行的正文
 * （与 kb_write_doc 的 markdown 参数同坐标）；解析 header 来源。 */
export function draftEditCoordinates(fileText: string): { paramLines: string[]; title: string; sources: string[] } {
  const stripped = stripStdHeader(fileText);
  const lines = stripped.split('\n');
  if (!lines[0]?.startsWith('# ')) {
    throw new ToolError('invalid_request', '草稿首行不是 # 标题（可能为旧格式/托管文档）；请用 kb_write_doc 整体重写');
  }
  const title = lines[0]!.slice(2);
  const paramLines = lines.slice(1);
  const sources: string[] = [];
  const headerMatch = /<!--\s*\nfeishu_sync_kb:\n([\s\S]*?)-->/.exec(fileText);
  if (headerMatch) {
    let inSources = false;
    for (const line of headerMatch[1]!.split('\n')) {
      const item = /^\s+-\s+(\S.*)$/.exec(line);
      if (item && inSources) sources.push(item[1]!.trim());
      else if (/^\s+sources:\s*$/.test(line)) inSources = true;
      else if (/^\S/.test(line)) inSources = false;
    }
  }
  return { paramLines, title, sources };
}

/** 补丁序列下的行区间平移：完全在前不变；完全在后随 delta；相交则夹取
 * 到新内容区间（起点仅在被删区间内前移；终点覆盖新内容末行）。 */
function shiftBodyRange(
  range: BodyRange,
  patches: Array<{ startLine: number; endLine: number; newLineCount: number }>,
): BodyRange {
  let start = range.startLine;
  let end = range.endLine;
  for (const patch of patches) {
    const delta = patch.newLineCount - (patch.endLine - patch.startLine + 1);
    if (end < patch.startLine) continue;
    if (start > patch.endLine) {
      start += delta;
      end += delta;
      continue;
    }
    const patchEndAfter = patch.startLine + patch.newLineCount - 1;
    if (start >= patch.startLine) start = patch.startLine;
    end = end <= patch.endLine ? patchEndAfter : Math.max(end + delta, patchEndAfter);
    if (start > end) start = end;
  }
  return { startLine: start, endLine: end };
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** D1/R5：分页字节预算。预算对象是**最终实际发送的 content 文本**
 * UTF-8 字节（含 JSON/XML 转义、坐标前缀、回执/资源页眉、segmentMap、
 * 声明与 cursor），不是原文切片——R5 反例：90 行×120 反斜杠源文 10,889B，
 * JSON 转义后响应 22,389B，旧只算原文的预算放行并登记全额回执。
 *
 * 阈值依据：pi MCP 客户端 `MCP_OUTPUT_MAX_BYTES = 20*1024 = 20480` 起
 * 对工具输出做中段截断（pi dist/extensions/mcp/tools.js 实核，实测
 * 7161f7 有 3/456 页被截）。软预算 17,000B 留 ~17% 裕量（封套/分隔符/
 * 测量误差）；硬上限 19,500B 留 ~5%，仅允许不可再分的原子单元（单行/
 * 单声明项） riding。超出硬上限的单行页改为显式跳行标记
 *（`<oversized_line>`），不登记回执、不声称完整读取。 */
const TOOL_PAGE_SOFT_BUDGET_BYTES = 17_000;
const TOOL_PAGE_HARD_CAP_BYTES = 19_500;
/** R5：kb_read_batch 游标内剩余队列 JSON 字节上限——base64 膨胀（约
 * 4/3）后必须还能装进软预算；超限时报精确错误引导拆分调用。 */
const KB_BATCH_QUEUE_JSON_MAX_BYTES = 8_000;

/** 最终文本字节（单一真相：与客户端截断同一口径）。 */
function textBytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** R5：raw_read 单窗口装配（纯数据，未登记回执；由 renderBudgetedRawReadPage
 * 定型后由调用方登记 window.receipts）。 */
interface RawReadWindow {
  slice: string[];
  displayLines: string[];
  truncated: boolean;
  continuation: BlankCsvSkip | null;
  readTrail: {
    receipts: Array<{ readReceiptId: string; resourceId: string; lineStart: number; lineEnd: number }>;
    resources: Array<{ resourceId: string; kind: 'text' | 'csv'; label: string; resourceHash: string; totalLines: number; nonEmptyCells?: number }>;
    imageResources: Array<{ resourceId: string; imageHash: string; derivedFrom: string }>;
    segmentMap: Array<Record<string, unknown>>;
  } | null;
  receipts: ReadReceiptRecord[];
}

/** R5：在 [1, hi] 上二分找最大使 measure(lineCount) ≤ softBudget 的整行
 * 窗口。measure 随窗口增长基本单调（空白折叠标记可致轻微非单调，只
 * 影响页体量最优性不影响正确性）；返回值由调用方重新组装并复核。 */
function fitWindowByBytes(
  hi: number,
  softBudget: number,
  measure: (lineCount: number) => number,
): number {
  if (hi <= 1 || measure(hi) <= softBudget) return Math.max(hi, 0);
  let lo = 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (measure(mid) <= softBudget) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** D2(a 提示面)：对象声明了 claims，但其正文范围（headingPath 解析或显式
 * bodyRange）内没有任何内容行——headingPath/bodyRange 极可能指向了错误
 * 小节（实测 B3c-B2 返工样本的机械可判子集）。只提示不拦截：csv 导入占
 * 位行、全文对象等合法场景不命中（占位行/正文行都非空）。 */
function collectClaimLocationHints(objects: unknown, markdownLines: string[]): string[] {
  if (!Array.isArray(objects)) return [];
  const hints: string[] = [];
  for (const raw of objects) {
    const input = asRecord(raw);
    if (!input || !Array.isArray(input.claims) || input.claims.length === 0) continue;
    const clientKey = typeof input.clientKey === 'string' ? input.clientKey : '?';
    let range: BodyRange | null = null;
    const headingPath = Array.isArray(input.headingPath) ? input.headingPath.filter((h): h is string => typeof h === 'string') : [];
    if (headingPath.length > 0) {
      range = resolveHeadingBodyRange(markdownLines, headingPath, 1);
    } else if (asRecord(input.bodyRange)) {
      range = parseBodyRange(input.bodyRange);
    }
    if (!range || range.startLine < 1 || range.endLine > markdownLines.length) continue;
    // 标题行本身不算内容（headingPath 解析的 startLine 即标题行）；
    // csvTableImports 占位行非空，不会命中。
    const hasContent = markdownLines
      .slice(range.startLine - 1, range.endLine)
      .some((line) => line.trim().length > 0 && !/^#{1,6}\s/.test(line));
    if (!hasContent) {
      hints.push(`对象 ${clientKey} 的正文范围（第 ${range.startLine}..${range.endLine} 行）没有内容行，但其 claims 不为空；核对 headingPath/bodyRange 是否指错小节`);
    }
  }
  return hints.slice(0, 4);
}
