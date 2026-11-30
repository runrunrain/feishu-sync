/**
 * LocalMapStore - SQLite-based mapping and log store
 *
 * Implements the schema from 技术实现文档 §十二:
 * - documents table: obj_token, wiki_node_token, obj_type, title, local_md_path,
 *                    last_synced_modify_time, last_synced_at, status
 * - sync_log table: sync_id, started_at, completed_at, success_count, error_count, duration
 * - run_log table: log_id, timestamp, level, message, context
 *
 * Uses better-sqlite3 synchronous API with prepared statements for performance.
 */

import { createLocalPathInspector, createLocalPathInspectorAsync } from './local-path-state.js';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import type { KbBuildOrchestrationMode } from '../types/agent-knowledge.js';
import type {
  CloudNodeObservation,
  DocumentRecord,
  FeishuPendingItem,
  SyncResult,
  SyncFailureReasonCode,
  SyncRepairAction,
  SyncState,
  WatchedRootConfig,
  SourceEditActor,
  SourceEditRecord,
  SourcePushLogRecord,
  KbPublicationRecord,
  KbPublicationUpsert,
} from '../types/index.js';

const V5_RUNTIME_SCHEMA_VERSION = 'v5_runtime_state';
const approvalPreferenceKey = (workspaceId: string | null) => `approval:${JSON.stringify(workspaceId)}`;

/**
 * kb_builds 列定义（新库 DDL 与 T2b CHECK 重建迁移共用单一来源；改动两处
 * 同步生效——新增列仍走 applyAdditiveMigrations 的 ALTER 路径）。
 * T2b（B 案 §7）：status CHECK 新增 awaiting_release（待确认发布）。
 */
const KB_BUILDS_COLUMNS_DDL = `
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK(mode IN ('incremental', 'full')),
        status TEXT NOT NULL CHECK(status IN (
          'queued', 'preflight', 'running', 'validating', 'publishing',
          'awaiting_release',
          'published', 'failed', 'cancelled', 'interrupted')),
        base_release_id TEXT,
        release_id TEXT,
        model TEXT,
        orchestration_mode TEXT NOT NULL DEFAULT 'legacy',
        source_total INTEGER NOT NULL DEFAULT 0,
        source_added INTEGER NOT NULL DEFAULT 0,
        source_changed INTEGER NOT NULL DEFAULT 0,
        source_removed INTEGER NOT NULL DEFAULT 0,
        docs_written INTEGER NOT NULL DEFAULT 0,
        docs_deleted INTEGER NOT NULL DEFAULT 0,
        no_changes INTEGER NOT NULL DEFAULT 0,
        parallelism INTEGER NOT NULL DEFAULT 1,
        unit_total INTEGER NOT NULL DEFAULT 0,
        vision_model TEXT,
        warnings_json TEXT,
        roles_json TEXT,
        orchestration_json TEXT,
        metrics_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
`;

export class LocalMapStore {
  private db: Database.Database;
  private statements: Map<string, Database.Statement> = new Map();

  constructor(dbPath: string) {
    const dbDir = path.dirname(dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    this.db = new Database(dbPath);
    console.info(`[LocalMapStore] Database initialized at ${dbPath}`);
  }

  /**
   * Initialize database schema (create tables and indexes).
   *
   * Also runs additive column migrations on existing databases so the
   * desktop runtime stays forward-compatible without requiring users to
   * invoke a separate migration script. Each ALTER is guarded by a
   * PRAGMA table_info check so it is a no-op on databases that already
   * have the column.
   *
   * Currently auto-migrated:
   *   - v0.2.0 mapping-expansion (migration_v2): parent_node_token,
   *     space_id, obj_edit_time, cloud_deleted, last_seen_at,
   *     local_sort_order
   *   - v0.2.0 cloud-link-coverage (migration_v3): original_link,
   *     cloud_match
   *   - v0.2.0 structure-align Phase B (migration_v4): watched_root_url
   *     + local_dirs table
   *   - v5 runtime state: observed/synced timestamps, state-machine fields,
   *     watched-root identity and traversal-missing counter
   *
   * New fresh databases get all these columns via getCreateTablesDDL();
   * this method only matters for databases created by an older version.
   */
  initialize(): void {
    this.db.exec(this.getCreateTablesDDL());
    this.applyAdditiveMigrations();
    console.info('[LocalMapStore] Database schema initialized');
  }

  /**
   * Apply additive ALTER TABLE migrations guarded by PRAGMA table_info.
   * Each entry lists the column to add; if the column is missing we run
   * the ALTER inside a SAVEPOINT so a mid-migration failure rolls back
   * cleanly without corrupting the existing schema.
   *
   * Also creates v0.2.0+ indexes (idempotent — CREATE INDEX IF NOT EXISTS).
   * These must run AFTER the columns exist, so they cannot live in
   * getCreateTablesDDL() (which executes against a table that may not
   * have the columns yet on legacy databases).
   *
   * The cloud_match column is followed by an immediate backfill UPDATE
   * that classifies existing rows so legacy databases immediately have
   * a sensible distribution (synced / restricted / unknown) instead of
   * everything sitting at the 'unknown' default.
   */
  private applyAdditiveMigrations(): void {
    const sourceExclusionCols = this.db.prepare('PRAGMA table_info(kb_source_exclusions)').all() as Array<{ name: string }>;
    if (!sourceExclusionCols.some((column) => column.name === 'exclusion_kind')) {
      // 历史复选框记录没有删除意图证据，按构建选择保留，避免误删已发布内容。
      this.db.exec("ALTER TABLE kb_source_exclusions ADD COLUMN exclusion_kind TEXT NOT NULL DEFAULT 'build_selection'");
    }
    const sessionCols = this.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{ name: string }>;
    if (sessionCols.length && !sessionCols.some((c) => c.name === 'model_config_json')) this.db.exec('ALTER TABLE agent_sessions ADD COLUMN model_config_json TEXT');
    if (sessionCols.length && !sessionCols.some((c) => c.name === 'runtime_backend')) this.db.exec("ALTER TABLE agent_sessions ADD COLUMN runtime_backend TEXT NOT NULL DEFAULT 'pi'");
    if (sessionCols.length && !sessionCols.some((c) => c.name === 'local_resources')) this.db.exec('ALTER TABLE agent_sessions ADD COLUMN local_resources INTEGER NOT NULL DEFAULT 0');
    if (sessionCols.length && !sessionCols.some((c) => c.name === 'approval_mode')) this.db.exec("ALTER TABLE agent_sessions ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'ask' CHECK(approval_mode IN ('ask', 'auto'))");
    // S4（设计 §4.6）：kb_builds 并行构建新列——PRAGMA 守卫 + SAVEPOINT 外
    // 逐列 ALTER（与 documents 段同模式，但列 DEFAULT 已覆盖旧行）。
    const kbBuildCols = this.db.prepare('PRAGMA table_info(kb_builds)').all() as Array<{ name: string }>;
    if (kbBuildCols.length) {
      const kbBuildColNames = new Set(kbBuildCols.map((c) => c.name));
      const kbBuildAdditive: Array<[string, string]> = [
        ['orchestration_mode', "ALTER TABLE kb_builds ADD COLUMN orchestration_mode TEXT NOT NULL DEFAULT 'legacy'"],
        ['parallelism', 'ALTER TABLE kb_builds ADD COLUMN parallelism INTEGER NOT NULL DEFAULT 1'],
        ['unit_total', 'ALTER TABLE kb_builds ADD COLUMN unit_total INTEGER NOT NULL DEFAULT 0'],
        ['vision_model', 'ALTER TABLE kb_builds ADD COLUMN vision_model TEXT'],
        ['warnings_json', 'ALTER TABLE kb_builds ADD COLUMN warnings_json TEXT'],
        // 知识组织 + 构建编排（A案 §6.2 / B案 §8）：SQLite 仅摘要缓存，
        // 真相在 release 与 checkpoint（删缓存可从 release 重建；MCP 不
        // 依赖 SQLite）。roles_json = 冻结的角色模型快照摘要；
        // orchestration_json = 任务/审查计数摘要（修订轮/重试/待处理等）。
        ['roles_json', 'ALTER TABLE kb_builds ADD COLUMN roles_json TEXT'],
        ['orchestration_json', 'ALTER TABLE kb_builds ADD COLUMN orchestration_json TEXT'],
        // S1（构建编排优化 §3）：构建度量缓存（units/phases/queueWaits/
        // review/tokenUsage/reviewerSameModelAsWriter；纯诊断，采集失败为 null）
        ['metrics_json', 'ALTER TABLE kb_builds ADD COLUMN metrics_json TEXT'],
      ];
      for (const [name, dml] of kbBuildAdditive) {
        if (!kbBuildColNames.has(name)) {
          this.db.exec(dml);
          console.info(`[LocalMapStore] Auto-migration: + kb_builds.${name}`);
        }
      }
      // T2b（B 案 §7）：status CHECK 新增 awaiting_release——SQLite 无法
      // ALTER CHECK，旧库用标准重建配方（事务内拷贝 + 索引重建；列已由
      // 上面的 additive 段补齐）。sqlite_master DDL 不含新枚举 → 重建。
      const kbBuildDdl = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='kb_builds'").get() as { sql?: string } | undefined)?.sql ?? '';
      if (kbBuildCols.length && kbBuildDdl && !kbBuildDdl.includes("'awaiting_release'")) {
        const colList = kbBuildCols.map((c) => `"${c.name}"`).join(', ');
        this.db.exec('BEGIN');
        try {
          this.db.exec(`CREATE TABLE kb_builds_v2 (${KB_BUILDS_COLUMNS_DDL})`);
          this.db.exec(`INSERT INTO kb_builds_v2 (${colList}) SELECT ${colList} FROM kb_builds`);
          this.db.exec('DROP TABLE kb_builds');
          this.db.exec('ALTER TABLE kb_builds_v2 RENAME TO kb_builds');
          this.db.exec('CREATE INDEX IF NOT EXISTS idx_kb_builds_status ON kb_builds(status)');
          this.db.exec('CREATE INDEX IF NOT EXISTS idx_kb_builds_created ON kb_builds(created_at)');
          this.db.exec('COMMIT');
          console.info('[LocalMapStore] Auto-migration: kb_builds status CHECK + awaiting_release');
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
      }
    }
    const currentCols = this.db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>;
    const colNames = new Set(currentCols.map((c) => c.name));

    const additive: Array<{ name: string; dml: string }> = [
      // v0.2.0 mapping-expansion (migration_v2)
      { name: 'parent_node_token', dml: 'ALTER TABLE documents ADD COLUMN parent_node_token TEXT' },
      { name: 'space_id', dml: 'ALTER TABLE documents ADD COLUMN space_id TEXT' },
      { name: 'obj_edit_time', dml: 'ALTER TABLE documents ADD COLUMN obj_edit_time INTEGER' },
      { name: 'cloud_deleted', dml: "ALTER TABLE documents ADD COLUMN cloud_deleted INTEGER NOT NULL DEFAULT 0" },
      { name: 'last_seen_at', dml: 'ALTER TABLE documents ADD COLUMN last_seen_at TEXT' },
      { name: 'local_sort_order', dml: 'ALTER TABLE documents ADD COLUMN local_sort_order INTEGER' },
      // v0.2.0 cloud-link-coverage (migration_v3)
      { name: 'original_link', dml: 'ALTER TABLE documents ADD COLUMN original_link TEXT' },
      { name: 'cloud_match', dml: "ALTER TABLE documents ADD COLUMN cloud_match TEXT NOT NULL DEFAULT 'unknown'" },
      // v0.2.0 structure-align Phase B (migration_v4)
      { name: 'watched_root_url', dml: 'ALTER TABLE documents ADD COLUMN watched_root_url TEXT' },
      // v5 runtime state. `status` and `obj_edit_time` remain for legacy
      // compatibility; these fields are now the authoritative sync model.
      { name: 'observed_obj_edit_time', dml: 'ALTER TABLE documents ADD COLUMN observed_obj_edit_time INTEGER' },
      { name: 'synced_obj_edit_time', dml: 'ALTER TABLE documents ADD COLUMN synced_obj_edit_time INTEGER' },
      { name: 'sync_state', dml: "ALTER TABLE documents ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'pending_added'" },
      { name: 'watched_root_id', dml: 'ALTER TABLE documents ADD COLUMN watched_root_id TEXT' },
      { name: 'local_rel_path', dml: 'ALTER TABLE documents ADD COLUMN local_rel_path TEXT' },
      { name: 'missing_complete_count', dml: 'ALTER TABLE documents ADD COLUMN missing_complete_count INTEGER NOT NULL DEFAULT 0' },
      { name: 'last_sync_error_code', dml: 'ALTER TABLE documents ADD COLUMN last_sync_error_code TEXT' },
      { name: 'has_child', dml: 'ALTER TABLE documents ADD COLUMN has_child INTEGER NOT NULL DEFAULT 0' },
      // custom-folder archive (quick-add): links a document to custom_folders.id
      { name: 'custom_folder_id', dml: 'ALTER TABLE documents ADD COLUMN custom_folder_id TEXT' },
      // media-gap repair pending: WHY a pending_modified row is pending when
      // it is not a cloud edit ('local_placeholder_tags' |
      // 'sheet_cloud_images_missing'). Lets polling keep the row pending and
      // lets stored diff rebuild the mediaGapReason grouping signal.
      { name: 'pending_reason', dml: 'ALTER TABLE documents ADD COLUMN pending_reason TEXT' },
    ];

    const pending = additive.filter((c) => !colNames.has(c.name));

    // ALTERs must happen in a transaction so a mid-migration failure
    // rolls back. Indexes (CREATE INDEX IF NOT EXISTS) are idempotent
    // and safe to run after the transaction commits.
    if (pending.length > 0) {
      const tx = this.db.transaction(() => {
        for (const col of pending) {
          this.db.exec(col.dml);
          console.info(`[LocalMapStore] Auto-migration: + documents.${col.name}`);
        }
        // If cloud_match was freshly added, backfill it immediately so the
        // UI doesn't show every legacy row as "未分类" until the next rebuild.
        const addedCloudMatch = pending.some((c) => c.name === 'cloud_match');
        if (addedCloudMatch) {
          this.db.exec(`
            UPDATE documents
            SET cloud_match = CASE
              WHEN title IS NOT NULL AND title <> '' THEN 'synced'
              WHEN obj_token IS NOT NULL AND obj_token <> '' THEN 'restricted'
              ELSE 'unknown'
            END
          `);
          // Backfill original_link for placeholder/restricted rows so the
          // UI has something to render before the next full rebuild.
          this.db.exec(`
            UPDATE documents
            SET original_link = 'https://qcnbafdrjx7n.feishu.cn/wiki/' || wiki_node_token
            WHERE (original_link IS NULL OR original_link = '')
              AND wiki_node_token IS NOT NULL
              AND wiki_node_token <> ''
          `);
        }
      });
      tx();
      console.info(`[LocalMapStore] Auto-migration complete (${pending.length} columns added)`);
    }

    // 2026-10 bitable 放行：documents.obj_type 的历史 CHECK 约束不含
    // 'bitable'，检测/同步多维表格节点时 INSERT/UPDATE 会被 SQLite 直接
    // 拒绝。SQLite 无法原地修改 CHECK，需一次性受控重建（见方法注释）。
    this.migrateDocumentsObjTypeCheckForBitable();

    // v0.2.0+ indexes. Run unconditionally (CREATE INDEX IF NOT EXISTS is
    // idempotent). On fresh DBs the columns already exist; on legacy DBs
    // the ALTER above just added them. Either way the indexes can now be
    // created safely.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_documents_parent ON documents(parent_node_token);
      CREATE INDEX IF NOT EXISTS idx_documents_space ON documents(space_id);
      CREATE INDEX IF NOT EXISTS idx_documents_cloud_deleted ON documents(cloud_deleted);
      CREATE INDEX IF NOT EXISTS idx_documents_obj_edit_time ON documents(obj_edit_time);
      CREATE INDEX IF NOT EXISTS idx_documents_parent_sort ON documents(parent_node_token, local_sort_order);
      CREATE INDEX IF NOT EXISTS idx_documents_cloud_match ON documents(cloud_match);
      CREATE INDEX IF NOT EXISTS idx_documents_original_link ON documents(original_link);
      CREATE INDEX IF NOT EXISTS idx_documents_watched_root ON documents(watched_root_url);
      CREATE INDEX IF NOT EXISTS idx_documents_sync_state ON documents(sync_state);
      CREATE INDEX IF NOT EXISTS idx_documents_watched_root_id ON documents(watched_root_id);
      CREATE INDEX IF NOT EXISTS idx_documents_missing_complete ON documents(missing_complete_count);
      CREATE INDEX IF NOT EXISTS idx_documents_custom_folder ON documents(custom_folder_id);
    `);

    this.applyV5RuntimeStateBackfill();

    // v0.2.0 structure-align Phase B: local_dirs table.
    // CREATE TABLE IF NOT EXISTS is idempotent, safe to run on every boot.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS localDirs (
        local_path TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        parent_path TEXT,
        watched_root_url TEXT,
        mapped_wiki_node_token TEXT,
        mapped_obj_token TEXT,
        cloud_match TEXT NOT NULL DEFAULT 'unknown'
                      CHECK(cloud_match IN ('synced','restricted','unknown','local_only')),
        auto_detected INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_local_dirs_watched_root ON localDirs(watched_root_url);
      CREATE INDEX IF NOT EXISTS idx_local_dirs_wiki_node    ON localDirs(mapped_wiki_node_token);
      CREATE INDEX IF NOT EXISTS idx_local_dirs_cloud_match  ON localDirs(cloud_match);
      CREATE INDEX IF NOT EXISTS idx_local_dirs_parent       ON localDirs(parent_path);

    `);
    console.info('[LocalMapStore] localDirs table ready (v4 structure-align)');

    // S6 任务编排（设计 kb-agent-upgrade §5.4）：agent_tasks 新表。
    // CREATE TABLE IF NOT EXISTS 对旧库同样新建；与 getCreateTablesDDL
    // 双登记（回滚策略 §13：旧版本应用忽略新表）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL,
        task_text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','done','blocked','failed','cancelled','interrupted')),
        parent_mode TEXT NOT NULL,
        workspace_id TEXT,
        output_dir TEXT,
        tools_json TEXT NOT NULL,
        plugin_revision TEXT,
        model TEXT,
        rounds INTEGER NOT NULL DEFAULT 0,
        result_text TEXT,
        result_truncated INTEGER NOT NULL DEFAULT 0,
        questions_text TEXT,
        error_code TEXT,
        error_message TEXT,
        pi_session_file TEXT,
        resume_answers_json TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_tasks_session ON agent_tasks(session_id, created_at);
    `);

    // P0-S3（lark-cli-newcaps-P0 §4.1）：source_push_log 新表——写回写前
    // 锚点日志。行生命周期独立于 source_edits（回拉成功后 source_edits
    // 行被删除，锚点必须独立留存，S4 回滚服务 / S5 UI 消费）。
    // CREATE TABLE IF NOT EXISTS 对旧库同样新建；与 getCreateTablesDDL
    // 双登记（回滚策略：旧版本应用忽略新表）。revert_* 列本切片只建列
    // 不写值（P0-S4 回滚服务消费）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS source_push_log (
        id TEXT PRIMARY KEY,
        obj_token TEXT NOT NULL,
        local_rel_path TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('append','overwrite','revert')),
        actor TEXT NOT NULL,
        pre_obj_edit_time TEXT,
        anchor_history_id TEXT,
        anchor_history_time TEXT,
        anchor_exact INTEGER NOT NULL DEFAULT 0,
        anchor_error TEXT,
        post_revision_id TEXT,
        post_obj_edit_time TEXT,
        outcome TEXT NOT NULL CHECK(outcome IN ('started','pushed','conflict','failed','unknown')),
        revert_state TEXT,
        revert_history_id TEXT,
        revert_task_id TEXT,
        revert_error TEXT,
        reverted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_source_push_log_token ON source_push_log(obj_token, created_at);
    `);

    // P1-S8 反向发布（设计 P1 §4.2）：kb_publications 新表（发布映射与
    // 状态机真相）。CREATE TABLE IF NOT EXISTS 对旧库同样新建；与
    // getCreateTablesDDL 双登记（回滚策略：旧版本应用忽略新表）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kb_publications (
        kb_path TEXT PRIMARY KEY,
        cloud_token TEXT,
        cloud_url TEXT,
        target_token TEXT NOT NULL,
        published_release_id TEXT,
        published_content_hash TEXT,
        published_obj_edit_time TEXT,
        state TEXT NOT NULL CHECK(state IN (
          'creating','published','published_with_warnings','conflict',
          'failed','unknown','kb_removed','cloud_missing')),
        warnings_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kb_publications_cloud ON kb_publications(cloud_token);
    `);
    console.info('[LocalMapStore] kb_publications table ready (P1-S8)');
    console.info('[LocalMapStore] source_push_log table ready (P0-S3)');

    // P1-S3 引用图（设计 P1 §2.2）：source_references 新表——源文档 → 引用
    // 目标的出边集合，随 SyncEngine 提交事务「先删该源旧边再插新边」。
    // CREATE TABLE IF NOT EXISTS 对旧库同样新建；与 getCreateTablesDDL
    // 双登记（回滚策略：旧版本应用忽略新表）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS source_references (
        src_obj_token TEXT NOT NULL,
        target_token TEXT NOT NULL,
        target_type TEXT NOT NULL,
        origin TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT,
        occurrences INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (src_obj_token, target_token, origin, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_source_references_target ON source_references(target_token);
    `);
    console.info('[LocalMapStore] source_references table ready (P1-S3)');

