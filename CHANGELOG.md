# Changelog

本项目所有显著变更记录于本文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

## [0.4.42] - 2026-12-16

### Fixed

- 修复 Windows 桌面端关闭系统确认框后偶发无法输入的问题。同步、回收站、飞书认证、插件管理和移出核对等操作改用页内确认框，默认聚焦「取消」，支持按 Esc 取消。
- 修复知识库设置在后台刷新配置时丢失输入焦点和未保存文字的问题。
- 修复节点树加载失败后错误通知触发重复请求的问题。搜索框保持可编辑，用户可以手动重试。

## [0.4.41] - 2026-12-16

### Added

- 支持同步飞书知识库中上传的 `.pptx` 文件。保留 PowerPoint 原件，按播放顺序提取每页文字，生成可检索的 Markdown。图片页可打开原件查看。
- 在「设置 → 飞书认证」中新增「授权云空间文件下载」。仅在主动申请时新增该权限，授权完成后核验结果。

### Fixed

- 修复 Windows 上多维表格记录和附件导出因绝对输出路径被拒绝的问题。按页隔离临时文件，继续读取标有后续数据的短页，并校验记录完整性。
- 修复飞书认证页同时显示已安装版本和未安装提示的问题。安装或更新失败时显示 npm 诊断信息。
- 重新认证时补齐基础同步权限，保留已有授权，核验当前账号和实际授予的权限。区分基础权限不足和附加权限缺失。

升级后请点击「立即检测」，再同步此前失败的项目。旧版因类型不支持而挂起的 PPTX 会在重新检测到可用文件后恢复正常判定。

## [0.4.40] - 2026-12-14

### Changed

- 内置 `amagi-pi` 冻结包升级至 `2.30.0`（`ee2e1570`）。

## [0.4.39] - 2026-12-14

### Changed

- 优化标准知识库构建全链路提示词（`standard-kb-style.md`、`standard-kb-build.md`、`standard-kb-review.md`、`standard-kb-plan.md`、`image-describe.md` 及 `knowledge-build` 编排与子任务协议），对齐策划文档文风与内容规范：明确按主对象单向生命周期组织规则、去抽象黑箱词、可选参数先正说用途再写留空或超时、复合字段按逻辑判定与表现匹配拆清消费者、枚举写出行为效果、本篇自包含不作跨层或同篇前向引用、全篇术语唯一且保留 `step` 等原生英文业务词、规范中英参数与枚举格式，并严控两列文字大表、表前报菜名、表后同义复述及全角分号粘连。
- 强化构建修订与审查闭环：补齐局部删改后的同篇反向对账，以及上游数据结构篇澄清字段职责后同步排查下游功能规则篇与关联记录／日志篇的跨篇对账纪律。
- 同步更新 Work 写作约束（`DESIGN_WRITING_NOTE`）、转换／审校角色卡（`kb-converter`、`kb-reviewer`）、设计文档摘要与提示词契约测试。

## [0.4.38] - 2026-12-11

### Fixed

- 构建子任务失败时读取并脱敏投影 `providerDiagnostic` 与 `result.md` 摘要（覆盖 `authentication`、`rate-limit`、`network`、`other`），在构建日志与进度侧栏直接展示真实失败类别、模型与原因。
- 监督器区分 401/403 鉴权或网关策略拒绝与限流，连续鉴权/策略拒绝不再误判为限流冷却或引导重试，而是直接告警并提示 Leader 记录阻断原因后收尾。

### Changed

- 内置 `amagi-pi` 冻结包升级至 `2.23.20`（`de50f80e`）。

## [0.4.37] - 2026-12-11

### Added

- 标准库构建进行中，同步落盘（`POST /api/sync` apply）与刷新工作簿返回 409 `kb_build_active`，避免构建期间改写原始源导致冻结快照漂移；预览与只读检测不受影响。
- `kb_edit_doc` 支持纯声明模式（`patches` 可省略），新增 `retireObjects` 清退证据全部来自失效来源的对象、`pruneMissingSources` 剔除标准头中的失效来源，`coverageUpdates.itemIds` 批量展开。
- 写作方交接时，本人分配路径上仍有未触碰的阻断问题则返回 409 `kb_blocking_issue_untouched`，可写入 `openIssues` 或以 `acknowledgeUnchangedIssues` 显式确认。
- `task_resume` 对无可续接会话的死句柄返回 `dispatch_resume_session_unavailable` 并给出改派路径；已持有输出分配时可经 `build_assign_output` 的 `revisionFallback: session_unavailable` 接管。
- `draft_read` 支持绝对行窗口与 `includeBaselineDiff`；`raw_csv_find` 参数错误时内联可用 `resourceId` 清单；`build_issues_list` 支持 `targetPath` 过滤。

### Changed

- 阻断问题只认「精确绑定当前候选 + `uncheckedScope` 空 + `checkedDimensions` 非空」的完整独立 pass 复核，并按归因给出处置建议；作者自述不构成关闭。
- 多篇同时就绪时阶段发布合并为一次晋升，批次校验不通过时回退逐篇隔离；最终发布对纯沿用源的磁盘变化只记警告，工作集与本轮引用源仍严格阻断；待发布源字节变化时中止该候选并自动发起新构建。
- 标准门禁的增量构建把完全未触及的纯沿用文档上的历史声明级问题降级为警告，本轮触及面内与结构性问题维持阻断。
- Windows 残留进程对账改用 `Win32_Process` 的 PID、父 PID、创建时间与命令行做作用域解析；父 PID 残留按 PID 复用与退出记录排除，证明不了即保留 unconfirmed。
- 构建并发 `buildConcurrency` 默认值由 2 调整为 4，保留槽改为弹性（审查已在途时新写作可放满额）；子任务连续失败进入退避冷却（15s→30s→60s，成功即清零）。
- 性能：amagi 包内容哈希按 lstat 指纹增量缓存；staging 草稿指纹缓存与源验证 3s TTL 短缓存；身份 pending 短等待（≤3s）后再下发工具面。

## [0.4.36] - 2026-12-03

### Fixed

- 构建日志按实际门禁策略提示待处理覆盖项和对象迁移，阶段发布期间合并重复警告。构建清单会提前指出待处理项及其来源。
- 同一知识对象跨篇移动时，暂缓只包含迁移一端的阶段发布，避免对象暂时从正式标准库中消失。

## [0.4.35] - 2026-12-03

### Fixed

- 修复部分飞书表格因单元格混用普通文本和富文本，导致 Excel 画板打开时报 `richText` 错误的问题。升级后重新打开已同步的表格即可查看，文字和格式均会保留。

### Changed

- 内置 amagi-pi 更新至 2.23.13。

## [0.4.34] - 2026-11-30

### Fixed

- 本机 Codex 使用受管理的 MCP 桥接，HTTP 会话失效后可自动重连。
- 改善本地文档和附件的路径校验与恢复，并优化原始库 MCP 清单刷新，减少对服务响应的影响。

## [0.4.33] - 2026-11-26

### Added

- 本机 MCP 安装支持 WSL 版 Claude Code，可一键安装、纳入管理、更新和清理 `feishu-kb` 桥接。

## [0.4.32] - 2026-11-26

### Added

- 本机 MCP 安装新增 WSL 默认环境和 Windows 共用配置两个目标。WSL 通过 Windows 桥接访问本机知识库。

### Fixed

- 飞书同步现在安装和维护 `.agents` 的本机 MCP 桥接。HTTP 会话失效后，桥接自动重新握手，并将原只读调用重试一次。已有受管理的条目及能核对原安装记录的临时 Windows 桥接会在升级时迁移。
- 加强 Windows 下构建残留进程的身份核对，并补充构建任务的进度观察。

### Changed

- 更新内置 amagi-pi 冻结包。

## [0.4.31] - 2026-11-18

本次提供 Windows x64、macOS Intel 和 Apple Silicon 安装包。

### Changed

- 设置页仅提供 Pi 运行时配置。新会话和标准库构建默认使用 Pi，旧的应用级 Claude Code 配置启动时自动迁移。
- 总览目录树的分组内文档增加一级缩进。

### Fixed

- 飞书表格的自动行高可在 XLSX 只读重建时保留，避免因接口未返回固定高度而卡在「Excel 待修复」。
- 启动时自动准备选中的 amagi-pi 版本，修复已配置新版插件但缺少冻结安装记录的问题。
- Windows 桌面版为应用管理的 Pi 注册用户 PATH 入口，其他应用可通过 `pi` 命令发现并启动它。

## [0.4.30] - 2026-11-18

### Changed

- 设置页仅提供 Pi 运行时配置。新会话和标准库构建默认使用 Pi，旧的应用级 Claude Code 配置启动时自动迁移。
- 总览目录树的分组内文档增加一级缩进。

### Fixed

- 飞书表格的自动行高可在 XLSX 只读重建时正确保留，避免因接口未返回固定高度而卡在「Excel 待修复」。
- 启动时自动准备选中的 amagi-pi 版本，修复已配置新版插件但缺少冻结安装记录的问题。
- Windows 桌面版为应用管理的 Pi 注册用户 PATH 入口，其他应用可通过 `pi` 命令发现并启动它。

## [0.4.29] - 2026-11-13

### Fixed

- 新用户配置默认模型后构建阻断前置化修复：readiness 对 app-llm 不限协议而 Pi 编排仅支持 OpenAI Chat Completions，此前协议违例要到异步流水线内才失败（构建已入库后报「构建阻断」）。现在创建与恢复构建在入库前做角色模型只读预检并给出修正指引，设置页默认模型状态行同步提示协议限制。
- 修复已启用且同步完成的同步根目录在总览页不显示：服务端按 watched_root_id 统计而节点投影与前端分组按原始 URL 精确匹配，检测入口曾以带查询参数/域名变体 URL 写入归属，导致根分组与全部文档一起消失。现在投影按配置根归一 canonical URL、检测入口规范化输入、fast 检测自愈存量漂移（裸 token 输入不改写归属）；前端未匹配节点并入「未分类」不再消失，配置根空组保留组头与空态提示，新用户空库不再显示「尚未索引」。
- 网页分享链接过滤 Hyper-V、WSL、Docker、VPN 等常见虚拟网卡地址；无可用局域网地址时显示连接网络提示。

