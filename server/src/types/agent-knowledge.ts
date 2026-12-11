/**
 * Agent 标准知识库（F1 后端）类型定义
 *
 * 公共契约见 docs/design/agent-knowledge-design.md。本文件只承载类型与
 * 纯常量，不引入 IO。DTO 与 Config 段在此定义后被 ConfigManager /
 * LocalMapStore / 路由层共享。
 */

import type { BuildRunSpec, RateLimitCooldownState, RuntimeBinding, TerminationOutcome } from '../agent/build-runtime/contracts.js';
import type { BuildActorCheckpointPayload } from '../kb/build-actors.js';

// ============================================================================
// 配置段（Config 新增 agent + standardKb）
// ============================================================================

export interface AgentWorkspaceConfig {
  /** 'ws_' + 12 位随机 */
  id: string;
  name: string;
  /** 绝对路径，保存时 realpath 规范化 */
  path: string;
  createdAt: string;
}

export type AgentModelSource = 'app-llm' | 'pi-agent-dir';

export type AgentThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AgentModelConfig {
  source: AgentModelSource;
  /** app-llm：显式 provider/preset；缺省回落 llm.activeProviderId/activeModelId */
  providerId?: string;
  modelId?: string;
  /** pi-agent-dir：'provider/id' */
  piModel?: string;
  piThinkingLevels?: Record<string, AgentThinkingLevel[]>;
  thinkingLevel: AgentThinkingLevel;
  /** app-llm 注册 provider 用（上下文窗口），默认 128000 */
  contextWindow: number;
  /** 默认 32768 */
  maxTokens: number;
}

/** 图片理解通道配置（设计 §3.1，S2）。
 *
 * 只引用 `llm.providers` 既有注册表（providerId/modelId），不新增任何
 * key/秘密字段；凭证始终取自被引用 provider 的 apiKey。缺省 disabled。 */
export interface AgentVisionConfig {
  enabled: boolean;
  /** 引用 llm.providers[].id；缺省回落 activeProviderId */
  providerId?: string;
  /** 引用该 provider 的 models[].id；缺省回落 provider 默认预设 */
  modelId?: string;
  /** server 侧 HTTP 并发（describeMany），1..8，默认 3。不占 pi 进程槽 */
  concurrency: number;
  /** 单图上限（字节），默认 5 MiB，硬上限 20 MiB；超限 too_large */
  maxImageBytes: number;
  /** 单次构建最多理解的未缓存图片数，0..5000，默认 300；超出 limit */
  maxImagesPerBuild: number;
  /** 单图远端调用超时（毫秒），默认 120000 */
  timeoutMs: number;
}

export interface AgentConfig {
  runtime: { backend?: 'pi' | 'claude-code'; nodePath?: string; piCliPath?: string; claudeCliPath?: string };
  model: AgentModelConfig;
  /** 图片理解通道（S2）；缺省 disabled，见 buildDefaultAgentVisionConfig */
  vision: AgentVisionConfig;
  /** 任务编排参数；开关位于内置插件条目 orchestration，默认启用。 */
  orchestration: AgentOrchestrationConfig;
  maxConcurrentProcesses: number;
  idleTimeoutMinutes: number;
  workspaces: AgentWorkspaceConfig[];
}

/** 任务编排参数（S6，设计 kb-agent-upgrade §5.2/§5.3）。
 *
 * `enabled` 开关不在此处：它是 knowledge-workbench 内置包的「任务编排」
 * 插件条目（AppPluginStore，默认停用），随插件快照 revision 生效。 */
export interface AgentOrchestrationConfig {
  /** 每会话非终态（queued/running/blocked）任务上限，超出 task_queue_full。1..5，默认 5。 */
  maxActiveTasksPerSession: number;
  /** 子任务单轮（单次 prompt）超时分钟数。1..1440，默认 30。 */
  taskTimeoutMinutes: number;
}

export type KbBuildOrchestrationMode = 'legacy' | 'pi-amagi' | 'claude-native';

/** 新配置只接受 Pi 编排；旧值仍保留在历史构建和检查点契约中供读取。 */
export const KB_ORCHESTRATION_MODES: ReadonlySet<string> = new Set(['pi-amagi']);

/** 新构建缺省 Pi；显式旧值仅供历史兼容，不由配置接口写入。 */
export function resolveOrchestrationMode(config: Pick<StandardKbConfig, 'orchestrationMode'> | null | undefined): KbBuildOrchestrationMode {
  return config?.orchestrationMode === 'legacy' || config?.orchestrationMode === 'claude-native'
    ? config.orchestrationMode
    : 'pi-amagi';
}

export interface StandardKbConfig {
  /** 默认 false；true 恢复严格门禁，构建创建时冻结。 */
  strictGates?: boolean;
  outputRoot: string;
  retainReleases: number;
  buildBatchSize: number;
  /** S4：单元内每批源数（语义升级为「每批源数上限」；单元划分见 build-units.ts） */
  promptTimeoutMinutes: number;
  buildTimeoutMinutes: number;
  /** P2-S2（U42/§2.5）：每批有效字数预算。0 = 关闭（按源数分批的旧行为）；
   * 4000..400000；缺省 40000（ConfigManager 归一保证存在；越界钳制到边界）。
   * full 模式单元字数上限 = 该值 ×3（U44）。 */
  buildBatchWordBudget: number;
  /** 全部文本构建任务共享的并发上限，1..6，默认 DEFAULT_BUILD_CONCURRENCY（W2 P2.1：2→4；
   * A2 保留槽弹性化后同模型单池仍由 admissionPools 封顶，不会因并发上调而挤占审查槽）。 */
  buildConcurrency: number;
  /** B案 §3/§8：角色模型配置（撰写/审查必选，整合缺省跟随撰写，规划者
   * 缺省关闭）。additive 可选：旧配置无此字段 → 跟随活跃预设。 */
  buildRoles?: KbBuildRolesConfig;
  /** B案 §5：审查闭环预算。additive 可选：缺省 2/2。 */
  reviewPolicy?: KbReviewPolicyConfig;
  /** D3（A 案 §5.4）：显式配置时为单 release 证据资源总量上限。
   * 未设时按本次构建的冻结来源数分配额度；增量构建在原始发布基线
   * 上增加该额度。超限仍阻断发布。 */
  evidenceBudgetBytes?: number;
  /** 第一阶段固定 false（字段预留） */
  autoBuildAfterSync: boolean;
  /** 新配置固定 pi-amagi；旧模式只用于历史构建和检查点兼容。 */
  orchestrationMode?: KbBuildOrchestrationMode;
}

