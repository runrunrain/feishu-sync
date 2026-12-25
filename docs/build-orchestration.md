# 构建编排 v2（pi-amagi）设计与契约

面向开发/维护者。本文描述标准知识库构建在 `orchestrationMode=pi-amagi`（现行默认）下的运行时结构、权限模型与关键不变量。运维视角的目录布局、观测与故障处置见 [build-operations.md](build-operations.md)；使用入口见 [agent-knowledge.md](agent-knowledge.md)。

- 模式判定：`server/src/types/agent-knowledge.ts` `resolveOrchestrationMode()`——新构建缺省 `pi-amagi`；配置接口只接受 `pi-amagi`（`KB_ORCHESTRATION_MODES`），`legacy`/`claude-native` 仅存在于历史构建与检查点，`claude-native` 显式请求直接拒绝（`server/src/kb/kb-build-service.ts` `build_mode_unavailable`）。
- 一次构建 = 一个 Leader 会话 + amagi 多角色子任务。应用不调度子任务，只做冻结、登记身份、校验候选与发布。

## 1. 角色与职责

| 角色      | amagi agent                | 职责                                             | 工具面                                                                                                                                                         |
| --------- | -------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leader    | （pi 会话，非 amagi 角色） | 拆主题、派发子任务、分配输出、聚合问题、申请发布 | `AMAGI_TASK_TOOLS`（task_submit/task_query/task_control/task_resume/amagi_resource）+ `V2_LEADER_TOOLS`（9 个 build_* 工具，`server/src/agent/tool-specs.ts`） |
| 写作/修订 | luban                      | 提交正文、对象、证据、覆盖声明；结束交交接记录   | 通用读面 + `kb_write_doc`/`kb_edit_doc`/`kb_delete_doc`/`build_handoff_submit`                                                                                 |
| 独立审查  | diting                     | 绑定候选版本的审查回执；复核阻断问题             | 通用读面 + `kb_submit_review`/`build_handoff_submit`，无正文写工具                                                                                             |
| 材料调研  | baize                      | 只读取证，不提交正文                             | 通用读面 + `build_handoff_submit`                                                                                                                              |

角色映射 `DEFAULT_ROLE_AGENTS` 与工具面常量在 `server/src/agent/build-runtime/contracts.ts` 与 `server/src/kb/build-actors.ts`（`V2_CHILD_READ_TOOLS`、`V2_WRITER_TOOLS` 等；与 tool-specs 名单的一致性由 `server/tests/build-runtime-tools.test.ts` 保证）。应用侧职责：来源冻结、路径围栏、输出分配登记、角色/模型/权限冻结、写入即时校验、审查回执登记、阶段发布与原子发布。

协作协议文件（`server/src/agent/skills/knowledge-build/`）：

| 文件                      | 注入对象        | 内容                                                              |
| ------------------------- | --------------- | ----------------------------------------------------------------- |
| `SKILL.md`                | skill 入口      | 全员核心规则、修订收敛、结束判定                                  |
| `leader-protocol.md`      | Leader 系统提示 | 等待纪律（禁单任务串行 wait、全量句柄 + `mode:"any"`）、Flow 八步（盘点→拆主题→派写→派审→收敛→身份→发布→结束）、异常（死句柄改派、限流冷却）与恢复 |
| `author-protocol.md`      | luban 系统提示  | 写作工作流、局部修改优先、`kb_edit_doc` 纯声明修补与失效对象清退、交卷闭合（`kb_blocking_issue_untouched`）、自查清单 |
| `reviewer-protocol.md`    | diting 系统提示 | 审查范围绑定、定向复审（`draft_read` 行窗口 + `includeBaselineDiff`）、全称断言复核、uncheckedScope 关闭纪律 |
| `achievement-protocol.md` | 三类子任务      | 幂等提交语义与交接记录字段                                        |
| `mcp-examples.md`         | 子任务          | MCP 桥调用示例（工具参数直出，不查 schema）                       |

skill 内容哈希 = `workflowRevision`（冻结进 BuildRunSpec 并绑定审查回执的 `workflow-rules` 依赖）。

## 2. 运行时模块地图

运行层 `server/src/agent/build-runtime/`：

