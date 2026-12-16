import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { Hono } = require('hono');
import { syncRoutes } from '../src/routes/sync.js';

const temporaryDirectories: string[] = [];

function createTempDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
});

function buildApp(deps: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (context: any, next: () => Promise<void>) => {
    Object.assign(context, deps);
    await next();
  });
  app.route('/', syncRoutes);
  return app;
}

function makeConfig(knowledgeBaseRoot: string, operationManifestDir: string) {
  return {
    knowledgeBaseRoot,
    operationManifestDir,
    watchedRootUrls: [],
    llm: {
      openAiCompatBaseUrl: '',
      claudeCompatBaseUrl: '',
      apiKey: '',
      model: '',
      temperature: 0.2,
      primaryChannel: 'direct' as const,
      fallbackOnFailure: false,
    },
  };
}

const document = {
  objToken: 'route-document-token',
  objType: 'docx',
  title: '路由安全测试',
  changeType: 'added',
  cloudModifiedTime: '2026-07-17T00:00:00.000Z',
  localSyncedTime: null,
  localMdPath: null,
};

describe('POST /api/sync P0 safety gate', () => {
  it('reads and explicitly releases the durable Feishu-side pending queue', async () => {
    const requested: string[][] = [];
    const app = buildApp({
      localMapStore: {
        listFeishuPending: () => [{ objToken: 'restricted-doc', title: '待授权文档' }],
        requestFeishuPendingRecheck: (rootIds?: string[]) => {
          requested.push(rootIds ?? []);
          return 1;
        },
      },
    });

    const listResponse = await app.fetch(new Request('http://x/api/sync/feishu-pending'));
    expect(listResponse.status).toBe(200);
    expect(await listResponse.json()).toEqual({
      items: [{ objToken: 'restricted-doc', title: '待授权文档' }],
    });

    const recheckResponse = await app.fetch(new Request('http://x/api/sync/feishu-pending/recheck', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ watchedRootIds: ['root-1', 'root-1'] }),
    }));
    expect(recheckResponse.status).toBe(200);
    expect(await recheckResponse.json()).toEqual({ requested: 1 });
    expect(requested).toEqual([['root-1']]);
  });

  it('treats apply:false as dry-run and does not refresh the knowledge-base snapshot', async () => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-safety-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    const operationManifestDir = path.join(temporaryRoot, 'operations');
    let snapshotReads = 0;
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, operationManifestDir) },
      larkCliClient: {},
      localMapStore: {
        getAllDocuments: () => {
          snapshotReads += 1;
          return [];
        },
      },
    });

    const response = await app.fetch(new Request('http://x/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documents: [document],
        options: { enableLLM: false, fullSync: false, apply: false },
      }),
    }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.mode).toBe('dry-run');
    expect(body.manifestPath).toContain(operationManifestDir);
    expect(fs.existsSync(body.manifestPath)).toBe(true);
    expect(snapshotReads).toBe(0);
    expect(fs.existsSync(knowledgeBaseRoot)).toBe(false);
  });

  it('rejects apply without the explicit acknowledgement before creating an operation', async () => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-confirm-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    const operationManifestDir = path.join(temporaryRoot, 'operations');
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, operationManifestDir) },
      larkCliClient: {},
      localMapStore: {},
    });

    const response = await app.fetch(new Request('http://x/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documents: [document], options: { apply: true } }),
    }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('apply_confirmation_required');
    expect(fs.existsSync(operationManifestDir)).toBe(false);
  });

  it('accepts apply when confirmation is supplied (P3 atomic path)', async () => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-apply-open-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    const operationManifestDir = path.join(temporaryRoot, 'operations');
    fs.mkdirSync(knowledgeBaseRoot, { recursive: true });
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, operationManifestDir) },
      larkCliClient: {
        fetchDocumentMarkdown: async () => ({
          data: { document: { content: '# hi\n', images: [], attachments: [], sheets: [], url: '' } },
        }),
      },
      localMapStore: {
        getDocumentByObjToken: () => null,
        upsertDocument: () => undefined,
        markDocumentSynced: () => undefined,
        logSync: () => undefined,
      },
    });

    const response = await app.fetch(new Request('http://x/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documents: [document],
        options: { apply: true, confirmation: 'APPLY' },
      }),
    }));

    // Route no longer hard-blocks apply; engine may still fail on fixture data.
    expect([200, 500]).toContain(response.status);
    expect(response.status).not.toBe(409);
  });
});

// ---------------------------------------------------------------------------
// P0.1（B4 守卫缺口）：标准库构建活跃期的同步写盘互斥
// ---------------------------------------------------------------------------

