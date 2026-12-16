/** 将可验证的历史本地版本投影为只读构建源，不改写索引或云端同步状态。 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveInsideReal, resolveInsideRealAsync, resolveRootReal, resolveRootRealAsync } from '../agent/path-guard.js';
import { localPathState, localPathStateAsync, type LocalPathState } from '../modules/local-path-state.js';
import { toPortableRelative } from '../modules/path-resolver.js';
import {
  readLocalDocumentIdentity,
  readLocalDocumentIdentityAsync,
  recoverLocalDocument,
  recoverLocalDocumentAsync,
} from '../modules/recover-local-document.js';
import type { RawSourceSnapshotEntry } from '../types/agent-knowledge.js';
import type { DocumentRecord } from '../types/index.js';
import { hasSuccessfulLocalVersion } from './raw-source-snapshot.js';

function buildRecoveredPublishedRecord(
  source: RawSourceSnapshotEntry,
  file: string,
  identity: ReturnType<typeof readLocalDocumentIdentity>,
): DocumentRecord | null {
  if (identity?.obj_token !== source.objToken) return null;
  const type = source.objType;
  return {
    objToken: source.objToken, title: source.title,
    objType: type === 'docx' || type === 'sheet' || type === 'slides' || type === 'bitable' || type === 'pptx' ? type : 'unknown',
    wikiNodeToken: identity.wiki_node_token ?? null, originalLink: identity.original_link ?? null,
    localMdPath: file, localRelPath: source.relPath,
    lastSyncedAt: '', lastSyncedModifyTime: '', status: 'synced', recoveredLocalVersion: true,
  };
}

/** A published identity can outlive its local index row, e.g. after removal of
 * a watched root. Reattach only a matching file at its published location. */
export function recoverPublishedSource(root: string, source: RawSourceSnapshotEntry): DocumentRecord | null {
  try {
    const file = resolveInsideReal(resolveRootReal(root), source.relPath, 'read');
    if (!fs.statSync(file).isFile()) return null;
    return buildRecoveredPublishedRecord(source, file, readLocalDocumentIdentity(file));
  } catch { return null; }
}

export async function recoverPublishedSourceAsync(
  root: string,
  source: RawSourceSnapshotEntry,
  rootReal?: string,
): Promise<DocumentRecord | null> {
  try {
    const resolvedRoot = rootReal ?? await resolveRootRealAsync(root);
    const file = await resolveInsideRealAsync(resolvedRoot, source.relPath, 'read');
    if (!(await fs.promises.stat(file)).isFile()) return null;
    return buildRecoveredPublishedRecord(source, file, await readLocalDocumentIdentityAsync(file));
  } catch { return null; }
}

export function recoverUnindexedPublishedSources(root: string, documents: DocumentRecord[],
  published: RawSourceSnapshotEntry[], deleted: ReadonlySet<string>): DocumentRecord[] {
  if (!root || !published.length) return documents;
  const tokens = new Set(documents.map(doc => doc.objToken));
  const pathKey = (file: string) => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);
  const occupied = new Set(documents.flatMap(doc => doc.localRelPath ? [pathKey(doc.localRelPath)]
    : doc.localMdPath ? [pathKey(path.relative(root, doc.localMdPath))] : []));
  const recovered = [];
  for (const source of published) {
    const key = pathKey(source.relPath);
    if (tokens.has(source.objToken) || deleted.has(source.objToken) || occupied.has(key)) continue;
    const doc = recoverPublishedSource(root, source);
    if (!doc) continue;
    recovered.push(doc);
    occupied.add(key);
    tokens.add(source.objToken);
  }
  return [...documents, ...recovered];
}

