# MCP 桥接调用示例（Pi 子任务）

知识工具经 `mcp_call` 到达应用桥接（server 名固定 `feishu-kb-bridge`）。下方 JSON **就是 `mcp_call` 的参数对象**：不再包一层 `{"tool":"mcp_call","arguments":...}`，业务参数只嵌套一次在 `arguments`，身份由环境附带。按示例直接调用，不先查 schema；确需示例外字段或报错不明才调用只读 `kb_tool_schema`（同一工具一次会话只查一次，不靠失败调用猜字段）。

```json
{"server":"feishu-kb-bridge","tool":"kb_tool_schema","arguments":{"name":"kb_edit_doc"}}
```

`kb_write_doc` 对同一路径是整体替换：再次调用须一次提交该路径完整的对象、证据与覆盖数组；只改正文、追加证据、换 selector 或改覆盖去向用 `kb_edit_doc`。

## 读取

```json
{"server": "feishu-kb-bridge", "tool": "raw_read", "arguments": {"objToken": "<token>", "offset": 0, "limit": 300}}
```

```json
{"server": "feishu-kb-bridge", "tool": "raw_csv_cells", "arguments": {"objToken": "<token>", "resourceId": "<token>#csv:表.csv", "recordStart": 184, "recordEnd": 187}}
```

```json
{"server": "feishu-kb-bridge", "tool": "raw_csv_find", "arguments": {"objToken": "<token>", "resourceId": "<token>#csv:表.csv", "queries": ["建造大营", "补给概念"]}}
```

```json
{"server":"feishu-kb-bridge","tool":"draft_read","arguments":{"path":"规则/行动.md","lineStart":1,"lineEnd":1,"includeBaselineDiff":true}}
```

- `raw_read`：正文前 `<read_receipts>` 给出 `readReceiptId` 与资源本地行范围，证据必须引用实际回执。单页受行数与字节预算限制（缺省 800 行），续读只用页眉 `<raw_page next_offset>`（`end` 即末页），不自行累加；超硬上限的单行标 `<oversized_line>` 跳过且不登记回执。通读多段时一次回复内并行发出多个互不重叠 `offset`。
- 行前缀 `[O123/R45/C43]` 只用于定位：`O` 拼接输出行（供 `offset`）、`R` 资源内物理行（供 `text_span`）、`C` CSV 逻辑记录号（供 `csv_cells`，多行单元格共用同一 `C`）。证据行号直接抄 `R`/`C`，不把 `O` 写进 selector。连续全空 CSV 记录缩成 `<blank_csv_rows>`，逐字核查时加 `"includeBlankCsvRows":true`。
- `objToken` 只填原始文档 token；`<token>#csv:文件名.csv` 是附件资源 ID，只用于证据 `sourceRef.resourceId`，不传给 `raw_read.objToken`。`<blank_csv_resources>` 列出的附件无非空单元格。
- `draft_read`：`includeBaselineDiff:true` 在 `<baseline_diff>` 附相对已发布正式版（无则注明）的变更摘要（增删行数、增删标题、有界 `patch`）；`lineStart`/`lineEnd`（1 起始，含 `#` 标题行）只取绝对行区间，首行注明 `lines X-Y of 总行数`，不与 `offset`/`limit`/`metadataOnly` 同用。只要摘要不要全文用 `lineStart:1,lineEnd:1`，再按行窗口聚焦变更段与原 blocking 位置。`declarationClaimKey`/`declarationObjectKey` 自动开启声明读取，只取该断言或该对象及其证据。
- `kb_read_batch` 字段 `requests`/`kind`/`objToken`/`offset`/`limit`（不是 `resources`/`type`/`token`），受总行数（缺省 1200）与字节预算限制，超出部分用 `{"cursor":"<nextCursor>"}` 续页。搜索与清单：`raw_list`、`raw_search`、`raw_links`、`draft_list`、`draft_search`。

```json
{"server":"feishu-kb-bridge","tool":"kb_read_batch","arguments":{"requests":[{"kind":"raw","objToken":"<token>","offset":0,"limit":300},{"kind":"raw","objToken":"<token2>","offset":0,"limit":300}],"maxLines":1200}}
```

