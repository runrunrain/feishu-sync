/**
 * 在线 Slides 与上传的 PowerPoint 共用本地 PPTX 附件契约。
 * 检测只投影修复项，不标脏云端版本。只检查本工具管理的附件路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DocumentRecord } from '../types/index.js';
import { localPathState } from './local-path-state.js';

/** null 表示正文与映射身份不符，undefined 表示尚无受管附件。 */
export function presentationReference(text: string, objToken: string) {
  const header = /^\uFEFF?<!--\s*\r?\nfeishu_sync:\s*\r?\n([\s\S]*?)\r?\n-->/.exec(text)?.[1];
  const token = header?.match(/^ {2}obj_token: "([^"]+)"/m)?.[1];
  if (token && token !== objToken) return null;
  // 旧版上传文件仅正文含哈希链接，已有完整原件时不建议降级为图片。
  const relative = header?.match(/^ {2}source_presentation: "(attachments\/presentation-[a-f0-9]{64}\.pptx)"\s*$/m)?.[1]
    ?? /^\[打开 (?:PowerPoint 原件|PowerPoint 导出文件|重建的 PowerPoint)\]\((attachments\/presentation-[a-f0-9]{64}\.pptx)\)/m.exec(text)?.[1];
  if (!relative) return;
  const acquisition = header?.match(/^ {2}source_acquisition: "([^"]+)"\s*$/m)?.[1];
  return {
    href: relative,
    mode: acquisition === 'read-reconstruction' || acquisition === 'preview-source' ? acquisition : 'native',
  } as const;
}

export function presentationRepair(root: string | undefined, doc: DocumentRecord) {
  const md = doc.localMdPath;
  if ((doc.objType !== 'pptx' && doc.objType !== 'slides') || !root || !md || !/\.md$/i.test(md)
    || doc.cloudDeleted || doc.pendingReason === 'local_deleted' || localPathState(root, md) !== 'present') return;
  try {
    const fd = fs.openSync(path.resolve(root, md), 'r');
    const buffer = Buffer.alloc(16_384);
    let text: string;
    try {
      text = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
    } finally { fs.closeSync(fd); }
    const ref = presentationReference(text, doc.objToken);
    if (ref === null) return;
    const relative = ref?.href;
    if (!relative) return { pptxUpgrade: true } as const;
    const file = path.join(path.dirname(md), relative);
    const state = localPathState(root, file);
    if (state === 'missing' || (state === 'present' && fs.statSync(path.resolve(root, file)).size === 0)) {
      return { pptxMissing: true } as const;
    }
  } catch { /* 无法检查的本地文件不自动纳入修复。 */ }
}
