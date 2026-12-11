/**
 * Agent 内部工具 API（设计 §9.6）— 仅 pi 扩展调用
 *
 * 挂载在 desktop auth 中间件**之前**，自带三重校验：
 *  1. 仅接受回环来源（Host 为 127.0.0.1 / localhost / [::1]）；
 *  2. 拒绝带 Origin 头的请求（浏览器不可达）；
 *  3. 必须带有效 X-Agent-Run-Token（timing-safe 比对）。
 *
 * server 在此处产生会话/构建 SSE 的 tool 事件摘要以外的审计记录
 * （Work 写操作审计在 AgentToolService 内落盘）。
 *
 * v2 子任务身份确认短等待（kb-build-optimization-v2 P0.4a）：GET /tools 带
 * X-Amagi-Task-Id 且关联上下文是 v2 child 凭据时，若该身份刚触达仍为 pending，
 * 先在观测窗口内短等创建事件确认（BuildActorStore.waitForConfirmation），再按
 * 账本状态下发工具面——常态几百毫秒内确认到达即首次拿到完整写工具面；超时
 * 未确认照旧 fail-closed 返回只读面（claude-bridge.cjs F02 list_changed 轮询兜底）。
 * 等待只影响时机，不改变任何授权裁决。
 */

import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AgentToolService } from '../agent/agent-tool-service.js';
import type { AgentRunContext } from '../types/agent-knowledge.js';
import type { BuildActorStore } from '../kb/build-actors.js';
import { ACTOR_CONFIRMATION_WAIT_DEFAULT_MS } from '../kb/build-actors.js';

const LOOPBACK_HOSTS = new Set([
  '127.0.0.1', 'localhost', '[::1]', '[0:0:0:0:0:0:0:1]', '127.0.0.1:*', 'localhost:*',
]);

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const bare = host.split(':')[0] === '[' ? host.replace(/:\d+$/, '') : host.replace(/:\d+$/, '');
  return LOOPBACK_HOSTS.has(host) || LOOPBACK_HOSTS.has(bare) || bare === '[::1]';
}

export interface AgentInternalRouteOptions {
  /** v2 子任务首次 tools/list 等待身份确认的上限（ms；默认 1200，观测窗口 ≤3000）。 */
  confirmationWaitMs?: number;
}

export function agentInternalRoutes(toolService: AgentToolService, options: AgentInternalRouteOptions = {}): Hono {
  const routes = new Hono();
  const confirmationWaitMs = Math.max(0, options.confirmationWaitMs ?? ACTOR_CONFIRMATION_WAIT_DEFAULT_MS);

  /**
   * v2 child 凭据的成果账本（只读取 actorStore）。InternalRunContext.options 不在
   * 公开 AgentRunContext 类型上，这里按结构只读访问；工具面仍由 getToolSpecsForToken
   * 按账本状态裁决，本函数不放宽任何权限。
   */
  function childActorStoreOf(context: AgentRunContext | null): BuildActorStore | null {
    const orchestration = (context as { options?: { orchestration?: { credential?: unknown; actorStore?: unknown } } } | null)?.options?.orchestration;
    if (!orchestration || orchestration.credential !== 'child') return null;
    const store = orchestration.actorStore as Partial<BuildActorStore> | null | undefined;
    if (!store || typeof store.ensurePendingIdentity !== 'function' || typeof store.waitForConfirmation !== 'function') return null;
    return store as BuildActorStore;
  }

  /** pending 身份短等创建事件确认；任何异常都不影响后续按原语义下发。 */
  async function waitForActorConfirmation(token: string, amagiTaskId: string, amagiAgent: string | undefined, waitMs: number): Promise<void> {
    try {
      const store = childActorStoreOf(toolService.getContext(token));
      if (!store) return;
      // 只读触达登记（与 getToolSpecsForToken 内部同一幂等入口）：首次触达起算观测窗口
      const actor = store.ensurePendingIdentity(amagiTaskId, amagiAgent);
      if (actor.status !== 'pending') return;
      await store.waitForConfirmation(amagiTaskId, waitMs);
    } catch {
      // 身份登记异常（如非法 taskId）交由 getToolSpecsForToken 按既有语义处理
    }
  }

  // 三重校验中间件（对 /api/agent-internal/* 全部生效）
  routes.use('/api/agent-internal/*', async (c, next) => {
    // 回环判定：优先 Host 头（真实 HTTP 总是携带；Node fetch 测试路径下
    // undici 会丢弃 Host，回退到请求 URL 的 host）。两者都非回环 → 拒绝。
    const headerHost = c.req.header('Host');
    const urlHost = (() => {
      try {
        return new URL(c.req.url).host;
      } catch {
        return undefined;
      }
    })();
    const host = headerHost || urlHost;
    if (!host || !isLoopbackHost(host)) {
      return c.json({ error: 'run_token_invalid', message: '内部 API 仅接受回环来源' }, 401);
    }
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== '') {
      return c.json({ error: 'run_token_invalid', message: '内部 API 拒绝浏览器来源（Origin 头存在）' }, 403);
    }
    const token = c.req.header('X-Agent-Run-Token') ?? '';
    const context = token ? toolService.getContext(token) : null;
    if (!context) {
      return c.json({ error: 'run_token_invalid', message: '运行令牌无效或已过期' }, 401);
    }
    await next();
  });

  routes.get('/api/agent-internal/tools', async (c) => {
    const token = c.req.header('X-Agent-Run-Token') ?? '';
    // v2（设计 v2 §4.1）：受信身份头（桥接 env 透传，不采信模型参数）。
    const identity = {
      amagiTaskId: c.req.header('X-Amagi-Task-Id') || undefined,
      amagiAgent: c.req.header('X-Amagi-Agent') || undefined,
    };
    if (identity.amagiTaskId) {
      await waitForActorConfirmation(token, identity.amagiTaskId, identity.amagiAgent, confirmationWaitMs);
    }
    const specs = toolService.getToolSpecsForToken(token, identity);
    if (specs === null) {
      return c.json({ error: 'run_token_invalid', message: '运行令牌无效或已过期' }, 401);
    }
    // MCP readOnlyHint（§3.3）：读取类工具标注 annotations，写入类不带。
    return c.json(specs.map((spec) => ({
      ...spec,
      ...(toolService.isReadOnlyTool(spec.name) ? { annotations: { readOnlyHint: true } } : {}),
    })));
  });

  routes.post('/api/agent-internal/tools/:name', async (c) => {
    const token = c.req.header('X-Agent-Run-Token') ?? '';
    const name = c.req.param('name');
    let body: { toolCallId?: unknown; args?: unknown };
    try {
      body = await c.req.json() as { toolCallId?: unknown; args?: unknown };
    } catch {
      return c.json({ error: 'invalid_json', message: '请求体必须是 JSON' }, 400);
    }
    const args = body.args && typeof body.args === 'object' ? body.args as Record<string, unknown> : {};
    // v2（§4.1）：受信 env 身份经单独头透传（AMAGI_TASK_ID/AMAGI_AGENT）。
    const amagiTaskId = c.req.header('X-Amagi-Task-Id');
    const amagiAgent = c.req.header('X-Amagi-Agent');
    try {
      const result = await toolService.executeTool(token, name, args, {
        toolCallId: typeof body.toolCallId === 'string' ? body.toolCallId : undefined,
        ...(amagiTaskId ? { amagiTaskId } : {}),
        ...(amagiAgent ? { amagiAgent } : {}),
      });
      return c.json(result);
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'tool_error';
      const status = ((error as { status?: number }).status ?? 400) as ContentfulStatusCode;
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: code, message }, status);
    }
  });

  return routes;
}
