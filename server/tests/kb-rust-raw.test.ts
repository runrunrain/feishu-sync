/** Native-only SDK clients. A worker or a mismatched schema cannot hide a parity failure. */
import { createHash } from 'node:crypto';
import { writeSearchRelease } from './helpers/kb-search-fixture.js';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createKbDispatcher } from '../src/mcp/kb-mcp-tools.js';
import { RawQueryService } from '../src/kb/raw-query-service.js';
import { KbQueryService } from '../src/kb/search/kb-query-service.js';

const binary =
  process.env.TEST_MCP_BINARY ??
  path.resolve(
    '../native/kb-mcp/target/release/feishu-kb-mcp' + (process.platform === 'win32' ? '.exe' : ''),
  );
const clients: Client[] = [];
let home: string, raw: string, catalog: string, root: string;
let control: ReturnType<typeof createKbDispatcher>;
const denied = '该文档在飞书侧权限受限 API 返回 40403 no permission 请向文档所有者申请权限';

function allow(entries: object[]) {
  fs.writeFileSync(catalog, JSON.stringify({ root: raw, updatedAt: '2026-01-01', entries }));
}

const fixturePng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1wAAAAASUVORK5CYII=';
const first = {
  objToken: 'one',
  relPath: '战斗/规则.md',
  title: '规则',
  attachments: ['战斗/细节.csv'],
  references: { out: [{ target: 'two', label: '参考', count: 1 }], in: [{ source: 'three' }] },
};
const second = { objToken: 'two', relPath: '概览.md', title: '概览', attachments: [] };
const third = { objToken: 'three', relPath: '受限.md', title: '受限', attachments: [] };

async function connect(name = 'parity') {
  const client = new Client({ name, version: '1' });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      command: binary,
      args: ['--data-root', home, '--kb-root', root, '--raw-catalog', catalog, '--index'],
      env: {
        PATH: '',
        FEISHU_SYNC_HOME: home,
        KB_MCP_LOCALE: Intl.Collator().resolvedOptions().locale,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    }),
  );
  const check = async (tool: string, args: Record<string, unknown> = {}) => {
    const params = { name: tool, arguments: args };
    const [native, js] = await Promise.all([
      client.callTool(params),
      control.call({ method: 'tools/call', params }, {}, name),
    ]);
    const asJson = (response: { content: unknown; structuredContent?: unknown; isError?: boolean }) => ({
      isError: response.isError,
      data: response.structuredContent,
      media: (response.content as unknown[]).slice(1),
      text: JSON.parse((response.content as { text: string }[])[0].text),
    });
    const parsed = CallToolResultSchema.parse(native);
    expect(asJson(parsed), JSON.stringify(params)).toEqual(asJson(js));
    return parsed.structuredContent;
  };
  return { client, check };
}