## [0.4.28] - 2026-11-12

### Added

- 标准库共享面板支持指定文档导出为单篇 Markdown 或保留目录与图片的 ZIP。
- 新增内网静态网页分享，支持选定文档范围、基准文档、正文链接与章节跳转、返回基准文档、复制链接和停止分享。分享固定创建时版本，应用重启后恢复。

### Fixed

- 网页分享独立使用 47393 端口，避免占用本机 MCP 的 47392 端口。
- 服务器关闭后释放 SQLite 连接，修复 Windows 嵌入式测试及临时目录清理时的文件锁。
- 测试前自动探测并修复 Electron/Node SQLite ABI 差异，限制后端测试并发，修正 Windows 权限断言。
- 修复测试数据库未关闭、CRLF 示例解析、平台路径及 Bash 发现问题；离线检索评测统一规范化 Windows 路径，避免把短路径别名误判为版本漂移。

## [0.4.27] - 2026-11-11

### Added

- 新增「允许本机 MCP 独立运行」开关。开启时，从托盘退出后已启动的服务继续监听。关闭时，退出会停止服务，客户端重连不会启动应用进程。

### Changed

- 本机 MCP 统一使用仅本机可访问的 HTTP 地址。升级后自动迁移应用安装且未修改的客户端配置，重启对应客户端后生效。

### Fixed

- 修复 Windows 下 Pi Work 开启「本机插件」时，因目录权限校验失败而无法启动的问题。

## [0.4.26] - 2026-11-09

### Added

- 对话页 Work 模式：每个已完成轮次末尾提供「从此轮分叉」，以该轮及之前的对话创建新会话并切换过去（继承 Workspace、审批方式与模型，附件按保留消息复制；原会话不变）。仅 Pi 后端。
- 内置 amagi-pi 冻结包升至 2.23.2。

## [0.4.25] - 2026-11-07

### Added

- 构建详情：标准库页「进度」侧栏在构建收口后显示只读「构建度量」，含耗时、派发、审查轮数与首审通过率、拒绝原因、并发与首稿到发布耗时、风险告警；采集不可得的字段显示「—」，旧构建显示无编排度量。
- 命令行：`<命令> --help` 与 `<命令组> --help` 显示参数表、位置参数顺序与示例；必填参数可按位置书写（如 `kb builds 5`）；输入错误时给出「你是不是想输入」建议。
- 命令行：新增 `completion bash|zsh|fish` 生成 shell 补全，新增全局旗标 `--timeout <秒>`；对象数组默认以对齐表格输出（`--json` 不变）。

### Changed

- 命令行：参数错误与缺少 `--yes` 在本地预检阶段直接返回（退出码 2/4），不依赖应用正在运行；`--version` 报应用版本。
- `server/scripts/sync-latest.ts`、`retry-slides.ts`、`gate5-live-shadow-canary.ts` 不再内置个人路径，知识库根目录按 `--kb`、`FORMAL_KB`、config.json 顺序解析。

### Removed

- 移除未挂载的前端组件（源库历史/写回/移出/发布设置卡/任务面板等）、服务端未使用的 `polling-scheduler`、失效与一次性脚本、`postcss.config.js`/`tailwind.config.js` 与根包未使用的 `hono` 依赖。

## [0.4.24] - 2026-11-07

### Changed

- 标准库构建：同一模型池并发容量与配置一致，审查与修订优先于新写作派发，减少排队等待。
- 标准库构建：发布前即时展示就绪情况，阻断问题按正文与声明绑定关闭，减少被发布门拒绝。
- 标准库构建：增量构建继承的旧证据自动绑定到本次读取回执，无需整篇重写。
- 标准库构建：读取按字节预算分页，工具参数别名与常见形状自动容错，错误提示给出完整修复参数。
- 标准库构建：构建完成后记录耗时、并发、返工与拒绝统计。

### Fixed

- 旧版应用生成的命令行入口脚本不再被误判为外部修改，可直接升级或清理。

## [0.4.23] - 2026-11-07

### Fixed

- Leader 空闲时主动启动收口轮次，检查并处理阻断项后再申请发布。
- Windows 断点续跑时查询系统进程表，确认旧构建进程退出后继续。
- 飞书文档恢复访问权限后重新匹配云端位置并同步路径。

## [0.4.22] - 2026-11-06

### Fixed

- Windows 升级时按安装路径关闭仍在使用旧版程序的后台进程，并等待短暂重连结束，避免知识库 MCP 占用文件导致安装中断。

## [0.4.21] - 2026-11-06

> 编号说明：0.4.21 是 0.4.2 之后发布的下一个版本（其后 0.4.22–0.4.24 连续递进），不是 0.4.2.1 补丁号。

### Fixed

- 撰写、审查和整合角色可分别使用不同的 OpenAI 兼容提供商。
- Pi 会话遇到模型拒绝图片输入时自动用文字重试，保留历史图片供视觉模型读取。

## [0.4.2] - 2026-11-06

### Added

- 内置 Feishu Sync CLI Skill，支持安装到 .agents、Claude Code 或 Codex，并在设置中管理。桌面应用默认开启命令行访问并生成命令入口。

### Changed

- 合并构建并发设置，新构建通过校验后自动发布。精简设置页说明和构建运行宿主状态展示。

### Fixed

- 修复共享标准库导入后，换行格式和表格附件顺序造成的源变更误报。
- 恢复索引缺失但本地文件身份匹配的已发布来源，避免云端已删除的历史副本被误判为新增。

### Distribution

- 提供 macOS arm64、macOS x64 和 Windows x64 构建。macOS 安装包使用 ad-hoc 签名。

## [0.4.1] - 2026-11-05

### Changed

- 知识库构建支持选择性重建和统一并发上限，完善代理任务协作、文档规范与图片信息整理。
- 对话页保存模型、思考强度及工作区审批方式，新建会话直接使用 Pi。
- 总览节点支持复制本地文件夹路径，同步引用优先显示本地内容。
- Excel 画板支持连续缩放、图片查看和平移。

### Fixed

- 修复同步引用的本地文件身份核对、审批偏好跨工作区继承及画板缩放定位等问题。
- 改进共享知识库导入比较、文档预览及构建过程中的数据处理。

### Distribution

- 提供 macOS arm64、macOS x64 和 Windows x64 构建。macOS 安装包使用 ad-hoc 签名。

## [0.4.0] - 2026-11-05

### Changed

- 标准知识库构建默认使用 Pi 编排，优化增量影响范围、审查回执复用、阶段发布与断点恢复。
- 应用会话使用 Pi 底座，完善 Work 模式会话中的思考与工具执行展示。
- 改进工作簿预览、飞书知识库 MCP 检索与文档读取，以及模型配置中的最大输出预设。

### Fixed

- 修复构建取消后排队任务和孤立进程影响恢复的问题，自动核验并回收旧派发。
- 修复同步时间、工作簿导出时间和子表顺序触发的源变更误报，并改进大段差异提示。
- 修复增量构建中的重复审查、旧对象迁移和历史图片证据承接问题。
- 修复源目录树在平铺路径下的父子层级，并更新会话、MCP 和 Pi 运行时的回归测试。
- 修复 Windows 构建时补丁文件换行变化导致内置 Pi 包校验失败的问题。
- 修复 Linux 下 Pi 残留进程扫描失败，并完善无图形界面环境的集成验证。

### Distribution

- 提供 macOS arm64、macOS x64 和 Windows x64 构建。macOS 安装包使用 ad-hoc 签名。

## [0.3.50] - 2026-10-28

### Added

- **智能体知识库工作台**：支持标准知识库构建和版本管理、对话与本地 Work、任务编排、Pi 插件管理和只读 MCP 知识接口；支持多模型协议与视觉模型配置。
- **源文档管理**：支持源文档树形批量选择、本地编辑及经确认写回飞书，并新增云端历史、回滚、发布、移出、重命名、引用和评论查看能力。
- **同步内容扩展**：支持电子表格 XLSX 原件、白板预览与文本回填，以及源文档索引维护。

### Fixed

- 加固写回、回滚和移出操作的状态检查；结果未知时要求核对后再操作，避免重复写入或覆盖未确认的云端变化。
- 修复同步状态读取失败、路径及文档身份校验、白板回填竞态、引用与评论元数据处理，以及部分弹窗加载和授权设置问题。
- 兼容新版飞书 CLI 的移出任务状态及调用参数，完善部分失败结果和后续核对提示。

### Distribution

- macOS 安装包由现有发布流水线以 ad-hoc 方式签名，未经过 Apple Developer ID 签名及公证；首次打开可能需要按项目说明解除隔离。Windows 安装包由 GitHub Actions 构建。

## [0.3.49] - 2026-10-28

### Fixed

- **只有一个直接子文档的目录被误判为空**：兼容飞书 CLI 在 NDJSON 仅返回一条裸节点记录时的输出格式，避免目录遍历在单子节点分支提前停止。修复“300-技能系统”下的“战斗技能系统”等子文档无法发现，以及更深层文档持续缺失的问题。
- **Windows 大批量检测失败**：元数据批量请求改用 CLI 支持的 JSON 请求文件，避开命令行长度限制及 JSON 引号丢失，保留每批最多 200 个文档的检测能力；请求结束或失败后清理临时文件。

## [0.3.48] - 2026-10-28

### Fixed

- **已有文档的子文档信息不刷新**：常规检测现在同时更新已有文档的父节点和子文档标记，即使正文没有修改，也能识别新增子文档及文档层级移动，正确更新目录层级和子节点数量。目录读取不完整时保留原有信息，不据此推断删除。
- **检测后总览目录树停留在旧状态**：检测完成后自动重新加载目录树，文件夹图标、展开入口和详情中的子节点数量随检测结果更新，无需手动刷新页面。

## [0.3.47] - 2026-10-13

### Fixed

