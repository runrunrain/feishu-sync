# Rust 本机 MCP 与桌面部署

## 选择入口

| 入口 | 工具 | 依赖 |
| --- | --- | --- |
| 已安装的桌面应用 | 原有 20 个只读工具，地址保持 `http://127.0.0.1:47392/mcp` | Rust 监听，按需使用随包 Electron，无需另装 Node |
| 单独运行 `feishu-kb-mcp` | 默认 4 个 `published_*` 工具，显式指定原始库清单后再提供 10 个 `raw_*` 工具 | 单个 Rust 可执行文件，支持 stdio 或本机 HTTP，无 Node、Electron 和 SQLite 依赖 |
| 现有 LAN 网关与 Node stdio | 原有工具和认证方式 | 沿用 TypeScript 服务 |
| WSL、Codex 等本机桥接 | 桌面本机 HTTP 的工具 | 继续复用 47392 端口和已有凭据 |

只想继续使用桌面应用时无需改动客户端。安装包把 `feishu-kb-mcp` 和 `feishu-kb-scan` 放在资源目录的 `native/` 下。macOS 位于 `Feishu Sync.app/Contents/Resources/`，Windows 位于安装目录的 `resources/`，文件名带 `.exe`。

## 本机连接中断排查

桥接遇到连接拒绝、连接重置或套接字断开时，会在原 stdio 连接内重新握手。首次握手和只读请求（`ping`、`tools/list`、`tools/call`）最多退避重试 9 次，累计等待约 17.25 秒，不含请求耗时。并发请求共享握手。已有会话返回 HTTP 404 时只刷新一次。HTTP 401、403 不自动重试，请核对应用生成的客户端配置并重新连接。

桌面后端会把它启动的监听进程的退出时间、PID、退出码和信号写入 `<dataRoot>/diagnostics/local-mcp.jsonl`。文件达到 256 KiB 后下次写入会重新开始。桌面后端已退出时，独立运行的进程不会留下这条记录。

| 托管 Rust 退出码 | 原因 |
| --- | --- |
| 40 | 标准库输出路径变更 |
| 41 | 无法确认桌面实例在线，或实例标识不匹配 |
| 42 | 桌面在线检查连续三次超时 |
| 43 | 收到中断信号 |

以上退出由桌面服务按当前配置重新检测，不计入连续崩溃次数。独立启动的命令行程序保留原退出码。

### 监听进程恢复

- 桌面后端运行期间，托管 Rust 意外退出后分别等待 1、3、10 秒重启。连续健康 60 秒后清零计数。第四次异常退出或无法创建原生进程时，启用兼容网关。退出日志的 `wait` 以毫秒计，`next` 表示计划启动的引擎。
- 兼容网关接管后每隔 60 秒启动一次临时 Rust 进程。它使用独立随机摘要，在系统分配的回环端口向自身发送 HEAD，验证响应码和摘要后以内部探测码 44 退出。探测失败保留网关，成功后只停止当前桌面后端自己启动的网关，在原端口启动 Rust。日志分别记录 `probe_failed`、`probe_passed` 与 `restore_native`。
- 切换时 HTTP 会话会失效。随包 stdio 桥接自动重新握手，直连 HTTP 的客户端需要自行恢复会话。桌面后端退出后没有守护进程，继续独立运行的监听进程不享受上述自动重启。重新打开桌面应用不会主动终止已存在的外部监听进程。

### 请求隔离

Tokio 使用两个调度线程。原生查询沿用独立阻塞任务，兼容进程的大响应解析与工具结果编码也在阻塞线程执行，最多同时编码两份结果。单次查询发生可捕获的 Rust panic 时，清空当前进程的索引和工作簿缓存，返回 `kb_query_failed`。会话锁等待超过 10 秒或调用槽位已满时返回 `kb_busy`。查询调度超过 30 秒返回 `kb_timeout`，已经开始的同步任务会持有原生查询锁直到结束，避免重复分配大型工作簿。

## 独立 stdio

独立包位于 `dist-desktop/standalone/feishu-kb-mcp-<平台>-<架构>.zip`，同目录的 `.sha256` 文件可用于校验。解压后运行 `./feishu-kb-mcp --help`（Windows 使用 `.\feishu-kb-mcp.exe --help`），并把下例的 `command` 改为解压后程序的绝对路径。也可直接使用桌面安装包内的同一程序。