/** B案 §8 角色模型选择：引用 llm 注册表的 provider+model 预设，密钥不入
 * 构建记录；模型只从应用已配置的提供商中选择。 */
export interface KbBuildRoleConfig {
  /** 引用 llm.providers[].models[].id；'' = 跟随活跃预设
   * （llm.activeProviderId/activeModelId，构建期解析；同 AgentVisionConfig
   * 的回落模式）。 */
  modelPresetId: string;
  /** 预设 id 跨 provider 重名时定位；缺省回落 activeProviderId。 */
  providerId?: string;
  /** 思考强度（受控枚举，同 AgentModelConfig.thinkingLevel）；缺省 'off'。 */
  thinking?: AgentThinkingLevel;
}

export interface KbBuildRolesConfig {
  writer: KbBuildRoleConfig;
  reviewer: KbBuildRoleConfig;
  /** 整合者缺省跟随撰写模型（B案 §3） */
  integrator?: KbBuildRoleConfig;
  /** 规划者默认关闭（B案 §1/§3） */
  plannerEnabled?: boolean;
}

export interface KbReviewPolicyConfig {
  /** 每个审查对象最多自动修订轮数，1..5，默认 2（B案 §5）；同一审查对象
   * 换稿不重置预算。 */
  maxAutoRevisions?: number;
  /** 模型接口失败重试次数，0..5，默认 2（B案 §5）；与内容修订分开计数。 */
  maxInterfaceRetries?: number;
  /** S3 切片 C：审查提示词注入机械预检疑点段（kb/mechanical-precheck）。
   * additive 可选：缺省/旧配置无此键 = 关闭（提示词字节级不变）；仅
   * 显式 true 开启。值随 BuildSpec 冻结（=== true 才落 spec 键 → 缺省
   * 关闭时 specHash 不变，旧检查点可恢复）。预检结果只做提示不做门禁。 */
  mechanicalPrecheck?: boolean;
}

/** D3（A 案 §5.4）：单 release 证据资源总量缺省预算（20MB）。 */
export const DEFAULT_EVIDENCE_BUDGET_BYTES = 20 * 1024 * 1024;
/** 证据预算可设范围：1MB..2GB（宽容归一钳制；严格校验同界）。 */
export const EVIDENCE_BUDGET_MIN_BYTES = 1024 * 1024;
export const EVIDENCE_BUDGET_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** D3：解析证据资源预算（未设/非法回落缺省 20MB）。 */
export function resolveEvidenceBudgetBytes(config: Pick<StandardKbConfig, 'evidenceBudgetBytes'> | null | undefined): number {
  const value = config?.evidenceBudgetBytes;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_EVIDENCE_BUDGET_BYTES;
  return Math.min(EVIDENCE_BUDGET_MAX_BYTES, Math.max(EVIDENCE_BUDGET_MIN_BYTES, Math.floor(value)));
}

/** 文本构建并发缺省（kb-build-optimization-v2 P2.1：2→4；config-manager 与进程池回退值同源）。 */
export const DEFAULT_BUILD_CONCURRENCY = 4;

export function resolveBuildConcurrency(config: Partial<Pick<StandardKbConfig, 'buildConcurrency'>>): number {
  const value = config.buildConcurrency;
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(6, Math.max(1, Math.floor(value))) : DEFAULT_BUILD_CONCURRENCY;
}

export const DEFAULT_AGENT_MODEL_CONFIG: AgentModelConfig = {
  source: 'app-llm',
  thinkingLevel: 'off',
  contextWindow: 128_000,
  maxTokens: 32768,
};

export const DEFAULT_AGENT_VISION_TIMEOUT_MS = 120_000;
/** 单图硬上限 20 MiB（设计 §3.1）。 */
export const VISION_MAX_IMAGE_BYTES_CEILING = 20 * 1024 * 1024;

export function buildDefaultAgentVisionConfig(): AgentVisionConfig {
  return {
    enabled: false,
    concurrency: 3,
    maxImageBytes: 5 * 1024 * 1024,
    maxImagesPerBuild: 300,
    timeoutMs: DEFAULT_AGENT_VISION_TIMEOUT_MS,
  };
}

export function buildDefaultAgentOrchestrationConfig(): AgentOrchestrationConfig {
  return {
    maxActiveTasksPerSession: 5,
    taskTimeoutMinutes: 30,
  };
}

export function buildDefaultAgentConfig(_dataRoot: string): AgentConfig {
  return {
    runtime: { backend: 'pi' },
    model: { ...DEFAULT_AGENT_MODEL_CONFIG },
    vision: buildDefaultAgentVisionConfig(),
    orchestration: buildDefaultAgentOrchestrationConfig(),
    maxConcurrentProcesses: 3,
    idleTimeoutMinutes: 10,
    workspaces: [],
  };
}

export function buildDefaultStandardKbConfig(dataRoot: string): StandardKbConfig {
  return {
    outputRoot: defaultKbOutputRoot(dataRoot),
    retainReleases: 3,
    buildBatchSize: 10,
    buildBatchWordBudget: 40_000,
    promptTimeoutMinutes: 15,
    buildTimeoutMinutes: 180,
    buildConcurrency: DEFAULT_BUILD_CONCURRENCY,
    buildRoles: {
      writer: { modelPresetId: '' },
      reviewer: { modelPresetId: '' },
      plannerEnabled: false,
    },
    reviewPolicy: { maxAutoRevisions: 2, maxInterfaceRetries: 2 },
    autoBuildAfterSync: false,
    orchestrationMode: 'pi-amagi',
  };
}

