/**
 * 只读取当前映射的哈希附件。重建版由 createImageDeck 按页写入一张 PNG/JPEG，
 * 可按页流式读取。原生文稿可能有母版、组合图形及外链，交给本机应用打开。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import unzipper from 'unzipper';
import { localPathState } from './local-path-state.js';
import { presentationReference } from './presentation-repair.js';
import { toPortableRelative } from './path-resolver.js';

const MAX_PPTX = 256 * 1024 * 1024;
const MAX_IMAGE = 16 * 1024 * 1024;

export async function resolvePresentation(root: string, md: string, objToken: string) {
  if (!/\.md$/i.test(md) || localPathState(root, md) !== 'present') return null;
  const file = await fs.promises.open(path.resolve(root, md), 'r');
  let text: string;
  try {
    const buffer = Buffer.alloc(16_384);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
  const ref = presentationReference(text, objToken);
  if (!ref) return null;
  const absolute = path.resolve(root, path.dirname(md), ref.href);
  if (localPathState(root, absolute) !== 'present') return null;
  const real = await fs.promises.realpath(absolute);
  if (path.basename(real) !== path.basename(ref.href)) return null;
  const stat = await fs.promises.lstat(absolute);
  if (!stat.isFile() || !stat.size || stat.size > MAX_PPTX) return null;
  const hash = createHash('sha256');
  for await (const part of fs.createReadStream(real)) hash.update(part);
  if (path.basename(real) !== 'presentation-' + hash.digest('hex') + '.pptx') return null;
  const relative = toPortableRelative(root, absolute);
  if (!relative) return null;
  return {
    real,
    info: { ...ref, path: relative, size: stat.size, modifiedTime: stat.mtime.toISOString() },
  };
}

/** 只接受本应用输出的逐页图，不把普通 PPTX 中的任意图片误当作页面。 */
export async function presentationImages(file: string) {
  const zip = await unzipper.Open.file(file);
  const pages = zip.files.filter(entry => /^ppt\/slides\/slide[1-9]\d*\.xml$/.test(entry.path)).length;
  if (!pages || pages > 500) return [];
  const images = new Map<number, unzipper.File>();
  for (const entry of zip.files) {
    const match = /^ppt\/media\/image-([1-9]\d*)-1\.(png|jpe?g)$/.exec(entry.path);
    if (!match) continue;
    const page = Number(match[1]);
    if (page > pages || images.has(page) || !entry.uncompressedSize || entry.uncompressedSize > MAX_IMAGE) return [];
    images.set(page, entry);
  }
  return images.size === pages ? Array.from({ length: pages }, (_, i) => images.get(i + 1)!) : [];
}

export async function readPresentationImage(entry: unzipper.File) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of entry.stream()) {
    size += chunk.length;
    if (size > MAX_IMAGE || size > entry.uncompressedSize) throw new Error('幻灯片图片超出大小限制');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  if (size !== entry.uncompressedSize || (!png && !jpeg)) throw new Error('无效的幻灯片图片');
  return { bytes, mime: png ? 'image/png' : 'image/jpeg' };
}
