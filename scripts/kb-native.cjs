// Build for the installer target, not necessarily the CPU running electron-builder.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const root = path.resolve(__dirname, '..');
const names = ['kb-mcp', 'kb-scan'];
function target(platform, arch) {
  const cpu = { arm64: 'aarch64', x64: 'x86_64' }[arch];
  const osName = { win32: 'pc-windows-msvc', darwin: 'apple-darwin' }[platform];
  if (!cpu || !osName) throw new Error('Unsupported native target');
  return cpu + '-' + osName;
}
function filename(name, platform) {
  return 'feishu-' + name + (platform === 'win32' ? '.exe' : '');
}
function resources(platform, arch) {
  return names.map((name) => {
    const binary = filename(name, platform);
    return {
      from: path.join(root, 'native', name, 'target', target(platform, arch), 'release', binary),
      to: 'native/' + binary,
    };
  });
}
function build(platform, arch) {
  execFileSync(process.execPath, ['--import', 'tsx', 'server/scripts/kb-mcp-catalog.ts', '--check'], {
    cwd: root,
    stdio: 'inherit',
  });
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const cargo = path.join(cargoHome, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  for (const name of names) {
    const dir = path.join(root, 'native', name);
    execFileSync(
      fs.existsSync(cargo) ? cargo : 'cargo',
      [
        'build',
        '--locked',
        '--release',
        '--target',
        target(platform, arch),
        '--manifest-path',
        path.join(dir, 'Cargo.toml'),
        '--target-dir',
        path.join(dir, 'target'),
      ],
      { stdio: 'inherit' },
    );
  }
}
// Exercise the files in the *packaged* application. Only use a generated workspace.
// Cross-building can verify the target architecture but cannot assume emulation.
function smoke(dir, platform, worker) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-package-')));
  const root = path.join(home, 'standard');
  const raw = path.join(home, 'raw');
  const catalog = path.join(home, 'raw-catalog.json');
  const run = (file, args, frames) => {
    const stdout = execFileSync(file, args, {
      input: frames.map((item) => JSON.stringify(item) + '\n').join(''),
      env: {
        FEISHU_SYNC_HOME: home,
        ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
      },
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });
    return stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(raw);
    const source = { title: '打包校验', relPath: '验证.md', objToken: 'fixture', attachments: [] };
    fs.writeFileSync(path.join(raw, source.relPath), 'fixture\n'.repeat(64));
    fs.writeFileSync(catalog, JSON.stringify({ root: raw, updatedAt: 'fixture', entries: [source] }));
    const executable = (name) => path.join(dir, 'native', filename(name, platform));
    const input = { name: 'raw_search', arguments: { query: 'fixture' } };
    const [, listed, answer] = run(
      executable('kb-mcp'),
      ['--data-root', home, '--kb-root', root, '--raw-catalog', catalog, '--index'],
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'packaging', version: '1' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: input },
      ],
    );
    assert.equal(listed.result.tools.length, 14);
    assert.equal(answer.result.structuredContent.total, 1);
    const [contract, reference] = run(
      process.execPath,
      [worker, root, catalog],
      [{ params: input, state: {}, client: 'packaging' }],
    );
    assert.deepEqual(
      contract,
      JSON.parse(fs.readFileSync(path.join(__dirname, '../native/kb-mcp/tools.json'), 'utf8')),
    );
    assert.deepEqual(answer.result.structuredContent, reference.result.structuredContent);
    const [version, hits] = run(
      executable('kb-scan'),
      [],
      [
        { op: 'load', docs: [{ body: 'first\nfixture', meta: ['', '', '', ''] }] },
        { op: 'grep', literal: 'fixture' },
      ],
    );
    assert.equal(version, 'kb-scan-v1');
    assert.deepEqual(hits, [[0, 1]]);
    console.log('Verified packaged Rust service, scanner and MCP compatibility worker.');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function verify(dir, platform, arch) {
  const sqlite = path.join(
    dir,
    'app.asar.unpacked',
    'server',
    'node_modules',
    'better-sqlite3',
    'build',
    'Release',
    'better_sqlite3.node',
  );
  const executables = names.map((name) => path.join(dir, 'native', filename(name, platform)));
  for (const file of [...executables, sqlite]) {
    fs.accessSync(file, file === sqlite ? fs.constants.R_OK : fs.constants.X_OK);
    if (platform === 'darwin') {
      // Apple lipo consumes all trailing arguments as architectures.
      execFileSync('lipo', [file, '-verify_arch', arch === 'x64' ? 'x86_64' : 'arm64']);
      execFileSync('codesign', ['--verify', '--strict', file]);
    } else {
      const image = fs.readFileSync(file);
      const offset = image.readUInt32LE(0x3c);
      if (
        image.readUInt32LE(offset) !== 0x4550 ||
        image.readUInt16LE(offset + 4) !== (arch === 'arm64' ? 0xaa64 : 0x8664)
      )
        throw new Error('Invalid Windows target for ' + file);
    }
  }
  const worker = path.join(dir, 'app.asar.unpacked', 'server', 'dist', 'mcp', 'kb-tool-worker.cjs');
  fs.accessSync(worker);
  if (platform === process.platform && arch === process.arch) smoke(dir, platform, worker);
  execFileSync(
    process.execPath,
    [
      path.join(root, 'server/scripts/kb-mcp-dist.mjs'),
      path.join(dir, 'native', filename('kb-mcp', platform)),
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, DESKTOP_TARGET_ARCH: arch, DESKTOP_TARGET_PLATFORM: platform },
    },
  );
}
module.exports = { build, verify, resources };
