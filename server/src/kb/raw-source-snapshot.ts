/**
 * RawSourceSnapshot — 原始库快照（设计 §6.1）
 *
 * 源集合 = documents 中已有成功本地同步版本、local_rel_path 非空且文件
 * 存在的行（结构树成员与 _custom/ 归档都算）。成功版本由
 * synced_obj_edit_time / sync_state / 历史 status='synced' 等基线证据，
 * 或由身份唯一匹配的本地历史文件投影判断；投影不更改同步状态。
 * —— 不能只过滤当前 status='synced'：检测把状态改成 changed、后续同步
 * 失败标 error 时，已有本地版本仍是合法原始源。
 *
 * 原始库在全链路只有读操作；读取时校验 realpath 围栏与 sha256。
 *
 * P0.1b：发布快照的「冻结基准回退」视图（snapshotWithFrozenBaseline）——
 * 本轮未被任何新写/晋升文档引用、且基准 release 存有不可变 sourceContents
 * 的纯沿用源，在构建期间被外部修改时不抛 source_changed_during_build，
 * 改为返回基准冻结内容；工作集与本轮引用源的安全底线不变。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPathInside, PathGuardError, resolveInside } from '../agent/path-guard.js';
import type { DocumentRecord } from '../types/index.js';
import type { RawSourceSnapshotEntry } from '../types/agent-knowledge.js';

// 快照条目类型的权威出口在 types/agent-knowledge；此处转发供 kb 层同款导入
// （publish-readiness 等兄弟模块按 raw-source-snapshot 导入该类型）。
export type { RawSourceSnapshotEntry };

/** 判断一行是否有成功本地版本的基线证据。 */
export function hasSuccessfulLocalVersion(record: DocumentRecord): boolean {
  // 身份与路径已由本地源投影校验；不修改持久化的云端同步状态。
  if (record.recoveredLocalVersion) return true;
  if (record.syncedObjEditTime !== null && record.syncedObjEditTime !== undefined) return true;
  if (record.syncState === 'synced') return true;
  if (record.status === 'synced') return true;
  // 旧 IndexScanner 的成功本地版本可能只有时间戳，后续云端观测可把状态改为 changed/error。
  if (typeof record.lastSyncedAt === 'string' && record.lastSyncedAt.trim()
    && Number.isFinite(Date.parse(record.lastSyncedAt)) && Date.parse(record.lastSyncedAt) > 0) return true;
  // 首次未成功同步的 placeholder 排除；error 行若从未成功过也排除
  return false;
}

/** 从 DB 行构造候选源集合（不读文件）。 */
export function collectSourceCandidates(documents: DocumentRecord[]): DocumentRecord[] {
  const seen = new Set<string>();
  const result: DocumentRecord[] = [];
  for (const record of documents) {
    if (!record.objToken || seen.has(record.objToken)) continue;
    if (!record.localRelPath || record.localRelPath.trim().length === 0) continue;
    // cloudDeleted 是云端观测；只要成功本地版本仍在，就不能冒充本地源删除。
    if (!hasSuccessfulLocalVersion(record)) continue;
    seen.add(record.objToken);
    result.push(record);
  }
  return result;
}

export interface SnapshotBuildResult {
  entries: RawSourceSnapshotEntry[];
  /** 候选存在但文件缺失（不算源删除——只是暂不可读） */
  missingFiles: Array<{ objToken: string; relPath: string }>;
}

/** 计算一个源的完整性哈希：主文档 + sheet CSV 附件（scan/readVerified 共用）。 */
function resolveAttachment(root: string, csvPath: string): string {
  const rootReal = fs.realpathSync.native(root);
  // macOS /var ↔ /private/var、/tmp ↔ /private/tmp 等根别名先归一，不能误拒合法绝对路径。
  const relative = path.isAbsolute(csvPath) ? path.relative(rootReal, fs.realpathSync.native(csvPath)) : csvPath;
  const resolved = resolveInside(rootReal, relative, 'read');
  if (!fs.statSync(resolved).isFile()) throw new PathGuardError('not_found', 'CSV 附件不是普通文件');
  return resolved;
}

export type SourceFileKind = 'markdown' | 'workbook' | 'external' | 'csv';