export function defaultKbOutputRoot(dataRoot: string): string {
  // posix join：dataRoot 在两平台都是绝对路径，标准库目录名固定
  const sep = dataRoot.includes('\\') ? '\\' : '/';
  return `${dataRoot.replace(/[\\/]+$/, '')}${sep}standard-kb`;
}

// ============================================================================
// 就绪诊断（§3.2）
// ============================================================================

export type ReadinessCode =
  | 'ready'
  | 'node_missing'
  | 'node_too_old'
  | 'pi_missing'
  | 'pi_version_unsupported'
  | 'pi_spawn_failed'
  | 'claude_missing'
  | 'claude_spawn_failed'
  | 'claude_protocol_unsupported'
  | 'model_unconfigured'
  | 'model_auth_missing';

export const PI_SUPPORTED_RANGE = '>=1.4.0 <2.0.0';
export const NODE_MIN_VERSION = '22.19.0';

export interface AgentStatusDto {
  code: ReadinessCode;
  message: string;
  runtime: {
    nodePath: string | null;
    nodeVersion: string | null;
    piCliPath: string | null;
    piVersion: string | null;
    supportedRange: string;
    backend?: 'pi' | 'claude-code';
    claudeCliPath?: string | null;
    claudeVersion?: string | null;
  };
  model: {
    source: AgentModelSource;
    model: string | null;
    available: string[];
    capabilities?: Record<string, AgentThinkingLevel[]>;
  };
  processes: { running: number; max: number; /** B 案 §6：构建通道诊断（容量 N 独立，总上限 = N + max，如实上报） */ build?: { running: number; capacity: number } };
  checkedAt: string;
}

// ============================================================================
// 标准库（§6 / §9.2）
// ============================================================================

export interface RawSourceSnapshotEntry {
  objToken: string;
  objType: string;
  title: string;
  relPath: string;
  contentHash: string;
  objEditTime: string | null;
  /** Versioned payload digest for change detection. Integrity still uses contentHash. */
  comparisonHash?: string;
  /** S3：源关联图片合并哈希（按 src 排序逐图 sha256 再合并）；无图 null。
   * contentHash 公式不变；旧 manifest 无此字段视为未变（U4） */
  mediaHash?: string | null;
  /** S3：图片引用计数 */
  imageCount?: number;
  /** P0-S7（设计 P0 §5.5）：白板旁路文字合并哈希（按引用顺序逐板
   * sha256(origin\0抽取文字) 再拼接后整体 sha256）；无旁路文字为 ''。
   * 旁路文件不进 contentHash/mediaHash——contentHash 公式不变，升级不
   * 触发全量 changed；旧 manifest 无此字段视为未变（additive 兼容） */
  whiteboardTextHash?: string;
  /** Descriptions actually incorporated into the published documents. This is
   * updated only after all documents depending on this source are rewritten. */
  visionDescriptionHash?: string;
  visionDescribedCount?: number;
}

export interface KbManifestDoc {
  docId: string;
  path: string;
  title: string;
  summary: string;
  headings: string[];
  tags: string[];
  sources: string[];
  contentHash: string;
  updatedInBuild: string;
}

export interface KbManifest {
  schemaVersion: number;
  releaseId: string;
  buildId: string;
  mode: 'incremental' | 'full';
  baseReleaseId: string | null;
  publishedAt: string;
  model: string | null;
  sourceSnapshot: RawSourceSnapshotEntry[];
  docs: KbManifestDoc[];
  skippedSources: Array<{ objToken: string; reason: string }>;
  /** An independently validated release emitted while its build continues. */
  publicationStage?: 'progressive' | 'final';
  promotedPaths?: string[];
  /** Hashes of the reviewed staging bytes, before release compilation. */
  promotionHashes?: Record<string, string>;
  /** Default incremental evidence allowance origin, frozen across stage releases. */
  evidenceBudgetOriginBytes?: number;
  /** A案 §10.2 manifest v2：组织元数据（knowledge.json 的版本/哈希与覆盖
   * 模式）。v2 = schemaVersion:2 且必含 organization（isKbManifestV2）；
   * 旧读者遇 v2 应报不支持，禁止静默读无状态内容。 */
  organization?: KbOrganizationManifestSection;
  /** A案 §5.4/§6.2：证据资源索引（evidence-resources.json）路径与哈希 */
  evidence?: { resourcesPath: string; hash: string };
  /** A案 §4.2：治理文件（governance.json，本 release 使用的人工决定与
   * 审查凭据）路径与哈希 */
  governance?: { path: string; hash: string };
}

export const KB_MANIFEST_SCHEMA_V2 = 2;

export interface KbOrganizationManifestSection {
  schemaVersion: number;
  /** knowledge.json 相对 release 根路径 */
  path: string;
  hash: string;
  /** managed = 全库纳管；mixed = 已纳管按对象门禁 + 未纳管完整文档显式登记
   * legacy-unclassified 原样保留（A案 §10.2） */
  coverageMode: 'managed' | 'mixed';
}

/** v2 判定（A案 §10.2）：schemaVersion:2 且必含 organization；缺组织段
 * 的 schemaVersion:2 视为非法 v2（老消费者忽略新状态会造成静默误用）。 */
export function isKbManifestV2(manifest: KbManifest): boolean {
  return manifest.schemaVersion === KB_MANIFEST_SCHEMA_V2 && manifest.organization !== undefined;
}

export interface KbCurrentPointer {
  schemaVersion: number;
  releaseId: string;
  publishedAt: string;
}

export type KbSourceState = 'current' | 'changed' | 'missing' | 'excluded' | 'deleted' | 'packaged';

