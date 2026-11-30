import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { contentRoutes } from '../src/routes/content.js';
import { LocalMapStore } from '../src/modules/local-map-store.js';
import { recoverLocalDocument, recoverLocalDocumentAsync } from '../src/modules/recover-local-document.js';
import { IndexScanner } from '../src/modules/index-scanner.js';
import { projectKnowledgeDocuments, recoveredSourceCsvPaths } from '../src/kb/local-source-projection.js';
import { RawSourceSnapshot } from '../src/kb/raw-source-snapshot.js';
import type { DocumentRecord } from '../src/types/index.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const header = (token: string, wiki = 'wiki-a') => `<!--\r\nfeishu_sync:\r\n  obj_token: "${token}"\r\n  wiki_node_token: "${wiki}"\r\n  obj_type: "slides"\r\n-->\r\n# 本地内容\r\n`;
function fixture() { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recover-doc-')); roots.push(root); return root; }
const doc = { objToken: 'object-a', wikiNodeToken: 'wiki-a', localMdPath: '', lastSyncErrorCode: 'permission_denied' };

it('以 CRLF 元数据恢复受限文档，同时排除回收站且不更改文件或同步状态', async () => {
  const root = fixture(); const file = path.join(root, '历史名称.md'); const content = header(doc.objToken);
  fs.writeFileSync(file, content); fs.mkdirSync(path.join(root, '.trash-bin')); fs.writeFileSync(path.join(root, '.trash-bin', 'copy.md'), content);
  expect(new IndexScanner({ localMapStore: null, larkCliClient: null, config: null }).parseMetadata(content)).toMatchObject({ obj_token: doc.objToken, wiki_node_token: doc.wikiNodeToken });
  expect(recoverLocalDocument(root, doc)).toBe(file);
  const app = new Hono(); app.use('*', async (c, next) => { (c as any).localMapStore = { getDocumentByObjToken: () => ({ ...doc, objType: 'slides', title: '云文档' }) }; (c as any).configManager = { getConfig: () => ({ knowledgeBaseRoot: root }) }; await next(); }); app.route('/', contentRoutes);
  const response = await app.request('/api/mapping/content/object-a');
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ mdPath: '历史名称.md', mdContent: content });
  expect(fs.readFileSync(file, 'utf8')).toBe(content); expect(doc.localMdPath).toBe('');
});

it('拒绝重复身份、不同 wiki 身份以及非权限受限记录', () => {
  const duplicateRoot = fixture(); fs.writeFileSync(path.join(duplicateRoot, 'a.md'), header(doc.objToken)); fs.writeFileSync(path.join(duplicateRoot, 'b.md'), header(doc.objToken));
  expect(recoverLocalDocument(duplicateRoot, doc)).toBeNull();
  const mismatchRoot = fixture(); fs.writeFileSync(path.join(mismatchRoot, 'a.md'), header(doc.objToken, 'other'));
  expect(recoverLocalDocument(mismatchRoot, doc)).toBeNull();
  expect(recoverLocalDocument(mismatchRoot, { ...doc, lastSyncErrorCode: null })).toBeNull();
});

