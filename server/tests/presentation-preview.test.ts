import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Hono } from 'hono';
import JSZip from 'jszip';
import { afterEach, expect, it } from 'vitest';
import { contentRoutes } from '../src/routes/content.js';
import { reconstructPptx } from '../src/modules/pptx-read-reconstruction.js';
import { presentationPreviewPdf } from './helpers/presentation.js';

const workspaces: string[] = [];
afterEach(() => {
  for (const dir of workspaces.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'presentation-preview-'));
  workspaces.push(root);
  const kb = path.join(root, 'kb');
  const md = path.join(kb, '子目录', '文件.md');
  const { bytes } = await reconstructPptx(presentationPreviewPdf());
  const name = 'presentation-' + createHash('sha256').update(bytes).digest('hex') + '.pptx';
  const file = path.join(path.dirname(md), 'attachments', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  const header = `<!--\nfeishu_sync:\n  obj_token: "doc"\n  source_presentation: "attachments/${name}"\n  source_acquisition: "read-reconstruction"\n-->\n`;
  fs.writeFileSync(md, header);
  const app = new Hono();
  const doc = { objToken: 'doc', objType: 'pptx', localMdPath: md, title: '文件', pendingReason: '' };
  app.use('*', async (c, next) => {
    (c as any).localMapStore = { getDocumentByObjToken: (key: string) => key === 'doc' ? doc : null };
    (c as any).configManager = { getConfig: () => ({ knowledgeBaseRoot: kb }) };
    await next();
  });
  app.route('/', contentRoutes);
  const metadata = async () => (await (await app.request('/api/mapping/content/doc')).json()).presentation;
  const get = (action: string) => app.request('/api/mapping/presentation/doc/' + action);
  return { root, file, md, get, doc, bytes, header, name, metadata };
}

it('reads the actual reconstructed images in order and offers the identical file for opening and saving', async () => {
  const { file, get, bytes, metadata, name } = await setup();
  expect(await metadata()).toMatchObject({ mode: 'read-reconstruction', pages: 2, path: '子目录/attachments/' + name });
  const zip = await JSZip.loadAsync(bytes);
  for (const page of [1, 2]) {
    const response = await get('page?number=' + page);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer()).equals(await zip.file(`ppt/media/image-${page}-1.png`)!.async('nodebuffer'))).toBe(true);
  }
  expect((await get('page?number=0')).status).toBe(404);
  expect((await get('page?number=3')).status).toBe(404);
  expect((await (await get('location')).json()).path).toBe(fs.realpathSync.native(file));
  expect(Buffer.from(await (await get('file')).arrayBuffer()).equals(bytes)).toBe(true);
});

it('retains legacy original links without treating their embedded images as full slides', async () => {
  const { doc, md, name, get, metadata } = await setup();
  doc.objType = 'slides';
  fs.writeFileSync(md, `[打开 PowerPoint 原件](attachments/${name})`);
  expect(await metadata()).toMatchObject({ mode: 'native', pages: 0 });
  expect((await get('page?number=1')).status).toBe(404);
  expect((await get('file')).status).toBe(200);
  doc.pendingReason = 'local_deleted';
  expect((await get('location')).status).toBe(404);
});

it('rejects invalid identity, modified content, arbitrary paths and missing files', async () => {
  const { file, get, md, header, metadata } = await setup();
  for (const bad of [header.replace('"doc"', '"other"'), header.replace('attachments/', '../attachments/')]) {
    fs.writeFileSync(md, bad);
    expect(await metadata()).toBeNull();
    expect((await get('location')).status).toBe(404);
  }
  fs.writeFileSync(md, header);
  fs.appendFileSync(file, 'changed');
  expect((await get('file')).status).toBe(404);
  fs.unlinkSync(file);
  expect(await metadata()).toBeNull();
  expect((await get('page?number=1')).status).toBe(404);
});

it('rejects an attachment directory redirected outside the library', async () => {
  const { file, get, root } = await setup();
  const dir = path.dirname(file);
  fs.renameSync(dir, path.join(root, 'outside'));
  fs.symlinkSync(path.join(root, 'outside'), dir, 'junction');
  expect((await get('file')).status).toBe(404);
  expect((await get('location')).status).toBe(404);
});