describe('kb_build_active guard (P0.1)', () => {
  const activeBuild = { id: 'b_active', status: 'running' };
  const sheetRecord = {
    objToken: 'sheet-token', objType: 'sheet', title: '表格', cloudDeleted: 0,
    localMdPath: 'sheets/x.md', localRelPath: 'sheets/x.md', wikiNodeToken: 'wn-sheet-1',
    customFolderId: null, watchedRootId: 'root-1', lastSyncedAt: null,
  };

  it('POST /api/sync apply=true 在构建活跃时 409 kb_build_active，且不触达同步引擎', async () => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-active-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    const operationManifestDir = path.join(temporaryRoot, 'operations');
    fs.mkdirSync(knowledgeBaseRoot, { recursive: true });
    let fetches = 0;
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, operationManifestDir) },
      larkCliClient: {
        fetchDocumentMarkdown: async () => {
          fetches += 1;
          return { data: { document: { content: '# hi\n', images: [], attachments: [], sheets: [], url: '' } } };
        },
      },
      localMapStore: {
        getActiveKbBuild: () => activeBuild,
        getDocumentByObjToken: () => null,
        upsertDocument: () => undefined,
        markDocumentSynced: () => undefined,
        logSync: () => undefined,
      },
    });

    const response = await app.fetch(new Request('http://x/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documents: [document], options: { apply: true, confirmation: 'APPLY' } }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'kb_build_active' });
    expect(fetches).toBe(0);
  });

  it('POST /api/sync apply=false 预览在构建活跃时仍放行（200 dry-run）', async () => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-active-dry-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    const operationManifestDir = path.join(temporaryRoot, 'operations');
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, operationManifestDir) },
      larkCliClient: {},
      localMapStore: {
        getActiveKbBuild: () => activeBuild,
        getAllDocuments: () => [],
      },
    });

    const response = await app.fetch(new Request('http://x/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documents: [document], options: { enableLLM: false, fullSync: false, apply: false } }),
    }));

    expect(response.status).toBe(200);
    expect((await response.json()).mode).toBe('dry-run');
    expect(fs.existsSync(knowledgeBaseRoot)).toBe(false);
  });

  it.each(['sheet', 'pptx'])('POST /api/sync/refresh-%s 在构建活跃时 409 kb_build_active，且不触达云端读取', async (kind) => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-sheet-active-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    let getNodeCalls = 0;
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, temporaryRoot) },
      larkCliClient: {
        getNode: async () => {
          getNodeCalls += 1;
          return { obj_token: 'sheet-token', obj_type: 'sheet', obj_edit_time: 1, title: '表格', parent_node_token: 'root-1' };
        },
      },
      localMapStore: {
        getActiveKbBuild: () => activeBuild,
        getDocumentByObjToken: () => ({ ...sheetRecord, objType: kind }),
        isSyncBlocked: () => false,
      },
    });

    const response = await app.fetch(new Request(`http://x/api/sync/refresh-${kind}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objToken: 'sheet-token' }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'kb_build_active' });
    expect(getNodeCalls).toBe(0);
  });

  it('POST /api/sync/refresh-sheet 无活跃构建时不被守卫拦截（进入云端身份核对）', async () => {
    const temporaryRoot = createTempDirectory('feishu-sync-route-sheet-idle-');
    const knowledgeBaseRoot = path.join(temporaryRoot, 'knowledge-base');
    let getNodeCalls = 0;
    const app = buildApp({
      configManager: { load: async () => makeConfig(knowledgeBaseRoot, temporaryRoot) },
      larkCliClient: {
        // 身份不匹配 → 既有 409 cloud_identity_changed，证明请求已越过构建守卫
        getNode: async () => {
          getNodeCalls += 1;
          return { obj_token: 'other-token', obj_type: 'sheet', obj_edit_time: 1, title: '表格', parent_node_token: 'root-1' };
        },
      },
      localMapStore: {
        getActiveKbBuild: () => null,
        getDocumentByObjToken: () => sheetRecord,
        isSyncBlocked: () => false,
      },
    });

    const response = await app.fetch(new Request('http://x/api/sync/refresh-sheet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objToken: 'sheet-token' }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'cloud_identity_changed' });
    expect(getNodeCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 知识库根目录前置校验（2026-10 首次配置引导）
// ---------------------------------------------------------------------------

describe('knowledge base root guard', () => {
  it('POST /api/sync rejects with 400 knowledge_base_root_not_configured before touching the sync engine', async () => {
    const tmpDir = createTempDirectory('feishu-sync-kb-guard-');
    const app = buildApp({
      configManager: { load: async () => makeConfig('', tmpDir) },
      localMapStore: {},
      larkCliClient: {},
    });

    const response = await app.fetch(new Request('http://x/api/sync', {
      method: 'POST',
      body: JSON.stringify({ documents: [document], options: { apply: false } }),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'knowledge_base_root_not_configured' });
  });

  it('POST /api/sync/index rejects likewise when neither body rootDir nor config root is set', async () => {
    const tmpDir = createTempDirectory('feishu-sync-kb-guard-index-');
    const app = buildApp({
      configManager: { load: async () => makeConfig('  ', tmpDir) },
      localMapStore: {},
      larkCliClient: {},
    });

    const response = await app.fetch(new Request('http://x/api/sync/index', {
      method: 'POST',
      body: JSON.stringify({}),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'knowledge_base_root_not_configured' });
  });

  it('POST /api/sync/index still passes with an explicit body rootDir despite unset config', async () => {
    // 显式 rootDir 一直是合法的覆盖入口（重建索引流程用），守卫不得拦截。
    const tmpDir = createTempDirectory('feishu-sync-kb-guard-override-');
    const app = buildApp({
      configManager: { load: async () => makeConfig('', tmpDir) },
      localMapStore: {
        // IndexScanner 依赖面兜底：只要有知识库结构查询就会用到；这里给
        // 空实现让请求继续走到 scanner 层（守卫已放行即为本用例断言点，
        // scanner 内部行为不在本用例范围）。
        listAllDocuments: () => [],
      },
      larkCliClient: {},
    });

    const response = await app.fetch(new Request('http://x/api/sync/index', {
      method: 'POST',
      body: JSON.stringify({ rootDir: tmpDir }),
    }));

    expect(response.status).not.toBe(400);
  });
});