export interface KbStatusDto {
  outputRoot: string;
  current: null | {
    releaseId: string;
    buildId: string;
    publishedAt: string;
    docCount: number;
    sourceCount: number;
    model: string | null;
    imported?: boolean;
  };
  pending: { added: number; changed: number; removed: number };
  activeBuild: KbBuildDto | null;
}

export interface KbTreeNode {
  name: string;
  path: string;
  type: 'dir' | 'doc';
  docId?: string;
  title?: string;
  children?: KbTreeNode[];
}

export interface KbDocDto {
  docId: string;
  path: string;
  title: string;
  summary: string;
  tags: string[];
  markdown: string;
  releaseId: string;
  updatedInBuild: string;
  sources: Array<{
    objToken: string;
    title: string;
    relPath: string;
    state: KbSourceState;
  }>;
}

export type KbBuildStatus =
  | 'queued'
  | 'preflight'
  | 'running'
  | 'validating'
  | 'publishing'
  /** T2b（B 案 §7）：publishMode=confirm 时最终候选就绪后的待确认态 */
  | 'awaiting_release'
  | 'published'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface KbBuildDto {
  id: string;
  mode: 'incremental' | 'full';
  status: KbBuildStatus;
  noChanges: boolean;
  baseReleaseId: string | null;
  releaseId: string | null;
  model: string | null;
  counts: {
    sourceTotal: number;
    added: number;
    changed: number;
    removed: number;
    docsWritten: number;
    docsDeleted: number;
  };
  progress: KbBuildProgressDto;
  /** S4：本次构建并行度（实际生效值） */
  parallelism: number;
  /** S4：构建警告（如 images_unavailable），随构建历史持久化 */
  warnings: KbBuildWarning[];
  /** S1（构建编排优化 §3）：构建度量（可选——旧记录无此列时缺省） */
  metrics?: KbBuildMetrics | null;
  error: null | { code: string; message: string };
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** 重构 v2：构建创建时冻结的编排模式（additive：legacy 缺省；历史行
   * 无活动条目时不回填，前端按缺省=legacy 处理）。 */
  orchestrationMode?: 'legacy' | 'pi-amagi';
  /** 当前状态已包含至此的事件；重启/恢复连接据此跳过旧终态。 */
  eventSeq?: number;
  recovery?: { canResume: boolean; reason: string | null; checkpointAt: string | null; draftCount: number; completedBatches: number; totalBatches: number };
}

export interface KbBuildReportIssue {
  rule?: string;
  docPath?: string;
  demotedFrom?: 'blocking';
  path?: string;
  objToken?: string;
  code: string;
  message: string;
  /** Legacy reports may omit this; missing severity must not be called a warning. */
  severity?: 'blocking' | 'warning';
}

// ============================================================================
// 构建进度（S4 §4.6：多 worker / 单元 / 图片维度）
// ============================================================================

export type KbBuildStage = 'snapshot' | 'describing_images' | 'units' | 'reviewing' | 'finishing' | 'validating' | 'publishing';

export interface KbBuildUnitsProgress {
  total: number;
  done: number;
  running: number;
  failed: number;
  retried: number;
}

export type KbBuildWorkerState = 'waiting_slot' | 'running' | 'finishing' | 'exited';

export interface KbBuildWorkerProgress {
  workerId: string;
  state: KbBuildWorkerState;
  unitId: string | null;
  unitBatchIndex: number;
  unitBatchTotal: number;
}

export interface KbBuildImagesProgress {
  total: number;
  described: number;
  cached: number;
  unavailable: number;
}

export interface KbBuildProgressDto {
  /** 兼容字段：已完成批次 / 全部批次 + 1（收尾轮） */
  batchIndex: number;
  batchTotal: number;
  stage: KbBuildStage | null;
  units: KbBuildUnitsProgress;
  workers: KbBuildWorkerProgress[];
  images: KbBuildImagesProgress;
}

// ============================================================================
// T2b（B 案 §4/§5/附录 B）：编排流水进度 DTO —— 同一份 BuildOrchestration
// 数据源派生，不生成第二份统计
// ============================================================================

export interface KbBuildOrchestrationTaskDto {
  taskId: string;
  role: string;
  unitId: string | null;
  /** 任务规格修订（B 案附录 A TaskSpec.revision） */
  revision: number;
  /** 审查/修订轮次（write/integrate 的 r<n>；接口重试为 #<n> 后缀任务） */
  round: number;
  attempt: number;
  execState: string;
  artifactState: string;
  acceptanceState: string;
  /** 依赖未满足时的等待原因（taskId + 未满足条件） */
  waitingOn: string[];
  /** 该任务使用的角色模型（来自冻结 BuildSpec；''=跟随活跃预设） */
  model: { modelPresetId: string; providerId?: string; thinking?: string };
  /** 逻辑审查对象剩余自动修订预算（仅 write/integrate 任务） */
  revisionBudget: { usedAutoRevisions: number; maxAutoRevisions: number } | null;
  /** 该单元/整合范围最新审查报告的未关闭阻断问题数（无报告为 0） */
  blockingIssues: number;
}

export interface KbBuildOrchestrationReviewSummary {
  /** 已完成写入（产物可用）的单元数 */
  unitsWritten: number;
  /** 内容验收通过（含整合）的单元数 */
  unitsReviewed: number;
  /** 待修订/待裁定（needs_revision + pending_decision）单元数 */
  unitsPendingRevision: number;
  /** 整合/最终复核就绪标记与沿用文档数（B 案 §4 沿用披露） */
  integration: { integratePassed: boolean; finalReviewDone: boolean; carriedOverDocs: number };
}

