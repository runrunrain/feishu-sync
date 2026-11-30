import fs from 'node:fs';
import path from 'node:path';
import { IndexScanner } from './index-scanner.js';
import { ScanPolicy } from './scan-policy.js';
import { isPathInsideRoot } from './path-resolver.js';
import type { DocumentRecord } from '../types/index.js';

type Candidate = { file: string; wiki?: string };
type ParsedIdentity = ReturnType<IndexScanner['parseMetadata']>;
type FileMetaCacheEntry = { mtimeMs: number; size: number; ctimeMs: number; identity: ParsedIdentity };

const cache = new Map<string, { at: number; candidates: Map<string, Candidate[]> }>();
const fileMetaCache = new Map<string, FileMetaCacheEntry>();
const MAX_FILE_META_CACHE = 2048;
const parser = new IndexScanner({ localMapStore: null, larkCliClient: null, config: null });

function getCachedIdentity(key: string, stat: fs.Stats): { hit: true; identity: ParsedIdentity } | { hit: false } {
  const cached = fileMetaCache.get(key);
  if (!cached) return { hit: false };
  if (cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size || cached.ctimeMs !== stat.ctimeMs) return { hit: false };
  // Guard against same-millisecond writes in rapid test mutations.
  if (Date.now() - stat.mtimeMs <= 50) return { hit: false };
  return { hit: true, identity: cached.identity };
}

function setCachedIdentity(key: string, stat: fs.Stats, identity: ParsedIdentity): void {
  if (fileMetaCache.has(key)) fileMetaCache.delete(key);
  else if (fileMetaCache.size >= MAX_FILE_META_CACHE) {
    const oldest = fileMetaCache.keys().next().value;
    if (oldest !== undefined) fileMetaCache.delete(oldest);
  }
  fileMetaCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, identity });
}

export function readLocalDocumentIdentity(file: string): ParsedIdentity {
  const key = path.resolve(file);
  const stat = fs.statSync(file);
  const cached = getCachedIdentity(key, stat);
  if (cached.hit) return cached.identity;
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const identity = parser.parseMetadata(bytes.subarray(0, n).toString('utf8'));
    setCachedIdentity(key, stat, identity);
    return identity;
  } finally {
    fs.closeSync(fd);
  }
}

export async function readLocalDocumentIdentityAsync(file: string): Promise<ParsedIdentity> {
  const key = path.resolve(file);
  const stat = await fs.promises.stat(file);
  const cached = getCachedIdentity(key, stat);
  if (cached.hit) return cached.identity;
  const fh = await fs.promises.open(file, 'r');
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(bytes, 0, bytes.length, 0);
    const identity = parser.parseMetadata(bytes.subarray(0, bytesRead).toString('utf8'));
    setCachedIdentity(key, stat, identity);
    return identity;
  } finally {
    await fh.close();
  }
}

type RecoverableDoc = Pick<DocumentRecord, 'objToken' | 'localMdPath'> & Partial<Pick<DocumentRecord, 'wikiNodeToken' | 'syncState' | 'lastSyncErrorCode' | 'cloudMatch'>>;

function isRecoverableState(doc: RecoverableDoc, options: { allowAnyState?: boolean }): boolean {
  return Boolean(options.allowAnyState
    || doc.syncState === 'restricted'
    || doc.lastSyncErrorCode === 'permission_denied'
    || doc.cloudMatch === 'restricted');
}