| 模块                    | 职责                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts.ts`          | 跨模块契约唯一规范：BuildRunSpec/RuntimeBinding/RuntimeEvent/CancelResult/TerminationOutcome、角色常量、`validateBuildRunSpec` 纯校验 |
| `adapter.ts`            | `PiAmagiBuildRuntime`：probe/start/observe/resume/cancel/reconcileResiduals 的运行适配层，持有 PiRpcProcess                           |
| `agent-dir-config.ts`   | agentDir 四配置渲染（settings/amagi/models/mcp）+ `planBuildDirectories` 目录规划 + `computeAgentDirConfigHash`                       |
| `amagi-package.ts`      | 版本化 amagi-pi 安装/复核：内容全量哈希（按 `lstat` bigint 指纹增量缓存单文件摘要，mtime 距读取不足 4s 的文件不信任，整包输出字节级恒等；预算 30k 文件/512MiB，symlink 拒绝）、Git 官方获取链、install-record.json |
| `amagi-discovery.ts`    | Pi home 已配置 amagi 候选只读发现（list 模式 SDK，不 resolve 不写盘）                                                                 |
| `capability-probe.ts`   | 静态能力探测（pi 版本范围、包结构、禁区、密钥布尔），任何 fail 拒绝启用                                                               |
| `child-policy.ts`       | 应用自有子任务工具面防御扩展（内容寻址 `child-policy-<hash12>.js`）：剔除 codemode/toolcall_continue/递归目录工具，read/write 根约束  |
| `dispatch-guard.ts`     | task_submit/task_resume 派发参数守卫（纯函数，零依赖，被 Leader 进程内转发扩展装载）；含 task_resume 死句柄探针钩子 |
| `environment.ts`        | Leader 子进程环境白名单构造（`buildLeaderEnv`），凭据只按 provider 转交                                                               |
| `process-identity.ts`   | 内核出生令牌探测（darwin libproc / linux /proc；双采样一致性）                                                                        |
| `process-ledger.ts`     | 应用侧进程账本（`<buildRoot>/process-ledger.json`，append-only 生命周期记录）                                                         |
| `process-residual.ts`   | 残留核对与回收：受信启动锚点 + 账本 + v2-store 派发意图三方来源，出生令牌交叉核验；Windows 父 PID 残留按 PID 复用/退出记录排除，证明不了即保留 unconfirmed |
| `automatic-recovery.ts` | 孤立派发自动收回：撤凭据→构建专属进程范围扫描清理（Windows 经 `Get-CimInstance Win32_Process` 取 PID/父 PID/创建时间/命令行做作用域解析，命令行只在内存匹配不入日志）→abandoned 结论 |
| `runtime-integrity.ts`  | 派发前运行期完整性重核验（F12）：冻结 settings/policy/包/skill 每次派发前触盘比对                                                     |

kb 侧 `server/src/kb/`：

| 模块                         | 职责                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `build-runtime-host.ts`      | 生产宿主唯一接线点：运行时事实解析、包安装、BuildRunSpec 组装、双令牌签发、事件泵、发布回调；`BuildRuntimeStatusDto` 供 UI |
| `build-leader-supervisor.ts` | 纯监督状态机：轮次/空闲/取消/恢复守卫/发布终局（见 §6）                                                                    |
| `build-actors.ts`            | 成果侧权限账本 BuildActorStore（候选目录 JSON 落盘，不建 DB 表）；身份 pending 短等待 `waitForConfirmation`（≤3s，只决定工具面下发时机） |
| `review-authority.ts`        | 审查权威绑定与有效报告选取（§4）                                                                                           |
| `publish-readiness.ts`       | 发布门「早发现」只读预览（§5）；staging 草稿指纹缓存（lstat 身份命中复用、写盘后失效）与源验证 3s TTL 探测缓存 |
| `build-metrics.ts`           | 度量纯函数聚合（legacy 段 + orchestration 段）                                                                             |
| `gate-policy.ts`             | 发布 issue 的 block/warn/drop 策略（strict 与 standard 两档）                                                              |
| `orchestration-contracts.ts` | `canPublish` 发布条件纯函数与 `PUBLISH_BLOCK_REASONS`                                                                      |
| `kb-build-service.ts`        | 业务服务：构建入口、发布管线、检查点、恢复、度量采集                                                                       |
| `build-checkpoint.ts`        | 原子检查点存取（`<outputRoot>/.builds/<id>/checkpoints/cp_*`）                                                             |

## 3. 运行隔离与身份

每次构建获得专用 agentDir 与工作目录（`server/src/agent/build-runtime/agent-dir-config.ts` `planBuildDirectories`）：

```
<dataRoot>/agent/builds/<buildId>/            ← buildRoot（进程账本在此，跨 epoch 共享）
└── epochs/e<N>/                              ← epoch 根（legacy 布局无 epochs/，直接 buildRoot）
    ├── home/                                 ← PI_CODING_AGENT_DIR（四配置 + amagi 内部库）
    ├── work/                                 ← Leader 与子任务工作目录（唯一写面 agent-outputs/**）
    └── dispatch-inflight.json / dispatch-rejections.jsonl
```

三层身份分离（`contracts.ts` `RuntimeBinding`）：**generation**（业务凭据租约，恢复换代递增）、**runtimeEpoch**（Pi 会话/amagi 内部库边界，fresh=1、成果级 rebuild +1、会话续接不变；每个 epoch 全新 home 与 amagi v2-store，不复用旧会话）、**launchId**（单次进程启动，账本关联键）。检查点缺 epoch 字段的旧记录按 legacy 布局解释。

进程宿主形态：standalone 形态下业务 server 直接运行在 Node 进程内；Electron 桌面形态下整个业务 server（含构建编排的全部进程派生）运行在 utilityProcess 子进程（`electron/server-process.ts` 启动 `dist-electron/server-process-entry.cjs`，HTTP/SQLite/agent 工作均不占 Electron UI 线程），Leader 与子任务由该子进程逐级 spawn。进程池、账本与残留扫描按环境标签（`PI_CODING_AGENT_DIR`）与 cwd 范围归属，不依赖进程层级。

冻结面（`BuildRunSpec`，`validateBuildRunSpec` 强校验）：

- 三角色模型必填且在 `modelDescriptors` 声明（未冻结模型的子任务会拿到无凭据 provider）；同池（同模型）多角色合并计容量，池容量合计 ≤ `maxConcurrentAgents`（1..6）。
- `workflowRevision`（skill 哈希）、`amagiPackage.contentHash`、`agentDirConfigHash`（四配置规范 JSON，不含密钥值）、`piVersion` 四项构成会话恢复比对集（`build-leader-supervisor.ts` `runtimeFreezeMismatches`），任一漂移拒绝原会话续接。
- Leader 环境经白名单构造（`environment.ts`）：`FEISHU_SYNC_*` 不在 amagi 子任务透传白名单，桥接凭据经 mcp.json `envRefs` 引用交付；`PI_*` 全量透传所以禁止凭据类变量进入该命名空间（`envAuditIssues` 自检）。

## 4. 身份、分配、回执与审查权威（BuildActorStore）

`server/src/kb/build-actors.ts`，持久化在 `<outputRoot>/.staging/<buildId>/build-actors/*.json|jsonl`：

- **身份链**：桥接从 env 读 `AMAGI_TASK_ID`/`AMAGI_AGENT`（受信，不采信模型参数）→ 先到者建 pending（只能读）→ Leader RPC 创建事件确认身份。子任务首次 `GET /api/agent-internal/tools` 命中 pending 时短等待确认事件（`waitForConfirmation`，窗口 3s；创建/撤销/换代任一事件即唤醒，超时回只读面，不把 pending 升级为 confirmed；创建事件已丢失时不再让每次 `tools/list` 平白等待）。续接（task_resume/自动续跑）经 parentTaskId 按作者链继承分配并撤销链上旧任务写资格（`registerTaskCreation`）。
- **输出分配**：同一目标（doc 路径或 `family:<familyKey>`）同一时刻只有一个有效分配。冲突返回 `kb_output_assignment_conflict`（409，错误自带 revoke→assign 处置参数）；未分配写 `kb_output_not_assigned`；他人持有写 `kb_output_owned_by_other_task`。同篇阻断审查修订优先 `task_resume` 原作者链，显式改派须填 `revisionFallback`（`session_unavailable`/`resume_failed`/`scope_changed`），否则 `kb_revision_resume_required`。
- **幂等回执**：幂等键 = sha256(buildId + generation + nativeTaskId + operationId)；同键同载荷返回原回执，同键异载荷 `kb_idempotency_conflict`。
- **审查独立性**：审查者不得是受审路径作者，也不得与其同处续接链（双向拒，`kb_review_not_independent` 403）。

审查权威（`server/src/kb/review-authority.ts`）：

- 回执 `dependencyHashes` 绑定四类依赖：`doc:<path>`（正文）、`knowledge-declaration`（对象/证据/覆盖声明；有范围时另记 `declaration-scope: document-v2` 标记当前文档范围哈希形态）、`source-snapshot`（来源快照）、`workflow-rules`（冻结规则哈希）；标准门禁（`gatePolicy.strict=false`）另记 `subject:<path>` 审查主体摘要——selector/覆盖/声明-only 修订不改正文时回执按主体比较保留（F01）。声明语义哈希剔除对象审查凭据字段与 calls 账本，回写凭据不自失效。
- 有效报告选取（`collectAuthorityValidatedReports`，F07）：回执 valid + 报告文件双向绑定（`reportUnitId`/`reportId`/`draftHash`）+ 聚合依赖与当前值精确匹配 + `doc:*` 逐路径哈希一致。任一漂移 → 回执不覆盖当前候选 → `review_missing` 阻断发布。`workflowRulesHash` 缺失时 fail-closed。

**阻断问题关闭规则**（WP-B1 + 复审 R1/R2）：

- 问题清单（`build_issues_submit` → `issue-lists.json`）登记时记录 `originBinding`（目标路径当时的正文+声明哈希）；重登记同 `issueKey` 继承**首次**绑定，重登记不能刷新起源。
- 只有 `gatePolicy='standard'` 的清单允许 pass 复核自动关闭；`strict` 与无标记清单 fail-closed 保持计数。
- 关闭证据 = 「精确绑定当前候选（doc:<path> 正文 + 同范围声明哈希）且 `uncheckedScope` 为空（去除空白/零宽后无任何非空条目）且 `checkedDimensions` 非空的完整独立 pass 复核」。`uncheckedScope` 非空 = 可能涉及该问题 = 不构成关闭证据——这是完全 fail-closed 的结构口径，不做自然语言排除判定。候选再变化即失去关闭效力，每次发布重新判定、不持久化关闭状态。
- 作者自述、needs_revision 复核、未构成完整复核的 pass、候选再变化后的旧 pass 均不构成关闭。
- **交接闭合**（`build_handoff_submit`）：写作方 `openIssues` 为空、但本人有效分配路径上仍有登记以来未触碰（`originBinding` 的正文+声明哈希与当前候选全等；无声明文件时按正文哈希 + `no-declarations` 哨兵）的 blocking 问题时拒绝 `kb_blocking_issue_untouched`（409）——先修订并复审，或把未解决项写进 `openIssues`；确无需改文件才传 `acknowledgeUnchangedIssues: true`。
- **未关闭原因诊断**（`explainUnclosedBlockingIssues`，只读纯函数，不改门禁口径）：对每个 open blocking 问题归因——`no_pass_review_after_origin`（无有效 pass 覆盖路径，含回执已失效或报告文件绑定不一致）/ `candidate_unchanged_since_issue`（登记以来正文与声明未变，须先修订）/ `pass_review_stale_for_current_candidate`（pass 绑定旧候选，须针对当前候选复审）/ `pass_review_unchecked_scope_non_empty`（pass 未构成完整复核）；另有 `closure_not_eligible`（非 standard 门禁、无法归属路径、候选不可读）与 `closed_by_pass_review`（调用方误传已关闭问题）。处置表见 [build-operations.md](build-operations.md) §4。

## 5. 派发链路与准入

派发路径：Leader 模型 → amagi task_submit/task_resume → **Leader 进程内转发扩展**（`server/dist/agent/pi-extension/feishu-sync-agent.js`，tool_call 钩子，模型无法绕开）→ 装载 `dispatch-guard` 编译产物 → 修正参数或阻止。

`dispatch-guard.ts`（schemaVersion 3）对每次派发：

1. 角色白名单（`dispatch_role_not_allowed`）；
2. A2 在途准入（见下）；
3. 模型覆盖冻结（`dispatch_model_not_frozen`）；
4. taskFile 位置约束（`dispatch_task_file_outside_workdir`）；strict 模式下写作/审查任务书范围检查（`dispatch_writer_scope_too_broad`/`dispatch_reviewer_scope_too_broad`：写作章节坐标跨度、CSV 单元格量、审查任务必须 `coverage.docPaths` 唯一路径）；
5. task_resume 死句柄探针（`dispatch_resume_session_unavailable`）：只读 `<homeDir>/amagi/v2-store`，句柄为 taskId 形态却无精确/唯一前缀命中，或命中任务 `execution=error` 且既无 `sessionId` 也无 `sessionFile`（启动阶段即失败）→ 拦截并给出改派路径（`task_submit` 重派；已持有输出分配时 `build_assign_output` + `revisionFallback: session_unavailable`）；v2-store 不可读、句柄非法、前缀歧义等一律不拦截（交 amagi 自身判定）；
6. `delivery` 强制 `handle`（先登记身份再等结果）；
7. workspace 固定 `cwd=workDir, mode=existing`；scope.shell 强制 deny，scope.lsp 显式置空以禁用角色默认权限；写面收敛到 `agent-outputs/**`；deny 覆写为冻结禁区（原始库、标准库、agentDir 配置面等）；scope.mcp 冻结为角色精确工具名；
8. F12 完整性重核验：每次真实派发前 `verifyRuntimeIntegrity` 触盘比对四配置、child-policy 内容哈希、amagi 包全量哈希（经增量缓存，冻结包安装数秒后不再读 82MiB 字节）、workflow skill 字节哈希（含三个角色文件清单）——任一漂移拒绝派发。

**A2 在途准入**（确定性吞吐控制，安全边界仍是 amagi 池容量与权限冻结）：

- 宿主把在途快照原子写入 `<epochRoot>/dispatch-inflight.json`（buildId/generation/seq 单调递增/inflight 角色与状态/待审待修订计数），派发前由扩展读后交守卫。
- 规则：新写作（task_submit writer/research）池在途 +1 ≤ 池容量；保留槽是弹性的——待审/待修订积压 ≥2，或积压 1 且无审查在途时新写作最多占容量 −1（给审查与修订留槽），已有审查在途消化积压时放满额（容量 ≤1 无槽可留）；独立审查（reviewer submit）与一切 task_resume 是优先类，只受池满约束。
- 快照缺失/损坏/buildId·generation 不匹配/超过 `staleMs`（默认 15 分钟，`DISPATCH_INFLIGHT_STALE_MS`）→ fail-open（只退化为 amagi 排队，不放宽权限）。
- 放行与记账分离：全部校验通过才预留未入账槽，预留 TTL 60 秒（`DISPATCH_UNACKED_TTL_MS`）自动过期；快照 seq 前进即重置。
- 拒绝码：`dispatch_inflight_write_exhausted`（新写作 task_submit 在所属模型池达上限——无积压或审查已在途时上限为池容量，否则为容量 −1，等完成通知再派）、`dispatch_inflight_pool_saturated`（独立审查派发达所属池容量；task_resume 时全部准入池满）。拒绝事件追加 `<epochRoot>/dispatch-rejections.jsonl` 供终态度量。
- 同池容量 = 同模型（去 thinking 后缀）多角色合并为一个池，容量须一致；池容量合计 ≤ `maxConcurrentAgents`。

## 6. 监督、发布与恢复

`build-leader-supervisor.ts` 监督状态机：

- 首个 `agent_end` ≠ 构建结束（自触发轮次继续监督）；空闲（无运行轮次 + 已知子任务全部完成通知 + 桥接无活动）超过宽限（默认 3 分钟）先发一次收口提示，再次空闲按 `leader_idle` 中断。旧 epoch/旧代次任务不参与活跃判定。
- **限流冷却**：子任务连续 `failed`/`error` ≥3 激活退避冷却 15s→30s→60s（封顶），每次升档写 `rate_limit_cooldown` 账本审计并提醒 Leader（轮次进行中 followUp，空闲时触发一轮；冷却生效时收口提示附退避说明）；任一推进事件（其它终态或 `artifact_*`/`review_submitted`/`handoff_submitted` 活动，`actor_pending` 不算）清零。进度 DTO `rateLimitCooldown = { active, consecutiveFailures, cooldownUntil, backoffMs }`（进程内状态，不进检查点）；纯观测与提示，不改任何权限/准入/生命周期。
- 发布终局只认真实工具回执：Leader 经 `build_request_publish` 触发应用发布校验管线 → 宿主转 `publish_completed` 事件。accepted → `publish-accepted` 终局（publication.status = published / awaiting_release）；rejected → 监督继续，Leader 修订后重试。
- 发布窗口（`build-actors.ts` `beginPublishWindow`）：校验期间到达的新写入被 `build_publishing`（409）拒绝；窗口随结算关闭。
- 阶段发布（`kb-build-service.ts` `publishProgressiveIfReady`）：多篇就绪合并为一次晋升（150ms 防抖，`progressiveDebounceMs`）；合并批次前置校验不通过或被 `kb_publish_blocked`/`kb_progressive_validation_failed` 拒绝且 CURRENT 未推进时回退逐篇隔离（不整批标记阻塞）。复制与读源循环每 15 个文件 `setImmediate` 让出，让出后阶段已被抢占（取消/超时/源重启/发布锁/代次变化）则放弃本阶段，CURRENT 不切。
- 最终发布快照复核（`finalSnapshotScope`）：有基准版本时只对本轮写入文档与变化文档引用的源做磁盘哈希复核（`mustVerify`），纯沿用源的磁盘漂移只记 warn 不阻断，发布读盘经 `snapshotWithFrozenBaseline` 沿用基准冻结字节（新 release 的 manifest 与 `source-contents.json` 自洽）；无基准时全库严格。标准门禁增量构建另做历史声明债务隔离（`isolateCarriedDeclarationDebt`）：完全未触及的纯沿用文档上、基准 `knowledge.json` 已存在或端点全在本轮触及面之外的声明级问题降级为 warning（`demotedFrom: 'blocking'`）；strictGates、full 构建、证据/审查凭据/治理/sidecar 问题与本轮触及面内的问题维持阻断。
- 同步落盘互斥（`server/src/routes/sync.ts`）：标准库构建进行中 `POST /api/sync` 的 `apply + confirmation='APPLY'` 落盘返回 409 `kb_build_active`（预览不受限）。
- 取消顺序：撤代次凭据（写入立即停止）→ 关闭 Leader stdin 宽限终止（默认 10s）→ 残留核实。终止对账结果（`TerminationOutcome`）随检查点持久化；`unconfirmed` 阻断第二个 Leader，换 epoch 也不能绕过。
- Windows 终止对账在同一份 CIM 快照中读取 PID、父 PID 和进程创建时间。新版锚点按出生令牌区分 PID 复用。缺令牌的旧锚点须核对同一原生运行的退出记录，以及当前占用者在退出后才创建。仍可能属于旧任务的子进程继续阻断恢复。父 PID 残留循环只在全部声称已判 PID 复用（引用者出生 ≥ 当前占用者）或全部有退出记录（引用者在记录之后出生）时排除，任一条件不满足（含出生时间缺失）即保留 `unconfirmed`。
- 恢复三态（必须显式）：`fresh`（无恢复语义，但带旧运行事实时仍先取新鲜残留对账）；`session`（原 leaderSessionId 同 agentDir 续接，先过四项冻结比对）；`rebuild`（成果级重建：epoch+1、全新 agentDir/会话/amagi 内部库、凭应用回执重组，不依赖会话记忆）。恢复守卫：旧 Leader 存活 → `kb_leader_alive`（409）；残留对账 unconfirmed 在 15s 期限内每 2s 重试，仍不确认 → `kb_termination_unconfirmed`（409）；不支持会话续接 → `kb_resume_unsupported`；冻结漂移 → `kb_resume_runtime_changed`。
- 中断自动续跑（`kb-build-service.ts` `scheduleAutoResume`）：可恢复中断后 10s/30s 自动从检查点 rebuild，最多 2 次。

**publish-readiness**（`publish-readiness.ts`，只读预览，与发布门共用 `uncoveredWorksetTokens` 纯函数——预览 = 发布时拒绝）：

| 字段                                                                       | 语义                                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `uncoveredWorksetSources`                                                  | 真遗漏：`processed_not_referenced`（覆盖项已处置却无 sources 引用，须补声明或 skipped）/ `unassigned`（无任何在途写作分配负责） |
| `inFlightWorksetSourceCount`                                               | 仍在写作中的未覆盖源（不提示，只计数）                                                                                          |
| `openBlockingIssues`                                                       | 未解决阻断问题数                                                                                                                |
| `identityGapCount` / `pendingIndependentReviewPaths` / `stageBlockedPaths` | 对象身份缺口 / 待独立审查 / 阶段发布阻塞路径计数                                                                                |

发布门阻断码全集（`orchestration-contracts.ts` `PUBLISH_BLOCK_REASONS`）：`source_snapshot_mismatch`、`base_release_changed`、`missing_report`、`review_missing`、`blocking_issue_open`、`program_check_failed`、`carry_over_unmarked`、`required_review_doc_missing`、`confirm_binding_stale`、`source_disposition_missing`；staging 校验另有 `source_not_covered`（源既未被引用也未列入 skipped）与 `full_empty_output`（full 构建零产出拒绝发布空库）。处置表见 [build-operations.md](build-operations.md)。

## 7. build_* / kb_* 工具族

定义唯一源 `server/src/agent/tool-specs.ts`。v2 构建相关：

| 工具                                                                                    | 调用方        | 职责                                                                                                                                     |
| --------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `build_manifest`                                                                        | Leader        | 工作集清单（每页 12 项，`nextCursor` 分页；`scope=all` 背景查询）；含 `sourceShape` 章节坐标、`identityGaps`、`carriedPublishedPaths` 等 |
| `build_assign_output` / `build_revoke_output`                                           | Leader        | 输出分配/收回（doc 路径或 family 键；revisionFallback 见 §4）                                                                            |
| `build_handoff_submit` / `build_handoff_list`                                           | 子任务 / 全员 | 交接记录提交（幂等；写作方有未触碰阻断问题时 409 `kb_blocking_issue_untouched`，`acknowledgeUnchangedIssues` 显式确认）/ 分页读取 |
| `build_issues_submit` / `build_issues_list`                                             | Leader        | 聚合问题清单（blocking 需 targetPath，standard 门禁记 `originBinding`）/ 读取最新版（`targetPath` 过滤，误传 `path` 规范化接受） |
| `build_checkpoint`                                                                      | Leader        | `save`/`status`：检查点原子落盘与只读状态查询                                                                                            |
| `build_register_migrations`                                                             | Leader        | 对象迁移登记（merge/split/remove，后继须有共同来源证据）                                                                                 |
| `build_request_publish`                                                                 | Leader        | 申请发布当前候选（锁定候选哈希，`skipped` 带理由登记）                                                                                   |
| `kb_write_doc` / `kb_edit_doc` / `kb_delete_doc`                                        | luban         | 整篇重写（须重申全部声明）/ 局部修改（正文 patches + 证据/覆盖增量 + objectMerges；`patches` 可省略或空数组 → 纯声明模式 `declarationOnly`；`coverageUpdates.itemIds` 批量同去向展开；`retireObjects` 清退证据全部来自失效来源的对象，`pruneMissingSources` 剔除标准头失效来源，仍有快照内证据或被关系/呈现引用报 `kb_object_retire_invalid`）/ 删除 |
| `kb_submit_review`                                                                      | diting        | 审查回执（`coverage.docPaths` 单篇、`sourceRefs` 与文件头一致）                                                                          |
| `raw_read` / `raw_csv_cells` / `raw_csv_find` / `raw_search` / `raw_list` / `raw_links` | 子任务读面    | 冻结源读取（分页 + 读取回执登记）与检索；`raw_csv_find` 缺/错 `resourceId` 时错误内联可用 resourceId 清单 |
| `draft_list` / `draft_read` / `draft_search`                                            | 子任务读面    | staging 草稿读取（声明可筛选；`lineStart`/`lineEnd` 绝对行窗口，`includeBaselineDiff` 附相对已发布正式版的变更摘要） |
| `kb_read_batch`                                                                         | 子任务读面    | 批量读取（单页 `maxLines` 缺省 1200，`nextCursor` 续页，预算每页重置）                                                                   |
| `kb_tool_schema`                                                                        | 全员          | 只读查询单个工具的完整参数 schema                                                                                                        |
| `kb_unit_done` / `kb_finish`                                                            | 仅 legacy     | 旧批处理编排工具，不在 v2 角色授权面                                                                                                     |

## 8. 证据与读回执

- **读取回执**：`raw_read`/`raw_csv_cells`/`kb_read_batch` 每页登记 `readReceiptId`（`rr_*`）与资源行范围；证据声明的 selector 必须落在回执覆盖的范围内，否则发布校验报 `kb_evidence_unresolved`（`server/src/agent/agent-tool-service.ts`；回执未登记/资源不符/超出范围时错误附本构建已登记回执与覆盖区间提示，≤8 段、覆盖选择器的优先）。
- **字节预算分页**：页预算按**最终发送文本** UTF-8 字节计（含转义、坐标前缀、回执页眉），软预算 17,000B、硬上限 19,500B（pi MCP 客户端 20,480B 起截断工具输出）；超硬上限的单行页改为 `<oversized_line>` 显式跳过标记，不登记回执。`next_offset` 是唯一续页坐标（`end` 表示末页），不按 `offset+returned` 猜。
- **继承证据自动重绑**：阶段发布（progressive release）沿用未变文档时，其 text/csv/media 证据在快照复核通过后自动重绑为 `krr_stage_*` 回执并追加 `read-receipts.jsonl`（`server/src/kb/progressive-source-snapshot.ts`）；继承图片证据与冻结来源版本不符则阻断。跨构建的旧回执不可凭猜测继承——`kb_evidence_unresolved` 时按当前源重读后局部更新 selector 或整篇重申。

## 9. 配置项

`standardKb` 段（`server/src/types/agent-knowledge.ts`，缺省见 `buildDefaultStandardKbConfig`）：

| 配置                               | 范围/缺省                | 说明                                                                                                                                                                                                                                                         |
| ---------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `orchestrationMode`                | `'pi-amagi'`             | 新构建唯一接受值；旧值仅历史兼容                                                                                                                                                                                                                             |
| `buildRoles`                       | writer/reviewer 必选     | `modelPresetId` 引用 llm 预设（`''`=跟随活跃预设）；`thinking` 缺省 off                                                                                                                                                                                      |
| `reviewPolicy.maxAutoRevisions`    | 1..5，缺省 2             | 每个审查对象最多自动修订轮数（换稿不重置）                                                                                                                                                                                                                   |
| `reviewPolicy.maxInterfaceRetries` | 0..5，缺省 2             | 模型接口失败重试（与内容修订分开计数）                                                                                                                                                                                                                       |
| `reviewPolicy.mechanicalPrecheck`  | 缺省关                   | 审查提示词注入机械预检疑点段（只提示不门禁）                                                                                                                                                                                                                 |
| `evidenceBudgetBytes`              | 1MB..2GB，缺省 20MB      | 单 release 证据资源总量上限；未显式设置时按冻结来源数分配额度                                                                                                                                                                                                |
| `buildBatchWordBudget`             | 4000..400000，缺省 40000 | 每批有效字数预算（0=关闭按源数分批）；full 模式单元上限 ×3                                                                                                                                                                                                   |
| `buildConcurrency`                 | 1..6，缺省 4             | 全部文本构建任务共享并发上限（`DEFAULT_BUILD_CONCURRENCY` 单源；旧名 `buildParallelism` 兼容读）                                                                                                                                                               |
| `strictGates`                      | 缺省 false               | 严格门禁；构建创建时冻结进 `gatePolicy`                                                                                                                                                                                                                      |
| `retainReleases`                   | 缺省 3                   | release 保留数                                                                                                                                                                                                                                               |
| `agent.maxConcurrentProcesses`     | 1..6，缺省 3             | 非构建进程容量 M（会话与普通后台合计；后台类 ≤ M−1，M≥2 时为交互会话保留 1 槽）。构建走独立 build 通道 N=`buildConcurrency`，不受 M 截断，总运行上限 = N+M；Leader 占 build 通道 1 槽，子任务由 amagi 启动不入池（`server/src/agent/agent-process-pool.ts`） |

风险告警（`build-metrics.ts` `computeRiskWarnings`，不阻断）：`oversized_unit`（最大单元 words 占比 ≥50% 且并行 >1 路）、`reviewer_same_model`（编排流水下 writer 与 reviewer 同 provider+model）、`pool_capacity_high`（构建 N + 非构建 M 合计 > 8）。

## 10. 与 legacy 并行管线的边界

- legacy（0.4.0 之前默认）：单进程批处理流水（`kb_unit_done`/`kb_finish` 收尾轮），多模型调度骨架是 `server/src/kb/build-orchestration.ts`（B 案三轴状态机，仅存在于检查点 `orchestration` 字段的旧快照恢复）。检查点含 `leaderRun` 字段的一律走 v2 恢复，不得用旧调度器解释（`build-checkpoint.ts` 注释）。
- v2：派发系统只有 amagi；`kb_builds.orchestration_mode` 列记录每次构建的模式；度量 `metrics_json.orchestration` 段仅 pi-amagi 构建产出。
- 版本史：0.3.50 工作台发版引入；0.4.0 起构建默认 Pi 编排（`CHANGELOG.md`）。

## 11. 关键不变量

| #   | 不变量                                                                                                                             | 执法点                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 1   | 同一目标同一时刻只有一个有效输出分配                                                                                               | `build-actors.ts` `assignOutputs`/`assertOutputAssignment`   |
| 2   | 审查者与作者进程分离（不同续接链）                                                                                                 | `assertReviewerIndependent`                                  |
| 3   | 审查回执绑定候选版本：正文/声明/来源快照/规则任一漂移即失效                                                                        | `review-authority.ts` 依赖核验 + `invalidateReviewsForPaths` |
| 4   | 阻断问题只能被完整独立 pass 复核关闭（uncheckedScope 空、checkedDimensions 非空、精确绑定当前候选）；strict/无标记清单 fail-closed | `passReviewClosureForIssues`、`openBlockingIssues`           |
| 5   | 发布只认真实管线回执；发布窗口内新写入被拒                                                                                         | supervisor `publish_completed` + `build_publishing`          |
| 6   | 终止对账 unconfirmed 阻断第二个 Leader（换 epoch 不可绕过）                                                                        | `prepareResume` 守卫                                         |
| 7   | 子任务模型工具面无 codemode/递归目录工具；派发前冻结面触盘重核验                                                                   | `child-policy.ts` + `runtime-integrity.ts`                   |
| 8   | 凭据不进 `PI_*` 命名空间；`FEISHU_SYNC_*` 不到子任务；桥接凭据按 mcp envRefs 引用交付                                              | `environment.ts` 白名单 + `envAuditIssues`                   |
| 9   | 派发守卫在 Leader 进程内执行前生效，模型无法绕开                                                                                   | 转发扩展 tool_call 钩子                                      |
| 10  | 成果真相在应用侧（候选区+账本+回执），amagi 任务终态 ≠ 构建成功                                                                    | 协议文件「结束判定」+ supervisor 终局                        |
| 11  | epoch/generation/launchId 三层身份分离，不用 generation 冒充进程身份                                                               | `RuntimeBinding` 契约                                        |
| 12  | 无法证明的残留个体不杀、不假装退出（unconfirmed 持久化）                                                                           | `process-residual.ts` 证明纪律                               |
| 13  | 写作交接前本人分配路径上的阻断问题必须已触碰（正文/声明哈希变化）、列入 `openIssues` 或显式 `acknowledgeUnchangedIssues`              | `agent-tool-service.ts` `untouchedBlockingIssuesForActor`     |

测试入口：`server/tests/build-runtime-*.test.ts`（32 个）、`build-actors.test.ts`、`build-orchestration.test.ts`、`build-metrics*.test.ts`、`publish-render.test.ts` 等，清单见 [testing.md](testing.md)。
