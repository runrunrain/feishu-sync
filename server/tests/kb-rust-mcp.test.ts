/** Real SDK clients, real binary, temporary published releases, loopback only. */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import ExcelJS from 'exceljs';
import { tokenDigest } from '../src/kb-lan/token-store.js';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createServer } from 'node:http';
import { createDesktopMcpPresence, KB_MCP_INSTANCE_HEADER } from '../src/kb/local-mcp-policy.js';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeRawCatalog } from '../src/kb/raw-mcp-catalog.js';
import type { DocumentRecord } from '../src/types/index.js';
import { LocalMcpService } from '../src/kb/local-mcp-service.js';
import { createKbDispatcher } from '../src/mcp/kb-mcp-tools.js';
import { KbQueryService } from '../src/kb/search/kb-query-service.js';
import { RawQueryService } from '../src/kb/raw-query-service.js';
import { writeKnowledgeRelease } from './helpers/kb-knowledge-fixture.js';
import { writeSearchRelease } from './helpers/kb-search-fixture.js';

const binary =
  process.env.TEST_MCP_BINARY ??
  path.resolve(
    '../native/kb-mcp/target/release/feishu-kb-mcp' + (process.platform === 'win32' ? '.exe' : ''),
  );
const clients: Client[] = [];
let home: string, root: string;
let service: LocalMcpService | undefined;
function publish(id: string) {
  writeSearchRelease(root, id, [
    { path: '战斗/结算.md', body: '# 结算\n暴击 ＡＢ\n倍率\n暴击' },
    { path: 'other.md', body: '其他' },
  ]);
}
function client() {
  const c = new Client({ name: 'fixture', version: '1' });
  clients.push(c);
  return c;
}
async function freePort() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as net.AddressInfo).port;
  socket.close();
  await once(socket, 'close');
  return port;
}
async function local() {
  service = new LocalMcpService(home, () => root, await freePort());
  service.start(() => {});
  await vi.waitFor(() => expect(service!.info().available).toBe(true), { timeout: 12000 });
  return service.info();
}