/** Locate an unindexed local version by its embedded Feishu identity, without changing sync state. */
export function recoverLocalDocument(
  root: string,
  doc: RecoverableDoc,
  options: { allowAnyState?: boolean } = {},
): string | null {
  if (!root || doc.localMdPath || !isRecoverableState(doc, options)) return null;
  const resolvedRoot = path.resolve(root);
  let index = cache.get(resolvedRoot);
  if (!index || Date.now() - index.at > 10_000) {
    const candidates = new Map<string, Candidate[]>();
    const queue = [resolvedRoot];
    let complete = true;
    while (queue.length) {
      const dir = queue.pop()!;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { complete = false; continue; }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && !ScanPolicy.shouldSkipDirectory(entry.name)) queue.push(file);
        else if (entry.isFile() && /\.md$/i.test(entry.name) && !ScanPolicy.shouldSkipFile(entry.name)) {
          try {
            const meta = readLocalDocumentIdentity(file);
            if (meta?.obj_token) candidates.set(meta.obj_token, [...(candidates.get(meta.obj_token) ?? []), { file, wiki: meta.wiki_node_token }]);
          } catch { complete = false; }
        }
      }
    }
    index = { at: Date.now(), candidates: complete ? candidates : new Map() };
    if (!cache.has(resolvedRoot) && cache.size >= 8) cache.delete(cache.keys().next().value!);
    cache.set(resolvedRoot, index);
  }
  const matches = index.candidates.get(doc.objToken) ?? [];
  if (matches.length !== 1 || (matches[0].wiki && doc.wikiNodeToken && matches[0].wiki !== doc.wikiNodeToken)) return null;
  try {
    const rootReal = fs.realpathSync.native(resolvedRoot);
    const fileReal = fs.realpathSync.native(matches[0].file);
    if (!isPathInsideRoot(rootReal, fileReal) || !fs.statSync(fileReal).isFile()) return null;
    const meta = readLocalDocumentIdentity(fileReal);
    if (meta?.obj_token !== doc.objToken || (meta.wiki_node_token && doc.wikiNodeToken && meta.wiki_node_token !== doc.wikiNodeToken)) return null;
    return matches[0].file;
  } catch { return null; }
}

/** Async counterpart of recoverLocalDocument for periodic background scans. */
export async function recoverLocalDocumentAsync(
  root: string,
  doc: RecoverableDoc,
  options: { allowAnyState?: boolean } = {},
): Promise<string | null> {
  if (!root || doc.localMdPath || !isRecoverableState(doc, options)) return null;
  const resolvedRoot = path.resolve(root);
  let index = cache.get(resolvedRoot);
  if (!index || Date.now() - index.at > 10_000) {
    const candidates = new Map<string, Candidate[]>();
    const queue = [resolvedRoot];
    let complete = true;
    while (queue.length) {
      const dir = queue.pop()!;
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { complete = false; continue; }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && !ScanPolicy.shouldSkipDirectory(entry.name)) queue.push(file);
        else if (entry.isFile() && /\.md$/i.test(entry.name) && !ScanPolicy.shouldSkipFile(entry.name)) {
          try {
            const meta = await readLocalDocumentIdentityAsync(file);
            if (meta?.obj_token) candidates.set(meta.obj_token, [...(candidates.get(meta.obj_token) ?? []), { file, wiki: meta.wiki_node_token }]);
          } catch { complete = false; }
        }
      }
    }
    index = { at: Date.now(), candidates: complete ? candidates : new Map() };
    if (!cache.has(resolvedRoot) && cache.size >= 8) cache.delete(cache.keys().next().value!);
    cache.set(resolvedRoot, index);
  }
  const matches = index.candidates.get(doc.objToken) ?? [];
  if (matches.length !== 1 || (matches[0].wiki && doc.wikiNodeToken && matches[0].wiki !== doc.wikiNodeToken)) return null;
  try {
    const rootReal = await fs.promises.realpath(resolvedRoot);
    const fileReal = await fs.promises.realpath(matches[0].file);
    if (!isPathInsideRoot(rootReal, fileReal) || !(await fs.promises.stat(fileReal)).isFile()) return null;
    const meta = await readLocalDocumentIdentityAsync(fileReal);
    if (meta?.obj_token !== doc.objToken || (meta.wiki_node_token && doc.wikiNodeToken && meta.wiki_node_token !== doc.wikiNodeToken)) return null;
    return matches[0].file;
  } catch { return null; }
}