- **认证过期后缺少重新认证入口**：当前账号失效、未通过联网验证或换号失败时，设置页仍提供「重新认证」按钮。首次登录与重新认证文案按账号状态区分；重新认证沿用同账号授权流程，保留已有权限，并在浏览器授权后核对本次账号、联网验证与同步所需权限，验证通过才显示成功。
- **认证失败只显示错误码**：前端优先展示接口的具体失败原因，同时保留结构化错误码。设备授权兼容 CLI 非零退出时 stdout/stderr 中的错误 JSON，提供网络超时及安装问题提示；发起失败释放会话，可立即重试。分开解析输出流，避免 stderr 日志破坏有效的授权 JSON。

## [0.3.46] - 2026-10-11

### Added

- **撤权后切换飞书账号**：设置页新增换号入口及账号身份展示；换号只申请同步所需权限，同账号重授权保留已有权限。授权后核对本次账号、当前登录账号和原账号，误选原账号时提供重试提示。

### Fixed

- **失效账号误判就绪与换号失败误报成功**：认证检测改为 `auth status --verify --json` 联网核验，要求用户身份可用、验证成功及必需权限齐备。设备授权以本次 CLI 成功响应为依据；失败不借用旧账号的就绪状态。
- **取消认证后无法重试**：增加服务端取消接口，停止授权进程树后释放会话；并发发起、过期设备码与重复完成请求受会话校验保护，遗留会话会自动过期回收。

## [0.3.45] - 2026-10-11

### Fixed

- **Windows 应用内认证后仍缺权限**：设备授权命令启用 `shell:true` 调用 npm 的 `.cmd` 入口，却未保护包含空格的 `--scope` 参数。Node 拼接命令后，CLI 只收到第一项权限，其余权限成为位置参数，导致反复授权仍无法补齐。认证发起、降级重试及设备码完成步骤现复用同步命令的 Windows 参数引号处理，保留完整的已授权与必需权限并集。缺权限提示不再把问题归因于 CLI 版本过旧；新增 Windows 参数回归测试与真实 shell 子进程测试。

## [0.3.44] - 2026-09-22

### Added

- 知识库路径未设置时弹窗引导设置并支持采用默认路径；含同期审查修复。（依据 tag v0.3.44 发布说明补录）

## [0.3.43] - 2026-09-22

### Added

- Windows 未安装或未配置 lark-cli 时的引导闭环与应用内 config init。（依据 tag v0.3.43 发布说明补录）

## [0.3.42] - 2026-09-20

### Fixed

- 首次配置保存成功提示被后续 toast 遮挡；FEISHU_SYNC_HOME 环境变量落地。（依据 tag v0.3.42 发布说明补录）

## [0.3.41] - 2026-09-20

### Fixed

- 授权页权限勾选引导，修复 scope 静默丢弃导致的权限缺失。（依据 tag v0.3.41 发布说明补录）

## [0.3.40] - 2026-09-18

### Fixed（fix/ui）

- **变更列表「已删除」项批量处理落地（此前前端为 stub，删除候选永远清不掉）**：同步页删除分组此前只有 stub 未接后端，missing_candidate 堆积无法处置。新增 `POST /api/trash/bulk-process` 批量端点：`action='trash'` 软删进回收站（cloud_deleted=1 + deleted_confirmed）+ 本地 .md best-effort 移入 `.trash-bin/` 镜像路径；`action='purge'` 硬删（unlink 原路径与 .trash-bin 副本 + 删映射行，不可恢复）。防误删红线：仅接受 missing_candidate / deleted_confirmed 状态，活文档（synced/pending_*）一律记 failed 拒删，需 `confirmation:'DELETE'`。
- **回收站行回灌变更列表修复**：`MappingService` 变更分组此前不过滤 `cloud_deleted=1` 行，移入回收站后条目立即回灌变更列表、永远清不掉。修复：回收站行（含 deleted_confirmed）不进任何变更分组，「已删除」分组只呈现待处理删除候选，已确认软删行归回收站面板管理。
- **前端单条 + 批量接线**：删除项单条「移入回收站/彻底删除」与选中批量操作直连 bulk-process；结果按成功（done 数）/ 部分成功（warnings，如 file_move_failed）/ 失败（failed 原因去重）三级 toast 如实反馈，操作后刷新变更列表。补路由层回归测试（bulk trash/purge/跳过已删/文件丢失/活行拒删等）。

## [0.3.39] - 2026-09-14

### Changed（ui）

- **同步页重构为总览同款全高等高左右工作区**：移除多卡片平铺与页面级长滚动，改为左主工作区（变更列表表格内部独立滚动，筛选条/表头/汇总底栏固定吸顶，1440×900 一屏 17+ 行）+ 右操作侧栏（同步面板、回收站、完整日志、飞书侧待处理折叠区）；同步结果报告全宽泊靠等高区下方（自限高 300px），清除后即恢复满屏工作区；窄视口（<lg）优雅降级为纵向堆叠。
- **清理「紧凑/舒适」密度切换**：删除分段按钮、localStorage 持久化与 ChangeItem 舒适分支样式，锁定 34px 高密度紧凑行。

### Fixed（ci）

- **release.yml 双 mac job 并发创建 release 竞态**：arm64/x64 两 job 几乎同时到达 `gh release view || gh release create`，都 view 失败后都 create，后到者撞 `422 already_exists` 在 `set -e` 下挂掉整个 job（v0.3.38 发布实测，定向重跑恢复）。修复：抽取幂等 `ensure_release`（create 失败后复查已存在即视为成功），mac/win job 同款。

## [0.3.38] - 2026-09-14

### Fixed（fix）

- **孤立文件扫描接口 500（有归档文件夹用户必现）**：`/api/orphan-files` 路由把 `listCustomFolders()` 返回的 camelCase 字段（`localRelPath`）误按 snake_case（`local_rel_path`）映射，产生 `[undefined × N]` 传入扫描函数，`p.split('/')` 抛 TypeError → 裸 500「Internal server error」，凡配置过自定义归档文件夹的用户打开孤立文件清理页即刷屏报错。修复：改用 `LocalMapStore.getCustomFolderRelPaths()` 现成数据源；`scanOrphanFiles` 入口过滤非法条目（上游字段错位只降级为排除集缺失，不再炸 500）；补路由层回归测试。
- **归档记录排除逻辑失效（同一修复带出的第二层缺陷）**：`custom_folders.local_rel_path` 存完整前缀（`_custom/<名>`），旧排除逻辑 `split('/')[0]` 取首段得到 `_custom` 本身，导致有归档记录的 `_custom` 子目录从未被正确排除、会被误判为孤立空壳。修复：改为与 `reconciliation.isUnderCustomFolder` / `snapshot-service.isUnderAnyPrefix` 一致的前缀匹配语义。

### Changed（refactor/ui）

- **同步页变更列表高密度重构**：卡片平铺（单条约 74px）改为行式表格布局（紧凑模式单行 34px），一屏可见条目数提升约 2.2 倍；新增「紧凑/舒适」密度切换（localStorage 持久化，紧凑为默认）；表头全选/半选联动与选中行高亮；行展开详情（本地路径复制/打开目录/sheet 子表/已删除项回收站操作）全部保留；提取 `groupDiffChanges` / `computeSelectableDocs` 纯函数并补 7 个契约回归测试。
- **总览待同步数量实时性修复**：服务端 PollingScheduler 定时检测会重写持久化 diff 但无前端事件，总览「N 篇待同步」徽标此前只在手动检测/同步后刷新，长期滞后于同步页变更列表。修复：`useSyncStatus` 增加 60s 低频轮询兜底（本地 SQLite cached 读，无云遍历）+ 窗口可见性兜底重拉；总览「最近变更」同步修复为跨 watchedRoot 聚合（此前只显示第一个子树的变更）。

## [0.3.37] - 2026-09-10

### Fixed（fix）

- **docx 内嵌电子表格标签全量导出爆炸**：同一 workbook 的多个子表在同一 docx 中各占一个 `<sheet sheet-id="..." token="...">` 标签，旧逻辑对每个标签都导出整个 workbook 的全部子表——实测事故文档 28 标签 × 30 子表写出 840 个「## 子表:」段（md 23KB→33KB）与 28 个 csv-data 目录 × 30 份重复 CSV。修复：`exportSheetsToStaging` 新增 `onlySheetId` 参数，内嵌标签只导标签指向的那一个子表；sheet-id 为空或指向已删除子表时回退全量导出（不报错卡死），附 2 个回归用例。
- **大子表同步死循环（stdout maxBuffer）**：`execFile` 未设 `maxBuffer`（Node 默认 1MB），大子表 csv-get 输出数 MB 直接抛 `stdout maxBuffer length exceeded`，同步中止、synced 基线永不推进，文档卡在 pending_modified 反复重试（实测同一文档 40 次失败）。修复：`maxBuffer` 提升 256MB（超限仍有 timeout 兜底）。
- **错误日志爆炸**：lark-cli 失败时错误消息内联完整 stdout（数 MB 表格内容，实测 40 次失败写出 42MB sync-errors.log）。新增 `clipForLog` 截断（头 2KB + 尾 6KB，末尾结构化错误体与错误码保留，upstreamCode 提取不受影响）。

### Added（feat）

- **单文档精准重同步脚本**（`server/scripts/resync-one-doc.ts`）：按 objToken 从 DB 取基线构造变更输入，单文档 dry-run/apply 重同步，事故善后不再依赖全量回填脚本。

---

## [0.3.36] - 2026-09-08

### Added（feat）