it('仅将唯一匹配的历史文件投影为构建源，不修改原始记录；拒绝重复或被其他记录占用的路径', () => {
  const root = fixture(); const file = path.join(root, '旧标题.md'); fs.writeFileSync(file, header('object-a'));
  const record: DocumentRecord = { ...doc, lastSyncErrorCode: null, objType: 'slides', title: '新标题', localRelPath: null,
    lastSyncedAt: '', lastSyncedModifyTime: '', status: 'error' };
  const projected = projectKnowledgeDocuments(root, [record]);
  expect(projected[0]).toMatchObject({ localMdPath: file, localRelPath: '旧标题.md', recoveredLocalVersion: true, status: 'error' });
  expect(record).toMatchObject({ localMdPath: '', localRelPath: null, lastSyncedAt: '', status: 'error' });
  expect(RawSourceSnapshot.scan(root, projected).entries.map((entry) => entry.objToken)).toEqual(['object-a']);
  const owner: DocumentRecord = { ...record, objToken: 'other', localMdPath: file, localRelPath: '旧标题.md', status: 'synced' };
  expect(projectKnowledgeDocuments(root, [record, owner])[0].localRelPath).toBeNull();
  const legacy = { ...record, localMdPath: file, status: 'synced' as const };
  expect(projectKnowledgeDocuments(root, [legacy])[0].localRelPath).toBe('旧标题.md');
  const partial = { ...record, localMdPath: file, localRelPath: '旧标题.md' };
  expect(projectKnowledgeDocuments(root, [partial])[0].recoveredLocalVersion).toBe(true);
  expect(RawSourceSnapshot.scan(root, projectKnowledgeDocuments(root, [partial])).entries).toHaveLength(1);
  expect(projectKnowledgeDocuments(root, [{ ...partial, localRelPath: '其他路径.md' }])[0].recoveredLocalVersion).toBeUndefined();
  expect(projectKnowledgeDocuments(root, [{ ...record, localMdPath: path.join(path.dirname(root), 'outside.md') }])[0].recoveredLocalVersion).toBeUndefined();

  const duplicateRoot = fixture(); fs.writeFileSync(path.join(duplicateRoot, 'a.md'), header('object-a')); fs.writeFileSync(path.join(duplicateRoot, 'b.md'), header('object-a'));
  expect(projectKnowledgeDocuments(duplicateRoot, [record])[0].localRelPath).toBeNull();
  const mismatchRoot = fixture(); fs.writeFileSync(path.join(mismatchRoot, 'a.md'), header('object-a', 'wiki-other'));
  expect(projectKnowledgeDocuments(mismatchRoot, [record])[0].localRelPath).toBeNull();
});

it('构建源预览也能读取非权限错误但身份匹配的旧文档', async () => {
  const root = fixture(); const content = header('object-a'); fs.writeFileSync(path.join(root, '旧文档.md'), content);
  const app = new Hono();
  app.use('*', async (c, next) => { (c as any).localMapStore = { getDocumentByObjToken: () => ({ ...doc, lastSyncErrorCode: null, objType: 'slides', title: '云文档' }) }; (c as any).configManager = { getConfig: () => ({ knowledgeBaseRoot: root }) }; await next(); });
  app.route('/', contentRoutes);
  const response = await app.request('/api/mapping/content/object-a');
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ mdPath: '旧文档.md', mdContent: content });
});

it('历史表格的 CSV 附件进入构建快照并接受变更校验', () => {
  const root = fixture(); const file = path.join(root, '旧表.md');
  fs.writeFileSync(file, header('object-a').replace('slides', 'sheet'));
  const csv = path.join(root, '旧表.csv-data', '表一.csv'); fs.mkdirSync(path.dirname(csv)); fs.writeFileSync(csv, '名称,数值\n消耗,10');
  const record: DocumentRecord = { ...doc, objType: 'sheet', title: '表格', localRelPath: null, lastSyncedAt: '', lastSyncedModifyTime: '', status: 'error' };
  const projected = projectKnowledgeDocuments(root, [record]);
  const resolveCsv = () => recoveredSourceCsvPaths(root, projected[0], []);
  expect(resolveCsv()).toEqual([fs.realpathSync.native(csv)]);
  const scan = RawSourceSnapshot.scan(root, projected, resolveCsv);
  const snapshot = RawSourceSnapshot.fromEntries(scan.entries, { sheetCsvPaths: resolveCsv });
  expect(snapshot.readVerified(root, 'object-a').attachments[0].content).toContain('消耗,10');
  fs.writeFileSync(csv, '名称,数值\n消耗,20');
  expect(() => snapshot.readVerified(root, 'object-a')).toThrow(/构建期间被修改/);
});

