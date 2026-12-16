/**
 * 上传的 PowerPoint：原件与检索正文一起交给 SyncEngine 原子提交。
 * 只在内存中读取指定 OOXML 部件，不解压到磁盘、不访问外部关系。
 * 演示顺序由 sldIdLst 决定，文件名编号可能与播放顺序完全不同。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { LarkCliError, type LarkCliClient, type PresentationPreviewType } from './lark-cli-client.js';
import type { ChangedDocument } from '../types/index.js';
import { reconstructPptx, reconstructSlideImages } from './pptx-read-reconstruction.js';

const MiB = 1024 * 1024;
type PresentationClient = Pick<LarkCliClient, 'downloadDriveFile'>
  & Partial<Pick<LarkCliClient, 'listDrivePreviews' | 'downloadDrivePreview' | 'getNode'>>;
type Presentation = Pick<ChangedDocument, 'objToken' | 'wikiNodeToken' | 'observedObjEditTime'>;
export type PptxAcquisition = 'native' | 'preview-source' | 'read-reconstruction';

/** 文件的导出/预览权限不能用于推断 Wiki 节点或父级无权限。 */
export class PptxAcquisitionError extends Error {
  constructor(message: string, readonly resolution: string, readonly retryable = false) {
    super(message);
  }
}

function fileAccessError(error: unknown): never {
  if (error instanceof LarkCliError && error.code === 'missing_scope') {
    throw new PptxAcquisitionError('读取 PPTX 缺少 drive:file:download，请在飞书认证中点击「授权云空间文件下载」。',
      '在「设置 → 飞书认证」点击「授权云空间文件下载」，确认授权后再同步。');
  }
  if (error instanceof LarkCliError && error.code === 'permission') {
    throw new PptxAcquisitionError('当前飞书账号无权限下载 PPTX 原件，也未能取得可重建的文件预览。',
      '请核对飞书认证账号和云空间文件下载授权，并向文件所有者确认下载、导出和预览策略。');
  }
  if (error instanceof LarkCliError && /unknown (?:command|flag)|unrecognized (?:command|option)/i.test(error.message)) {
    throw new PptxAcquisitionError('当前 lark-cli 不支持所需的云空间预览命令。', '在「设置 → 飞书认证」更新 lark-cli 后重新同步。');
  }
  throw error;
}

async function acquire(client: PresentationClient, token: string, dir: string) {
  const original = path.join(dir, 'original.pptx');
  try {
    await client.downloadDriveFile(token, original);
    return { path: original, mode: 'native' } as const;
  } catch (error) {
    // 仅文件获取受限时尝试官方只读预览。登录失效、限流和本地写盘错误不换通道。
    if (!(error instanceof LarkCliError) || !['permission', 'upstream'].includes(error.code)
      || !client.listDrivePreviews || !client.downloadDrivePreview) fileAccessError(error);
  }

  try {
    const candidates = await client.listDrivePreviews(token);
    const types: PresentationPreviewType[] = ['source_file', 'watermark_pdf', 'pdf', 'pdf_lin'];
    const allowed = types.filter((type) => candidates.some((item) =>
      item.type === type && item.status === 'READY' && item.downloadable));
    // source_file 是 CLI 独立支持的源预览，可能没有转换候选项。
    if (!candidates.length) allowed.push('source_file');
    for (const type of allowed) {
      const source = type === 'source_file';
      const target = path.join(dir, source ? 'preview.pptx' : 'preview.pdf');
      try {
        await client.downloadDrivePreview(token, type, target);
      } catch (error) {
        if (source && allowed.length > 1 && error instanceof LarkCliError && error.code === 'permission') continue;
        throw error;
      }
      return { path: target, mode: source ? 'preview-source' : 'read-reconstruction' } as const;
    }
    if (candidates.some((item) => item.status === 'PROCESSING')) {
      throw new PptxAcquisitionError('飞书正在生成 PPTX 预览。', '待预览生成后重试同步。', true);
    }
    throw new PptxAcquisitionError('PPTX 原件下载受限，飞书未提供可读取的完整文件或 PDF 预览。',
      '请在飞书中打开文件确认预览可用，或请文件所有者开放下载和导出。仅有封面或部分页面时无法重建。');
  } catch (error) {
    fileAccessError(error);
  }
}