- **自定义归档支持多维表格（bitable）**：快捷添加文档支持归档飞书多维表格（bitable）。支持识别 `/base/` 纯云文档链接与包含 bitable 的 wiki 链接，基于 `BitableExporter` 确定性流水线全量导出数据表、字段定义、视图、全部记录（ndjson 保真通道）、每表 CSV 数据文件与附件，并以原子提交写入 `_custom/<文件夹>/`。
- **跨视图共享「立即检测」运行态（状态互斥与防重入）**：总览 GlobalStatusBar 与同步页 ChangeListPanel 的「立即检测」是同一任务的两个入口（主视图常驻挂载、切换仅 hidden，两个按钮同时存活）。引入 `syncEvents` 跨视图共享的 `detect-running` 广播与 `useDetectRunning` hook：任一入口发起检测后，两个按钮同步置灰并显示检测中，点击回调内增加 `isDetectRunning()` 双保险互斥，杜绝并发云端遍历；同时优化 ChangeListPanel 的 reloadSignal 与 onDiffChanged 的 guard 判定（使用组件内部重入标记而非共享态），确保总览入口触发的广播能正常驱动列表刷新。
- **归档错误识别透传底层原因**：BitableExporter 错误抛出保留底层 cause，`classifyLinkError` 沿 cause 链识别 LarkCliError 分类（权限不足、解析失败、网络错误），避免权限不足被误报为普通拉取失败。
- **界面优化**：QuickAddDocDialog 快捷添加弹窗文案更新，支持 bitable 图标与多维表格链接提示；EmptyState 支持传入 `action.disabled`。

---

## [0.3.35] - 2026-09-07

### Fixed（fix）

- **多维表格记录全部丢失（ndjson 保真通道）**：v0.3.34 真机实测暴露 +record-list --format json 实际返回渲染后的值矩阵（无 record_id、无字段名、无原始值），容错解析把它吞成空页 → 同步产物全表「（无记录）」。修复：切换到 ndjson artifact 通道（唯一保留原始字段值 + record_id 的出口，manifest 顶层 has_more/records_count 驱动翻页，每页上限 2000），真机验证 4 表 31 条记录全量落地；附带修复 lark-cli --output 路径白名单（仅 cwd / /tmp / ~/files，macOS DARWIN_USER_TEMP_DIR 被拒）——按可写性探测候选链 /tmp → ~/files → os.tmpdir() → cwd。
- **ndjson artifact 解析失败硬失败（审核加固）**：artifact 读取失败/行级 JSON 损坏时抛 LarkCliError 硬失败（绝不静默退化为空页推进 synced 基线，违背「记录不完整绝不推进基线」契约）；合法空文件（0 字节）仍返回空页兼容服务端怪异态。

---

## [0.3.34] - 2026-09-07

### Added（feat）

- **多维表格（bitable）完整同步**：此前 bitable 文档被折叠为 unknown，同步产物仅元数据占位（docs+fetch 对非 docx 报 3380002）。现新增独立分型管线，100% 落地云端内容：数据表清单、字段 schema（select 全选项/date 格式/link 目标表）、全部记录（offset 翻页拉全，单表 5 万条保险丝 + 截断透明标注）、视图清单、附件文件（base 专用下载通道落 `attachments/`）、每表原始 CSV（`<doc名>.csv-data/`，与 sheet 同约定）、dashboard/workflow/form 元数据 JSON 存档（`<doc名>.base-meta/`）。确定性渲染零 LLM（数据保真优先），字段类型全矩阵覆盖（含 link 两遍解析为可读标题、附件软降级标注）。
- **documents 表 CHECK 约束受控迁移**：存量库 `obj_type` CHECK 不含 bitable，SQLite 无法原地改 CHECK，启动时事务内受控重建（影子表 → 显式列拷贝 → DROP/RENAME → 索引恢复 + DDL 外索引抢救重放），幂等守卫 + 缺列安全跳过。

### Security（fix）

- **附件路径纵深防御**：附件名派生扩展名白名单校验（不合法退化 .bin）、fileToken 清洗后再拼接临时下载目录，杜绝云端恶意命名向 staging 外写盘。

---

## [0.3.33] - 2026-09-04

### Fixed（fix）

- **重授权降级用户既有权限（并集重授权策略）**：应用内「开始飞书认证」此前只请求 9 项最小必需集——对同时用 lark-cli 跑其他工作流（im/base/board 等）的用户，补授权会把 token 从几十项**降级到仅 9 项**，破坏其他工具链；且对服务端静默丢弃部分 scope 的旧 token（如手动 `--domain all` 授权产物）只能反复重试同一列表。现发起授权前探测当前已授权 scope，请求集 = 已授权 ∪ 必需（剔除已退役名）：补齐缺失的同时完整保留既有权限；若并集请求被上游以「invalid or malformed scopes」整单拒绝，自动降级用最小必需集重试一次兑底。
- **授权发起失败的真实原因被吞**：lark-cli 在 device authorization 被拒时以 exit 0 返回 `{ok:false,error:{message}}`，旧解析只会报「设备授权响应缺少 device_code」误导排查；现优先透传上游错误信息（如整单 scope 无效）。
- **缺权限提示补充版本指引**：「缺少权限」文案增加「若重新授权后仍缺失，多为 lark-cli 版本过旧（应用凭据未发布该权限时授权端会静默丢弃），可尝试更新 lark-cli 后重试」——覆盖服务端永不补齐场景的自助排查。

---

## [0.3.32] - 2026-09-04

### Fixed（fix）

- **飞书认证卡死（授权后仍提示权限未授权）**：2026-09 曾把交替新名 `docs:document:read` 加入默认权限需求集并 additive 迁移写入所有存量配置；该名已在飞书授权端失效（lark-cli OAuth 应用启用清单 198 项中无此名），带上它发起 Device Flow 会被整单拒绝（「The provided scope list contains invalid or malformed scopes」），用户在授权页确认后仍反复提示「缺少权限」。修复：从默认需求集移除该名（回归 9 项全有效集合）；存量配置加载时一次性剔除并写回（升级即自愈）；发起授权前再兑底过滤（防手改配置回灌）；新旧名等价组保留——旧授权只持 `docx:document:readonly` 的用户不误报、无需重新授权。
- **lark-cli 路径设置项下线（错误路径无法清空）**：设置页「lark-cli 路径（可选）」一旦填入错误路径即无法清空（清空后 undefined 在 JSON 序列化时丢键、服务端浅合并保留旧值），且错误路径永久压制 PATH/常见安装位置自动发现，即使 CLI 已正确安装也无法识别。修复：移除该设置项（UI 与配置模型同步删除）；config.json 存量错误路径在加载时物理清除（版本升级自愈）；PUT 合并点剔除旧版前端缓存回传的废弃键；lark-cli 解析统一走自动发现，部署级逃生口保留 `LARK_CLI_PATH` 环境变量。

---

## [0.3.31] - 2026-09-04

### Fixed（fix）

- **预览浮动图片加载失败（mac/win 同现）**：同步产物文件名含半角括号（如 `③-1(Framwork)分析拆解（确定复杂度）_B63_x.png`）时，预览 inline 解析的 URL 模式 `[^)\n]*` 在文件名内首个 `)` 截断 src，拿到无扩展名的残路径 → 415/404 → 「图片加载失败」。改为允许一层成对括号嵌套（CommonMark 平衡括号规则），无括号 URL 行为不变；CSV 链接跳转同款截断一并修复。另：图片路径反斜杠归一（win 历史产物防御）+ 加载失败占位块显示解析后路径与 HTTP 状态（后续排查可见化）。

### Added（feat）

- **docx 内嵌电子表格展开**：飞书 docx 导出 md 中的 `<sheet sheet-id="…" token="…">` 引用标签此前从未被同步链路处理（仅展开 objType=sheet 整文档型），原样落盘导致预览直接显示裸 XML（实测 30+ 份历史产物含残留）。现同步时逐标签导出子表（复用 csv + 浮动图片全管道）→ 表格重构 → 标签级替换为「## 子表:」段（含 CSV 链接与浮动图片附录）；任一子表失败不推进 synced 基线，下次重试。前端同层兜底：未展开的历史标签优雅降级为提示块（含 sheet-id/token 与重新同步指引），不再露裸 XML。

---

## [0.3.30] - 2026-09-04

### Added（feat）

- **本地目录自动命名**：添加飞书根 URL 时本地目录可留空，保存时服务端拉取根节点标题自动生成安全目录名（非法字符清洗/首尾修剪/64 字截断/Windows 保留名回退 wiki-<token>，与手填路径同一安全边界），同批冲突自动加后缀，并在知识库根下立即创建目录；标题拉取失败回退 token 命名，不阻断保存。
- **孤立文件清理**：设置页新增「孤立文件清理」卡片，扫描知识库根目录下与任何同步根（含停用）/自定义归档无对应关系、且含 feishu_sync 头（同步产物铁证，用户自有内容永不误伤）的目录/散档，一键移动到 .trash-bin/orphan-<时间戳>/ 回收站（可恢复，非删除）；服务端实时重扫校验防路径注入，双重越界守卫。

### Fixed（fix）

- **同步根被清理后残留「未分类」无法清理**：移除同步根 URL 时自动级联清除其 DB 数据（documents/sheet_sheets/feishu_pending_items/localDirs，事务内显式级联），响应带清理计数摘要；本地文件不静默删除，由孤立文件清理手动处理。

---

## [0.3.29] - 2026-09-04

### Fixed（fix）

- **Win 双开报错弹窗（globalShortcut cannot be used before the app is ready）**：双击图标产生的第二实例在单实例锁失败后走 app.quit() 完整事件流，will-quit 清理中的 globalShortcut.unregisterAll() 在 app 未 ready 时抛错，弹出「A JavaScript error occurred in the main process」系统对话框。改为锁失败直接 app.exit(0) 短路（第二实例无已分配资源，无需优雅清理）；will-quit 清理加 app.isReady() 守卫 + try/catch 兜底其他 ready 前退出时序。
- **添加飞书根 URL 后「立即检测」按钮持续不可点**：useConfig 为组件本地 state 且无跨实例同步，设置页 WatchedRootsCard 保存 watchedRoots 后，状态栏 GlobalStatusBar 仍持有 mount 时的旧 config（watchedRootUrls 为空 → detectDisabled 恒真），需重启应用才恢复。现任一 useConfig 实例 updateConfig 成功后广播 window 事件（feishu-sync:config-updated），全部实例监听并重新拉取服务端真相源。

---

## [0.3.28] - 2026-09-04

### Fixed（fix）

