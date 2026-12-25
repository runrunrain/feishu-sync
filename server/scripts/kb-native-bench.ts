/** Query-core comparison on verified synthetic releases. Never time silent fallback as Rust. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BENCH_QUERIES, materializeSynthetic } from './lib/kb-eval-synthetic.js';
import { buildKbIndex } from '../src/kb/search/kb-index.js';
import { grepDocs } from '../src/kb/search/grep.js';
import { parseQuery } from '../src/kb/search/query.js';
import { rankLexV1 } from '../src/kb/search/rank-lex-v1.js';
import { nativeLines, nativePostings, stopNativeScan } from '../src/kb/search/native-scan.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-rust-bench-'));
process.env.FEISHU_SYNC_HOME = home;
process.env.FEISHU_KB_SCAN_BIN = fileURLToPath(new URL('../../native/kb-scan/target/release/feishu-kb-scan', import.meta.url)) +
  (process.platform === 'win32' ? '.exe' : '');

function stats(times: number[]) {
  times.sort((a, b) => a - b);
  const at = (p: number) => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
  return { n: times.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}

async function benchmark(mib: 10 | 30) {
  const dir = path.join(home, String(mib));
  materializeSynthetic(dir, mib);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const index = await buildKbIndex(dir, manifest);
  assert.equal(index.integrity.verified, mib * 25);
  const start = performance.now();
  assert.ok(await nativeLines(index, '暴击'));
  console.log({ mib, firstNativeGrepScanMs: Math.round(performance.now() - start) });
  for (const task of ['grep', 'rank']) {
    const run = async (query: string, native: boolean) => {
      if (task === 'grep') {
        const rows = native ? await nativeLines(index, query) : undefined;
        if (native) assert.ok(rows);
        return grepDocs(index.docs, { pattern: query }, {}, rows);
      }
      const postings = native ? await nativePostings(index, parseQuery(query).units) : undefined;
      if (native) assert.ok(postings);
      return rankLexV1(index, query, postings);
    };
    const ts: number[] = [], rust: number[] = [];
    for (let round = 0; round <= 5; round++) {
      for (const query of BENCH_QUERIES) {
        const pair = [];
        for (const native of [round % 2 === 0, round % 2 !== 0]) {
          const t = performance.now();
          pair.push(await run(query, native));
          if (round) (native ? rust : ts).push(performance.now() - t);
        }
        assert.deepEqual(pair[0], pair[1]);
      }
    }
    console.log({ mib, task, ts: stats(ts), rust: stats(rust) });
  }
  stopNativeScan();
}

try {
  for (const mib of [10, 30] as const) await benchmark(mib);
} finally {
  stopNativeScan();
  fs.rmSync(home, { recursive: true, force: true });
}
