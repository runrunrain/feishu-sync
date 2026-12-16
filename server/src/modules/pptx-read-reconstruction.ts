/**
 * 从当前用户获准读取的完整 PDF 预览重建。每页保留为整页图片，文本另存
 * 到演讲者备注和检索正文。只读本地字节，不执行 PDF 脚本或访问外部资源。
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import type PptxGenJS from 'pptxgenjs';

const MiB = 1024 * 1024;
const MAX_PAGES = 500;
const MAX_IMAGE_BYTES = 96 * MiB;

function createImageDeck() {
  // Electron 内嵌 Node 对 .es.js 的模块识别与系统 Node 不同，选用包的
  // CommonJS 入口。内联 WASM 无需从 app.asar 外加载二进制或请求 CDN。
  const Pptx = createRequire(import.meta.url)('pptxgenjs') as typeof PptxGenJS;
  const deck = new Pptx();
  deck.title = 'PowerPoint · 飞书预览重建';
  deck.author = 'Feishu Sync';
  let imageBytes = 0;
  let width = 0;
  let height = 0;
  return {
    add(bytes: Buffer, mime: string, w: number, h: number, text: string) {
      if (![w, h].every((n) => Number.isFinite(n) && n > 0) || Math.max(w / h, h / w) > 10) {
        throw new Error('页面尺寸异常');
      }
      if (!width) {
        width = 13.333 * w / Math.max(w, h);
        height = 13.333 * h / Math.max(w, h);
        deck.defineLayout({ name: 'PREVIEW', width, height });
        deck.layout = 'PREVIEW';
      }
      imageBytes += bytes.length;
      if (imageBytes > MAX_IMAGE_BYTES) throw new Error('重建所需的页面图片超过 96 MiB');
      const slide = deck.addSlide();
      const scale = Math.min(width / w, height / h);
      slide.addImage({
        data: `data:image/${mime};base64,${bytes.toString('base64')}`,
        x: (width - w * scale) / 2, y: (height - h * scale) / 2, w: w * scale, h: h * scale,
      });
      if (text) slide.addNotes(text);
    },
    async write() { return await deck.write({ outputType: 'nodebuffer' }) as Buffer; },
  };
}

/** 仅使用同步引擎已获授权、按页序采集的整套截图，不额外请求权限。 */
export async function reconstructSlideImages(files: string[], texts: string[]): Promise<Buffer> {
  if (!texts.length || files.length !== texts.length || files.length > MAX_PAGES) throw new Error('幻灯片截图不完整');
  const { imageSize } = await import('image-size');
  const deck = createImageDeck();
  for (const [index, file] of files.entries()) {
    const bytes = await readFile(file);
    const { width, height, type } = imageSize(bytes);
    if (!width || !height || (type !== 'jpg' && type !== 'png')) throw new Error(`第 ${index + 1} 页截图无法读取`);
    deck.add(bytes, type === 'jpg' ? 'jpeg' : 'png', width, height, texts[index]);
  }
  return deck.write();
}

export async function reconstructPptx(pdf: Buffer): Promise<{ bytes: Buffer; texts: string[] }> {
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))
    || !pdf.subarray(-2048).includes('%%EOF')) throw new Error('PDF 预览无效或下载不完整');

  const { PDFiumLibrary } = await import('@hyzyla/pdfium/inline');
  const { encode } = await import('fast-png');
  const deck = createImageDeck();
  const texts: string[] = [];
  const library = await PDFiumLibrary.init({ disableBase64Warning: true });
  try {
    const document = await library.loadDocument(pdf);
    try {
      const count = document.getPageCount();
      if (count < 1 || count > MAX_PAGES) throw new Error('PDF 预览为空或超过 500 页');
      for (let i = 0; i < count; i++) {
        const page = document.getPage(i);
        try {
          const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
          if (![w, h].every((n) => Number.isFinite(n) && n > 0) || Math.max(w / h, h / w) > 10) {
            throw new Error(`第 ${i + 1} 页尺寸异常`);
          }
          const image = await page.render({ scale: 1600 / Math.max(w, h), colorSpace: 'RGBA', transparent: false });
          const png = Buffer.from(encode({ width: image.width, height: image.height, data: image.data, channels: 4 }));
          const text = page.getText().replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\t\n]/gu, '').trim();
          deck.add(png, 'png', w, h, text);
          texts.push(text);
        } finally {
          page.close();
        }
        await setImmediate();
      }
    } finally {
      document.destroy();
    }
  } finally {
    library.destroy();
  }
  const bytes = await deck.write();
  return { bytes, texts };
}
