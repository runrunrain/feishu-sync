/** A local portable archive, separate from electron-updater assets. Desktop
 * builds pass the already verified binary so macOS code signatures survive. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const root = fileURLToPath(new URL('../../', import.meta.url));
const packaged = process.argv[2];
const platform = packaged ? process.env.DESKTOP_TARGET_PLATFORM : process.platform;
const arch = packaged ? process.env.DESKTOP_TARGET_ARCH : process.arch;
if (!['win32', 'darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
  throw new Error('Unsupported portable MCP target');
}
const exe = platform === 'win32' ? 'feishu-kb-mcp.exe' : 'feishu-kb-mcp';
const binary = packaged || path.join(root, 'native/kb-mcp/target/release', exe);
const name = `feishu-kb-mcp-${platform}-${arch}`;
const zip = new JSZip();
const folder = zip.folder(name);
folder.file(exe, fs.readFileSync(binary), { unixPermissions: 0o100755 });
for (const file of ['LICENSE', 'docs/rust-mcp.md', 'docs/design/rust-retrieval.md']) {
  folder.file(file.replace(/^docs\//, ''), fs.readFileSync(path.join(root, file)), { unixPermissions: 0o100644 });
}
const data = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' });
const dir = path.join(root, 'dist-desktop/standalone');
fs.mkdirSync(dir, { recursive: true });
const archive = path.join(dir, name + '.zip');
fs.writeFileSync(archive, data);
const digest = createHash('sha256').update(data).digest('hex');
fs.writeFileSync(archive + '.sha256', digest + '  ' + path.basename(archive) + '\n');
console.log('Portable Rust MCP archive:', archive);
