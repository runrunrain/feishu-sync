/** Application-owned allowlist. The standalone MCP never opens SQLite or scans arbitrary folders. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { DocumentRecord } from '../types/index.js';
import { collectSourceCandidates } from './raw-source-snapshot.js';
import {
  isPathInside,
  resolveInsideReal,
  resolveInsideRealAsync,
  resolveRootReal,
  resolveRootRealAsync,
} from '../agent/path-guard.js';
import { ScanPolicy } from '../modules/scan-policy.js';
import { resolveSourceLinks, type IncomingLinkEdgeRow, type ResolvedSourceLink, type SourceLinkEdgeRow } from './source-links.js';

export interface RawCatalogEntry { objToken: string; title: string; relPath: string; attachments: string[]; references?: { out: ResolvedSourceLink[]; in: ResolvedSourceLink[] } }
export interface RawCatalog { root: string; updatedAt: string; entries: RawCatalogEntry[] }
export type RawReferenceProvider = (doc: DocumentRecord) => { out: SourceLinkEdgeRow[]; in: IncomingLinkEdgeRow[] };
export const rawCatalogPath = (dataRoot: string) => path.join(dataRoot, 'mcp', 'raw-catalog.json');

const catalogWriteCache = new Map<string, { digest: string; mtimeMs: number; size: number }>();

function computeCatalogDigest(root: string, entries: RawCatalogEntry[]): string {
  return crypto.createHash('sha256').update(JSON.stringify({ root, entries })).digest('hex');
}

function shouldSkipPath(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((part) => ScanPolicy.shouldSkipDirectory(part) || ScanPolicy.shouldSkipFile(part));
}

function buildReferences(
  doc: DocumentRecord,
  referenceProvider: RawReferenceProvider | undefined,
  byObj: Map<string, DocumentRecord>,
  byWiki: Map<string, DocumentRecord>,
): RawCatalogEntry['references'] {
  if (!referenceProvider) return undefined;
  try {
    const edges = referenceProvider(doc);
    return resolveSourceLinks({
      outEdges: edges.out,
      inEdges: edges.in,
      lookup: (token) => byObj.get(token) ?? byWiki.get(token) ?? null,
    });
  } catch {
    // Mark data unavailable, never claim there are no references.
    return undefined;
  }
}

function persistCatalogSync(file: string, root: string, entries: RawCatalogEntry[]): void {
  const key = path.resolve(file);
  const digest = computeCatalogDigest(root, entries);
  const cached = catalogWriteCache.get(key);
  if (cached && cached.digest === digest) {
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) return;
    } catch { /* Rewrite if missing or unreadable. */ }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ root, updatedAt: new Date().toISOString(), entries } satisfies RawCatalog), { mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
      const stat = fs.statSync(file);
      catalogWriteCache.set(key, { digest, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* Non-fatal if stat fails after rename. */ }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function persistCatalogAsync(
  file: string,
  root: string,
  entries: RawCatalogEntry[],
  shouldAbort?: () => boolean,
): Promise<void> {
  if (shouldAbort?.()) return;
  const key = path.resolve(file);
  const digest = computeCatalogDigest(root, entries);
  const cached = catalogWriteCache.get(key);
  if (cached && cached.digest === digest) {
    try {
      const stat = await fs.promises.stat(file);
      if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) return;
    } catch { /* Rewrite if missing or unreadable. */ }
  }
  if (shouldAbort?.()) return;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(
      temporary,
      JSON.stringify({ root, updatedAt: new Date().toISOString(), entries } satisfies RawCatalog),
      { mode: 0o600 },
    );
    if (shouldAbort?.()) return;
    await fs.promises.rename(temporary, file);
    try {
      const stat = await fs.promises.stat(file);
      catalogWriteCache.set(key, { digest, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* Non-fatal if stat fails after rename. */ }
  } finally {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

export function writeRawCatalog(
  file: string,
  root: string,
  documents: DocumentRecord[],
  csvPaths: (token: string, doc: DocumentRecord) => string[],
  referenceProvider?: RawReferenceProvider,
): void {
  const entries: RawCatalogEntry[] = [];
  let rootReal: string | null = null;
  if (root) {
    try { rootReal = resolveRootReal(root); } catch { rootReal = null; }
  }
  if (rootReal) {
    const byObj = new Map(documents.map((doc) => [doc.objToken, doc]));
    const byWiki = new Map(documents.filter((doc) => doc.wikiNodeToken).map((doc) => [doc.wikiNodeToken!, doc]));
    for (const doc of collectSourceCandidates(documents)) {
      try {
        if (shouldSkipPath(doc.localRelPath!)) continue;
        const full = resolveInsideReal(rootReal, doc.localRelPath!, 'read');
        if (!fs.statSync(full).isFile()) continue;
        const attachments: string[] = [];
        for (const csv of csvPaths(doc.objToken, doc)) {
          try {
            let rel: string;
            let safe: string;
            if (path.isAbsolute(csv)) {
              const csvReal = fs.realpathSync.native(csv);
              if (!isPathInside(rootReal, csvReal)) continue;
              rel = path.relative(rootReal, csvReal);
              safe = resolveInsideReal(rootReal, rel, 'read');
            } else {
              rel = csv;
              safe = resolveInsideReal(rootReal, rel, 'read');
            }
            if (fs.statSync(safe).isFile()) attachments.push(rel.replace(/\\/g, '/'));
          } catch { /* No out-of-root or missing attachments. */ }
        }
        const references = buildReferences(doc, referenceProvider, byObj, byWiki);
        entries.push({ objToken: doc.objToken, title: doc.title, relPath: doc.localRelPath!.replace(/\\/g, '/'), attachments, ...(references ? { references } : {}) });
      } catch { /* Unreadable or outside the source root. */ }
    }
  }
  persistCatalogSync(file, root, entries);
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function writeRawCatalogAsync(
  file: string,
  root: string,
  documents: DocumentRecord[],
  csvPaths: (token: string, doc: DocumentRecord) => string[] | Promise<string[]>,
  referenceProvider?: RawReferenceProvider,
  options?: { shouldAbort?: () => boolean },
): Promise<void> {
  const entries: RawCatalogEntry[] = [];
  let rootReal: string | null = null;
  if (root) {
    try { rootReal = await resolveRootRealAsync(root); } catch { rootReal = null; }
  }
  if (rootReal) {
    const byObj = new Map(documents.map((doc) => [doc.objToken, doc]));
    const byWiki = new Map(documents.filter((doc) => doc.wikiNodeToken).map((doc) => [doc.wikiNodeToken!, doc]));
    const candidates = collectSourceCandidates(documents);
    let processedInSlice = 0;
    let sliceStart = performance.now();
    for (const doc of candidates) {
      if (options?.shouldAbort?.()) return;
      if (processedInSlice >= 16 || performance.now() - sliceStart >= 12) {
        await yieldToEventLoop();
        if (options?.shouldAbort?.()) return;
        processedInSlice = 0;
        sliceStart = performance.now();
      }
      processedInSlice += 1;
      try {
        if (shouldSkipPath(doc.localRelPath!)) continue;
        const full = await resolveInsideRealAsync(rootReal, doc.localRelPath!, 'read');
        if (!(await fs.promises.stat(full)).isFile()) continue;
        const attachments: string[] = [];
        for (const csv of await csvPaths(doc.objToken, doc)) {
          try {
            let rel: string;
            let safe: string;
            if (path.isAbsolute(csv)) {
              const csvReal = await fs.promises.realpath(csv);
              if (!isPathInside(rootReal, csvReal)) continue;
              rel = path.relative(rootReal, csvReal);
              safe = await resolveInsideRealAsync(rootReal, rel, 'read');
            } else {
              rel = csv;
              safe = await resolveInsideRealAsync(rootReal, rel, 'read');
            }
            if ((await fs.promises.stat(safe)).isFile()) attachments.push(rel.replace(/\\/g, '/'));
          } catch { /* No out-of-root or missing attachments. */ }
        }
        const references = buildReferences(doc, referenceProvider, byObj, byWiki);
        entries.push({ objToken: doc.objToken, title: doc.title, relPath: doc.localRelPath!.replace(/\\/g, '/'), attachments, ...(references ? { references } : {}) });
      } catch { /* Unreadable or outside the source root. */ }
    }
  }
  await persistCatalogAsync(file, root, entries, options?.shouldAbort);
}