export function visitSourceFiles(realPath: string, csvPaths: string[], root: string,
  visit: (kind: SourceFileKind, name: string, bytes: Buffer) => void): void {
  const bytes = fs.readFileSync(realPath);
  visit('markdown', path.basename(realPath), bytes);
  // A text derivative can stay byte-identical when only images/layout change.
  // Pin the actual XLSX source as part of every raw-source snapshot as well.
  const sourceMarker = /^\s+source_workbook: ("[^\n]+")\s*$/m.exec(bytes.toString('utf-8'))?.[1];
  if (sourceMarker) {
    const sourceName: unknown = JSON.parse(sourceMarker);
    if (typeof sourceName !== 'string' || /[\\/]/.test(sourceName) || !/\.xlsx$/i.test(sourceName)) {
      throw new PathGuardError('path_escape', 'Excel 原始源路径无效');
    }
    const workbookPath = path.join(path.dirname(realPath), sourceName);
    visit('workbook', sourceName, fs.readFileSync(resolveAttachment(root, workbookPath)));
    // Reconstructed sheets can have external source attachments (e.g. videos).
    // Include their bytes so a changed/missing attachment cannot reuse a build
    // snapshot that was created from an intact workbook bundle.
    const metadataPath = `${workbookPath}.metadata.json`;
    if (fs.existsSync(metadataPath)) {
      const metadataReal = resolveAttachment(root, metadataPath);
      if (fs.statSync(metadataReal).size > 8 * 1024 * 1024) throw new Error('Excel 来源元数据过大');
      const metadata = JSON.parse(fs.readFileSync(metadataReal, 'utf8'));
      const seen = new Set<string>();
      for (const attachment of metadata.attachments ?? []) {
        if (typeof attachment.relativePath !== 'string'
          || !/^attachments\/[a-f0-9]{64}-[^/\\]+$/.test(attachment.relativePath)) {
          throw new PathGuardError('path_escape', 'Excel 附件路径无效');
        }
        if (seen.has(attachment.relativePath)) continue;
        seen.add(attachment.relativePath);
        visit('external', attachment.relativePath,
          fs.readFileSync(resolveAttachment(root, path.join(path.dirname(realPath), attachment.relativePath))));
      }
    }
  }
  for (const csv of csvPaths) {
    visit('csv', path.basename(csv), fs.readFileSync(resolveAttachment(root, csv)));
  }
}

export function computeSourceHash(realPath: string, csvPaths: string[], root = path.dirname(realPath)): string {
  const combined = crypto.createHash('sha256');
  visitSourceFiles(realPath, csvPaths, root, (_kind, _name, bytes) => { combined.update(bytes); });
  return `sha256:${combined.digest('hex')}`;
}

export class RawSourceSnapshot {
  private readonly entriesByToken = new Map<string, RawSourceSnapshotEntry>();

  constructor(
    entries: RawSourceSnapshotEntry[],
    private readonly options: {
      knowledgeBaseRoot?: string;
      sheetCsvPaths?: (objToken: string) => string[];
    } = {},
  ) {
    for (const entry of entries) {
      this.entriesByToken.set(entry.objToken, entry);
    }
  }

  static fromEntries(
    entries: RawSourceSnapshotEntry[],
    options: {
      knowledgeBaseRoot?: string;
      sheetCsvPaths?: (objToken: string) => string[];
    } = {},
  ): RawSourceSnapshot {
    return new RawSourceSnapshot(entries, options);
  }

  /**
   * 扫描原始库生成快照：sha256 冻结 + realpath 围栏。
   * knowledgeBaseRoot 为空或不存在时返回空快照（构建前置校验另行报错）。
   */
  static scan(
    knowledgeBaseRoot: string,
    documents: DocumentRecord[],
    sheetCsvPaths: (objToken: string) => string[] = () => [],
  ): SnapshotBuildResult {
    const entries: RawSourceSnapshotEntry[] = [];
    const missingFiles: Array<{ objToken: string; relPath: string }> = [];
    if (!knowledgeBaseRoot) return { entries, missingFiles };

    let rootReal: string | null = null;
    try {
      rootReal = fs.realpathSync.native(knowledgeBaseRoot);
    } catch {
      return { entries, missingFiles };
    }

    for (const record of collectSourceCandidates(documents)) {
      const target = path.join(rootReal, record.localRelPath!);
      let targetReal: string;
      try {
        targetReal = fs.realpathSync.native(target);
      } catch {
        missingFiles.push({ objToken: record.objToken, relPath: record.localRelPath! });
        continue;
      }
      if (!isPathInside(rootReal, targetReal)) {
        // 越出围栏的行不进快照（防御：localRelPath 被污染）
        missingFiles.push({ objToken: record.objToken, relPath: record.localRelPath! });
        continue;
      }
      // 主文件已确认存在；附件失效/逃逸必须使整次扫描失败，不能静默把已有源当成删除。
      const contentHash = computeSourceHash(targetReal, sheetCsvPaths(record.objToken), rootReal);
      entries.push({
        objToken: record.objToken,
        objType: record.objType,
        title: record.title || record.localRelPath!,
        relPath: record.localRelPath!,
        contentHash,
        objEditTime: record.observedObjEditTime != null
          ? String(record.observedObjEditTime)
          : record.objEditTime != null ? String(record.objEditTime) : null,
      });
    }
    return { entries, missingFiles };
  }

  get entries(): RawSourceSnapshotEntry[] {
    return [...this.entriesByToken.values()];
  }

  get(objToken: string): RawSourceSnapshotEntry | null {
    return this.entriesByToken.get(objToken) ?? null;
  }

  has(objToken: string): boolean {
    return this.entriesByToken.has(objToken);
  }

  get size(): number {
    return this.entriesByToken.size;
  }