export interface KbBuildOrchestrationDto {
  buildId: string;
  spec: {
    specHash: string | null;
    publishMode: 'auto' | 'confirm';
    concurrency: number;
    maxAutoRevisions: number;
    maxInterfaceRetries: number;
    /** D5（A 案 §4.2）：构建启动时冻结的治理决定快照哈希（进度可见；
     * 无冻结文件/旧检查点为 null）。 */
    governanceSnapshotHash?: string | null;
    /** D5（B 案 §3）：规划者是否启用（复用撰写模型，默认关闭） */
    plannerEnabled?: boolean;
  };
  ended: boolean;
  endReason: string | null;
  tasks: KbBuildOrchestrationTaskDto[];
  reviewSummary: KbBuildOrchestrationReviewSummary;
  lateReceiptCount: number;
  /** 接口失败重试总次数（与内容修订分开计数，B 案 §5） */
  interfaceRetryTotal: number;
  autoRevisionUsage: Record<string, number>;
}

// ============================================================================
// 重构 v2：Leader 监督构建（设计 §8 接口与持久化结构）
//
// 运行层契约（BuildRunSpec/RuntimeBinding/RuntimeEvent/CapabilityReport/
// CancelResult/BuildRuntimeAdapter）以 agent/build-runtime/contracts.ts 为
// 唯一规范，本文件不再维护同名兼容形状；此处只保留应用侧监督快照
// （检查点）与进度 DTO。claude-native 未经能力验收前不得启动。
// ============================================================================

/** 监督视角的任务身份快照（观测展示与恢复记录；写入授权真相在
 * BuildActorStore 的 ActorBinding，两侧按 nativeTaskId 对齐）。 */
export interface LeaderActorRecord {
  nativeTaskId: string;
  parentTaskId: string | null;
  generation: number;
  /** F09：登记时的运行 epoch（旧记录缺省；跨 epoch 旧任务仅作历史，
   * 不参与当前活跃/idle 判定）。 */
  runtimeEpoch?: number;
  role: string;
  status: 'pending' | 'confirmed' | 'revoked';
  execState: string | null;
  lastEventAt: string;
}

/** 最近一次发布申请的监督快照（裁定真相在 BuildActorStore.publishRequests
 * 与发布校验管线回执）。 */
export interface LeaderPublishRequestSnapshot {
  requestId: string | null;
  candidateRevision: string;
  summary: string;
  accepted: boolean;
  status: 'pending' | 'accepted' | 'rejected' | 'not_wired' | null;
  decidedAt: string;
}

/** 材料冻结面（恢复前置比对：源快照哈希与基准版本；运行层 spec 不携带）。 */
export interface LeaderRunMaterial {
  mode: 'full' | 'incremental';
  sourceSnapshotHash: string;
  baseReleaseId: string | null;
}

/**
 * Leader 监督运行的持久化状态（检查点 leaderRun 字段）。
 *
 * schemaVersion 2：spec/binding 直接采用运行层 runtime contracts 形状
 * （版本 1 的自造契约已废弃，旧检查点按无效拒读，不伪造恢复）；成果
 * 账本以 actorPayload 全量随检查点落盘——恢复时以 staging build-actors
 * 文件为权威、payload 为兜底（两源 buildId/generation 校验后回灌）。
 */
export interface LeaderRunCheckpointState {
  schemaVersion: 2;
  orchestrationMode: 'pi-amagi';
  generation: number;
  /** F09：运行 epoch（Pi 会话/amagi 内部库边界；fresh=1、rebuild 递增、
   * 原会话续接不变；旧检查点缺省 → legacy 目录布局解释）。 */
  runtimeEpoch?: number;
  spec: BuildRunSpec;
  /** 材料冻结面（恢复时与当前快照/基准比对；不一致拒绝恢复） */
  material: LeaderRunMaterial;
  binding: RuntimeBinding | null;
  /** 已处理事件游标（source → 游标值；跨代次重启后按代次键去重） */
  eventCursor: Record<string, string>;
  /** 监督视角身份快照（观测；权威在 BuildActorStore） */
  actors: LeaderActorRecord[];
  /** BuildActorStore.exportCheckpointPayload() 全量（回执/审查/分配/交接/
   * 问题清单/发布申请；恢复兜底用，文件才是权威） */
  actorPayload: BuildActorCheckpointPayload | null;
  /** F15：轮次计数持久化（跨恢复累计；旧检查点缺省 → 未知，不得回退为 0/0）。 */
  rounds?: { started: number; ended: number } | null;
  /** F10：最近一次终止对账（unconfirmed 阻断第二 Leader，换 epoch 也不能
   * 绕过；旧检查点缺省 → 无终止记录，不伪造）。 */
  termination?: TerminationOutcome | null;
  /** 空闲提醒只发一次（再空闲即 leader_idle） */
  idleRemindedAt: string | null;
  publishRequest: LeaderPublishRequestSnapshot | null;
  /** 发布窗口结算锁（发布被接受后写入：不再接受新发布申请；子任务写令牌已撤销） */
  publishLock?: { candidateHash: string; revision: string | null; settledAt: string } | null;
  /** Leader 末次轮次用量（runtime 事件 usage；非累计口径，不冒充累计） */
  lastUsage: { inputTokens: number; outputTokens: number; at: string } | null;
  /** 结束原因（监督结束时写入；恢复时用于展示） */
  endedReason: string | null;
  updatedAt: string;
}

/**
 * Leader 运行进度 DTO（侧栏/诊断端点）。无可靠来源的字段如实为 null，
 * 不虚构百分比/累计用量/排队原因。
 */
export type LeaderTaskFailureCategory = 'rate-limit' | 'authentication' | 'network' | 'other';

export interface LeaderTaskFailureDiagnostic {
  category: LeaderTaskFailureCategory;
  model?: string;
  summary?: string;
}

