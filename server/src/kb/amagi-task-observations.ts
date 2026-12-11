/** Native task observations affect progress only; they never grant write authority. */
import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeBinding } from '../agent/build-runtime/contracts.js';
import type {
  LeaderActorRecord,
  LeaderRunProgressDto,
  LeaderTaskFailureCategory,
  LeaderTaskFailureDiagnostic,
} from '../types/agent-knowledge.js';

const DIAGNOSTIC_CATEGORIES = new Set<LeaderTaskFailureCategory>(['rate-limit', 'authentication', 'network', 'other']);
const FAILURE_CATEGORY_LABELS: Record<LeaderTaskFailureCategory, string> = {
  'rate-limit': '模型限流',
  authentication: '鉴权/策略拒绝',
  network: '网络异常',
  other: '模型请求异常',
};

export function formatTaskFailureCategory(category: LeaderTaskFailureCategory): string {
  return FAILURE_CATEGORY_LABELS[category];
}

function sanitizeFailureSummary(raw: string): string | undefined {
  let text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  text = text
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|secret)\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',}]{6,}(["']?)/gi, '$1[REDACTED]$2')
    .replace(/\bBearer\s+\S{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk|xox[baprs])-[A-Za-z0-9._-]{12,}\b/g, '[REDACTED]');
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

export function readTaskFailureDiagnostic(
  binding: RuntimeBinding | null,
  actor: Pick<LeaderActorRecord, 'nativeTaskId' | 'execState' | 'runtimeEpoch'>,
): LeaderTaskFailureDiagnostic | null {
  if (!binding?.agentDir || (actor.execState !== 'error' && actor.execState !== 'failed')) return null;
  if (actor.runtimeEpoch != null && binding.runtimeEpoch != null && actor.runtimeEpoch !== binding.runtimeEpoch) return null;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actor.nativeTaskId)) return null;

  try {
    const taskDir = path.join(fs.realpathSync(binding.agentDir), 'amagi', 'artifacts', actor.nativeTaskId);
    const metaFile = path.join(taskDir, 'metadata.json');
    if (path.relative(metaFile, fs.realpathSync(metaFile)) !== '') return null;
    const metaStat = fs.statSync(metaFile);
    if (!metaStat.isFile() || metaStat.size > 64 * 1024) return null;
    const metadata = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const diagnostic = metadata?.providerDiagnostic?.latest;
    if (
      metadata?.taskId !== actor.nativeTaskId
      || typeof diagnostic?.category !== 'string'
      || !DIAGNOSTIC_CATEGORIES.has(diagnostic.category as LeaderTaskFailureCategory)
    ) {
      return null;
    }
    const category = diagnostic.category as LeaderTaskFailureCategory;
    const rawModel = diagnostic.model?.id;
    const model = typeof rawModel === 'string' && /^[\w][\w./:-]{0,127}$/.test(rawModel) ? rawModel : undefined;
    let summary: string | undefined;
    try {
      const resultFile = path.join(taskDir, 'result.md');
      if (path.relative(resultFile, fs.realpathSync(resultFile)) === '') {
        const resultStat = fs.statSync(resultFile);
        if (resultStat.isFile() && resultStat.size <= 16 * 1024) {
          summary = sanitizeFailureSummary(fs.readFileSync(resultFile, 'utf8'));
        }
      }
    } catch {
      // result.md 缺失、超限或不可读时仅保留 metadata 诊断类别与模型
    }
    return {
      category,
      ...(model ? { model } : {}),
      ...(summary ? { summary } : {}),
    };
  } catch {
    // 旧版本可能没有诊断，任务收尾时归档也可能尚未可读。
  }
  return null;
}

/** 只投影可展示的故障诊断与限流模型，原始上游响应与运行路径留在运行时归档。 */
export function projectLeaderTasks(binding: RuntimeBinding | null, actors: LeaderActorRecord[]): LeaderRunProgressDto['tasks'] {
  return actors.map((actor) => {
    const failureDiagnostic = readTaskFailureDiagnostic(binding, actor);
    const rateLimitedModel = failureDiagnostic?.category === 'rate-limit' ? failureDiagnostic.model : undefined;
    return {
      nativeTaskId: actor.nativeTaskId,
      role: actor.role,
      parentTaskId: actor.parentTaskId,
      status: actor.status,
      execState: actor.execState,
      ...(rateLimitedModel ? { rateLimitedModel } : {}),
      ...(failureDiagnostic ? { failureDiagnostic } : {}),
      lastEventAt: actor.lastEventAt,
      runtimeEpoch: actor.runtimeEpoch ?? null,
      generation: actor.generation,
    };
  });
}