- **Release 页变更说明缺失**：`--generate-notes` 在单 commit 无 PR 的 tag 上只生成一行 Full Changelog 链接，中文变更内容完全不进 Release 页（v0.3.27 实测）。现 Release workflow 改为从 CHANGELOG.md 提取对应 tag 段落作为说明正文（无段落时回退自动生成），发版说明与 CHANGELOG 同源。

### Changed（chore）

- **CI 依赖缓存提速**：免费共享 runner 磁盘 IO 波动导致 win 构建 npm ci 从 30s 涨到 12 分钟（v0.3.27 实测）。改为缓存 node_modules 本体 + Electron/electron-builder 二进制，命中即跳过 Install 步骤；npm ci 加 `--no-audit --no-fund` 砍 registry 往返。
- **README 按 GitHub 开源规范重整**：顶部徽章（Release/License/平台/CI）；新增「下载与安装」章节（Releases 三平台产物表 + macOS ad-hoc 签名解除隔离指引）；「参与贡献」含测试与发布流程；开发文档导航改为仓库内文档（移除原始开发机本机路径）；状态更新至 v0.3.28；新增 MIT LICENSE。

---

## [0.3.27] - 2026-09-04

### Fixed（fix）

- **Windows 中文字体异常模糊（平台分栈修复）**：UI 默认宋体栈在 Windows 落到 SimSun/STSong，DirectWrite 下小字号发虚。现字体栈按平台分流——macOS 命中 Songti SC/Kaiti SC 保持中国风；Windows 移除 SimSun/STSong/KaiTi 等模糊源，找不到清晰宋体时自然兑底微软雅黑（serif 栈尾改 sans-serif 避免 Windows 通用 serif 族绕回 SimSun）；装了 Noto Serif SC/思源宋体的 Windows 仍可命中高质量矢量宋体。
- **Win 更新 lark-cli 报「'C:\Program' 不是内部或外部命令」（npm_failed）**：`C:\Program Files\nodejs\npm.cmd` 含空格，spawn(shell:true) 裸拼可执行路径，cmd.exe 把 `C:\Program` 拆成命令。统一为全部子进程调用（npm 安装/镜像重试/免权限降级、设备授权发起/完成、版本验证、lark-cli 执行）引入 Windows 路径引号包裹。

---

## [0.3.26] - 2026-09-03

### Fixed（fix）

- **预览页 HTML 表格渲染失败**：同步产物 md 中块级 `<table>`（飞书表格导出产物，含 colspan/rowspan 合并、vertical-align 属性）此前被自研渲染器当纯文本输出。现识别为受控 React 表格渲染：保留合并单元格语义，白名单剥除 script/on*/javascript: 等危险内容，样式与管道表格一致；新增 src/utils/html-table.ts 纯函数模块 + 单测。
- **飞书 cite 引用渲染为可点击超链接**：`<cite doc-id="…" title="…">` 现渲染为行内超链接（文本取 title，悬停显示完整 URL），点击经 openExternal 在系统浏览器打开对应飞书 wiki 页面；租户域名从 watchedRoots 配置解析；浏览器 dev 环境降级 window.open；异常属性优雅降级纯文本。新增 src/utils/feishu-cite.ts + 单测。

---

## [0.3.25] - 2026-09-03

### Changed（ui）

- **整体布局优化（六项）**：①节点树面板空间释放——移除视图切换卡片与说明文字，底部统计/提示压为紧凑单行（辅助提示收 Tooltip），默认宽度 260px→320px（可拖拽 280-560px，双击复位，持久化）；②移除本地视图页签，固定飞书视图；③目录布局固定「镜像标题文件」模式，不再提供切换；④设置页隐藏未完善的「模型与整理」子页入口；⑤总览页底部留白压缩，树/预览/详情三栏吃满可用高度；⑥顶部栏位去重紧凑——TopBar 压至 50px 且去除与状态栏重复的认证/待同步徽标，GlobalStatusBar 压至 ~38px，消除 600px+ 中部空白。

---

## [0.3.24] - 2026-09-03

### Fixed（fix）

- **同步页「立即检测」永久转圈**：根因是云端全量检测与存量 diff 读取混在同一 fetchDiff——挂载/切页/数据广播都触发耗时数分钟的云端遍历，且无超时控制。现分离 loadStoredDiff（毫秒级本地读取）与 handleDetect（用户主动点击才真检测），防重入锁 + 「检测中…」态，切页不中断；请求层增加 AbortController 超时（检测 5 分钟），超时/异常明确 toast 并复位状态。
- **media-gap 标记被轮询洗掉**（图片缺失文档与普通变更混组）：documents 新增 pending_reason 持久列（additive 迁移），markDocumentPendingModifiedForMediaGap 记录具体原因，常规轮询 hold 守卫保持 pending_modified 不洗回；真实云端新编辑/同步成功/归档移动时自动清空；stored diff 与检测响应均投影 mediaGapReason。

### Changed（ui）

- **「图片缺失待修复」独立分组**：变更列表新增独立 Tab（独立计数徽标），「全选」默认不勾选该组（有提示条与快捷入口），组内可单独全选——避免批量同步时全量消耗 tool 请求；同步判断仍按修改时间基线，原子提交成功后才推进 synced 基线。
- **预览页 CSV 链接跳转**：Markdown 预览内指向 .csv 子表的相对链接现在拦截点击并切换到对应表格预览（按文件名/表名/路径匹配，未命中回退原行为）。

---

## [0.3.23] - 2026-09-03

### Fixed（fix）

- **「在文件夹中打开」二次修复**：上版修错了方向（拼路径/调用链本身正确），真断点是 Electron showItemInFolder 对不存在路径**静默无动作**——local_path 与磁盘不一致（目录重排/手动移动）时点了毫无反应。现 main 进程显式三级降级：文件在→定位选中；父目录在→打开父目录；都不在→返回明确错误供前端 toast 显示。前端同步兼容 legacy 绝对路径形态的 local_path。
- **界面缩放快捷键（高分屏文本模糊缓解）**：Win 125%/150% 非整数缩放下文本光栅化半像素发虚，新增 VSCode 同款缩放：Ctrl+= 放大 / Ctrl+- 缩小 / Ctrl+0 重置（步进 25%，夹 0.25x-4x），右下角 OSD 显示当前倍率，localStorage 持久化重启恢复。微调到整数物理像素倍率可显著改善清晰度。

---

## [0.3.22] - 2026-09-03

### Fixed（fix）

- **Win「在文件夹中打开」失效（根因）**：按钮此前误调 openDataDirectory（打开的是数据目录而非文档所在目录）。新增 desktop:reveal-in-folder IPC（shell.showItemInFolder，Win 资源管理器/mac Finder 定位选中文件），前端以 knowledgeBaseRoot + local_path 拼绝对路径调用；浏览器环境退化为提示。
- **表格浮动图片下载全挂（根因：cmd 元字符未加引号）**：`--output ①idea-点子&印象_A1_…` 等文件名含 `&`，execFile(shell:true) 把参数数组裸拼接交 cmd.exe，`&` 被当命令分隔符 → 后半段被当作命令执行（「不是内部或外部命令」），三层下载全部失败。新增 quoteWindowsShellArguments：win32 下对含 cmd 元字符（空格 & | < > ^ ( ) 等）的参数包裹双引号，JSON 类含引号参数维持现状；统一应用于 execLarkCli 全部命令。
- **高分辨率屏文本模糊（Win）**：主进程在 app ready 前显式声明 `high-dpi-aware`（per-monitor DPI 感知）+ `force-color-profile=srgb`，避免 Windows 对未感知进程做位图拉伸导致 125%/150% 缩放下发虚。

---

## [0.3.21] - 2026-09-03

### Added（feat）

- **手动删除节点**：总览文档树节点 hover 新增删除按钮（🗑），确认后本地 .md 移入 `.trash-bin/`（镜像相对路径，可手工找回），documents + sheet_sheets 行事务硬删，树即时刷新；文件已被手动删除的残留行直接清除。回收站行（云端删除）拒绝该入口（409，走回收站面板）；行不存在幂等成功。云端仍存在的节点下次检测会列为新增——不勾选同步即不会回来。

### Fixed（fix）

- **手动删除本地文件后的视图残留**：「刷新索引」新增本地缺失行清理（`pruneMissingLocalDocs`）——DB 中 local_rel_path 指向的文件已不存在的活行被硬删，消除视图树残留节点；回收站行与云端身份未落盘的行不受影响，路径越界数据跳过。重建索引 toast 汇报清理数量。

---

## [0.3.20] - 2026-09-03

### Changed（ui）

- **同步进度顶部常驻 + 真实数值 + 当前文档名**：进度条从页面底部右栏迁至同步主区顶部 sticky（滚动中始终可见）；同步提交改为逐文档串行（后端本就按文档独立原子提交，语义等价），进度百分比与「完成/总数」均为真实数值，并实时显示当前正在同步的文档标题与失败计数；全部完成后聚合为单份结果报告，单篇网络层失败不再中断整批。

---

## [0.3.19] - 2026-09-03

### Fixed（fix）

- **lark-cli 安装/更新装错包（根因修复）**：npm registry 上的 `lark-cli` 是无关的 0.1.0 占位包，真正的 CLI 是 `@larksuite/cli`（最新 1.0.93）。此前 `npm install -g lark-cli@latest` 一直在安装假包——「可更新至 0.1.0」与「无法更新到最新」的真正根因（部分机器上假包被 PATH 遮蔽而显示旧版本号，Win 上则直接失败）。安装/镜像重试/免权限降级三处与最新版查询全部改用 `@larksuite/cli`；真实验证 1.0.89 → 1.0.93 更新成功。

---

## [0.3.18] - 2026-09-03

### Added（feat）

- **lark-cli 版本真实对比着色**：状态卡片新增 registry 最新版查询（npm view，15s 超时软失败）——本机已最新→绿色「已最新」；落后→琥珀色「可更新至 X.Y.Z」；查询失败→中性色仅显示当前版本。消除旧版无条件绿色导致的「是否最新」误导（如 Win 1.0.53 / mac 1.0.89 均非最新 1.0.93）。

