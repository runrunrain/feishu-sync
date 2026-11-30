import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopMcpPresence,
  KB_MCP_INSTANCE_HEADER,
  probeLocalMcpPolicy,
  startLocalMcpPolicyMonitor,
  type LocalMcpPolicyState,
} from '../src/kb/local-mcp-policy.js';

const roots: string[] = [];
const servers: http.Server[] = [];
const stops: Array<() => void> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-policy-'));
  roots.push(root);
  return root;
}

async function freePort(): Promise<number> {
  const socket = net.createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

async function startHealthServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

describe('local-mcp-policy', () => {
  it('allows standalone execution when config is absent or allowStandaloneKbMcp is true', async () => {
    const root = tempRoot();
    expect(await probeLocalMcpPolicy(root)).toBe('allow');
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: true }));
    expect(await probeLocalMcpPolicy(root)).toBe('allow');
  });

  it('denies immediately when standalone is disabled and presence is missing, invalid, mismatched, or closed', async () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: false }));
    expect(await probeLocalMcpPolicy(root)).toBe('deny');

    const presence = createDesktopMcpPresence(root);
    const closedPort = await freePort();
    presence.publish(closedPort);
    expect(await probeLocalMcpPolicy(root)).toBe('deny');

    const wrongHeaderPort = await startHealthServer((_req, res) => {
      res.writeHead(200, { [KB_MCP_INSTANCE_HEADER]: '00000000-0000-4000-8000-000000000000' }).end();
    });
    presence.publish(wrongHeaderPort);
    expect(await probeLocalMcpPolicy(root)).toBe('deny');

    const status503Port = await startHealthServer((req, res) => {
      const id = String(req.headers[KB_MCP_INSTANCE_HEADER.toLowerCase()] ?? '');
      res.writeHead(503, { [KB_MCP_INSTANCE_HEADER]: id }).end();
    });
    presence.publish(status503Port);
    expect(await probeLocalMcpPolicy(root)).toBe('deny');
  });

  it('returns allow for a live matching desktop server and transient_error when health probe times out', async () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ allowStandaloneKbMcp: false }));
    const presence = createDesktopMcpPresence(root);

    let delayMs = 0;
    const port = await startHealthServer((req, res) => {
      const id = String(req.headers[KB_MCP_INSTANCE_HEADER.toLowerCase()] ?? '');
      const respond = () => {
        if (!res.destroyed) res.writeHead(200, { [KB_MCP_INSTANCE_HEADER]: id }).end();
      };
      if (delayMs > 0) setTimeout(respond, delayMs).unref();
      else respond();
    });
    presence.publish(port);
    expect(await probeLocalMcpPolicy(root, { timeoutMs: 150 })).toBe('allow');

    delayMs = 300;
    expect(await probeLocalMcpPolicy(root, { timeoutMs: 60 })).toBe('transient_error');
  });

  it('tolerates transient timeouts below the threshold, resets on recovery, and denies on threshold or definitive deny', async () => {
    const sequence: LocalMcpPolicyState[] = ['transient_error', 'transient_error', 'allow', 'transient_error', 'transient_error', 'transient_error'];
    let calls = 0;
    const onDeny = vi.fn();
    const stop = startLocalMcpPolicyMonitor({
      dataRoot: 'unused',
      intervalMs: 10,
      maxConsecutiveTransientFailures: 3,
      probe: async () => sequence[calls++] ?? 'allow',
      onDeny,
    });
    stops.push(stop);

    await vi.waitFor(() => expect(onDeny).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(calls).toBe(6);

    const immediateDeny = vi.fn();
    const stopImmediate = startLocalMcpPolicyMonitor({
      dataRoot: 'unused',
      intervalMs: 10,
      maxConsecutiveTransientFailures: 3,
      probe: async () => 'deny',
      onDeny: immediateDeny,
    });
    stops.push(stopImmediate);
    await vi.waitFor(() => expect(immediateDeny).toHaveBeenCalledTimes(1), { timeout: 1000 });

    const stopOnFlag = vi.fn();
    const stopFlag = startLocalMcpPolicyMonitor({
      dataRoot: 'unused',
      intervalMs: 10,
      shouldStop: () => true,
      probe: async () => 'allow',
      onDeny: stopOnFlag,
    });
    stops.push(stopFlag);
    await vi.waitFor(() => expect(stopOnFlag).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  it('never overlaps slow probes in flight', async () => {
    let inflight = 0;
    let maxInflight = 0;
    let count = 0;
    const stop = startLocalMcpPolicyMonitor({
      dataRoot: 'unused',
      intervalMs: 10,
      probe: async () => {
        inflight++;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((resolve) => setTimeout(resolve, 40));
        inflight--;
        count++;
        return 'allow';
      },
      onDeny: () => {},
    });
    stops.push(stop);
    await vi.waitFor(() => expect(count).toBeGreaterThanOrEqual(3), { timeout: 2000 });
    expect(maxInflight).toBe(1);
  });
});