    // P2-S4 评论溯源（设计 §5.1）：source_comments + source_comment_meta
    // 两张新表——同步事务内「先删后插」采集，meta 区分「没有评论」
    // （total=0）与「从未采集」（无行）。CREATE TABLE IF NOT EXISTS 对旧库
    // 同样新建；与 getCreateTablesDDL 双登记（回滚策略：旧版本应用忽略新表）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS source_comments (
        src_obj_token TEXT NOT NULL,
        comment_ref TEXT NOT NULL,
        text TEXT NOT NULL,
        quote TEXT,
        author TEXT,
        created_at_cloud TEXT,
        solved INTEGER,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (src_obj_token, comment_ref)
      );
      CREATE TABLE IF NOT EXISTS source_comment_meta (
        src_obj_token TEXT PRIMARY KEY,
        total INTEGER NOT NULL,
        truncated INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    console.info('[LocalMapStore] source_comments tables ready (P2-S4)');

    // P2-S6（lark-cli-newcaps-P2 §3.3）：cloud_moves 新表——安全移出
    //（wiki → 云空间）状态机真相。状态机（任务书命名，与设计 §3.3/§3.6
    // 的映射：pending=started / moving=running / moved=done）：
    //   pending → moving（异步起步）| moved（同步完成）| failed（业务错）
    //          | unknown（子进程超时/不可解析/重启残留）
    //   moving → moved | failed | unknown（轮询超10分钟/丢失 task_id）
    // 行不随检测/同步删除（审计留存，同 source_push_log 生命周期哲学）。
    // CREATE TABLE IF NOT EXISTS 对旧库同样新建；与 getCreateTablesDDL
    // 双登记（回滚策略：旧版本应用忽略新表）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_moves (
        id TEXT PRIMARY KEY,
        obj_token TEXT NOT NULL,
        wiki_node_token TEXT NOT NULL,
        watched_root_id TEXT,
        title TEXT,
        target_folder_token TEXT,
        state TEXT NOT NULL CHECK(state IN ('pending','moving','moved','failed','unknown')),
        task_id TEXT,
        error TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_moves_token ON cloud_moves(obj_token, created_at);
    `);
    console.info('[LocalMapStore] cloud_moves table ready (P2-S6)');
  }

  /**
   * documents 表全部列（重建拷贝的显式列序，与 getCreateTablesDDL 一致）。
   * 显式列名拷贝使重建对旧库的物理列序差异免疫（旧库 ALTER 追加序与
   * 新库建表序不同，SELECT * 不可用）。
   */
  private static readonly DOCUMENTS_COLUMNS = [
    'obj_token', 'wiki_node_token', 'obj_type', 'title', 'local_md_path',
    'last_synced_modify_time', 'last_synced_at', 'status', 'created_at',
    'updated_at', 'parent_node_token', 'space_id', 'obj_edit_time',
    'cloud_deleted', 'last_seen_at', 'local_sort_order', 'original_link',
    'cloud_match', 'watched_root_url', 'observed_obj_edit_time',
    'synced_obj_edit_time', 'sync_state', 'pending_reason', 'watched_root_id',
    'local_rel_path', 'missing_complete_count', 'last_sync_error_code',
    'has_child', 'custom_folder_id',
  ] as const;

  /**
   * 2026-10 bitable 放行：受控重建 documents 表的 obj_type CHECK。
   *
   * 背景：历史建表 DDL 的 `CHECK(obj_type IN ('docx','sheet','slides',
   * 'unknown'))` 会拒绝 bitable 行（检测到多维表格节点时 INSERT/UPDATE
   * 直接报 CHECK constraint failed）。SQLite 不支持原地修改 CHECK，唯一
   * 路径是表重建。
   *
   * 流程（全部在一个事务内，失败回滚不动旧表）：
   *   ① 读 sqlite_master 确认当前建表 SQL 未含 'bitable'（幂等守卫）；
   *   ② 从 getCreateTablesDDL 提取 documents 建表语句建影子表
   *     documents_bitable_rebuild（新 CHECK）；
   *   ③ 显式列名 INSERT...SELECT 全量拷贝（对物理列序差异免疫）；
   *   ④ DROP 旧表 → RENAME 影子表回 documents；
   *   ⑤ 事务外重跑全量 DDL（CREATE INDEX IF NOT EXISTS 幂等）恢复被
   *     DROP 连带删除的索引。
   *
   * 安全性：sheet_sheets 对 documents(obj_token) 的 FK 引用按表名解析，
   * 本库未开启 PRAGMA foreign_keys（实测默认 OFF），重建期间不触发级联；
   * RENAME 后引用自动恢复。prepared statement 缓存在 initialize 后才建，
   * 不存在失效句柄。
   */
  private migrateDocumentsObjTypeCheckForBitable(): void {
    const row = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents'",
    ).get() as { sql: string | null } | undefined;
    const existingDdl = row?.sql ?? '';
    if (!existingDdl) return; // 表不存在（不应发生，getCreateTablesDDL 已跑过）
    // 已升级守卫：[^)]* 跨越 CHECK 列表内的逗号匹配到 'bitable'。
    // 历史缺陷（diting 2026-10 审核 Major-1）：首版用 [^,]*，被
    // ('docx', 'sheet', 'slides', 'bitable', ...) 的列表逗号阻断，对已升级
    // 库永不匹配 → 每次启动重复整套重建 DDL，徒增 DROP 窗口风险。
    if (/obj_type[^)]*'bitable'/.test(existingDdl)) return; // 已升级
    if (!/CHECK\s*\(\s*obj_type/i.test(existingDdl)) return; // 无 CHECK 约束，无需重建

    const columns = [...LocalMapStore.DOCUMENTS_COLUMNS];
    const currentCols = this.db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>;
    const colNames = new Set(currentCols.map((col) => col.name));
    const missing = columns.filter((name) => !colNames.has(name));
    if (missing.length > 0) {
      // additive 迁移应已补齐全部列；缺失说明库状态异常，宁可保留旧表
      // （bitable 写入会报 CHECK 错，可诊断）也不能在启动路径上冒险重建。
      console.error(
        `[LocalMapStore] documents 表缺少预期列，跳过 obj_type CHECK 重建: ${missing.join(', ')}`,
      );
      return;
    }

    const ddlMatch = this.getCreateTablesDDL().match(
      /CREATE TABLE IF NOT EXISTS documents \(([\s\S]*?)\n {6}\);/,
    );
    if (!ddlMatch) {
      console.error('[LocalMapStore] 无法从建表 DDL 提取 documents 定义，跳过 obj_type CHECK 重建');
      return;
    }
    const shadowDdl = `CREATE TABLE documents_bitable_rebuild (${ddlMatch[1]});`;
    const columnList = columns.join(', ');

    // 重建前抢救 DDL 之外来源的 documents 索引（手工维护/历史脚本产物）：
    // DROP TABLE 连带删除它们，重跑 DDL 只恢复 DDL 内定义的索引（diting
    // 2026-10 Minor-2）。与 DDL 同名的跳过，避免重复定义报错。
    const ddlIndexNames = new Set(
      [...this.getCreateTablesDDL().matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/g)]
        .map((m) => m[1]),
    );
    const extraIndexes = (
      this.db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'documents' AND sql IS NOT NULL",
      ).all() as Array<{ name: string; sql: string }>
    ).filter((idx) => !ddlIndexNames.has(idx.name));

    const tx = this.db.transaction(() => {
      this.db.exec('DROP TABLE IF EXISTS documents_bitable_rebuild;');
      this.db.exec(shadowDdl);
      this.db.exec(
        `INSERT INTO documents_bitable_rebuild (${columnList}) SELECT ${columnList} FROM documents;`,
      );
      this.db.exec('DROP TABLE documents;');
      this.db.exec('ALTER TABLE documents_bitable_rebuild RENAME TO documents;');
    });
    tx();

    // DROP TABLE 连带删除了 documents 上的全部索引；重跑全量 DDL（全部
    // IF NOT EXISTS，幂等）一次性恢复，随后重放 DDL 外索引。
    this.db.exec(this.getCreateTablesDDL());
    for (const idx of extraIndexes) {
      try {
        this.db.exec(idx.sql);
      } catch (error) {
        console.warn(`[LocalMapStore] 跳过无法重放的 documents 索引 ${idx.name}: ${error instanceof Error ? error.message : error}`);
      }
    }
    console.info('[LocalMapStore] Auto-migration: documents.obj_type CHECK + bitable (table rebuilt)');
  }

  /**
   * One-time v5 data migration. The schema changes above are additive, but
   * existing rows still need a conservative state interpretation. We only
   * trust a legacy `synced` row when its local file exists at migration time;
   * otherwise it becomes pending so a later dry-run can review it instead of
   * silently acknowledging an unverifiable baseline.
   *
   * Historic `cloud_deleted=1` is deliberately demoted to
   * `missing_candidate` and unhidden. Older detectors could mark deletion
   * after partial traversal, so there is no reliable proof that such a row
   * was manually confirmed. This migration chooses recoverability over an
   * irreversible hidden/deleted interpretation.
   */
  private applyV5RuntimeStateBackfill(): void {
    const existing = this.db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(V5_RUNTIME_SCHEMA_VERSION) as { version?: string } | undefined;
    if (existing?.version) return;

    const rows = this.db.prepare(`
      SELECT
        obj_token,
        status,
        cloud_match,
        cloud_deleted,
        local_md_path,
        obj_edit_time,
        observed_obj_edit_time,
        watched_root_url,
        watched_root_id
      FROM documents
    `).all() as Array<{
      obj_token: string;
      status: string;
      cloud_match: string | null;
      cloud_deleted: number | null;
      local_md_path: string | null;
      obj_edit_time: number | null;
      observed_obj_edit_time: number | null;
      watched_root_url: string | null;
      watched_root_id: string | null;
    }>;

    const update = this.db.prepare(`
      UPDATE documents
      SET
        observed_obj_edit_time = ?,
        synced_obj_edit_time = ?,
        sync_state = ?,
        watched_root_id = ?,
        missing_complete_count = ?,
        cloud_deleted = ?,
        updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    const recordMigration = this.db.prepare(
      'INSERT OR IGNORE INTO schema_migrations(version) VALUES (?)',
    );

    const tx = this.db.transaction(() => {
      for (const row of rows) {
        const observed = row.observed_obj_edit_time ?? row.obj_edit_time ?? null;
        const localPath = row.local_md_path?.trim() ?? '';
        // `local_md_path` in the legacy schema was an absolute-path field.
        // A relative value has no trustworthy base after a database is moved,
        // so never let the process working directory accidentally prove a
        // synced baseline during migration.
        const localFileExists = path.isAbsolute(localPath) && fs.existsSync(localPath);
        const wasLegacyDelete = (row.cloud_deleted ?? 0) === 1;

        let state: SyncState;
        let synced: number | null = null;
        let missingCount = 0;
        const cloudDeleted = 0;

        if (wasLegacyDelete) {
          state = 'missing_candidate';
          missingCount = 2;
        } else if (row.status === 'error') {
          state = 'error';
        } else if (row.status === 'placeholder' && row.cloud_match === 'restricted') {
          state = 'restricted';
        } else if (row.status === 'synced' && localFileExists) {
          state = 'synced';
          synced = observed;
        } else if (row.status === 'changed' || (row.status === 'synced' && localPath.length > 0)) {
          state = 'pending_modified';
        } else {
          state = 'pending_added';
        }

        update.run(
          observed,
          synced,
          state,
          row.watched_root_id ?? row.watched_root_url ?? null,
          missingCount,
          cloudDeleted,
          row.obj_token,
        );
      }
      recordMigration.run(V5_RUNTIME_SCHEMA_VERSION);
    });
    tx();
    console.info(`[LocalMapStore] v5 runtime-state migration complete (${rows.length} rows evaluated)`);
  }

  /**
   * Upsert a document record.
   *
   * v0.2.0 mapping-expansion fields (parent_node_token, space_id,
   * obj_edit_time, cloud_deleted, last_seen_at, local_sort_order) are
   * optional. When omitted the column keeps its previous value on UPDATE
   * (COALESCE pattern) so callers that only know about v0.1.0 fields do
   * not clobber mapping metadata written by change-detector / reorder API.
   *
   * v0.2.0 cloud-link-coverage fields (original_link, cloud_match) are
   * likewise preserved on UPDATE when the caller does not supply them,
   * so change-detector upserts (which don't read the .md header) do not
   * wipe a link that IndexScanner previously extracted.
   *
   * local_sort_order is intentionally never written here — it is a
   * user-owned field updated only via setSortOrder(). upsertDocument uses
   * COALESCE to preserve whatever value the row currently holds.
   */
  upsertDocument(record: DocumentRecord): void {
    const stmt = this.getStatement(`
      INSERT INTO documents (
        obj_token, wiki_node_token, obj_type, title, local_md_path,
        last_synced_modify_time, last_synced_at, status,
        parent_node_token, space_id, obj_edit_time,
        cloud_deleted, last_seen_at, local_sort_order,
        original_link, cloud_match, watched_root_url,
        observed_obj_edit_time, watched_root_id, local_rel_path, has_child
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0))
      ON CONFLICT(obj_token) DO UPDATE SET
        wiki_node_token = COALESCE(excluded.wiki_node_token, documents.wiki_node_token),
        obj_type = COALESCE(excluded.obj_type, documents.obj_type),
        title = excluded.title,
        local_md_path = excluded.local_md_path,
        last_synced_modify_time = excluded.last_synced_modify_time,
        last_synced_at = excluded.last_synced_at,
        status = excluded.status,
        parent_node_token = COALESCE(excluded.parent_node_token, documents.parent_node_token),
        space_id = COALESCE(excluded.space_id, documents.space_id),
        obj_edit_time = COALESCE(excluded.obj_edit_time, documents.obj_edit_time),
        observed_obj_edit_time = COALESCE(excluded.observed_obj_edit_time, documents.observed_obj_edit_time),
        cloud_deleted = documents.cloud_deleted,
        last_seen_at = COALESCE(excluded.last_seen_at, documents.last_seen_at),
        local_sort_order = documents.local_sort_order,
        original_link = COALESCE(excluded.original_link, documents.original_link),
        cloud_match = COALESCE(excluded.cloud_match, documents.cloud_match),
        watched_root_url = COALESCE(excluded.watched_root_url, documents.watched_root_url),
        watched_root_id = COALESCE(excluded.watched_root_id, documents.watched_root_id),
        local_rel_path = COALESCE(excluded.local_rel_path, documents.local_rel_path),
        updated_at = datetime('now')
    `);

    stmt.run(
      record.objToken,
      record.wikiNodeToken,
      record.objType,
      record.title,
      record.localMdPath,
      record.lastSyncedModifyTime,
      record.lastSyncedAt,
      record.status,
      record.parentNodeToken ?? null,
      record.spaceId ?? null,
      record.objEditTime ?? null,
      record.cloudDeleted ?? 0,
      record.lastSeenAt ?? null,
      record.localSortOrder ?? null,
      record.originalLink ?? null,
      // cloud_match is NOT NULL DEFAULT 'unknown' in SQLite; an explicit
      // NULL would violate the constraint. When the caller omits it, fall
      // back to 'unknown' so legacy callers (pre-cloud-link-coverage) do
      // not need to be updated. The recompute pass later promotes the
      // value to synced/restricted based on the row's title/obj_token.
      record.cloudMatch ?? 'unknown',
      record.watchedRootUrl ?? null,
      record.observedObjEditTime ?? record.objEditTime ?? null,
      record.watchedRootId ?? null,
      record.localRelPath ?? null,
      record.hasChild == null ? null : record.hasChild ? 1 : 0,
    );
  }

  /** Restore an imported file's acknowledged cloud version without claiming a new download. */
  restoreImportedBaseline(objToken: string, localMdPath: string, syncedSeconds: number): void {
    if (!Number.isSafeInteger(syncedSeconds) || syncedSeconds <= 0) return;
    this.db.prepare(`
      UPDATE documents SET
        synced_obj_edit_time = ?,
        sync_state = CASE WHEN sync_state = 'restricted' THEN 'restricted'
          WHEN observed_obj_edit_time > ? THEN 'pending_modified' ELSE 'synced' END,
        status = CASE WHEN sync_state = 'restricted' THEN 'placeholder'
          WHEN observed_obj_edit_time > ? THEN 'changed' ELSE 'synced' END,
        updated_at = datetime('now')
      WHERE obj_token = ? AND local_md_path = ? AND status = 'synced'
        AND sync_state IN ('pending_added', 'restricted') AND synced_obj_edit_time IS NULL
        AND pending_reason IS NULL AND cloud_deleted = 0
    `).run(syncedSeconds, syncedSeconds, syncedSeconds, objToken, localMdPath);
  }

  /**
   * Get document by obj_token
   */
  getDocumentByObjToken(objToken: string): DocumentRecord | null {
    const stmt = this.getStatement(`
      SELECT * FROM documents WHERE obj_token = ?
    `);

    const row = stmt.get(objToken) as any;
    return row ? this.mapRowToDocumentRecord(row) : null;
  }

  /**
   * Get document by wiki_node_token
   */
  getDocumentByWikiNodeToken(wikiNodeToken: string): DocumentRecord | null {
    const stmt = this.getStatement(`
      SELECT * FROM documents WHERE wiki_node_token = ?
    `);

    const row = stmt.get(wikiNodeToken) as any;
    return row ? this.mapRowToDocumentRecord(row) : null;
  }

  /**
   * Get all documents
   */
  getAllDocuments(): DocumentRecord[] {
    const stmt = this.getStatement(`
      SELECT * FROM documents ORDER BY title
    `);

    const rows = stmt.all() as any[];
    return rows.map((row) => this.mapRowToDocumentRecord(row));
  }

  /**
   * Update document status
   */
  updateDocumentStatus(objToken: string, status: DocumentRecord['status']): void {
    const stmt = this.getStatement(`
      UPDATE documents SET status = ?, updated_at = datetime('now') WHERE obj_token = ?
    `);

    stmt.run(status, objToken);
  }

  // -------------------------------------------------------------------------
  // v0.2.0 mapping-expansion methods (P1-T4)
  // -------------------------------------------------------------------------

  /**
   * Persist one traversal observation without advancing the synced baseline.
   *
   * This is the v5 replacement for `upsertDocumentSeen`. It writes the full
   * cloud identity (including title/type/root/parent/hasChild) and only ever
   * changes `observed_obj_edit_time`. The transition function preserves an
   * existing pending/error state across polls, so ten identical detections
   * cannot make a pending change disappear.
   */
  /**
   * 媒体完整性核对（media-gap）专用：把一个 synced 文档重新置为
   * pending_modified，使其出现在 stored diff（变更列表）中可被勾选同步。
   *
   * 与 recordCloudObservation 的区别：不触碰 observed_obj_edit_time /
   * synced_obj_edit_time 基线，也不重写身份字段——这不是一次云端编辑，
   * 只是本地媒体欠账的补齐信号。同步成功后 markDocumentSynced 收敛回
   * synced；未同步时 pending_reason 持久标记保证常规轮询（observed ==
   * synced）不会把它洗回 synced，也不会丢失 media-gap 分组身份，直到
   * 用户同步修复或云端出现真实新编辑（后者清空标记，按普通 modified
   * 处理）。
   */
  markDocumentPendingModifiedForMediaGap(objToken: string, reason: string): void {
    this.getStatement(`
      UPDATE documents
      SET sync_state = 'pending_modified', status = 'changed',
          pending_reason = ?,
          updated_at = datetime('now')
      WHERE obj_token = ?
    `).run(reason, objToken);
  }

  recordCloudObservation(observation: CloudNodeObservation & { lastSeenAt: string }, options: { adoptCustomFolderId?: string } = {}): DocumentRecord {
    const current = this.getDocumentByObjToken(observation.objToken);
    const pending = this.getFeishuPendingByObjToken(observation.objToken);
    const verifiedWiki = observation.observationStatus === 'available'
      && observation.observedInWatchedTree === true && observation.wikiAccessVerified === true;
    // Wiki detail can confirm a recovered permission and current location.
    // Drive timestamps and cached metadata cannot release that failure.
    const releasePending = pending != null && observation.observationStatus === 'available'
      && (pending.recheckRequestedAt != null || (pending.reasonCode === 'permission_denied' && verifiedWiki));
    const keepFeishuPending = pending != null && !releasePending;
    let confirmedLink: string | null = null;
    if (verifiedWiki && observation.wikiNodeToken && observation.watchedRootUrl && (
      !current?.originalLink || current.wikiNodeToken !== observation.wikiNodeToken
      || current.syncState === 'restricted' || pending?.reasonCode === 'permission_denied'
    )) {
      try {
        const root = new URL(observation.watchedRootUrl);
        if (root.protocol === 'https:' || root.protocol === 'http:') {
          confirmedLink = new URL(`/wiki/${encodeURIComponent(observation.wikiNodeToken)}`, root.origin).href;
        }
      } catch { /* Keep the existing link when the root URL is invalid. */ }
    }
    const nextState: SyncState = keepFeishuPending
      ? 'feishu_pending'
      : this.nextStateForObservation(current, observation);
    const legacyStatus = this.legacyStatusForSyncState(nextState);

    const stmt = this.getStatement(`
      INSERT INTO documents (
        obj_token, wiki_node_token, obj_type, title, local_md_path,
        last_synced_modify_time, last_synced_at, status,
        parent_node_token, space_id, obj_edit_time,
        cloud_deleted, last_seen_at, observed_obj_edit_time,
        sync_state, watched_root_id, watched_root_url,
        missing_complete_count, last_sync_error_code, has_child, original_link
      ) VALUES (?, ?, ?, ?, '', '', '', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      ON CONFLICT(obj_token) DO UPDATE SET
        wiki_node_token = COALESCE(excluded.wiki_node_token, documents.wiki_node_token),
        obj_type = COALESCE(excluded.obj_type, documents.obj_type),
        title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE documents.title END,
        parent_node_token = CASE WHEN ? THEN excluded.parent_node_token
          ELSE COALESCE(excluded.parent_node_token, documents.parent_node_token) END,
        original_link = COALESCE(excluded.original_link, documents.original_link),
        space_id = COALESCE(excluded.space_id, documents.space_id),
        obj_edit_time = COALESCE(excluded.obj_edit_time, documents.obj_edit_time),
        observed_obj_edit_time = COALESCE(excluded.observed_obj_edit_time, documents.observed_obj_edit_time),
        sync_state = excluded.sync_state,
        status = excluded.status,
        watched_root_id = COALESCE(excluded.watched_root_id, documents.watched_root_id),
        watched_root_url = COALESCE(excluded.watched_root_url, documents.watched_root_url),
        custom_folder_id = CASE WHEN documents.custom_folder_id = ? THEN NULL ELSE documents.custom_folder_id END,
        has_child = excluded.has_child,
        last_seen_at = excluded.last_seen_at,
        missing_complete_count = 0,
        cloud_deleted = 0,
        last_sync_error_code = CASE
          WHEN excluded.sync_state IN ('error', 'feishu_pending') THEN documents.last_sync_error_code
          ELSE NULL
        END,
        pending_reason = CASE
          WHEN excluded.sync_state = 'synced' THEN NULL
          WHEN excluded.observed_obj_edit_time IS NOT NULL
               AND documents.synced_obj_edit_time IS NOT NULL
               AND excluded.observed_obj_edit_time > documents.synced_obj_edit_time THEN NULL
          ELSE documents.pending_reason
        END,
        updated_at = datetime('now')
    `);

    const observed = observation.observedObjEditTime ?? null;
    const write = () => stmt.run(
      observation.objToken,
      observation.wikiNodeToken || null,
      observation.objType,
      observation.title ?? '',
      legacyStatus,
      observation.parentNodeToken ?? null,
      observation.spaceId ?? null,
      observed,
      observation.lastSeenAt,
      observed,
      nextState,
      observation.watchedRootId || null,
      observation.watchedRootUrl ?? null,
      observation.hasChild ? 1 : 0,
      confirmedLink,
      verifiedWiki ? 1 : 0,
      options.adoptCustomFolderId ?? null,
    );
    if (releasePending) {
      this.db.transaction(() => {
        write();
        this.removeFeishuPending(observation.objToken);
      })();
    } else {
      write();
    }

    // The row was inserted/updated in the same synchronous connection, so a
    // follow-up lookup is stable and gives callers the exact resulting state.
    return this.getDocumentByObjToken(observation.objToken)!;
  }

  /**
   * Compatibility shim for v2-v4 callers. New code must call
   * recordCloudObservation so it cannot lose title/type/root metadata.
   */
  upsertDocumentSeen(input: {
    objToken: string;
    wikiNodeToken?: string | null;
    parentNodeToken?: string | null;
    spaceId?: string | null;
    objEditTime?: number | null;
    lastSeenAt: string;
  }): void {
    this.recordCloudObservation({
      objToken: input.objToken,
      wikiNodeToken: input.wikiNodeToken ?? '',
      objType: 'unknown',
      title: '',
      spaceId: input.spaceId ?? null,
      parentNodeToken: input.parentNodeToken ?? null,
      watchedRootId: '',
      watchedRootUrl: null,
      observedObjEditTime: input.objEditTime ?? null,
      hasChild: false,
      observationStatus: 'unavailable',
      lastSeenAt: input.lastSeenAt,
    });
  }

  /**
   * Commit the local sync baseline after the file transaction has succeeded.
   * P3's atomic coordinator owns the call site; keeping this operation
   * separate is what prevents detection from acknowledging unsaved content.
   */
  markDocumentSynced(input: {
    objToken: string;
    syncedObjEditTime: number | null;
    localMdPath?: string | null;
    localRelPath?: string | null;
    lastSyncedModifyTime?: string | null;
    lastSyncedAt?: string;
  }): void {
    const stmt = this.getStatement(`
      UPDATE documents
      SET
        synced_obj_edit_time = ?,
        sync_state = 'synced',
        status = 'synced',
        local_md_path = COALESCE(?, local_md_path),
        local_rel_path = COALESCE(?, local_rel_path),
        last_synced_modify_time = COALESCE(?, last_synced_modify_time),
        last_synced_at = COALESCE(?, last_synced_at),
        missing_complete_count = 0,
        cloud_deleted = 0,
        last_sync_error_code = NULL,
        pending_reason = NULL,
        updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    stmt.run(
      input.syncedObjEditTime,
      input.localMdPath ?? null,
      input.localRelPath ?? null,
      input.lastSyncedModifyTime ?? null,
      input.lastSyncedAt ?? new Date().toISOString(),
      input.objToken,
    );
  }

  /** Mark a failed write while preserving the last known synced baseline. */
  markDocumentSyncError(objToken: string, errorCode: string): void {
    const stmt = this.getStatement(`
      UPDATE documents
      SET sync_state = 'error', status = 'error', last_sync_error_code = ?,
          updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    stmt.run(errorCode, objToken);
  }

  // =========================================================================
  // P1-S3 引用图（source_references，设计 P1 §2.2/§2.3）
  // =========================================================================

  /**
   * 在当前事务/独立调用中替换一个源文档的全部引用出边：先删旧边、再批量
   * 插入新边（§2.2）。自包 db.transaction——从 SyncEngine 的提交事务内
   * 嵌套调用时降级为 savepoint，中止时随外层事务一起回滚（设计验收：
   * 同步提交失败时边与正文基线一致回滚）。
   *
   * edges 为零长度数组也是合法输入（该源已无引用），此时仅清空旧边。
   */
  replaceSourceReferences(
    srcObjToken: string,
    edges: ReadonlyArray<SourceReferenceInsert>,
  ): { deleted: number; inserted: number } {
    const nowIso = new Date().toISOString();
    const run = (): { deleted: number; inserted: number } => {
      const deleted = this.getStatement(
        'DELETE FROM source_references WHERE src_obj_token = ?',
      ).run(srcObjToken).changes;
      const insert = this.getStatement(`
        INSERT INTO source_references
          (src_obj_token, target_token, target_type, origin, kind, label, occurrences, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let inserted = 0;
      for (const edge of edges) {
        if (!edge || typeof edge.targetToken !== 'string' || edge.targetToken.length === 0) continue;
        const occurrences = Number.isFinite(edge.occurrences) && edge.occurrences > 0
          ? Math.floor(edge.occurrences)
          : 1;
        insert.run(
          srcObjToken,
          edge.targetToken,
          edge.targetType,
          edge.origin,
          edge.kind,
          edge.title ?? null,
          occurrences,
          nowIso,
        );
        inserted += 1;
      }
      return { deleted, inserted };
    };
    return this.db.transaction(run)();
  }

  /** 删除一个源的全部引用出边（生命周期钩：源行硬删/本地基线清除时同事务调用）。 */
  deleteSourceReferencesBySrc(objToken: string): number {
    return this.getStatement('DELETE FROM source_references WHERE src_obj_token = ?')
      .run(objToken).changes;
  }

  /** 按源查出边（出链）。occurrences 降序，确定性排序便于断言/展示。 */
  listSourceReferencesBySrc(objToken: string): SourceReferenceRow[] {
    const rows = this.getStatement(`
      SELECT src_obj_token, target_token, target_type, origin, kind, label, occurrences, updated_at
      FROM source_references
      WHERE src_obj_token = ?
      ORDER BY occurrences DESC, target_token, kind, origin
    `).all(objToken) as Array<Record<string, unknown>>;
    return rows.map((row) => mapReferenceRow(row));
  }

  /**
   * 按目标查入边（被引用关系，§2.3）。入链按 obj_token 与 wiki_node_token
   * 两个键取并集（外部可能用任一种 URL 引用它），由调用方传入双键；
   * 返回行附源文档 title/local_rel_path（源行已删时为 null——入边保留）。
   */
  listSourceReferencesByTarget(targetTokens: ReadonlyArray<string>): IncomingReferenceRow[] {
    const tokens = [...new Set(
      (targetTokens ?? []).filter((token): token is string => typeof token === 'string' && token.length > 0),
    )];
    if (tokens.length === 0) return [];
    const placeholders = tokens.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT sr.src_obj_token, sr.target_token, sr.target_type, sr.origin, sr.kind,
             sr.label, sr.occurrences, sr.updated_at,
             d.title AS src_title, d.local_rel_path AS src_local_rel_path
      FROM source_references sr
      LEFT JOIN documents d ON d.obj_token = sr.src_obj_token
      WHERE sr.target_token IN (${placeholders})
      ORDER BY sr.occurrences DESC, sr.src_obj_token, sr.kind, sr.origin
    `).all(...tokens) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      ...mapReferenceRow(row),
      srcTitle: typeof row.src_title === 'string' ? row.src_title : null,
      srcLocalRelPath: typeof row.src_local_rel_path === 'string' ? row.src_local_rel_path : null,
    }));
  }

  /** target_token → 入边计数（列表徽标准备；双键并集由调用方汇总）。 */
  countSourceReferencesByTarget(): Map<string, number> {
    const rows = this.getStatement(
      'SELECT target_token, COUNT(*) AS n FROM source_references GROUP BY target_token',
    ).all() as Array<{ target_token: string; n: number }>;
    const out = new Map<string, number>();
    for (const row of rows) out.set(row.target_token, Number(row.n) || 0);
    return out;
  }

  // =========================================================================
  // P2-S4 评论溯源（source_comments + source_comment_meta，设计 §5.1）
  // =========================================================================

  /**
   * 在当前事务/独立调用中替换一个源文档的全部评论：先删该源旧评论与
   * meta、再批量插入新评论并写 meta（先删后插，重同步替换而非累积）。
   * 与 replaceSourceReferences 同款自包 db.transaction——从 SyncEngine 的
   * 提交事务内嵌套调用时降级为 savepoint，中止时随外层事务一起回滚。
   *
   * comments 为零长度数组也是合法输入（该源没有评论，meta 记 total=0
   * ——与「从未采集」的无 meta 行区分）；truncated 来自 comments.tips
   * 存在性（云端截断如实标注，不补全）。
   */
  replaceSourceComments(
    srcObjToken: string,
    comments: ReadonlyArray<SourceCommentInsert>,
    meta: { truncated: boolean },
  ): { deleted: number; inserted: number } {
    const nowIso = new Date().toISOString();
    const run = (): { deleted: number; inserted: number } => {
      const deleted = this.getStatement(
        'DELETE FROM source_comments WHERE src_obj_token = ?',
      ).run(srcObjToken).changes;
      this.getStatement('DELETE FROM source_comment_meta WHERE src_obj_token = ?')
        .run(srcObjToken);
      const insert = this.getStatement(`
        INSERT INTO source_comments
          (src_obj_token, comment_ref, text, quote, author, created_at_cloud, solved, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let inserted = 0;
      const seenRefs = new Set<string>();
      for (const comment of comments) {
        if (!comment || typeof comment.commentRef !== 'string' || comment.commentRef.length === 0) continue;
        if (typeof comment.text !== 'string' || comment.text.length === 0) continue;
        if (seenRefs.has(comment.commentRef)) continue; // 主键去重，首次为准（与解析层一致）
        seenRefs.add(comment.commentRef);
        insert.run(
          srcObjToken,
          comment.commentRef,
          comment.text,
          comment.quote ?? null,
          comment.author ?? null,
          comment.createdAtCloud ?? null,
          comment.solved === true ? 1 : comment.solved === false ? 0 : null,
          nowIso,
        );
        inserted += 1;
      }
      this.getStatement(`
        INSERT INTO source_comment_meta (src_obj_token, total, truncated, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(srcObjToken, inserted, meta.truncated ? 1 : 0, nowIso);
      return { deleted, inserted };
    };
    return this.db.transaction(run)();
  }

  /** 删除一个源的全部评论与 meta（生命周期钩：源行硬删/本地基线清除时同事务调用）。 */
  deleteSourceCommentsBySrc(objToken: string): { comments: number; meta: number } {
    const run = (): { comments: number; meta: number } => {
      const comments = this.getStatement('DELETE FROM source_comments WHERE src_obj_token = ?')
        .run(objToken).changes;
      const meta = this.getStatement('DELETE FROM source_comment_meta WHERE src_obj_token = ?')
        .run(objToken).changes;
      return { comments, meta };
    };
    return this.db.transaction(run)();
  }

  /** 按源查评论（comment_ref 升序，确定性排序便于断言/展示）。 */
  listSourceCommentsBySrc(objToken: string): SourceCommentRow[] {
    const rows = this.getStatement(`
      SELECT src_obj_token, comment_ref, text, quote, author, created_at_cloud, solved, updated_at
      FROM source_comments
      WHERE src_obj_token = ?
      ORDER BY comment_ref
    `).all(objToken) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      srcObjToken: String(row.src_obj_token),
      commentRef: String(row.comment_ref),
      text: String(row.text ?? ''),
      quote: typeof row.quote === 'string' ? row.quote : null,
      author: typeof row.author === 'string' ? row.author : null,
      createdAtCloud: typeof row.created_at_cloud === 'string' ? row.created_at_cloud : null,
      solved: row.solved === 1 ? true : row.solved === 0 ? false : null,
      updatedAt: String(row.updated_at),
    }));
  }

  /** 按源查采集 meta；无行 = 从未采集（非 docx 或未同步过）。 */
  getSourceCommentMeta(objToken: string): SourceCommentMetaRow | null {
    const row = this.getStatement(`
      SELECT src_obj_token, total, truncated, updated_at
      FROM source_comment_meta
      WHERE src_obj_token = ?
    `).get(objToken) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      srcObjToken: String(row.src_obj_token),
      total: Number(row.total) || 0,
      truncated: Number(row.truncated) === 1,
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Move a non-retryable cloud-side issue into the durable Feishu queue.
   * This is intentionally a local state transition only: the application
   * never attempts to grant itself access, revive a deleted cloud page, or
   * change a cloud object's type.
   */
  recordFeishuPending(input: {
    objToken: string;
    title: string;
    watchedRootId?: string | null;
    reasonCode: SyncFailureReasonCode;
    error: string;
    suggestedResolution: string;
    repairAction: SyncRepairAction;
  }): void {
    const now = new Date().toISOString();
    const insertPending = this.getStatement(`
      INSERT INTO feishu_pending_items (
        obj_token, title, watched_root_id, reason_code, error,
        suggested_resolution, repair_action, created_at, updated_at,
        recheck_requested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(obj_token) DO UPDATE SET
        title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE feishu_pending_items.title END,
        watched_root_id = COALESCE(excluded.watched_root_id, feishu_pending_items.watched_root_id),
        reason_code = excluded.reason_code,
        error = excluded.error,
        suggested_resolution = excluded.suggested_resolution,
        repair_action = excluded.repair_action,
        updated_at = excluded.updated_at,
        recheck_requested_at = NULL
    `);
    const markDocument = this.getStatement(`
      UPDATE documents
      SET sync_state = 'feishu_pending', status = 'error',
          last_sync_error_code = ?, updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    const tx = this.db.transaction(() => {
      insertPending.run(
        input.objToken,
        input.title,
        input.watchedRootId ?? null,
        input.reasonCode,
        input.error,
        input.suggestedResolution,
        input.repairAction,
        now,
        now,
      );
      markDocument.run(input.reasonCode, input.objToken);
    });
    tx();
  }

  /** Read the queue used by the Sync view's “飞书侧待处理” panel. */
  listFeishuPending(watchedRootIds?: string[]): FeishuPendingItem[] {
    const ids = (watchedRootIds ?? []).filter((id) => typeof id === 'string' && id.trim());
    const where = ids.length > 0
      ? `WHERE watched_root_id IN (${ids.map(() => '?').join(', ')})`
      : '';
    const rows = this.db.prepare(`
      SELECT * FROM feishu_pending_items
      ${where}
      ORDER BY updated_at DESC, title COLLATE NOCASE ASC
    `).all(...ids) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRowToFeishuPendingItem(row));
  }

  /**
   * Explicitly permit one recovery traversal.  The rows remain queued until
   * a later observation is actually readable; a still-restricted/deleted
   * document therefore does not fall back into the recurring change list.
   */
  requestFeishuPendingRecheck(watchedRootIds?: string[]): number {
    const ids = (watchedRootIds ?? []).filter((id) => typeof id === 'string' && id.trim());
    const now = new Date().toISOString();
    const where = ids.length > 0
      ? `WHERE watched_root_id IN (${ids.map(() => '?').join(', ')})`
      : '';
    const result = this.db.prepare(`
      UPDATE feishu_pending_items
      SET recheck_requested_at = ?, updated_at = ?
      ${where}
    `).run(now, now, ...ids);
    return result.changes;
  }

  private getFeishuPendingByObjToken(objToken: string): FeishuPendingItem | null {
    const row = this.getStatement(`
      SELECT * FROM feishu_pending_items WHERE obj_token = ?
    `).get(objToken) as Record<string, unknown> | undefined;
    return row ? this.mapRowToFeishuPendingItem(row) : null;
  }

  private removeFeishuPending(objToken: string): void {
    this.getStatement('DELETE FROM feishu_pending_items WHERE obj_token = ?').run(objToken);
  }

  /**
   * Record a single absence after a COMPLETE traversal. The first complete
   * miss is intentionally observational; only the second becomes a deletion
   * candidate. Nothing here performs a delete or hides the local document.
   */
  recordCompleteTraversalMiss(objToken: string, timestamp: string): DocumentRecord | null {
    const current = this.getDocumentByObjToken(objToken);
    if (!current) return null;
    const state = current.syncState ?? this.legacyStateFromRecord(current);
    if (
      state === 'pending_added' ||
      state === 'restricted' ||
      state === 'feishu_pending' ||
      state === 'deleted_confirmed'
    ) {
      return current;
    }

    const nextCount = (current.missingCompleteCount ?? 0) + 1;
    const nextState: SyncState = nextCount >= 2 ? 'missing_candidate' : state;
    const stmt = this.getStatement(`
      UPDATE documents
      SET missing_complete_count = ?, sync_state = ?, status = ?,
          last_seen_at = ?, updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    stmt.run(nextCount, nextState, this.legacyStatusForSyncState(nextState), timestamp, objToken);
    return this.getDocumentByObjToken(objToken);
  }

  listMissingCandidates(): DocumentRecord[] {
    const rows = this.getStatement(`
      SELECT * FROM documents
      WHERE sync_state = 'missing_candidate'
      ORDER BY last_seen_at ASC, title ASC
    `).all() as any[];
    return rows.map((row) => this.mapRowToDocumentRecord(row));
  }

  /**
   * Finalize a deletion candidate only after an explicit user/API confirmation.
   * Returns false when the record is not currently a candidate, making the
   * transition idempotent and preventing a stale UI from deleting a revived
   * document.
   */
  confirmMissingCandidateDeletion(objToken: string, timestamp: string): boolean {
    const result = this.getStatement(`
      UPDATE documents
      SET sync_state = 'deleted_confirmed', cloud_deleted = 1,
          last_seen_at = ?, updated_at = datetime('now')
      WHERE obj_token = ? AND sync_state = 'missing_candidate'
    `).run(timestamp, objToken);
    return result.changes === 1;
  }

  /**
   * Legacy/manual soft-delete helper. Traversal code must use
   * recordCompleteTraversalMiss + confirmMissingCandidateDeletion instead.
   */
  markCloudDeleted(objToken: string, timestamp: string): void {
    const stmt = this.getStatement(`
      UPDATE documents
      SET cloud_deleted = 1, sync_state = 'deleted_confirmed',
          status = 'changed', last_seen_at = ?, updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    stmt.run(timestamp, objToken);
  }

  /**
   * 清理「本地文件已被手动删除」的残留行（2026-09）：
   * 用户在文件系统直接删除 .md 后，documents 行仍在——视图树出现无法
   * 消失的残留节点。全量扫描时对每行校验 local_rel_path 指向的文件
   * 是否存在，不存在则硬删该行（sheet_sheets 随 FK 级联）。
   *
   * 边界约束：
   * - 只处理 cloud_deleted=0 的活行——回收站（deleted_confirmed）行
   *   的文件已被移入 .trash-bin/，不在原路径属正常，不得误删；
   * - 只处理 local_rel_path 非空的行（云端身份未落盘的行不动）；
   * - 路径必须仍在 rootDir 内（assertInsideRoot 语义，防异常数据越界）。
   *
   * 后续闭环：结构树成员被清理后，下一次检测会把云端节点判为本地缺失
   * 的新增项报到变更列表，用户可勾选重新同步恢复；云端也已删除的则
   * 永久干净。归档行同理从归档检测的已知集合消失。
   */
  pruneMissingLocalDocs(rootDir: string): { scanned: number; pruned: number; prunedTokens: string[]; prunedSheets: number; prunedDirectories: number } {
    const empty = { scanned: 0, pruned: 0, prunedTokens: [] as string[], prunedSheets: 0, prunedDirectories: 0 };
    // 根不存在/不可读不能解释为整库删除（例如移动硬盘未挂载）。
    try { if (!rootDir || !fs.statSync(rootDir).isDirectory()) return empty; fs.readdirSync(rootDir); } catch { return empty; }
    const { rows, dirs } = this.loadPruneCandidates();
    const inspect = createLocalPathInspector(rootDir);
    const tokens = rows.filter((row) => {
      if (!this.isPruneEligibleRow(row)) return false;
      const target = path.isAbsolute(row.local_md_path) ? row.local_md_path : row.local_rel_path || row.local_md_path;
      const state = inspect(target);
      // 旧库根下的绝对路径记录不能随切换库根被误删。
      if (path.isAbsolute(row.local_md_path) && state === 'unsafe') return false;
      return state === 'missing';
    }).map((row) => row.obj_token);
    const missingDirs = dirs.filter((dir) => inspect(dir.localPath, 'directory') === 'missing');
    return this.applyPruneMissingLocalDocs(rows.length, tokens, missingDirs);
  }

  /** 异步巡检磁盘路径，避免每 10 秒后台目录核查阻塞事件循环。 */
  async pruneMissingLocalDocsAsync(rootDir: string): Promise<{ scanned: number; pruned: number; prunedTokens: string[]; prunedSheets: number; prunedDirectories: number }> {
    const empty = { scanned: 0, pruned: 0, prunedTokens: [] as string[], prunedSheets: 0, prunedDirectories: 0 };
    try {
      if (!rootDir || !(await fs.promises.stat(rootDir)).isDirectory()) return empty;
      await fs.promises.readdir(rootDir);
    } catch { return empty; }
    const { rows, dirs } = this.loadPruneCandidates();
    const inspect = await createLocalPathInspectorAsync(rootDir);
    const tokens: string[] = [];
    for (const row of rows) {
      if (!this.isPruneEligibleRow(row)) continue;
      const target = path.isAbsolute(row.local_md_path) ? row.local_md_path : row.local_rel_path || row.local_md_path;
      const state = await inspect(target);
      if (path.isAbsolute(row.local_md_path) && state === 'unsafe') continue;
      if (state === 'missing') tokens.push(row.obj_token);
    }
    const missingDirs: ReturnType<LocalMapStore['getAllLocalDirs']> = [];
    for (const dir of dirs) {
      if ((await inspect(dir.localPath, 'directory')) === 'missing') missingDirs.push(dir);
    }
    return this.applyPruneMissingLocalDocs(rows.length, tokens, missingDirs);
  }

  private loadPruneCandidates() {
    const rows = this.db.prepare(`SELECT obj_token, local_rel_path, local_md_path, status, sync_state,
      synced_obj_edit_time, last_synced_at FROM documents WHERE cloud_deleted = 0
      AND (COALESCE(local_rel_path, '') != '' OR COALESCE(local_md_path, '') != '')`).all() as Array<{
        obj_token: string; local_rel_path: string | null; local_md_path: string; status: string;
        sync_state: string; synced_obj_edit_time: number | null; last_synced_at: string;
      }>;
    const dirs = this.getAllLocalDirs();
    return { rows, dirs };
  }

  private isPruneEligibleRow(row: { status: string; sync_state: string; synced_obj_edit_time: number | null; last_synced_at: string }): boolean {
    return row.status === 'synced' || row.sync_state === 'synced' || row.synced_obj_edit_time != null
      || (Number.isFinite(Date.parse(row.last_synced_at)) && Date.parse(row.last_synced_at) > 0);
  }

  private hasOrphanPruneRows(): boolean {
    return Boolean(
      this.getStatement('SELECT 1 FROM sheet_sheets WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = sheet_obj_token) LIMIT 1').get()
      || this.getStatement('SELECT 1 FROM source_references WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = src_obj_token) LIMIT 1').get()
      || this.getStatement('SELECT 1 FROM source_comments WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = src_obj_token) LIMIT 1').get()
      || this.getStatement('SELECT 1 FROM source_comment_meta WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = src_obj_token) LIMIT 1').get(),
    );
  }

  private applyPruneMissingLocalDocs(
    scanned: number,
    tokens: string[],
    missingDirs: ReturnType<LocalMapStore['getAllLocalDirs']>,
  ): { scanned: number; pruned: number; prunedTokens: string[]; prunedSheets: number; prunedDirectories: number } {
    if (tokens.length === 0 && missingDirs.length === 0 && !this.hasOrphanPruneRows()) {
      return { scanned, pruned: 0, prunedTokens: [], prunedSheets: 0, prunedDirectories: 0 };
    }
    return this.db.transaction(() => {
      const removeSheets = this.getStatement('DELETE FROM sheet_sheets WHERE sheet_obj_token = ?');
      const removeDoc = this.getStatement('DELETE FROM documents WHERE obj_token = ?');
      const removeRefs = this.getStatement('DELETE FROM source_references WHERE src_obj_token = ?');
      // P2-S4：评论与 meta 随源行删除同事务清理（同款生命周期语义）。
      const removeComments = this.getStatement('DELETE FROM source_comments WHERE src_obj_token = ?');
      const removeCommentMeta = this.getStatement('DELETE FROM source_comment_meta WHERE src_obj_token = ?');
      let prunedSheets = 0;
      for (const token of tokens) {
        prunedSheets += removeSheets.run(token).changes;
        removeRefs.run(token);
        removeComments.run(token);
        removeCommentMeta.run(token);
        removeDoc.run(token);
      }
      // 修复旧清理留下的孤立表格索引，不依赖SQLite FK开关。
      prunedSheets += this.db.prepare('DELETE FROM sheet_sheets WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = sheet_obj_token)').run().changes;
      // P1-S3：防御式清理无源行的引用出边（同款 NOT EXISTS 语义）。
      this.db.prepare('DELETE FROM source_references WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = src_obj_token)').run();
      // P2-S4：同款防御式清理孤立评论与 meta。
      this.db.prepare('DELETE FROM source_comments WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = src_obj_token)').run();
      this.db.prepare('DELETE FROM source_comment_meta WHERE NOT EXISTS (SELECT 1 FROM documents WHERE obj_token = src_obj_token)').run();
      const removeDir = this.getStatement('DELETE FROM localDirs WHERE local_path = ?');
      for (const dir of missingDirs) removeDir.run(dir.localPath);
      return { scanned, pruned: tokens.length, prunedTokens: tokens, prunedSheets, prunedDirectories: missingDirs.length };
    })();
  }

  /** 清除本地成功基线；有效上级/屏蔽身份保留拓扑，供后续待同步或解除屏蔽使用。 */
  clearLocalDocument(objToken: string, options: { pending: boolean; blockRoot?: string; deletedRoot?: string; watchedRootId?: string; watchedRootUrl?: string }): void {
    this.db.transaction(() => {
      const doc = this.getDocumentByObjToken(objToken);
      if (!doc) return;
      if (options.deletedRoot) this.markLocalSourceDeleted(options.deletedRoot, doc);
      if (options.blockRoot) this.db.prepare(`INSERT OR REPLACE INTO sync_blocklist
        (knowledge_root,obj_token,title,wiki_node_token,blocked_at) VALUES (?,?,?,?,?)`)
        .run(this.kbSourceRootKey(options.blockRoot), objToken, doc.title, doc.wikiNodeToken ?? null, new Date().toISOString());
      if (!options.pending && (!options.blockRoot || doc.customFolderId)) { this.deleteDocumentByToken(objToken); return; }
      this.db.prepare('DELETE FROM sheet_sheets WHERE sheet_obj_token=?').run(objToken);
      // P1-S3：本地正文基线被清除（移出/屏蔽后重挂 pending）→ 引用出边
      // 同删；下次成功同步自然重算（边与当前本地正文一致，§2.2）。
      this.db.prepare('DELETE FROM source_references WHERE src_obj_token=?').run(objToken);
      // P2-S4：评论同理随基线清除（评论只在同步时采集；下次成功同步
      // 自然重采）。
      this.db.prepare('DELETE FROM source_comments WHERE src_obj_token=?').run(objToken);
      this.db.prepare('DELETE FROM source_comment_meta WHERE src_obj_token=?').run(objToken);
      this.db.prepare(`UPDATE documents SET local_md_path='',local_rel_path=NULL,last_synced_at='',last_synced_modify_time='',
        synced_obj_edit_time=NULL,status='changed',sync_state='pending_added',pending_reason='local_deleted',
        last_sync_error_code=NULL,missing_complete_count=0,
        watched_root_id=COALESCE(?,watched_root_id),watched_root_url=COALESCE(?,watched_root_url),updated_at=datetime('now') WHERE obj_token=?`)
        .run(options.watchedRootId ?? null, options.watchedRootUrl ?? null, objToken);
    })();
  }

  /** 只屏蔽同步检测，保留已有本地文件与成功基线。 */
  blockSyncSources(root: string, documents: DocumentRecord[]): void {
    const insert = this.db.prepare('INSERT OR REPLACE INTO sync_blocklist (knowledge_root,obj_token,title,wiki_node_token,blocked_at) VALUES (?,?,?,?,?)');
    const key = this.kbSourceRootKey(root);
    this.db.transaction(() => { for (const doc of documents) insert.run(key, doc.objToken, doc.title, doc.wikiNodeToken ?? null, new Date().toISOString()); })();
  }
  clearLocalDocuments(items: Array<{ objToken: string; pending: boolean; blockRoot?: string; deletedRoot?: string; watchedRootId?: string; watchedRootUrl?: string }>): void {
    this.db.transaction(() => { for (const item of items) this.clearLocalDocument(item.objToken, item); })();
  }

  listSyncBlockedSources(root: string): Array<{ objToken: string; title: string; wikiNodeToken: string | null; blockedAt: string }> {
    return (this.db.prepare('SELECT obj_token,title,wiki_node_token,blocked_at FROM sync_blocklist WHERE knowledge_root=? ORDER BY blocked_at DESC,obj_token')
      .all(this.kbSourceRootKey(root)) as any[]).map((row) => ({ objToken: row.obj_token, title: row.title, wikiNodeToken: row.wiki_node_token, blockedAt: row.blocked_at }));
  }
  isSyncBlocked(root: string, token: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sync_blocklist WHERE knowledge_root=? AND obj_token=?').get(this.kbSourceRootKey(root), token);
  }
  removeSyncBlockedSources(root: string, tokens: string[]): number {
    const remove = this.db.prepare('DELETE FROM sync_blocklist WHERE knowledge_root=? AND obj_token=?');
    return this.db.transaction(() => [...new Set(tokens)].reduce((sum, token) => sum + remove.run(this.kbSourceRootKey(root), token).changes, 0))();
  }

  /** 多源清理的元数据提交；文件移动由调用者先完成，异常时整体回滚。 */
  deleteDocumentsByTokens(tokens: string[]): number {
    return this.db.transaction(() => tokens.reduce((sum, token) => sum + Number(this.deleteDocumentByToken(token)), 0))();
  }

  /**
   * 手动删除节点（2026-09）：硬删任意 documents 行（不限制 sync_state），
   * 并手动级联删除 sheet_sheets 子表——better-sqlite3 默认不启用 FK
   * enforcement，不能依赖 migration_v2 的 FK 约束，显式删才可靠。
   * 返回是否实际删除了行（false = 行本就不存在，幂等友好）。
   */
  deleteDocumentByToken(objToken: string): boolean {
    const deleteSheets = this.getStatement('DELETE FROM sheet_sheets WHERE sheet_obj_token = ?');
    const deleteDoc = this.getStatement('DELETE FROM documents WHERE obj_token = ?');
    const tx = this.db.transaction(() => {
      // P1-S3（设计 §2.2 生命周期）：源行硬删时同事务删除引用出边；
      // 作为 target 的入边保留（指向已不存在文档是真实信息）。
      this.deleteSourceReferencesBySrc(objToken);
      // P2-S4：评论与 meta 随源行硬删同事务清理（孤儿数据防御）。
      this.deleteSourceCommentsBySrc(objToken);
      deleteSheets.run(objToken);
      const info = deleteDoc.run(objToken);
      return info.changes > 0;
    });
    return tx();
  }

  /**
   * 2026-09-04 watchedRoot 删除级联清理：同步根 URL 从配置移除后，其
   * documents / sheet_sheets / feishu_pending_items / localDirs 数据全部
   * 清除——否则树面板把这些残留行归到「未分类」组，无法清理
   * （实测主上反馈）。事务内显式级联（不依赖 FK enforcement，理由同
   * deleteDocumentByToken）。幂等：重复调用返回零计数。
   *
   * 注意：只清 DB，不动本地文件——磁盘上 <localDir>/ 的残留由
   * 「孤立文件清理」（orphan-files）手动点击处理，避免静默删文件。
   */
  purgeWatchedRootData(watchedRootUrl: string, watchedRootId: string | null): {
    documents: number;
    sheets: number;
    pendingItems: number;
    localDirs: number;
  } {
    const deleteSheetsByRoot = this.getStatement(
      'DELETE FROM sheet_sheets WHERE sheet_obj_token IN (SELECT obj_token FROM documents WHERE watched_root_url = ?)'
    );
    // P1-S3：同步根移除时级联清理引用出边（子查询依赖 documents 行尚在，
    // 必须先于 deleteDocs 执行；入边按设计保留）。
    const deleteRefsByRoot = this.getStatement(
      'DELETE FROM source_references WHERE src_obj_token IN (SELECT obj_token FROM documents WHERE watched_root_url = ?)'
    );
    // P2-S4：评论与 meta 同步根移除时级联清理（同款子查询先行语义）。
    const deleteCommentsByRoot = this.getStatement(
      'DELETE FROM source_comments WHERE src_obj_token IN (SELECT obj_token FROM documents WHERE watched_root_url = ?)'
    );
    const deleteCommentMetaByRoot = this.getStatement(
      'DELETE FROM source_comment_meta WHERE src_obj_token IN (SELECT obj_token FROM documents WHERE watched_root_url = ?)'
    );
    const deletePending = this.getStatement(
      'DELETE FROM feishu_pending_items WHERE watched_root_id = ?'
    );
    const deleteDocs = this.getStatement('DELETE FROM documents WHERE watched_root_url = ?');
    const deleteLocalDirs = this.getStatement('DELETE FROM localDirs WHERE watched_root_url = ?');

    const tx = this.db.transaction(() => {
      // 子查询依赖 documents 行尚未删除，必须先于 deleteDocs 执行。
      const sheets = deleteSheetsByRoot.run(watchedRootUrl).changes;
      deleteRefsByRoot.run(watchedRootUrl);
      deleteCommentsByRoot.run(watchedRootUrl);
      deleteCommentMetaByRoot.run(watchedRootUrl);
      const pendingItems = watchedRootId
        ? deletePending.run(watchedRootId).changes
        : 0;
      const documents = deleteDocs.run(watchedRootUrl).changes;
      const localDirs = deleteLocalDirs.run(watchedRootUrl).changes;
      return { documents, sheets, pendingItems, localDirs };
    });
    return tx();
  }

  /**
   * Restore a previously cloud-deleted document: clear the soft-delete
   * flag so the row is treated as live again. Used by the trash-bin UI
   * when the user chooses to keep a doc locally (e.g. the cloud delete
   * was a mistake).
   */
  restoreCloudDeleted(objToken: string): void {
    const stmt = this.getStatement(`
      UPDATE documents
      SET cloud_deleted = 0,
          sync_state = CASE
            WHEN sync_state = 'deleted_confirmed' THEN 'missing_candidate'
            ELSE sync_state
          END,
          updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    stmt.run(objToken);
  }

  /**
   * Hard-delete a document row from SQLite. Used by the trash-bin UI
   * when the user chooses permanent cleanup; the caller is responsible
   * for fs.unlink'ing the local .md (and optionally moving it to
   * .trash-bin/ first). Cascade deletes associated sheet_sheets rows
   * via the FK constraint declared in migration_v2.sql.
   */
  purgeCloudDeleted(objToken: string): void {
    const tx = this.db.transaction(() => {
      const info = this.getStatement(`
        DELETE FROM documents
        WHERE obj_token = ? AND sync_state = 'deleted_confirmed'
      `).run(objToken);
      // P1-S3：仅当行确实被硬删时才同步删引用出边（未删行保留其边）。
      if (info.changes > 0) this.deleteSourceReferencesBySrc(objToken);
    });
    tx();
  }

  /**
   * List all cloud-deleted documents (for the trash-bin UI panel).
   * Ordered by last_seen_at desc so the most-recently-flagged items
   * surface first.
   */
  listCloudDeleted(): DocumentRecord[] {
    const stmt = this.getStatement(`
      SELECT * FROM documents
      WHERE cloud_deleted = 1
      ORDER BY last_seen_at DESC, updated_at DESC
    `);
    const rows = stmt.all() as any[];
    return rows.map((row) => this.mapRowToDocumentRecord(row));
  }

  /**
   * User-driven local sort order update (decision 5: local-only drag reorder).
   * Accepts a parent scope + ordered obj_tokens; assigns 0..N as the
   * local_sort_order of each child. Rows whose parent doesn't match are
   * rejected by the caller (P2 reorder API).
   *
   * Note: parent_node_token may be NULL for top-level nodes; we handle both
   * by binding the same parentToken value (NULL or string) to the WHERE.
   */
  setSortOrder(parentNodeToken: string | null, orderedObjTokens: string[]): number {
    if (orderedObjTokens.length === 0) return 0;
    const update = this.db.transaction((tokens: string[]) => {
      const stmt = this.db.prepare(`
        UPDATE documents
        SET local_sort_order = ?, updated_at = datetime('now')
        WHERE obj_token = ? AND parent_node_token IS ?
      `);
      let updated = 0;
      tokens.forEach((tok, idx) => {
        const r = stmt.run(idx, tok, parentNodeToken);
        updated += r.changes;
      });
      return updated;
    });
    return update(orderedObjTokens);
  }

  /**
   * Upsert a sub-sheet mapping row (sheet_sheets table).
   * PK is (sheet_obj_token, sheet_id).
   */
  upsertSheetSheet(record: {
    sheetObjToken: string;
    sheetId: string;
    sheetTitle: string;
    localCsvPath: string;
    localMdPath?: string | null;
    lastSyncedModifyTime?: string | null;
    status?: 'synced' | 'changed' | 'error' | 'placeholder';
  }): void {
    const stmt = this.getStatement(`
      INSERT INTO sheet_sheets (
        sheet_obj_token, sheet_id, sheet_title, local_csv_path,
        local_md_path, last_synced_modify_time, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sheet_obj_token, sheet_id) DO UPDATE SET
        sheet_title = excluded.sheet_title,
        local_csv_path = excluded.local_csv_path,
        local_md_path = COALESCE(excluded.local_md_path, sheet_sheets.local_md_path),
        last_synced_modify_time = COALESCE(excluded.last_synced_modify_time, sheet_sheets.last_synced_modify_time),
        status = excluded.status,
        updated_at = datetime('now')
    `);

    stmt.run(
      record.sheetObjToken,
      record.sheetId,
      record.sheetTitle,
      record.localCsvPath,
      record.localMdPath ?? null,
      record.lastSyncedModifyTime ?? null,
      record.status ?? 'synced',
    );
  }

  /**
   * List all sub-sheet rows for a given workbook obj_token.
   */
  getSheetSheets(sheetObjToken: string): Array<{
    sheet_obj_token: string;
    sheet_id: string;
    sheet_title: string;
    local_csv_path: string;
    local_md_path: string | null;
    last_synced_modify_time: string | null;
    status: string;
    created_at: string;
    updated_at: string;
  }> {
    const stmt = this.getStatement(`
      SELECT * FROM sheet_sheets WHERE sheet_obj_token = ? ORDER BY sheet_id
    `);
    return stmt.all(sheetObjToken) as any[];
  }

  /**
   * Log a sync operation
   */
  logSync(result: SyncResult): void {
    const stmt = this.getStatement(`
      INSERT INTO sync_log (
        sync_id, started_at, completed_at, success_count, error_count, duration
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      this.generateSyncId(),
      result.startedAt,
      result.completedAt,
      result.syncedDocuments.length,
      result.failedDocuments.length,
      result.duration
    );
  }

  /**
   * Run a group of writes in one SQLite transaction.
   * Used by SyncEngine so sheet_sheets + markDocumentSynced either both
   * commit or both roll back (Gate 3 file/DB linkage).
   */
  withTransaction<T>(fn: () => T): T {
    const tx = this.db.transaction(fn);
    return tx();
  }

  /**
   * Close database connection
   */
  close(): void {
    // Clear statement cache
    this.statements.clear();
    this.db.close();
    console.info('[LocalMapStore] Database connection closed');
  }

  /**
   * Get or prepare a statement (cached for performance)
   */
  private getStatement(sql: string): Database.Statement {
    if (!this.statements.has(sql)) {
      this.statements.set(sql, this.db.prepare(sql));
    }
    return this.statements.get(sql)!;
  }

  /** Map v5 state to the legacy constrained status column. */
  private legacyStatusForSyncState(state: SyncState): DocumentRecord['status'] {
    switch (state) {
      case 'synced':
        return 'synced';
      case 'restricted':
        return 'placeholder';
      case 'feishu_pending':
        return 'error';
      case 'error':
        return 'error';
      case 'pending_added':
      case 'pending_modified':
      case 'missing_candidate':
      case 'deleted_confirmed':
        return 'changed';
    }
  }

  /** Conservative interpretation used only when reading a pre-v5-like row. */
  private legacyStateFromRecord(record: DocumentRecord): SyncState {
    if (record.cloudDeleted === 1) return 'missing_candidate';
    if (record.status === 'error') return 'error';
    if (record.status === 'placeholder') {
      return record.cloudMatch === 'restricted' ? 'restricted' : 'pending_added';
    }
    if (record.status === 'changed') return 'pending_modified';
    return 'synced';
  }

  /**
   * State transition for an observation. It deliberately never changes
   * syncedObjEditTime; that field belongs to markDocumentSynced only.
   */
  private nextStateForObservation(
    current: DocumentRecord | null,
    observation: CloudNodeObservation,
  ): SyncState {
    if (!current) {
      return observation.observationStatus === 'restricted'
        ? 'restricted'
        : 'pending_added';
    }

    const currentState = current.syncState ?? this.legacyStateFromRecord(current);
    if (observation.observationStatus === 'restricted') {
      return 'restricted';
    }

    // A transient detail failure still refreshes visible hierarchy metadata,
    // but it must not acknowledge, downgrade or fabricate a sync result.
    if (observation.observationStatus === 'unavailable') {
      return currentState;
    }

    if (currentState === 'pending_added' || currentState === 'pending_modified' || currentState === 'error') {
      return currentState;
    }

    const observed = observation.observedObjEditTime;
    const synced = current.syncedObjEditTime ?? null;
    const hasLocalContent = current.localMdPath.trim().length > 0;

    // pending_reason hold（media-gap 持久标记）：带 pending_reason 的行是
    // 因本地补齐信号（而非云端编辑）而 pending 的。基线相等的常规轮询
    // 观测不得把它洗回 synced；只有同步提交（markDocumentSynced）、
    // 真实新云端编辑或归档所有权变更会清空标记。正常 pending 行在上方
    // sticky 分支已提前返回，这里的守卫覆盖状态被其他写入点
    // （error/restricted/feishu_pending 恢复路径）移走后标记仍然存活的行。
    const hasNewerCloudEdit = observed != null && synced != null && observed > synced;
    const holdPendingReason = current.pendingReason != null && !hasNewerCloudEdit;

    // A queue row is normally handled before this method. This fallback
    // covers an interrupted migration/manual database repair: once no queue
    // row remains, the next readable observation safely derives a normal
    // pending/synced state from the unchanged baseline.
    if (currentState === 'feishu_pending') {
      if (!hasLocalContent) return 'pending_added';
      if (observed == null || synced == null || observed > synced) return 'pending_modified';
      return holdPendingReason ? 'pending_modified' : 'synced';
    }

    // A historical writer stored the local wall-clock timestamp in
    // synced_obj_edit_time for at least one failed Slides export, while the
    // upstream wiki API supplies Unix seconds.  That makes the local baseline
    // roughly 1000x newer than the cloud observation and can permanently hide
    // an old metadata placeholder as "synced".  A baseline may never be that
    // far ahead of the exact cloud version it acknowledges, so fail closed and
    // require a new atomic export instead of normalizing it in place.
    if (this.hasLegacyTimestampUnitMismatch(observed, synced)) {
      return hasLocalContent ? 'pending_modified' : 'pending_added';
    }

    if (currentState === 'restricted') {
      if (!hasLocalContent) return 'pending_added';
      if (observed == null || synced == null || observed > synced) return 'pending_modified';
      return holdPendingReason ? 'pending_modified' : 'synced';
    }

    if (currentState === 'missing_candidate' || currentState === 'deleted_confirmed') {
      if (!hasLocalContent) return 'pending_added';
      if (observed == null || synced == null || observed > synced) return 'pending_modified';
      return holdPendingReason ? 'pending_modified' : 'synced';
    }

    // synced state: a null baseline is intentionally not treated as equal.
    // The legacy migration only assigns a baseline when it verified the file,
    // so a missing baseline needs a conservative pending review.
    if (synced == null || (observed != null && observed > synced)) {
      return hasLocalContent ? 'pending_modified' : 'pending_added';
    }
    return holdPendingReason ? 'pending_modified' : 'synced';
  }

  /** Detect the known seconds-vs-milliseconds legacy baseline corruption. */
  private hasLegacyTimestampUnitMismatch(
    observed: number | null,
    synced: number | null,
  ): boolean {
    return (
      observed != null &&
      synced != null &&
      Number.isFinite(observed) &&
      Number.isFinite(synced) &&
      observed > 0 &&
      synced > observed * 100
    );
  }

  private mapRowToFeishuPendingItem(row: Record<string, unknown>): FeishuPendingItem {
    return {
      objToken: String(row.obj_token ?? ''),
      title: String(row.title ?? ''),
      watchedRootId: typeof row.watched_root_id === 'string' && row.watched_root_id
        ? row.watched_root_id
        : null,
      reasonCode: String(row.reason_code ?? 'unknown') as SyncFailureReasonCode,
      error: String(row.error ?? ''),
      suggestedResolution: String(row.suggested_resolution ?? ''),
      repairAction: String(row.repair_action ?? 'manual_review') as SyncRepairAction,
      createdAt: String(row.created_at ?? ''),
      updatedAt: String(row.updated_at ?? ''),
      recheckRequestedAt: typeof row.recheck_requested_at === 'string' && row.recheck_requested_at
        ? row.recheck_requested_at
        : null,
    };
  }

  /**
   * Map a database row to DocumentRecord.
   * v0.2.0 columns are read defensively; if a migration was rolled back
   * the columns may be absent and the row object won't contain them — we
   * fall back to undefined rather than throwing.
   */
  private mapRowToDocumentRecord(row: any): DocumentRecord {
    return {
      objToken: row.obj_token,
      wikiNodeToken: row.wiki_node_token,
      objType: row.obj_type,
      title: row.title,
      localMdPath: row.local_md_path,
      lastSyncedModifyTime: row.last_synced_modify_time,
      lastSyncedAt: row.last_synced_at,
      status: row.status,
      parentNodeToken: row.parent_node_token ?? null,
      spaceId: row.space_id ?? null,
      objEditTime: row.observed_obj_edit_time ?? row.obj_edit_time ?? null,
      cloudDeleted: row.cloud_deleted ?? 0,
      lastSeenAt: row.last_seen_at ?? null,
      localSortOrder: row.local_sort_order ?? null,
      originalLink: row.original_link ?? null,
      cloudMatch: row.cloud_match ?? 'unknown',
      watchedRootUrl: row.watched_root_url ?? null,
      observedObjEditTime: row.observed_obj_edit_time ?? row.obj_edit_time ?? null,
      syncedObjEditTime: row.synced_obj_edit_time ?? null,
      syncState: row.sync_state ?? this.legacyStateFromRecord({
        objToken: row.obj_token,
        wikiNodeToken: row.wiki_node_token ?? null,
        objType: row.obj_type,
        title: row.title,
        localMdPath: row.local_md_path,
        lastSyncedModifyTime: row.last_synced_modify_time,
        lastSyncedAt: row.last_synced_at,
        status: row.status,
        cloudDeleted: row.cloud_deleted ?? 0,
        cloudMatch: row.cloud_match ?? 'unknown',
      }),
      pendingReason: row.pending_reason ?? null,
      watchedRootId: row.watched_root_id ?? null,
      localRelPath: row.local_rel_path ?? null,
      missingCompleteCount: row.missing_complete_count ?? 0,
      lastSyncErrorCode: row.last_sync_error_code ?? null,
      hasChild: (row.has_child ?? 0) === 1,
      customFolderId: row.custom_folder_id ?? null,
    };
  }

  /**
   * Generate a unique sync ID
   */
  private generateSyncId(): string {
    return `sync-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  // -------------------------------------------------------------------------
  // Custom-folder archive (quick-add flow)
  // -------------------------------------------------------------------------

  /** Return all custom folders ordered by name. */
  listCustomFolders(): Array<{
    id: string;
    name: string;
    localRelPath: string;
    createdAt: string;
  }> {
    const rows = this.getStatement(`
      SELECT id, name, local_rel_path, created_at
      FROM custom_folders
      ORDER BY name COLLATE NOCASE ASC, created_at ASC
    `).all() as Array<{
      id: string;
      name: string;
      local_rel_path: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      localRelPath: row.local_rel_path,
      createdAt: row.created_at,
    }));
  }

  /** Get a single folder by id, or null when it does not exist. */
  getCustomFolder(id: string): {
    id: string;
    name: string;
    localRelPath: string;
    createdAt: string;
  } | null {
    const row = this.getStatement(`
      SELECT id, name, local_rel_path, created_at
      FROM custom_folders WHERE id = ?
    `).get(id) as
      | {
          id: string;
          name: string;
          local_rel_path: string;
          created_at: string;
        }
      | undefined;
    return row
      ? {
          id: row.id,
          name: row.name,
          localRelPath: row.local_rel_path,
          createdAt: row.created_at,
        }
      : null;
  }

  /** Find a folder by display name (case-sensitive, exact match). */
  getCustomFolderByName(name: string): {
    id: string;
    name: string;
    local_rel_path: string;
  } | null {
    const row = this.getStatement(`
      SELECT id, name, local_rel_path FROM custom_folders WHERE name = ?
    `).get(name) as
      | { id: string; name: string; local_rel_path: string }
      | undefined;
    return row ?? null;
  }

  /** Find a folder whose local_rel_path matches exactly. */
  getCustomFolderByLocalRelPath(localRelPath: string): { id: string } | null {
    const row = this.getStatement(`
      SELECT id FROM custom_folders WHERE local_rel_path = ?
    `).get(localRelPath) as { id: string } | undefined;
    return row ?? null;
  }

  /** Insert a new custom folder. localRelPath must be unique (caller checks). */
  createCustomFolder(input: {
    id: string;
    name: string;
    localRelPath: string;
  }): { id: string; name: string; localRelPath: string; createdAt: string } {
    this.getStatement(`
      INSERT INTO custom_folders (id, name, local_rel_path)
      VALUES (?, ?, ?)
    `).run(input.id, input.name, input.localRelPath);
    return this.getCustomFolder(input.id)!;
  }

  /** Rename a folder. Only the display label changes; localRelPath is fixed. */
  renameCustomFolder(id: string, name: string): void {
    this.getStatement(`
      UPDATE custom_folders SET name = ? WHERE id = ?
    `).run(name, id);
  }

  /** Delete a folder row. Associated documents are unlinked by the caller. */
  deleteCustomFolder(id: string): void {
    this.getStatement(`DELETE FROM custom_folders WHERE id = ?`).run(id);
  }

  /** Set documents.custom_folder_id = NULL for every doc in this folder. */
  clearDocumentsCustomFolder(folderId: string): number {
    const result = this.getStatement(`
      UPDATE documents SET custom_folder_id = NULL WHERE custom_folder_id = ?
    `).run(folderId);
    return result.changes;
  }

  /** Set documents.custom_folder_id = NULL for one doc currently in the folder
   *  （从归档移出单篇；本地文件与同步基线保留）。Returns affected row count. */
  clearDocumentCustomFolder(objToken: string, folderId: string): number {
    const result = this.getStatement(`
      UPDATE documents SET custom_folder_id = NULL
      WHERE obj_token = ? AND custom_folder_id = ?
    `).run(objToken, folderId);
    return result.changes;
  }

  /**
   * List documents belonging to a custom folder, ordered by title.
   * Used by GET /api/custom-folders to compose the docs array per folder.
   */
  listCustomFolderDocs(folderId: string, root?: string): Array<{
    objToken: string;
    title: string;
    objType: string;
    originalLink: string | null;
    localRelPath: string | null;
  }> {
    const rows = this.getStatement(`
      SELECT obj_token, title, obj_type, original_link, local_rel_path
      FROM documents
      WHERE custom_folder_id = ? AND COALESCE(pending_reason, '') <> 'local_deleted'
        AND cloud_deleted = 0
        AND NOT EXISTS (SELECT 1 FROM local_source_deletions d WHERE d.knowledge_root = ? AND d.obj_token = documents.obj_token)
      ORDER BY title COLLATE NOCASE ASC
    `).all(folderId, root ? this.kbSourceRootKey(root) : '') as Array<{
      obj_token: string;
      title: string;
      obj_type: string;
      original_link: string | null;
      local_rel_path: string | null;
    }>;
    return rows.map((row) => ({
      objToken: row.obj_token,
      title: row.title,
      objType: row.obj_type,
      originalLink: row.original_link,
      localRelPath: row.local_rel_path,
    }));
  }

  /**
   * Link a document row to a custom folder and stamp the archive-specific
   * fields. This is the write performed after a successful file commit for a
   * quick-added docx. Returns { applied: false } (a no-op) when a row for the
   * obj_token already exists as a structure-tree member (watched_root_id or
   * wiki_node_token set) — a race the route's earlier already_exists dup-check
   * cannot cover — so the caller can roll back its files and report
   * already_exists instead of clobbering the structure fields.
   */
  setDocumentCustomFolder(input: {
    objToken: string;
    folderId: string;
    wikiNodeToken: string | null;
    objType: 'docx' | 'sheet' | 'slides' | 'bitable' | 'unknown';
    title: string;
    localMdPath: string;
    localRelPath: string;
    originalLink: string | null;
    objEditTime: number | null;
    spaceId: string | null;
    lastSyncedAt?: string;
    knowledgeRoot?: string;
  }): { applied: boolean } {
    const nowIso = input.lastSyncedAt ?? new Date().toISOString();
    // INSERT the documents row with the archive contract: watched_root_* NULL,
    // custom_folder_id set, sync_state='synced', cloud_match='synced'.
    //
    // Ownership guard: the conflict update only applies to rows that are NOT
    // structure-tree members (watched_root_id AND wiki_node_token both NULL).
    // If the structure-sync engine inserted this obj_token between the route's
    // already_exists dup-check and this write, the WHERE is false → the row is
    // left untouched → changes=0 → the caller sees applied=false and rolls
    // back its files. This prevents an unconditional upsert from nulling the
    // structure fields and silently archiving a doc the user still wants in
    // the tree.
    const stmt = this.getStatement(`
      INSERT INTO documents (
        obj_token, wiki_node_token, obj_type, title, local_md_path,
        last_synced_modify_time, last_synced_at, status,
        original_link, cloud_match, watched_root_url,
        observed_obj_edit_time, synced_obj_edit_time, sync_state,
        watched_root_id, local_rel_path, space_id,
        missing_complete_count, has_child, custom_folder_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'synced', ?, 'synced', NULL, ?, ?, 'synced', NULL, ?, ?, 0, 0, ?)
      ON CONFLICT(obj_token) DO UPDATE SET
        obj_type = excluded.obj_type,
        title = excluded.title,
        local_md_path = excluded.local_md_path,
        last_synced_at = excluded.last_synced_at,
        status = 'synced',
        original_link = COALESCE(excluded.original_link, documents.original_link),
        cloud_match = 'synced',
        observed_obj_edit_time = COALESCE(excluded.observed_obj_edit_time, documents.observed_obj_edit_time),
        synced_obj_edit_time = COALESCE(excluded.synced_obj_edit_time, documents.synced_obj_edit_time),
        sync_state = 'synced',
        wiki_node_token = excluded.wiki_node_token,
        watched_root_url = NULL,
        watched_root_id = NULL,
        local_rel_path = excluded.local_rel_path,
        space_id = COALESCE(excluded.space_id, documents.space_id),
        custom_folder_id = excluded.custom_folder_id,
        cloud_deleted = 0,
        missing_complete_count = 0,
        last_sync_error_code = NULL,
        pending_reason = NULL,
        updated_at = datetime('now')
      WHERE documents.watched_root_id IS NULL
        AND (documents.wiki_node_token IS NULL OR (documents.custom_folder_id IS NOT NULL AND documents.pending_reason = 'local_deleted'))
    `);
    return this.db.transaction(() => {
      const info = stmt.run(
        input.objToken,
        input.wikiNodeToken,
        input.objType,
        input.title,
        input.localMdPath,
        input.objEditTime != null ? String(input.objEditTime) : '',
        nowIso,
        input.originalLink,
        input.objEditTime,
        input.objEditTime,
        input.localRelPath,
        input.spaceId,
        input.folderId,
      );
      if (info.changes > 0 && input.knowledgeRoot) this.clearLocalSourceDeletion(input.knowledgeRoot, input.objToken);
      return { applied: info.changes > 0 };
    })();
  }

  /**
   * List ALL documents that belong to ANY custom folder (custom_folder_id
   * IS NOT NULL AND watched_root_url IS NULL). Used by ChangeDetector's
   * detectCustomFolderChanges to check cloud edits for quick-added archive
   * docs that live outside the synced structure tree.
   *
   * Note: listCustomFolderDocs(folderId) returns display fields for a single
   * folder; this method returns full DocumentRecord rows for ALL folders.
   */
  listAllCustomFolderDocs(): DocumentRecord[] {
    const rows = this.getStatement(`
      SELECT * FROM documents
      WHERE custom_folder_id IS NOT NULL
        AND watched_root_url IS NULL
        AND cloud_deleted = 0
      ORDER BY title COLLATE NOCASE ASC
    `).all() as any[];
    return rows.map((row) => this.mapRowToDocumentRecord(row));
  }

  /** All custom-folder local_rel_path prefixes, for orphan-exclusion guards. */
  getCustomFolderRelPaths(): string[] {
    const rows = this.getStatement(`
      SELECT local_rel_path FROM custom_folders
    `).all() as Array<{ local_rel_path: string }>;
    return rows.map((row) => row.local_rel_path).filter((p) => p && p.length > 0);
  }

  /**
   * Look up the owner obj_token of a documents row by its local_rel_path.
   * Used by the custom-folder archive flow to detect title collisions so two
   * same-title docs never share one file (each DB row maps to a unique file).
   */
  getDocumentByLocalRelPath(localRelPath: string): { obj_token: string } | null {
    const row = this.getStatement(`
      SELECT obj_token FROM documents WHERE local_rel_path = ? LIMIT 1
    `).get(localRelPath) as { obj_token: string } | undefined;
    return row ?? null;
  }

  /**
   * Backfill documents.custom_folder_id for rows that live under a
   * registered custom folder's local_rel_path but carry no archive binding
   * (e.g. the user hand-dropped a feishu-sync .md into _custom/<name>/ and a
   * rebuild upserted the row with custom_folder_id NULL, watched_root_url
   * NULL). Symmetric to backfillWatchedRoots(), but driven by longest-prefix
   * matching against registered folder paths instead of config.
   *
   * Candidates: custom_folder_id NULL + watched_root_url/id NULL +
   * cloud_deleted = 0 + non-empty local_rel_path. watchedRoot-owned rows are
   * excluded because structure-tree ownership wins over archive ownership.
   *
   * Matching: longest prefix on folder localRelPath — the row must live
   * strictly INSIDE the folder (relPath === folderRelPath + '/' + rest);
   * when both `_custom/a` and `_custom/a/b` are registered, a file at
   * `_custom/a/b/x.md` binds to `_custom/a/b`, never to `_custom/a`.
   *
   * Design decision — only custom_folder_id is written; wiki_node_token is
   * deliberately NOT cleared:
   *   a) upsertDocument's ON CONFLICT uses COALESCE(excluded, existing) for
   *      wiki_node_token, so the next reindex writes the header-parsed token
   *      right back — clearing it is wasted work;
   *   b) custom_folder_id is the single source of truth for archive identity:
   *      both the frontend tree filter (MappingService feishu view) and
   *      detectCustomFolderChanges() (custom_folder_id IS NOT NULL) branch
   *      on it alone;
   *   c) keeping the wiki identity benefits detectCustomFolderChanges, whose
   *      skip conditions treat an empty wikiNodeToken as a skip signal.
   *
   * Idempotent and concurrency-safe: the UPDATE guards on
   * `AND custom_folder_id IS NULL` so a concurrent setDocumentCustomFolder()
   * write is never clobbered.
   *
   * Returns { bound } — the number of rows newly linked to a folder.
   */
  backfillCustomFolders(): { bound: number } {
    const folders = (
      this.getStatement(`SELECT id, local_rel_path FROM custom_folders`).all() as Array<{
        id: string;
        local_rel_path: string;
      }>
    ).filter((folder) => folder.local_rel_path && folder.local_rel_path.length > 0);

    const tx = this.db.transaction((): { bound: number } => {
      const candidates = this.db
        .prepare(
          `SELECT obj_token, local_rel_path FROM documents
           WHERE custom_folder_id IS NULL
             AND watched_root_url IS NULL
             AND watched_root_id IS NULL
             AND cloud_deleted = 0
             AND local_rel_path IS NOT NULL
             AND local_rel_path != ''`,
        )
        .all() as Array<{ obj_token: string; local_rel_path: string }>;

      const bind = this.db.prepare(`
        UPDATE documents
        SET custom_folder_id = ?, updated_at = datetime('now')
        WHERE obj_token = ? AND custom_folder_id IS NULL
      `);

      let bound = 0;
      for (const row of candidates) {
        // Longest-prefix match over folder localRelPath. The trailing '/'
        // forces a strict containment test (exact equality is not a match —
        // a file path is never a folder path).
        let best: { id: string; local_rel_path: string } | null = null;
        for (const folder of folders) {
          const prefix = folder.local_rel_path.endsWith('/')
            ? folder.local_rel_path
            : folder.local_rel_path + '/';
          if (
            row.local_rel_path.startsWith(prefix) &&
            (!best || folder.local_rel_path.length > best.local_rel_path.length)
          ) {
            best = folder;
          }
        }
        if (best) {
          bound += bind.run(best.id, row.obj_token).changes;
        }
      }
      return { bound };
    });
    return tx();
  }

  /**
   * Recompute cloud_match for all rows based on current column values.
   *
   * Classification rule (single source of truth — matches run-migration-v3):
   *   - title non-empty            → 'synced'     (feishu cloud reachable + readable)
   *   - title empty + obj_token    → 'restricted' (feishu permission-denied, 131006)
   *   - otherwise                  → 'unknown'
   *
   * Also backfills original_link from wiki_node_token for rows that lost it
   * (e.g. change-detector upserts that predated the cloud-link-coverage
   * schema). The link is a best-effort guess; restricted rows always carry
   * cloud_match='restricted' so the UI can flag uncertainty.
   *
   * Called by IndexScanner.scanKnowledgeBase after a full reindex so the
   * cloud_match column reflects the latest .md header scan results.
   *
   * Returns the distribution so callers (API responses, logs) can surface
   * a quick coverage summary to the user.
   */
  recomputeCloudMatch(): {
    synced: number;
    restricted: number;
    unknown: number;
    link_backfilled: number;
  } {
    const tx = this.db.transaction((): {
      synced: number;
      restricted: number;
      unknown: number;
      link_backfilled: number;
    } => {
      // Step 1: classify by title / obj_token presence.
      const classify = this.db.prepare(`
        UPDATE documents
        SET cloud_match = CASE
          WHEN title IS NOT NULL AND title <> '' THEN 'synced'
          WHEN obj_token IS NOT NULL AND obj_token <> '' THEN 'restricted'
          ELSE 'unknown'
        END
      `);
      classify.run();

      // Step 2: backfill original_link from wiki_node_token where missing.
      const backfill = this.db.prepare(`
        UPDATE documents
        SET original_link = 'https://qcnbafdrjx7n.feishu.cn/wiki/' || wiki_node_token
        WHERE (original_link IS NULL OR original_link = '')
          AND wiki_node_token IS NOT NULL
          AND wiki_node_token <> ''
      `);
      const backfillInfo = backfill.run();

      // Step 3: tally distribution for the return value.
      const distRows = this.db
        .prepare(`SELECT cloud_match, COUNT(*) AS n FROM documents GROUP BY cloud_match`)
        .all() as Array<{ cloud_match: string; n: number }>;
      const dist = { synced: 0, restricted: 0, unknown: 0, link_backfilled: backfillInfo.changes };
      for (const r of distRows) {
        if (r.cloud_match === 'synced') dist.synced = r.n;
        else if (r.cloud_match === 'restricted') dist.restricted = r.n;
        else dist.unknown = r.n;
      }
      return dist;
    });
    return tx();
  }

  // -------------------------------------------------------------------------
  // v0.2.0 structure-align Phase B: watched_root_url + localDirs
  // -------------------------------------------------------------------------

  /**
   * Update a single document's watched_root_url. Used by IndexScanner
   * during a rebuild when the directory containing the .md file maps
   * to a configured watchedRoot.
   *
   * Idempotent: re-running with the same value is a no-op.
   */
  setWatchedRootUrl(objToken: string, watchedRootUrl: string | null): void {
    const stmt = this.getStatement(`
      UPDATE documents
      SET watched_root_url = ?, updated_at = datetime('now')
      WHERE obj_token = ?
    `);
    stmt.run(watchedRootUrl, objToken);
  }

  /**
   * Classify local rows from the configured watched-root authority. Both the
   * stable token id and the URL are recorded; state-machine ownership uses
   * the former so a tenant host change cannot orphan existing rows.
   */
  backfillWatchedRoots(
    roots: Array<Pick<WatchedRootConfig, 'id' | 'url' | 'localDir'>>,
    kbRoot: string,
  ): { scanned: number; tagged: number; untagged: number } {
    const configuredRoots = roots.filter((root) => root.id && root.url && root.localDir);
    if (configuredRoots.length === 0) {
      return { scanned: 0, tagged: 0, untagged: 0 };
    }

    const tx = this.db.transaction((): {
      scanned: number;
      tagged: number;
      untagged: number;
    } => {
      // Reset only local-path URL tags. Do not clear watched_root_id: P1 may
      // have observed a pending cloud node before it has a verified local
      // file, and that identity remains authoritative for deletion safety.
      this.db.exec(`
        UPDATE documents
        SET watched_root_url = NULL
        WHERE COALESCE(local_md_path, '') <> ''
      `);

      let tagged = 0;
      for (const root of configuredRoots) {
        const dirName = root.localDir;
        // Match both absolute (kbRoot/dirName/...) and relative
        // (dirName/...) paths. Windows uses \ but SQLite LIKE needs /
        // — we use a permissive pattern that matches both separators
        // via ESCAPE on the literal segments. The simplest portable
        // form is to compute the normalized prefix once.
        const segs = this.normalizePathForLike(`${kbRoot}/${dirName}/`);
        const relSegs = this.normalizePathForLike(`${dirName}/`);
        const winRoot = kbRoot.replace(/\//g, '\\');
        const winSegs = this.normalizePathForLike(`${winRoot}\\${dirName}\\`);

        // LIKE patterns. Use LOWER() comparison for case-insensitive
        // matching (Windows filesystem is case-insensitive; harmless on
        // case-sensitive filesystems where users always use the exact
        // casing anyway).
        const res = this.db
          .prepare(
          `UPDATE documents
             SET watched_root_url = ?, watched_root_id = ?, updated_at = datetime('now')
             WHERE (LOWER(local_md_path) LIKE ? ESCAPE '\\'
                OR LOWER(local_md_path) LIKE ? ESCAPE '\\'
                OR LOWER(local_md_path) LIKE ? ESCAPE '\\')
               AND (last_seen_at IS NULL OR watched_root_id IS NULL OR watched_root_id = ?)`,
          )
          .run(
            root.url,
            root.id,
            `%${segs}%`,
            `%${relSegs}%`,
            `%${winSegs}%`,
            root.id,
          );
        tagged += res.changes;
      }

      // 云端遍历确认的归属高于磁盘目录：归档迁入树后文件可以仍保留在
      // _custom，重建索引不得把它重新归档或让它脱离原同步根。
      for (const root of configuredRoots) {
        const restored = this.db.prepare(`UPDATE documents SET watched_root_url = ?, updated_at = datetime('now')
          WHERE watched_root_id = ? AND watched_root_url IS NULL AND last_seen_at IS NOT NULL`).run(root.url, root.id);
        tagged += restored.changes;
      }

      const total = (
        this.db.prepare('SELECT COUNT(*) AS n FROM documents').get() as {
          n: number;
        }
      ).n;
      return {
        scanned: total,
        tagged,
        untagged: total - tagged,
      };
    });
    return tx();
  }

  /** @deprecated P2 callers should pass structured roots to backfillWatchedRoots(). */
  backfillWatchedRootUrls(
    dirToUrl: Map<string, string>,
    kbRoot: string,
  ): { scanned: number; tagged: number; untagged: number } {
    return this.backfillWatchedRoots(
      Array.from(dirToUrl.entries()).map(([localDir, url]) => ({
        id: parseNodeTokenFromUrl(url),
        url,
        localDir,
      })),
      kbRoot,
    );
  }

  /**
   * Escape LIKE special characters (%, _, \) in a path so the literal
   * string can be used inside LIKE. Also normalizes separator chars
   * so we don't double-escape them.
   */
  private normalizePathForLike(p: string): string {
    return p.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  }

  /**
   * Build the watched_roots projection from structured configuration. Root
   * token ids are the primary join key; URL is retained for legacy snapshots
   * and display, so a tenant-host change does not sever state ownership.
   */
  getWatchedRoots(configuredRoots: WatchedRootConfig[]): import('../types/index.js').WatchedRoot[] {
    if (configuredRoots.length === 0) return [];

    const statsById = this.db
      .prepare(
        `SELECT
           watched_root_id AS id,
           COUNT(*) AS child_count,
           MAX(last_seen_at) AS last_seen
         FROM documents
         WHERE watched_root_id IS NOT NULL AND cloud_deleted = 0
         GROUP BY watched_root_id`,
      )
      .all() as Array<{ id: string; child_count: number; last_seen: string | null }>;
    const statsByUrl = this.db
      .prepare(
        `SELECT
           watched_root_url AS url,
           COUNT(*) AS child_count,
           MAX(last_seen_at) AS last_seen
         FROM documents
         WHERE watched_root_url IS NOT NULL AND cloud_deleted = 0
         GROUP BY watched_root_url`,
      )
      .all() as Array<{ url: string; child_count: number; last_seen: string | null }>;
    const statsByIdMap = new Map(statsById.map((stat) => [stat.id, stat]));
    const statsByUrlMap = new Map(statsByUrl.map((stat) => [stat.url, stat]));

    return configuredRoots.map((root) => {
      const stat = statsByIdMap.get(root.id) ?? statsByUrlMap.get(root.url);
      const childCount = stat?.child_count ?? 0;
      const lastSeen = stat?.last_seen ?? null;
      return {
        url: root.url,
        nodeToken: root.id,
        title: root.localDir,
        displayName: root.enabled ? root.localDir : `[已停用] ${root.localDir}`,
        localDir: root.localDir,
        trackMode: 'tracked' as const,
        status: (childCount > 0 ? 'synced' : 'missing_in_db') as
          | 'synced'
          | 'missing_in_db',
        lastDetectedAt: lastSeen,
        childCount,
      };
    });
  }

  // -------------------------------------------------------------------------
  // localDirs table (v0.2.0 structure-align Phase B)
  // -------------------------------------------------------------------------

  /**
   * Upsert a localDirs row. PK is local_path (relative to kbRoot).
   *
   * On UPDATE we preserve created_at, auto_detected (unless explicitly
   * toggled), and sort_order. COALESCE keeps the previous value when
   * the caller omits a field — same pattern as upsertDocument.
   */
  upsertLocalDir(record: {
    localPath: string;
    title?: string;
    parentPath?: string | null;
    watchedRootUrl?: string | null;
    mappedWikiNodeToken?: string | null;
    mappedObjToken?: string | null;
    cloudMatch?: 'synced' | 'restricted' | 'unknown' | 'local_only';
    autoDetected?: number;
    sortOrder?: number | null;
  }): void {
    const stmt = this.getStatement(`
      INSERT INTO localDirs (
        local_path, title, parent_path, watched_root_url,
        mapped_wiki_node_token, mapped_obj_token, cloud_match,
        auto_detected, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(local_path) DO UPDATE SET
        title = COALESCE(excluded.title, localDirs.title),
        parent_path = COALESCE(excluded.parent_path, localDirs.parent_path),
        watched_root_url = COALESCE(excluded.watched_root_url, localDirs.watched_root_url),
        mapped_wiki_node_token = COALESCE(excluded.mapped_wiki_node_token, localDirs.mapped_wiki_node_token),
        mapped_obj_token = COALESCE(excluded.mapped_obj_token, localDirs.mapped_obj_token),
        cloud_match = COALESCE(excluded.cloud_match, localDirs.cloud_match),
        auto_detected = COALESCE(excluded.auto_detected, localDirs.auto_detected),
        sort_order = COALESCE(excluded.sort_order, localDirs.sort_order),
        updated_at = datetime('now')
    `);
    stmt.run(
      record.localPath,
      record.title ?? '',
      record.parentPath ?? null,
      record.watchedRootUrl ?? null,
      record.mappedWikiNodeToken ?? null,
      record.mappedObjToken ?? null,
      record.cloudMatch ?? 'unknown',
      record.autoDetected ?? 1,
      record.sortOrder ?? null,
    );
  }

  /**
   * Return all localDirs rows, ordered for UI consumption:
   *   1. parent_path IS NULL (top-level) first
   *   2. then sort_order asc, then title
   *   3. then deeper paths after their parent (lexicographic on local_path)
   */
  getAllLocalDirs(): import('../types/index.js').LocalDirRecord[] {
    const stmt = this.getStatement(`
      SELECT * FROM localDirs
      ORDER BY
        CASE WHEN parent_path IS NULL THEN 0 ELSE 1 END,
        sort_order ASC NULLS LAST,
        local_path ASC
    `);
    const rows = stmt.all() as any[];
    return rows.map((row) => ({
      localPath: row.local_path,
      title: row.title,
      parentPath: row.parent_path ?? null,
      watchedRootUrl: row.watched_root_url ?? null,
      mappedWikiNodeToken: row.mapped_wiki_node_token ?? null,
      mappedObjToken: row.mapped_obj_token ?? null,
      cloudMatch: row.cloud_match ?? 'unknown',
      autoDetected: row.auto_detected ?? 0,
      sortOrder: row.sort_order ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Get the CREATE TABLE DDL.
   *
   * IMPORTANT: indexes that reference v0.2.0+ columns (parent_node_token,
   * space_id, obj_edit_time, cloud_deleted, local_sort_order, original_link,
   * cloud_match) are intentionally NOT in this DDL — they live in
   * applyAdditiveMigrations() so they are only created AFTER the columns
   * exist. Putting them here would break startup on legacy databases
   * (CREATE TABLE IF NOT EXISTS is a no-op on existing tables, so the
   * columns wouldn't be added, but CREATE INDEX IF NOT EXISTS would still
   * try to run and fail with "no such column").
   *
   * Only v0.1.0 columns + their indexes are here. Everything added from
   * v0.2.0 onward goes through the additive-migration path so it works
   * uniformly on fresh databases (where the columns exist via CREATE TABLE)
   * and on legacy databases (where they were added via ALTER).
   */
  // ===========================================================================
  // Agent 标准知识库（F1）：kb_builds / agent_sessions 访问器
  // ===========================================================================

  /** 源选择标记独立于documents，索引重建/重新同步不清除；按真实原始库根隔离。 */
  private kbSourceRootKey(root: string): string {
    try { return fs.realpathSync.native(root); } catch { return path.resolve(root); }
  }

  /** 用户删除意图与索引记录分离，保留文件或重新索引时也不能自动复活。 */
  markLocalSourceDeleted(root: string, doc: DocumentRecord): void {
    const raw = doc.localRelPath || doc.localMdPath;
    const relative = raw ? path.relative(path.resolve(root), path.resolve(root, raw)).replace(/\\/g, '/') : null;
    const safePath = relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative) ? relative : null;
    this.db.prepare(`INSERT INTO local_source_deletions (knowledge_root,obj_token,local_rel_path,original_link,deleted_at)
      VALUES (?,?,?,?,?) ON CONFLICT(knowledge_root,obj_token) DO UPDATE SET
      local_rel_path=COALESCE(excluded.local_rel_path,local_source_deletions.local_rel_path),
      original_link=COALESCE(excluded.original_link,local_source_deletions.original_link), deleted_at=excluded.deleted_at`)
      .run(this.kbSourceRootKey(root), doc.objToken, safePath, doc.originalLink ?? null, new Date().toISOString());
  }

  listLocalSourceDeletions(root: string): Array<{ objToken: string; localRelPath: string | null; originalLink: string | null }> {
    if (!root) return [];
    return (this.db.prepare('SELECT obj_token,local_rel_path,original_link FROM local_source_deletions WHERE knowledge_root=?')
      .all(this.kbSourceRootKey(root)) as any[]).map((row) => ({ objToken: row.obj_token, localRelPath: row.local_rel_path, originalLink: row.original_link }));
  }

  isLocalSourceDeleted(root: string, token: string): boolean {
    return !!root && !!this.db.prepare('SELECT 1 FROM local_source_deletions WHERE knowledge_root=? AND obj_token=?').get(this.kbSourceRootKey(root), token);
  }

  clearLocalSourceDeletion(root: string, token: string): void {
    if (root) this.db.prepare('DELETE FROM local_source_deletions WHERE knowledge_root=? AND obj_token=?').run(this.kbSourceRootKey(root), token);
  }

  listKbExcludedSources(root: string): string[] {
    return (this.db.prepare('SELECT obj_token FROM kb_source_exclusions WHERE knowledge_root=? ORDER BY obj_token')
      .all(this.kbSourceRootKey(root)) as Array<{ obj_token: string }>).map((row) => row.obj_token);
  }

  /** 明确要求从标准库移除的来源；普通构建勾选不属于此类。 */
  listKbExplicitlyExcludedSources(root: string): string[] {
    return (this.db.prepare("SELECT obj_token FROM kb_source_exclusions WHERE knowledge_root=? AND exclusion_kind='explicit' ORDER BY obj_token")
      .all(this.kbSourceRootKey(root)) as Array<{ obj_token: string }>).map((row) => row.obj_token);
  }

  setKbSourceExcluded(root: string, objToken: string, excluded: boolean): void {
    const key = this.kbSourceRootKey(root);
    if (excluded) this.db.prepare("INSERT OR REPLACE INTO kb_source_exclusions (knowledge_root,obj_token,excluded_at,exclusion_kind) VALUES (?,?,?,'explicit')")
      .run(key, objToken, new Date().toISOString());
    else this.db.prepare('DELETE FROM kb_source_exclusions WHERE knowledge_root=? AND obj_token=?').run(key, objToken);
  }

  /** 一次事务完成层级/全选/反选，避免逐文档网络请求与部分写入。 */
  setKbSourcesIncluded(root: string, tokens: string[], action: 'include' | 'exclude' | 'invert'): Array<{ objToken: string; included: boolean }> {
    const key = this.kbSourceRootKey(root);
    const insert = this.db.prepare(`INSERT INTO kb_source_exclusions (knowledge_root,obj_token,excluded_at,exclusion_kind) VALUES (?,?,?,'build_selection')
      ON CONFLICT(knowledge_root,obj_token) DO UPDATE SET excluded_at=excluded.excluded_at`);
    const remove = this.db.prepare('DELETE FROM kb_source_exclusions WHERE knowledge_root=? AND obj_token=?');
    return this.db.transaction(() => {
      const excluded = new Set(this.listKbExcludedSources(root));
      return [...new Set(tokens)].map((objToken) => {
        const included = action === 'include' || (action === 'invert' && excluded.has(objToken));
        if (included) remove.run(key, objToken); else insert.run(key, objToken, new Date().toISOString());
        return { objToken, included };
      });
    })();
  }

  createKbBuild(input: {
    id: string;
    mode: 'incremental' | 'full';
    orchestrationMode?: KbBuildOrchestrationMode;
    status: string;
    baseReleaseId: string | null;
    model: string | null;
    createdAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO kb_builds (id, mode, status, base_release_id, release_id, model, created_at, orchestration_mode)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
    `).run(input.id, input.mode, input.status, input.baseReleaseId, input.model, input.createdAt, input.orchestrationMode ?? 'legacy');
  }

  updateKbBuild(id: string, patch: Partial<{
    status: string;
    orchestrationMode: KbBuildOrchestrationMode;
    model: string | null;
    releaseId: string | null;
    sourceTotal: number;
    sourceAdded: number;
    sourceChanged: number;
    sourceRemoved: number;
    docsWritten: number;
    docsDeleted: number;
    noChanges: boolean;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    /** S4：并行构建新列（缺省不动） */
    parallelism: number;
    unitTotal: number;
    visionModel: string | null;
    warningsJson: string | null;
    /** T2a（B 案 §8）：角色模型快照摘要（冻结后不随配置变更） */
    rolesJson: string | null;
    /** T2a（B 案 §8）：任务/审查计数摘要缓存（真相在 release 与检查点） */
    orchestrationJson: string | null;
    /** S1（构建编排优化 §3）：构建度量 JSON 缓存（纯诊断；采集失败为 null） */
    metricsJson: string | null;
  }>): void {
    const current = this.db.prepare('SELECT * FROM kb_builds WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!current) throw new Error(`kb_build 不存在: ${id}`);
    const next = {
      status: patch.status ?? current.status,
      orchestration_mode: patch.orchestrationMode ?? current.orchestration_mode ?? 'legacy',
      model: patch.model !== undefined ? patch.model : current.model,
      release_id: patch.releaseId !== undefined ? patch.releaseId : current.release_id,
      source_total: patch.sourceTotal ?? current.source_total,
      source_added: patch.sourceAdded ?? current.source_added,
      source_changed: patch.sourceChanged ?? current.source_changed,
      source_removed: patch.sourceRemoved ?? current.source_removed,
      docs_written: patch.docsWritten ?? current.docs_written,
      docs_deleted: patch.docsDeleted ?? current.docs_deleted,
      no_changes: patch.noChanges !== undefined ? (patch.noChanges ? 1 : 0) : current.no_changes,
      parallelism: patch.parallelism ?? current.parallelism ?? 1,
      unit_total: patch.unitTotal ?? current.unit_total ?? 0,
      vision_model: patch.visionModel !== undefined ? patch.visionModel : current.vision_model ?? null,
      warnings_json: patch.warningsJson !== undefined ? patch.warningsJson : current.warnings_json ?? null,
      roles_json: patch.rolesJson !== undefined ? patch.rolesJson : current.roles_json ?? null,
      orchestration_json: patch.orchestrationJson !== undefined ? patch.orchestrationJson : current.orchestration_json ?? null,
      metrics_json: patch.metricsJson !== undefined ? patch.metricsJson : current.metrics_json ?? null,
      error_code: patch.errorCode !== undefined ? patch.errorCode : current.error_code,
      error_message: patch.errorMessage !== undefined ? patch.errorMessage : current.error_message,
      started_at: patch.startedAt !== undefined ? patch.startedAt : current.started_at,
      finished_at: patch.finishedAt !== undefined ? patch.finishedAt : current.finished_at,
    };
    this.db.prepare(`
      UPDATE kb_builds SET status=?, release_id=?, source_total=?, source_added=?,
        source_changed=?, source_removed=?, docs_written=?, docs_deleted=?,
        no_changes=?, parallelism=?, unit_total=?, vision_model=?, warnings_json=?,
        roles_json=?, orchestration_json=?, metrics_json=?,
        error_code=?, error_message=?, started_at=?, finished_at=?, model=?, orchestration_mode=?
      WHERE id=?
    `).run(
      next.status, next.release_id, next.source_total, next.source_added,
      next.source_changed, next.source_removed, next.docs_written, next.docs_deleted,
      next.no_changes, next.parallelism, next.unit_total, next.vision_model, next.warnings_json,
      next.roles_json, next.orchestration_json, next.metrics_json,
      next.error_code, next.error_message, next.started_at, next.finished_at, next.model, next.orchestration_mode,
      id,
    );
  }

  getKbBuild(id: string): Record<string, unknown> | null {
    return (this.db.prepare('SELECT * FROM kb_builds WHERE id = ?').get(id) as Record<string, unknown> | undefined) ?? null;
  }

  listKbBuilds(limit = 20): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM kb_builds ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
  }

  /** 当前非终态构建（queued/preflight/running/validating/publishing + T2b awaiting_release）。 */
  getActiveKbBuild(): Record<string, unknown> | null {
    return (this.db.prepare(`
      SELECT * FROM kb_builds
      WHERE status IN ('queued','preflight','running','validating','publishing','awaiting_release')
      ORDER BY created_at DESC LIMIT 1
    `).get() as Record<string, unknown> | undefined) ?? null;
  }

  /** 启动对账：非终态 → interrupted。T2b：awaiting_release 是稳定的待确认
   * 态（候选在盘、可跨重启确认发布），不是运行中被中断，不转入 interrupted。 */
  markInterruptedKbBuilds(): string[] {
    const info = this.db.prepare(`
      UPDATE kb_builds SET status='interrupted',
        error_code=COALESCE(error_code,'interrupted'),
        error_message=COALESCE(error_message,'应用退出时构建未完成'),
        finished_at=datetime('now')
      WHERE status IN ('queued','preflight','running','validating','publishing')
      RETURNING id
    `).all() as Array<{ id: string }>;
    return info.map((row) => row.id);
  }

  createAgentSession(input: {
    id: string;
    title: string;
    mode: 'discuss' | 'work';
    workspaceId: string | null;
    backend?: 'pi' | 'claude-code';
    approvalMode?: 'ask' | 'auto';
    modelConfig?: string | null;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO agent_sessions (id, title, mode, workspace_id, created_at, updated_at, runtime_backend, approval_mode, model_config_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.id, input.title, input.mode, input.workspaceId, input.createdAt, input.updatedAt, input.backend ?? 'pi', input.approvalMode ?? 'ask', input.modelConfig ?? null);
  }

  getAgentSessionDefaults(backend: 'pi' | 'claude-code', workspaceId: string | null): { approvalMode: 'ask' | 'auto'; modelConfig: string | null } {
    const read = this.db.prepare('SELECT value FROM agent_session_preferences WHERE key = ?').pluck();
    const modelConfig = read.get(`model:${backend}`) as string | null | undefined;
    return { approvalMode: read.get(approvalPreferenceKey(workspaceId)) === 'auto' ? 'auto' : 'ask', modelConfig: modelConfig ?? null };
  }

  saveAgentSessionPreferences(id: string, patch: { approvalMode?: 'ask' | 'auto'; modelConfig?: string | null }): void {
    this.db.transaction(() => {
      const row = this.getAgentSession(id);
      if (!row) throw new Error(`agent_session 不存在: ${id}`);
      this.updateAgentSession(id, patch);
      const save = this.db.prepare('INSERT INTO agent_session_preferences (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      if (patch.approvalMode !== undefined) {
        const workspaceId = typeof row.workspace_id === 'string' ? row.workspace_id : null;
        save.run(approvalPreferenceKey(workspaceId), patch.approvalMode);
      }
      if (patch.modelConfig !== undefined) save.run(`model:${row.runtime_backend}`, patch.modelConfig);
    })();
  }

  getAgentSession(id: string): Record<string, unknown> | null {
    return (this.db.prepare('SELECT * FROM agent_sessions WHERE id = ? AND deleted_at IS NULL').get(id) as Record<string, unknown> | undefined) ?? null;
  }

  listAgentSessions(): Array<Record<string, unknown>> {
    return this.db.prepare(
      'SELECT * FROM agent_sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC',
    ).all() as Array<Record<string, unknown>>;
  }

  updateAgentSession(id: string, patch: Partial<{
    title: string;
    mode: 'discuss' | 'work';
    workspaceId: string | null;
    piSessionFile: string | null;
    modelConfig: string | null;
    approvalMode: 'ask' | 'auto';
    localResources: boolean;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    updatedAt: string;
    deletedAt: string;
  }>): void {
    const current = this.getAgentSession(id);
    if (!current) throw new Error(`agent_session 不存在: ${id}`);
    this.db.prepare(`
      UPDATE agent_sessions SET title=?, mode=?, workspace_id=?, pi_session_file=?,
        last_error_code=?, last_error_message=?, updated_at=?, deleted_at=?, model_config_json=?, local_resources=?, approval_mode=?
      WHERE id=?
    `).run(
      patch.title ?? current.title,
      patch.mode ?? current.mode,
      patch.workspaceId !== undefined ? patch.workspaceId : current.workspace_id,
      patch.piSessionFile !== undefined ? patch.piSessionFile : current.pi_session_file,
      patch.lastErrorCode !== undefined ? patch.lastErrorCode : current.last_error_code,
      patch.lastErrorMessage !== undefined ? patch.lastErrorMessage : current.last_error_message,
      patch.updatedAt ?? new Date().toISOString(),
      patch.deletedAt !== undefined ? patch.deletedAt : current.deleted_at,
      patch.modelConfig !== undefined ? patch.modelConfig : current.model_config_json,
      patch.localResources !== undefined ? Number(patch.localResources) : current.local_resources,
      patch.approvalMode ?? current.approval_mode,
      id,
    );
  }

  listSessionsByWorkspace(workspaceId: string): Array<Record<string, unknown>> {
    return this.db.prepare(
      'SELECT * FROM agent_sessions WHERE workspace_id = ? AND deleted_at IS NULL',
    ).all(workspaceId) as Array<Record<string, unknown>>;
  }

  // ===========================================================================
  // 任务编排（S6，设计 kb-agent-upgrade §5.4）：agent_tasks 访问器。
  // 状态机权威在 TaskService；本层只提供原子原语（read-modify-write 与
  // kb_builds 同模式，无业务判断）。
  // ===========================================================================

  createAgentTask(input: {
    id: string;
    sessionId: string;
    role: string;
    title: string;
    taskText: string;
    status: string;
    parentMode: 'discuss' | 'work';
    workspaceId: string | null;
    outputDir: string | null;
    toolsJson: string;
    pluginRevision: string | null;
    model: string | null;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO agent_tasks (id, session_id, role, title, task_text, status, parent_mode,
        workspace_id, output_dir, tools_json, plugin_revision, model, rounds,
        created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      input.id, input.sessionId, input.role, input.title, input.taskText, input.status,
      input.parentMode, input.workspaceId, input.outputDir, input.toolsJson,
      input.pluginRevision, input.model, input.createdAt, input.updatedAt,
    );
  }

  getAgentTask(id: string): Record<string, unknown> | null {
    return (this.db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined) ?? null;
  }

  updateAgentTask(id: string, patch: Partial<{
    status: string;
    rounds: number;
    model: string | null;
    resultText: string | null;
    resultTruncated: boolean;
    questionsText: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string;
    finishedAt: string;
    piSessionFile: string | null;
    resumeAnswersJson: string | null;
    updatedAt: string;
  }>): void {
    const current = this.getAgentTask(id);
    if (!current) throw new Error(`agent_task 不存在: ${id}`);
    const next = {
      status: patch.status ?? current.status,
      rounds: patch.rounds !== undefined ? patch.rounds : current.rounds,
      model: patch.model !== undefined ? patch.model : current.model,
      result_text: patch.resultText !== undefined ? patch.resultText : current.result_text,
      result_truncated: patch.resultTruncated !== undefined ? (patch.resultTruncated ? 1 : 0) : current.result_truncated ?? 0,
      questions_text: patch.questionsText !== undefined ? patch.questionsText : current.questions_text,
      error_code: patch.errorCode !== undefined ? patch.errorCode : current.error_code,
      error_message: patch.errorMessage !== undefined ? patch.errorMessage : current.error_message,
      started_at: patch.startedAt ?? current.started_at,
      finished_at: patch.finishedAt !== undefined ? patch.finishedAt : current.finished_at,
      pi_session_file: patch.piSessionFile !== undefined ? patch.piSessionFile : current.pi_session_file,
      resume_answers_json: patch.resumeAnswersJson !== undefined ? patch.resumeAnswersJson : current.resume_answers_json,
      updated_at: patch.updatedAt ?? new Date().toISOString(),
    };
    this.db.prepare(`
      UPDATE agent_tasks SET status=?, rounds=?, model=?, result_text=?, result_truncated=?, questions_text=?,
        error_code=?, error_message=?, started_at=?, finished_at=?, pi_session_file=?,
        resume_answers_json=?, updated_at=?
      WHERE id=?
    `).run(
      next.status, next.rounds, next.model, next.result_text, next.result_truncated, next.questions_text,
      next.error_code, next.error_message, next.started_at, next.finished_at,
      next.pi_session_file, next.resume_answers_json, next.updated_at, id,
    );
  }

  listAgentTasksBySession(sessionId: string): Array<Record<string, unknown>> {
    return this.db.prepare(
      'SELECT * FROM agent_tasks WHERE session_id = ? ORDER BY created_at ASC, id ASC',
    ).all(sessionId) as Array<Record<string, unknown>>;
  }

  listAgentTasksByIds(ids: string[]): Array<Record<string, unknown>> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.db.prepare(
      `SELECT * FROM agent_tasks WHERE id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
    ).all(...ids) as Array<Record<string, unknown>>;
  }

  /**
   * R2-05：是否存在非终态（queued/running/blocked）任务——插件管理互斥与
   * retireIdle 保护的活跃判定（TaskService.hasPendingWork 消费）。
   */
  hasActiveAgentTasks(): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS active FROM agent_tasks WHERE status IN ('queued','running','blocked') LIMIT 1",
    ).get() as { active: number } | undefined;
    return row != null;
  }

  /** 启动对账：queued/running → interrupted（blocked 保留可作答）。 */
  markInterruptedAgentTasks(): string[] {
    const info = this.db.prepare(`
      UPDATE agent_tasks SET status='interrupted',
        error_code=COALESCE(error_code,'interrupted'),
        error_message=COALESCE(error_message,'应用退出时任务未完成'),
        finished_at=datetime('now'), updated_at=datetime('now')
      WHERE status IN ('queued','running')
      RETURNING id
    `).all() as Array<{ id: string }>;
    return info.map((row) => row.id);
  }

  // ===========================================================================
  // 源库受控编辑（S11，设计 §7.4）：source_edits 访问器
  // 预编译语句全部经 getStatement；状态机 dirty|pushing|pushed|conflict 中
  // pushing/pushed/conflict 的写入者主要是 S12 写回链，这里只提供原子原语。
  // ===========================================================================

  private mapSourceEditRow(row: Record<string, any>): SourceEditRecord {
    return {
      objToken: row.obj_token,
      localRelPath: row.local_rel_path,
      state: row.state,
      baseObjEditTime: row.base_obj_edit_time ?? null,
      baseBodyHash: row.base_body_hash,
      currentBodyHash: row.current_body_hash,
      editCount: row.edit_count ?? 0,
      lastActor: row.last_actor,
      pushMode: row.push_mode ?? null,
      pushRevisionId: row.push_revision_id ?? null,
      lastErrorCode: row.last_error_code ?? null,
      lastErrorMessage: row.last_error_message ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      pushedAt: row.pushed_at ?? null,
    };
  }

  getSourceEdit(objToken: string): SourceEditRecord | null {
    const row = this.getStatement('SELECT * FROM source_edits WHERE obj_token = ?')
      .get(objToken) as Record<string, any> | undefined;
    return row ? this.mapSourceEditRow(row) : null;
  }

  /** 首次编辑建行（state='dirty'，edit_count=0 基线，随后 markDirty 收敛到 1）。 */
  createSourceEdit(input: {
    objToken: string;
    localRelPath: string;
    baseObjEditTime: number | string | null;
    baseBodyHash: string;
    currentBodyHash: string;
    lastActor: SourceEditActor | string;
  }): void {
    const now = new Date().toISOString();
    this.getStatement(`
      INSERT INTO source_edits
        (obj_token, local_rel_path, state, base_obj_edit_time, base_body_hash,
         current_body_hash, edit_count, last_actor, created_at, updated_at)
      VALUES (?, ?, 'dirty', ?, ?, ?, 0, ?, ?, ?)
    `).run(
      input.objToken,
      input.localRelPath,
      input.baseObjEditTime == null ? null : String(input.baseObjEditTime),
      input.baseBodyHash,
      input.currentBodyHash,
      input.lastActor,
      now,
      now,
    );
  }

  /** 后续编辑：state='dirty'、刷新当前哈希、计数+1（设计 §7.2 步骤 6）。 */
  markSourceEditDirty(
    objToken: string,
    patch: { currentBodyHash: string; lastActor: SourceEditActor | string },
  ): void {
    this.getStatement(`
      UPDATE source_edits
      SET state = 'dirty', current_body_hash = ?, last_actor = ?,
          edit_count = edit_count + 1, updated_at = ?, pushed_at = NULL
      WHERE obj_token = ?
    `).run(patch.currentBodyHash, patch.lastActor, new Date().toISOString(), objToken);
  }

  /** S12 写回链原语：置 pushed（成功）并记 push_mode/push_revision_id。 */
  markSourceEditPushed(
    objToken: string,
    patch: { pushMode?: string | null; pushRevisionId?: string | null } = {},
  ): void {
    this.getStatement(`
      UPDATE source_edits
      SET state = 'pushed', push_mode = COALESCE(?, push_mode),
          push_revision_id = COALESCE(?, push_revision_id),
          updated_at = ?, pushed_at = ?
      WHERE obj_token = ?
    `).run(
      patch.pushMode ?? null,
      patch.pushRevisionId ?? null,
      new Date().toISOString(),
      new Date().toISOString(),
      objToken,
    );
  }

  /** S12 写回链原语：置 pushing（推送执行中；SyncEngine/编辑面按 pending 阻断）。 */
  markSourceEditPushing(objToken: string): void {
    this.getStatement(`
      UPDATE source_edits
      SET state = 'pushing', last_error_code = NULL, last_error_message = NULL, updated_at = ?
      WHERE obj_token = ?
    `).run(new Date().toISOString(), objToken);
  }

  /** S12 写回链原语：置 conflict（revision 未来值/回读失配/结果未知/U20① 前置冲突）。 */
  markSourceEditConflict(
    objToken: string,
    error: { code: string; message: string },
  ): void {
    this.getStatement(`
      UPDATE source_edits
      SET state = 'conflict', last_error_code = ?, last_error_message = ?, updated_at = ?
      WHERE obj_token = ?
    `).run(error.code, error.message.slice(0, 500), new Date().toISOString(), objToken);
  }

  /** S12 写回链原语：推送失败回 dirty（保留 last_error_* 供 UI 展示；不推进 edit_count）。 */
  markSourceEditPushAborted(
    objToken: string,
    error?: { code: string; message: string },
  ): void {
    this.getStatement(`
      UPDATE source_edits
      SET state = 'dirty', last_error_code = ?, last_error_message = ?, updated_at = ?
      WHERE obj_token = ?
    `).run(
      error?.code ?? null,
      error ? error.message.slice(0, 500) : null,
      new Date().toISOString(),
      objToken,
    );
  }

  /**
   * S12 启动对账（设计 §7.4）：上次进程退出时未终态的 pushing 行置
   * conflict（push_interrupted，需用户核对云端后重推或放弃）。返回受影响行数。
   */
  markInterruptedSourceEditPushes(): number {
    const result = this.getStatement(`
      UPDATE source_edits
      SET state = 'conflict',
          last_error_code = 'push_interrupted',
          last_error_message = '推送中断（服务停止时仍在执行）：请核对飞书云端内容后重推或放弃修改',
          updated_at = ?
      WHERE state = 'pushing'
    `).run(new Date().toISOString());
    return result.changes;
  }

  /** 删除编辑行（revert 放弃修改 / 回拉成功后由 SyncEngine 调用）。 */
  clearSourceEdit(objToken: string): boolean {
    const result = this.getStatement('DELETE FROM source_edits WHERE obj_token = ?').run(objToken);
    return result.changes > 0;
  }

  listSourceEdits(): SourceEditRecord[] {
    return (this.getStatement('SELECT * FROM source_edits ORDER BY updated_at DESC')
      .all() as Array<Record<string, any>>).map((row) => this.mapSourceEditRow(row));
  }

  /** 会阻断同步与生命周期操作的行为（dirty/pushing/conflict）。 */
  listPendingSourceEdits(): SourceEditRecord[] {
    return (this.getStatement(`
      SELECT * FROM source_edits
      WHERE state IN ('dirty', 'pushing', 'conflict')
      ORDER BY updated_at DESC
    `).all() as Array<Record<string, any>>).map((row) => this.mapSourceEditRow(row));
  }

  // ===========================================================================
  // 写前锚点日志（P0-S3，设计 §4.1）：source_push_log 访问器。
  // 与 source_edits 独立：锚点行不随回拉清行删除；S4 回滚服务读
  // anchor_*/revert_*，S5 UI 读 outcome 展示写回记录。全部经 getStatement
  // 预编译；outcome 四态迁移由写回链（FeishuWriteService）驱动，本层只
  // 提供原子原语。
  // ===========================================================================

  private mapSourcePushLogRow(row: Record<string, any>): SourcePushLogRecord {
    return {
      id: row.id,
      objToken: row.obj_token,
      localRelPath: row.local_rel_path,
      mode: row.mode,
      actor: row.actor,
      preObjEditTime: row.pre_obj_edit_time ?? null,
      anchorHistoryId: row.anchor_history_id ?? null,
      anchorHistoryTime: row.anchor_history_time ?? null,
      anchorExact: row.anchor_exact === 1,
      anchorError: row.anchor_error ?? null,
      postRevisionId: row.post_revision_id ?? null,
      postObjEditTime: row.post_obj_edit_time ?? null,
      outcome: row.outcome,
      revertState: row.revert_state ?? null,
      revertHistoryId: row.revert_history_id ?? null,
      revertTaskId: row.revert_task_id ?? null,
      revertError: row.revert_error ?? null,
      revertedAt: row.reverted_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * 写前落锚点行（outcome='started'，§4.2 步骤 4）。id 形如
   * sp_<yyyymmddHHMMSS>_<6hex>；同秒多次推送由随机段区分。
   *
   * T4b-10：回滚链起步（mode='revert'）可携 revertState:'running'——在
   * revert 命令发出前就把 cloud_revert_running 互斥围栏落盘（写不进就
   * 不放行执行：insert 抛错直接失败，零云端调用）；后续 taskId 等关键
   * 字段持久化失败时围栏也不会丢（行至少保持 running，重启对账收敛）。
   */
  insertSourcePushLog(input: {
    objToken: string;
    localRelPath: string;
    mode: 'append' | 'overwrite' | 'revert';
    actor: SourceEditActor | string;
    preObjEditTime?: number | string | null;
    anchorHistoryId?: string | null;
    anchorHistoryTime?: string | null;
    anchorExact?: boolean;
    anchorError?: string | null;
    /** 仅回滚链起步用：立即初始化互斥态（其他调用方缺省 NULL，行为不变）。 */
    revertState?: 'running';
  }): string {
    const now = new Date();
    const stamp = [
      now.getUTCFullYear(), String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
      String(now.getUTCHours()).padStart(2, '0'),
      String(now.getUTCMinutes()).padStart(2, '0'),
      String(now.getUTCSeconds()).padStart(2, '0'),
    ].join('');
    const id = `sp_${stamp}_${Array.from({ length: 6 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')}`;
    this.getStatement(`
      INSERT INTO source_push_log
        (id, obj_token, local_rel_path, mode, actor, pre_obj_edit_time,
         anchor_history_id, anchor_history_time, anchor_exact, anchor_error,
         outcome, revert_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?)
    `).run(
      id,
      input.objToken,
      input.localRelPath,
      input.mode,
      input.actor,
      input.preObjEditTime == null ? null : String(input.preObjEditTime),
      input.anchorHistoryId ?? null,
      input.anchorHistoryTime ?? null,
      input.anchorExact === true ? 1 : 0,
      input.anchorError ?? null,
      input.revertState === 'running' ? 'running' : null,
      now.toISOString(),
      now.toISOString(),
    );
    return id;
  }

  getSourcePushLog(id: string): SourcePushLogRecord | null {
    const row = this.getStatement('SELECT * FROM source_push_log WHERE id = ?')
      .get(id) as Record<string, any> | undefined;
    return row ? this.mapSourcePushLogRow(row) : null;
  }

  /** 按 objToken 查最近锚点行（created_at 倒序；§4.3 push-log 路由与 S5 UI 消费）。 */
  listSourcePushLogs(objToken: string, limit = 20): SourcePushLogRecord[] {
    return (this.getStatement(`
      SELECT * FROM source_push_log
      WHERE obj_token = ?
      ORDER BY CASE WHEN revert_state IN ('running', 'unknown') THEN 0 ELSE 1 END,
        created_at DESC, id DESC
      LIMIT ?
    `).all(objToken, Math.max(1, Math.floor(limit))) as Array<Record<string, any>>)
      .map((row) => this.mapSourcePushLogRow(row));
  }

  /**
   * 锚点行状态更新（§4.2 步骤 6/7）：outcome 四态迁移 + 写后 revision /
   * 回拉后的 synced 值抄录。post* 字段仅在新值非空时覆盖（NULL 保留原值）。
   */
  updateSourcePushLog(
    id: string,
    patch: {
      outcome?: 'started' | 'pushed' | 'conflict' | 'failed' | 'unknown';
      postRevisionId?: string | null;
      postObjEditTime?: string | null;
    },
  ): boolean {
    const result = this.getStatement(`
      UPDATE source_push_log
      SET outcome = COALESCE(?, outcome),
          post_revision_id = COALESCE(?, post_revision_id),
          post_obj_edit_time = COALESCE(?, post_obj_edit_time),
          updated_at = ?
      WHERE id = ?
    `).run(
      patch.outcome ?? null,
      patch.postRevisionId ?? null,
      patch.postObjEditTime ?? null,
      new Date().toISOString(),
      id,
    );
    return result.changes > 0;
  }

  /**
   * P0-S3 启动对账（§4.1）：上次进程退出时残留的 started 行置 unknown
   * ——写回是否落地不确定，不自动判定成败（unknown 不自动重试，交
   * S5 UI「请对比云端当前」/下一次检测收敛）。返回受影响行数。
   */
  markInterruptedSourcePushLogs(): number {
    const result = this.getStatement(`
      UPDATE source_push_log
      SET outcome = 'unknown', updated_at = ?
      WHERE outcome = 'started'
    `).run(new Date().toISOString());
    return result.changes;
  }

  /**
   * P0-S4（§4.4）：按 objToken 取 revert_state='running' 的锚点行——
   * cloud_revert_running 互斥门的共享状态源（CloudHistoryService 新回滚、
   * FeishuWriteService.push 写回、P0-S9 标题同步同源消费）。
   */
  getRunningRevertPushLog(objToken: string): SourcePushLogRecord | null {
    const row = this.getStatement(`
      SELECT * FROM source_push_log
      WHERE obj_token = ? AND revert_state IN ('running', 'unknown')
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(objToken) as Record<string, any> | undefined;
    return row ? this.mapSourcePushLogRow(row) : null;
  }

  /** 全部 revert_state='running' 行（P0-S4 启动对账 + 轮询器续查）。 */
  listRunningRevertPushLogs(): SourcePushLogRecord[] {
    return (this.getStatement(`
      SELECT * FROM source_push_log
      WHERE revert_state = 'running'
      ORDER BY created_at ASC, id ASC
    `).all() as Array<Record<string, any>>).map((row) => this.mapSourcePushLogRow(row));
  }

  /**
   * P0-S4（§4.4）：锚点行回滚字段更新（revert_state 四态迁移 + task/error/
   * 完成时间）。与 updateSourcePushLog 同容错：字段仅在新值非空时覆盖
   *（NULL 保留原值；清态不需要——终态行由 prune 保留策略自然淘汰）。
   */
  updateSourcePushLogRevert(
    id: string,
    patch: {
      revertState?: 'running' | 'done' | 'failed' | 'unknown';
      revertHistoryId?: string | null;
      revertTaskId?: string | null;
      revertError?: string | null;
      revertedAt?: string | null;
    },
  ): boolean {
    const result = this.getStatement(`
      UPDATE source_push_log
      SET revert_state = COALESCE(?, revert_state),
          revert_history_id = COALESCE(?, revert_history_id),
          revert_task_id = COALESCE(?, revert_task_id),
          revert_error = COALESCE(?, revert_error),
          reverted_at = COALESCE(?, reverted_at),
          updated_at = ?
      WHERE id = ?
    `).run(
      patch.revertState ?? null,
      patch.revertHistoryId ?? null,
      patch.revertTaskId ?? null,
      patch.revertError ?? null,
      patch.revertedAt ?? null,
      new Date().toISOString(),
      id,
    );
    return result.changes > 0;
  }

  /** 单赢家解除未知回滚围栏；只允许依据任务终态或明确人工核对落账。 */
  resolveUnknownRevert(id: string, state: 'done' | 'failed' | 'resolved', detail: string | null): boolean {
    const now = new Date().toISOString();
    return this.getStatement(`
      UPDATE source_push_log SET revert_state = ?, revert_error = ?,
        outcome = CASE WHEN ? = 'done' THEN 'pushed' WHEN ? = 'failed' THEN 'failed' ELSE 'unknown' END,
        reverted_at = CASE WHEN ? = 'done' THEN ? ELSE reverted_at END, updated_at = ?
      WHERE id = ? AND revert_state = 'unknown'
    `).run(state, detail, state, state, state, now, now, id).changes > 0;
  }

  /**
   * 保留策略（§4.1）：每个 objToken 保留最近 keepPerToken 行，超出删最旧；
   * revert_state='running' 的行跳过（S4 轮询器仍需要它们）。返回删除行数。
   */
  pruneSourcePushLogs(keepPerToken = 50): number {
    const stale = this.getStatement(`
      SELECT id FROM source_push_log
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY obj_token ORDER BY created_at DESC, id DESC
          ) AS rn
          FROM source_push_log
        ) WHERE rn <= ?
      ) AND COALESCE(revert_state, '') NOT IN ('running', 'unknown')
    `).all(Math.max(1, Math.floor(keepPerToken))) as Array<{ id: string }>;
    if (stale.length === 0) return 0;
    const remove = this.getStatement('DELETE FROM source_push_log WHERE id = ?');
    for (const row of stale) remove.run(row.id);
    return stale.length;
  }

  // ===========================================================================
  // 安全移出 cloud_moves（P2-S6，设计 P2 §3.3/§3.4/§3.6）：访问器。
  // 与 source_push_log 同哲学：本层只提供原子原语，状态机迁移由服务层
  //（CloudMoveService）驱动；互斥门消费 getActiveCloudMove /
  // getLatestCloudMove。全部经 getStatement 预编译。
  // ===========================================================================

  private mapCloudMoveRow(row: Record<string, any>): CloudMoveRecord {
    return {
      id: row.id,
      objToken: row.obj_token,
      wikiNodeToken: row.wiki_node_token,
      watchedRootId: row.watched_root_id ?? null,
      title: row.title ?? null,
      targetFolderToken: row.target_folder_token ?? null,
      state: row.state,
      taskId: row.task_id ?? null,
      error: row.error ?? null,
      actor: row.actor,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * 落移出起步行（state='pending'，设计 §3.4 步骤 3）。id 形如
   * mv_<yyyymmddHHMMSS>_<6hex>（与 sp_ 同构；同秒多次由随机段区分）。
   */
  insertCloudMove(input: {
    objToken: string;
    wikiNodeToken: string;
    watchedRootId?: string | null;
    title?: string | null;
    targetFolderToken?: string | null;
    actor: string;
  }): string {
    const now = new Date();
    const stamp = [
      now.getUTCFullYear(), String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
      String(now.getUTCHours()).padStart(2, '0'),
      String(now.getUTCMinutes()).padStart(2, '0'),
      String(now.getUTCSeconds()).padStart(2, '0'),
    ].join('');
    const id = `mv_${stamp}_${Array.from({ length: 6 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')}`;
    this.getStatement(`
      INSERT INTO cloud_moves
        (id, obj_token, wiki_node_token, watched_root_id, title,
         target_folder_token, state, actor, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(
      id,
      input.objToken,
      input.wikiNodeToken,
      input.watchedRootId ?? null,
      input.title ?? null,
      input.targetFolderToken ?? null,
      input.actor,
      now.toISOString(),
      now.toISOString(),
    );
    return id;
  }

  getCloudMove(id: string): CloudMoveRecord | null {
    const row = this.getStatement('SELECT * FROM cloud_moves WHERE id = ?')
      .get(id) as Record<string, any> | undefined;
    return row ? this.mapCloudMoveRow(row) : null;
  }

  /** 列表（cloud.moves 命令面）：objToken 缺省全量；created_at 倒序。 */
  listCloudMoves(objToken?: string, limit = 50): CloudMoveRecord[] {
    const order = `ORDER BY CASE WHEN state IN ('pending', 'moving', 'unknown') THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ?`;
    const sql = objToken
      ? `SELECT * FROM cloud_moves WHERE obj_token = ? ${order}`
      : `SELECT * FROM cloud_moves ${order}`;
    const rows = objToken
      ? this.getStatement(sql).all(objToken, Math.max(1, Math.floor(limit))) as Array<Record<string, any>>
      : this.getStatement(sql).all(Math.max(1, Math.floor(limit))) as Array<Record<string, any>>;
    return rows.map((row) => this.mapCloudMoveRow(row));
  }

  /**
   * 状态机字段更新（§3.4/§3.6）：state 五态迁移 + task_id/error（新值
   * 非空时覆盖；清态不需要——终态行留存审计）。
   */
  updateCloudMove(
    id: string,
    patch: { state?: 'pending' | 'moving' | 'moved' | 'failed' | 'unknown'; taskId?: string | null; error?: string | null },
  ): boolean {
    const result = this.getStatement(`
      UPDATE cloud_moves
      SET state = COALESCE(?, state),
          task_id = COALESCE(?, task_id),
          error = COALESCE(?, error),
          updated_at = ?
      WHERE id = ?
    `).run(
      patch.state ?? null,
      patch.taskId ?? null,
      patch.error ?? null,
      new Date().toISOString(),
      id,
    );
    return result.changes > 0;
  }

  /** 核对结果只可从 unknown 单次收敛，避免并发核对覆盖已落盘终态。 */
  resolveUnknownCloudMove(id: string, state: 'moved' | 'failed', error: string | null): boolean {
    return this.getStatement(`UPDATE cloud_moves SET state = ?, error = ?, updated_at = ?
      WHERE id = ? AND state = 'unknown'`).run(state, error, new Date().toISOString(), id).changes > 0;
  }

  /**
   * cloud_move_running 互斥门的共享状态源（设计 §3.4 门控「无 running 的
   * 移出」；T4b-05 修订口径）：同一 objToken 存在 pending/moving 行 →
   * 进行中；存在 unknown 行 → 结果未定，同样持续围栏（超时/不可解析/
   * 重启对账都可能是「云端仍在执行或已执行」——不因轮询终止而解除）。
   * 查询任务终态或明确人工核对结束及去向后才不再命中本门。与
   * getRunningRevertPushLog 同风格（消费方：SourceEditService /
   * FeishuWriteService / CloudHistoryService / CloudMoveService 自身——
   * 四方共用同一围栏解释，不各自猜测）。
   */
  getActiveCloudMove(objToken: string): CloudMoveRecord | null {
    const row = this.getStatement(`
      SELECT * FROM cloud_moves
      WHERE obj_token = ? AND state IN ('pending', 'moving', 'unknown')
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(objToken) as Record<string, any> | undefined;
    return row ? this.mapCloudMoveRow(row) : null;
  }

  /**
   * 移出后本地语义门（设计 §3.5）：最近一行 state='moved' → 该文档已
   * 离开受管树（source_moved_out，编辑/写回拒绝）。
   */
  getLatestCloudMove(objToken: string): CloudMoveRecord | null {
    const row = this.getStatement(`
      SELECT * FROM cloud_moves
      WHERE obj_token = ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(objToken) as Record<string, any> | undefined;
    return row ? this.mapCloudMoveRow(row) : null;
  }

  /** 全部 moving 行（P2-S6 启动对账：有 task_id 续查，无则置 unknown）。 */
  listMovingCloudMoves(): CloudMoveRecord[] {
    return (this.getStatement(`
      SELECT * FROM cloud_moves
      WHERE state = 'moving'
      ORDER BY created_at ASC, id ASC
    `).all() as Array<Record<string, any>>).map((row) => this.mapCloudMoveRow(row));
  }

  /** 全部 pending 行（P2-S6 启动对账：起步行未完成 → 置 unknown）。 */
  listPendingCloudMoves(): CloudMoveRecord[] {
    return (this.getStatement(`
      SELECT * FROM cloud_moves
      WHERE state = 'pending'
      ORDER BY created_at ASC, id ASC
    `).all() as Array<Record<string, any>>).map((row) => this.mapCloudMoveRow(row));
  }

  // ===========================================================================
  // 反向发布 kb_publications（P1-S8，设计 P1 §4.2）
  // ===========================================================================

  private mapKbPublicationRow(row: Record<string, any>): KbPublicationRecord {
    return {
      kbPath: String(row.kb_path),
      cloudToken: row.cloud_token ?? null,
      cloudUrl: row.cloud_url ?? null,
      targetToken: String(row.target_token ?? ''),
      publishedReleaseId: row.published_release_id ?? null,
      publishedContentHash: row.published_content_hash ?? null,
      publishedObjEditTime: row.published_obj_edit_time ?? null,
      state: String(row.state ?? 'unknown'),
      warningsJson: row.warnings_json ?? null,
      lastError: row.last_error ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /** 整行 upsert（服务层全量传值；created_at 仅首播保留）。 */
  upsertKbPublication(row: KbPublicationUpsert): void {
    const now = new Date().toISOString();
    this.getStatement(`
      INSERT INTO kb_publications
        (kb_path, cloud_token, cloud_url, target_token, published_release_id,
         published_content_hash, published_obj_edit_time, state,
         warnings_json, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kb_path) DO UPDATE SET
        cloud_token = excluded.cloud_token,
        cloud_url = excluded.cloud_url,
        target_token = excluded.target_token,
        published_release_id = excluded.published_release_id,
        published_content_hash = excluded.published_content_hash,
        published_obj_edit_time = excluded.published_obj_edit_time,
        state = excluded.state,
        warnings_json = excluded.warnings_json,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(
      row.kbPath,
      row.cloudToken ?? null,
      row.cloudUrl ?? null,
      row.targetToken,
      row.publishedReleaseId ?? null,
      row.publishedContentHash ?? null,
      row.publishedObjEditTime ?? null,
      row.state,
      row.warningsJson ?? null,
      row.lastError ?? null,
      now,
      now,
    );
  }

  getKbPublication(kbPath: string): KbPublicationRecord | null {
    const row = this.getStatement('SELECT * FROM kb_publications WHERE kb_path = ?')
      .get(kbPath) as Record<string, any> | undefined;
    return row ? this.mapKbPublicationRow(row) : null;
  }

  listKbPublications(): KbPublicationRecord[] {
    return (this.getStatement('SELECT * FROM kb_publications ORDER BY kb_path')
      .all() as Array<Record<string, any>>)
      .map((row) => this.mapKbPublicationRow(row));
  }

  /**
   * 已发布云文档 token 全集（构建快照排除面，§4.1 防线 2）。T4b-07：
   * 排除集合是发布产物**谱系**——当前 cloud_token 与 warnings_json 归档的
   * previousCloudTokens 全部计入；重新发布（force 新建）后旧 token 即使
   * 被移入监听树/快捷归档也不得作为构建源（防自我喂养不变量）。
   */
  listPublishedCloudTokens(): string[] {
    const tokens = new Set<string>();
    const rows = this.getStatement(
      'SELECT cloud_token, warnings_json FROM kb_publications',
    ).all() as Array<{ cloud_token: string | null; warnings_json: string | null }>;
    for (const row of rows) {
      if (typeof row.cloud_token === 'string' && row.cloud_token.length > 0) {
        tokens.add(row.cloud_token);
      }
      if (typeof row.warnings_json === 'string' && row.warnings_json.length > 0) {
        try {
          const parsed = JSON.parse(row.warnings_json) as { previousCloudTokens?: unknown };
          if (Array.isArray(parsed?.previousCloudTokens)) {
            for (const token of parsed.previousCloudTokens) {
              if (typeof token === 'string' && token.length > 0) tokens.add(token);
            }
          }
        } catch {
          /* 损坏的 warnings_json 不影响当前 cloud_token 的排除 */
        }
      }
    }
    return [...tokens];
  }

  /**
   * P1-S8 启动对账（§4.2/§4.7）：残留 creating 行置 unknown——创建是否
   * 落地不确定，不自动重建（避免云端重复文档），交人工核对后经 force
   * 重新发布为新文档。返回受影响行数。
   */
  reconcileKbPublicationsCreating(): number {
    const result = this.getStatement(`
      UPDATE kb_publications
      SET state = 'unknown',
          last_error = '发布中断（服务停止时仍在创建）：请到发布根核对是否已生成文档后，以 force 重新发布为新文档',
          updated_at = ?
      WHERE state = 'creating'
    `).run(new Date().toISOString());
    return result.changes;
  }


  private getCreateTablesDDL(): string {
    return `
      -- Documents mapping table (v0.1.0 columns only; v0.2.0+ columns are
      -- added by applyAdditiveMigrations on existing databases, and included
      -- in the table definition for fresh databases so new installs match)
      CREATE TABLE IF NOT EXISTS documents (
        obj_token TEXT PRIMARY KEY,
        wiki_node_token TEXT,
        -- 2026-10：+ 'bitable'（多维表格完整同步）。旧库的 CHECK 不含该值，
        -- 由 migrateDocumentsObjTypeCheckForBitable 受控重建升级。
        obj_type TEXT NOT NULL CHECK(obj_type IN ('docx', 'sheet', 'slides', 'bitable', 'unknown')),
        title TEXT NOT NULL,
        local_md_path TEXT NOT NULL,
        last_synced_modify_time TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'synced' CHECK(status IN ('synced', 'changed', 'error', 'placeholder')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        -- v0.2.0 mapping-expansion (only present on fresh DBs; legacy DBs
        -- get these via ALTER in applyAdditiveMigrations)
        parent_node_token TEXT,
        space_id TEXT,
        obj_edit_time INTEGER,
        cloud_deleted INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT,
        local_sort_order INTEGER,
        -- v0.2.0 cloud-link-coverage (same pattern)
        original_link TEXT,
        cloud_match TEXT NOT NULL DEFAULT 'unknown',
        -- v0.2.0 structure-align Phase B (same pattern)
        watched_root_url TEXT,
        -- v5 runtime state. The legacy status/obj_edit_time fields above
        -- remain readable during the staged migration, but new detection
        -- logic treats these columns as authoritative.
        observed_obj_edit_time INTEGER,
        synced_obj_edit_time INTEGER,
        sync_state TEXT NOT NULL DEFAULT 'pending_added',
        pending_reason TEXT,
        watched_root_id TEXT,
        local_rel_path TEXT,
        missing_complete_count INTEGER NOT NULL DEFAULT 0,
        last_sync_error_code TEXT,
        has_child INTEGER NOT NULL DEFAULT 0,
        custom_folder_id TEXT
      );

      -- v0.1.0 indexes (columns always exist)
      CREATE INDEX IF NOT EXISTS idx_documents_wiki_node_token ON documents(wiki_node_token);
      CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
      CREATE INDEX IF NOT EXISTS idx_documents_local_md_path ON documents(local_md_path);

      -- v0.2.0 structure-align Phase B: local_dirs table (local directory ↔ feishu node mapping)
      CREATE TABLE IF NOT EXISTS localDirs (
        local_path TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        parent_path TEXT,
        watched_root_url TEXT,
        mapped_wiki_node_token TEXT,
        mapped_obj_token TEXT,
        cloud_match TEXT NOT NULL DEFAULT 'unknown'
                      CHECK(cloud_match IN ('synced','restricted','unknown','local_only')),
        auto_detected INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_local_dirs_watched_root ON localDirs(watched_root_url);
      CREATE INDEX IF NOT EXISTS idx_local_dirs_wiki_node    ON localDirs(mapped_wiki_node_token);
      CREATE INDEX IF NOT EXISTS idx_local_dirs_cloud_match  ON localDirs(cloud_match);
      CREATE INDEX IF NOT EXISTS idx_local_dirs_parent       ON localDirs(parent_path);

      -- 本地库隔离的用户屏蔽意图，索引/云端观测不得覆盖。
      CREATE TABLE IF NOT EXISTS sync_blocklist (
        knowledge_root TEXT NOT NULL, obj_token TEXT NOT NULL, title TEXT NOT NULL,
        wiki_node_token TEXT, blocked_at TEXT NOT NULL, PRIMARY KEY (knowledge_root,obj_token)
      );

      CREATE TABLE IF NOT EXISTS local_source_deletions (
        knowledge_root TEXT NOT NULL, obj_token TEXT NOT NULL, local_rel_path TEXT,
        original_link TEXT, deleted_at TEXT NOT NULL, PRIMARY KEY (knowledge_root,obj_token)
      );

      -- Operator-owned Feishu-side repair queue. These rows deliberately do
      -- not participate in the normal added/modified diff until the user has
      -- finished the cloud-side action and explicitly asks for a recheck.
      CREATE TABLE IF NOT EXISTS feishu_pending_items (
        obj_token TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        watched_root_id TEXT,
        reason_code TEXT NOT NULL,
        error TEXT NOT NULL,
        suggested_resolution TEXT NOT NULL DEFAULT '',
        repair_action TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        recheck_requested_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_pending_root ON feishu_pending_items(watched_root_id);
      CREATE INDEX IF NOT EXISTS idx_feishu_pending_recheck ON feishu_pending_items(recheck_requested_at);

      -- Sub-sheet mapping is a runtime dependency of SyncEngine, not an
      -- optional migration-script add-on. New installs must be able to sync
      -- a workbook before any manual migration has ever been run.
      CREATE TABLE IF NOT EXISTS sheet_sheets (
        sheet_obj_token TEXT NOT NULL,
        sheet_id TEXT NOT NULL,
        sheet_title TEXT NOT NULL,
        local_csv_path TEXT NOT NULL,
        local_md_path TEXT,
        last_synced_modify_time TEXT,
        status TEXT NOT NULL DEFAULT 'synced'
               CHECK(status IN ('synced', 'changed', 'error', 'placeholder')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (sheet_obj_token, sheet_id),
        FOREIGN KEY (sheet_obj_token) REFERENCES documents(obj_token) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_sheet_sheets_sheet_obj ON sheet_sheets(sheet_obj_token);
      CREATE INDEX IF NOT EXISTS idx_sheet_sheets_status ON sheet_sheets(status);

      -- Keep the runtime schema self-describing. Historic migration scripts
      -- may record their own version rows; table creation itself is
      -- idempotent and intentionally does not pretend those scripts ran.
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Sync log table
      CREATE TABLE IF NOT EXISTS sync_log (
        sync_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        success_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        duration INTEGER,
        context TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Custom-folder archive (quick-add flow). Each row is a user-created
      -- folder that collects scattered cloud docs under a local directory
      -- (_custom/<sanitized-name>). Documents link back via custom_folder_id.
      CREATE TABLE IF NOT EXISTS custom_folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        local_rel_path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_custom_folders_local_rel_path ON custom_folders(local_rel_path);

      -- Run log table
      CREATE TABLE IF NOT EXISTS run_log (
        log_id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL DEFAULT (datetime('now')),
        level TEXT NOT NULL CHECK(level IN ('debug', 'info', 'warn', 'error')),
        message TEXT NOT NULL,
        context TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_run_log_timestamp ON run_log(timestamp);
      CREATE INDEX IF NOT EXISTS idx_run_log_level ON run_log(level);

      -- =====================================================================
      -- Agent 标准知识库（F1，设计 §5.3）。全部为新增表，回滚时可直接删除。
      -- =====================================================================

      -- 标准库构建历史。发布真相 = outputRoot/CURRENT.json + manifest；
      -- 本表只存构建历史，可由 manifest 重建（启动对账以指针为准）。
      CREATE TABLE IF NOT EXISTS kb_source_exclusions (
        knowledge_root TEXT NOT NULL,
        obj_token TEXT NOT NULL,
        excluded_at TEXT NOT NULL,
        exclusion_kind TEXT NOT NULL DEFAULT 'build_selection',
        PRIMARY KEY (knowledge_root, obj_token)
      );

      CREATE TABLE IF NOT EXISTS kb_builds (
        ${KB_BUILDS_COLUMNS_DDL}
      );
      CREATE INDEX IF NOT EXISTS idx_kb_builds_status ON kb_builds(status);
      CREATE INDEX IF NOT EXISTS idx_kb_builds_created ON kb_builds(created_at);

      -- Agent 会话元数据。消息历史真相在 pi 会话 JSONL
      -- （<dataRoot>/agent/sessions/），本表只存元数据与状态。
      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('discuss', 'work')),
        workspace_id TEXT,
        pi_session_file TEXT,
        model_config_json TEXT,
        runtime_backend TEXT NOT NULL DEFAULT 'pi',
        local_resources INTEGER NOT NULL DEFAULT 0,
        approval_mode TEXT NOT NULL DEFAULT 'ask' CHECK(approval_mode IN ('ask', 'auto')),
        last_error_code TEXT,
        last_error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated ON agent_sessions(updated_at);
      CREATE TABLE IF NOT EXISTS agent_session_preferences (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      -- =====================================================================
      -- 源库受控编辑（S11，设计 §7.4）。新表：CREATE TABLE IF NOT EXISTS 对
      -- 旧库同样新建，无需 documents 列迁移；写回链字段（push_mode/
      -- push_revision_id/last_error_*）由 S12 写入。
      -- =====================================================================
      CREATE TABLE IF NOT EXISTS source_edits (
        obj_token TEXT PRIMARY KEY,
        local_rel_path TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('dirty', 'pushing', 'pushed', 'conflict')),
        base_obj_edit_time TEXT,
        base_body_hash TEXT NOT NULL,
        current_body_hash TEXT NOT NULL,
        edit_count INTEGER NOT NULL DEFAULT 0,
        last_actor TEXT NOT NULL,
        push_mode TEXT,
        push_revision_id TEXT,
        last_error_code TEXT,
        last_error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        pushed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_source_edits_state ON source_edits(state);

      -- =====================================================================
      -- 任务编排（S6，设计 kb-agent-upgrade §5.4）。状态机权威在 server
      -- （TaskService）；消息历史真相在子任务 pi 会话 JSONL
      -- （<dataRoot>/agent/sessions/tasks/）；pi_session_file /
      -- resume_answers_json 为 S6 additive 列（服务重启后 resume 自包含）。
      -- =====================================================================
      CREATE TABLE IF NOT EXISTS agent_tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL,
        task_text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','done','blocked','failed','cancelled','interrupted')),
        parent_mode TEXT NOT NULL,
        workspace_id TEXT,
        output_dir TEXT,
        tools_json TEXT NOT NULL,
        plugin_revision TEXT,
        model TEXT,
        rounds INTEGER NOT NULL DEFAULT 0,
        result_text TEXT,
        result_truncated INTEGER NOT NULL DEFAULT 0,
        questions_text TEXT,
        error_code TEXT,
        error_message TEXT,
        pi_session_file TEXT,
        resume_answers_json TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_tasks_session ON agent_tasks(session_id, created_at);

      -- =====================================================================
      -- 写前锚点日志（P0-S3，lark-cli-newcaps-P0 §4.1）。行生命周期独立于
      -- source_edits（回拉成功后 source_edits 行被删除，锚点独立留存）；
      -- revert_* 列由 P0-S4 回滚服务写入。与 applyAdditiveMigrations 的
      -- 新表 exec 双登记。
      -- =====================================================================
      CREATE TABLE IF NOT EXISTS source_push_log (
        id TEXT PRIMARY KEY,
        obj_token TEXT NOT NULL,
        local_rel_path TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('append','overwrite','revert')),
        actor TEXT NOT NULL,
        pre_obj_edit_time TEXT,
        anchor_history_id TEXT,
        anchor_history_time TEXT,
        anchor_exact INTEGER NOT NULL DEFAULT 0,
        anchor_error TEXT,
        post_revision_id TEXT,
        post_obj_edit_time TEXT,
        outcome TEXT NOT NULL CHECK(outcome IN ('started','pushed','conflict','failed','unknown')),
        revert_state TEXT,
        revert_history_id TEXT,
        revert_task_id TEXT,
        revert_error TEXT,
        reverted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_source_push_log_token ON source_push_log(obj_token, created_at);

      -- =====================================================================
      -- 反向发布（P1-S8，设计 P1 §4.2）：标准库路径 ↔ 云文档映射与发布
      -- 状态机。新表：CREATE TABLE IF NOT EXISTS 对旧库同样新建；与
      -- applyAdditiveMigrations 的新表 exec 双登记。
      -- =====================================================================
      CREATE TABLE IF NOT EXISTS kb_publications (
        kb_path TEXT PRIMARY KEY,
        cloud_token TEXT,
        cloud_url TEXT,
        target_token TEXT NOT NULL,
        published_release_id TEXT,
        published_content_hash TEXT,
        published_obj_edit_time TEXT,
        state TEXT NOT NULL CHECK(state IN (
          'creating','published','published_with_warnings','conflict',
          'failed','unknown','kb_removed','cloud_missing')),
        warnings_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kb_publications_cloud ON kb_publications(cloud_token);

      -- =====================================================================
      -- 引用图（P1-S3，设计 P1 §2.2）：源文档 → 引用目标的出边集合。写入
      -- 点在 SyncEngine 提交事务内（先删该源旧边再插新边）；源文档行删除
      -- 时同事务删除出边，作为 target 的边保留（指向已不存在文档是真实
      -- 信息）。与 applyAdditiveMigrations 的新表 exec 双登记。
      -- =====================================================================
      CREATE TABLE IF NOT EXISTS source_references (
        src_obj_token TEXT NOT NULL,
        target_token TEXT NOT NULL,
        target_type TEXT NOT NULL,
        origin TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT,
        occurrences INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (src_obj_token, target_token, origin, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_source_references_target ON source_references(target_token);

      -- =====================================================================
      -- 评论溯源（P2-S4，设计 §5.1）：同步事务内采集 reference_map.comments
      -- 组。meta 行区分「没有评论」（total=0）与「从未采集」（无行，非
      -- docx 或未同步过）；comments.tips 存在即 truncated=1（不补全）。
      -- 评论不进构建输入（不变量 1），仅 raw_comments 只读工具与预览面
      -- 板消费。与 applyAdditiveMigrations 的新表 exec 双登记。
      -- =====================================================================
      CREATE TABLE IF NOT EXISTS source_comments (
        src_obj_token TEXT NOT NULL,
        comment_ref TEXT NOT NULL,
        text TEXT NOT NULL,
        quote TEXT,
        author TEXT,
        created_at_cloud TEXT,
        solved INTEGER,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (src_obj_token, comment_ref)
      );
      CREATE TABLE IF NOT EXISTS source_comment_meta (
        src_obj_token TEXT PRIMARY KEY,
        total INTEGER NOT NULL,
        truncated INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- P2-S6 安全移出（设计 §3.3；状态机任务书命名，与 initialize() 建
      -- 表段双登记）：pending/moving/moved/failed/unknown。
      CREATE TABLE IF NOT EXISTS cloud_moves (
        id TEXT PRIMARY KEY,
        obj_token TEXT NOT NULL,
        wiki_node_token TEXT NOT NULL,
        watched_root_id TEXT,
        title TEXT,
        target_folder_token TEXT,
        state TEXT NOT NULL CHECK(state IN ('pending','moving','moved','failed','unknown')),
        task_id TEXT,
        error TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_moves_token ON cloud_moves(obj_token, created_at);
    `;
  }
}

// ===========================================================================
// Module-level helpers (no class state, safe to share across instances)
// ===========================================================================

/** P2-S6：cloud_moves 存储行（snake_case 列的驼峰投射；状态机见建表段注释）。 */
export interface CloudMoveRecord {
  id: string;
  objToken: string;
  wikiNodeToken: string;
  watchedRootId: string | null;
  title: string | null;
  /** NULL = 个人空间根（设计 §3.3）。 */
  targetFolderToken: string | null;
  state: 'pending' | 'moving' | 'moved' | 'failed' | 'unknown';
  taskId: string | null;
  error: string | null;
  actor: string;
  createdAt: string;
  updatedAt: string;
}

/** P1-S3：引用边写入入参（与抽取层 SourceReferenceEdge 字段同名，title ↔ label 列；LMS 不反向依赖 kb/）。 */
export interface SourceReferenceInsert {
  targetToken: string;
  targetType: string;
  title?: string | null;
  origin: 'body' | 'refmap';
  kind: string;
  occurrences: number;
}

/** P1-S3：source_references 存储行（snake_case 列的驼峰投射）。 */
export interface SourceReferenceRow {
  srcObjToken: string;
  targetToken: string;
  targetType: string;
  label: string | null;
  origin: 'body' | 'refmap';
  kind: string;
  occurrences: number;
  updatedAt: string;
}

/** P1-S3：入边行（按目标反查，§2.3）；附源文档元数据（源行已删时为 null）。 */
export interface IncomingReferenceRow extends SourceReferenceRow {
  srcTitle: string | null;
  srcLocalRelPath: string | null;
}

/** P2-S4：评论写入入参（与解析层 ParsedSourceComment 字段同名；LMS 不反向依赖 kb/）。 */
export interface SourceCommentInsert {
  commentRef: string;
  text: string;
  quote?: string | null;
  author?: string | null;
  createdAtCloud?: string | null;
  solved?: boolean | null;
}

/** P2-S4：source_comments 存储行（snake_case 列的驼峰投射；solved 三态 true/false/null）。 */
export interface SourceCommentRow {
  srcObjToken: string;
  commentRef: string;
  text: string;
  quote: string | null;
  author: string | null;
  createdAtCloud: string | null;
  solved: boolean | null;
  updatedAt: string;
}

/** P2-S4：source_comment_meta 存储行；无行 = 从未采集。 */
export interface SourceCommentMetaRow {
  srcObjToken: string;
  total: number;
  truncated: boolean;
  updatedAt: string;
}

function mapReferenceRow(row: Record<string, unknown>): SourceReferenceRow {
  return {
    srcObjToken: String(row.src_obj_token ?? ''),
    targetToken: String(row.target_token ?? ''),
    targetType: String(row.target_type ?? 'unknown'),
    label: typeof row.label === 'string' ? row.label : null,
    origin: row.origin === 'refmap' ? 'refmap' : 'body',
    kind: String(row.kind ?? ''),
    occurrences: Number(row.occurrences) || 0,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : '',
  };
}

/**
 * Extract the feishu wiki node token from a wiki URL.
 *
 *   https://qcnbafdrjx7n.feishu.cn/wiki/<token>
 *
 * Returns the empty string when the URL does not match the expected
 * shape. Callers should treat empty as "unknown".
 */
function parseNodeTokenFromUrl(url: string): string {
  const m = url.match(/\/wiki\/([A-Za-z0-9]+)/);
  return m ? m[1] : '';
}
