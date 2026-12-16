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
import { LarkCliError, type LarkCliClient } from './lark-cli-client.js';

const MiB = 1024 * 1024;

export async function stagePptx(
  client: Pick<LarkCliClient, 'downloadDriveFile'>,
  token: string,
  stagingDocDir: string,
): Promise<{ file: string; markdown: string }> {
  const directory = path.join(stagingDocDir, 'attachments');
  const download = path.join(directory, 'presentation.pptx');
  try {
    await client.downloadDriveFile(token, download);
  } catch (error) {
    if (error instanceof LarkCliError && error.code === 'missing_scope') {
      throw new LarkCliError('下载 PPTX 需要 drive:file:download，请在「设置 → 飞书认证」点击「授权云空间文件下载」后重试。', 'missing_scope', false);
    }
    throw error;
  }
  const stat = fs.lstatSync(download);
  if (!stat.isFile() || !stat.size || stat.size > 256 * MiB) {
    throw new Error('PPTX 原件为空、异常或超过 256 MiB，未提交同步结果');
  }
  const bytes = await fs.promises.readFile(download);
  const name = 'presentation-' + createHash('sha256').update(bytes).digest('hex') + '.pptx';
  const file = path.join(directory, name);
  let slides: string[];
  try {
    slides = await readSlides(bytes);
  } catch (error) {
    throw new Error('PPTX 解析失败，请检查文件是否损坏或加密。' + (error instanceof Error ? error.message : ''));
  }
  await fs.promises.rename(download, file);
  const markdown = [
    `[打开 PowerPoint 原件](attachments/${name})`,
    ...slides.map((text, i) => `## 第 ${i + 1} 页\n\n${text || '本页无可提取文字，请查看原件。'}`),
  ].join('\n\n');
  return { file, markdown };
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
    slides.push(text.trim().replace(/([\\`*_{}[\]<>#|!~])/g, '\\$1'));
  }
  return slides;
}