export interface LeaderRunProgressDto {
  buildId: string;
  orchestrationMode: 'pi-amagi';
  generation: number;
  /** F09：当前运行 epoch（旧检查点缺省 → null；历史任务按 task.runtimeEpoch 过滤）。 */
  runtimeEpoch: number | null;
  leader: {
    sessionId: string | null;
    pid: number | null;
    /** 恢复级别（runtime BuildResumeCapability 投影）：session=原会话续接；
     * artifact=成果级重建；none=不支持。 */
    resumeCapability: 'session' | 'artifact' | 'none';
  } | null;
  tasks: Array<{
    nativeTaskId: string;
    role: string;
    parentTaskId: string | null;
    status: LeaderActorRecord['status'];
    execState: string | null;
    rateLimitedModel?: string;
    failureDiagnostic?: LeaderTaskFailureDiagnostic;
    lastEventAt: string;
    /** F09：登记时 epoch/generation（历史任务 ≠ 当前 runtimeEpoch，前端不得计入当前并发）。 */
    runtimeEpoch: number | null;
    generation: number;
  }>;
  rounds: { started: number; ended: number } | null;
  idle: { remindedAt: string | null; lastActivityAt: string | null };
  /** P3.2：连续子任务失败退避冷却（≥3 次无成功 → 15s→30s→60s，成功即清零）；旧监督器/旧检查点无此字段。 */
  rateLimitCooldown?: RateLimitCooldownState;
  publishRequest: LeaderPublishRequestSnapshot | null;
  /**
   * F10：进程终止对账安全摘要（不含个体合令牌等细节）。unconfirmed 时
   * termination='termination-unconfirmed' 且恢复受阻（前端需显式提示）。
   * null=无终止记录（运行中或旧检查点）。
   */
  processTermination: {
    state: 'confirmed' | 'unconfirmed';
    at: string;
    note: string;
    /** 未确认个体 pid（含 pid 未知项的 0 占位）；空=全部收口。 */
    unconfirmedPids: number[];
  } | null;
  /** 成果/问题/用量汇总（来源 actorStore 与 runtime 事件；无可靠来源=null） */
  summary: {
    /** 已接受文档数（actorStore 回执去重 paths） */
    acceptedDocumentCount: number | null;
    /** 未解决 blocking 问题数（最新问题清单） */
    openBlockingCount: number | null;
    /** 活动输出分配数 */
    activeAssignments: number | null;
    /** 子任务排队原因细分（amagi 准入内部不可观测；如实 null） */
    queueReason: string | null;
    /** 末次 Leader 轮次用量（非累计；子任务用量不经 Leader RPC 事件） */
    lastUsage: { inputTokens: number; outputTokens: number; at: string } | null;
    /** 累计用量（父子去重后不可得；如实 null，不重复计数父子 token） */
    cumulativeUsage: null;
  };
  endedReason: string | null;
  /** 终止状态（监督视角）：cancelling=已请求取消未落地；finished=已结束；
   * none=运行中；无可靠来源（仅检查点）时 null，不虚构 */
  /**
   * 终止状态：none=运行中；cancelling=取消已请求；finished=已结束且对账无
   * 未确认项；termination-unconfirmed（F10）=已结束但终止对账未确认（恢复
   * 受阻，需人工确认残留）——优先于 finished 呈现，不把未确认回收当完成。
   */
  termination?: 'none' | 'cancelling' | 'finished' | 'termination-unconfirmed' | null;
  /** 冻结工作流 skill（构建专用物化：路径 + 内容哈希=workflowRevision；供 probe/UI 核对） */
  skill?: { path: string; revision: string } | null;
  eventCursor: Record<string, string>;
  updatedAt: string;
}

export interface KbBuildWarning {
  code: string;
  count: number;
  message: string;
}

// ============================================================================
// 构建度量（构建编排优化方案 S1/S2：kb_builds.metrics_json 的对象形状）
// ============================================================================

/** 阶段角色（S1 §阶段耗时）：write 首写 / review 独立审查 / revise 定向
 * 修订（含整合修订）/ integrate 整合 / final 最终复核与收尾轮 /
 * plan 组织规划轮（D5，仅 plannerEnabled 时出现）。 */
export type KbBuildMetricsPhaseRole = 'write' | 'review' | 'revise' | 'integrate' | 'final' | 'plan';

/** 单元规模条目（words 仅在 buildBatchWordBudget>0 时统计，否则为 0）。 */
export interface KbBuildMetricsUnit {
  unitId: string;
  sources: number;
  words: number;
  bytes: number;
}

/** 一轮模型执行的起止与时长（来源为构建期 emit 挂点采集）。 */
export interface KbBuildMetricsPhase {
  unitId: string | null;
  role: KbBuildMetricsPhaseRole;
  round: number;
  startedAt: string;
  finishedAt: string;
  ms: number;
}

/** token 用量累计；运行时事件不携带用量时为 null（如实标注未采集，
 * 不编造）。 */
export interface KbBuildTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** S3 切片 C：单次机械预检的发现计数（每审查主体一条；kind 计数与
 * truncated 分开记录）。unitId=null 表示最终复核（整版范围）。 */
export interface KbBuildMetricsPrecheck {
  unitId: string | null;
  scope: 'unit' | 'integration';
  /** 按 finding kind 计数（截断后实际报告的条数；与 truncated 相加=total） */
  findingsByKind: { number_missing: number; number_added: number; condition_dropped: number; term_variant: number };
  /** 超出 maxFindings 被截断的条数 */
  truncated: number;
}

