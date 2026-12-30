/** Keep one stdio connection while replacing expired sessions on the loopback JSON gateway. */
import { setTimeout as delay } from 'node:timers/promises';
import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  InitializeResultSchema, isInitializedNotification, isInitializeRequest, isJSONRPCRequest,
  JSONRPCMessageSchema, type JSONRPCMessage, type JSONRPCRequest,
} from '@modelcontextprotocol/sdk/types.js';

export interface HttpStdioBridgeOptions {
  url: URL;
  token: string;
  input?: Readable;
  output?: Writable;
  onError?: (message: string) => void;
}

interface HttpSession {
  id: string | null;
  protocolVersion: string;
}

const REPLAYABLE_METHODS = new Set(['ping', 'tools/list', 'tools/call']);

class GatewayError extends Error {
  constructor(readonly status: number) { super('gateway_request_failed'); }
}

const transient = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ECONNABORTED']);
// Cover the supervisor's 1 + 3 + 10 second restart sequence plus gateway startup.
const backoff = [150, 350, 750, 1500, 2500, 3000, 3000, 3000, 3000];

function networkCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
  return cause?.code && transient.has(cause.code) ? cause.code : undefined;
}

function describeFailure(error: unknown): string {
  const prefix = '本机 HTTP MCP 连接失败';
  if (error instanceof GatewayError) {
    const status = error.status;
    const hint = status === 401 || status === 403 ? '鉴权失败，请更新客户端配置并重新连接'
      : status === 404 ? '会话或服务地址失效，请重新连接' : '请检查本机服务状态';
    return `${prefix}（HTTP ${status}），${hint}。`;
  }
  const code = networkCode(error);
  if (code) return `${prefix}（${code}），请检查 Feishu Sync 本机服务是否正在运行。`;
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) return '本机 HTTP MCP 请求超时，请稍后重试。';
  return '本机 HTTP MCP 握手或响应格式异常，请检查客户端与服务版本。';
}

/** The caller supplies only a loopback URL and a local credential. */
export async function startHttpStdioBridge(options: HttpStdioBridgeOptions): Promise<{ close: () => Promise<void> }> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stdio = new StdioServerTransport(input, output);
  const lifetime = new AbortController();
  let initializeRequest: JSONRPCRequest | undefined;
  let connection: ReturnType<typeof initialize> | undefined;

  function headers(session?: HttpSession): Record<string, string> {
    return {
      Authorization: `Bearer ${options.token}`,
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Protocol-Version': session.protocolVersion } : {}),
      ...(session?.id ? { 'Mcp-Session-Id': session.id } : {}),
    };
  }

  function post(message: JSONRPCMessage, session?: HttpSession): Promise<Response> {
    return fetch(options.url, {
      method: 'POST',
      headers: { ...headers(session), 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
      redirect: 'error',
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(60_000)]),
    });
  }

  async function disconnect(session?: HttpSession): Promise<void> {
    if (!session?.id) return;
    try {
      const response = await fetch(options.url, {
        method: 'DELETE', headers: headers(session), redirect: 'error', signal: AbortSignal.timeout(1000),
      });
      await response.body?.cancel();
    } catch { /* The gateway may already have released the session. */ }
  }

  async function readReply(response: Response): Promise<JSONRPCMessage | undefined> {
    if (!response.ok || response.status === 202) {
      await response.body?.cancel();
      if (!response.ok) throw new GatewayError(response.status);
      return;
    }
    return JSONRPCMessageSchema.parse(await response.json());
  }

  async function initialize(request: JSONRPCRequest) {
    const response = await post(request);
    const reply = await readReply(response);
    if (!reply || !('result' in reply) || reply.id !== request.id) throw new Error('gateway_initialize_failed');
    const { protocolVersion } = InitializeResultSchema.parse(reply.result);
    const session = { id: response.headers.get('mcp-session-id'), protocolVersion };
    try {
      await readReply(await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session));
      return { session, reply };
    } catch (error) {
      await disconnect(session);
      throw error;
    }
  }

  function connect(request: JSONRPCRequest) {
    // Parallel calls observing the same expired connection share one new handshake.
    if (connection) return connection;
    const opening = initialize(request);
    connection = opening;
    void opening.catch(() => { if (connection === opening) connection = undefined; });
    return opening;
  }

  async function relay(message: JSONRPCMessage): Promise<void> {
    const initializing = isJSONRPCRequest(message) && isInitializeRequest(message);
    if (initializing) initializeRequest = message;
    if (isInitializedNotification(message)) return;
    if (!initializeRequest) throw new Error('initialize_required');

    const replayable = initializing || (isJSONRPCRequest(message) && REPLAYABLE_METHODS.has(message.method));
    let refreshed = false;
    let reply: JSONRPCMessage | undefined;
    let retries = 0;
    while (!lifetime.signal.aborted) {
      const original = connect(initializeRequest);
      let session: HttpSession | undefined;
      try {
        const established = await original;
        if (initializing) {
          reply = { ...established.reply, id: message.id };
        } else {
          session = established.session;
          reply = await readReply(await post(message, session));
        }
        break;
      } catch (error) {
        const expired = session?.id && error instanceof GatewayError && error.status === 404;
        if (!expired && !networkCode(error)) throw error;
        if (connection === original) connection = undefined;
        if (!replayable) throw error;
        if (expired) {
          if (refreshed) throw error;
          refreshed = true;
        } else {
          if (retries >= backoff.length) throw error;
          await delay(backoff[retries++], undefined, { signal: lifetime.signal });
        }
      }
    }
    if (reply && !lifetime.signal.aborted) await stdio.send(reply);
  }

  const close = async () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    input.off('end', onEnd);
    output.off('error', onOutputError);
    const established = await connection?.catch(() => undefined);
    await Promise.allSettled([disconnect(established?.session), stdio.close()]);
  };
  const onEnd = () => { void close(); };
  const onOutputError = () => { options.onError?.('本机 MCP 标准输入输出异常。'); void close(); };
  input.once('end', onEnd);
  output.once('error', onOutputError);
  stdio.onerror = onOutputError;
  stdio.onmessage = (message) => {
    void relay(message).catch(async (error) => {
      if (lifetime.signal.aborted) return;
      const detail = describeFailure(error);
      options.onError?.(detail);
      if (isJSONRPCRequest(message)) {
        await stdio.send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: detail } }).catch(onOutputError);
      }
    });
  };
  try {
    await stdio.start();
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