在 MCP 客户端配置以下入口，将示例路径替换为实际绝对路径。仅访问已发布标准库时，移除 `--raw-catalog` 和它的路径。删除 `--index` 就只使用内存索引。

```json
{
  "mcpServers": {
    "feishu-published": {
      "command": "/Applications/Feishu Sync.app/Contents/Resources/native/feishu-kb-mcp",
      "args": [
        "--data-root", "/Users/example/.feishu-sync",
        "--kb-root", "/Users/example/.feishu-sync/standard-kb",
        "--raw-catalog", "/Users/example/.feishu-sync/mcp/raw-catalog.json",
        "--index"
      ]
    }
  }
}
```

数据根用于执行独立运行策略。标准库根应直接包含 `CURRENT.json`。原始库尚未建立标准库时也可以单独查询，原始库清单由应用生成。stdio 不监听网络，不需要客户端令牌。启动参数和可执行文件都由受信任的本机用户控制，工具请求不能修改它们。

如需纯 Rust HTTP，向相同命令增加 `--http --port <空闲端口>`。仅绑定 `127.0.0.1`，路径为 `/mcp`，应避开应用保留端口。启动环境的 `KB_LAN_TOKEN_SHA256` 必须是独立随机 Bearer 令牌的 SHA-256 小写十六进制摘要。令牌由 `fskb_` 加 32 个随机字节的无填充 base64url 编码组成。客户端使用原令牌。勿把令牌写入项目、参数或日志。该模式沿用本机端点鉴权和配置检查，不能用于开放局域网访问。

### 四个标准库工具

| 工具 | 必填参数 | 行为 |
| --- | --- | --- |
| `published_list` | 无 | 列出通过校验的文档 |
| `published_search` | `query` | 对标题、路径和正文做规范化检索，空白分词，全部命中，按清单顺序返回 |
| `published_grep` | `pattern` | 逐行匹配规范化字面量，返回正文行号 |
| `published_read` | `path` | 按清单相对路径读取正文 |

每次查询重新检查发布指针、清单、文件路径和 SHA-256。Markdown 上限 16 MiB。包含工作簿时，按发布顺序把工作簿和去重后的外部附件计入摘要，附件总量上限 256 MiB，元数据文件上限 8 MiB。缺损、越界或摘要不符会跳过或报错，查看 `skipped` 和 `complete` 判断覆盖范围。正文每行最多展示 1000 个字符，超长行标记 `truncated`。

分页参数为 `offset` 和 `limit`，默认 20，上限 100。翻页时带回 `releaseId` 和上页的 `nextOffset`，版本变化后收到 `release_changed`，应从头重读。要使用原有语义排序、历史版本、知识对象、证据或批准状态，请选择桌面版的完整工具集。发布本身不代表业务批准。

### 十个原始库工具

| 工具 | 读取范围 |
| --- | --- |
| `raw_list`、`raw_search`、`raw_read` | 当前清单内的源文档和登记的 CSV，保留片段回退、权限占位提示、虚拟行号和物理文件分段 |
| `raw_links` | 清单内的出边和入边，缺少引用索引时明确报错 |
| `raw_list_sheets`、`raw_search_sheet`、`raw_read_sheet` | 源文档头登记的同目录同名 XLSX，支持共享字符串、富文本、合并区域、缓存公式、链接、常见数字与日期格式 |
| `raw_list_images`、`raw_search_images`、`raw_read_image` | 正文实际引用的本地图片及工作表关联图片，只复用已有识图缓存。原图上限 4 MiB，仅查元数据时最多读取 20 MiB |

仅按 `objToken` 或清单内的完整相对路径定位文档，目录过滤按路径段匹配。原始库清单上限 16 MiB，Markdown 与 CSV 单文件上限 8 MiB。读取前重新做路径和文件类型检查，Rust 对路径内符号链接采用拒绝策略。翻页带回 `contentHash` 或 `catalogHash`，收到 `raw_changed` 时重新查询。权限受限占位内容会标记 `usableAsEvidence=false`，不能作为原文证据。

工作簿文件上限 64 MiB、ZIP 条目最多 10,000 个、解压总量上限 256 MiB。原生解析器以流式方式读取 XML，保留稀疏单元格，不落地解压，不请求外链，不重算公式。工作表搜索至多检查 250,000 个单元格并收集 5,000 个命中，范围限于前 50,000 行和 1,024 列。单次区域读取上限 50,000 个单元格。注意 `complete`、`partialReason` 和 `nextOffset`。