/** S1 构建度量对象（纯诊断，随 kb_builds.metrics_json 持久化）。 */
export interface KbBuildMetrics {
  /** 单元规模分布与最大单元 words 占比（maxWordsShare；words 全 0 时 null） */
  units: { total: number; perUnit: KbBuildMetricsUnit[]; maxWordsShare: number | null };
  /** 各轮次起止与时长（仅模型执行段；排队等待另计 queueWaits） */
  phases: KbBuildMetricsPhase[];
  /** 超过采集/聚合上限被丢弃的阶段条数（additive 可选：未截断的旧
   * metrics_json 不带此字段，与「没发生」可区分） */
  phasesDropped?: number;
  /** build 通道 acquire 排队等待（入队→授予的毫秒差；立即授予不计入） */
  queueWaits: { count: number; totalMs: number; maxMs: number };
  /** 审查汇总：blocking/suggestion 问题数（orchestrated）与自动修订轮数 */
  review: { blocking: number; suggestion: number; revisions: number };
  /** null = 本次构建无用量来源（禁止编造数值） */
  tokenUsage: KbBuildTokenUsage | null;
  /** writer/reviewer 解析后 provider+model 是否一致；无法判定（无冻结
   * resolvedRoles，如 legacy/claude-code）为 null */
  reviewerSameModelAsWriter: boolean | null;
  /** S3 切片 C：机械预检发现计数（每审查主体一条）。additive 可选：
   * 开关关闭（无采集）的旧 metrics_json 不带此字段。 */
  precheck?: KbBuildMetricsPrecheck[];
  /** WP-F（kb-build-speedup）：pi-amagi 编排构建度量段。additive 可选：
   * legacy 流水与旧 metrics_json 不带此字段。 */
  orchestration?: KbBuildMetricsOrchestration;
}

/**
 * WP-F（kb-build-speedup）：pi-amagi 编排构建度量（kb_builds.metrics_json 的
 * orchestration 段）。
 *
 * 数据来源全部为服务端权威落盘记录，不解析模型会话 JSONL：
 * - build-actors 账本（<outputRoot>/.staging/<buildId>/build-actors/ 下的
 *   actors/reviews/receipts/publish-requests/events.jsonl）；
 * - amagi dispatch 审计 journal（<epochRoot>/home/amagi/data/journal/
 *   dispatch.jsonl：dispatch→settle 在途区间）；
 * - <epochRoot>/dispatch-rejections.jsonl（应用侧派发拒绝审计，WP-F 起
 *   由 BuildRuntimeHost 追加；旧构建无此文件 → dispatchRejections 省略）；
 * - kb_builds 自身时间戳（started_at/finished_at/docs_written/source_total）。
 *
 * 无法推导的字段如实省略或置 null（notes 说明缺口），禁止编造数值。
 */
export interface KbBuildMetricsOrchestration {
  /** 构建墙钟（kb_builds.started_at → finished_at；未收口终态按采集时刻，
   * notes 注明）。含 preflight/发布，不含队列等待（创建即开始）。 */
  wallClockMs: number;
  /** 本轮产出文档数（kb_builds.docs_written）与工作集源数（source_total）。 */
  docsPublished: number;
  sourcesTotal: number;
  /** 派发计数（build-actors/actors.json 按角色；含 task_resume 续接产生的
   * 新身份）：luban 写作 / diting 独立审查 / baize 调研。null = actors.json
   * 不可得（缺失/损坏，notes 注明）；真实空数组 = 0（R5-02）。 */
  authorDispatches: number | null;
  reviewDispatches: number | null;
  researchDispatches: number | null;
  /** 每篇文档审查轮数分布与首审结论（reviews.json 按 scopePaths 归组；
   * 无 scopePaths 的旧回执不计入每篇口径，notes 注明）。null =
   * reviews.json 不可得；真实空文件 = docsReviewed 0（R5-02）。 */
  revisionRounds: {
    /** 收到至少一次（有范围）审查的文档数 */
    docsReviewed: number;
    /** 有范围审查回执总数 */
    totalReviews: number;
    /** 每篇文档审查次数中位数（无审查 → null） */
    roundsMedian: number | null;
    roundsMax: number | null;
    /** 每篇文档首审（最早回执）结论计数（未识别 verdict 不计入） */
    firstVerdicts: { pass: number; needs_revision: number; insufficient_material: number; fail: number };
    /** 首审 pass 的文档占比（docsReviewed=0 → null） */
    firstPassRate: number | null;
  } | null;
  /** 发布门拒绝计数（publish-requests.json status=rejected 按 result.reason
   * 计，缺 reason 计 unknown）。空对象 = 真实无拒绝；null = 文件不可得
   * （R5-02，不冒充“无拒绝”）。 */
  publishRejections: Record<string, number> | null;
  /** 派发守卫/任务系统拒绝计数（dispatch-rejections.jsonl 按 code 计；
   * 空对象 = 真实无拒绝）。additive 可选：记录文件不可得（WP-F 之前的
   * 旧构建/损坏）不带此键，不编造。 */
  dispatchRejections?: Record<string, number>;
  /** 模型池并发（amagi dispatch journal 的 session→settle 区间推导，
 * 即真实运行中的会话数；journal 缺失时按账本 actor_confirmed→
   * handoff_submitted 近似并注明 derivation）。
   * 无任何区间来源 → peak/avg 为 null、derivation='none'；区间不完整时
   * avgInflight 可能为 null（只给 peak，notes 注明）。 */
  pool: {
    peakInflight: number | null;
    /** 时间加权平均运行并发（窗口=首个 session → 最后一次 settle） */
    avgInflight: number | null;
    /** 推导口径：journal-session=审计 session→settle 区间；actor-events=
     * 账本事件近似（含排队间隙）；none=无来源 */
    derivation: 'journal-session' | 'actor-events' | 'none';
    /** 派发在途（dispatch→最终 settle，含排队与待修订间隙）并发峰值/均值
     * ——R2 排队深度的直接度量。additive 可选：无 journal 时省略。 */
    submittedPeakInflight?: number | null;
    submittedAvgInflight?: number | null;
  };
  /** 每篇文档首稿→发布结算耗时分布（receipts 首个 write/edit 回执 →
   * publish_settled/accepted settledAt/finished_at；nearest-rank 分位）。
   * additive 可选：receipts.json 可读且到达发布才带此键（可读且为空 =
   * 真实 count 0；不可得/未发布则省略并在 notes 注明，R5-02）。 */
  firstDraftToPublish?: {
    count: number;
    p50Ms: number;
    p90Ms: number;
    maxMs: number;
  };
  /** 数据缺口/口径说明（人读）；无缺口不带键。 */
  notes?: string[];
}

