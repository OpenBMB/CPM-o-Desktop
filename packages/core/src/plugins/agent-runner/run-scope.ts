/**
 * 一次子智能体运行的共享类型与小工具（runner.ts 原生模式 / runner-acp.ts ACP 模式共用）。
 */
import path from 'node:path';
import type { ExecutorService } from '../../services/executor';
import type { AgentMcpBridge, McpBridgeEndpoint } from './bridge';
import { anySignal } from './bridge/signals';
import type { AgentMode } from './drivers';
import type { ResolvedAgentProfile } from './profiles';
import type { AgentRunLog } from './run-log';
import type { RunSecrets } from './run-secrets';
import type { EventAccumulator } from './run-support';
import type { AgentBridgeHandlers, AgentEvent, AgentPermissionPolicy, AgentRunIdentity, SubscribeFollowUps } from './types';

export interface AgentRunSpec {
  executor: ExecutorService;
  profile: ResolvedAgentProfile;
  mode: AgentMode;
  policy: AgentPermissionPolicy;
  identity: AgentRunIdentity;
  task: string;
  /** 子智能体的工作目录（任务工作区内）。 */
  cwd: string;
  /** 任务工作区根（启动前检查危险项目配置的边界；缺省 = cwd）。 */
  workspaceRoot?: string;
  /** 运行日志 / 一次性配置目录（缺省 <cwd>/.cpm-agent；外部工作区放到数据目录，不写进用户仓库）。 */
  runDir?: string;
  /** 用户登记的受信目录：跳过「自动执行的项目配置」启动前拦截。 */
  trustedWorkspace?: boolean;
  resumeSessionId?: string;
  subscribeFollowUps?: SubscribeFollowUps;
  /** 随任务附的图片（只有 ACP 模式会附，见 AgentRunOptions.images）。 */
  images?: ReadonlyArray<{ path: string; mimeType: string }>;
  /** center 级回调（策略 + user-prompt）；等用户期间经 registerPause 登记的函数暂停超时。 */
  handlers: AgentBridgeHandlers;
  bridge?: AgentMcpBridge;
  onEvent: (event: AgentEvent) => void;
  /** 登记本次运行的「暂停超时」函数（返回恢复函数）。 */
  registerPause: (pause: () => () => void) => void;
  /** 外部取消（工具上下文的 signal 等）。 */
  signal?: AbortSignal;
  /** 本次运行的密钥登记（center 用它抹进度消息；缺省新建）。 */
  secrets?: RunSecrets;
}

export interface AgentRunOutcome {
  ok: boolean;
  /** 最终产出（完整）。 */
  text: string;
  sessionId?: string;
  exitCode: number | null;
  durationMs: number;
  killed?: 'timeout' | 'cancelled';
  error?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  logPath: string;
  notes: string[];
  execRunId?: string;
}

export interface RunScope {
  spec: AgentRunSpec;
  log: AgentRunLog;
  acc: EventAccumulator;
  notes: string[];
  emit: (event: AgentEvent) => void;
  configDir: string;
  endpoint?: McpBridgeEndpoint;
  bridgeServerName?: string;
  /** 运行级中止（取消 / 超时 / 结束）：挂起的提问、MCP ask_user 随之收回。 */
  abort: AbortController;
  startedAt: number;
  /** 密钥登记（日志 / executor 总线与审计 / 进度消息共用）。 */
  secrets: RunSecrets;
  /** 子进程可从宿主继承的变量（按驱动）。 */
  envAllowlist: string[];
  /** 交给 CLI 的任务正文（以 / 开头的已加说明行，不会被当成斜杠命令）。 */
  task: string;
}

/** 子进程环境：档位 env + 驱动 env，PATH 前置 CLI 所在目录（#!/usr/bin/env node 之类能找到同目录的解释器）。 */
export function childEnv(bin: string, ...layers: Array<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = Object.assign({}, ...layers);
  const dir = path.isAbsolute(bin) ? path.dirname(bin) : undefined;
  const basePath = env.PATH ?? process.env.PATH ?? '';
  if (dir !== undefined && !basePath.split(path.delimiter).includes(dir)) env.PATH = [dir, basePath].filter(Boolean).join(path.delimiter);
  return env;
}

/** 合并「单个请求被撤回」与「运行级中止」两个信号再调用。 */
export async function withSignal<T>(request: AbortSignal | undefined, run: AbortSignal, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const merged = anySignal([request, run]);
  try {
    return await fn(merged.signal);
  } finally {
    merged.dispose();
  }
}