## 交接记录（子任务收尾）

```json
{"server": "feishu-kb-bridge", "tool": "build_handoff_submit", "arguments": {"summary": "行动规则完成：正文 1 篇、对象 2 个，证据齐备", "artifactRefs": ["combat/actions.md@3"], "sourceScope": ["<token>"], "openIssues": ["怒气公式与技能文档重复定义，待归属调整"], "nextInfo": ["需要技能树的共享对象分配结果"]}}
```

## 写正文与声明（仅写作身份）

只提交正文会被发布校验拒绝；对象、证据、覆盖声明随正文一起提交。

- `path`/`markdown`/`sources`/`summary` 必填；正文不含文件头与 `#` 总标题（server 生成）；`title`、`operationId` 可省略（显式填 `operationId` 则同 ID 必须同载荷）。
- 你负责 `familyKey`、`scopeText`、断言风险、证据定位与覆盖去向；`variantKey=default`、稳定 `scopeKey`、证据键、读取回执、覆盖项 ID 由服务端补齐，声明仍按冻结来源逐条校验。
- `lineStart`/`lineEnd` 是源资源本地 1 起始行号，须先实际读到；`headingPath` 指向本次 markdown 的标题。占位符替换为真实来源，不得虚构证据；对象迁移显式提交，不删除重建。

```json
{
  "server": "feishu-kb-bridge",
  "tool": "kb_write_doc",
  "arguments": {
      "path": "规则/行动.md",
      "markdown": "## 行动次数\n每回合可执行一次标准行动。",
      "sources": ["<objToken>"],
      "summary": "每回合的标准行动次数",
      "objects": [{
        "clientKey": "action-count", "type": "rule", "title": "行动次数",
        "familyKey": "action-count", "scopeText": "标准行动",
        "headingPath": ["行动次数"],
        "claims": [{"claimKey": "once-per-turn", "riskCategory": "high"}]
      }],
      "evidenceClaims": [{
        "objectKey": "action-count", "claimKey": "once-per-turn",
        "selector": {"kind": "text_span", "lineStart": 12, "lineEnd": 12}
      }],
      "coverageUpdates": [{
        "sourceId": "<objToken>",
        "category": "rule", "importance": "important", "disposition": "mapped",
        "targetKeys": ["action-count"]
      }]
  }
}
```

大 CSV 明细不复制进 `markdown` 或 JSON：正文放占位标记，`csvTableImports` 由服务端读冻结 CSV 生成表格并登记覆盖导入范围的真实回执；你只写表头含义、规则、例外与边界，不凭导入动作推断交叉匹配数量。下例记录范围与列坐标仅为结构示例。

```json
{"server":"feishu-kb-bridge","tool":"kb_write_doc","arguments":{"path":"角色/人物名录.md","markdown":"## 人物名录\n{{kb-csv-table:people}}","csvTableImports":[{"key":"people","sourceId":"<objToken>","csvName":"人物.csv","columns":[0,1],"headerRecord":1,"firstRecord":2}],"sources":["<objToken>"],"summary":"人物名录的字段与记录","objects":[{"clientKey":"people-list","type":"data_structure","title":"人物名录","familyKey":"people-list","scopeText":"人物名录记录","headingPath":["人物名录"],"claims":[{"claimKey":"listed-records"}]}],"evidenceClaims":[{"objectKey":"people-list","claimKey":"listed-records","sourceRef":{"sourceId":"<objToken>","resourceId":"<objToken>#csv:人物.csv"},"selector":{"kind":"csv_cells","recordStart":2,"recordEnd":3,"columns":["@A","@B"]}}],"coverageUpdates":[{"sourceId":"<objToken>","category":"data_structure","importance":"important","disposition":"mapped","targetKeys":["people-list"]}]}}
```

声明硬约束：

