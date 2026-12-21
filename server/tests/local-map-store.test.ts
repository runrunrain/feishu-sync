/**
 * Runtime SQLite integration tests.
 *
 * These intentionally use the same better-sqlite3 binding as production.
 * A Python SQL mirror cannot prove that LocalMapStore.initialize() creates
 * every table its TypeScript methods require on a fresh installation.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalMapStore } from '../src/modules/local-map-store.js';
import { IndexScanner } from '../src/modules/index-scanner.js';
import { ChangeDetector } from '../src/modules/change-detector.js';
import { MappingService } from '../src/modules/mapping-service.js';
import type { LarkCliClient } from '../src/modules/lark-cli-client.js';
import type { DocumentRecord, LarkCliNodeInfo } from '../src/types/index.js';

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-sync-local-map-'));
  temporaryDirectories.push(directory);
  return path.join(directory, 'feishu-sync.db');
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makeDocument(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    objToken: 'sheet-object-token',
    wikiNodeToken: 'wiki-node-token',
    objType: 'sheet',
    title: '工作簿',
    localMdPath: '/tmp/工作簿.md',
    lastSyncedModifyTime: '2026-07-17T00:00:00.000Z',
    lastSyncedAt: '2026-07-17T00:00:00.000Z',
    status: 'synced',
    ...overrides,
  };
}

describe('LocalMapStore runtime schema', () => {
  it('reconnects a Git checkout across a renamed parent without moving files or importing cloud-only rows', async () => {
    const db = createDatabasePath();
    const kb = path.join(path.dirname(db), 'kb');
    const store = new LocalMapStore(db);
    store.initialize();
    try {
      const url = 'https://example.feishu.cn/wiki/root';
      const config = { knowledgeBaseRoot: kb, watchedRoots: [{ id: 'root', url, enabled: true, localDir: '策划' }] };
      const write = (file: string, id: string, wiki = id) => {
        const target = path.join(kb, '策划', file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, `<!--
feishu_sync:
  obj_token: obj${id}
  obj_type: docx
  original_link: https://example.feishu.cn/wiki/${id}
  last_synced_modify_time: 2026-06-15T10:30:00Z
${wiki ? '  wiki_node_token: ' + wiki : ''}
-->
# body`);
        return target;
      };
      write('策划.md', 'root');
      write('400/400.md', 'parent');
      const file = write('400（请阅读）/子页.md', 'child', '');
      const body = fs.readFileSync(file, 'utf8');
      write('400（请阅读）/同名.md', 'other', 'different');
      const node = (id: string, has_child = false) => ({
        node_token: id, obj_token: 'obj' + id, space_id: 'space', has_child,
        obj_type: 'docx', title: id === 'parent' ? '400（请阅读）' : id,
      });
      let offline = false;
      const scanner = new IndexScanner({ localMapStore: store, config, larkCliClient: {
        getNode: async () => node('root', true),
        listWikiNodes: async ({ parentNodeToken }: { parentNodeToken: string }) => {
          if (offline || parentNodeToken === 'blocked') throw new Error('unavailable');
          return parentNodeToken === 'root'
            ? [node('parent', true), node('blocked', true), { ...node('alias'), obj_token: 'objchild' }]
            : [node('child'), node('other'), node('new')];
        },
      } });
      await scanner.scanKnowledgeBase(kb);
      expect(store.getAllDocuments()).toHaveLength(4);
      expect(store.getDocumentByObjToken('objparent')).toMatchObject({ parentNodeToken: 'root', title: '400（请阅读）' });
      expect(store.getDocumentByObjToken('objother')?.parentNodeToken).toBeNull();
      expect(store.getDocumentByObjToken('objchild')).toMatchObject({
        localMdPath: file, wikiNodeToken: 'child', parentNodeToken: 'parent', lastSeenAt: null,
        syncedObjEditTime: Date.parse('2026-06-15T10:30:00Z') / 1000,
      });
      const tree = new MappingService(null as never, store, null as never).getTreeDetailed();
      expect(tree.nodes).toContainEqual(expect.objectContaining({ wiki_node_token: 'child', parent_node_token: 'parent' }));
      offline = true;
      await scanner.scanKnowledgeBase(kb);
      expect(store.getDocumentByObjToken('objchild')?.parentNodeToken).toBe('parent');
      expect(fs.readFileSync(file, 'utf8')).toBe(body);
    } finally {
      store.close();
    }
  });

  it('migrates old agent sessions with local resources disabled and persists changes', () => {
    const dbPath = createDatabasePath();
    const initial = new LocalMapStore(dbPath);
    initial.initialize();
    initial.createAgentSession({ id: 'old', title: '旧会话', mode: 'work', workspaceId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' });
    initial.close();
    const legacy = new Database(dbPath);
    legacy.exec('ALTER TABLE agent_sessions DROP COLUMN local_resources');
    legacy.close();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.initialize();
    expect(store.getAgentSession('old')?.local_resources).toBe(0);
    store.updateAgentSession('old', { localResources: true });
    store.updateAgentSession('old', { title: '修改标题' });
    expect(store.getAgentSession('old')).toMatchObject({ local_resources: 1, title: '修改标题' });
    store.updateAgentSession('old', { localResources: false });
    expect(store.getAgentSession('old')?.local_resources).toBe(0);
    store.close();
  });

  it('restores a Git-imported version and keeps a newer cloud edit pending', () => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    const file = '/tmp/imported.md';
    store.upsertDocument(makeDocument({ objToken: 'same', localMdPath: file }));
    store.restoreImportedBaseline('same', file, 100);
    expect(store.getDocumentByObjToken('same')).toMatchObject({ syncState: 'synced', syncedObjEditTime: 100 });

    store.upsertDocument(makeDocument({ objToken: 'newer', localMdPath: file, observedObjEditTime: 200 }));
    store.restoreImportedBaseline('newer', file, 100);
    expect(store.getDocumentByObjToken('newer')).toMatchObject({ syncState: 'pending_modified', syncedObjEditTime: 100 });

    store.upsertDocument(makeDocument({ objToken: 'wrong-path', localMdPath: file }));
    store.restoreImportedBaseline('wrong-path', '/tmp/other.md', 100);
    expect(store.getDocumentByObjToken('wrong-path')?.syncedObjEditTime).toBeNull();

    store.upsertDocument(makeDocument({ objToken: 'restricted', localMdPath: file }));
    // Simulate a failed cloud read after local indexing.
    const restricted = store.getDocumentByObjToken('restricted')!;
    store.recordCloudObservation({ objToken: restricted.objToken, wikiNodeToken: restricted.wikiNodeToken!,
      objType: restricted.objType, title: restricted.title, parentNodeToken: null, spaceId: null,
      watchedRootId: 'root', watchedRootUrl: null, observedObjEditTime: null,
      hasChild: false, observationStatus: 'restricted', lastSeenAt: new Date().toISOString() });
    store.upsertDocument(makeDocument({ objToken: 'restricted', localMdPath: file }));
    store.restoreImportedBaseline('restricted', file, 100);
    expect(store.getDocumentByObjToken('restricted')).toMatchObject({ syncState: 'restricted', syncedObjEditTime: 100 });
    store.close();
  });
  it('creates every runtime table on a fresh database and initializes idempotently', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.initialize();
    store.close();

    const database = new Database(dbPath, { readonly: true });
    const tables = new Set(
      (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    database.close();

    expect([...tables]).toEqual(expect.arrayContaining([
      'documents',
      'localDirs',
      'feishu_pending_items',
      'sheet_sheets',
      'schema_migrations',
      'sync_log',
      'run_log',
    ]));
  });

  it('supports sub-sheet upserts immediately after fresh initialization', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.upsertDocument(makeDocument());

    store.upsertSheetSheet({
      sheetObjToken: 'sheet-object-token',
      sheetId: 'sheet-1',
      sheetTitle: '第一页',
      localCsvPath: '/tmp/工作簿.csv-data/第一页.csv',
      localMdPath: '/tmp/工作簿.md',
      lastSyncedModifyTime: '2026-07-17T00:00:00.000Z',
      status: 'synced',
    });

    expect(store.getSheetSheets('sheet-object-token')).toEqual([
      expect.objectContaining({
        sheet_obj_token: 'sheet-object-token',
        sheet_id: 'sheet-1',
        sheet_title: '第一页',
        status: 'synced',
      }),
    ]);
    store.close();
  });

  it('keeps observed and synced baselines separate through pending and deletion-candidate transitions', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();

    const first = store.recordCloudObservation({
      objToken: 'doc-1',
      wikiNodeToken: 'node-1',
      objType: 'docx',
      title: '文档一',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: 100,
      hasChild: false,
      observationStatus: 'available',
      lastSeenAt: '2026-07-17T00:00:00.000Z',
    });
    expect(first).toMatchObject({
      syncState: 'pending_added',
      observedObjEditTime: 100,
      syncedObjEditTime: null,
      watchedRootId: 'root-1',
    });

    // A repeated poll does not acknowledge the change.
    const repeated = store.recordCloudObservation({
      objToken: 'doc-1',
      wikiNodeToken: 'node-1',
      objType: 'docx',
      title: '文档一',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: 100,
      hasChild: false,
      observationStatus: 'available',
      lastSeenAt: '2026-07-17T00:01:00.000Z',
    });
    expect(repeated).toMatchObject({ syncState: 'pending_added', syncedObjEditTime: null });

    store.markDocumentSynced({
      objToken: 'doc-1',
      syncedObjEditTime: 100,
      localMdPath: '/tmp/doc-1.md',
      localRelPath: '文档一.md',
      lastSyncedAt: '2026-07-17T00:02:00.000Z',
    });
    expect(store.getDocumentByObjToken('doc-1')).toMatchObject({
      syncState: 'synced',
      observedObjEditTime: 100,
      syncedObjEditTime: 100,
    });

    const changed = store.recordCloudObservation({
      objToken: 'doc-1',
      wikiNodeToken: 'node-1',
      objType: 'docx',
      title: '文档一（已更新）',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: 200,
      hasChild: false,
      observationStatus: 'available',
      lastSeenAt: '2026-07-17T00:03:00.000Z',
    });
    expect(changed).toMatchObject({
      syncState: 'pending_modified',
      observedObjEditTime: 200,
      syncedObjEditTime: 100,
    });

    store.recordCompleteTraversalMiss('doc-1', '2026-07-17T00:04:00.000Z');
    expect(store.getDocumentByObjToken('doc-1')).toMatchObject({
      syncState: 'pending_modified',
      missingCompleteCount: 1,
      cloudDeleted: 0,
    });
    store.recordCompleteTraversalMiss('doc-1', '2026-07-17T00:05:00.000Z');
    expect(store.listMissingCandidates()).toHaveLength(1);
    expect(store.confirmMissingCandidateDeletion('doc-1', '2026-07-17T00:06:00.000Z')).toBe(true);
    expect(store.getDocumentByObjToken('doc-1')).toMatchObject({
      syncState: 'deleted_confirmed',
      cloudDeleted: 1,
    });
    expect(store.confirmMissingCandidateDeletion('doc-1', '2026-07-17T00:07:00.000Z')).toBe(false);
    store.close();
  });

  it('preserves local content through permission loss and restores the readable state', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-retain-'));
    const file = path.join(root, 'local.md');
    fs.writeFileSync(file, '保留原始本地内容');
    const store = new LocalMapStore(createDatabasePath());
    try {
      store.initialize();
      const observation = { objToken: 'permission-doc', wikiNodeToken: 'permission-node', objType: 'docx' as const,
        title: '本地文档', spaceId: 'space', parentNodeToken: 'root', watchedRootId: 'root',
        watchedRootUrl: 'https://tenant.feishu.cn/wiki/root', hasChild: false };
      store.recordCloudObservation({ ...observation, observedObjEditTime: 100, observationStatus: 'available', lastSeenAt: '2026-07-17T00:00:00Z' });
      store.markDocumentSynced({ objToken: observation.objToken, syncedObjEditTime: 100, localMdPath: file, localRelPath: 'local.md' });
      store.recordCloudObservation({ ...observation, observedObjEditTime: null, observationStatus: 'restricted', lastSeenAt: '2026-07-17T00:01:00Z' });
      store.recordCompleteTraversalMiss(observation.objToken, '2026-07-17T00:02:00Z');
      expect(store.getDocumentByObjToken(observation.objToken)).toMatchObject({ syncState: 'restricted', cloudDeleted: 0, localMdPath: file });
      expect(store.listMissingCandidates()).toHaveLength(0);
      expect(fs.readFileSync(file, 'utf8')).toBe('保留原始本地内容');
      store.recordCloudObservation({ ...observation, observedObjEditTime: 100, observationStatus: 'available', lastSeenAt: '2026-07-17T00:03:00Z' });
      expect(store.getDocumentByObjToken(observation.objToken)).toMatchObject({ syncState: 'synced', localMdPath: file });
      expect(fs.readFileSync(file, 'utf8')).toBe('保留原始本地内容');
    } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps Feishu-side failures out of normal state transitions until an explicit recheck succeeds', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();

    const observation = {
      objToken: 'restricted-doc',
      wikiNodeToken: 'restricted-node',
      objType: 'docx' as const,
      title: '需要授权的文档',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: 100,
      hasChild: false,
      observationStatus: 'available' as const,
    };

    store.recordCloudObservation({ ...observation, lastSeenAt: '2026-07-17T00:00:00.000Z' });
    store.markDocumentSynced({
      objToken: observation.objToken,
      syncedObjEditTime: 100,
      localMdPath: '/tmp/restricted-doc.md',
      localRelPath: '需要授权的文档.md',
    });
    store.recordFeishuPending({
      objToken: observation.objToken,
      title: observation.title,
      watchedRootId: observation.watchedRootId,
      reasonCode: 'permission_denied',
      error: '无权限访问该节点',
      suggestedResolution: '请在飞书中授予当前 lark-cli 用户访问权限。',
      repairAction: 'grant_access',
    });

    expect(store.listFeishuPending()).toEqual([
      expect.objectContaining({
        objToken: observation.objToken,
        reasonCode: 'permission_denied',
        repairAction: 'grant_access',
        recheckRequestedAt: null,
      }),
    ]);
    expect(store.getDocumentByObjToken(observation.objToken)).toMatchObject({
      syncState: 'feishu_pending',
      status: 'error',
    });

    // Normal polls keep the issue suppressed; they cannot turn it back into a
    // recurring added/modified change.
    expect(store.recordCloudObservation({
      ...observation,
      lastSeenAt: '2026-07-17T00:01:00.000Z',
    })).toMatchObject({ syncState: 'feishu_pending' });
    expect(store.listFeishuPending()).toHaveLength(1);

    expect(store.requestFeishuPendingRecheck(['root-1'])).toBe(1);
    expect(store.recordCloudObservation({
      ...observation,
      lastSeenAt: '2026-07-17T00:02:00.000Z',
    })).toMatchObject({ syncState: 'synced' });
    expect(store.listFeishuPending()).toHaveLength(0);
    store.close();
  });

  it.each([
    { mode: 'fast', failSibling: false },
    { mode: 'fast', failSibling: true },
    { mode: 'full', failSibling: true },
  ] as const)('discovers newly visible and reauthorized documents ($mode, failed branch=$failSibling)', async ({ mode, failSibling }) => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    const rootUrl = 'https://tenant.feishu.cn/wiki/root';
    const node = (id: string, parent: string, hasChild = false): LarkCliNodeInfo => ({
      node_token: id, obj_token: 'doc' + id, parent_node_token: parent, has_child: hasChild,
      space_id: 'space', obj_type: 'docx', title: id, obj_edit_time: 100,
    });
    const root = node('root', '', true);
    const denied = node('denied', 'root', true);
    const folder = node('folder', 'root', true);
    const children = Array.from({ length: 10 }, (_, i) => node('child' + i, 'folder'));
    const hidden = node('hidden', 'folder');
    let granted = false;
    const lark = {
      async listWikiNodes({ parentNodeToken }: { parentNodeToken: string }) {
        if (parentNodeToken === 'root') return [denied, folder];
        if (parentNodeToken === 'folder') return granted ? [...children, hidden] : children;
        if (!granted || !failSibling) return [];
        throw new Error('131006 permission denied');
      },
      async getNode(ref: string) {
        const visible = [root, folder, ...(granted ? [...children.slice(8), hidden] : [])];
        const match = visible.find(item => ref.endsWith('/' + item.node_token));
        if (!match) throw new Error('131006 permission denied');
        return match;
      },
      async getDocumentMetas(requests: { docToken: string; docType: string }[]) {
        return { metas: requests.map(request => ({ ...request, latestModifyTime: 100 })), failed: [] };
      },
    };
    try {
      const detector = new ChangeDetector(lark as unknown as LarkCliClient, store);
      const detect = () => detector.detectChanges(rootUrl, { mode, forceFresh: true, bypassCooldown: true });
      await detect();
      for (const item of [root, folder]) {
        store.markDocumentSynced({ objToken: item.obj_token, syncedObjEditTime: 100, localMdPath: '/tmp/' + item.title + '.md' });
      }
      expect(store.getDocumentByObjToken('docchild8')?.syncState).toBe('restricted');
      expect(store.getDocumentByObjToken('dochidden')).toBeNull();
      store.recordFeishuPending({ objToken: 'docchild9', title: 'child9', watchedRootId: 'root',
        reasonCode: 'permission_denied', error: '无权限', suggestedResolution: '授权后重试', repairAction: 'grant_access' });
      // 即使前 8 个节点仍被拒绝，也要在一次普通检测中复查后续节点。
      await detect();
      expect(store.getDocumentByObjToken('docchild8')?.syncState).toBe('restricted');
      expect(store.listFeishuPending()).toHaveLength(1);
      granted = true;
      const result = await detect();
      expect(result.failedNodeTokens?.includes('denied')).toBe(failSibling);
      expect(result.changedDocuments.map(doc => doc.objToken).sort()).toEqual(['docchild8', 'docchild9', 'dochidden']);
      expect(result.changedDocuments.every(doc => doc.changeType === 'added')).toBe(true);
      expect(store.listFeishuPending()).toEqual([]);
      expect(store.getDocumentByObjToken('docchild0')?.syncState).toBe('restricted');
      expect(store.getDocumentByObjToken('docchild8')).toMatchObject({
        syncState: 'pending_added', syncedObjEditTime: null, observedObjEditTime: 100,
      });
      const diff = new MappingService(detector, store, null as never).getStoredDiff(rootUrl);
      expect(diff.added.map(doc => doc.objToken).sort()).toEqual(['docchild8', 'docchild9', 'dochidden']);
      expect(diff.deleted).toEqual([]);
      expect(diff.modified).toEqual([]);
    } finally {
      store.close();
    }
  });

  it.each(['fast', 'full'] as const)('clears a recovered permission error after a cloud move in %s detection', async (mode) => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    const rootUrl = 'https://tenant.feishu.cn/wiki/root';
    const node = (nodeToken: string, objToken: string, parentToken: string, hasChild = false): LarkCliNodeInfo => ({
      node_token: nodeToken, obj_token: objToken, parent_node_token: parentToken, has_child: hasChild,
      space_id: 'space', obj_type: 'slides', title: objToken, obj_edit_time: 100,
    });
    const root = node('root', 'root-object', '', true);
    const parent = node('new-parent', 'parent-object', 'root', true);
    const before = node('old-node', 'slides-object', 'root');
    const after = node('new-node', 'slides-object', 'new-parent');
    let moved = false;
    let readable = false;
    const lark = {
      async getNode(ref: string) {
        if (ref.endsWith('/root')) return root;
        if (ref.endsWith('/new-parent')) return parent;
        if (moved && readable && ref.endsWith('/new-node')) return after;
        throw new Error('131006 permission denied');
      },
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        return { metas: requests.map((request) => ({ ...request, latestModifyTime: 100 })), failed: [] };
      },
      async listWikiNodes({ parentNodeToken }: { parentNodeToken: string }) {
        if (parentNodeToken === 'root') return moved ? [parent] : [before];
        return moved && parentNodeToken === parent.node_token ? [after] : [];
      },
    };
    try {
      store.upsertDocument(makeDocument({
        objToken: before.obj_token, objType: 'slides', title: before.title, wikiNodeToken: before.node_token,
        parentNodeToken: root.node_token, watchedRootId: root.node_token, watchedRootUrl: rootUrl,
        originalLink: 'https://tenant.feishu.cn/wiki/old-node', spaceId: 'space',
      }));
      store.markDocumentSynced({ objToken: before.obj_token, syncedObjEditTime: 100, localMdPath: '/tmp/工作簿.md' });
      store.recordFeishuPending({
        objToken: before.obj_token, title: before.title, watchedRootId: root.node_token,
        reasonCode: 'permission_denied', error: '无权限', suggestedResolution: '授权后重试', repairAction: 'grant_access',
      });
      const detector = new ChangeDetector(lark as unknown as LarkCliClient, store);
      const detect = () => detector.detectChanges(rootUrl, { mode, forceFresh: true, bypassCooldown: true });
      await detect();
      expect(store.listFeishuPending()).toHaveLength(1);
      expect(store.getDocumentByObjToken(before.obj_token)?.syncState).toBe('feishu_pending');

      moved = true;
      await detect();
      expect(store.listFeishuPending()).toHaveLength(1);
      expect(store.getDocumentByObjToken(before.obj_token)?.parentNodeToken).toBe(parent.node_token);

      readable = true;
      await detect();
      expect(store.listFeishuPending()).toEqual([]);
      expect(store.getDocumentByObjToken(before.obj_token)).toMatchObject({
        wikiNodeToken: after.node_token, parentNodeToken: parent.node_token,
        originalLink: 'https://tenant.feishu.cn/wiki/new-node', syncState: 'synced',
        lastSyncErrorCode: null, localMdPath: '/tmp/工作簿.md', syncedObjEditTime: 100,
      });
    } finally {
      store.close();
    }
  });

  it('requeues a legacy millisecond synced baseline instead of hiding it as synced', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    const observedSeconds = 1_783_050_076;

    store.recordCloudObservation({
      objToken: 'legacy-slides',
      wikiNodeToken: 'slides-node',
      objType: 'slides',
      title: '历史 Slides 占位',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: observedSeconds,
      hasChild: false,
      observationStatus: 'available',
      lastSeenAt: '2026-07-17T00:00:00.000Z',
    });
    store.markDocumentSynced({
      objToken: 'legacy-slides',
      // Legacy code incorrectly persisted a local millisecond timestamp.
      syncedObjEditTime: 1_784_285_402_271,
      localMdPath: '/tmp/legacy-slides.md',
      localRelPath: '历史 Slides 占位.md',
      lastSyncedAt: '2026-07-17T00:01:00.000Z',
    });

    const observedAgain = store.recordCloudObservation({
      objToken: 'legacy-slides',
      wikiNodeToken: 'slides-node',
      objType: 'slides',
      title: '历史 Slides 占位',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: observedSeconds,
      hasChild: false,
      observationStatus: 'available',
      lastSeenAt: '2026-07-17T00:02:00.000Z',
    });

    expect(observedAgain).toMatchObject({
      syncState: 'pending_modified',
      observedObjEditTime: observedSeconds,
      syncedObjEditTime: 1_784_285_402_271,
    });
    store.close();
  });

  it('backfills local records from structured root authority without erasing cloud-only ownership', () => {
    const dbPath = createDatabasePath();
    const kbRoot = path.join(path.dirname(dbPath), '知识库');
    const techUrl = 'https://tenant.feishu.cn/wiki/tech-root';
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.upsertDocument(makeDocument({
      objToken: 'local-tech-doc',
      localMdPath: path.join(kbRoot, '技术 - Dev', 'README.md'),
      watchedRootId: 'stale-root',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/stale-root',
    }));
    store.upsertDocument(makeDocument({
      objToken: 'cloud-only-doc',
      localMdPath: '',
      watchedRootId: 'remote-root',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/remote-root',
    }));

    const result = store.backfillWatchedRoots([{
      id: 'tech-root',
      url: techUrl,
      localDir: '技术 - Dev',
    }], kbRoot);

    expect(result).toMatchObject({ scanned: 2, tagged: 1, untagged: 1 });
    expect(store.getDocumentByObjToken('local-tech-doc')).toMatchObject({
      watchedRootId: 'tech-root',
      watchedRootUrl: techUrl,
    });
    expect(store.getDocumentByObjToken('cloud-only-doc')).toMatchObject({
      watchedRootId: 'remote-root',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/remote-root',
    });

    const roots = store.getWatchedRoots([
      {
        id: 'tech-root',
        url: techUrl,
        localDir: '技术 - Dev',
        layoutProfile: 'directory-readme',
        enabled: true,
      },
      {
        id: 'disabled-root',
        url: 'https://tenant.feishu.cn/wiki/disabled-root',
        localDir: '已停用',
        layoutProfile: 'directory-readme',
        enabled: false,
      },
    ]);
    expect(roots).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeToken: 'tech-root', childCount: 1, displayName: '技术 - Dev' }),
      expect.objectContaining({ nodeToken: 'disabled-root', childCount: 0, displayName: '[已停用] 已停用' }),
    ]));
    store.close();
  });
});

describe('LocalMapStore media-gap pending 持久标记（pending_reason）', () => {
  const observe = (store: LocalMapStore, editTime: number | null, at: string) =>
    store.recordCloudObservation({
      objToken: 'doc-gap',
      wikiNodeToken: 'node-gap',
      objType: 'docx',
      title: '媒体欠账文档',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: editTime,
      hasChild: false,
      observationStatus: 'available',
      lastSeenAt: at,
    });

  it('creates the pending_reason column on fresh databases (DDL and additive migration agree)', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.close();

    const database = new Database(dbPath, { readonly: true });
    const columns = (database.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>)
      .map((row) => row.name);
    database.close();
    expect(columns).toContain('pending_reason');
  });

  it('keeps a media-gap pending row pending across baseline-equal polls and clears the marker on sync commit', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();

    // Seed a fully synced doc (observed == synced baseline).
    observe(store, 100, '2026-09-01T00:00:00.000Z');
    store.markDocumentSynced({
      objToken: 'doc-gap',
      syncedObjEditTime: 100,
      localMdPath: '/tmp/doc-gap.md',
      lastSyncedAt: '2026-09-01T00:01:00.000Z',
    });

    // Media-gap detection re-opens the row as pending_modified with a
    // persistent reason marker.
    store.markDocumentPendingModifiedForMediaGap('doc-gap', 'local_placeholder_tags');
    expect(store.getDocumentByObjToken('doc-gap')).toMatchObject({
      syncState: 'pending_modified',
      status: 'changed',
      pendingReason: 'local_placeholder_tags',
      syncedObjEditTime: 100,
    });

    // Baseline-equal routine polls must NOT wash the row back to synced
    // and must NOT drop the grouping identity.
    for (let i = 0; i < 3; i += 1) {
      const polled = observe(store, 100, `2026-09-01T00:1${i}:00.000Z`);
      expect(polled).toMatchObject({
        syncState: 'pending_modified',
        pendingReason: 'local_placeholder_tags',
        syncedObjEditTime: 100,
      });
    }

    // A successful sync commit resolves the row and clears the marker.
    store.markDocumentSynced({
      objToken: 'doc-gap',
      syncedObjEditTime: 100,
      localMdPath: '/tmp/doc-gap.md',
      lastSyncedAt: '2026-09-01T00:20:00.000Z',
    });
    expect(store.getDocumentByObjToken('doc-gap')).toMatchObject({
      syncState: 'synced',
      status: 'synced',
      pendingReason: null,
    });
    store.close();
  });

  it('clears pending_reason when a genuine cloud edit arrives (observed > synced)', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();

    observe(store, 100, '2026-09-01T00:00:00.000Z');
    store.markDocumentSynced({
      objToken: 'doc-gap',
      syncedObjEditTime: 100,
      localMdPath: '/tmp/doc-gap.md',
      lastSyncedAt: '2026-09-01T00:01:00.000Z',
    });
    store.markDocumentPendingModifiedForMediaGap('doc-gap', 'sheet_cloud_images_missing');

    // A real cloud edit makes this a normal pending_modified: the media-gap
    // marker is cleared so the row no longer groups as 图片缺失待修复.
    const edited = observe(store, 300, '2026-09-01T00:30:00.000Z');
    expect(edited).toMatchObject({
      syncState: 'pending_modified',
      pendingReason: null,
      observedObjEditTime: 300,
      syncedObjEditTime: 100,
    });
    store.close();
  });

  it('holds a media-gap marker through restricted-state recovery instead of washing to synced', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();

    observe(store, 100, '2026-09-01T00:00:00.000Z');
    store.markDocumentSynced({
      objToken: 'doc-gap',
      syncedObjEditTime: 100,
      localMdPath: '/tmp/doc-gap.md',
      lastSyncedAt: '2026-09-01T00:01:00.000Z',
    });
    store.markDocumentPendingModifiedForMediaGap('doc-gap', 'local_placeholder_tags');

    // Simulate the row's state being moved out of pending by another writer
    // while the marker survives (restricted observation), then a readable
    // baseline-equal observation arrives — the hold guard must keep it
    // pending_modified instead of washing back to synced.
    const restricted = store.recordCloudObservation({
      objToken: 'doc-gap',
      wikiNodeToken: 'node-gap',
      objType: 'docx',
      title: '媒体欠账文档',
      spaceId: 'space-1',
      parentNodeToken: 'root-1',
      watchedRootId: 'root-1',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/root-1',
      observedObjEditTime: null,
      hasChild: false,
      observationStatus: 'restricted',
      lastSeenAt: '2026-09-01T00:30:00.000Z',
    });
    expect(restricted).toMatchObject({
      syncState: 'restricted',
      pendingReason: 'local_placeholder_tags',
    });
    const recovered = observe(store, 100, '2026-09-01T00:40:00.000Z');
    expect(recovered).toMatchObject({
      syncState: 'pending_modified',
      pendingReason: 'local_placeholder_tags',
    });
    store.close();
  });
});

describe('LocalMapStore.backfillCustomFolders', () => {
  it('binds unbound rows by longest folder prefix and skips ineligible rows', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();

    // Nested registrations: `_custom/a` is a prefix of `_custom/a/b`.
    store.createCustomFolder({ id: 'folder-a', name: 'a', localRelPath: '_custom/a' });
    store.createCustomFolder({ id: 'folder-ab', name: 'ab', localRelPath: '_custom/a/b' });

    // Unbound, watched_root NULL rows under archive paths → candidates.
    // wiki_node_token is kept non-null: this mirrors the real scenario where
    // a rebuild re-parses the .md header and writes the token back.
    store.upsertDocument(makeDocument({
      objToken: 'doc-deep',
      wikiNodeToken: 'node-deep',
      localMdPath: '/kb/_custom/a/b/x.md',
      localRelPath: '_custom/a/b/x.md',
    }));
    store.upsertDocument(makeDocument({
      objToken: 'doc-shallow',
      wikiNodeToken: 'node-shallow',
      localMdPath: '/kb/_custom/a/y.md',
      localRelPath: '_custom/a/y.md',
    }));
    // Path outside every registered folder → untouched.
    store.upsertDocument(makeDocument({
      objToken: 'doc-tree',
      localMdPath: '/kb/技术 - Dev/doc.md',
      localRelPath: '技术 - Dev/doc.md',
    }));
    // watched_root-owning row → excluded from candidates (tree ownership wins).
    store.upsertDocument(makeDocument({
      objToken: 'doc-owned',
      localMdPath: '/kb/_custom/a/w.md',
      localRelPath: '_custom/a/w.md',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/tech-root',
    }));
    // Already-bound row → must not be rebound (WHERE custom_folder_id IS NULL).
    store.setDocumentCustomFolder({
      objToken: 'doc-bound',
      folderId: 'folder-ab',
      wikiNodeToken: null,
      objType: 'docx',
      title: '已绑定',
      localMdPath: '/kb/_custom/a/b/bound.md',
      localRelPath: '_custom/a/b/bound.md',
      originalLink: null,
      objEditTime: null,
      spaceId: null,
    });

    const stats = store.backfillCustomFolders();
    expect(stats).toEqual({ bound: 2 });

    // Longest prefix wins: `_custom/a/b/x.md` binds to folder-ab, not folder-a.
    expect(store.getDocumentByObjToken('doc-deep')).toMatchObject({ customFolderId: 'folder-ab' });
    expect(store.getDocumentByObjToken('doc-shallow')).toMatchObject({ customFolderId: 'folder-a' });
    // wiki identity is preserved by design (see backfillCustomFolders docs).
    expect(store.getDocumentByObjToken('doc-deep')).toMatchObject({ wikiNodeToken: 'node-deep' });

    expect(store.getDocumentByObjToken('doc-tree')?.customFolderId ?? null).toBeNull();
    expect(store.getDocumentByObjToken('doc-owned')?.customFolderId ?? null).toBeNull();
    // Existing binding untouched (still folder-ab, not re-matched).
    expect(store.getDocumentByObjToken('doc-bound')).toMatchObject({ customFolderId: 'folder-ab' });

    // Idempotent: second run finds no candidates.
    expect(store.backfillCustomFolders()).toEqual({ bound: 0 });
    store.close();
  });
});

describe('LocalMapStore.pruneMissingLocalDocs — 手动删除残留清理', () => {
  it('hard-deletes rows whose local file was manually removed, keeps trash/missing-file/blank rows and out-of-root data', () => {
    const dbPath = createDatabasePath();
    const kbRoot = path.join(path.dirname(dbPath), '知识库');
    fs.mkdirSync(path.join(kbRoot, '技术 - Dev'), { recursive: true });
    fs.writeFileSync(path.join(kbRoot, '技术 - Dev', 'README.md'), '# 存活文档');
    // 模拟被用户手动删除：只在 DB 里留行，不建文件。

    const store = new LocalMapStore(dbPath);
    store.initialize();
    // 1. 存活行：文件在 → 保留
    store.upsertDocument(makeDocument({
      objToken: 'alive-doc',
      localMdPath: path.join(kbRoot, '技术 - Dev', 'README.md'),
      localRelPath: '技术 - Dev/README.md',
    }));
    // 2. 手动删除行：local_rel_path 指向不存在的文件 → 硬删
    store.upsertDocument(makeDocument({
      objToken: 'deleted-doc',
      localMdPath: path.join(kbRoot, '技术 - Dev', '已删除.md'),
      localRelPath: '技术 - Dev/已删除.md',
    }));
    // 3. 回收站行：cloud_deleted=1（文件已被移入 .trash-bin，原路径不存在属正常）→ 保留
    store.upsertDocument(makeDocument({
      objToken: 'trash-doc',
      localMdPath: path.join(kbRoot, '技术 - Dev', '回收中.md'),
      localRelPath: '技术 - Dev/回收中.md',
      cloudDeleted: 1,
    }));
    // 4. 空路径行：云端身份未落盘 → 保留
    store.upsertDocument(makeDocument({
      objToken: 'cloud-only-doc',
      localMdPath: '',
    }));
    // 5. 越界异常数据：local_rel_path 指向库外 → 不动（防路径逃逸误删）
    store.upsertDocument(makeDocument({
      objToken: 'rogue-doc',
      localMdPath: '/etc/passwd',
      localRelPath: '../../etc/passwd',
    }));

    const stats = store.pruneMissingLocalDocs(kbRoot);
    expect(stats.scanned).toBe(3); // 排除空路径行与回收站行（cloud_deleted=1）
    expect(stats.pruned).toBe(1);
    expect(stats.prunedTokens).toEqual(['deleted-doc']);

    // 存活行、回收站行、空路径行、越界行均保留
    expect(store.getDocumentByObjToken('alive-doc')).toBeTruthy();
    expect(store.getDocumentByObjToken('trash-doc')).toBeTruthy();
    expect(store.getDocumentByObjToken('cloud-only-doc')).toBeTruthy();
    expect(store.getDocumentByObjToken('rogue-doc')).toBeTruthy();
    // 手动删除行已消失（视图残留源头被拔除；store 删除后查询返回 null）
    expect(store.getDocumentByObjToken('deleted-doc')).toBeNull();

    // 幂等：再次扫描无新增清理
    expect(store.pruneMissingLocalDocs(kbRoot).pruned).toBe(0);
    store.close();
  });
});

// =========================================================================
// bitable 放行 — documents.obj_type CHECK 约束迁移（2026-10）
//
// 背景：历史建表 DDL 的 CHECK(obj_type IN ('docx','sheet','slides',
// 'unknown')) 会拒绝 bitable 行。新库直接建新 CHECK；旧库由
// migrateDocumentsObjTypeCheckForBitable 受控重建（影子表 + 显式列拷贝 +
// DROP/RENAME + 索引重建）。
// =========================================================================
describe('LocalMapStore bitable obj_type CHECK migration', () => {
  it('upgrades a bitable-capable DB without cascading sheet rows and releases only supported pending uploads', () => {
    const dbPath = createDatabasePath();
    const probe = new LocalMapStore(dbPath);
    const ddl = (probe as any).getCreateTablesDDL();
    probe.close();
    const db = new Database(dbPath);
    db.exec(ddl.replace("'bitable', 'pptx'", "'bitable'"));
    db.exec(`
      INSERT INTO documents (obj_token, obj_type, title, local_md_path, last_synced_modify_time, last_synced_at)
        VALUES ('oldSheet', 'sheet', '表', 'sheet.md', '', '');
      INSERT INTO sheet_sheets (sheet_obj_token, sheet_id, sheet_title, local_csv_path)
        VALUES ('oldSheet', 'id', '子表', 'a.csv');
    `);
    db.close();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    try {
      expect(store.getSheetSheets('oldSheet')).toHaveLength(1);
      const observation = {
        objToken: 'upload', wikiNodeToken: 'n', title: '文件.pptx', spaceId: 's', parentNodeToken: null,
        watchedRootId: 'root', watchedRootUrl: null, observedObjEditTime: 100, hasChild: false,
        observationStatus: 'available' as const, lastSeenAt: new Date().toISOString(),
      };
      store.recordCloudObservation({ ...observation, objType: 'unknown' });
      store.recordFeishuPending({ objToken: 'upload', watchedRootId: 'root', title: observation.title,
        reasonCode: 'unsupported_type', error: '不支持', suggestedResolution: '', repairAction: 'enable_export_adapter' });
      expect(store.recordCloudObservation({ ...observation, objType: 'unknown' }).syncState).toBe('feishu_pending');
      expect(store.recordCloudObservation({ ...observation, objType: 'pptx' }).syncState).toBe('pending_added');
      expect(store.listFeishuPending()).toHaveLength(0);
      store.recordFeishuPending({ objToken: 'upload', watchedRootId: 'root', title: observation.title,
        reasonCode: 'permission_denied', error: '无权限', suggestedResolution: '', repairAction: 'grant_access' });
      expect(store.recordCloudObservation({ ...observation, objType: 'pptx' }).syncState).toBe('feishu_pending');
    } finally {
      store.close();
    }
  });

  it('fresh database accepts bitable rows and the DDL carries the widened CHECK', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.upsertDocument(makeDocument({
      objToken: 'bas3FreshBitable',
      objType: 'bitable',
      title: '多维表格',
      localMdPath: '/tmp/多维表格.md',
    }));
    const record = store.getDocumentByObjToken('bas3FreshBitable');
    expect(record?.objType).toBe('bitable');
    store.close();

    const database = new Database(dbPath, { readonly: true });
    const ddl = (database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents'",
    ).get() as { sql: string }).sql;
    database.close();
    expect(ddl).toContain("'bitable'");
    // 幂等：再次 initialize 不再触发重建（真断言：console.info 间谍拦截，
    // 不得出现 rebuilt 日志 —— diting 2026-10 Major-1 首版守卫正则失效，
    // 曾导致每次启动重复整套重建 DDL）
    const rebuildLogs: string[] = [];
    const originalInfo = console.info;
    console.info = (...args: unknown[]) => {
      rebuildLogs.push(args.map(String).join(' '));
    };
    try {
      const store2 = new LocalMapStore(dbPath);
      store2.initialize();
      store2.upsertDocument(makeDocument({ objToken: 'bas3FreshBitable2', objType: 'bitable' }));
      expect(store2.getDocumentByObjToken('bas3FreshBitable2')?.objType).toBe('bitable');
      store2.close();
    } finally {
      console.info = originalInfo;
    }
    expect(rebuildLogs.join('\n')).not.toContain('table rebuilt');
  });

  it('rebuilds a legacy documents table (old CHECK) in place, preserving rows and accepting bitable', () => {
    const dbPath = createDatabasePath();
    // 构造 v0.1.0 旧库：旧 CHECK + 仅核心列（additive 迁移会补齐其余列，
    // 随后触发受控重建）。
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE documents (
        obj_token TEXT PRIMARY KEY,
        wiki_node_token TEXT,
        obj_type TEXT NOT NULL CHECK(obj_type IN ('docx', 'sheet', 'slides', 'unknown')),
        title TEXT NOT NULL,
        local_md_path TEXT NOT NULL,
        last_synced_modify_time TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'synced' CHECK(status IN ('synced', 'changed', 'error', 'placeholder')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    legacy.prepare(
      `INSERT INTO documents (obj_token, wiki_node_token, obj_type, title, local_md_path,
         last_synced_modify_time, last_synced_at, status)
       VALUES (?, ?, 'docx', '旧文档', '/tmp/旧文档.md', '2026-01-01T00:00:00.000Z',
         '2026-01-01T00:00:00.000Z', 'synced')`,
    ).run('doxcnLegacyRow', 'wikicnLegacyNode');
    // DDL 之外来源的索引：重建必须抢救重放，不能静默丢失（diting Minor-2）
    legacy.exec('CREATE INDEX idx_documents_title_extra ON documents(title);');
    legacy.close();

    const store = new LocalMapStore(dbPath);
    store.initialize();

    // 旧 CHECK 下这行写入会被拒；重建后必须成功
    store.upsertDocument(makeDocument({
      objToken: 'bas3MigratedBitable',
      objType: 'bitable',
      title: '迁移后的多维表格',
      localMdPath: '/tmp/迁移后的多维表格.md',
    }));
    expect(store.getDocumentByObjToken('bas3MigratedBitable')?.objType).toBe('bitable');
    // 旧行完整保留
    const legacyRow = store.getDocumentByObjToken('doxcnLegacyRow');
    expect(legacyRow?.title).toBe('旧文档');
    expect(legacyRow?.objType).toBe('docx');

    // 重建不破坏 sheet_sheets 的 FK 目标与索引
    store.upsertSheetSheet({
      sheetObjToken: 'doxcnLegacyRow',
      sheetId: 'sheet1',
      sheetTitle: '子表一',
      localCsvPath: '/tmp/a.csv',
      status: 'synced',
    });
    store.close();

    const database = new Database(dbPath, { readonly: true });
    const ddl = (database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents'",
    ).get() as { sql: string }).sql;
    const indexes = (database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'documents'",
    ).all() as Array<{ name: string }>).map((row) => row.name);
    database.close();
    expect(ddl).toContain("'bitable'");
    expect(indexes).toEqual(expect.arrayContaining([
      'idx_documents_wiki_node_token',
      'idx_documents_status',
      'idx_documents_local_md_path',
      'idx_documents_parent',
      'idx_documents_sync_state',
    ]));
    // 影子表已清理
    expect(ddl).not.toContain('documents_bitable_rebuild');
    // DDL 外索引被抢救重放
    expect(indexes).toContain('idx_documents_title_extra');

    // 迁移后的库再次 initialize：守卫必须生效，不得二次重建（Major-1）
    const secondRunLogs: string[] = [];
    const originalInfo2 = console.info;
    console.info = (...args: unknown[]) => {
      secondRunLogs.push(args.map(String).join(' '));
    };
    try {
      const store3 = new LocalMapStore(dbPath);
      store3.initialize();
      store3.upsertDocument(makeDocument({ objToken: 'bas3MigratedBitable2', objType: 'bitable' }));
      expect(store3.getDocumentByObjToken('bas3MigratedBitable2')?.objType).toBe('bitable');
      store3.close();
    } finally {
      console.info = originalInfo2;
    }
    expect(secondRunLogs.join('\n')).not.toContain('table rebuilt');
  });
});

describe('LocalMapStore source_push_log（P0-S3，设计 §4.1）', () => {
  it('双登记断言：fresh 库建表 + getCreateTablesDDL 与 applyAdditiveMigrations 两处 DDL 一致', () => {
    const dbPath = createDatabasePath();
    const store = new LocalMapStore(dbPath);
    store.initialize();
    store.close();

    // ① fresh 库（getCreateTablesDDL 侧）：表与索引就位。
    const database = new Database(dbPath, { readonly: true });
    const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((row) => row.name);
    const indexes = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>)
      .map((row) => row.name);
    const columns = (database.prepare('PRAGMA table_info(source_push_log)').all() as Array<{ name: string }>)
      .map((row) => row.name);
    database.close();
    expect(tables).toContain('source_push_log');
    expect(indexes).toContain('idx_source_push_log_token');
    // §4.1 全列（revert_* 列本切片只建列，P0-S4 写值）。
    expect(columns).toEqual([
      'id', 'obj_token', 'local_rel_path', 'mode', 'actor', 'pre_obj_edit_time',
      'anchor_history_id', 'anchor_history_time', 'anchor_exact', 'anchor_error',
      'post_revision_id', 'post_obj_edit_time', 'outcome', 'revert_state',
      'revert_history_id', 'revert_task_id', 'revert_error', 'reverted_at',
      'created_at', 'updated_at',
    ]);

    // ② getCreateTablesDDL() 登记侧：DDL 文本携带建表语句。
    const probe = new LocalMapStore(dbPath);
    const ddl = (probe as unknown as { getCreateTablesDDL(): string }).getCreateTablesDDL();
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS source_push_log');
    expect(ddl).toContain('CREATE INDEX IF NOT EXISTS idx_source_push_log_token');
    probe.close();

    // ③ applyAdditiveMigrations 登记侧：旧库（表被移除）再 initialize 重建。
    const legacy = new Database(dbPath);
    legacy.exec('DROP TABLE source_push_log');
    legacy.close();
    const upgraded = new LocalMapStore(dbPath);
    upgraded.initialize();
    expect(upgraded.listSourcePushLogs('any-token')).toEqual([]);
    upgraded.close();
    const reopened = new Database(dbPath, { readonly: true });
    expect((reopened.prepare("SELECT name FROM sqlite_master WHERE name = 'source_push_log'").get() as { name: string } | undefined)?.name)
      .toBe('source_push_log');
    reopened.close();
  });

  it('insert/get/list：started 行落锚点字段；按 objToken 倒序取最近', () => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    try {
      const id = store.insertSourcePushLog({
        objToken: 'tokA',
        localRelPath: '策划/文档A.md',
        mode: 'overwrite',
        actor: 'ui',
        preObjEditTime: 1759000000,
        anchorHistoryId: '1024',
        anchorHistoryTime: '2026-10-27T00:00:00Z',
        anchorExact: true,
      });
      expect(id).toMatch(/^sp_\d{14}_[0-9a-f]{6}$/);
      expect(store.getSourcePushLog(id)).toMatchObject({
        id,
        objToken: 'tokA',
        localRelPath: '策划/文档A.md',
        mode: 'overwrite',
        actor: 'ui',
        preObjEditTime: '1759000000',
        anchorHistoryId: '1024',
        anchorHistoryTime: '2026-10-27T00:00:00Z',
        anchorExact: true,
        anchorError: null,
        outcome: 'started',
        revertState: null,
      });

      // 同 token 第二行（更晚 created_at）→ list 倒序取最近。
      const db = (store as unknown as { db: Database.Database }).db;
      db.prepare("UPDATE source_push_log SET created_at = '2026-10-01T00:00:00.000Z' WHERE id = ?").run(id);
      const id2 = store.insertSourcePushLog({
        objToken: 'tokA',
        localRelPath: '策划/文档A.md',
        mode: 'append',
        actor: 'agent',
        anchorError: 'history_list_empty',
      });
      const idOther = store.insertSourcePushLog({
        objToken: 'tokB',
        localRelPath: '策划/文档B.md',
        mode: 'append',
        actor: 'cli',
      });
      expect(store.listSourcePushLogs('tokA').map((row) => row.id)).toEqual([id2, id]);
      expect(store.listSourcePushLogs('tokA', 1).map((row) => row.id)).toEqual([id2]);
      expect(store.listSourcePushLogs('tokB').map((row) => row.id)).toEqual([idOther]);
      expect(store.getSourcePushLog(id2)).toMatchObject({ anchorHistoryId: null, anchorExact: false, anchorError: 'history_list_empty' });
      expect(store.getSourcePushLog('sp_missing')).toBeNull();
    } finally {
      store.close();
    }
  });

  it('updateSourcePushLog 四态迁移（started→pushed/conflict/failed/unknown）+ post 字段 COALESCE 保留', () => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    try {
      const id = store.insertSourcePushLog({
        objToken: 'tokA', localRelPath: 'a.md', mode: 'append', actor: 'ui',
      });
      // pushed + 写后 revision。
      expect(store.updateSourcePushLog(id, { outcome: 'pushed', postRevisionId: '6' })).toBe(true);
      expect(store.getSourcePushLog(id)).toMatchObject({ outcome: 'pushed', postRevisionId: '6' });
      // 后续只补 post_obj_edit_time：outcome/post_revision_id COALESCE 保留原值。
      expect(store.updateSourcePushLog(id, { postObjEditTime: '1759000042' })).toBe(true);
      expect(store.getSourcePushLog(id)).toMatchObject({
        outcome: 'pushed', postRevisionId: '6', postObjEditTime: '1759000042',
      });
      // 其余三态可再迁移（如 unknown 覆盖）。
      expect(store.updateSourcePushLog(id, { outcome: 'unknown' })).toBe(true);
      expect(store.getSourcePushLog(id)?.outcome).toBe('unknown');
      expect(store.updateSourcePushLog(id, { outcome: 'conflict' })).toBe(true);
      expect(store.getSourcePushLog(id)?.outcome).toBe('conflict');
      expect(store.updateSourcePushLog(id, { outcome: 'failed' })).toBe(true);
      expect(store.getSourcePushLog(id)?.outcome).toBe('failed');
      expect(store.updateSourcePushLog('sp_missing', { outcome: 'pushed' })).toBe(false);
    } finally {
      store.close();
    }
  });

  it('markInterruptedSourcePushLogs：started → unknown；终态行不动', () => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    try {
      const ids = ['a', 'b', 'c'].map((tag, index) => {
        const id = store.insertSourcePushLog({
          objToken: `tok${index}`, localRelPath: `${tag}.md`, mode: 'append', actor: 'ui',
        });
        if (index > 0) store.updateSourcePushLog(id, { outcome: index === 1 ? 'pushed' : 'failed' });
        return id;
      });
      expect(store.markInterruptedSourcePushLogs()).toBe(1);
      expect(store.getSourcePushLog(ids[0])?.outcome).toBe('unknown');
      expect(store.getSourcePushLog(ids[1])?.outcome).toBe('pushed');
      expect(store.getSourcePushLog(ids[2])?.outcome).toBe('failed');
      expect(store.markInterruptedSourcePushLogs()).toBe(0);
    } finally {
      store.close();
    }
  });

  it('pruneSourcePushLogs：每 token 保留最近 50 行，revert_state=running 跳过', () => {
    const store = new LocalMapStore(createDatabasePath());
    store.initialize();
    try {
      const db = (store as unknown as { db: Database.Database }).db;
      const insert = (token: string, seq: number, revertState?: string): string => {
        const id = store.insertSourcePushLog({
          objToken: token, localRelPath: 'x.md', mode: 'append', actor: 'ui',
        });
        db.prepare('UPDATE source_push_log SET created_at = ? WHERE id = ?')
          .run(new Date(1759000000000 + seq * 1000).toISOString(), id);
        if (revertState) {
          db.prepare('UPDATE source_push_log SET revert_state = ? WHERE id = ?').run(revertState, id);
        }
        return id;
      };
      const kept: string[] = [];
      for (let i = 0; i < 55; i += 1) kept.push(insert('tokA', i));
      // running 行（最旧）：即使排到 50 名外也保留（S4 轮询器仍需要）。
      const runningId = insert('tokA', -100, 'running');
      for (let i = 0; i < 3; i += 1) insert('tokB', i);

      expect(store.pruneSourcePushLogs()).toBe(5); // tokA 超出 50 的 5 行被删。
      const remaining = store.listSourcePushLogs('tokA', 100).map((row) => row.id);
      expect(remaining).toHaveLength(51); // 50 新行 + running 行
      expect(remaining).toContain(runningId);
      expect(remaining).not.toContain(kept[0]); // 最旧的 5 行被删
      expect(remaining).toContain(kept[10]);
      expect(store.listSourcePushLogs('tokB', 100)).toHaveLength(3); // 其他 token 不受影响
      expect(store.pruneSourcePushLogs()).toBe(0); // 幂等
    } finally {
      store.close();
    }
  });
});