特殊数字格式、共享公式等超出原生支持范围时，独立模式返回 `raw_workbook_unreadable` 和 `unsupported_format`。桌面版按需调用兼容阅读器。路径、权限、摘要和 ZIP 容量检查失败不会通过该途径放宽权限。

## 桌面生命周期与降级

- Rust 负责本机 HTTP 握手、鉴权、会话、发现、请求限制和在线策略。所有工具均只读。工具清单从 TypeScript 契约生成，启动和发现不启动兼容进程。
- 原始库工具默认由 Rust 执行。完整标准库工具、`search_all_knowledge` 和特殊工作簿由 `kb-tool-worker.cjs` 执行。工作进程以 Electron Node 模式运行，通过私有管道收发请求与会话状态，不接收凭据摘要，不开放端口。其工具清单必须与 Rust 内置清单一致。
- 会话状态留在 Rust 内，同一会话的调用按序执行。原生查询与兼容进程各自串行，合计最多 33 个并发或排队调用。空闲约 30–35 秒后释放工作进程和原生热缓存。再次调用时按需恢复。
- `allowStandaloneKbMcp` 关闭时，两种传输都要求桌面在线。明确离线即退出，瞬时超时连续三次才退出。HTTP 还监视标准库根的切换。独立运行的桌面监听进程需要原安装目录才能再次启动兼容进程。
- 若旧服务仍占用端口，桌面先复用。要立即切换版本，可关闭独立运行，退出托盘，重新打开后再按需恢复。用 `curl -sI http://127.0.0.1:47392/mcp | grep -i '^x-feishu-kb-engine:'` 只查看引擎标记。
- 原生资源缺失、架构不符或启动失败时，桌面回退原 CJS 网关。开发环境可把 `FEISHU_KB_MCP_BIN` 设为可信绝对路径，设为空字符串可强制原网关。独立的标准库扫描器仍由 `FEISHU_KB_SCAN_BIN` 显式启用。

## 索引与数据边界

桌面默认增加 `--index`。纯 Rust 入口须显式传入该选项，才会写入 `<dataRoot>/kb-search-index.bin`。它最多 32 MiB、50,000 个条目，只持久化内容摘要、规范化文本的三字节片段位图和格式校验信息。该文件可能透露特征，仍按私有数据处理。Unix 临时文件权限为 0600，同目录原子替换。缓存损坏、只读或写入失败均不阻断查询。可在服务停止后删除，后续查询会逐步重建。

每次先核验当前清单、路径和源内容，索引只帮助排除确定无关的文档，可能匹配的文档仍要精确核对。规范化正文仅在内存中保留，最多 16 MiB。另缓存最近一份工作簿，复用前重新核验路径、标记和文件摘要。服务不改动 SQLite、知识库正文、附件、发布指针或同步状态。

## 构建与验证

桌面打包需要稳定版 Rust、Cargo、目标平台链接器和两包 npm 依赖。首次构建需要可访问 crates.io 或可用的本地缓存。普通前后端开发仍可使用 Node 网关。

```bash
export PATH="$HOME/.cargo/bin:$PATH"
export FEISHU_SYNC_HOME="$(mktemp -d)"
npm run kb:rust:typecheck  # 检查集成测试和基准脚本
npm run kb:mcp:build
npm run kb:mcp:dist  # 仅为当前平台构建独立 ZIP，无需打包 Electron
npm run kb:mcp:test
npm run kb:mcp:bench
npm run kb:rust:test
# 在 Apple Silicon 上交叉构建 Intel 包之前
rustup target add x86_64-apple-darwin
AMAGI_PI_USE_BUNDLED=1 npm run desktop:dist:mac:arm64
```

变更工具说明或输入输出 schema 后，运行 `npm run kb:mcp:catalog` 更新 `native/kb-mcp/tools.json`。Cargo 单独构建使用检入的清单。npm 和桌面打包会先核对清单，再使用锁文件编译。打包后验证目标架构、SQLite 模块及 macOS 签名。同平台同架构还会从资源目录执行 MCP 和扫描器，并对照包内兼容进程核验合成查询。基准和平台验证记录见 [迁移计划](design/rust-retrieval.md)。

桌面打包也会从已校验的资源目录生成对应架构的独立 ZIP，保留可执行文件签名。独立 ZIP 使用单独的输出目录，不进入桌面更新源。