- `selector.kind` 取 `text_span`/`csv_cells`/`workbook_cells`/`media_region`；文本证据用 `lineStart`/`lineEnd`（不是 `startLine`/`endLine`）。单来源文本证据可省 `sourceRef`；多来源须填 `sourceRef.sourceId`；CSV/工作簿/图片须指明资源。
- CSV 证据不能用 `text_span`：`"sourceRef":{"sourceId":"<objToken>","resourceId":"<objToken>#csv:表.csv"}` + `"selector":{"kind":"csv_cells","recordStart":2,"recordEnd":2,"columns":["列名"]}`；record 1 通常是表头，列名照首条 record 原字；飞书 sheet 导出 CSV 前几行全空或表头重复时用物理列坐标 `"columns":["@C"]`；`coverageUpdates.sourceId` 仍填来源 objToken。
- 证据范围须覆盖断言引用的内容本身（枚举、数值、注释所在行；CSV 含 record 与列），不是仅标题行或空行；依据注释列时 `columns` 含该列（如 `["@B","@I"]`）。
- 图片/白板：`<image_description>`/`<whiteboard_text>` 是派生展示段，其行号不属于 `text_span`。由其支撑的事实指向 `<objToken>#image:<图片 src>`，用 `"selector":{"kind":"media_region"}` + `nature:"machine_description"`（imageHash 由服务端钉住）；白板旁路只有已提取的节点文字，不能推断图形布局；只能引用 `<image_resources>` 列出的图片。
- `riskCategory` 取 `high`/`normal`；`importance` 取 `important`/`normal`（无 `minor`）；`disposition` 取 `mapped`/`excluded_template`/`excluded_nonknowledge`/`unresolved`，映射项用 `targetKeys` 指向对象 clientKey，排除项（`excluded_*`）必须有非空 `reason`，不另加 `excludeReason`。
- 同一来源同一分类的覆盖项要插入或重排时显式给稳定 `itemId`。校验失败只修正报错字段，禁止用临时路径写入再删除探测 schema。

## 局部编辑已有草稿（仅写作身份）

先用 `draft_read` 取当前 `contentHash`。`anchor.kind` 仅 `exact_text`/`heading_body`/`line_range`（没有 `heading`/`section`/`range`）；`exact_text` 只替换唯一匹配的旧文本，未改声明由服务端继承。

```json
{"server":"feishu-kb-bridge","tool":"kb_edit_doc","arguments":{"path":"规则/行动.md","expectedContentHash":"<draft_read.contentHash>","patches":[{"anchor":{"kind":"exact_text","oldText":"每回合可执行一次标准行动。"},"newText":"每回合可执行一次标准行动；额外行动另行结算。"}]}}
```

整节用 `{"kind":"heading_body","headingPath":["行动次数"]}`，行区间用 `{"kind":"line_range","startLine":12,"endLine":15}`（坐标取 `draft_read`）。`kb_edit_doc` 不接受 `markdown`、`objects` 或完整 `evidenceClaims`；对象拆分、断言结构或来源关系变化才用完整 `kb_write_doc`。

**纯声明修补**（正文无误，只改证据坐标、覆盖去向或清退旧对象）：省略 `patches` 或传 `"patches":[]`，服务端不改正文只应用声明增量，至少一项；**禁止为此用 `kb_write_doc` 重传全文**。

```json
{"server":"feishu-kb-bridge","tool":"kb_edit_doc","arguments":{"path":"规则/行动.md","evidenceSelectorUpdates":[{"evidenceId":"<draft_read.evidenceId>","selector":{"kind":"text_span","lineStart":3,"lineEnd":8}}]}}
```

```json
{"server":"feishu-kb-bridge","tool":"kb_edit_doc","arguments":{"path":"规则/行动.md","patches":[],"coverageUpdates":[{"itemIds":["<itemId1>","<itemId2>","<itemId3>"],"disposition":"excluded_template","reason":"表头与说明行模板，无独立知识"}]}}
```

