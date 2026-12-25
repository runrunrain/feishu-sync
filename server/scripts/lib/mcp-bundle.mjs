/**
 * MCP 单文件打包共享入口（build 脚本与 vitest 按需打包共用，防配置漂移）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mcpEntry = path.join(serverRoot, 'src', 'mcp', 'kb-mcp-server.ts');
export const mcpOutDefault = path.join(serverRoot, 'dist', 'mcp', 'kb-mcp.cjs');

/**
 * 打包 kb-mcp-server.ts → 单文件 CJS（platform=node、target node20、
 * 无 external——SDK 纯 JS 全量打入，产物可直接被外部 Node ≥20 运行）。
 */
export async function bundleMcp(outfile = mcpOutDefault) {
  return bundleReadOnlyMcp(mcpEntry, outfile);
}

export async function bundleToolWorker(outfile = path.join(serverRoot, 'dist', 'mcp', 'kb-tool-worker.cjs')) {
  return bundleReadOnlyMcp(path.join(serverRoot, 'src', 'mcp', 'kb-tool-worker.ts'), outfile);
}

export const gatewayOutDefault = path.join(serverRoot, 'dist', 'mcp', 'kb-mcp-gateway.cjs');
export async function bundleGateway(outfile = gatewayOutDefault) {
  return bundleReadOnlyMcp(path.join(serverRoot, 'src', 'mcp', 'kb-mcp-gateway.ts'), outfile);
}

export const wslBridgeOutDefault = path.join(serverRoot, 'dist', 'mcp', 'kb-mcp-http-bridge.cjs');
export async function bundleWslBridge(outfile = wslBridgeOutDefault) {
  const result = await bundleReadOnlyMcp(path.join(serverRoot, 'src', 'mcp', 'kb-mcp-http-bridge-entry.ts'), outfile);
  const shim = fs.readFileSync(path.join(serverRoot, 'src', 'mcp', 'kb-mcp-wsl.cmd'), 'utf8').replace(/\r?\n/g, '\r\n');
  publishArtifact(path.join(path.dirname(outfile), 'kb-mcp-wsl.cmd'), shim);
  return result;
}

async function bundleReadOnlyMcp(entry, outfile) {
  const result = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  if (result.errors.length > 0) {
    throw new Error(`esbuild 打包失败: ${result.errors.map((error) => error.text).join('; ')}`);
  }
  const [output] = result.outputFiles;
  if (!output || result.outputFiles.length !== 1) throw new Error('只读 MCP 必须生成一个 bundle');
  if (Object.keys(result.metafile.inputs).some((input) => /better-sqlite3|\.node$/.test(input))
    || /better-sqlite3|\.node["'`]/.test(output.text)) {
    throw new Error('只读 MCP bundle 不得包含原生模块引用');
  }
  publishArtifact(outfile, output.contents);
  return { outfile, size: output.contents.byteLength };
}

/** Parallel fixture builders must never expose a partial bundle to a launching client. */
function publishArtifact(outfile, contents) {
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const temporary = outfile + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx' });
    fs.renameSync(temporary, outfile);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