export async function recoverUnindexedPublishedSourcesAsync(
  root: string,
  documents: DocumentRecord[],
  published: RawSourceSnapshotEntry[],
  deleted: ReadonlySet<string>,
): Promise<DocumentRecord[]> {
  if (!root || !published.length) return documents;
  const tokens = new Set(documents.map(doc => doc.objToken));
  const pathKey = (file: string) => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);
  const occupied = new Set(documents.flatMap(doc => doc.localRelPath ? [pathKey(doc.localRelPath)]
    : doc.localMdPath ? [pathKey(path.relative(root, doc.localMdPath))] : []));
  let rootReal: string | undefined;
  try { rootReal = await resolveRootRealAsync(root); } catch { return documents; }
  const recovered: DocumentRecord[] = [];
  for (const source of published) {
    const key = pathKey(source.relPath);
    if (tokens.has(source.objToken) || deleted.has(source.objToken) || occupied.has(key)) continue;
    const doc = await recoverPublishedSourceAsync(root, source, rootReal);
    if (!doc) continue;
    recovered.push(doc);
    occupied.add(key);
    tokens.add(source.objToken);
  }
  return [...documents, ...recovered];
}

function buildPathOwners(root: string, documents: DocumentRecord[]) {
  const owners = new Map<string, Set<string>>();
  const key = (rel: string) => process.platform === 'win32' ? rel.toLowerCase() : rel;
  for (const doc of documents) {
    const rel = doc.localRelPath || (doc.localMdPath ? toPortableRelative(root, doc.localMdPath) : null);
    if (!rel) continue;
    const normalized = key(rel.replace(/\\/g, '/'));
    const tokens = owners.get(normalized) ?? new Set<string>();
    tokens.add(doc.objToken); owners.set(normalized, tokens);
  }
  return { owners, key };
}

export function projectKnowledgeDocuments(root: string, documents: DocumentRecord[]): DocumentRecord[] {
  if (!root) return documents;
  const { owners, key } = buildPathOwners(root, documents);
  return documents.map((doc) => {
    if (doc.pendingReason === 'local_deleted') return doc;
    const mdRel = doc.localMdPath ? toPortableRelative(root, doc.localMdPath) : null;
    if (doc.localMdPath && !mdRel) return doc;
    if (doc.localRelPath && mdRel && key(doc.localRelPath.replace(/\\/g, '/')) !== key(mdRel)) return doc;
    const mapped = doc.localRelPath || mdRel;
    if (mapped && hasSuccessfulLocalVersion(doc)) return doc.localRelPath ? doc : { ...doc, localRelPath: mapped };
    // 标识唯一、Wiki 身份相符，且路径位于原始库内时才能使用历史文件。
    const recovered = recoverLocalDocument(root, { ...doc, localMdPath: '' }, { allowAnyState: true });
    const rel = recovered ? toPortableRelative(root, recovered) : null;
    if (!recovered || !rel || (mapped && key(mapped.replace(/\\/g, '/')) !== key(rel))) return doc;
    const pathOwners = owners.get(key(rel));
    if (pathOwners && [...pathOwners].some((token) => token !== doc.objToken)) return doc;
    return { ...doc, localMdPath: recovered, localRelPath: rel, recoveredLocalVersion: true };
  });
}

export async function projectKnowledgeDocumentsAsync(root: string, documents: DocumentRecord[]): Promise<DocumentRecord[]> {
  if (!root) return documents;
  const { owners, key } = buildPathOwners(root, documents);
  const projected: DocumentRecord[] = [];
  for (const doc of documents) {
    if (doc.pendingReason === 'local_deleted') { projected.push(doc); continue; }
    const mdRel = doc.localMdPath ? toPortableRelative(root, doc.localMdPath) : null;
    if (doc.localMdPath && !mdRel) { projected.push(doc); continue; }
    if (doc.localRelPath && mdRel && key(doc.localRelPath.replace(/\\/g, '/')) !== key(mdRel)) { projected.push(doc); continue; }
    const mapped = doc.localRelPath || mdRel;
    if (mapped && hasSuccessfulLocalVersion(doc)) {
      projected.push(doc.localRelPath ? doc : { ...doc, localRelPath: mapped });
      continue;
    }
    const recovered = await recoverLocalDocumentAsync(root, { ...doc, localMdPath: '' }, { allowAnyState: true });
    const rel = recovered ? toPortableRelative(root, recovered) : null;
    if (!recovered || !rel || (mapped && key(mapped.replace(/\\/g, '/')) !== key(rel))) { projected.push(doc); continue; }
    const pathOwners = owners.get(key(rel));
    if (pathOwners && [...pathOwners].some((token) => token !== doc.objToken)) { projected.push(doc); continue; }
    projected.push({ ...doc, localMdPath: recovered, localRelPath: rel, recoveredLocalVersion: true });
  }
  return projected;
}