- `evidenceClaimsAdd:[{objectKey,claimKey,sourceRef,selector}]` 只追加新证据；`coverageUpdates` 按 `itemId`（或 `itemIds` 批量，二者互斥，最多 200 项）改去向，来源/分类/重要性由服务端继承；`objectMerges`（`fromObjectId`/`toObjectId`/`reason`）把重复对象并入后继并转移覆盖映射，不把有效规则批量标 `excluded_nonknowledge`。
- **失效旧源的悬空对象**（证据来源已不在本构建快照）用 `retireObjects` 清退，`pruneMissingSources:true` 剔除标准头中已失效来源（至少留一个有效来源）；仍有快照内证据或被关系/呈现引用的对象报 `kb_object_retire_invalid`——补证或交 Leader，不删除重建。

```json
{"server":"feishu-kb-bridge","tool":"kb_edit_doc","arguments":{"path":"规则/行动.md","retireObjects":[{"objectKey":"legacy-tactic","reason":"全部证据来自已删除来源 <旧objToken>，规则随之失效"}],"pruneMissingSources":true}}
```

继承证据报 `kb_evidence_unresolved` 时按当前源重读再重试；不用不存在的 `markdown2` 字段或半篇正文探测续传。

## 提交审查报告（仅审查身份）

```json
{"server": "feishu-kb-bridge", "tool": "kb_submit_review", "arguments": {"coverage": {"docPaths": ["combat/actions.md"], "sourceRefs": ["<token>"]}, "checkedDimensions": ["完整性", "事实与数值", "来源忠实性"], "issues": [{"draftLocation": "combat/actions.md 怒气消耗节", "sourceLocation": "《战斗系统》源表 3", "description": "怒气消耗数值与来源表 3 不符（读取回执 rr_123）", "severity": "blocking"}], "uncheckedScope": [], "conclusion": "needs_revision"}}
```

- `conclusion` 取 `pass`/`needs_revision`/`insufficient_material`/`fail`；blocking 问题必须带 `sourceLocation`。缺省 `unitId` 落在审查者身份名下，整体审查填 `unitId: "all"`。定向复审按审查协议：`includeBaselineDiff` 取摘要后以行窗口聚焦变更段与原 blocking 位置，范围核清时 `uncheckedScope` 保持 `[]`。

## Leader 工具（仅 Leader 身份）

Leader 没有 `mcp_call`：应用构建工具作为原生工具直接下发，参数就是业务参数本身。

```json
{"tool": "build_manifest", "arguments": {"limit": 50}}
```

```json
{"tool": "build_assign_output", "arguments": {"ownerTaskId": "<子任务ID>", "targets": ["combat/actions.md"]}}
```

```json
{"tool": "build_request_publish", "arguments": {"requestedRevision": "<候选哈希>", "summary": "全部主题通过独立审查，申请发布"}}
```

旧对象换篇或并入新对象时，`build_manifest.identityGaps` 列出旧 ID、旧标题、原路径及同来源候选；Leader 核实正文后只提交语义去向，应用补写组织计划并继续原发布校验：

```json
{"tool":"build_register_migrations","arguments":{"migrations":[{"objectId":"ko_旧对象ID","kind":"merge","successorObjectIds":["ko_新对象ID"],"reason":"原规则已归入新主题对象，后继保留同一来源证据"}]}}
```

`mcp_call` 外壳仅子任务身份可用；Leader 包一层 mcp_call 会被拒（工具面不可达，不是参数错误）。

## 常见错误

- 未分配目标写入 → 可重试：先完成阅读，确认分配后再写。
- 参数结构不符 → 按报错字段名与本文示例修正；仍不明才查一次 `kb_tool_schema`；同类错误连发时交接问题，不盲试。
- `kb_write_doc` 声明校验拒绝并返回 `retryOf` → 只重传 `path`、`retryOf` 与报错字段（如修正后的完整 `objects` 数组）；正文、来源与未变数组由服务端短期复用，仍过原权限与全部校验。
- 版本冲突（`expectedContentHash` 不符）→ 按当前 revision 重读后重试，不覆盖。
- `kb_blocking_issue_untouched`（写作方）→ 本人分配路径上仍有登记以来未触碰的阻断问题：先修订并复审或写进 `openIssues`，确可搁置才传 `acknowledgeUnchangedIssues:true`。
- `raw_csv_find` 缺或不匹配 `resourceId` → 按报错内联的可用清单补参数。
