# 故障排查

面向用户与运维的 FAQ。条目按「症状 → 原因 → 处置」组织；构建链路的深入排障见 [build-operations.md](build-operations.md)，局域网共享的完整排查表见 [kb-lan-mcp.md](kb-lan-mcp.md#常见问题)，Agent 工作台的验证边界见 [agent-knowledge.md](agent-knowledge.md#故障与验证范围)。

## 安装与启动

| 症状 | 原因 | 处置 |
|---|---|---|
| 安装依赖或启动脚本报 Node 版本错误 | 运行环境要求 Node `^22.19.0 \|\| ^24.0.0`（package.json `engines`） | 安装 Node 22.19+ 或 24 LTS 后重试；不要用 Node 18 |
| `npm run dev:all` 时 server 报 `EADDRINUSE 127.0.0.1:3001` | standalone server 固定监听 3001，本机其他服务占用 | **同时**设置 `FEISHU_SYNC_PORT`（server 监听）与 `BACKEND_PORT`（vite 代理目标，缺省也是 3001，`vite.config.ts`）为同一端口；只改 server 侧代理仍指向 3001。打包应用的 server 运行在 utilityProcess 子进程、端口 0 自动分配（`electron/server-process.ts`），不受此影响 |
| 浏览器（dev:all）调 API 全部 401 | standalone 也启用鉴权，desktop token 每次随机（控制台只提示配置环境变量，不打印令牌） | 服务端与 vite 两侧设置同一 `FEISHU_SYNC_DEV_TOKEN`（vite 代理自动注入该令牌，`vite.config.ts`） |
| 提示找不到 lark-cli | lark-cli 未安装或不在 PATH | 在「设置 → 飞书认证」中重新检测，确认缺失后再安装。版本、安装状态和账号来自同一次检测，npm 最新版本查询失败不影响认证 |
| 安装或更新失败（`npm_failed`） | npm 进程异常退出或超时 | 查看失败框中的退出码、信号、重试原因和日志。若 npm 没有输出，在终端运行 `npm config get cache`，到返回目录的 `_logs` 下按时间检查日志。账号已就绪时无需为此重新认证 |

## 飞书授权与同步

| 症状 | 原因 | 处置 |
|---|---|---|
| 授权状态显示未就绪 | lark-cli 未登录或 user 认证态失效 | 在设置页走设备授权引导；应用启动时会做 version + auth + scopes 三段校验（`LarkCliClient.checkAuthReady`） |
| 重新认证后提示权限不足 | 旧配置缺项、浏览器漏选或应用未获批准 | 更新后首次加载会补齐 9 项同步权限。用原账号重新认证并核对勾选项，授权页没有的权限请管理员检查。换账号时使用「切换飞书账号」 |
| 同步已就绪但附加权限未获得 | 历史权限被拒绝或授权页未授予某些权限 | 查看提示中的具体权限。截图等可选功能可能不可用，基础同步仍可使用。显式申请写回时会额外核验写权限 |
| 从 Git 恢复后，改名目录下的子文档散落在飞书视图中 | 文件头缺少父节点，旧目录名与云端名称不一致 | 确认监听根与本地目录对应，联网执行全量「重建索引」。仅恢复能核对文档和 Wiki 身份的本地映射，保留原文件路径。未下载的文档通过「立即检测」发现。 |
| 管理员已开放文档，正文没有修改 | 可见范围变化不一定更新文档时间 | 在对应监听根点「立即检测」。能从该根逐级列出且核验可访问的文档，尚无本地正文时进入「新增」，无需重建索引。若刚做过检测，请间隔 60 秒再试。仍未出现时，检查当前账号能否从监听根逐级打开父目录，以及文档是否在同步屏蔽名单中。 |
| 报 `missing_scope`（如幻灯片截图、写回飞书） | 当前授权缺少对应 scope | 按应用内增量授权提示补授权；例如写回需要 `docx:document:write_only`（`feishuWrite` 默认关闭） |
| 多维表格导出报 `unsafe output path` | 旧版本向 CLI 传入了绝对输出路径 | 使用修复版后重新检测并同步失败项。新版为每页设置独立的临时工作目录，向 CLI 传相对路径，无需手动创建 `/tmp` |
| 上传的 PPTX 显示 `unsupported_type` 或缺少下载权限 | 旧版本将上传文件归为未知类型，或当前账号尚未获得文件下载权限 | 使用修复版后点「立即检测」。若提示缺少 `drive:file:download`，到「设置 → 飞书认证 → 授权云空间文件下载」确认授权。若仍报无权限，请文档所有者检查账号的访问与下载权限 |
| 能打开 PPTX，却显示「等待授权」 | 旧版可能把下载或导出受限当成了节点不可访问 | 点击「飞书侧待处理 → 处理后重新检测」，勾选文件同步。工具优先取原件，失败后尝试当前账号可读取的源文件或完整 PDF 预览。若预览正在生成，请稍后重试。若只有封面或分片，需请所有者确认下载、导出及预览策略 |
| 旧版只有幻灯片 Markdown，云端未修改 | 早期版本未生成 PPTX | 点击「立即检测」，进入「PPTX 待升级」或「PPTX 升级与修复」勾选后同步。在线幻灯片无法导出时，可在设置中开启「幻灯片整页截图」，再到「飞书认证」授权。截图重建限 60 页，每页不超过 10 MiB，缺页不提交 |
| 看到「打开重建的 PowerPoint」和逐页文字，点击却无响应 | v0.4.43 的总览只显示 Markdown，桌面端会拦截指向本地 PPTX 的相对链接 | 点击文件夹图标，在正文同级的 `attachments` 目录里打开对应的 `presentation-<SHA256>.pptx`。升级到带 PPTX 预览的版本后，点「打开 PPTX」或「另存 PPTX」。已有完整附件无需重新同步 |
| PPTX 附件丢失，或想用原件替换重建版 | 本地正文与附件分开保存 | 在「PPTX 待修复」中选择缺件，或打开文档预览点击「重新获取 PPTX」。PDF 重建保留页序、整页图片和可提取文字，不恢复动画、母版或可编辑图形。PDF 上限 128 MiB、500 页，渲染图片合计上限 96 MiB |
| PPTX 解析失败或某页无文字 | 文件损坏、加密、超限，或该页只有图片 | 原件上限 256 MiB，读取的 XML 合计上限 64 MiB，最多 5000 页。检查源文件能否正常打开。图片页不做 OCR，可通过同步后的原件查看版式和图片 |
| 同步列表出现带 `reasonCode` 的 blocker（路径冲突、父链不完整、无权限等） | 引擎拒绝自动覆盖，保留人工裁决 | 按列表提示逐项处理；blocker 不会自行消失，也不会推进 `synced` 基线 |
| 文档停在 `local_edit_pending`，同步不覆盖 | 本地正文被受控编辑（编辑器或经批准的 `app_command source.*`）且尚未写回 | 先「写回飞书」或「放弃修改」（用备份恢复），状态清除后恢复常规同步 |
| 飞书请求间歇性失败后自愈 | 命中飞书限流（错误码 99991400） | 无需处理：客户端按 QPS 节流 + 指数退避自动恢复（`server/src/modules/lark-cli-client.ts`） |

## 标准库构建

构建失败不破坏已发布版本：staging 校验未通过、源变化阻断等情况一律保持旧 release 与 `CURRENT` 指针不动。

| 症状 | 原因 | 处置 |
|---|---|---|
| 构建启动报 `agent_not_ready`（503） | Agent 运行时未就绪（Node/pi 缺失或版本不符） | 见下节「Agent 工作台」就绪码；不要为运行时问题升级 Electron |
| 构建启动报 `build_runtime_unavailable`（503） | Pi 构建运行宿主未接线（pi-amagi 编排依赖 pi 基座） | 修复 pi 运行环境后重试；Claude Code 基座不能跑 pi-amagi 编排 |
| 构建启动报 `kb_build_running`（409） | 已有构建在跑（单构建串行不变量） | 等待或停止当前构建后再发起 |
| 应用重启后构建显示 interrupted | 上次进程退出时未终态，启动对账如实标记（`reconcileOnStartup`，以 `CURRENT` 指针为准补 DB） | 重新发起构建；已发布版本不受影响 |
| 构建中途报源变化被阻断 | 源在构建期间被同步更新，本轮按失败处理并保持旧发布 | 等同步稳定后重试；按变更更新会基于新源重算 |
| 构建结果与源不符 / 想核对过程 | — | 构建度量、检查点与恢复细节见 [build-operations.md](build-operations.md) |

## Agent 工作台

就绪码来自运行时探测（`server/src/agent/runtime-resolver.ts`；类型表 `server/src/types/agent-knowledge.ts` `ReadinessCode`）。正常结果缓存 5 分钟、失败缓存 30 秒；点「检查运行时与模型」可强制重检。

| 就绪码 / 症状 | 原因 | 处置 |
|---|---|---|
| `node_missing` / `node_too_old` | 未发现 Node ≥22.19，或版本过旧 | 安装 Node 22.19+/24；或在设置中指定 nodePath。Claude Code 桥同样需要 Node ≥22.19 |
| `pi_missing` / `pi_version_unsupported` / `pi_spawn_failed` | pi 未安装 / 版本不在 `>=1.4.0 <2.0.0` / 无法启动 | 应用内可自动安装自管副本（`RuntimeInstaller`），或在设置填写 piCliPath |
| `claude_missing` / `claude_spawn_failed` / `claude_protocol_unsupported` | Claude Code 未找到 / 版本缺安全参数或无法运行 / 提供商不是 Anthropic Messages 协议 | 安装或更新 Claude Code、填写 claudeCliPath；模型侧配置见 [claude-runtime.md](claude-runtime.md) |
| `model_unconfigured` / `model_auth_missing` | 未选模型或提供商缺 API Key | 在「服务提供商与模型」补齐；可用列表不保证实际请求成功，用连接测试验证 |
| 会话报 409 `agent_busy` | 进程池满：会话是立即语义，后台任务合计上限 `agent.maxConcurrentProcesses` | 等空闲或调大上限（1..6）；后台排队会自动放行 |
| 停止后界面状态与实际不符 | 「已请求停止」不等于完成 | 以最终状态、真实文件、审计与发布指针为准；会话历史真相在进程 JSONL，不截断回溯 |

## CLI（命令行）

退出码契约：0 成功、1 业务错误、2 用法错误、**3 应用未运行或不可达**、4 需要确认（`server/src/cli/cli-app.ts`、使用说明 [agent-knowledge.md](agent-knowledge.md#命令行访问)）。

| 症状 | 原因 | 处置 |
|---|---|---|
| 退出码 3（`app_not_running` / `app_not_reachable`） | 应用未启动、未开启命令行访问，或 `<dataRoot>/run/endpoint.json` 为陈旧残留 | 启动桌面应用（命令行访问默认开启）；仍失败时在设置中重新生成 shim 与端点 |
| 401 `cli_token_invalid` | 令牌被轮换或缺失 | CLI 令牌从 `endpoint.json` 自动发现；轮换后旧令牌立即失效，重启 CLI 让其重读端点 |
| destructive/remote_write 命令只打印预览 | 该级命令必须显式确认 | 加 `--yes`；确认值由服务端注入，模型与脚本不能代答 |
| `config.set` 报禁改 | `cli.*`、`kbLanMcp`、`llm` 密钥面、`agent.workspaces`、`feishuWrite` 不接受 CLI 通道修改 | 在应用设置（desktop 域）中修改这些项 |

## 局域网 MCP（知识库共享）

完整排查表（端口占用、防火墙、401/403/429/503、会话过期、`kb_busy`、中文截断等）见 [kb-lan-mcp.md](kb-lan-mcp.md#常见问题)。速查：

- **401**：Bearer 缺失/失效，重新复制最新令牌（轮换后无旧令牌宽限期）。
- **403**：来源 IP 不在允许网段，或请求带 Origin（浏览器直连被拒）。
- **429**：同 IP 认证失败过多（10 次/分钟触发），封禁约 5 分钟。
- **503 `kb_sessions_full`**：会话满（默认 16，可设 1–64），关闭空闲客户端。
- **`kb_busy`**：在途排队满（全局 4 / 会话 2 / 队列 32 / 等待 10s），按 `retryAfterMs` 重试。

## 原生模块 ABI（better-sqlite3）

better-sqlite3 是原生模块，`.node` 二进制的 ABI 必须与运行它的 Node/Electron ABI 一致，否则启动即崩。

| 症状 | 原因 | 处置 |
|---|---|---|
| 跑 vitest 报 `NODE_MODULE_VERSION` 不匹配 | node_modules 已被 `@electron/rebuild` 编译成 Electron ABI（桌面构建后常见） | `cd server && npm rebuild better-sqlite3` 切回系统 Node ABI；跑桌面构建前再让构建脚本重编译。验证用 `node scripts/verify-abi.cjs` |
| 测试 worker 静默退出、用例大量丢失 | better-sqlite3 旧版在 Node 24 上 worker teardown 时序缺陷 | 保持 better-sqlite3 ^12.11.1+（依赖已固定）；再遇先核对原生模块版本矩阵 |
| 打包应用启动即崩（ABI 相关） | 打包产物内 better-sqlite3 与 Electron ABI 不符 | 用桌面打包入口 `npm run desktop:dist:*`：`scripts/build-desktop-target.cjs` 在 `build:all` 之后单独执行 `@electron/rebuild`（server 与根两份 node_modules）。`build:all` 本身只做前端与 server 编译，不重编译原生模块 |

## 相关文档

- [security-model.md](security-model.md)：令牌域、批准流与审计文件（排障时核对权限问题）。
- [kb-retrieval.md](kb-retrieval.md)：检索与 MCP 的索引、限流机制。
- [architecture.md](architecture.md)：进程契约与启动链路。