  /**
   * 计算一个源的完整性哈希：主文档 + sheet CSV 附件。scan 与
   * readVerified 必须用同一函数，否则 sheet 文档会被误判为构建期间变更。
   */
  private computeHash(realPath: string, objToken: string, root: string): string {
    return computeSourceHash(realPath, this.options.sheetCsvPaths?.(objToken) ?? [], root);
  }

  /**
   * 读取快照内原始文件并校验：realpath 在 root 内且当前 sha256 与快照
   * 一致。不一致 → source_changed_during_build。
   */
  readVerified(
    knowledgeBaseRoot: string,
    objToken: string,
  ): { content: string; realPath: string; entry: RawSourceSnapshotEntry; attachments: Array<{ path: string; content: string }> } {
    const entry = this.entriesByToken.get(objToken);
    if (!entry) {
      throw new PathGuardError('not_found', `objToken 不在快照内: ${objToken}`);
    }
    const rootReal = fs.realpathSync.native(knowledgeBaseRoot);
    const target = path.join(rootReal, entry.relPath);
    const targetReal = fs.realpathSync.native(target);
    if (!isPathInside(rootReal, targetReal)) {
      throw new PathGuardError('path_escape', `原始源越出知识库根: ${entry.relPath}`);
    }
    const stat = fs.statSync(targetReal);
    if (!stat.isFile()) {
      throw new PathGuardError('not_found', `原始源不是文件: ${entry.relPath}`);
    }
    const currentHash = this.computeHash(targetReal, objToken, rootReal);
    if (currentHash !== entry.contentHash) {
      throw new PathGuardError(
        'source_changed_during_build',
        `原始源在构建期间被修改: ${entry.relPath}（期望 ${entry.contentHash.slice(0, 16)}… 实际 ${currentHash.slice(0, 16)}…）`,
      );
    }
    const attachments: Array<{ path: string; content: string }> = [];
    for (const csv of this.options.sheetCsvPaths?.(objToken) ?? []) {
      attachments.push({ path: csv, content: fs.readFileSync(resolveAttachment(rootReal, csv), 'utf-8') });
    }
    return { content: fs.readFileSync(targetReal, 'utf-8'), realPath: targetReal, entry, attachments };
  }
}

/** 冻结基准内容（与 progressive-source-snapshot.ts 的 FrozenSource 同形）。 */
export interface FrozenSourceContent {
  content: string;
  attachments: Array<{ path: string; content: string }>;
}

/**
 * 发布快照的只读「冻结基准回退」视图（与 progressive-source-snapshot.ts 阶段
 * 发布同一语义）：
 * - frozenTokens：已确认磁盘与冻结哈希不一致、直接回退基准内容的源；
 * - eligibleTokens：允许回退的源（必须是本轮不依赖磁盘现状的纯沿用源）；
 *   其余源（工作集、本轮新写/晋升文档引用的源）照常实时读盘校验，漂移即抛
 *   source_changed_during_build；
 * - freeze(token)：从基准 release 取冻结内容；返回 null 表示基准内容不可得
 *   （无法回退）→ 原样抛出磁盘校验错误（fail-closed）。
 * 返回的 entry 仍是快照冻结条目（豁免源的冻结哈希 == 基准哈希），因此发布
 * manifest.sourceSnapshot 与 sourceContents 自洽。
 */
export function snapshotWithFrozenBaseline(input: {
  snapshot: RawSourceSnapshot;
  eligibleTokens: ReadonlySet<string>;
  frozenTokens?: ReadonlySet<string>;
  releaseRoot: string;
  freeze: (objToken: string) => FrozenSourceContent | null;
}): RawSourceSnapshot {
  const frozen = new Map<string, FrozenSourceContent>();
  const freeze = (token: string): FrozenSourceContent | null => {
    const content = input.freeze(token);
    if (content) frozen.set(token, content);
    return content;
  };
  for (const token of input.frozenTokens ?? []) {
    if (input.eligibleTokens.has(token)) freeze(token);
  }
  const frozenRealPath = path.join(input.releaseRoot, 'source-contents.json');
  return new class extends RawSourceSnapshot {
    override readVerified(root: string, token: string) {
      const entry = this.get(token);
      if (!entry) throw new PathGuardError('not_found', `objToken 不在快照内: ${token}`);
      const prior = frozen.get(token);
      if (prior) return { ...prior, realPath: frozenRealPath, entry };
      try {
        return input.snapshot.readVerified(root, token);
      } catch (error) {
        // 评估后、读取前才漂移的纯沿用源：同样回退基准冻结内容（仅当基准哈希
        // 与冻结哈希一致——否则该源不在 eligibleTokens 内，原样抛出）。
        if (!(error instanceof PathGuardError) || error.code !== 'source_changed_during_build'
          || !input.eligibleTokens.has(token)) throw error;
        const baseline = freeze(token);
        if (!baseline) throw error;
        return { ...baseline, realPath: frozenRealPath, entry };
      }
    }
  }(input.snapshot.entries);
}