// ============================================================================
// 会话（§7 / §9.3）
// ============================================================================

export type AgentSessionMode = 'discuss' | 'work';

export type AgentSessionState = 'idle' | 'starting' | 'streaming' | 'error';

export type SessionModelConfig = Pick<AgentModelConfig, 'source' | 'providerId' | 'modelId' | 'piModel' | 'thinkingLevel'>;

export interface AgentSessionDto {
  localResources?: boolean;
  approvalMode?: 'ask' | 'auto';
  backend?: 'pi' | 'claude-code';
  model?: SessionModelConfig | null;
  id: string;
  title: string;
  mode: AgentSessionMode;
  workspace: null | { id: string; name: string; path: string };
  state: AgentSessionState;
  lastError: null | { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}

export interface AgentToolCallDto {
  id: string;
  name: string;
  argsSummary: string;
}

export interface AgentAttachmentDto {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'image' | 'document';
  textLength: number;
  lineCount: number;
  note?: string;
}

export interface AgentMessageDto {
  /** Native Pi thinking blocks, retained separately from assistant prose. */
  thinking?: string;
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  at: string;
  text?: string;
  attachments?: AgentAttachmentDto[];
  toolCalls?: AgentToolCallDto[];
  tool?: {
    callId: string;
    name: string;
    isError: boolean;
    resultSummary: string;
  };
  error?: { code: string; message: string };
  model?: string;
}

export interface KbMcpStdioInfo {
  available: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  alternative: { command: string; args: string[]; note: string };
  snippet: string;
}

export interface KbMcpHttpInfo {
  available: boolean;
  url: string;
  headers: Record<string, string>;
  snippet: string;
}

export type KbMcpInfoDto = KbMcpStdioInfo | KbMcpHttpInfo;

// ============================================================================
// 任务编排（S6，设计 kb-agent-upgrade §5.4）
// ============================================================================

export type AgentTaskStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** 终态：不再被 TaskService 推进；blocked 可经作答回到 queued。 */
export const AGENT_TASK_TERMINAL_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  'done',
  'failed',
  'cancelled',
  'interrupted',
]);

export interface AgentTaskDto {
  id: string;
  sessionId: string;
  role: string;
  title: string;
  status: AgentTaskStatus;
  /** queued 时为会话内排队序（1 起，按 created_at,id）；其余为 null */
  queuePosition: number | null;
  rounds: number;
  outputDir: string | null;
  questions: string | null;
  result: string | null;
  /** true = 展示层已截断（工具返回 20000 字符 / 库内 64KB 上限） */
  resultTruncated: boolean;
  error: null | { code: string; message: string };
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

// ============================================================================
// 工具规格（§7.1）
// ============================================================================

export type AgentRunKind = 'discuss' | 'work' | 'build' | 'probe' | 'task';

/**
 * S6 子任务运行（depth=1）：基线工具集为空，实际白名单由 TaskService
 * 按「角色请求 ∩ 父会话模式工具集 ∩ 已知工具」冻结后经
 * createRunContext({ allowedToolsOverride }) 显式授予；task_* 永不进入
 * 子任务白名单（防递归派发）。
 */

export interface AgentToolSpec {
  name: string;
  label: string;
  description: string;
  /** 纯 JSON Schema（pi 校验器按 JSON Schema type 工作） */
  parameters: Record<string, unknown>;
}

export interface AgentRunContext {
  runKind: AgentRunKind;
  sessionId?: string;
  buildId?: string;
  workspaceRoot?: string;
  stagingRoot?: string;
  allowedTools: string[];
  createdAt: number;
}

// S10：app_command（ops 工具族）进入 discuss/work 基线面（Build/Task 不下发）；
// 白名单成员由 agent-tool-service 的族注册表派生，此处仅保证 pi --tools 参数面同步。
// S3：raw_read_image 追加进 discuss/work 基线面（会话侧按需识图）；
// S4：kb_unit_done 追加进 build 基线面（逐单元上报）。
// P1-S4：raw_links（引用关系查询，只读）追加进 discuss/work/build 三面。
// P2-S4：raw_comments（评论溯源，只读）只追加进 discuss/work 两面，
// **不进 build**——评论不在文件哈希围栏内，不得进入构建输入（设计
// §5.1 硬约束；agent-tool-service 族注册 runKinds 同步限制）。
// T3（A 案 §7.1/§7.2）：知识协议三工具追加进 build 面——kb_submit_plan
// （仅规划轮 phase 内部约束）、kb_get_plan（只读）、kb_submit_review
// （仅审查轮；审查者无草稿写入口）。白名单进入面与族注册同步。
export const DISCUSS_TOOLS = ['kb_search', 'kb_read', 'kb_grep', 'raw_search', 'raw_read', 'raw_read_image', 'raw_links', 'raw_comments', 'app_command', 'chat_attachment_read'] as const;
export const WORK_TOOLS = [
  ...DISCUSS_TOOLS,
  'ws_ls',
  'ws_read',
  'ws_search',
  'ws_write',
  'ws_edit',
  'ws_mkdir',
] as const;
export const BUILD_TOOLS = [
  'raw_list',
  'raw_read',
  'raw_search',
  'raw_links',
  'draft_list',
  'draft_read',
  'draft_search',
  'kb_write_doc',
  'kb_delete_doc',
  'kb_unit_done',
  'kb_finish',
  'kb_submit_plan',
  'kb_get_plan',
  'kb_submit_review',
] as const;

export function toolsForRunKind(kind: AgentRunKind): string[] {
  switch (kind) {
    case 'discuss':
      return [...DISCUSS_TOOLS];
    case 'work':
      return [...WORK_TOOLS];
    case 'build':
      return [...BUILD_TOOLS];
    case 'probe':
      return [];
    case 'task':
      return [];
  }
}