describe.runIf(process.env.KB_MCP_TEST === '1')('native raw tools', () => {
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rust parity ')));
    vi.stubEnv('FEISHU_SYNC_HOME', home);
    root = path.join(home, 'standard');
    raw = path.join(home, 'raw');
    catalog = path.join(home, 'mcp/raw-catalog.json');
    fs.mkdirSync(path.join(raw, '战斗'), { recursive: true });
    fs.mkdirSync(path.dirname(catalog));
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(raw, first.relPath), '# 规则\r\n命中 暴击 +35%🚀\r\n\n倍率\n');
    fs.writeFileSync(path.join(raw, first.attachments[0]), '字段,数值\r\n倍率,1.25\r\n暴击,42');
    fs.writeFileSync(
      path.join(raw, second.relPath),
      '设计概览\n' + '中文 ABC123\n'.repeat(160) + '禁止掉落\n禁止重复',
    );
    fs.writeFileSync(path.join(raw, third.relPath), denied);
    allow([first, second, third]);
    control = createKbDispatcher(new KbQueryService(root, { prewarm: false }), new RawQueryService(catalog));
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('matches the dispatcher for phrases, ranking, hashes, CSV lines, references and placeholders', async () => {
    const { check, client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools).toHaveLength(14);
    expect(tools.slice(4).map((t) => t.name)).toEqual(
      control.tools.filter((t) => t.name.startsWith('raw_')).map((t) => t.name),
    );
    const listing = await check('raw_list', { limit: 1 });
    await check('raw_list', { offset: 1, catalogHash: listing?.catalogHash });
    await check('raw_list', { pathPrefix: '战斗/' });
    await check('raw_list', { offset: 100 });
    for (const query of [
      '规则',
      '禁止掉落重复',
      '“命中 暴击”',
      'abc123',
      '42',
      '权限',
      '规则 路径 倍率',
      '禁止 设计 不匹配',
      'foo,字段,🚀,+35%',
      '   ',
      'a',
      '。',
    ])
      await check('raw_search', { query });
    const page = await check('raw_read', { objToken: 'one', offset: 3, limit: 5 });
    await check('raw_read', { path: first.relPath, offset: 8, contentHash: page?.contentHash });
    await check('raw_read', { objToken: 'three' });
    await check('raw_links', { objToken: 'one', limit: 1 });
    await check('raw_links', { objToken: 'one', direction: 'in' });
    await check('raw_links', { objToken: 'two' });
    await check('raw_read', { objToken: 'two', path: 'fake' });
    await check('raw_read', { path: '../config.json' });
    await check('raw_search', { query: 'abc', root: 'not allowed' });
    await check('raw_search', { query: 'x'.repeat(201) });
    await check('raw_search', { query: 'foo', limit: -1 });
    await check('raw_list', { catalogHash: 'old' });
    fs.appendFileSync(path.join(raw, first.attachments[0]), '\n新字段');
    await check('raw_read', { objToken: 'one', contentHash: page?.contentHash });
    fs.unlinkSync(path.join(raw, first.attachments[0]));
    await check('raw_search', { query: '规则' });
    await check('raw_read', { objToken: 'one' });
  });

  it('reopens or rebuilds the persistent index and rechecks content and allowlist every time', async () => {
    const file = path.join(home, 'kb-search-index.bin');
    const { check, client } = await connect();
    await check('raw_search', { query: '不存在' });
    const bytes = fs.readFileSync(file);
    expect(bytes.includes(Buffer.from('中文 ABC123'))).toBe(false);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);
    await client.close();
    const warm = await connect('pi');
    await warm.check('raw_search', { query: 'abc123' });
    await warm.check('raw_read', { objToken: 'two', limit: 100 });
    expect(fs.readFileSync(file)).toEqual(bytes);
    const doc = path.join(raw, second.relPath);
    fs.writeFileSync(doc, fs.readFileSync(doc, 'utf8').replaceAll('ABC123', '新的'));
    expect(await warm.check('raw_search', { query: '新的' })).toMatchObject({ total: 1 });
    expect(await warm.check('raw_search', { query: 'abc123' })).toMatchObject({ total: 0 });
    fs.writeFileSync(file, bytes.subarray(1));
    const after = await connect();
    expect(await after.check('raw_search', { query: '新的' })).toMatchObject({ total: 1 });
    expect(fs.readFileSync(file).subarray(0, 8).toString()).toEqual('FSKBNG01');
    allow([first, third]);
    expect(await warm.check('raw_read', { objToken: 'two' })).toBeUndefined();
    expect(await after.check('raw_search', { query: '新的' })).toMatchObject({ total: 0 });
  });
  it.each([false, true])(
    'reads XLSX values, formats, hyperlinks, images and merged ranges (date1904=%s)',
    async (date1904) => {
      const { check } = await connect();
      const header = path.join(raw, second.relPath),
        file = path.join(raw, '概览.xlsx');
      fs.writeFileSync(header, '<!--\nfeishu_sync:\n  source_workbook: "概览.xlsx"\n-->\n正文');
      const wb = new ExcelJS.Workbook();
      wb.properties.date1904 = date1904;
      const s = wb.addWorksheet('数值 & 规则');
      const other = wb.addWorksheet('隐藏', { state: 'hidden' });
      s.addRow(['基础 & 规则', '数值', '公式', '链接', '日期', '比例']);
      s.getCell('A2').value = { richText: [{ text: '攻击' }, { text: '力' }] };
      s.getCell('B2').value = 42.5;
      s.getCell('B2').numFmt = '0.00';
      s.getCell('C2').value = { formula: 'B2*2', result: 85 };
      s.getCell('D2').value = { text: '引用', hyperlink: 'https://example.test/a?b=1&c=2' };
      s.getCell('E2').value = new Date('2020-03-04T00:00:00.000Z');
      s.getCell('E2').numFmt = 'yyyy-mm-dd';
      s.getCell('F2').value = 0.125;
      s.getCell('F2').numFmt = '0.00%';
      s.getCell('AA2').value = 12345.6;
      s.getCell('AA2').numFmt = '#,##0.00';
      s.getCell('B3').value = true;
      s.getCell('C3').value = { formula: 'B2-B2', result: 0 };
      s.mergeCells('A4:C5');
      s.getCell('A4').value = '合并说明';
      other.getCell('B2').value = '其他攻击';
      s.addImage(wb.addImage({ base64: fixturePng, extension: 'png' }), 'B8:D10');
      await wb.xlsx.writeFile(file);
      const ref = { objToken: 'two' };
      const sheet = { ...ref, sheet: s.name };
      const firstPage = await check('raw_list_sheets', { ...ref, limit: 1 });
      await check('raw_list_sheets', { ...ref, offset: 1, contentHash: firstPage?.contentHash });
      const images = await check('raw_list_images', ref);
      expect(images?.images).toMatchObject([{ src: 'workbook:0:0', origin: 'workbook', available: true }]);
      await check('raw_read_image', { ...ref, src: 'workbook:0:0' });
      await check('raw_read_image', { ...ref, src: 'workbook:1:0' });
      await check('raw_search_images', { query: '数值' });
      const read = await check('raw_read_sheet', sheet);
      expect(read?.cells).toContainEqual(expect.objectContaining({ address: 'E2', text: '2020-03-04' }));
      await check('raw_read_sheet', {
        ...sheet,
        startRow: 5,
        endRow: 5,
        startColumn: 2,
        endColumn: 2,
        includeMergedFollowers: true,
      });
      await check('raw_read_sheet', {
        ...sheet,
        startRow: 1,
        endRow: 5,
        includeMergedFollowers: true,
        limit: 3,
        offset: 2,
      });
      await check('raw_search_sheet', { ...ref, query: '攻击' });
      await check('raw_search_sheet', { ...sheet, query: 'b2*2' });
      await check('raw_search_sheet', { ...ref, query: '不存在' });
      await check('raw_search_sheet', { ...ref, query: ' ', sheet: s.name });
      await check('raw_read_sheet', { ...ref, sheet: '不存在' });
      await check('raw_read_sheet', { ...sheet, startRow: 4, endRow: 3 });
      await check('raw_read_sheet', { ...sheet, endColumn: 1024, endRow: 50000 });
      await check('raw_list_sheets', { ...ref, contentHash: 'invalid' });
      const zip = await JSZip.loadAsync(fs.readFileSync(file));
      const xml = await zip.file('xl/sharedStrings.xml')!.async('string');
      zip.file('xl/sharedStrings.xml', xml.replace('<si><r>', '<si><t>前缀 </t><r>'));
      const changed = await zip.generateAsync({ type: 'nodebuffer' });
      fs.writeFileSync(file, changed);
      await check('raw_list_sheets', { ...ref, contentHash: firstPage?.contentHash });
      expect(await check('raw_read_sheet', sheet)).toHaveProperty(
        'workbookCompatibility',
        'mixed_shared_string_prefix',
      );
      expect(fs.readFileSync(file)).toEqual(changed);
      fs.writeFileSync(header, '  source_workbook: "../概览.xlsx"');
      await check('raw_list_sheets', ref);
      fs.writeFileSync(header, '  source_workbook: "概览.xlsx"\n' + denied);
      await check('raw_list_sheets', ref);
      fs.writeFileSync(header, '  source_workbook: "概览.xlsx"');
      fs.writeFileSync(file, 'bad ZIP');
      await check('raw_list_sheets', ref);
      await check('raw_list_sheets', { objToken: 'one' });
    },
  );

  it('only serves referenced local images and rereads cached descriptions', async () => {
    const { check } = await connect();
    const png = Buffer.from(fixturePng, 'base64');
    const hash = createHash('sha256').update(png).digest('hex');
    const folder = path.join(raw, '战斗/images');
    fs.mkdirSync(folder);
    const src = 'images/示例(test).png';
    fs.writeFileSync(path.join(folder, '示例(test).png'), png);
    fs.writeFileSync(path.join(folder, 'hidden.png'), png);
    fs.writeFileSync(path.join(folder, '空 白.png'), png);
    fs.writeFileSync(path.join(folder, 'unknown.bin'), 'not an image');
    fs.appendFileSync(
      path.join(raw, first.relPath),
      '\n![示意](' +
        src +
        ')\n![重复](' +
        src +
        ')\n![远端](https://example.test/a.png)\n![缺失](absent.png)\n![越界](%2e%2e/outside.png)\n<img src="images/空%20白.png">\n<image token="images/unknown.bin">',
    );
    const ref = { objToken: 'one' };
    const result = await check('raw_list_images', ref);
    expect(result?.total).toBe(5);
    const bucket = path.join(home, 'agent/vision-cache', hash.slice(0, 2));
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(
      path.join(bucket, hash + '.json'),
      JSON.stringify({ imageHash: hash, text: '带有地形箭头的棋盘', createdAt: '2026-01-01' }),
    );
    await check('raw_list_images', { ...ref, contentHash: result?.contentHash });
    await check('raw_list_images', { ...ref, offset: 1, limit: 2 });
    await check('raw_read_image', { ...ref, src, imageHash: hash });
    await check('raw_read_image', { ...ref, src: 'images/空%20白.png', includeImage: false });
    await check('raw_read_image', { ...ref, src, imageHash: 'a'.repeat(64) });
    await check('raw_read_image', { ...ref, src: 'images/hidden.png' });
    await check('raw_read_image', { ...ref, src: '%2e%2e/outside.png' });
    await check('raw_search_images', { query: '地形' });
    await check('raw_search_images', { query: '规则', maxSources: 1 });
    await check('raw_search_images', { query: '棋盘', sourceOffset: 1 });
  });

  it('checks the published workbook and every metadata attachment before and after indexing', async () => {
    const dir = path.join(root, 'releases/r3/docs');
    fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
    const external = 'attachments/' + 'a'.repeat(64) + '-source.txt';
    fs.writeFileSync(path.join(dir, external), 'first');
    fs.writeFileSync(path.join(dir, 'sheet.xlsx'), 'xlsx fixture');
    fs.writeFileSync(
      path.join(dir, 'sheet.xlsx.metadata.json'),
      JSON.stringify({ attachments: [{ relativePath: external }, { relativePath: external }] }),
    );
    writeSearchRelease(root, 'r3', [
      { path: 'sheet.md', body: '  source_workbook: "sheet.xlsx"\n' + '已发布的表格说明\n'.repeat(50) },
    ]);
    const { client } = await connect();
    const read = async () =>
      (await client.callTool({ name: 'published_search', arguments: { query: '表格说明' } }))
        .structuredContent;
    expect(await read()).toMatchObject({ total: 1, complete: true });
    fs.writeFileSync(path.join(dir, external), 'other');
    expect(await read()).toMatchObject({ total: 0, skipped: 1 });
    fs.writeFileSync(path.join(dir, external), 'first');
    fs.unlinkSync(path.join(dir, 'sheet.xlsx'));
    expect(await read()).toMatchObject({ total: 0, complete: false });
  });
  it('bounds sheet searches, retains partial flags, and paginates dense pages', async () => {
    const { check } = await connect('pi-coding-agent');
    const file = path.join(raw, '概览.xlsx');
    const ref = { objToken: 'two' };
    fs.writeFileSync(path.join(raw, second.relPath), '  source_workbook: "概览.xlsx"');
    const wb = new ExcelJS.Workbook(),
      sheet = wb.addWorksheet('表');
    for (let i = 0; i < 5002; i++) sheet.addRow(['重复匹配 ' + i]);
    sheet.getCell('A50001').value = '范围外';
    await wb.xlsx.writeFile(file);
    const page = await check('raw_search_sheet', { ...ref, query: '重复匹配', limit: 100 });
    expect(page).toMatchObject({ total: 5000, complete: false, partialReason: 'workbook_search_limit' });
    await check('raw_search_sheet', {
      ...ref,
      query: '重复匹配',
      offset: page?.nextOffset,
      contentHash: page?.contentHash,
    });
    expect(await check('raw_search_sheet', { ...ref, query: '范围外' })).toMatchObject({
      complete: false,
      partialReason: 'workbook_dimension_limit',
    });
    await check('raw_read_sheet', { ...ref, sheet: '表', limit: 100 });
    await check('raw_search_sheet', { ...ref, query: '范围外', endRow: 50000 });
    fs.truncateSync(file, 64 * 1024 * 1024 + 1);
    await check('raw_list_sheets', ref);
  }, 20000);

  it('fails closed for stale entries, path traversal, reserved device names and long lines', async () => {
    const { check } = await connect();
    fs.writeFileSync(path.join(home, 'private.md'), 'out-of-root fixture');
    allow([
      first,
      second,
      third,
      { ...first, relPath: '../private.md' },
      { ...first, relPath: 'CON.md' },
      { ...first, relPath: 'missing.md' },
      { ...first, relPath: '战斗/规则.md:other' },
    ]);
    expect(await check('raw_list')).toMatchObject({ total: 3 });
    expect(await check('raw_search', { query: 'out-of-root' })).toMatchObject({ total: 0 });
    fs.writeFileSync(path.join(raw, second.relPath), '测'.repeat(30000));
    expect(await check('raw_read', { objToken: 'two' })).toBeUndefined();
    allow([{ ...first, attachments: ['../private.md'] }]);
    expect(await check('raw_read', { objToken: 'one' })).toBeUndefined();
    allow([first, first]);
    expect(await check('raw_read', { objToken: 'one' })).toBeUndefined();
    fs.writeFileSync(catalog, '{');
    expect(await check('raw_list')).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a linked source and a redirected persistent cache',
    async () => {
      const outside = path.join(home, 'outside.md');
      const index = path.join(home, 'kb-search-index.bin');
      fs.writeFileSync(outside, 'sensitive fixture');
      fs.symlinkSync(outside, index);
      fs.unlinkSync(path.join(raw, first.relPath));
      fs.symlinkSync(outside, path.join(raw, first.relPath));
      const { check } = await connect();
      expect(await check('raw_search', { query: 'sensitive' })).toMatchObject({ total: 0 });
      expect(await check('raw_read', { objToken: 'one' })).toBeUndefined();
      expect(fs.lstatSync(index).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outside, 'utf8')).toBe('sensitive fixture');
    },
  );
});