---

## [0.3.17] - 2026-09-03

### Fixed（fix）

- **同步页「立即检测」按钮失效**：按钮此前仅重读 cached 存量 diff（cached=1 不触发云遍历），从不执行真实检测——轮询不频繁的环境（如 Win）感知为点击无效。现改为先发真实检测（多根走 changes-all，含媒体完整性核对 full 作用域；单根走单根检测），完成后再读持久化结果刷新列表。

---

## [0.3.16] - 2026-09-03

### Added（ui）

- **专属应用图标**：替换通用 Electron 图标为纸墨「飞」印章设计——宣纸纹理白底、朱红方印内白色楷书简体「飞」字、下方青玉色双向水墨弧线构成的同步意象；mac 使用全尺寸 icns，Windows 由 1024 源图自动转换多尺寸 ico，与应用内印章 logo 一脉相承。

---

## [0.3.15] - 2026-09-03

### Changed（ui）

- **认证卡片「lark-cli 版本」徽标改绿色**：版本信息属状态展示而非警示，由印章红（text-seal）改为成功绿（text-jade），与「已就绪」语义一致。

---

## [0.3.14] - 2026-09-03

### Fixed（fix）

- **更新 lark-cli 报 spawn E2BIG（npm_failed）**：重度用户机器上 fnm multishells 累积可达 15 万个目录，全量拼入子进程 PATH 直接撑爆环境变量块。三层修复：①候选目录扫描限量（multishell 取 mtime 最近 8 个、已装版本取最新 5 个）；②npm 执行环境改为最小注入（仅 npm 所在目录 + fnm current，候选集仅供发现阶段）；③PATH 总长 28,000 字符守卫，超限退化为最小注入，绝不让环境块爆掉。

---

## [0.3.13] - 2026-09-03

### Fixed（fix）

- **「更新 lark-cli」按钮在认证未就绪时消失（Win 用户反馈）**：按钮原仅在认证就绪态渲染，而认证缺权限时恰是用户最需要更新 CLI 的时刻。现改为「lark-cli 已安装即显示」，与认证状态解耦。

---

## [0.3.12] - 2026-09-03

### Fixed（fix）

- **认证后误报「缺少权限：docs:document:read」**：飞书新版 scope 体系为 docx 读取引入新名 docs:document:read（与旧名 docx:document:readonly 并存，lark-cli ≥1.0.8x docs 命令族依赖新名）。修复三件套：①默认/存量配置请求集追加新名；②权限比对引入新旧名等价组，旧授权只持旧名时不再误报、无需重新授权；③缺权限文案改为引导应用内「开始飞书认证」一键补齐。

---

## [0.3.11] - 2026-09-03

### Fixed（fix）

- **零散归档文档补全覆盖**：custom folder（_custom/）媒体核对候选集从仅 sheet 扩展为全部 synced 归档文档——零散 docx/slides 的白板与媒体残留占位标签现在也参与本地扫描（local-only 即生效，零 API）；sheet 云端清单核对仍限「立即检测」full 作用域。检测→落库 pending_modified→变更列表→归档同步的完整闭环对全类型零散文档生效。

---

## [0.3.10] - 2026-09-03

### Fixed（fix）

- **媒体补齐项在变更列表不可见（stored-diff 断链）**：media-gap 检测项此前仅存在于检测响应内存中，未落库——变更列表从 SQLite pending 状态重建，导致用户无法勾选同步补齐。现在检测到媒体缺口时将文档置为 pending_modified（不动 synced 基线），同步完成后自动收敛回 synced；未同步时下一次轮询会洗回 synced，可再次「立即检测」重检（sheet 云端清单核对仅主动检测触发的既定语义）。

---

## [0.3.9] - 2026-09-03

### 概要
v0.3.9：媒体完整性核对（media-gap）落地与分层限流防护，修复 lark-cli 1.0.89 ndjson 契约断裂导致的检测㐫疾，历史欠账图片一次性补齐。

### Added（feat）

- **媒体完整性核对（media-gap 检测通道）**：变更检测不再纯依赖 obj_edit_time——本地扫描 docx 白板/媒体残留占位标签（零 API），主动检测时核对 sheet 云端浮动图片清单与本地引用，历史欠账文档重新进入同步管线；前端变更列表新增「图片补齐」徽标。
- **分层限流防护**：轮询默认 local-only（零云端调用）；「立即检测」显式 full 作用域；workbook-info 结果 5 分钟缓存，消除背靠背核对触发飞书账号级 99991400 限流的问题。
- **媒体补齐运维脚本**：server/scripts/verify-media-gap.ts（只读核查）与 repair-media-gaps.ts（dry-run/apply 补齐）。

### Fixed（fix）

- **lark-cli ≥1.0.89 ndjson 裸实体流解析缺陷（真实事故）**：wiki +node-list 的裸节点流被页合并器坍缩，BFS 返回空树却报 complete=true，导致 146 个 synced 文档被误标删除候选（missing_candidate）。解析层新增裸实体流聚合（data.records），listWikiNodes 双代际输出兼容；missing_candidate 状态机自动恢复验证通过。

### Optimized（ui）

- **版本号按钮合并至左上角**：移除总览页状态栏冗余版本胶囊，应用标题下方常驻紧凑版本按钮（新版本提醒/下载进度/一键检查更新），顶部导航更简洁。

---

## [0.3.8] - 2026-09-03

### 概要
v0.3.8：总览页版本更新快捷入口、构建产物体积深度优化（104MB→76MB）、lark-cli 安装更新异常修复与表格（Sheet）图片完整同步保全。

### Added（feat）

- **总览页版本更新快捷入口与版本号提示**：
  - 顶部全局状态栏（GlobalStatusBar）挂载常驻版本快捷入口，动态展示当前版本、更新状态与下载进度，支持一键快速检查更新与一键直达设置；
  - 总览页顶部新增版本更新横幅（VersionUpdateAlert），根据版本号智能对比当前版本与目标版本，识别重大/功能/补丁更新级别并展示发行说明，支持一键下载、前往更新和稍后提醒；
  - 重构全局更新状态机（useDesktopUpdate）为模块级单例，保证总览页、顶部栏、设置区卡片实时同步联动；
  - 导航系统接入 focusNonce 机制，确保从总览页重复点击时均能 100% 切换并聚焦到「设置 · 关于与更新」卡片。
- **飞书表格（Sheet）图片完整同步与保全**：
  - 新增 `sheet-media` 模块，自动探测子表浮动图片元数据（`sheets +float-image-list`）；
  - 遵循直链 fetch → 官方媒体导出 → 预览流兜底的三层安全降级下载通道，下载至 `images/`；
  - 引号感知 CSV 智能回填：根据单元格坐标（如 A7）将图片引用精准注入 CSV 单元格，使表格重构后单元格内自然包含图片；
  - 子表 Markdown 尾部追加「子表图片资源」大图展示附录，确保复杂架构图与流程图清晰可见；
  - 接入 DocumentIR 与 atomic-commit 原子提交流水线，受事务与回滚机制保护，并在 SyncEngine 主链路和自定义归档双链路闭环生效。

### Fixed（fix）

- **lark-cli 更新与安装失败（npm_failed）修复**：
  - 为子进程执行注入完备的 Node 运行时环境变量，全量支持 fnm, nvm, volta, pnpm, asdf, Homebrew 等现代版本管理器候选路径，杜绝 Finder 启动时精简 PATH 导致找不到 `node`；
  - 增加全局安装权限不足（EACCES/EPERM）时自动回退至用户免 root 目录 `~/.npm-global`；
  - 增加网络超时自动切换国内官方镜像重试与前端错误日志完整展开。

### Optimized（perf & build）

- **桌面构建产物体积深度瘦身（-28MB / -27%）**：
  - 优化根目录依赖结构，将已在构建期打包的纯前端库（React、Lucide 等）移至 devDependencies，消除 `app.asar` 冗余依赖（从 20MB 降至 1.4MB）；
  - 消除根目录与 server 依赖双重打包及 native 模块重复 unpack；
  - 清理 `better-sqlite3` 中 24MB 的 C++ 源码、静态库与编译目标中间文件；
  - 排除 50+ 个 Chromium 未使用国际化语言包并启用 maximum 压缩，DMG 安装包从 104MB 骤降至 76MB。

---

## [0.3.7] - 2026-09-01

### 概要
v0.3.7：跨视图状态实时联动与应用内更新完整闭环——同步/检测完成后各视图自动刷新，应用内更新正式接入 GitHub Releases。

### Added（feat）

- **应用内更新接入 GitHub Releases**：运行时更新源从占位地址切换为 `releases/latest/download/`（与构建侧 publish 配置同源，支持 `DESKTOP_UPDATE_FEED_URL` 覆盖），打通 electron-updater 检查→下载→安装全链路。
- **启动静默检查与新版本徽标**：应用启动 15 秒后自动静默检查更新，发现新版本时 TopBar 亮起可点击「新版本」徽标，直达设置→关于与更新。
- **更新卡片重构**：对齐主进程更新契约（phase/latestVersion），基于事件流实时渲染下载进度（百分比/体积/速率）、发行说明与「打开下载页」兜底（macOS adhoc 构建不支持应用内安装时的主路径）。
- **平台能力透出**：新增 `desktop:get-platform-capabilities` IPC，渲染层动态识别打包状态、平台更新能力与发布页地址。

### Fixed（fix）

- **同步完成后总览待同步数量不实时更新**：新增跨视图 diff 变更事件总线，检测/同步/回收站等写路径完成后，待同步计数、变更列表与最近变更全部自动重拉。
- **总览侧操作后同步页变更列表滞后**：变更列表面板订阅全局事件，切回同步主区时自动重读（兼容服务端定时检测造成的无事件过时），不再必须手动点「立即检测」。
- **检查更新 404 误报「已是最新」**：更新源 404 现在如实报错并给出修复指引，不再静默谎报。
- **「打开数据目录」误报失败**：前端读取的 `success` 字段在主进程契约中从未存在（实为 `ok`），对齐后成功不再弹「打开目录失败」警告。