describe.runIf(process.env.KB_MCP_TEST === '1')('native MCP', () => {
  beforeAll(async () => {
    const { bundleToolWorker, bundleGateway, bundleWslBridge } = await import('../scripts/lib/mcp-bundle.mjs');
    await Promise.all([bundleToolWorker(), bundleGateway(), bundleWslBridge()]);
  });
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rust mcp ')));
    vi.stubEnv('FEISHU_SYNC_HOME', home);
    vi.stubEnv('FEISHU_KB_MCP_BIN', binary);
    root = path.join(home, '标准库');
    publish('r1');
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ standardKb: { outputRoot: root } }));
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: false }));
    await service?.close(false);
    service = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each(['keep-alive', 'close'])(
    'requires a matching live desktop with Connection: %s',
    async (connection) => {
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: false }));
      const presence = createDesktopMcpPresence(home);
      let match = true,
        probes = 0;
      const desktop = createServer((req, res) => {
        const value = req.headers[KB_MCP_INSTANCE_HEADER.toLowerCase()];
        if (
          req.method === 'HEAD' &&
          req.url === '/api/health' &&
          typeof value === 'string' &&
          presence.matches(value)
        ) {
          probes++;
          res.setHeader('Connection', connection);
          res.setHeader(KB_MCP_INSTANCE_HEADER, match ? value : 'different-instance');
        }
        res.end();
      }).listen(0, '127.0.0.1');
      await once(desktop, 'listening');
      try {
        presence.publish((desktop.address() as net.AddressInfo).port);
        const c = client();
        await c.connect(
          new StdioClientTransport({
            command: binary,
            args: ['--data-root', home, '--kb-root', root],
            env: {
              PATH: '',
              FEISHU_SYNC_HOME: home,
              ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            },
          }),
        );
        await vi.waitFor(() => expect(probes).toBeGreaterThan(1), { timeout: 5000 });
        expect((await c.listTools()).tools.length).toBe(4);
        const closed = vi.fn();
        c.onclose = closed;
        match = false;
        await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 4000 });
      } finally {
        presence.clear();
        desktop.close();
        desktop.closeAllConnections();
      }
    },
    15000,
  );

  it('records managed root changes and restarts the native listener', async () => {
    const info = await local();
    root = path.join(home, 'replacement');
    publish('r2');
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ standardKb: { outputRoot: root } }));
    await vi.waitFor(() => {
      const log = fs.readFileSync(path.join(home, 'diagnostics', 'local-mcp.jsonl'), 'utf8');
      expect(JSON.parse(log.trim())).toMatchObject({ native: true, code: 40, reason: 'root_changed' });
    }, { timeout: 5000 });
    await vi.waitFor(async () => {
      expect((await fetch(info.url, { method: 'HEAD' })).status).toBe(204);
    }, { timeout: 6000 });
  }, 20000);

  it('portable stdio reads only verified published Markdown and observes revocation', async () => {
    const c = client();
    const transport = new StdioClientTransport({
      command: binary,
      args: ['--data-root', home, '--kb-root', root],
      env: { PATH: '', FEISHU_SYNC_HOME: home },
    });
    await c.connect(transport);
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual([
      'published_list',
      'published_search',
      'published_grep',
      'published_read',
    ]);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await c.callTool({ name, arguments: args })).structuredContent;
    expect(await call('published_list')).toMatchObject({ releaseId: 'r1', total: 2 });
    expect(await call('published_search', { query: 'ab 暴击' })).toMatchObject({ total: 1 });
    expect(await call('published_grep', { pattern: '暴击', limit: 1 })).toMatchObject({
      total: 2,
      nextOffset: 1,
      results: [{ line: 2 }],
    });
    expect(await call('published_read', { path: '战斗/结算.md', offset: 2, limit: 1 })).toMatchObject({
      results: [{ line: 3, text: '倍率' }],
    });
    expect(await call('published_read', { path: '../config.json' })).toBeUndefined();
    fs.writeFileSync(path.join(root, 'releases/r1/docs/other.md'), 'tampered');
    expect(await call('published_list')).toMatchObject({ total: 1, skipped: 1, complete: false });
    publish('r2');
    expect(await call('published_list', { releaseId: 'r1' })).toBeUndefined();
    expect(await call('published_list')).toMatchObject({ releaseId: 'r2' });
    const closed = vi.fn();
    c.onclose = closed;
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: false }));
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 4000 });
  }, 15000);

  it('authenticates HTTP and preserves the 20-tool contract and per-session release notices', async () => {
    const { url, headers } = await local();
    expect((await fetch(url, { method: 'HEAD' })).headers.get('x-feishu-kb-engine')).toBe('rust');
    expect((await fetch(url, { method: 'POST' })).status).toBe(401);
    expect(
      (await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://example.org' } })).status,
    ).toBe(403);
    expect(
      (await fetch(url, { method: 'POST', headers: { ...headers, 'X-Cli-Token': 'foreign' } })).status,
    ).toBe(401);
    expect(
      (await fetch(url, { method: 'POST', headers: { ...headers, 'Mcp-Session-Id': 'expired' } })).status,
    ).toBe(404);
    const raw = path.join(home, 'raw');
    fs.mkdirSync(raw);
    fs.writeFileSync(path.join(raw, '规则.md'), '原始资料');
    fs.writeFileSync(path.join(raw, '未纳管.md'), '原始资料');
    writeRawCatalog(
      path.join(home, 'mcp/raw-catalog.json'),
      raw,
      [
        {
          objToken: 'fixture',
          title: '规则',
          localRelPath: '规则.md',
          objType: 'docx',
          status: 'synced',
        } as DocumentRecord,
      ],
      () => [],
    );
    const connect = async () => {
      const c = client();
      await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
      return c;
    };
    const c = await connect();
    expect((await c.listTools()).tools).toHaveLength(20);
    expect(
      (await c.callTool({ name: 'raw_search', arguments: { query: '原始资料' } })).structuredContent,
    ).toMatchObject({
      sourceKind: 'raw',
      total: 1,
      results: [{ objToken: 'fixture' }],
    });
    const search = async (c: Client) =>
      (await c.callTool({ name: 'search_knowledge', arguments: { query: '暴击' } })).structuredContent;
    expect(await search(c)).toMatchObject({ releaseId: 'r1', total: 1 });
    expect(
      (await c.callTool({ name: 'grep_knowledge', arguments: { pattern: '暴击' } })).structuredContent,
    ).toMatchObject({ totalMatches: 2 });
    publish('r2');
    expect(await search(c)).toMatchObject({ releaseId: 'r2', notice: expect.stringContaining('r1') });
    expect(await search(await connect())).not.toHaveProperty('notice');
    expect((await c.callTool({ name: 'unknown', arguments: {} })).isError).toBe(true);
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ standardKb: { outputRoot: path.join(home, 'different') } }),
    );
    await vi.waitFor(async () => expect(fetch(url, { method: 'HEAD' })).rejects.toThrow(), { timeout: 4000 });
  }, 20000);

  it('executes every advertised desktop tool through HTTP with dispatcher-equivalent results', async () => {
    const doc = { path: '战斗/结算.md', docId: 'kd_combat' };
    writeKnowledgeRelease(root, 'objects', [{ ...doc, body: '# 战斗\n## 暴击\n暴击按倍率结算。' }], {
      schemaVersion: 1,
      releaseId: 'objects',
      documents: [doc],
      objects: [
        {
          objectId: 'ko_critical',
          title: '暴击',
          type: 'rule',
          aliases: [],
          domainIds: [],
          familyKey: 'critical',
          variantKey: 'default',
          scopeKey: 'combat',
          scopeText: '战斗',
          canonical: { ...doc, anchor: 'ko_critical', bodyRange: { startLine: 2, endLine: 3 } },
          revision: 1,
          locationRevision: 0,
          payloadHash: 'sha256:fixture',
          reviewSubjectHash: 'sha256:fixture',
          businessStatus: 'approved',
          reviewStatus: 'passed',
          claims: [],
        },
      ],
      presentations: [],
      relations: [],
      evidence: [],
      migrations: [],
      coverage: [],
    });
    const raw = path.join(home, 'raw');
    const catalog = path.join(home, 'mcp/raw-catalog.json');
    fs.mkdirSync(raw);
    fs.mkdirSync(path.dirname(catalog));
    const ref = { objToken: 'raw_combat' };
    const file = '战斗.md';
    const src = '倍率.png';
    fs.writeFileSync(path.join(raw, file), '  source_workbook: "战斗.xlsx"\n暴击倍率\n![暴击](倍率.png)');
    fs.writeFileSync(
      path.join(raw, src),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1wAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    const book = new ExcelJS.Workbook();
    book.addWorksheet('配置').addRow(['暴击', 123]);
    await book.xlsx.writeFile(path.join(raw, '战斗.xlsx'));
    fs.writeFileSync(
      catalog,
      JSON.stringify({
        root: raw,
        updatedAt: 'fixture',
        entries: [{ ...ref, title: '战斗', relPath: file, attachments: [], references: { in: [], out: [] } }],
      }),
    );
    const { url, headers } = await local();
    expect((await fetch(url, { method: 'HEAD' })).headers.get('x-feishu-kb-engine')).toBe('rust');
    const c = client();
    await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    const query = { query: '暴击' };
    const object = { objectId: 'ko_critical' };
    const inputs: Record<string, Record<string, unknown>> = {
      search_knowledge: query,
      grep_knowledge: { pattern: '暴击' },
      list_knowledge: {},
      get_release_info: {},
      get_outline: { path: doc.path },
      get_knowledge: { path: doc.path },
      get_knowledge_bundle: { paths: [doc.path] },
      get_object: object,
      compare_knowledge: object,
      search_all_knowledge: query,
      raw_list: {},
      raw_search: query,
      raw_read: ref,
      raw_links: ref,
      raw_list_sheets: ref,
      raw_read_sheet: { ...ref, sheet: '配置' },
      raw_search_sheet: { ...ref, ...query },
      raw_list_images: ref,
      raw_search_images: query,
      raw_read_image: { ...ref, src },
    };
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names.slice().sort()).toEqual(Object.keys(inputs).sort());
    const reference = createKbDispatcher(
      new KbQueryService(root, { prewarm: false }),
      new RawQueryService(catalog),
    );
    // Fan out on a single session to catch response mixups between the two engines.
    const results = await Promise.all(names.map((name) => c.callTool({ name, arguments: inputs[name] })));
    for (const [i, name] of names.entries()) {
      const expected = await reference.call(
        { method: 'tools/call', params: { name, arguments: inputs[name] } },
        {},
        'fixture',
      );
      const result = results[i];
      expect(result.isError, name).not.toBe(true);
      if (!('structuredContent' in expected)) throw new Error('No reference result for ' + name);
      // Object freshness is evaluated independently in the two processes.
      const page = JSON.parse(JSON.stringify(expected.structuredContent), (key, value) =>
        key === 'evaluatedAt' ? expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) : value,
      );
      expect(result.structuredContent, name).toEqual(page);
      if (name === 'raw_read_image') expect(result.content, name).toContainEqual(expected.content[1]);
    }
  }, 20000);

  it('bounds request size and blocks repeated authorization failures', async () => {
    const { url, headers } = await local();
    const post = (auth: Record<string, string>, body: string) =>
      fetch(url, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body });
    expect((await post(headers, ' '.repeat(65537))).status).toBe(413);
    for (let n = 0; n < 10; n++) expect((await post({}, '{}')).status).toBe(401);
    expect((await post(headers, '{}')).status).toBe(429);
  }, 15000);

  it('recovers from SIGKILL, keeps fallback through a failed probe, then restores Rust', async () => {
    const executable = path.join(home, path.basename(binary));
    fs.copyFileSync(binary, executable);
    vi.stubEnv('FEISHU_KB_MCP_BIN', executable);
    const port = await freePort();
    const managed = new LocalMcpService(home, () => root, port, {
      restartMs: [1000, 3000, 10000], cooldownMs: 3000, healthyMs: 60000, pollMs: 100,
    });
    service = managed;
    managed.start(() => {});
    const url = managed.info().url;
    const waitForEngine = async (engine: string | null) => {
      await vi.waitFor(async () => {
        expect(managed.info().available).toBe(true);
        const head = await fetch(url, { method: 'HEAD' });
        expect(head.status).toBe(204);
        expect(head.headers.get('x-feishu-kb-engine')).toBe(engine);
      }, { timeout: 8000 });
    };
    const events = () => fs.readFileSync(path.join(home, 'diagnostics', 'local-mcp.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    await waitForEngine('rust');
    const bridged = client();
    await bridged.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/mcp/kb-mcp-http-bridge.cjs')],
      env: { FEISHU_SYNC_HOME: home, FEISHU_SYNC_BRIDGE_HOME: home, FEISHU_SYNC_BRIDGE_PORT: String(port) },
    }));
    for (const ms of [1000, 3000, 10000, 0]) {
      await waitForEngine('rust');
      const owned = managed['child']!;
      const stopped = once(owned, 'exit');
      expect(owned.kill('SIGKILL')).toBe(true);
      await stopped;
      // Issue the request while the port is down. Do not recreate the SDK client.
      expect((await bridged.listTools()).tools).toHaveLength(20);
      expect(events().at(-1)).toMatchObject({ pid: owned.pid, native: true, wait: ms });
    }
    await waitForEngine(null);
    const fallback = managed['child'];
    fs.renameSync(executable, executable + '.offline');
    await vi.waitFor(() => expect(events().some(e => e.reason === 'probe_failed')).toBe(true), { timeout: 5000 });
    expect(managed['child']).toBe(fallback);
    await waitForEngine(null);
    fs.renameSync(executable + '.offline', executable);
    await waitForEngine('rust');
    expect(events().some(e => e.reason === 'probe_passed')).toBe(true);
    expect((await bridged.listTools()).tools).toHaveLength(20);
    const c = client();
    await c.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: managed.info().headers },
    }));
    expect((await c.listTools()).tools).toHaveLength(20);
  }, 60000);

  it('falls back to the old gateway if a native executable fails to start', async () => {
    const invalid = path.join(home, 'bad.exe');
    fs.writeFileSync(invalid, 'invalid');
    vi.stubEnv('FEISHU_KB_MCP_BIN', process.env.TEST_INCOMPATIBLE_BINARY ?? invalid);
    const { url, headers } = await local();
    expect((await fetch(url, { method: 'HEAD' })).headers.has('x-feishu-kb-engine')).toBe(false);
    const c = client();
    await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    expect((await c.listTools()).tools).toHaveLength(20);
  }, 20000);
  it.each([true, false])(
    'supports HTTP with and without a lazy JS runtime (runtime=%s)',
    async (runtime) => {
      const port = await freePort();
      const url = new URL(`http://127.0.0.1:${port}/mcp`);
      const token = 'fskb_' + randomBytes(32).toString('base64url');
      const catalog = path.join(home, 'mcp/raw-catalog.json');
      const raw = path.join(home, 'raw');
      fs.mkdirSync(raw);
      fs.mkdirSync(path.dirname(catalog));
      fs.writeFileSync(path.join(raw, '表格.md'), '  source_workbook: "表格.xlsx"\n命中内容');
      fs.writeFileSync(
        catalog,
        JSON.stringify({
          root: raw,
          updatedAt: 'fixture',
          entries: [{ title: '表格', objToken: 'sheet', relPath: '表格.md', attachments: [] }],
        }),
      );
      const workbook = new ExcelJS.Workbook(),
        sheet = workbook.addWorksheet('数据');
      sheet.getCell('A1').value = 3;
      sheet.getCell('A1').numFmt = '0.00"分"';
      await workbook.xlsx.writeFile(path.join(raw, '表格.xlsx'));
      const stamp = path.join(home, 'worker-started');
      const spy = path.join(home, 'worker.cjs');
      const entry = path.resolve('dist/mcp/kb-tool-worker.cjs');
      fs.writeFileSync(
        spy,
        `const fs = require('node:fs'), stamp = ${JSON.stringify(stamp)};
         if (!fs.existsSync(stamp)) {
           fs.writeFileSync(stamp, 'waiting');
           const timer = setInterval(() => {
             if (fs.existsSync(stamp + '.exit')) process.exit(1);
           }, 20);
           setTimeout(() => process.exit(1), 8000);
         } else require(${JSON.stringify(entry)});`,
      );
      const child = spawn(
        binary,
        [
          '--http',
          '--port',
          String(port),
          '--kb-root',
          root,
          '--data-root',
          home,
          '--raw-catalog',
          catalog,
          '--index',
          ...(runtime ? ['--runtime', process.execPath, '--worker', spy] : []),
        ],
        {
          stdio: 'ignore',
          env: {
            PATH: '',
            FEISHU_SYNC_HOME: home,
            KB_LAN_TOKEN_SHA256: tokenDigest(token),
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          },
        },
      );
      const closed = once(child, 'exit');
      try {
        await vi.waitFor(
          async () => {
            expect((await fetch(url, { method: 'HEAD' })).ok).toBe(true);
          },
          { timeout: 8000 },
        );
        const c = client();
        await c.connect(
          new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { Authorization: 'Bearer ' + token } },
          }),
        );
        expect((await c.listTools()).tools).toHaveLength(runtime ? 20 : 14);
        expect(
          (await c.callTool({ name: 'raw_search', arguments: { query: '命中内容' } })).structuredContent,
        ).toMatchObject({ total: 1 });
        expect(
          (await c.callTool({ name: 'raw_list_sheets', arguments: { objToken: 'sheet' } })).structuredContent,
        ).toMatchObject({ sheets: [{ name: '数据' }] });
        if (!runtime)
          expect(
            (await c.callTool({ name: 'published_list', arguments: {} })).structuredContent,
          ).toMatchObject({ total: 2 });
        expect(fs.existsSync(stamp)).toBe(false);
        if (runtime) {
          const pending = c.callTool({ name: 'raw_read_sheet', arguments: { objToken: 'sheet', sheet: '数据' } });
          await vi.waitFor(() => expect(fs.existsSync(stamp)).toBe(true), { timeout: 3000 });
          const heads = await Promise.all(Array.from({ length: 32 }, () =>
            fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(3000) })));
          expect(heads.every(h => h.status === 204)).toBe(true);
          await c.ping();
          fs.writeFileSync(stamp + '.exit', '');
          expect((await pending).isError).toBe(true);
        }
        const result = await c.callTool({
          name: 'raw_read_sheet',
          arguments: { objToken: 'sheet', sheet: '数据' },
        });
        if (runtime) {
          expect(result.structuredContent).toMatchObject({ cells: [{ text: '3.00分' }] });
          expect(fs.existsSync(stamp)).toBe(true);
        } else {
          expect(result.isError).toBe(true);
          expect((result.content as { text: string }[])[0].text).toContain('unsupported_format');
        }
        await c.close();
      } finally {
        fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: false }));
        const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
        try {
          expect((await closed)[0]).toBe(0);
        } finally {
          clearTimeout(timer);
        }
      }
    },
    20000,
  );
});
