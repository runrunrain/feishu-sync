/** Compare actual stdio subprocesses using the same SDK, corpus and response assertions.
 * Sample at request boundaries. macOS also measures peak process RSS in a separate replay.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ExcelJS from 'exceljs';
import { bundleMcp } from './lib/mcp-bundle.mjs';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-mcp-bench-')));
process.env.FEISHU_SYNC_HOME = home;
const raw = path.join(home, 'raw');
const root = path.join(home, 'standard');
const catalog = path.join(home, 'mcp', 'raw-catalog.json');
const binary =
  process.env.TEST_MCP_BINARY ??
  fileURLToPath(new URL('../../native/kb-mcp/target/release/feishu-kb-mcp', import.meta.url)) +
    (process.platform === 'win32' ? '.exe' : '');
const reference = path.join(home, 'reference.cjs');
const count = 128,
  rows = 12000;
const clients: Client[] = [];
const ms = (n: number) => Number(n.toFixed(2));

async function data() {
  fs.mkdirSync(raw);
  fs.mkdirSync(root);
  fs.mkdirSync(path.dirname(catalog));
  const entries = [];
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    const title = '设计-' + i,
      relPath = title + '.md';
    const header = i === 0 ? '<!--\nfeishu_sync:\n  source_workbook: "设计-0.xlsx"\n-->\n' : '';
    const text =
      header +
      '# ' +
      title +
      '\n' +
      Array.from(
        { length: 920 },
        (_, j) => `回合 ${i}-${j} 伤害倍率，等级 ${(i + j) % 50}。上限 9999，结算顺序固定。\n`,
      ).join('') +
      (i % 19 === 0 ? '单体暴击' : '');
    bytes += Buffer.byteLength(text);
    fs.writeFileSync(path.join(raw, relPath), text);
    entries.push({ objToken: 'doc' + i, title, relPath, attachments: [] });
  }
  const wb = new ExcelJS.Workbook(),
    s = wb.addWorksheet('配置');
  for (let i = 0; i < rows; i++)
    s.addRow([
      `id_${i}`,
      i,
      i % 100,
      '说明 ' + i,
      i * 3,
      i + 1,
      i % 2 === 0,
      i % 700 === 0 ? '稀有道具' : '材料',
    ]);
  await wb.xlsx.writeFile(path.join(raw, '设计-0.xlsx'));
  fs.writeFileSync(catalog, JSON.stringify({ root: raw, updatedAt: '2026-01-01', entries }));
  console.log({
    docs: count,
    miB: ms(bytes / 2 ** 20),
    cells: rows * 8,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  });
}

function rss(pid: number | null) {
  if (!pid || process.platform === 'win32') return null;
  return ms(
    Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024,
  );
}

async function open(native: boolean, mode: 'main' | 'start' | 'peak' = 'main') {
  const args = ['--data-root', home, '--kb-root', root, '--raw-catalog', catalog];
  const command = native ? binary : process.execPath;
  const argv = native ? [...args, '--index'] : [reference, ...args];
  const transport = new StdioClientTransport({
    command: mode === 'peak' ? '/usr/bin/time' : command,
    args: mode === 'peak' ? ['-l', command, ...argv] : argv,
    stderr: 'pipe',
    env: {
      FEISHU_SYNC_HOME: home,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
  });
  let stderr = '';
  transport.stderr?.on('data', (v) => {
    stderr += String(v);
  });
  const client = new Client({ name: 'benchmark', version: '1' });
  clients.push(client);
  const start = performance.now();
  await client.connect(transport);
  const listed = await client.listTools();
  assert.equal(
    listed.tools.some((t) => t.name === 'raw_search_sheet'),
    true,
  );
  const connectListMs = ms(performance.now() - start);
  if (mode === 'main') console.log({ native, connectListMs, rssMiB: rss(transport.pid) });
  const call = async (name: string, query: string) => {
    const t = performance.now();
    const response = await client.callTool({
      name,
      arguments: { query, ...(name === 'raw_search_sheet' ? { objToken: 'doc0' } : {}), limit: 5 },
    });
    const dt = performance.now() - t;
    assert.ok(
      !response.isError && response.structuredContent,
      JSON.stringify(response.content).slice(0, 300),
    );
    return { dt, data: response.structuredContent };
  };
  return {
    call,
    client,
    connectListMs,
    rss: () => rss(transport.pid),
    peakMiB: async () => {
      await client.close();
      const max = Number(/(\d+)\s+maximum resident set size/.exec(stderr)?.[1]);
      assert.ok(max > 0, 'Missing /usr/bin/time RSS');
      return ms(max / 2 ** 20);
    },
  };
}
function stats(samples: number[], memory: (number | null)[]) {
  samples.sort((a, b) => a - b);
  const p = (q: number) => ms(samples[Math.ceil(samples.length * q) - 1]);
  return {
    samples: samples.length,
    p50Ms: p(0.5),
    p95Ms: p(0.95),
    maxRssMiB: memory[0] === null ? null : Math.max(...memory.map(Number)),
  };
}

try {
  await bundleMcp(reference);
  await data();
  const ts = await open(false),
    rust = await open(true);
  const tasks = [
    ['raw_search', ['单体暴击', 'ID_NOT_PRESENT', '回合 101-123', '倍率', '结算顺序', '不存在的词条']],
    ['raw_search_sheet', ['稀有道具', 'id_11999', '说明 4792', 'xyz', 'id_9900', '道具']],
  ] as const;
  for (const [name, queries] of tasks) {
    const jsTimes: number[] = [],
      rsTimes: number[] = [],
      jsMem: (number | null)[] = [],
      rsMem: (number | null)[] = [];
    for (let i = 0; i < 31; i++) {
      const q = queries[i % queries.length];
      const [a, b] =
        i % 2 === 0
          ? [await ts.call(name, q), await rust.call(name, q)]
          : [await rust.call(name, q), await ts.call(name, q)];
      assert.deepEqual(a.data, b.data);
      if (i === 0) console.log({ name, firstTsMs: ms(a.dt), firstRustMs: ms(b.dt) });
      else {
        jsTimes.push(i % 2 === 0 ? a.dt : b.dt);
        rsTimes.push(i % 2 === 0 ? b.dt : a.dt);
      }
      if (i % 5 === 0) {
        jsMem.push(ts.rss());
        rsMem.push(rust.rss());
      }
    }
    console.log({ name, ts: stats(jsTimes, jsMem), rust: stats(rsTimes, rsMem) });
    const batch = async (engine: typeof ts) => {
      const t = performance.now();
      const items = await Promise.all(queries.slice(0, 4).map((q) => engine.call(name, q)));
      return { ms: ms(performance.now() - t), items: items.map((v) => v.data) };
    };
    const js = await batch(ts),
      rs = await batch(rust);
    assert.deepEqual(js.items, rs.items);
    console.log({ name, fourRequestsTsMs: js.ms, fourRequestsRustMs: rs.ms });
  }
  await rust.client.close();
  const fresh = await open(true);
  const reload = await fresh.call('raw_search', '单体暴击');
  assert.deepEqual(reload.data, (await ts.call('raw_search', '单体暴击')).data);
  console.log({
    reloadMs: ms(reload.dt),
    indexMiB: ms(fs.statSync(path.join(home, 'kb-search-index.bin')).size / 2 ** 20),
  });
  await Promise.all([fresh.client.close(), ts.client.close()]);
  const starts: number[][] = [[], []];
  for (let i = 0; i < 10; i++) {
    for (const native of [i % 2 === 0, i % 2 !== 0]) {
      const service = await open(native, 'start');
      starts[Number(native)].push(service.connectListMs);
      await service.client.close();
    }
  }
  console.log({ restartAndList: { tsMs: starts[0], rustMs: starts[1] } });
  if (process.platform === 'darwin') {
    const js = await open(false, 'peak'),
      rs = await open(true, 'peak');
    for (const [name, queries] of tasks)
      for (const query of queries) {
        assert.deepEqual((await js.call(name, query)).data, (await rs.call(name, query)).data);
      }
    console.log({ servicePeakRssMiB: { ts: await js.peakMiB(), rust: await rs.peakMiB() } });
  }
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  fs.rmSync(home, { recursive: true, force: true });
}
