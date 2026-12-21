/**
 * ChangeDetector three-state identification tests (P2-T1/T3 algorithm layer).
 *
 * Per diting P1 review §五, the testing strategy is three-layer:
 *   1. Algorithm layer (this file): vitest with an in-memory mock of
 *      LocalMapStore. No better-sqlite3 ABI dependency. Validates the
 *      pure comparison logic for added / modified / deleted.
 *   2. SQL layer (local_map_store_sql.py): already covers the v2 SQL
 *      semantics; P2 additions (restoreCloudDeleted, purgeCloudDeleted,
 *      listCloudDeleted) need Python-side additions (see end of file).
 *   3. Integration layer: deferred to P5 (Electron runtime, real
 *      better-sqlite3 ABI match).
 *
 * The mock LocalMapStore implements only the methods ChangeDetector
 * touches: getDocumentByObjToken / getAllDocuments /
 * recordCloudObservation / recordCompleteTraversalMiss. State is kept in
 * plain Maps so test cases are
 * deterministic and inspectable.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ChangeDetector } from '../src/modules/change-detector.js';
import { MappingService } from '../src/modules/mapping-service.js';
import { LarkCliClient } from '../src/modules/lark-cli-client.js';
import { LocalMapStore } from '../src/modules/local-map-store.js';
import type {
  CloudNodeObservation,
  LarkCliNodeInfo,
  DocumentRecord,
  SyncState,
} from '../src/types/index.js';

// ----- In-memory mock LocalMapStore -------------------------------------

// 仅约束类型形状（DocumentRecord 已覆盖 cloudDeleted 等字段）。
type MockRow = DocumentRecord

class MockLocalMapStore {
  rows = new Map<string, MockRow>();
  observationCalls: Array<CloudNodeObservation & { lastSeenAt: string }> = [];
  missCalls: Array<{ objToken: string; timestamp: string }> = [];
  mediaGapMarkCalls: string[] = [];

  markDocumentPendingModifiedForMediaGap(objToken: string, reason?: string): void {
    this.mediaGapMarkCalls.push(objToken);
    const row = this.rows.get(objToken);
    if (row) {
      row.syncState = 'pending_modified';
      row.status = 'changed';
      row.pendingReason = reason ?? null;
    }
  }

  getDocumentByObjToken(objToken: string): DocumentRecord | null {
    return this.rows.get(objToken) ?? null;
  }

  getAllDocuments(): DocumentRecord[] {
    return Array.from(this.rows.values());
  }

  listAllCustomFolderDocs(): DocumentRecord[] {
    return Array.from(this.rows.values()).filter(
      (r) => r.customFolderId != null && !r.watchedRootUrl && r.cloudDeleted !== 1,
    );
  }

  recordCloudObservation(input: CloudNodeObservation & { lastSeenAt: string }): DocumentRecord {
    this.observationCalls.push(input);
    const existing = this.rows.get(input.objToken);
    const previousState = existing?.syncState ?? this.legacyState(existing);
    let nextState: SyncState;

    if (!existing) {
      nextState = input.observationStatus === 'restricted' ? 'restricted' : 'pending_added';
    } else if (input.observationStatus === 'restricted') {
      nextState = 'restricted';
    } else if (input.observationStatus === 'unavailable') {
      nextState = previousState;
    } else if (
      previousState === 'pending_added' ||
      previousState === 'pending_modified' ||
      previousState === 'error'
    ) {
      nextState = previousState;
    } else {
      const synced = existing.syncedObjEditTime ?? null;
      const hasLocalContent = existing.localMdPath.length > 0;
      if (previousState === 'restricted' || previousState === 'missing_candidate' || previousState === 'deleted_confirmed') {
        if (!hasLocalContent) nextState = 'pending_added';
        else if (synced == null || input.observedObjEditTime == null || input.observedObjEditTime > synced) nextState = 'pending_modified';
        else nextState = 'synced';
      } else if (synced == null || (input.observedObjEditTime != null && input.observedObjEditTime > synced)) {
        nextState = hasLocalContent ? 'pending_modified' : 'pending_added';
      } else {
        nextState = 'synced';
      }
    }

    const row: MockRow = {
      objToken: input.objToken,
      wikiNodeToken: input.wikiNodeToken || existing?.wikiNodeToken || null,
      objType: input.objType,
      title: input.title || existing?.title || '',
      localMdPath: existing?.localMdPath ?? '',
      lastSyncedModifyTime: existing?.lastSyncedModifyTime ?? '',
      lastSyncedAt: existing?.lastSyncedAt ?? '',
      status: this.legacyStatus(nextState),
      parentNodeToken: input.parentNodeToken ?? existing?.parentNodeToken ?? null,
      spaceId: input.spaceId ?? existing?.spaceId ?? null,
      objEditTime: input.observedObjEditTime ?? existing?.objEditTime ?? null,
      observedObjEditTime: input.observedObjEditTime ?? existing?.observedObjEditTime ?? existing?.objEditTime ?? null,
      syncedObjEditTime: existing?.syncedObjEditTime ?? null,
      syncState: nextState,
      // Mirror the real store's pending_reason semantics: keep the marker
      // on sticky/hold transitions, clear it on a genuine newer cloud edit
      // (or a synced resolution, which never happens through observations).
      pendingReason:
        input.observedObjEditTime != null &&
        existing?.syncedObjEditTime != null &&
        input.observedObjEditTime > existing.syncedObjEditTime
          ? null
          : existing?.pendingReason ?? null,
      watchedRootId: input.watchedRootId || existing?.watchedRootId || null,
      watchedRootUrl: input.watchedRootUrl ?? existing?.watchedRootUrl ?? null,
      hasChild: input.hasChild,
      cloudDeleted: 0,
      lastSeenAt: input.lastSeenAt,
      localSortOrder: existing?.localSortOrder ?? null,
      missingCompleteCount: 0,
      cloudMatch: existing?.cloudMatch ?? 'unknown',
      originalLink: existing?.originalLink ?? null,
      localRelPath: existing?.localRelPath ?? null,
      lastSyncErrorCode: existing?.lastSyncErrorCode ?? null,
    };
    this.rows.set(input.objToken, row);
    return row;
  }

  recordCompleteTraversalMiss(objToken: string, timestamp: string): DocumentRecord | null {
    this.missCalls.push({ objToken, timestamp });
    const existing = this.rows.get(objToken);
    if (!existing) return null;
    const state = existing.syncState ?? this.legacyState(existing);
    if (state === 'pending_added' || state === 'restricted' || state === 'deleted_confirmed') return existing;
    const count = (existing.missingCompleteCount ?? 0) + 1;
    const nextState: SyncState = count >= 2 ? 'missing_candidate' : state;
    const row = {
      ...existing,
      missingCompleteCount: count,
      syncState: nextState,
      status: this.legacyStatus(nextState),
      lastSeenAt: timestamp,
    };
    this.rows.set(objToken, row);
    return row;
  }

  listMissingCandidates(): DocumentRecord[] {
    return Array.from(this.rows.values()).filter((row) => row.syncState === 'missing_candidate');
  }

  private legacyStatus(state: SyncState): DocumentRecord['status'] {
    if (state === 'synced') return 'synced';
    if (state === 'restricted') return 'placeholder';
    if (state === 'error') return 'error';
    return 'changed';
  }

  private legacyState(row?: DocumentRecord): SyncState {
    if (!row) return 'pending_added';
    if (row.cloudDeleted === 1) return 'missing_candidate';
    if (row.status === 'error') return 'error';
    if (row.status === 'placeholder') return row.cloudMatch === 'restricted' ? 'restricted' : 'pending_added';
    if (row.status === 'changed') return 'pending_modified';
    return 'synced';
  }
}

// ----- Mock LarkCliClient (only methods ChangeDetector uses) -------------

class MockLarkCliClient {
  // getNode is used by detectChanges() to resolve the root; not used
  // by compareWithLocalRecords directly (traverseWikiSubtree is
  // bypassed by exercising compareWithLocalRecords via a private
  // cast). Provide a stub so constructor wiring doesn't fail.
  async getNode(_url: string): Promise<LarkCliNodeInfo> {
    throw new Error('MockLarkCliClient.getNode not used in algorithm tests');
  }
  async listWikiNodes(_opts: any): Promise<any[]> {
    throw new Error('MockLarkCliClient.listWikiNodes not used in algorithm tests');
  }
}

// ----- Helpers -----------------------------------------------------------

function makeCloud(
  overrides: Partial<LarkCliNodeInfo> & Pick<LarkCliNodeInfo, 'obj_token' | 'node_token'>
): LarkCliNodeInfo {
  return {
    obj_type: 'docx',
    title: 't-' + overrides.obj_token,
    space_id: 'space-1',
    obj_edit_time: 0,
    has_child: false,
    ...overrides,
  };
}

function makeLocal(
  overrides: Partial<DocumentRecord> & Pick<DocumentRecord, 'objToken'>
): DocumentRecord {
  const hasOwn = (key: keyof DocumentRecord) =>
    Object.prototype.hasOwnProperty.call(overrides, key);
  const objEditTime = hasOwn('objEditTime') ? overrides.objEditTime ?? null : 1000;
  const syncedObjEditTime = hasOwn('syncedObjEditTime')
    ? overrides.syncedObjEditTime ?? null
    : objEditTime;
  const observedObjEditTime = hasOwn('observedObjEditTime')
    ? overrides.observedObjEditTime ?? null
    : objEditTime;
  return {
    wikiNodeToken: null,
    objType: 'docx',
    title: 't-' + overrides.objToken,
    localMdPath: '/path/' + overrides.objToken + '.md',
    lastSyncedModifyTime: '',
    lastSyncedAt: '2026-06-01T00:00:00Z',
    status: 'synced',
    // v0.2.0 detect-traverse-fix: default parent_node_token to 'rootA'
    // so seeded local rows are considered members of the default
    // subtree under test. Without this, Pass 2 (subtree-scoped deleted
    // detection) would treat every seeded row as out-of-subtree and
    // never report it as deleted.
    parentNodeToken: 'rootA',
    spaceId: 'space-1',
    objEditTime: 1000,
    cloudDeleted: 0,
    lastSeenAt: '2026-06-01T00:00:00Z',
    localSortOrder: null,
    ...overrides,
    observedObjEditTime,
    syncedObjEditTime,
    syncState: overrides.syncState ?? 'synced',
  };
}

// CompareWithLocalRecords is private; access via cast for unit tests.
type Comparator = (
  cloudNodes: Array<LarkCliNodeInfo | CloudNodeObservation>,
  rootToken: string | { rootToken: string; traversalComplete?: boolean }
) => Promise<ReturnType<ChangeDetector['detectChanges']>>;

async function runCompare(
  store: MockLocalMapStore,
  cloudNodes: Array<LarkCliNodeInfo | CloudNodeObservation>,
  rootToken: string | { rootToken: string; traversalComplete?: boolean } = 'rootA'
) {
  const detector = new ChangeDetector(
    new MockLarkCliClient() as any,
    store as any
  );
  const fn = (detector as unknown as { compareWithLocalRecords: Comparator })
    .compareWithLocalRecords;
  return await fn.call(detector, cloudNodes, rootToken);
}

// ----- Tests -------------------------------------------------------------

describe('ChangeDetector.compareWithLocalRecords cloudObjType passthrough (P2-S8)', () => {
  let store: MockLocalMapStore;
  beforeEach(() => {
    store = new MockLocalMapStore();
  });

  it('recognizes only uploaded PPTX files and maps them back to Drive file for fast checks', async () => {
    const out = await runCompare(store, [
      makeCloud({ obj_token: 'P', node_token: 'p', obj_type: 'file', title: '演示.PPTX' }),
      makeCloud({ obj_token: 'M', node_token: 'm', obj_type: 'mindnote', title: '演示.pptx' }),
      makeCloud({ obj_token: 'S', node_token: 's', obj_type: 'slides', title: '演示.pptx' }),
      makeCloud({ obj_token: 'F', node_token: 'f', obj_type: 'file', title: '演示.pptx.zip' }),
    ]);
    expect(Object.fromEntries(out.map((d) => [d.objToken, d.objType]))).toEqual({
      P: 'pptx', M: 'unknown', S: 'slides', F: 'unknown',
    });
    expect((new ChangeDetector({} as any, store as any) as any).toDriveMetaDocType('pptx')).toBe('file');
  });

  it('carries the raw cloud obj_type on collapsed unknown types (mindnote/file)', async () => {
    const out = await runCompare(store, [
      makeCloud({ obj_token: 'MN', node_token: 'nMN', obj_type: 'mindnote', title: '思维笔记' }),
      makeCloud({ obj_token: 'FL', node_token: 'nFL', obj_type: 'file', title: '云空间文件' }),
    ]);

    expect(out).toHaveLength(2);
    const mindnote = out.find((d) => d.objToken === 'MN')!;
    const file = out.find((d) => d.objToken === 'FL')!;
    // 分类行为不变：仍折叠 unknown、仍上报 added 变更
    expect(mindnote.objType).toBe('unknown');
    expect(mindnote.changeType).toBe('added');
    expect(file.objType).toBe('unknown');
    // P2-S8：折叠前真实类型透传
    expect(mindnote.cloudObjType).toBe('mindnote');
    expect(file.cloudObjType).toBe('file');
  });

  it('does NOT add cloudObjType for supported types (byte-identical output)', async () => {
    const out = await runCompare(store, [
      makeCloud({ obj_token: 'DOC', node_token: 'nDOC', obj_type: 'docx' }),
    ]);

    expect(out).toHaveLength(1);
    // undefined 字段不出现在可观察输出（API JSON）中
    expect(out[0].cloudObjType).toBeUndefined();
    expect(JSON.stringify(out[0])).not.toContain('cloudObjType');
  });
});

describe('ChangeDetector.compareWithLocalRecords (P2-T1 three-state)', () => {
  let store: MockLocalMapStore;
  beforeEach(() => {
    store = new MockLocalMapStore();
  });

  it('保留遍历中消失但明确无权限的本地文档，不将其列为删除候选', async () => {
    const rootUrl = 'https://tenant.feishu.cn/wiki/rootA';
    store.rows.set('A', makeLocal({ objToken: 'A', wikiNodeToken: 'node-A', watchedRootId: 'rootA', watchedRootUrl: rootUrl, localMdPath: '/kb/A.md' }));
    const detector = new ChangeDetector({ getNode: async () => { throw new Error('无权限访问该节点'); } } as any, store as any);
    const compare = (detector as any).compareWithLocalRecords.bind(detector);
    await compare([], { rootToken: 'rootA', watchedRootUrl: rootUrl, traversalComplete: true });
    await compare([], { rootToken: 'rootA', watchedRootUrl: rootUrl, traversalComplete: true });
    expect(store.rows.get('A')).toMatchObject({ syncState: 'restricted', cloudDeleted: 0, localMdPath: '/kb/A.md' });
    expect(store.listMissingCandidates()).toHaveLength(0);
  });

  it('超时无法证明权限变化，保持待确认状态而不报告权限不足', async () => {
    const rootUrl = 'https://tenant.feishu.cn/wiki/rootA';
    store.rows.set('A', makeLocal({ objToken: 'A', wikiNodeToken: 'node-A', watchedRootId: 'rootA', watchedRootUrl: rootUrl }));
    const detector = new ChangeDetector({ getNode: async () => { throw new Error('timeout'); } } as any, store as any);
    const compare = (detector as any).compareWithLocalRecords.bind(detector);
    await compare([], { rootToken: 'rootA', watchedRootUrl: rootUrl, traversalComplete: true });
    await compare([], { rootToken: 'rootA', watchedRootUrl: rootUrl, traversalComplete: true });
    expect(store.rows.get('A')).toMatchObject({ syncState: 'missing_candidate', cloudDeleted: 0 });
  });

  it('identifies a brand-new cloud node as added', async () => {
    const cloud = [makeCloud({ obj_token: 'A', node_token: 'nA' })];
    const out = await runCompare(store, cloud);
    expect(out).toHaveLength(1);
    expect(out[0].changeType).toBe('added');
    expect(out[0].objToken).toBe('A');
  });

  it('identifies a modified node when cloud time > local time', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', objEditTime: 1000 })
    );
    const cloud = [
      makeCloud({ obj_token: 'A', node_token: 'nA', obj_edit_time: 2000 }),
    ];
    const out = await runCompare(store, cloud);
    expect(out).toHaveLength(1);
    expect(out[0].changeType).toBe('modified');
    expect(out[0].objToken).toBe('A');
  });

  it('does NOT report modified when cloud time equals local time', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', objEditTime: 2000 })
    );
    const cloud = [
      makeCloud({ obj_token: 'A', node_token: 'nA', obj_edit_time: 2000 }),
    ];
    const out = await runCompare(store, cloud);
    expect(out).toHaveLength(0);
  });

  it('does NOT report modified when cloud time is older than local', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', objEditTime: 3000 })
    );
    const cloud = [
      makeCloud({ obj_token: 'A', node_token: 'nA', obj_edit_time: 2000 }),
    ];
    const out = await runCompare(store, cloud);
    expect(out).toHaveLength(0);
  });

  it('treats NULL cloud obj_edit_time as "unknown" — no modified report', async () => {
    // Mirrors the 3 permission-restricted docs case (diting P1 §五).
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', objEditTime: 1000 })
    );
    const cloud = [
      // LarkCliNodeInfo declares obj_edit_time as number; we pass 0 to
      // represent "fetched but permission-restricted → falsy". The
      // compareWithLocalRecords uses `node.obj_edit_time || null` to
      // coerce 0 → null.
      makeCloud({ obj_token: 'A', node_token: 'nA', obj_edit_time: 0 }),
    ];
    const out = await runCompare(store, cloud);
    expect(out).toHaveLength(0);
  });

  it('treats a missing synced baseline as pending_modified, never as already synced', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', objEditTime: null as unknown as number })
    );
    const cloud = [
      makeCloud({ obj_token: 'A', node_token: 'nA', obj_edit_time: 5000 }),
    ];
    const out = await runCompare(store, cloud);
    expect(out).toHaveLength(1);
    expect(out[0].changeType).toBe('modified');
    expect(store.rows.get('A')?.syncState).toBe('pending_modified');
  });

  it('requires two complete misses before creating a non-destructive deletion candidate', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', objEditTime: 1000, status: 'synced' })
    );
    // Cloud traversal returns nothing for A. The first complete miss is
    // intentionally not surfaced as a delete and never hides local content.
    expect(await runCompare(store, [])).toHaveLength(0);
    expect(store.rows.get('A')).toMatchObject({
      missingCompleteCount: 1,
      syncState: 'synced',
      cloudDeleted: 0,
    });

    expect(await runCompare(store, [])).toHaveLength(0);
    expect(store.rows.get('A')).toMatchObject({
      missingCompleteCount: 2,
      syncState: 'missing_candidate',
      cloudDeleted: 0,
    });
  });

  it('does NOT report placeholder rows as deleted (B1 special-case)', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', status: 'placeholder', syncState: 'restricted' })
    );
    const out = await runCompare(store, []);
    expect(out).toHaveLength(0);
    expect(store.missCalls).toHaveLength(0);
  });

  it('does NOT re-report already-soft-deleted rows on subsequent runs', async () => {
    store.rows.set(
      'A',
      makeLocal({ objToken: 'A', cloudDeleted: 1 })
    );
    const out = await runCompare(store, []);
    expect(out).toHaveLength(0);
  });

  it('persists full observation metadata for every cloud node', async () => {
    const cloud = [
      makeCloud({
        obj_token: 'A',
        node_token: 'nA',
        obj_edit_time: 100,
        parent_node_token: 'parentA',
      }),
      makeCloud({
        obj_token: 'B',
        node_token: 'nB',
        obj_edit_time: 200,
        parent_node_token: 'parentB',
      }),
    ];
    await runCompare(store, cloud);
    expect(store.observationCalls).toHaveLength(2);
    expect(store.observationCalls[0]).toMatchObject({
      objToken: 'A',
      wikiNodeToken: 'nA',
      parentNodeToken: 'parentA',
      observedObjEditTime: 100,
      watchedRootId: 'rootA',
    });
    expect(store.observationCalls[1]).toMatchObject({
      objToken: 'B',
      parentNodeToken: 'parentB',
      observedObjEditTime: 200,
      watchedRootId: 'rootA',
    });
  });

  it('projects root, direct-child, and deep-node parent chains from the current traversal', async () => {
    const cloud = [
      makeCloud({
        obj_token: 'ROOT',
        node_token: 'rootA',
        title: '根目录',
        parent_node_token: undefined,
      }),
      makeCloud({
        obj_token: 'DIRECT',
        node_token: 'direct-node',
        title: '直接子节点',
        parent_node_token: 'rootA',
      }),
      makeCloud({
        obj_token: 'DEEP',
        node_token: 'deep-node',
        title: '深层节点',
        parent_node_token: 'direct-node',
      }),
    ];

    const out = await runCompare(store, cloud, 'rootA');
    const byToken = new Map(out.map((document) => [document.objToken, document]));

    expect(byToken.get('ROOT')).toMatchObject({
      isWatchedRootNode: true,
      parentChainTitles: [],
    });
    expect(byToken.get('DIRECT')).toMatchObject({
      isWatchedRootNode: false,
      parentChainTitles: [],
    });
    expect(byToken.get('DEEP')).toMatchObject({
      isWatchedRootNode: false,
      parentChainTitles: ['直接子节点'],
    });
  });

  it('leaves hierarchy absent when a node parent is missing from the current traversal', async () => {
    const cloud = [
      makeCloud({
        obj_token: 'ROOT',
        node_token: 'rootA',
        title: '根目录',
        parent_node_token: undefined,
      }),
      makeCloud({
        obj_token: 'ORPHAN',
        node_token: 'orphan-node',
        title: '孤立节点',
        parent_node_token: 'missing-parent',
      }),
    ];

    const out = await runCompare(store, cloud, 'rootA');
    const orphan = out.find((document) => document.objToken === 'ORPHAN');

    expect(orphan).toBeDefined();
    expect(orphan?.isWatchedRootNode).toBeUndefined();
    expect(orphan?.parentChainTitles).toBeUndefined();
  });

  it('repairs a missing current parent through node detail without trusting stale SQLite topology', async () => {
    const detailLookups: string[] = [];
    const lark = {
      async getNode(reference: string): Promise<LarkCliNodeInfo> {
        detailLookups.push(reference);
        return {
          node_token: 'missing-parent',
          obj_token: 'parent-obj',
          obj_type: 'docx',
          title: '当前云端父节点',
          space_id: 'space-1',
          obj_edit_time: 1710000000,
          has_child: true,
          parent_node_token: 'rootA',
        };
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);
    const out = await (detector as any).compareWithLocalRecords([
      makeCloud({
        obj_token: 'ROOT',
        node_token: 'rootA',
        title: '根目录',
        parent_node_token: undefined,
      }),
      makeCloud({
        obj_token: 'CHILD',
        node_token: 'child-node',
        title: '子节点',
        parent_node_token: 'missing-parent',
      }),
    ], {
      rootToken: 'rootA',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/rootA',
      traversalComplete: true,
    });

    const child = out.find((document: any) => document.objToken === 'CHILD');
    expect(child).toMatchObject({ parentChainTitles: ['当前云端父节点'] });
    expect(detailLookups).toEqual(['https://tenant.feishu.cn/wiki/missing-parent']);
    // Only the original cloud observations are persisted; hierarchy repair
    // must not manufacture a changed document for the parent itself.
    expect(store.observationCalls.map((observation) => observation.objToken))
      .toEqual(['ROOT', 'CHILD']);
  });

  it('handles a mixed batch: added + modified + unchanged + deleted', async () => {
    // Seed: B synced at 1000 (will be modified), C synced (unchanged),
    // D synced (one complete miss only — not a deletion candidate yet).
    store.rows.set('B', makeLocal({ objToken: 'B', objEditTime: 1000 }));
    store.rows.set('C', makeLocal({ objToken: 'C', objEditTime: 5000 }));
    store.rows.set('D', makeLocal({ objToken: 'D', objEditTime: 100 }));

    const cloud = [
      makeCloud({ obj_token: 'A', node_token: 'nA' }), // added
      makeCloud({
        obj_token: 'B',
        node_token: 'nB',
        obj_edit_time: 2000,
      }), // modified
      makeCloud({
        obj_token: 'C',
        node_token: 'nC',
        obj_edit_time: 5000,
      }), // unchanged
    ];

    const out = await runCompare(store, cloud);
    expect(out.map((c) => c.changeType).sort()).toEqual([
      'added',
      'modified',
    ]);
    const byType = new Map(out.map((c) => [c.changeType, c.objToken]));
    expect(byType.get('added')).toBe('A');
    expect(byType.get('modified')).toBe('B');
    expect(store.rows.get('D')).toMatchObject({
      missingCompleteCount: 1,
      syncState: 'synced',
    });
  });

  // v0.2.0 detect-traverse-fix: regression test for the multi-watchedRoot
  // false-delete bug. Running detect on rootA must NOT flag rows belonging
  // to rootB (different subtree) as deleted, even when those rows are
  // absent from rootA's cloud traversal.
  it('only records a miss for rows belonging to this watchedRoot (detect-traverse-fix)', async () => {
    // rootB-local row: wiki_node_token and parent_node_token both outside
    // rootA's traversal set.
    store.rows.set(
      'X',
      makeLocal({
        objToken: 'X',
        wikiNodeToken: 'nX-rootB',
        parentNodeToken: 'rootB',
        objEditTime: 1000,
        status: 'synced',
      })
    );
    // Local-only README (no wiki_node_token, parent not in any traversal).
    store.rows.set(
      'Y',
      makeLocal({
        objToken: 'Y',
        wikiNodeToken: null,
        parentNodeToken: null,
        objEditTime: 1000,
        status: 'synced',
      })
    );
    // rootA row that IS legitimately absent → receives one safe miss.
    store.rows.set(
      'Z',
      makeLocal({
        objToken: 'Z',
        wikiNodeToken: 'nZ-rootA',
        parentNodeToken: 'rootA',
        objEditTime: 1000,
        status: 'synced',
      })
    );

    // Detect on rootA: cloud returns nothing (all rows absent).
    const out = await runCompare(store, [], 'rootA');

    // Only Z is in rootA's subtree (via parent_node_token='rootA'); X and Y
    // must NOT receive a miss or deletion candidate.
    expect(out).toHaveLength(0);
    expect(store.missCalls.map((entry) => entry.objToken)).toEqual(['Z']);
    expect(store.rows.get('Z')).toMatchObject({ missingCompleteCount: 1 });
  });

  it('observation refresh preserves local content but updates visible cloud metadata', async () => {
    store.rows.set(
      'A',
      makeLocal({
        objToken: 'A',
        status: 'synced',
        localMdPath: '/keep/me.md',
        objEditTime: 1000,
        title: 'original-title',
      })
    );
    const cloud = [
      makeCloud({
        obj_token: 'A',
        node_token: 'nA',
        title: 'cloud-title',
        obj_edit_time: 1500,
      }),
    ];
    await runCompare(store, cloud);
    // Local content survives, while title/time become current cloud
    // observation metadata and the pending state remains visible.
    const row = store.rows.get('A')!;
    expect(row.localMdPath).toBe('/keep/me.md');
    expect(row.status).toBe('changed');
    expect(row.title).toBe('cloud-title');
    expect(row.observedObjEditTime).toBe(1500);
    expect(row.syncedObjEditTime).toBe(1000);
    expect(row.syncState).toBe('pending_modified');
  });

  it('keeps an added document pending across ten identical detections', async () => {
    const cloud = [makeCloud({ obj_token: 'PENDING', node_token: 'nPending', obj_edit_time: 1234 })];
    for (let i = 0; i < 10; i += 1) {
      const out = await runCompare(store, cloud);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ objToken: 'PENDING', changeType: 'added' });
      expect(store.rows.get('PENDING')).toMatchObject({
        syncState: 'pending_added',
        syncedObjEditTime: null,
        observedObjEditTime: 1234,
      });
    }
  });

  it('keeps a modified document pending across ten identical detections', async () => {
    store.rows.set('MODIFIED', makeLocal({
      objToken: 'MODIFIED',
      wikiNodeToken: 'nModified',
      objEditTime: 100,
      syncedObjEditTime: 100,
      localMdPath: '/keep/modified.md',
    }));
    const cloud = [makeCloud({ obj_token: 'MODIFIED', node_token: 'nModified', obj_edit_time: 200 })];

    for (let i = 0; i < 10; i += 1) {
      const out = await runCompare(store, cloud);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ objToken: 'MODIFIED', changeType: 'modified' });
      expect(store.rows.get('MODIFIED')).toMatchObject({
        syncState: 'pending_modified',
        syncedObjEditTime: 100,
        observedObjEditTime: 200,
      });
    }
  });

  it('never creates a missing candidate from an incomplete traversal', async () => {
    store.rows.set('A', makeLocal({ objToken: 'A', watchedRootId: 'rootA' }));
    const out = await runCompare(store, [], { rootToken: 'rootA', traversalComplete: false });
    expect(out).toHaveLength(0);
    expect(store.missCalls).toHaveLength(0);
    expect(store.rows.get('A')?.missingCompleteCount ?? 0).toBe(0);
    expect(store.rows.get('A')?.syncState).toBe('synced');
  });

  it('restores a missing candidate when it reappears at the synced baseline', async () => {
    store.rows.set('A', makeLocal({
      objToken: 'A',
      wikiNodeToken: 'nA',
      watchedRootId: 'rootA',
      objEditTime: 1000,
      syncedObjEditTime: 1000,
      missingCompleteCount: 2,
      syncState: 'missing_candidate',
    }));
    const out = await runCompare(store, [
      makeCloud({ obj_token: 'A', node_token: 'nA', obj_edit_time: 1000 }),
    ]);
    expect(out).toHaveLength(0);
    expect(store.rows.get('A')).toMatchObject({
      syncState: 'synced',
      missingCompleteCount: 0,
      cloudDeleted: 0,
    });
  });

  it('keeps a permission-restricted node visible without overwriting local content', async () => {
    store.rows.set('A', makeLocal({
      objToken: 'A',
      title: '旧标题',
      localMdPath: '/keep/A.md',
      syncedObjEditTime: 1000,
    }));
    const restricted: CloudNodeObservation = {
      objToken: 'A',
      wikiNodeToken: 'nA',
      objType: 'docx',
      title: '可见的受限标题',
      spaceId: 'space-1',
      parentNodeToken: 'rootA',
      watchedRootId: 'rootA',
      watchedRootUrl: 'https://tenant.feishu.cn/wiki/rootA',
      observedObjEditTime: null,
      hasChild: false,
      observationStatus: 'restricted',
    };
    const out = await runCompare(store, [restricted]);
    expect(out).toHaveLength(0);
    expect(store.rows.get('A')).toMatchObject({
      title: '可见的受限标题',
      localMdPath: '/keep/A.md',
      syncState: 'restricted',
      syncedObjEditTime: 1000,
    });
  });
});

// ----- traversal completeness / tenant host tests (P1) -------------------

describe('ChangeDetector traversal completeness (P1)', () => {
  it('marks a partial BFS incomplete and never records a deletion miss', async () => {
    const store = new MockLocalMapStore();
    store.rows.set('GONE', makeLocal({
      objToken: 'GONE',
      wikiNodeToken: 'gone-node',
      parentNodeToken: 'rootA',
      watchedRootId: 'rootA',
    }));
    const getNodeUrls: string[] = [];
    const lark = {
      async getNode(url: string): Promise<LarkCliNodeInfo> {
        getNodeUrls.push(url);
        if (url.endsWith('/wiki/rootA')) {
          return {
            node_token: 'rootA', obj_token: 'root-obj', obj_type: 'docx',
            title: '根', space_id: 'space-1', obj_edit_time: 1000,
            has_child: true,
          };
        }
        return {
          node_token: 'branchA', obj_token: 'branch-obj', obj_type: 'docx',
          title: '分支', space_id: 'space-1', obj_edit_time: 1000,
          has_child: true, parent_node_token: 'rootA',
        };
      },
      async listWikiNodes(options: { parentNodeToken: string }): Promise<LarkCliNodeInfo[]> {
        if (options.parentNodeToken === 'rootA') {
          return [{
            node_token: 'branchA', obj_token: 'branch-obj', obj_type: 'docx',
            title: '分支', space_id: 'space-1', obj_edit_time: null,
            has_child: true, parent_node_token: 'rootA',
          }];
        }
        throw new Error('QPS 限频，请稍后重试');
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);
    const tenantRoot = 'https://custom-tenant.feishu.cn/wiki/rootA';
    const result = await detector.detectChanges(tenantRoot, {
      forceFresh: true,
      bypassCooldown: true,
    });

    expect(result.traversalComplete).toBe(false);
    expect(result.failedNodeTokens).toEqual(['branchA']);
    expect(result.missingCandidates).toBe(0);
    expect(store.missCalls).toHaveLength(0);
    expect(store.rows.get('GONE')?.syncState).toBe('synced');
    expect(store.rows.get('GONE')?.missingCompleteCount ?? 0).toBe(0);
    expect(store.rows.get('GONE')?.cloudDeleted).toBe(0);
    // Child detail lookup uses the supplied tenant/root host, never the old
    // deployment-specific hard-coded Feishu domain.
    expect(getNodeUrls).toContain('https://custom-tenant.feishu.cn/wiki/branchA');
  });
});

// ----- detectSheetSubChanges tests (P2-T4) -------------------------------

describe('ChangeDetector.detectSheetSubChanges (P2-T4)', () => {
  let store: MockLocalMapStore;

  beforeEach(() => {
    store = new MockLocalMapStore();
    // Extend mock with sheet_sheets map for sub-sheet change tests.
    (store as any).sheetSheets = new Map<string, any[]>();
    (store as any).getSheetSheets = function (sheetObjToken: string) {
      return this.sheetSheets.get(sheetObjToken) ?? [];
    };
  });

  function runSheet(
    sheetObjToken: string,
    cloudEditTime: number | null,
    cloudSheets: Array<{ sheet_id: string; title: string }>
  ) {
    const detector = new ChangeDetector(
      new MockLarkCliClient() as any,
      store as any
    );
    return detector.detectSheetSubChanges(sheetObjToken, cloudEditTime, cloudSheets);
  }

  it('reports added sub-sheets when cloud has new sheet_ids', async () => {
    (store as any).sheetSheets.set('WB', [
      { sheet_id: 's1', sheet_title: 'old' },
    ]);
    const out = await runSheet('WB', null, [
      { sheet_id: 's1', title: 'old' },
      { sheet_id: 's2', title: 'new' },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      sheetId: 's2',
      changeType: 'added',
      title: 'new',
    });
  });

  it('reports deleted sub-sheets when local has sheet_ids not in cloud', async () => {
    (store as any).sheetSheets.set('WB', [
      { sheet_id: 's1', sheet_title: 'old1' },
      { sheet_id: 's2', sheet_title: 'old2' },
    ]);
    const out = await runSheet('WB', null, [
      { sheet_id: 's1', title: 'old1' },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      sheetId: 's2',
      changeType: 'deleted',
      title: 'old2',
    });
  });

  it('reports may-be-modified for all sub-sheets when workbook obj_edit_time advanced', async () => {
    store.rows.set(
      'WB',
      makeLocal({ objToken: 'WB', objEditTime: 1000 })
    );
    (store as any).sheetSheets.set('WB', [
      { sheet_id: 's1', sheet_title: 't1' },
      { sheet_id: 's2', sheet_title: 't2' },
    ]);
    const out = await runSheet('WB', 5000, [
      { sheet_id: 's1', title: 't1' },
      { sheet_id: 's2', title: 't2' },
    ]);
    expect(out).toHaveLength(2);
    expect(out.every((c) => c.changeType === 'may-be-modified')).toBe(true);
  });

  it('does NOT report may-be-modified when workbook time has not advanced', async () => {
    store.rows.set(
      'WB',
      makeLocal({ objToken: 'WB', objEditTime: 5000 })
    );
    (store as any).sheetSheets.set('WB', [
      { sheet_id: 's1', sheet_title: 't1' },
    ]);
    const out = await runSheet('WB', 5000, [
      { sheet_id: 's1', title: 't1' },
    ]);
    expect(out).toHaveLength(0);
  });

  it('does NOT report may-be-modified when local workbook obj_edit_time is NULL', async () => {
    // Mirrors the permission-restricted-docs defense.
    store.rows.set(
      'WB',
      makeLocal({ objToken: 'WB', objEditTime: null as unknown as number })
    );
    (store as any).sheetSheets.set('WB', [
      { sheet_id: 's1', sheet_title: 't1' },
    ]);
    const out = await runSheet('WB', 5000, [
      { sheet_id: 's1', title: 't1' },
    ]);
    expect(out).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 sync-state-timeout-fix: detect-result cache (QPS burst collapse)
//
// These tests pin the behavior of ChangeDetector.detectChanges's short-lived
// result cache, added to prevent the post-detect UI burst (useSyncStatus +
// ChangeListPanel + polling) from triggering 5 concurrent lark-cli detect
// calls that exceed the upstream QPS limit and 500-out the diff endpoint.
// ---------------------------------------------------------------------------

class TrackingLarkCliClient {
  // Counter exercises the cache: each uncached detect call should bump
  // getNode invocations exactly once.
  getNodeCalls = 0;
  listCalls = 0;
  getNodeGate: Promise<void> | null = null;
  async getNode(_url: string): Promise<LarkCliNodeInfo> {
    this.getNodeCalls++;
    await this.getNodeGate;
    return {
      obj_token: 'rootObj',
      node_token: 'rootA',
      obj_type: 'docx',
      title: 'root',
      space_id: 'space-1',
      obj_edit_time: 1000,
      has_child: false,
      parent_node_token: undefined,
    };
  }
  async listWikiNodes(_opts: any): Promise<any[]> {
    this.listCalls++;
    // No children: root is the only node. This keeps the test focused on
    // the cache (not three-state algorithm coverage, which is exercised
    // above).
    return [];
  }
}

describe('ChangeDetector.detectChanges result cache (sync-state-timeout-fix)', () => {
  it('uses one Drive metadata batch for a mapped document in fast mode', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A',
      wikiNodeToken: 'node-A',
      watchedRootId: 'rootA',
      watchedRootUrl: rootUrl,
      objEditTime: 100,
      observedObjEditTime: 100,
      syncedObjEditTime: 100,
      localMdPath: '/kb/A.md',
    }));
    const lark = {
      getNodeCalls: 0,
      metaRequests: [] as Array<Array<{ docToken: string; docType: string }>>,
      async getNode() {
        this.getNodeCalls += 1;
        throw new Error('fast mode must not resolve individual wiki nodes');
      },
      async listWikiNodes() {
        // fast-added-fix: raw topology BFS returns no new nodes here.
        return [];
      },
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        this.metaRequests.push(requests);
        return {
          metas: [{
            docToken: 'doc-A',
            docType: 'docx',
            latestModifyTime: 200,
            title: 'A renamed in cloud',
          }],
          failed: [],
        };
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    const result = await detector.detectChanges(rootUrl, {
      forceFresh: true,
      bypassCooldown: true,
      mode: 'fast',
    });

    expect(lark.getNodeCalls).toBe(0);
    expect(lark.metaRequests).toEqual([[{ docToken: 'doc-A', docType: 'docx' }]]);
    expect(result).toMatchObject({
      changed: true,
      totalNodes: 1,
      traversalComplete: false,
    });
    expect(result.changedDocuments).toEqual([
      expect.objectContaining({ objToken: 'doc-A', changeType: 'modified' }),
    ]);
    expect(store.rows.get('doc-A')).toMatchObject({
      title: 'A renamed in cloud',
      observedObjEditTime: 200,
      syncState: 'pending_modified',
    });
  });

  it('uses at most one Wiki detail fallback for a metadata exception', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A',
      wikiNodeToken: 'node-A',
      watchedRootId: 'rootA',
      watchedRootUrl: rootUrl,
      objEditTime: 100,
      observedObjEditTime: 100,
      syncedObjEditTime: 100,
      localMdPath: '/kb/A.md',
    }));
    const lark = {
      getNodeUrls: [] as string[],
      async listWikiNodes() {
        return [];
      },
      async getDocumentMetas() {
        return {
          metas: [],
          failed: [{ docToken: 'doc-A', code: 970003 }],
        };
      },
      async getNode(url: string): Promise<LarkCliNodeInfo> {
        this.getNodeUrls.push(url);
        return {
          node_token: 'node-A',
          obj_token: 'doc-A',
          obj_type: 'docx',
          title: 'A',
          space_id: 'space-1',
          obj_edit_time: 200,
          has_child: false,
          parent_node_token: 'rootA',
        };
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    const result = await detector.detectChanges(rootUrl, {
      forceFresh: true,
      bypassCooldown: true,
      mode: 'fast',
    });

    expect(lark.getNodeUrls).toEqual(['https://qcnbafdrjx7n.feishu.cn/wiki/node-A']);
    expect(result.failedNodeTokens).toEqual([]);
    expect(result.changedDocuments).toEqual([
      expect.objectContaining({ objToken: 'doc-A', changeType: 'modified' }),
    ]);
  });

  it('negative-caches a failed metadata fallback between fast polls', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A',
      wikiNodeToken: 'node-A',
      watchedRootId: 'rootA',
      watchedRootUrl: rootUrl,
    }));
    const lark = {
      detailCalls: 0,
      async listWikiNodes() {
        return [];
      },
      async getDocumentMetas() {
        return { metas: [], failed: [{ docToken: 'doc-A', code: 970003 }] };
      },
      async getNode(): Promise<LarkCliNodeInfo> {
        this.detailCalls += 1;
        throw new Error('无权限访问该节点');
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    await detector.detectChanges(rootUrl, {
      forceFresh: true,
      bypassCooldown: true,
      mode: 'fast',
    });
    expect(store.rows.get('doc-A')).toMatchObject({ syncState: 'restricted', cloudDeleted: 0 });
    await detector.detectChanges(rootUrl, {
      forceFresh: true,
      bypassCooldown: true,
      mode: 'fast',
    });

    // The metadata batch may be retried, but a permanently failing node-get
    // must not add a second detail request until its retry cooldown expires.
    expect(lark.detailCalls).toBe(1);
    expect(store.rows.get('doc-A')?.syncState).toBe('restricted');
  });

  it.each(['rootA', 'node-A'])('discovers brand-new wiki nodes beneath %s in fast mode', async (newParent) => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A',
      wikiNodeToken: 'node-A',
      watchedRootId: 'rootA',
      watchedRootUrl: rootUrl,
      objEditTime: 100,
      observedObjEditTime: 100,
      syncedObjEditTime: 100,
      localMdPath: '/kb/A.md',
    }));
    const lark = {
      listCalls: [] as string[],
      detailUrls: [] as string[],
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        // doc-A unchanged on the Drive side: the only change below must be
        // the newly added node, discovered via the topology BFS.
        return {
          metas: requests.map((r) => ({
            docToken: r.docToken,
            docType: r.docType,
            latestModifyTime: 100,
            title: 't-doc-A',
          })),
          failed: [],
        };
      },
      async listWikiNodes(opts: { spaceId: string; parentNodeToken: string }) {
        this.listCalls.push(opts.parentNodeToken);
        if (opts.parentNodeToken === 'rootA') {
          return [
            { node_token: 'node-A', obj_token: 'doc-A', obj_type: 'docx', title: 't-doc-A', has_child: newParent === 'node-A', parent_node_token: 'rootA', space_id: opts.spaceId },
            ...(newParent === 'rootA' ? [makeCloud({ node_token: 'node-NEW', obj_token: 'doc-NEW', title: 'New doc', parent_node_token: newParent })] : []),
          ];
        }
        if (opts.parentNodeToken === 'node-A' && newParent === 'node-A') {
          return [makeCloud({ node_token: 'node-NEW', obj_token: 'doc-NEW', title: 'New doc', parent_node_token: newParent })];
        }
        return [];
      },
      async getNode(url: string): Promise<LarkCliNodeInfo> {
        this.detailUrls.push(url);
        if (url.endsWith('/wiki/node-NEW')) {
          return {
            node_token: 'node-NEW',
            obj_token: 'doc-NEW',
            obj_type: 'docx',
            title: 'New doc',
            space_id: 'space-1',
            obj_edit_time: 500,
            has_child: false,
            parent_node_token: newParent,
          };
        }
        throw new Error('unexpected getNode call: ' + url);
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    const result = await detector.detectChanges(rootUrl, {
      forceFresh: true,
      bypassCooldown: true,
      mode: 'fast',
    });

    // Topology BFS started from the watched root token.
    expect(lark.listCalls).toEqual(newParent === 'rootA' ? ['rootA'] : ['rootA', 'node-A']);
    // Exactly one node-get for the brand-new node — the mapped doc-A is
    // served by the metadata batch and must not fall back to wiki details.
    expect(lark.detailUrls).toEqual(['https://qcnbafdrjx7n.feishu.cn/wiki/node-NEW']);
    expect(result.changed).toBe(true);
    expect(result.totalNodes).toBe(2);
    expect(result.changedDocuments).toEqual([
      expect.objectContaining({
        objToken: 'doc-NEW',
        changeType: 'added',
        syncState: 'pending_added',
        title: 'New doc',
        parentChainTitles: newParent === 'rootA' ? [] : ['t-doc-A'],
        isWatchedRootNode: false,
      }),
    ]);
    expect(store.rows.get('doc-NEW')).toMatchObject({
      syncState: 'pending_added',
      watchedRootId: 'rootA',
      watchedRootUrl: rootUrl,
      observedObjEditTime: 500,
    });
    // doc-A stays synced: no false positive from the discovery pass.
    expect(store.rows.get('doc-A')).toMatchObject({
      syncState: 'synced', hasChild: newParent === 'node-A',
    });
  });

  it('traverses singleton CLI branches and restores cloud-visible descendants hidden by old deletion records', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://example.feishu.cn/wiki/rootA';
    store.rows.set('root-doc', makeLocal({
      objToken: 'root-doc', wikiNodeToken: 'rootA', parentNodeToken: null,
      watchedRootId: 'rootA', watchedRootUrl: rootUrl, hasChild: true,
    }));
    const child = makeCloud({
      obj_token: 'child-doc', node_token: 'child-node',
      parent_node_token: 'rootA', has_child: true, obj_edit_time: 1000,
    });
    const grandchild = makeCloud({
      obj_token: 'grandchild-doc', node_token: 'grandchild-node',
      parent_node_token: 'child-node', obj_edit_time: 1000,
    });
    for (const node of [child, grandchild]) {
      store.rows.set(node.obj_token, makeLocal({
        objToken: node.obj_token, wikiNodeToken: node.node_token,
        parentNodeToken: node.parent_node_token, watchedRootId: 'rootA',
        watchedRootUrl: rootUrl, syncState: 'deleted_confirmed', cloudDeleted: 1,
      }));
    }
    const client = new LarkCliClient({ requiredScopes: [] });
    const listParents: string[] = [];
    client.getDocumentMetas = async () => ({
      metas: [{ docToken: 'root-doc', docType: 'docx', latestModifyTime: 1000, title: 'root' }],
      failed: [],
    });
    (client as any).execute = async (args: string[]) => {
      if (args[1] === '+node-list') {
        const parent = args[args.indexOf('--parent-node-token') + 1];
        listParents.push(parent);
        const node = parent === 'rootA' ? child : grandchild;
        return (client as any).parseJsonOutput(JSON.stringify(node));
      }
      const url = args[args.indexOf('--node-token') + 1];
      return { ok: true, data: url.endsWith('/child-node') ? child : grandchild };
    };
    const detector = new ChangeDetector(client, store as any);

    await detector.detectChanges(rootUrl, { mode: 'fast' });

    expect(listParents).toEqual(['rootA', 'child-node']);
    const tree = new MappingService(detector, store as any, {} as any).getTree();
    expect(tree).toHaveLength(3);
    expect(tree.find((node) => node.obj_token === 'child-doc')).toMatchObject({
      parent_node_token: 'rootA', has_child: true, cloud_deleted: 0,
    });
    expect(tree.find((node) => node.obj_token === 'grandchild-doc')).toMatchObject({
      parent_node_token: 'child-node', cloud_deleted: 0,
    });
    expect(store.missCalls).toEqual([]);
  });

  it('refreshes existing child relationships on consecutive fast checks without content edits', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://example.feishu.cn/wiki/rootA';
    for (const [objToken, wikiNodeToken, parentNodeToken] of [
      ['root-doc', 'rootA', ''],
      ['doc-A', 'node-A', 'rootA'],
      ['doc-B', 'node-B', 'rootA'],
      ['doc-C', 'node-C', 'rootA'],
    ]) {
      store.rows.set(objToken, makeLocal({
        objToken, wikiNodeToken, parentNodeToken,
        watchedRootId: 'rootA', watchedRootUrl: rootUrl, hasChild: false,
      }));
    }
    let childCount = 0;
    const getNode = vi.fn(async () => { throw new Error('known nodes need no detail lookup'); });
    const lark = {
      getNode,
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        return {
          metas: requests.map((r) => ({ ...r, latestModifyTime: 1000, title: 't-' + r.docToken })),
          failed: [],
        };
      },
      async listWikiNodes(opts: { parentNodeToken: string }) {
        return [...store.rows.values()]
          .filter((row) => row.wikiNodeToken !== 'rootA')
          .map((row) => makeCloud({
            obj_token: row.objToken, node_token: row.wikiNodeToken!,
            parent_node_token:
              (row.objToken === 'doc-B' && childCount >= 1) ||
              (row.objToken === 'doc-C' && childCount >= 2) ? 'node-A' : 'rootA',
            has_child: row.objToken === 'doc-A' && childCount > 0,
          }))
          .filter((node) => node.parent_node_token === opts.parentNodeToken);
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);
    const mapping = new MappingService(detector, store as any, {} as any);
    for (const count of [0, 1, 2, 0]) {
      childCount = count;
      const result = await detector.detectChanges(rootUrl, {
        mode: 'fast', forceFresh: true, bypassCooldown: true,
      });
      expect(result.changedDocuments).toEqual([]);
      expect(store.rows.get('doc-A')).toMatchObject({
        hasChild: count > 0, syncState: 'synced', syncedObjEditTime: 1000,
        localMdPath: '/path/doc-A.md',
      });
      expect(store.rows.get('root-doc')!.hasChild).toBe(true);
      const tree = mapping.getTree();
      expect(tree.filter((node) => node.parent_node_token === 'node-A')).toHaveLength(count);
      expect(tree.find((node) => node.obj_token === 'doc-A')!.has_child).toBe(count > 0);
      expect(store.missCalls).toEqual([]);
    }
    expect(getNode).not.toHaveBeenCalled();
  });

  it('refreshes topology even when Drive metadata is unavailable without advancing the sync baseline', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://example.feishu.cn/wiki/rootA';
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A', wikiNodeToken: 'node-A',
      watchedRootId: 'rootA', watchedRootUrl: rootUrl, hasChild: true,
    }));
    const detector = new ChangeDetector({
      async getDocumentMetas() { throw new Error('Drive unavailable'); },
      async listWikiNodes() {
        return [makeCloud({ obj_token: 'doc-A', node_token: 'node-A', title: 'Fresh title', parent_node_token: 'rootA' })];
      },
      async getNode() { throw new Error('known nodes need no detail lookup'); },
    } as any, store as any);

    const result = await detector.detectChanges(rootUrl, { mode: 'fast' });

    expect(store.rows.get('doc-A')).toMatchObject({
      title: 'Fresh title', hasChild: false, syncState: 'synced',
      syncedObjEditTime: 1000, observedObjEditTime: 1000,
    });
    expect(result.failedNodeTokens).toContain('doc-A');
    expect(result.changedDocuments).toEqual([]);
    expect(store.missCalls).toEqual([]);
  });

  it('does not unlock a hidden placeholder from Drive metadata alone when root listing fails', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    store.rows.set('hidden', makeLocal({
      objToken: 'hidden', wikiNodeToken: 'hiddenNode', watchedRootId: 'rootA', watchedRootUrl: rootUrl,
      status: 'placeholder', syncState: 'restricted', localMdPath: '', syncedObjEditTime: null,
    }));
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A',
      wikiNodeToken: 'node-A',
      watchedRootId: 'rootA',
      watchedRootUrl: rootUrl,
      hasChild: true,
    }));
    const lark = {
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        return {
          metas: requests.map((r) => ({
            docToken: r.docToken,
            docType: r.docType,
            latestModifyTime: 1000,
            title: 't-doc-A',
          })),
          failed: [],
        };
      },
      async listWikiNodes() {
        // A failed level marks the traversal incomplete.
        throw new Error('node-list 99991400');
      },
      async getNode(): Promise<LarkCliNodeInfo> {
        throw new Error('unexpected getNode when discovery is skipped');
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    const result = await detector.detectChanges(rootUrl, {
      forceFresh: true,
      bypassCooldown: true,
      mode: 'fast',
    });

    // The metadata pass still worked (makeLocal seeds synced=1000 and the
    // Drive batch returned the same time -> no change), and the failed
    // topology pass produced no phantom additions.
    expect(result.changed).toBe(false);
    expect(result.changedDocuments).toEqual([]);
    expect(store.rows.get('doc-A')!.hasChild).toBe(true);
    expect(store.rows.get('hidden')?.syncState).toBe('restricted');
    expect(result.failedNodeTokens).toContain('rootA');
    expect(store.missCalls).toEqual([]);
  });

  it('joins concurrent calls before the completed-result cache is populated', async () => {
    const lark = new TrackingLarkCliClient();
    const store = new MockLocalMapStore();
    const detector = new ChangeDetector(lark as any, store as any);
    const url = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';

    let releaseTraversal: (() => void) | undefined;
    lark.getNodeGate = new Promise<void>((resolve) => {
      releaseTraversal = resolve;
    });

    const first = detector.detectChanges(url);
    // The explicit detect button uses forceFresh. It must still join a
    // traversal that is already running instead of doubling cloud QPS.
    const second = detector.detectChanges(url, { forceFresh: true, bypassCooldown: true });
    expect(lark.getNodeCalls).toBe(1);

    releaseTraversal?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(secondResult).toBe(firstResult);
    expect(lark.getNodeCalls).toBe(1);
  });

  it('serves a second call within TTL from cache (no extra lark-cli calls)', async () => {
    const lark = new TrackingLarkCliClient();
    const store = new MockLocalMapStore();
    const detector = new ChangeDetector(lark as any, store as any);

    const url = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    const r1 = await detector.detectChanges(url);
    const firstCalls = lark.getNodeCalls;
    expect(firstCalls).toBeGreaterThanOrEqual(1);

    const r2 = await detector.detectChanges(url);
    // Same result reference (cache hit returns the stored object).
    expect(r2).toBe(r1);
    // No additional getNode calls were issued.
    expect(lark.getNodeCalls).toBe(firstCalls);
  });

  it('forceFresh=true bypasses the cache and re-invokes lark-cli', async () => {
    const lark = new TrackingLarkCliClient();
    const store = new MockLocalMapStore();
    const detector = new ChangeDetector(lark as any, store as any);

    const url = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    await detector.detectChanges(url);
    const callsAfterFirst = lark.getNodeCalls;

    // bypassCooldown is required in tests because the production cooldown
    // would otherwise suppress the second traversal (see DETECT_COOLDOWN_MS
    // rationale). Production code paths do NOT set this flag.
    await detector.detectChanges(url, { forceFresh: true, bypassCooldown: true });
    expect(lark.getNodeCalls).toBeGreaterThan(callsAfterFirst);
  });

  it('forceFresh respects the per-root cooldown: a second detect within cooldown returns cached result (§问题2 fix)', async () => {
    const lark = new TrackingLarkCliClient();
    const store = new MockLocalMapStore();
    const detector = new ChangeDetector(lark as any, store as any);

    const url = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    const r1 = await detector.detectChanges(url, { forceFresh: true });
    const callsAfterFirst = lark.getNodeCalls;

    // Second detect immediately after — must NOT re-traverse. This is the
    // behavior that prevents the user's double-click from blowing past the
    // lark-cli QPS budget ("第二次检测失败" root cause).
    const r2 = await detector.detectChanges(url, { forceFresh: true });
    expect(r2).toBe(r1);
    expect(lark.getNodeCalls).toBe(callsAfterFirst);
  });

  it('uses a different cache slot per rootUrl (no cross-root leakage)', async () => {
    const lark = new TrackingLarkCliClient();
    const store = new MockLocalMapStore();
    const detector = new ChangeDetector(lark as any, store as any);

    const urlA = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
    const urlB = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootB';

    await detector.detectChanges(urlA);
    const callsAfterA = lark.getNodeCalls;

    // Different root: cache miss, must invoke lark-cli again.
    await detector.detectChanges(urlB);
    expect(lark.getNodeCalls).toBeGreaterThan(callsAfterA);
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 change-detection-ttl: fingerprint short-circuit TTL (diagnosis §2.2
// 根因 A fix)
//
// Pins the behavior of the TTL bound added to traverseWikiSubtree's
// fingerprint short-circuit. Without the TTL, a node whose (title,
// obj_token) fingerprint matched the local row reused the local
// obj_edit_time indefinitely, so content-only edits (title unchanged)
// were silently missed. The TTL forces a periodic wiki +node-get refresh
// even on fingerprint hits.
//
// The mock client distinguishes root traversal from per-node node-get by
// the URL suffix, and records every getNode URL so tests can assert
// exactly which calls fired.
// ---------------------------------------------------------------------------

class TtlTrackingLarkCliClient {
  getNodeUrls: string[] = [];

  async getNode(url: string): Promise<LarkCliNodeInfo> {
    this.getNodeUrls.push(url);
    if (url.endsWith('/wiki/rootA')) {
      // Root of the subtree under test.
      return {
        node_token: 'rootA',
        obj_token: 'rootObj',
        obj_type: 'docx',
        title: 'root-title',
        space_id: 'space-1',
        obj_edit_time: 1000,
        has_child: true,
        parent_node_token: undefined,
      };
    }
    // fetchNodeDetail URL pattern: https://...feishu.cn/wiki/<nodeToken>.
    // Return a "cloud advanced" edit time so a fingerprint-miss / TTL-
    // expired refresh surfaces a modified event against the seeded local
    // row (obj_edit_time=1000).
    const token = url.substring(url.lastIndexOf('/') + 1);
    return {
      node_token: token,
      obj_token: 'obj-' + token,
      obj_type: 'docx',
      title: 'child-title',
      space_id: 'space-1',
      obj_edit_time: 5000,
      has_child: false,
    };
  }

  async listWikiNodes(_opts: any): Promise<any[]> {
    // Single child whose fingerprint (title+obj_token) matches the seeded
    // local row when the test sets title='child-title'.
    return [
      {
        node_token: 'childN1',
        obj_token: 'obj-childN1',
        obj_type: 'docx',
        title: 'child-title',
        has_child: false,
        parent_node_token: 'rootA',
        space_id: 'space-1',
      },
    ];
  }
}

const TTL_ROOT_URL = 'https://qcnbafdrjx7n.feishu.cn/wiki/rootA';
const TTL_CHILD_NODE_GET_URL =
  'https://qcnbafdrjx7n.feishu.cn/wiki/childN1';

describe('ChangeDetector fingerprint short-circuit TTL (change-detection-ttl, §2.2 根因 A fix)', () => {
  it('fingerprint hit + TTL fresh → reuses cached obj_edit_time, skips node-get', async () => {
    const lark = new TtlTrackingLarkCliClient();
    const store = new MockLocalMapStore();
    // Local row matches cloud fingerprint (title+obj_token) and carries a
    // stale obj_edit_time (1000 vs cloud's real 5000). Without the TTL
    // guard this is exactly the silent-miss scenario.
    store.rows.set(
      'obj-childN1',
      makeLocal({
        objToken: 'obj-childN1',
        wikiNodeToken: 'childN1',
        title: 'child-title',
        objEditTime: 1000,
        parentNodeToken: 'rootA',
      })
    );

    const detector = new ChangeDetector(lark as any, store as any);
    // Pretend the TTL was refreshed moments ago → short-circuit should fire.
    (detector as any).lastObjEditTimeRefreshAt.set('obj-childN1', Date.now());

    const result = await detector.detectChanges(TTL_ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    // Only the root getNode call happened — no per-node node-get.
    expect(lark.getNodeUrls).toEqual([TTL_ROOT_URL]);
    // Because cloud time was reused as the stale local 1000, no modified
    // event fires for obj-childN1 (this is the cost of the optimization,
    // accepted within one TTL window).
    const modified = result.changedDocuments.filter(
      (c) => c.objToken === 'obj-childN1' && c.changeType === 'modified'
    );
    expect(modified).toHaveLength(0);
  });

  it('fingerprint hit + TTL expired → fires node-get and reports modified', async () => {
    const lark = new TtlTrackingLarkCliClient();
    const store = new MockLocalMapStore();
    store.rows.set(
      'obj-childN1',
      makeLocal({
        objToken: 'obj-childN1',
        wikiNodeToken: 'childN1',
        title: 'child-title',
        objEditTime: 1000, // local stale; cloud returns 5000
        parentNodeToken: 'rootA',
      })
    );

    const detector = new ChangeDetector(lark as any, store as any);
    // TTL expired 2h ago → fingerprint hit must NOT short-circuit.
    (detector as any).lastObjEditTimeRefreshAt.set(
      'obj-childN1',
      Date.now() - 2 * 60 * 60 * 1000
    );

    const result = await detector.detectChanges(TTL_ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    // Root + one node-get for childN1.
    expect(lark.getNodeUrls).toEqual([TTL_ROOT_URL, TTL_CHILD_NODE_GET_URL]);
    // CloudTime 5000 > localTime 1000 → modified reported. This is the
    // core regression assertion: before the TTL fix this branch never
    // fired for content-only edits.
    const modified = result.changedDocuments.filter(
      (c) => c.objToken === 'obj-childN1' && c.changeType === 'modified'
    );
    expect(modified).toHaveLength(1);
  });

  it('fingerprint miss (title changed) → fires node-get regardless of TTL freshness', async () => {
    const lark = new TtlTrackingLarkCliClient();
    const store = new MockLocalMapStore();
    // Local title differs from cloud's 'child-title' → fingerprint miss.
    store.rows.set(
      'obj-childN1',
      makeLocal({
        objToken: 'obj-childN1',
        wikiNodeToken: 'childN1',
        title: 'OLD-title',
        objEditTime: 1000,
        parentNodeToken: 'rootA',
      })
    );

    const detector = new ChangeDetector(lark as any, store as any);
    // Even with a fresh TTL, fingerprint miss must trigger node-get.
    (detector as any).lastObjEditTimeRefreshAt.set('obj-childN1', Date.now());

    await detector.detectChanges(TTL_ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    expect(lark.getNodeUrls).toEqual([TTL_ROOT_URL, TTL_CHILD_NODE_GET_URL]);
  });

  it('process-restart semantics: empty tracker → first detect fires node-get (bounded burst)', async () => {
    const lark = new TtlTrackingLarkCliClient();
    const store = new MockLocalMapStore();
    store.rows.set(
      'obj-childN1',
      makeLocal({
        objToken: 'obj-childN1',
        wikiNodeToken: 'childN1',
        title: 'child-title',
        objEditTime: 1000,
        parentNodeToken: 'rootA',
      })
    );

    const detector = new ChangeDetector(lark as any, store as any);
    // Do NOT pre-seed lastObjEditTimeRefreshAt — simulates a fresh boot.

    await detector.detectChanges(TTL_ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    // Empty tracker ⇒ lastRefresh=0 ⇒ ttlExpired=true ⇒ node-get fires.
    // This pins the documented "first detect after restart is a full
    // refresh" behavior (acceptable QPS burst — see OBJ_EDIT_TIME_REFRESH_TTL_MS
    // header comment for the rationale).
    expect(lark.getNodeUrls).toEqual([TTL_ROOT_URL, TTL_CHILD_NODE_GET_URL]);
  });

  it('refresh attempt is recorded even when node-get fails, preventing retry storms', async () => {
    // A failing node-get must still stamp lastObjEditTimeRefreshAt so the
    // next poll within the same TTL window doesn't re-attempt (which would
    // multiply QPS without unblocking the failure).
    const failingLark = new (class extends TtlTrackingLarkCliClient {
      async getNode(url: string): Promise<LarkCliNodeInfo> {
        this.getNodeUrls.push(url);
        if (url.endsWith('/wiki/rootA')) {
          return {
            node_token: 'rootA',
            obj_token: 'rootObj',
            obj_type: 'docx',
            title: 'root-title',
            space_id: 'space-1',
            obj_edit_time: 1000,
            has_child: true,
            parent_node_token: undefined,
          };
        }
        // Per-node node-get always fails (e.g. permission revoked).
        throw new Error('无权限访问该节点');
      }
    })();
    const store = new MockLocalMapStore();
    store.rows.set(
      'obj-childN1',
      makeLocal({
        objToken: 'obj-childN1',
        wikiNodeToken: 'childN1',
        title: 'child-title',
        objEditTime: 1000,
        parentNodeToken: 'rootA',
      })
    );

    const detector = new ChangeDetector(failingLark as any, store as any);

    // First detect: TTL expired (empty tracker) → attempt node-get → fails.
    await detector.detectChanges(TTL_ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });
    expect(failingLark.getNodeUrls).toEqual([TTL_ROOT_URL, TTL_CHILD_NODE_GET_URL]);
    // Let the result cache expire without expiring the permission retry TTL.
    // A scheduled scan still checks the root and skips the denied child.
    failingLark.getNodeUrls = [];
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
    try {
      await detector.detectChanges(TTL_ROOT_URL);
      expect(failingLark.getNodeUrls).toEqual([TTL_ROOT_URL]);
      failingLark.getNodeUrls = [];
      await detector.detectChanges(TTL_ROOT_URL, { forceFresh: true, bypassCooldown: true });
      expect(failingLark.getNodeUrls).toEqual([TTL_ROOT_URL, TTL_CHILD_NODE_GET_URL]);
    } finally {
      clock.mockRestore();
    }
  });
});

// ============================================================================
// Media Gap Detection Integration
// ============================================================================

describe('ChangeDetector media gap detection integration', () => {
  let tmpKbRoot: string;
  const ROOT_URL = 'https://feishu.cn/wiki/rootA';

  beforeEach(() => {
    tmpKbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-media-gap-kb-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpKbRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  class MediaGapLarkClient {
    workbookInfoHandler?: (spreadsheetToken: string) => Promise<any>;
    childNodeGetHandler?: (nodeToken: string) => Partial<LarkCliNodeInfo>;
    childNodes: any[] = [];

    async getNode(url: string): Promise<LarkCliNodeInfo> {
      if (url === ROOT_URL || url.endsWith('/wiki/rootA')) {
        return {
          node_token: 'rootA',
          obj_token: 'rootObj',
          obj_type: 'docx',
          title: 'Root Doc',
          space_id: 'space-1',
          obj_edit_time: 1000,
          has_child: this.childNodes.length > 0,
        };
      }
      const token = url.substring(url.lastIndexOf('/') + 1);
      const custom = this.childNodeGetHandler ? this.childNodeGetHandler(token) : {};
      return {
        node_token: token,
        obj_token: custom.obj_token || 'tok_' + token,
        obj_type: custom.obj_type || 'docx',
        title: custom.title || 'Title ' + token,
        space_id: 'space-1',
        obj_edit_time: custom.obj_edit_time ?? 1000,
        has_child: false,
      };
    }

    async listWikiNodes(_opts: any): Promise<any[]> {
      return this.childNodes;
    }

    async getWorkbookInfo(spreadsheetToken: string): Promise<any> {
      if (this.workbookInfoHandler) {
        return this.workbookInfoHandler(spreadsheetToken);
      }
      return { data: { sheets: [] } };
    }
  }

  it('a) docx residual placeholder tags -> changedDocuments contains token with mediaGapReason and store has no write calls for it', async () => {
    const mdPath = path.join(tmpKbRoot, 'Doc1.md');
    fs.writeFileSync(
      mdPath,
      `<!--
feishu_sync:
  obj_token: "tok_docx_1"
-->
# 正文
<whiteboard token="SPb7wKhdzhscrubfoMOcRiYanrc"></whiteboard>
`,
      'utf-8',
    );

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_docx_1',
      makeLocal({
        objToken: 'tok_docx_1',
        wikiNodeToken: 'node_docx_1',
        objType: 'docx',
        title: 'Doc 1',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: 'rootA',
        watchedRootUrl: ROOT_URL,
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const recordObsSpy = vi.spyOn(store, 'recordCloudObservation');
    const mediaGapMarkSpy = vi.spyOn(store, 'markDocumentPendingModifiedForMediaGap');

    const result = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    const gapDoc = result.changedDocuments.find((d) => d.objToken === 'tok_docx_1');
    expect(gapDoc).toBeDefined();
    expect(gapDoc?.changeType).toBe('modified');
    expect(gapDoc?.mediaGapReason).toBe('local_placeholder_tags');
    expect(result.changed).toBe(true);

    // Assert that store.recordCloudObservation was NEVER called for the media gap doc
    const gapDocObservationCalls = recordObsSpy.mock.calls.filter(
      (args) => args[0]?.objToken === 'tok_docx_1',
    );
    expect(gapDocObservationCalls).toHaveLength(0);

    // 2026-09 stored-diff 断链修复：media-gap 项必须落库 pending_modified，
    // 否则变更列表（getStoredDiff 从 SQLite 状态重建）看不到它。
    expect(mediaGapMarkSpy).toHaveBeenCalledWith('tok_docx_1', 'local_placeholder_tags');
  });

  it('a2) routine poll after the media-gap mark keeps pending_modified and the mediaGapReason identity', async () => {
    const mdPath = path.join(tmpKbRoot, 'Doc1.md');
    fs.writeFileSync(
      mdPath,
      `<!--
feishu_sync:
  obj_token: "tok_docx_1"
-->
# 正文
<whiteboard token="SPb7wKhdzhscrubfoMOcRiYanrc"></whiteboard>
`,
      'utf-8',
    );

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_docx_1',
      makeLocal({
        objToken: 'tok_docx_1',
        wikiNodeToken: 'node_docx_1',
        objType: 'docx',
        title: 'Doc 1',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: 'rootA',
        watchedRootUrl: ROOT_URL,
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    // The doc node IS part of the cloud traversal (with a baseline-equal edit
    // time): this is what a routine poll observes after the media-gap mark.
    lark.childNodes = [
      {
        node_token: 'node_docx_1',
        obj_token: 'tok_docx_1',
        obj_type: 'docx',
        title: 'Doc 1',
        has_child: false,
        parent_node_token: 'rootA',
        space_id: 'space-1',
      },
    ];
    lark.childNodeGetHandler = () => ({
      obj_token: 'tok_docx_1',
      obj_edit_time: 1000,
    });

    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const first = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });
    const firstGap = first.changedDocuments.find((d) => d.objToken === 'tok_docx_1');
    expect(firstGap?.changeType).toBe('modified');
    expect(firstGap?.mediaGapReason).toBe('local_placeholder_tags');

    // Second detect = routine poll refresh: Pass 1 records the baseline-equal
    // observation. pending_reason 持久标记保证行不被洗回 synced，且
    // toChangedDocument 投影的分组身份不退化为普通 modified。
    const second = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });
    const occurrences = second.changedDocuments.filter((d) => d.objToken === 'tok_docx_1');
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]?.changeType).toBe('modified');
    expect(occurrences[0]?.mediaGapReason).toBe('local_placeholder_tags');
    expect(store.rows.get('tok_docx_1')).toMatchObject({
      syncState: 'pending_modified',
      pendingReason: 'local_placeholder_tags',
    });
  });

  it('b) sheet cloud 2 images vs local 0 images -> pending changedDocument with sheet_cloud_images_missing', async () => {
    const sheetDir = path.join(tmpKbRoot, 'Sheet1');
    fs.mkdirSync(sheetDir, { recursive: true });
    const mdPath = path.join(sheetDir, 'Sheet1.md');
    fs.writeFileSync(
      mdPath,
      `<!--
feishu_sync:
  obj_token: "tok_sheet_1"
-->
# 表格无图
`,
      'utf-8',
    );

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_sheet_1',
      makeLocal({
        objToken: 'tok_sheet_1',
        wikiNodeToken: 'node_sheet_1',
        objType: 'sheet',
        title: 'Sheet 1',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: 'rootA',
        watchedRootUrl: ROOT_URL,
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    lark.workbookInfoHandler = async () => ({
      data: {
        sheets: [
          { sheet_id: 'sub1', float_image_count: 2 },
        ],
      },
    });

    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const result = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
      mediaGapScope: 'full',
    });

    const sheetDoc = result.changedDocuments.find((d) => d.objToken === 'tok_sheet_1');
    expect(sheetDoc).toBeDefined();
    expect(sheetDoc?.changeType).toBe('modified');
    expect(sheetDoc?.mediaGapReason).toBe('sheet_cloud_images_missing');
    expect(result.changed).toBe(true);
  });

  it('b2) default local-only scope skips sheet cloud checks (polling-safe: zero workbook-info calls)', async () => {
    const sheetDir = path.join(tmpKbRoot, 'Sheet1b');
    fs.mkdirSync(sheetDir, { recursive: true });
    const mdPath = path.join(sheetDir, 'Sheet1b.md');
    fs.writeFileSync(
      mdPath,
      `<!--
feishu_sync:
  obj_token: "tok_sheet_1b"
-->
# 表格无图
`,
      'utf-8',
    );

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_sheet_1b',
      makeLocal({
        objToken: 'tok_sheet_1b',
        wikiNodeToken: 'node_sheet_1b',
        objType: 'sheet',
        title: 'Sheet 1b',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: 'rootA',
        watchedRootUrl: ROOT_URL,
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    let workbookCalls = 0;
    const lark = new MediaGapLarkClient();
    lark.workbookInfoHandler = async () => {
      workbookCalls += 1;
      return { data: { sheets: [{ float_image_count: 5 }] } };
    };

    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const result = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
      // 不传 mediaGapScope：默认 local-only
    });

    expect(workbookCalls).toBe(0);
    const sheetDoc = result.changedDocuments.find((d) => d.objToken === 'tok_sheet_1b');
    expect(sheetDoc).toBeUndefined();
  });

  it('c) tokens already in changedDocuments from cloud traversal are not duplicated', async () => {
    const mdPath = path.join(tmpKbRoot, 'ModDoc.md');
    fs.writeFileSync(
      mdPath,
      `<!--
feishu_sync:
  obj_token: "tok_mod_1"
-->
# 已在云端修改
<whiteboard token="wb_raw"></whiteboard>
`,
      'utf-8',
    );

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_mod_1',
      makeLocal({
        objToken: 'tok_mod_1',
        wikiNodeToken: 'node_mod_1',
        objType: 'docx',
        title: 'Mod Doc',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: 'rootA',
        watchedRootUrl: ROOT_URL,
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    // Cloud traversal returns node_mod_1 with advanced edit time (2000 > 1000)
    lark.childNodes = [
      {
        node_token: 'node_mod_1',
        obj_token: 'tok_mod_1',
        obj_type: 'docx',
        title: 'Mod Doc Cloud',
        has_child: false,
        parent_node_token: 'rootA',
        space_id: 'space-1',
      },
    ];
    lark.childNodeGetHandler = () => ({
      obj_token: 'tok_mod_1',
      obj_edit_time: 2000,
    });

    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const result = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    const occurrences = result.changedDocuments.filter((d) => d.objToken === 'tok_mod_1');
    expect(occurrences).toHaveLength(1);
  });

  it('d) media gap pass throw does not abort the main detection result', async () => {
    const mdPath = path.join(tmpKbRoot, 'ErrDoc.md');
    fs.writeFileSync(mdPath, '# 正常文档\n', 'utf-8');

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_err',
      makeLocal({
        objToken: 'tok_err',
        wikiNodeToken: 'node_err',
        objType: 'sheet',
        title: 'Sheet Error',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: 'rootA',
        watchedRootUrl: ROOT_URL,
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    lark.workbookInfoHandler = async () => {
      throw new Error('Upstream catastrophic failure');
    };

    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Must not throw
    const result = await detector.detectChanges(ROOT_URL, {
      forceFresh: true,
      bypassCooldown: true,
    });

    expect(result).toBeDefined();
    expect(result.traversalComplete).toBe(true);
    warnSpy.mockRestore();
  });

  it('e) detects sheet media gaps in custom folder archives via detectCustomFolderChanges', async () => {
    const sheetDir = path.join(tmpKbRoot, '_custom', '表格归档');
    fs.mkdirSync(sheetDir, { recursive: true });
    const mdPath = path.join(sheetDir, 'CustomSheet.md');
    fs.writeFileSync(mdPath, '# 自定义表格\n', 'utf-8');

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_custom_sheet',
      makeLocal({
        objToken: 'tok_custom_sheet',
        wikiNodeToken: 'node_custom_sheet',
        objType: 'sheet',
        title: 'Custom Sheet',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: null,
        watchedRootUrl: null,
        customFolderId: 'folder_123',
        originalLink: 'https://feishu.cn/wiki/node_custom_sheet',
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    lark.workbookInfoHandler = async () => ({
      data: {
        sheets: [{ sheet_id: 'sub', float_image_count: 3 }],
      },
    });

    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    const customResult = await detector.detectCustomFolderChanges({ mediaGapScope: 'full' });
    expect(customResult.changedDocuments.some((d) => d.objToken === 'tok_custom_sheet')).toBe(true);
    const customDoc = customResult.changedDocuments.find((d) => d.objToken === 'tok_custom_sheet');
    expect(customDoc?.mediaGapReason).toBe('sheet_cloud_images_missing');
  });

  it('e2) custom-folder docx placeholder tags are scanned too (零散 docx 覆盖修复)', async () => {
    const docxDir = path.join(tmpKbRoot, '_custom', '零散设计文档');
    fs.mkdirSync(docxDir, { recursive: true });
    const mdPath = path.join(docxDir, 'CustomDocx.md');
    fs.writeFileSync(
      mdPath,
      `<!--
feishu_sync:
  obj_token: "tok_custom_docx"
-->
# 零散文档
<synced-source><whiteboard token="WbCustomGap0000000000000X"></whiteboard></synced-source>
`,
      'utf-8',
    );

    const store = new MockLocalMapStore();
    store.rows.set(
      'tok_custom_docx',
      makeLocal({
        objToken: 'tok_custom_docx',
        wikiNodeToken: 'node_custom_docx',
        objType: 'docx',
        title: 'Custom Docx',
        localMdPath: mdPath,
        status: 'synced',
        syncState: 'synced',
        watchedRootId: null,
        watchedRootUrl: null,
        customFolderId: 'folder_456',
        originalLink: 'https://feishu.cn/wiki/node_custom_docx',
        syncedObjEditTime: 1000,
        observedObjEditTime: 1000,
      }),
    );

    const lark = new MediaGapLarkClient();
    const detector = new ChangeDetector(lark as any, store as any, {
      knowledgeBaseRoot: tmpKbRoot,
    });

    // local-only 也必须覆盖 custom docx：零散文档的占位标签扫描零 API 成本。
    const customResult = await detector.detectCustomFolderChanges({ mediaGapScope: 'local-only' });
    const gapDoc = customResult.changedDocuments.find((d) => d.objToken === 'tok_custom_docx');
    expect(gapDoc).toBeDefined();
    expect(gapDoc?.mediaGapReason).toBe('local_placeholder_tags');
    expect(store.mediaGapMarkCalls).toContain('tok_custom_docx');
  });
});

// ---------------------------------------------------------------------------
// dashboard-root-missing self-heal (2026-11): fast 检测对已配置根的行用当前
// canonical rootUrl 覆盖旧 URL 变体（此前 `record.watchedRootUrl ?? rootUrl`
// 优先保留旧值，一次检测无法收敛历史漂移）；id 不同的行保留原值，防止跨根
// 误接管。
// ---------------------------------------------------------------------------
describe('ChangeDetector fast-check canonical rootUrl self-heal (dashboard-root-missing 2026-11)', () => {
  it('overwrites legacy URL variants on rows owned by the traversed root, without adopting foreign-id rows', async () => {
    const store = new MockLocalMapStore();
    const rootUrl = 'https://example.feishu.cn/wiki/rootA';
    const variantUrl = `${rootUrl}?from=from_copylink`;
    store.rows.set('root-doc', makeLocal({
      objToken: 'root-doc', wikiNodeToken: 'rootA', parentNodeToken: null,
      watchedRootId: 'rootA', watchedRootUrl: variantUrl, hasChild: true,
    }));
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A', wikiNodeToken: 'node-A', parentNodeToken: 'rootA',
      watchedRootId: 'rootA', watchedRootUrl: variantUrl,
    }));
    // id 不同（rootB）但 URL 恰等于本次 canonical：可被 URL 匹配进 tracked，
    // 但云端真实挂在 rootB 子树下（不进入本根 BFS）；仅凭 URL 匹配不得改写
    // 归属 id（拓扑观测的真实接管是另一套机制，不在本例）。
    store.rows.set('foreign-doc', makeLocal({
      objToken: 'foreign-doc', wikiNodeToken: 'node-B', parentNodeToken: 'rootB',
      watchedRootId: 'rootB', watchedRootUrl: rootUrl,
    }));
    const getNode = vi.fn(async () => { throw new Error('known nodes need no detail lookup'); });
    const lark = {
      getNode,
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        return {
          metas: requests.map((r) => ({ ...r, latestModifyTime: 1000, title: 't-' + r.docToken })),
          failed: [],
        };
      },
      async listWikiNodes(opts: { parentNodeToken: string }) {
        return [...store.rows.values()]
          .filter((row) => row.wikiNodeToken !== 'rootA')
          .map((row) => makeCloud({
            obj_token: row.objToken, node_token: row.wikiNodeToken!,
            parent_node_token: row.parentNodeToken ?? undefined, has_child: false,
          }))
          .filter((node) => node.parent_node_token === opts.parentNodeToken);
      },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    const result = await detector.detectChanges(rootUrl, {
      mode: 'fast', forceFresh: true, bypassCooldown: true,
    });

    expect(result.changedDocuments).toEqual([]);
    // 本根（id === rootToken）行：旧 query 变体被 canonical 覆盖（一次检测自愈）
    expect(store.rows.get('root-doc')).toMatchObject({ watchedRootId: 'rootA', watchedRootUrl: rootUrl });
    expect(store.rows.get('doc-A')).toMatchObject({ watchedRootId: 'rootA', watchedRootUrl: rootUrl });
    // 跨根行：id/URL 保持原值，不被本次遍历接管
    expect(store.rows.get('foreign-doc')).toMatchObject({ watchedRootId: 'rootB', watchedRootUrl: rootUrl });
  });
});

// ---------------------------------------------------------------------------
// Review F02 (2026-11)：raw token 快速检测不得把本根行已有的 canonical URL
// 改写成裸 token——那会让移除配置根时的级联清理（purgeWatchedRootData 按
// canonical URL 比较）删不到任何行，文档残留。真实 SQLite + 真实 detector，
// 飞书响应为人工 fixture（参照 agent-outputs/review-two-fixes-raw-token.mjs
// 取证手法），临时目录运行后清理。
// ---------------------------------------------------------------------------
describe('ChangeDetector raw-token fast check must not corrupt canonical URLs (review F02)', () => {
  it('keeps the healthy canonical watched_root_url and lets root-removal cascade purge the rows', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-sync-f02-'));
    try {
      const store = new LocalMapStore(path.join(directory, 'fixture.db'));
      store.initialize();
      const token = 'FixtureRoot123456789012345';
      const canonical = `https://example.feishu.cn/wiki/${token}`;
      store.recordCloudObservation({
        wikiNodeToken: token, objToken: 'fixture-doc', objType: 'docx', title: 'Fixture leaf root',
        spaceId: 'fixture-space', parentNodeToken: null, watchedRootId: token, watchedRootUrl: canonical,
        observedObjEditTime: 1000, hasChild: false, observationStatus: 'available',
        lastSeenAt: new Date().toISOString(),
      });
      const upstream = {
        async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
          return { metas: requests.map((r) => ({ ...r, latestModifyTime: 1000, title: 'Fixture leaf root' })), failed: [] };
        },
        async listWikiNodes() { return []; },
        async getNode() { throw new Error('fixture forbids unexpected lookup'); },
      };
      const detector = new ChangeDetector(upstream as any, store);

      // 裸 token 是受支持的 detect 输入（入口 canonicalize 返回 null 原样透传）
      await detector.detectChanges(token, { mode: 'fast', forceFresh: true, bypassCooldown: true });

      // 修复点：raw token 不得覆盖本根行已有的 canonical URL
      expect(store.getDocumentByObjToken('fixture-doc')!.watchedRootUrl).toBe(canonical);

      // 连带契约：移除配置根的级联清理按 canonical URL 比较，应能删净本根行
      const purged = store.purgeWatchedRootData(canonical, token);
      expect(purged.documents).toBe(1);
      expect(store.getAllDocuments()).toHaveLength(0);
      store.close();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('mock 层复核：raw token 输入下本根行保留原值，URL 形输入下自愈不回退', async () => {
    const store = new MockLocalMapStore();
    const token = 'RawRoot12345678901234567';
    const canonical = `https://example.feishu.cn/wiki/${token}`;
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A', wikiNodeToken: 'node-A', parentNodeToken: token,
      watchedRootId: token, watchedRootUrl: canonical,
    }));
    const lark = {
      async getNode() { throw new Error('not used'); },
      async getDocumentMetas(requests: Array<{ docToken: string; docType: string }>) {
        return { metas: requests.map((r) => ({ ...r, latestModifyTime: 1000, title: 't-' + r.docToken })), failed: [] };
      },
      async listWikiNodes() { return []; },
    };
    const detector = new ChangeDetector(lark as any, store as any);

    // raw token：canonical 保留（旧 `?? rootUrl` 兜底行为）
    await detector.detectChanges(token, { mode: 'fast', forceFresh: true, bypassCooldown: true });
    expect(store.rows.get('doc-A')).toMatchObject({ watchedRootId: token, watchedRootUrl: canonical });

    // URL 形：变体仍被 canonical 覆盖（F02 收紧不回退自愈）
    store.rows.set('doc-A', makeLocal({
      objToken: 'doc-A', wikiNodeToken: 'node-A', parentNodeToken: token,
      watchedRootId: token, watchedRootUrl: `${canonical}?from=copy`,
    }));
    await detector.detectChanges(canonical, { mode: 'fast', forceFresh: true, bypassCooldown: true });
    expect(store.rows.get('doc-A')).toMatchObject({ watchedRootId: token, watchedRootUrl: canonical });
  });
});