export async function stagePptx(
  client: PresentationClient,
  doc: Presentation,
  stagingDocDir: string,
): Promise<{ file: string; markdown: string; mode: PptxAcquisition; pages: number }> {
  const directory = path.join(stagingDocDir, 'attachments');
  const temp = await fs.promises.mkdtemp(path.join(stagingDocDir, '.pptx-'));
  try {
    const { path: input, mode } = await acquire(client, doc.objToken, temp);
    const rebuild = mode === 'read-reconstruction';
    const stat = await fs.promises.lstat(input);
    const limit = rebuild ? 128 : 256;
    if (!stat.isFile() || !stat.size || stat.size > limit * MiB) {
      throw new PptxAcquisitionError(`PPTX 来源为空、异常或超过 ${limit} MiB。`, '请检查源文件大小和预览状态。');
    }
    const source = await fs.promises.readFile(input);
    let bytes: Buffer;
    let slides: string[];
    try {
      const result = rebuild ? await reconstructPptx(source) : null;
      bytes = result?.bytes ?? source;
      const verified = await readSlides(bytes);
      if (result && verified.length !== result.texts.length) throw new Error('重建前后页数不一致');
      slides = result ? result.texts.map(escapeMarkdown) : verified;
    } catch (error) {
      throw new PptxAcquisitionError(`PPTX ${rebuild ? '重建' : '解析'}失败。${error instanceof Error ? error.message : ''}`,
        '请检查原件或预览是否完整、加密或超过读取限制。');
    }
    if (mode !== 'native' && doc.wikiNodeToken && client.getNode) {
      const node = await client.getNode(doc.wikiNodeToken);
      if (node.obj_type !== 'file' || node.obj_token !== doc.objToken || node.obj_edit_time == null
        || node.obj_edit_time !== doc.observedObjEditTime) {
        throw new PptxAcquisitionError('获取 PPTX 预览期间文件身份或版本发生变化。', '请重新检测后同步。', true);
      }
    }
    const file = await writeAttachment(directory, bytes);
    const name = path.basename(file);
    const markdown = [
      rebuild
        ? `[打开重建的 PowerPoint](attachments/${name})\n\n> 由飞书 PDF 预览逐页重建。页面为图片，可提取文字保存在演讲者备注中，不含原动画和可编辑图形。`
        : `[打开 PowerPoint 原件](attachments/${name})`,
      ...slides.map((text, i) => `## 第 ${i + 1} 页\n\n${text || (rebuild ? '本页无可提取文字，请查看重建版。' : '本页无可提取文字，请查看原件。')}`),
    ].join('\n\n');
    return { file, markdown, mode, pages: slides.length };
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function writeAttachment(directory: string, bytes: Buffer): Promise<string> {
  const name = 'presentation-' + createHash('sha256').update(bytes).digest('hex') + '.pptx';
  const file = path.join(directory, name);
  await fs.promises.mkdir(directory, { recursive: true });
  await fs.promises.writeFile(file, bytes, { flag: 'wx' });
  return file;
}

/** 在线 Slides 保留原 XML 正文、媒体及身份。导出受限时只使用完整的已授权截图。 */
export async function stageOnlinePresentation(
  client: Pick<LarkCliClient, 'exportSlidesPptx' | 'getNode'>,
  doc: Presentation, stagingDocDir: string, texts: string[], screenshots: string[],
): ReturnType<typeof stagePptx> {
  const temp = await fs.promises.mkdtemp(path.join(stagingDocDir, '.slides-pptx-'));
  try {
    const original = path.join(temp, 'slides.pptx');
    let mode: PptxAcquisition = 'native';
    let bytes: Buffer;
    try {
      await client.exportSlidesPptx(doc.objToken, original);
      const stat = await fs.promises.lstat(original);
      if (!stat.isFile() || !stat.size || stat.size > 256 * MiB) throw new Error('PPTX 导出为空或超过 256 MiB');
      bytes = await fs.promises.readFile(original);
    } catch (error) {
      if (!(error instanceof LarkCliError) || !['permission', 'missing_scope', 'upstream'].includes(error.code)) throw error;
      if (!screenshots.length) {
        if (error.code === 'upstream') throw error;
        throw new PptxAcquisitionError('在线幻灯片导出受限，未取得整套截图，已保留原有内容。',
          '请检查演示文稿导出权限，或在设置中开启「幻灯片整页截图」并授权后重试。');
      }
      mode = 'read-reconstruction';
      bytes = await reconstructSlideImages(screenshots, texts);
    }
    const pages = (await readSlides(bytes)).length;
    if (pages !== texts.length) throw new PptxAcquisitionError('PPTX 与在线幻灯片页数不一致。', '请重新检测后同步。', true);
    if (doc.wikiNodeToken) {
      const node = await client.getNode(doc.wikiNodeToken);
      if (node.obj_type !== 'slides' || node.obj_token !== doc.objToken || node.obj_edit_time == null
        || node.obj_edit_time !== doc.observedObjEditTime) {
        throw new PptxAcquisitionError('导出期间幻灯片身份或版本发生变化。', '请重新检测后同步。', true);
      }
    }
    const file = await writeAttachment(path.join(stagingDocDir, 'attachments'), bytes);
    const label = mode === 'native' ? '打开 PowerPoint 导出文件' : '打开重建的 PowerPoint';
    const markdown = `[${label}](attachments/${path.basename(file)})`
      + (mode === 'native' ? '' : '\n\n> 由飞书整页截图逐页重建，页面为图片，文字保存在演讲者备注中。');
    return { file, mode, pages, markdown };
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

function escapeMarkdown(text: string): string {
  return text.trim().replace(/([\\`*_{}[\]<>#|!~])/g, '\\$1');
}

async function readSlides(bytes: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(bytes);
  let remaining = 64 * MiB;
  async function parse(part: string, configure: (parser: SaxesParser<{ xmlns: true }>) => void) {
    const entry = zip.file(part);
    if (!entry) throw new Error('缺少 ' + part);
    const parser = new SaxesParser({ xmlns: true });
    parser.on('doctype', () => { throw new Error('不支持 XML 文档类型声明'); });
    configure(parser);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    await pipeline(entry.nodeStream(), new Writable({
      write(chunk: Buffer, _encoding, done) {
        try {
          remaining -= chunk.length;
          if (remaining < 0) throw new Error('解压后的 XML 超过 64 MiB');
          parser.write(decoder.decode(chunk, { stream: true }));
          done();
        } catch (error) {
          done(error as Error);
        }
      },
    }));
    parser.write(decoder.decode()).close();
  }

  let presentation = false;
  await parse('[Content_Types].xml', (parser) => {
    parser.on('opentag', ({ local, attributes }) => {
      if (local === 'Override' && attributes.PartName?.value === '/ppt/presentation.xml'
        && attributes.ContentType?.value === 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml') {
        presentation = true;
      }
    });
  });
  if (!presentation) throw new Error('文件不是 PPTX 演示文稿');
  const targets = new Map<string, string>();
  await parse('ppt/_rels/presentation.xml.rels', (parser) => {
    parser.on('opentag', ({ local, attributes }) => {
      if (local !== 'Relationship' || !attributes.Type?.value.endsWith('/slide')) return;
      const id = attributes.Id?.value;
      const target = attributes.Target?.value.replace(/^\/ppt\//, '');
      if (!id || targets.has(id) || !target || !/^slides\/[^/\\]+\.xml$/.test(target)
        || attributes.TargetMode?.value === 'External') throw new Error('无效的幻灯片关系');
      targets.set(id, 'ppt/' + target);
    });
  });
  const parts: string[] = [];
  await parse('ppt/presentation.xml', (parser) => {
    let inList = false;
    parser.on('opentag', ({ local, attributes }) => {
      if (local === 'sldIdLst') inList = true;
      if (!inList || local !== 'sldId') return;
      const rel = Object.values(attributes).find((attr) => attr.local === 'id' && attr.uri.endsWith('/relationships'));
      const part = rel && targets.get(rel.value);
      if (!part || parts.length >= 5000) throw new Error('幻灯片关系缺失或页数超过 5000');
      parts.push(part);
      targets.delete(rel.value);
    });
    parser.on('closetag', ({ local }) => { if (local === 'sldIdLst') inList = false; });
  });
  if (!parts.length) throw new Error('没有可读取的幻灯片');
  const slides: string[] = [];
  for (const part of parts) {
    let text = '';
    let inText = false;
    let slide = false;
    await parse(part, (parser) => {
      parser.on('opentag', ({ local, uri }) => {
        if (local === 'sld') slide = true;
        if (!uri.endsWith('/drawingml/2006/main') && !uri.endsWith('/drawingml/main')) return;
        if (local === 't') inText = true;
        if (local === 'br') text += '\n';
      });
      parser.on('text', (value) => { if (inText) text += value; });
      parser.on('cdata', (value) => { if (inText) text += value; });
      parser.on('closetag', ({ local }) => {
        if (local === 't') inText = false;
        if (local === 'p') text += '\n\n';
      });
    });
    if (!slide) throw new Error('幻灯片内容异常');
    slides.push(escapeMarkdown(text));
  }
  return slides;
}