### Fixed（ci）

- **mac 双架构自动更新馈送竞态**：arm64/x64 两个构建各自生成同名 `latest-mac.yml` 竞速上传，后到者被「存在即跳过」，导致已发布馈送只含单一架构条目、另一架构应用自动更新会拿到错误架构安装包。现在 arm64 构建改用 `latest-arm64` 通道（产出并上传 `latest-arm64-mac.yml`），x64 保持 `latest-mac.yml`，互不冲突。

---

## [0.3.6] - 2026-08-25

### 概要
v0.3.6：新增节点检测修复——「立即检测」现能发现知识库子树中新建的云文档，不再只追踪已建立索引的节点。

### Fixed（detect）

- **fast 模式新增节点结构性漏检（fast-added-fix）**：fast 检测原先只批量比对已映射文档的 Drive 元数据、不遍历 wiki 拓扑，添加连接建立基线后云端新出现的节点永远不会进入待同步列表。现在 fast 路径在元数据比对后追加增量拓扑发现：每父节点一次 `wiki +node-list` 找出本地无行的新节点，各一次 `wiki +node-get` 解析编辑时间，产出 `pending_added` 待同步项；无新节点时零额外 node-get，成本可控。
- **直挂根节点下新文档的父链投影**：`projectParentChains` 补 `parentToken === rootToken` 特判，fast 路径不播种 root observation 时新节点路径规划不再 fail-closed。
- **发现过程的失败边界**：任一层 node-list 失败即跳过本次新增发现（不影响既有元数据比对）；删除/移动推断仍保持为 full 模式职责。

---

## [0.3.5] - 2026-08-24

### 概要
v0.3.5：飞书认证引导闭环——支持应用内检测、一键安装/升级 `lark-cli` 并通过 Device Flow 登录授权，极大降低首次配置与使用门槛。

### Added（feat）

- **应用内 `lark-cli` 状态检测与一键安装/更新**：新增 `LarkCliManager` 模块，支持检测 Node/npm 环境、检查 `lark-cli` 是否安装与最新版本，并在设置页提供一键安装与更新能力（安装过程独立执行，不阻塞变更检测队列）。
- **Device Flow 浏览器免密授权引导**：新增设备流认证接口（发起与完成），未登录时点击即可自动拉起系统默认浏览器进入飞书授权页，用户授权后自动完成状态刷新，无需手动打开终端输入命令。
- **安全外部链接跳转**：Electron 新增 `desktop:open-external` IPC 通信（带 http/https 协议白名单），安全调起外部浏览器。
- **AuthSettingsCard 引导式体验**：未安装时展示一键安装按钮与环境状态（缺失 Node 时引导下载），未登录时清晰展示认证码与授权链接，提供取消与重试机制。

---

## [0.3.4] - 2026-08-24

### 概要
v0.3.4：发布链路跨平台补全——GitHub Actions 新增 Windows x64 构建，Release 产物覆盖 macOS（arm64/x64）+ Windows（x64）三平台。

### Added（ci）

- **Windows x64 官方构建**：Release 工作流新增 `build-win` 任务（windows-latest / NSIS），产出 `FeishuSync-Setup-<版本>-x64.exe` 安装包与 `latest.yml` 更新馈送，Windows 端接入 electron-updater 自动更新链路。
- **既有 Release 补传能力**：`workflow_dispatch` 手动触发支持指定 `tag`，向已发布版本补传缺失产物（不新建 release）。

### Fixed（ci）

- **发布资产上传竞态**：多矩阵任务并发上传同名资产（如 `latest-mac.yml`）时 `--clobber` 先删后传存在竞态窗口，实测曾导致 422 与资产短暂丢失；改为「存在即跳过 + 并发兜底重查」，彻底消除覆盖与丢失风险。

---

## [0.3.3] - 2026-08-24

### 概要
v0.3.3：自定义归档增强——全量重建自动纳管 `_custom` 归档子目录、未归属文档最长前缀路径回填绑定与飞书结构树归档隔离。

### Added / Improved（feat）

- **全量重建自动纳管自定义归档目录**：`IndexScanner` 扫描知识库本地文件时，自动识别 `_custom/` 下包含 Markdown 的一级子目录并注册为自定义归档文件夹，无需手动逐个创建。
- **最长路径前缀批量回填绑定**：`LocalMapStore` 新增 `backfillCustomFolders`，对未关联归档 ID 的已有本地文档，按相对路径最长前缀精准回填 `custom_folder_id`。
- **飞书结构树归档文档视图隔离**：`MappingService` 飞书结构树投影自动过滤已关联归档的文档记录，确保归档文档只在对应的自定义归档分区展示，避免双重展示。

---

## [0.3.2] - 2026-08-24

### 概要
v0.3.2：快捷添加双模式支持与一键跳转定位、书签单组独立过滤与一级视图收敛、设置页归档管理子页与单篇移出归档能力、三栏工作台比例联动与预览渲染优化。

### Added（feat）

- **快捷添加双模式与跳转定位**：快捷添加弹窗支持「零散云文档」（单篇归档）与「同步根目录」双模式；录入成功或检测到文档已存在时，提供一键「在文档树中定位」跳转，并自动触发树展开与高亮选中。
- **书签单组过滤与视图收敛**：节点树根目录书签栏支持单组独立过滤与快速收敛至对应根目录或归档视图；接入外部 `focusRequest` 实现平滑滚动与闪烁定位。
- **归档管理子页与文档移出**：设置页新增「自定义归档管理」子页，支持查看归档详情、文档列表、修改名称与颜色；后端新增单篇文档从归档移出接口（`DELETE /api/custom-folders/:id/documents/:token`）。
- **开发与调试支持**：支持 `FEISHU_SYNC_DEV_TOKEN` 与环境变量端口注入，开发模式支持动态代理鉴权与本地 CORS 放行。

### Changed / Improved

- **工作台布局与空间优化**：Dashboard 右侧详情栏默认收起，展开时智能等比压缩左栏宽度（保底 220px），最大化保障主预览区域阅读体验。
- **Markdown 渲染增强**：预览过滤内部 HTML 注释与 `<callout>` 等同步标记标签；优化单破折号表格语法容错与特殊符号反斜杠转义。

---

## [0.3.1] - 2026-08-24

### 概要
v0.3.1：节点树新增根目录锚点条——分组头不再被展开内容挤掉。

### Added（feat）

- **根目录锚点条**：搜索栏下方新增常驻书签栏，按 watchedRoot 分组 + 未分类 + 自定义归档列出锚点（图标 + 名称 + 节点数）；树滚动时书签栏固定可见，点击书签展开已收起的分组并平滑滚动到对应分组头；已收起分组的书签以虚线边框区分。

---

## [0.3.0] - 2026-08-24

### 概要
v0.3.0：总览/同步/设置三大主区布局系统性重构，新增文档内容预览（MD/CSV/图片）；移除 claude-cli 与 opencode 本地无头整理通道（收敛为 direct 单通道）。

### Added（feat）

