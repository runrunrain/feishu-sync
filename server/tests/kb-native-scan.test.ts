import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assembleIndex, indexDoc } from '../src/kb/search/index-core.js';
import { nativeLines, nativePostings, stopNativeScan } from '../src/kb/search/native-scan.js';
import { grepDocs } from '../src/kb/search/grep.js';
import { normalizeLine } from '../src/kb/search/normalize.js';
import { KbQueryService } from '../src/kb/search/kb-query-service.js';
import { writeSearchRelease } from './helpers/kb-search-fixture.js';

const binary = path.resolve(
  '../native/kb-scan/target/release/feishu-kb-scan' + (process.platform === 'win32' ? '.exe' : ''),
);
const fixture = (body: string) =>
  assembleIndex('same', [
    indexDoc({ docId: 'd', path: 'a.md', title: '测试', summary: '简介', tags: ['标签'], sources: [] }, body),
  ]);
afterEach(() => {
  stopNativeScan();
  vi.unstubAllEnvs();
});

it('matches the original per-line predicate at UTF-16 boundaries, including empty and repeated lines', () => {
  const index = fixture(['', '🍎🍎ＡＢ', '', 'a**b**', 'A\tB', 'İ', 'é', 'ＡＢＡＢ', '', '🍎'].join('\r\n'));
  for (const pattern of ['🍎', 'AB', 'a b', 'İ', 'é', 'b\n', '不存在']) {
    const expected = index.docs[0].lines.flatMap((line, i) =>
      normalizeLine(line).includes(normalizeLine(pattern)) ? [i + 1] : [],
    );
    expect(grepDocs(index.docs, { pattern }).entries.map((e) => e.match.line)).toEqual(expected);
  }
});

it('declines relative executables and falls back on launch failure', async () => {
  const index = fixture('正文');
  vi.stubEnv('FEISHU_KB_SCAN_BIN', './local');
  expect(await nativeLines(index, '正文')).toBeUndefined();
  vi.stubEnv('FEISHU_KB_SCAN_BIN', path.join(os.tmpdir(), 'missing-kb-scanner', 'absent'));
  expect(await nativePostings(index, ['正文'])).toBeUndefined();
  expect(await nativeLines(index, '正文')).toBeUndefined();
});

describe.runIf(process.env.KB_SCAN_TEST === '1')('compiled Rust scanner', () => {
  it('uses the real worker, deduplicates lines, replaces snapshots by identity and handles contention', async () => {
    vi.stubEnv('FEISHU_KB_SCAN_BIN', binary);
    const a = fixture('ＡＢ **ab**\n\n🍎ab\nab');
    const b = fixture('无');
    const pending = nativeLines(a, 'AB');
    expect(await nativeLines(b, 'ab')).toBeUndefined();
    expect(await pending).toEqual(new Map([[a.docs[0], [0, 2, 3]]]));
    expect(await nativePostings(a, ['标签', '简介', '测试', '🍎', '不存在'])).toEqual(
      new Map(['标签', '简介', '测试', '🍎', '不存在'].map((t, i) => [t, new Set(i === 4 ? [] : [0])])),
    );
    expect(await nativeLines(b, 'ab')).toEqual(new Map());
    expect(await nativeLines(a, '🍎')).toEqual(new Map([[a.docs[0], [2]]]));
  });

  it('declines excessive result sets without losing matches in the fallback', async () => {
    vi.stubEnv('FEISHU_KB_SCAN_BIN', binary);
    const index = fixture('x\n'.repeat(100_001));
    expect(await nativeLines(index, 'x')).toBeUndefined();
    expect(grepDocs(index.docs, { pattern: 'x' }).entries).toHaveLength(100_001);
  });

  it('preserves facade results, ranking, filtering, pagination, context and release isolation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-kb-'));
    try {
      writeSearchRelease(home, 'r1', [
        {
          path: 'a/甲.md',
          title: '第一',
          tags: ['战斗'],
          body: '# 甲\n## 结算\n| 规则 | 值 |\n| --- | --- |\n| **暴击** | ＡＢ |\n🍎暴击\na\tb',
        },
        { path: 'b/乙.md', title: '第二', body: '暴击\n暴击\n不同' },
      ]);
      const service = new KbQueryService(home, { prewarm: false });
      const run = async () => {
        const first = await service.grep({ pattern: '暴击', maxMatches: 1, context: 1 });
        return [
          first,
          await service.grep({ pattern: '暴击', maxMatches: 1, context: 1, cursor: first.next! }),
          await service.grep({ pattern: 'Ａb', pathPrefix: 'a' }),
          await service.grep({ pattern: 'a b' }),
          await service.grep({ pattern: '暴击', caseSensitive: true }),
          await service.grep({ pattern: '暴.', mode: 'regex' }),
          await service.search({ query: '暴击 第二 战斗 不同', pathPrefix: 'a' }),
          await service.search({ query: '暴击不存在' }),
          await service.search({ query: '暴击', limit: 1 }),
        ];
      };
      vi.stubEnv('FEISHU_KB_RANKER', 'lex-v1');
      vi.stubEnv('FEISHU_KB_SCAN_BIN', undefined);
      const expected = await run();
      vi.stubEnv('FEISHU_KB_SCAN_BIN', binary);
      expect(await run()).toEqual(expected);
      writeSearchRelease(home, 'r2', [{ path: 'a/甲.md', body: '新版本' }]);
      expect((await service.grep({ pattern: '暴击' })).totalMatches).toBe(0);
      expect((await service.grep({ pattern: '暴击', releaseId: 'r1' })).totalMatches).toBe(4);
      vi.stubEnv('FEISHU_KB_SCAN_BIN', path.join(home, 'absent'));
      expect(await service.grep({ pattern: '新版本' })).toMatchObject({ totalMatches: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