interface TaskIdentity { nativeTaskId: string; role: string }
const STATES = new Set(['queued', 'running', 'done', 'failed', 'error', 'cancelled', 'interrupted', 'blocked']);
const TERMINAL = new Set(['done', 'failed', 'error', 'cancelled', 'interrupted']);
export function dispatchedTaskState(result: unknown): string | null {
  const details = (result as { details?: { execution?: unknown } } | null)?.details;
  return typeof details?.execution === 'string' && STATES.has(details.execution) ? details.execution : null;
}
export function taskCompletionObservation(message: unknown, actors: TaskIdentity[]): { nativeTaskId: string; status: string } | null {
  if (!message || typeof message !== 'object') return null;
  const msg = message as { role?: string; customType?: string; content?: unknown; text?: string; details?: { taskId?: unknown } };
  if (msg.role !== 'user' && !(msg.role === 'custom' && msg.customType === 'amagi:task-completion')) return null;
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
    ? msg.content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n') : msg.text ?? '';
  // Only the native header is a status assertion. Quoted notices inside reports are not.
  const match = /^\[task_(?:submit|resume) 完成 ([a-z-]+)\/([0-9a-f]{8})\]\s*(?:状态:\s*|终态\s+)([\w-]+)/i.exec(text);
  if (!match || !STATES.has(match[3]) || ['running', 'queued'].includes(match[3])) return null;
  const id = msg.role === 'custom' ? msg.details?.taskId : undefined;
  if (msg.role === 'custom' && typeof id !== 'string') return null;
  const matches = actors.filter((actor) => actor.role === match[1] && actor.nativeTaskId.toLowerCase().startsWith(match[2].toLowerCase())
    && (id === undefined || actor.nativeTaskId === id));
  return matches.length === 1 ? { nativeTaskId: matches[0].nativeTaskId, status: match[3] } : null;
}

interface ObservedActor extends TaskIdentity { execState: string | null; lastEventAt: string; runtimeEpoch?: number }
const restored = new Map<string, Array<{ message: unknown; at: string }>>();
/** Recover notices missed by older hosts once per launch/session, without editing native history. */
export function restoreTaskCompletionObservations(binding: RuntimeBinding | null, actors: ObservedActor[]): void {
  if (!binding?.sessionDir || !binding.leaderSessionId || /[/\\]/.test(binding.leaderSessionId)) return;
  const key = `${binding.sessionDir}\0${binding.leaderSessionId}\0${binding.launchId}`;
  let messages = restored.get(key);
  if (!messages) {
    messages = [];
    try {
      const matches = fs.readdirSync(binding.sessionDir).filter((name) => name.endsWith(`_${binding.leaderSessionId}.jsonl`));
      if (matches.length !== 1) return;
      const file = path.join(binding.sessionDir, matches[0]);
      if (path.dirname(fs.realpathSync(file)) !== fs.realpathSync(binding.sessionDir) || fs.statSync(file).size > 32 * 1024 * 1024) return;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        try {
          const entry = JSON.parse(line);
          if (entry.type === 'custom_message' && entry.customType === 'amagi:task-completion') {
            messages.push({ message: { ...entry, role: 'custom' }, at: entry.timestamp });
          } else if (entry.type === 'message' && entry.message?.role === 'user') messages.push({ message: entry.message, at: entry.timestamp });
        } catch { /* Incomplete append or an unrelated malformed entry is not a completion. */ }
      }
    } catch { return; }
    restored.set(key, messages);
    while (restored.size > 4) restored.delete(restored.keys().next().value!);
  }
  for (const { message, at } of messages) {
    const observation = taskCompletionObservation(message, actors);
    const actor = observation ? actors.find((row) => row.nativeTaskId === observation.nativeTaskId) : undefined;
    if (!actor || TERMINAL.has(actor.execState ?? '') || actor.runtimeEpoch != null && binding.runtimeEpoch != null && actor.runtimeEpoch !== binding.runtimeEpoch) continue;
    actor.execState = observation!.status;
    if (typeof at === 'string' && Number.isFinite(Date.parse(at)) && at > actor.lastEventAt) actor.lastEventAt = at;
  }
}