it('已同步表格缺失子表索引时也冻结同名 CSV 附件', () => {
  const root = fixture();
  const file = path.join(root, '正常表.md');
  fs.writeFileSync(file, header('object-a').replace('slides', 'sheet'));
  const csv = path.join(root, '正常表.csv-data', '配置.csv');
  fs.mkdirSync(path.dirname(csv)); fs.writeFileSync(csv, '字段,值\n速度,10');
  const record: DocumentRecord = { ...doc, objType: 'sheet', title: '正常表', localMdPath: file,
    localRelPath: '正常表.md', lastSyncedAt: '2026-11-02', lastSyncedModifyTime: '2026-11-02', status: 'synced' };
  const projected = projectKnowledgeDocuments(root, [record]);
  expect(projected[0]?.recoveredLocalVersion).toBeUndefined();
  const resolveCsv = () => recoveredSourceCsvPaths(root, projected[0], []);
  expect(resolveCsv()).toEqual([fs.realpathSync.native(csv)]);
  const snapshot = RawSourceSnapshot.fromEntries(RawSourceSnapshot.scan(root, projected, resolveCsv).entries,
    { sheetCsvPaths: resolveCsv });
  expect(snapshot.readVerified(root, 'object-a').attachments[0]?.content).toContain('速度,10');
  fs.writeFileSync(csv, '字段,值\n速度,20');
  expect(() => snapshot.readVerified(root, 'object-a')).toThrow(/构建期间被修改/);
});

it('recoverLocalDocumentAsync 与 pruneMissingLocalDocsAsync 与同步路径行为一致并正确失效缓存', async () => {
  const root = fixture();
  const file = path.join(root, '异步恢复.md');
  fs.writeFileSync(file, header('async-doc-1'));
  const target = { objToken: 'async-doc-1', wikiNodeToken: 'wiki-a', localMdPath: '', lastSyncErrorCode: 'permission_denied' };
  expect(await recoverLocalDocumentAsync(root, target)).toBe(file);

  // Modify file metadata and ensure cache does not return stale mismatched identity.
  await new Promise((resolve) => setTimeout(resolve, 60));
  fs.writeFileSync(file, header('other-doc-1'));
  expect(await recoverLocalDocumentAsync(root, target)).toBeNull();

  const store = new LocalMapStore(path.join(root, 'test.db'));
  store.initialize();
  try {
    const present = path.join(root, '保留.md');
    fs.writeFileSync(present, header('present-token'));
    store.upsertDocument({
      objToken: 'present-token', objType: 'docx', title: '保留', wikiNodeToken: null,
      localRelPath: '保留.md', localMdPath: present, lastSyncedModifyTime: '', lastSyncedAt: '2026-11-01T00:00:00Z', status: 'synced',
    });
    store.upsertDocument({
      objToken: 'missing-token', objType: 'sheet', title: '缺失', wikiNodeToken: null,
      localRelPath: '缺失.md', localMdPath: path.join(root, '缺失.md'), lastSyncedModifyTime: '', lastSyncedAt: '2026-11-01T00:00:00Z', status: 'synced',
    });
    store.upsertSheetSheet({
      sheetObjToken: 'missing-token', sheetId: 's1', sheetTitle: 'Sheet1', localCsvPath: '缺失.csv-data/s1.csv',
    });
    store.replaceSourceReferences('missing-token', [{ targetToken: 'present-token', targetType: 'docx', origin: 'body', kind: 'link', occurrences: 1 }]);

    const pruned = await store.pruneMissingLocalDocsAsync(root);
    expect(pruned).toMatchObject({ scanned: 2, pruned: 1, prunedTokens: ['missing-token'], prunedSheets: 1 });
    expect(store.getDocumentByObjToken('present-token')).toBeTruthy();
    expect(store.getDocumentByObjToken('missing-token')).toBeNull();
    expect(store.listSourceReferencesByTarget(['present-token'])).toEqual([]);
  } finally {
    store.close();
  }
});
