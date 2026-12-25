/** Optional read-only accelerator. One snapshot and one in-flight operation per
 * process. Busy callers use the synchronous reference implementation directly.
 * No credentials, file paths to open, or raw-library access cross this boundary.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { KbIndex, KbIndexDoc } from './index-types.js';
import { normalizeLine } from './normalize.js';

const maxBytes = 64 * 1024 * 1024;

function launch(executable: string) {
  return spawn(executable, [], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  });
}

class Worker {
  private readonly child;
  private active?: WeakRef<KbIndex>;
  private pending?: (result: unknown) => void;
  private buffer = '';
  private idle?: NodeJS.Timeout;
  closed = false;

  constructor(readonly executable: string) {
    const child = (this.child = launch(executable));
    const stop = () => this.close();
    child.on('error', stop).on('exit', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop).on('end', stop);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      this.buffer += chunk;
      if (!this.pending || this.buffer.length > 4 * 1024 * 1024) return stop();
      if (!chunk.includes('\n')) return;
      try {
        const result: unknown = JSON.parse(this.buffer);
        this.buffer = '';
        this.pending(result);
      } catch {
        stop();
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.pending?.(undefined);
    this.child.kill('SIGKILL');
  }

  private send(frame: string): Promise<unknown> {
    if (this.closed) throw new Error('scanner closed');
    return new Promise((resolve) => {
      const timeout = setTimeout(() => this.close(), 5000);
      this.pending = (result) => {
        clearTimeout(timeout);
        this.pending = undefined;
        resolve(result);
      };
      this.child.stdin.write(frame + '\n');
    });
  }

  async run(index: KbIndex, request: object) {
    clearTimeout(this.idle);
    this.child.ref();
    if (this.active?.deref() !== index) {
      // Object identity also distinguishes separate KB roots with identical release ids.
      const frame = JSON.stringify({
        op: 'load',
        docs: index.docs.map(({ normAll: body, meta }) => ({
          body,
          meta: [meta.title, meta.tags, meta.path, meta.summary],
        })),
      });
      if (Buffer.byteLength(frame) > maxBytes || (await this.send(frame)) !== 'kb-scan-v1')
        throw new Error('scanner load failed');
      this.active = new WeakRef(index);
    }
    const rows = await this.send(JSON.stringify(request));
    if (!Array.isArray(rows)) throw new Error('scanner declined');
    this.idle = setTimeout(() => this.close(), 30_000);
    this.idle.unref();
    this.child.unref();
    for (const pipe of [this.child.stdin, this.child.stdout]) {
      if ('unref' in pipe && typeof pipe.unref === 'function') pipe.unref();
    }
    return rows;
  }
}

let worker: Worker | undefined;
let busy = false;
let failedPath: string | undefined;
let retryAfter = 0;

export function stopNativeScan() {
  worker?.close();
  worker = undefined;
  failedPath = undefined;
  retryAfter = 0;
}

function validate(row: unknown, limit: number): asserts row is number[] {
  if (
    !Array.isArray(row) ||
    row.some((n, i) => !Number.isSafeInteger(n) || n < 0 || n >= limit || (i && n <= row[i - 1]))
  ) {
    throw new Error('invalid scanner offsets');
  }
}

async function scan<T>(
  index: KbIndex,
  request: object,
  decode: (rows: unknown[]) => T,
): Promise<T | undefined> {
  const file = process.env.FEISHU_KB_SCAN_BIN;
  if (
    !file ||
    !path.isAbsolute(file) ||
    busy ||
    index.bytes > maxBytes ||
    (file === failedPath && Date.now() < retryAfter)
  )
    return;
  busy = true;
  try {
    if (!worker || worker.closed || worker.executable !== file) {
      stopNativeScan();
      worker = new Worker(file);
    }
    return decode(await worker.run(index, request));
  } catch {
    stopNativeScan();
    failedPath = file;
    retryAfter = Date.now() + 30_000;
    return;
  } finally {
    busy = false;
  }
}

export function nativePostings(index: KbIndex, terms: string[]) {
  if (!terms.length) return;
  return scan(index, { op: 'terms', terms }, (rows) => {
    if (rows.length !== terms.length) throw new Error('invalid term count');
    return new Map(
      terms.map((term, i) => {
        const row = rows[i];
        validate(row, index.docs.length);
        return [term, new Set(row)];
      }),
    );
  });
}

export function nativeLines(index: KbIndex, pattern: string) {
  if (typeof pattern !== 'string' || pattern.length > 200) return;
  const literal = normalizeLine(pattern);
  if (!literal || literal.includes('\n')) return;
  return scan(index, { op: 'grep', literal }, (rows) => {
    const lines = new Map<KbIndexDoc, number[]>();
    let previous = -1;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 2) throw new Error('invalid line row');
      const [id, ...matches] = row;
      if (!Number.isSafeInteger(id) || id <= previous || id >= index.docs.length)
        throw new Error('invalid document');
      previous = id;
      const doc = index.docs[id];
      validate(matches, doc.lines.length);
      lines.set(doc, matches);
    }
    return lines;
  });
}