function csvDirForDoc(doc: DocumentRecord | undefined): string | null {
  if (!doc?.localRelPath || !['sheet', 'bitable'].includes(doc.objType)) return null;
  const rel = doc.localRelPath.replace(/\\/g, '/');
  return path.posix.join(path.posix.dirname(rel), `${path.posix.basename(rel).replace(/\.md$/i, '')}.csv-data`);
}

function mergeUniqueCsvPaths(root: string, mapped: string[], discovered: string[]): string[] {
  const unique = new Map<string, string>();
  for (const file of [...mapped, ...discovered]) {
    const absolute = path.resolve(root, file);
    unique.set(process.platform === 'win32' ? absolute.toLowerCase() : absolute, absolute);
  }
  return [...unique.values()];
}

/** 子表索引可能缺失于正常同步记录和历史记录；同名 CSV 附件都必须
 * 进入来源快照，供 raw_read 与证据门禁读取并在构建期间校验变更。 */
export function recoveredSourceCsvPaths(root: string, doc: DocumentRecord | undefined, mapped: string[]): string[] {
  const csvDir = csvDirForDoc(doc);
  if (!csvDir) return mapped;
  const state = localPathState(root, csvDir, 'directory');
  if (state === 'missing') return mapped;
  if (state !== 'present') throw new Error('历史表格附件目录不可读取或越出知识库，请检查后重试');
  const rootReal = resolveRootReal(root);
  const dir = resolveInsideReal(rootReal, csvDir, 'read');
  const discovered = fs.readdirSync(dir, { withFileTypes: true })
    .filter((item) => /\.csv$/i.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => {
      const file = resolveInsideReal(rootReal, `${csvDir}/${item.name}`, 'read');
      if (!fs.statSync(file).isFile()) throw new Error('历史表格附件不是普通文件');
      return file;
    });
  return mergeUniqueCsvPaths(root, mapped, discovered);
}

export async function recoveredSourceCsvPathsAsync(
  root: string,
  doc: DocumentRecord | undefined,
  mapped: string[],
  options?: { rootReal?: string; inspect?: (target: string, kind?: 'file' | 'directory') => Promise<LocalPathState> },
): Promise<string[]> {
  const csvDir = csvDirForDoc(doc);
  if (!csvDir) return mapped;
  const state = options?.inspect
    ? await options.inspect(csvDir, 'directory')
    : await localPathStateAsync(root, csvDir, 'directory');
  if (state === 'missing') return mapped;
  if (state !== 'present') throw new Error('历史表格附件目录不可读取或越出知识库，请检查后重试');
  const rootReal = options?.rootReal ?? await resolveRootRealAsync(root);
  const dir = await resolveInsideRealAsync(rootReal, csvDir, 'read');
  const items = (await fs.promises.readdir(dir, { withFileTypes: true }))
    .filter((item) => /\.csv$/i.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const discovered: string[] = [];
  for (const item of items) {
    const file = await resolveInsideRealAsync(rootReal, `${csvDir}/${item.name}`, 'read');
    if (!(await fs.promises.stat(file)).isFile()) throw new Error('历史表格附件不是普通文件');
    discovered.push(file);
  }
  return mergeUniqueCsvPaths(root, mapped, discovered);
}