- **总览区三栏工作台**：主内容区全宽化，左节点树 + 中文档预览（主区域）+ 右详情侧栏；左栏可拖拽调宽（240–560px，双击复位，宽度持久化），右栏可点击收起为竖条。
- **文档预览面板**：点击节点即以 Markdown / CSV 双页签预览本地内容——自研零依赖 MD 渲染器（标题/代码块/GFM 表格含列对齐与转义竖线/嵌套列表/引用/**图片**：`GET /api/mapping/media` 鉴权读取 kbRoot 内图片，blob 渲染，含 `<synced-source>`/`<whiteboard>` 等同步产物标签适配）；CSV 表格支持多子表切换、粘性表头、行号、200 行截断；MD 支持渲染/源码切换；面板含「在文件夹中打开」按钮。
- **键盘导航**：↑/↓ 在节点树可见行中切换选中并联动预览（输入框内不劫持，隐藏主区不响应）。
- **同步区两栏布局**：左变更列表 + 右同步操作侧栏（340px，xl 起 sticky）；「批量同步」接入真实确认+原子写入流程（原为无意义 toast）；「批量跳过」改名「清空选择」。
- **主区常驻挂载**：总览/同步/设置切换仅隐藏不卸载，同步进度、结果报告、勾选项、树选中态在往返切换后原样保留。
- **同步根目录配置改为子页侧边栏模式**：左根目录列表（状态点+名称，动态增删并立即选中）+ 右选中项编辑器，替代卡片平铺。

### Removed（refactor）

- **claude-cli 与 opencode 本地无头整理通道整体移除**：含两个 CLI 通道模块与发现服务、`/api/claude/*`、`/api/opencode/*` 路由、设置页通道切换/安装卡片。文档整理收敛为 direct（OpenAI 兼容端点）单通道；旧配置 `primaryChannel` 读取时自动归一为 `'direct'`，整理失败仍由确定性重建结果兜底。

### Fixed（fix）

- 树搜索框与过滤器此前只自动展开祖先、不过滤渲染；现按「匹配节点 + 祖先链」正确过滤并显示匹配数。
- `ChannelTestRequest.llm` 类型补 `timeoutMs`（后端本就消费该字段）。

---

## [0.2.9] - 2026-08-24

### 概要
v0.2.9：修复打包应用内嵌 server 强占 3001 端口导致启动报错（EADDRINUSE）的 P0 bug。

### Fixed（fix）

- **内嵌 server 端口回退错误**：`startServer` 用 `options.port || DEFAULT_PORT`，Electron 传入的 `port: 0`（系统自动分配）被 `||` 当作 falsy 回退到 3001——打包应用始终强占 3001，与本机其他服务（开发服务器等）冲突时内嵌 server 启动失败、应用报错。改为 `??` 仅在未传端口时回退，Electron 模式恢复随机端口。

---

## [0.2.8] - 2026-08-24

### 概要
v0.2.8：总览区布局重构——三栏全宽工作台 + 文档内容预览（MD/CSV），并修复树搜索过滤失效。

### Added（feat）

- **总览区三栏布局**：主内容区取消 max-w 居中限制（消除宽屏空白），改为左节点树（300–320px）+ 中文档预览（主区域）+ 右详情侧栏（详情/最近变更/孤儿提醒），三栏等高独立滚动。
- **文档预览面板**：点击节点即以 Markdown / CSV 双页签预览本地内容；MD 支持渲染/源码切换，sheet 多子表切换，含骨架屏与分级空态；新增 `GET /api/mapping/content/:objToken`（knowledgeBaseRoot 内安全只读，512KB 截断）。
- **预览面板「在文件夹中打开」按钮** 与 **↑/↓ 键盘切换节点**（联动预览并滚入可视区）。
- 视觉与交互动效：树选中态强化、导航/页签下划线 scaleX 过渡、切换淡入。

### Fixed（fix）

- 树搜索框与过滤器此前只自动展开祖先、不过滤渲染；现按「匹配节点 + 祖先链」正确过滤并显示匹配数。
- `ChannelTestRequest.llm` 类型补 `timeoutMs`；根 tsconfig 排除前端测试文件。

---

## [0.2.7] - 2026-08-19

### 概要
v0.2.7：优化退出协调机制与自定义文档同步稳定性，提升打包与运行可靠性。

### Added（feat）

- **退出协调器（Quit Coordinator）优化**：增强主进程退出与后台轮询协调，提升退出与清理稳定性。
- **自定义归档与同步强化**：进一步健全自定义文件夹文档的变更检测与同步写回链路。

---

## [0.2.6] - 2026-08-12

### 概要
v0.2.6：自定义归档文档纳入同步状态跟踪（云端变更可检测、可同步更新本地）。

### Added（feat）

- **归档文档同步状态跟踪**：快捷添加的自定义归档文档（_custom/）不再只是添加时快照——云端内容变更可通过检测识别（detectCustomFolderChanges，接入检测与轮询）、出现在变更列表（diff 并入 modified）、并可在同步区勾选同步更新本地文件（写回 _custom/，保留归档归属）。
- **纯云文档链接归档修复**：非知识库 /docx/ 链接的 131005 回退在真实 lark-cli 子进程链路可达（错误 code 从 stderr JSON 提取透传），零散文档归档主路径打通。

### Fixed（fix）

- 多 watchedRoot 下归档文档在变更列表/计数中重复 N 倍（前端按 objToken 去重）。

---

## [0.2.5] - 2026-08-12

### 概要
v0.2.5：快捷添加飞书云链接 + 自定义文件夹归档；树层级视觉修正。

### Added（feat）

- **快捷添加云文档**：纵览页左侧树顶部新增「快捷添加云文档」按钮，粘贴飞书链接（知识库内或任意零散 docx）即可添加；支持非知识库纯云文档（131005 回退解析）。
- **自定义文件夹归档**：新建/改名/删除自定义文件夹，将零散云文档归档到指定文件夹（本地落盘 _custom/<文件夹>/，含图片附件）；树底部「自定义归档」分组展示归档文档，可收起/展开，点击联动详情卡；孤儿扫描与对账逻辑已排除归档文件。
- **树层级视觉**：顶层（watchedRoot 分组）文字/图标大于其他层级，深层节点不再与顶层同尺寸；watchedRoot 分组支持点击收起。

### Fixed（fix）

- 归档写入安全链：媒体下载参数顺序、同标题冲突不覆盖、DB 失败快照回滚、非 wiki 回退 host 白名单与 131005 限定、结构树成员拒绝归档、并发归档串行化、对账入口透传归档路径、错误分类修正。

---

## [0.2.4] - 2026-08-12

### 概要
v0.2.4：飞书视图根目录（watchedRoot 分组）支持收起。

### Added（feat）

- **根目录收起**：飞书视图顶层按 watchedRoot 分组的标题行可点击展开/收起（含箭头指示、数量徽标、键盘可达），未分类分组同样支持；默认保持展开。

---

## [0.2.3] - 2026-08-12

### 概要
v0.2.3：修复页面版本信息显示停留在 0.2.0 的问题（硬编码版本号改为构建时注入）。

### Fixed（fix）

- **版本号动态化**：顶部栏与「关于与更新」卡片不再硬编码 v0.2.0，改为 vite 构建时注入 package.json version（桌面端优先显示 Electron 真实版本 app.getVersion），版本信息与实际安装包一致。

---

## [0.2.2] - 2026-08-12

### 概要
v0.2.2：修复切换主区后同步进度丢失、飞书侧待处理面板默认收起。

### Fixed（fix）

- **同步进度跨主区保留**：同步状态（syncing/结果/总数）从 SyncView 局部 state 提升为全局 SyncProvider（Context），切换主区不再丢失，后台同步执行期间切回进度卡照常显示，同步结果列表也保留。
- **飞书侧待处理面板默认收起**：改为默认收起、点击标题行展开/收起（含数量徽标与键盘可达性），减少主界面干扰。

---

## [0.2.1] - 2026-08-12

### 概要
v0.2.1：修复总览区飞书/本地树视图布局显示面积过小、内容显示不全的问题。

### Fixed（fix）

- **树视图布局**：总览区左侧树列 280px 加宽至 340px，总览主区放宽至 1440px（同步/设置区保持 1280px 不受影响）。
- **树行内容完整展示**：飞书/本地树缩进 10px/级 收紧至 8px/级（上限 48→40px），把空间让给标题；飞书树标题增加悬停显示全名（title），深层节点不再无提示截断。
- **lark-cli 认证**：修复 user 身份 refresh token 过期导致认证身份回退为 bot 的问题（需重新执行 `lark-cli auth login` 授权，非代码改动）。

---

## [0.2.0] - 2026-06-18

### 概要
v0.2.0：增改删三态识别 + 节点树可视化 + LLM 双通道（bigmodel）+ 3 主区中国风精简 UI + B1-B8 清偿。

### Added（feat）

- **变更检测三态识别**：区分 `added` / `modified` / `deleted` 三态，闭环 B1 / B7 / B8，支撑真实增量同步与孤儿文件识别。
- **节点树视图**：左侧节点树（含同级拖拽 reorder、业务标记独立标签），对接 mapping/tree 与 mapping/reorder API。
- **DiffReport API**：新增 `/api/mapping/diff` 端点，输出云端-本地差异结构化报告。
- **`_index.json` 快照**：索引扫描产出快照，加速 mapping/index 视图与一致性校验。
- **sheet 子表映射**：飞书电子表格子表维度的映射存储与同步路径。
- **软删除回收站**：删除项进入回收站（trash）表，可恢复；新增 `/api/trash` 端点。
- **LLM 双通道**：
  - `bigmodel`（GLM-5.2 / GLM-4-Flash，OpenAI 兼容协议）
  - `claude-cli`（主通道）+ `direct` 降级通道
  - 两通道共用一份配置（apiKey / baseURL / model），新增 `/api/llm/test-channel` 端点（响应不含 apiKey 字段）。
- **3 主区中国风精简 UI**：壹同步 / 贰浏览 / 叁设置三主区 IA，印章风格 logo 与水墨基调。
- **ErrorBoundary + Toast**：全局错误边界与统一 Toast 反馈，覆盖 loading / success / warning / error 四态。
- **CSV 表格重构**：五类块（标题/段落/列表/表格/CSV）的渲染统一与重构。
- **索引重建端点**：`POST /api/index/rebuild` 调 `IndexScanner.scanKnowledgeBase` 重建 documents 并刷新 `_index.json`（P5 新增）。

### Changed（refactor）

- 服务端引入 `content-backend` 抽象层与多渠道支持，统一 LLM 调用入口与配置迁移。
- 服务端入口选项重构：`corsDevMode` 显式独立（P5），从单一 `desktopMode` 多义信号中分离。

### Fixed（fix）

- **B4**：前端检测链路接入 config，配置变更实时生效。
- **B5**：`IndexScanner` 三格式头兼容（obj_token / parent_node_token / 双 token 头）。
- **B6**：LLM 失败时使用 `reconstructed` 兜底，避免阻塞同步流程。
- **CORS dev 模式**：standalone 入口 `corsDevMode=true` 放行 vite 5173 preflight；生产 Electron 保持严格白名单（`app://feishu-sync.local`）。
- **P0-bug-2 / 索引重建**：rebuild 端点上线后，DB 中 `empty_title` 由 16 → 0，全部 documents `status=synced`。
- **P1-bug-1 / AppUpdateCard dev 崩溃**：新增 `isDesktopUpdateAvailable()` 函数式守卫，覆盖 5 处 `window.desktop.update.*` 访问点；dev:all 模式渲染占位卡片而非触发 ErrorBoundary。

### Known Limitations / Deferred

- **KB 命名规范（NNN- 前缀）**：Q5 推翻了"强制 NNN- 前缀"的前提（与既有约定冲突），将下轮迭代重新定义。
- **同步块下钻**：Q3 已确认飞书当前 API 无同步块下钻语义，不做处理。
- **claude-cli 通道连通测试**：冷启动较慢（进程启动开销），首次 test-channel 可能超时，建议预热或调高超时上限。
- **P2-bug-1**：`top_level_dirs` 仅识别含 `obj_token` 头的 2 个顶层目录（非完整 4 类），为 KB 命名规范未完成的下游表现，非应用 bug。

### Tests

- 服务端单元测试：96 → 105（新增 CORS 中间件 5 用例 + rebuild 路由 4 用例）。
- tsc / vite build / vitest 全部 PASS。
- P5 端到端 + 重测全部 PASS（CORS preflight / rebuild empty_title 16→0 / AppUpdateCard 浏览器实测）。

### 审核记录

- 谛听（diting）P5-fix 审核：CONDITIONAL_PASS，无 Critical / Major，5 项 Minor 可后续处理。
- I1 红线（`lark-cli-client.ts` 零修改）自始至终保持。

---

## [0.1.0] - 初始版本

- 项目骨架（Electron + Vite + React + Hono + better-sqlite3）。
- 飞书文档拉取与本地镜像基础能力。
- 单一 LLM 通道、基础配置与同步流程。
