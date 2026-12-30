/**
 * agent-runner 共享契约：三方 CLI 子智能体（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh）
 * 的归一化事件，以及「子智能体 → CPM-o Desktop」桥接（提问透传 / 权限审批 / 进度上报）的回调接口。
 *
 * 驱动层（各 CLI 的 headless / 交互 / ACP 驱动）只产出 AgentEvent；
 * 桥接层（bridge/：CPM-o Desktop 自带的 MCP 桥、ACP 客户端）只依赖 AgentBridgeHandlers——
 * 两侧都不直接依赖 user-prompt 插件或 brain，由 agent-runner 在运行时注入实现。
 */

import type { AgentRunOrigin } from '@cpmo/protocol';

/** 运行中按序接收追加指令。deliver 返回 false 时留到轮末；退订时等待已发请求确认。 */
export type SubscribeFollowUps = (deliver: (message: string) => Promise<boolean>) => () => Promise<void>;

/** 子智能体的权限策略（由用户权限档位 cautious / standard / hands-off 映射而来）。 */
export type AgentPermissionPolicy =
  /** 谨慎：子智能体的每个权限请求都转给用户确认。 */
  | 'ask-all'
  /** 标准：工作区内读写自动放行，执行命令 / 联网 / 越出工作区转给用户确认。 */
  | 'workspace-auto'
  /**
   * 自动（coding 前台默认，参照 Orca 的 auto 档）：日常操作（工作区内读写、普通命令、联网查资料）自动放行，
   * 只有高风险的才问——删除 / push / 改写历史 / 提权 / 越出工作区 / 改写配置 / CLI 自己要求人工确认（判定同 approvalVoiceRisk 的 high）。
   */
  | 'smart-auto'
  /** 放手：全部自动放行（不打扰用户）。 */
  | 'auto-all';

/** 驱动归一化后的事件流（进度、思考、工具、提问、最终结果）。 */
export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool_start'; name: string; input?: string; callId?: string }
  | { kind: 'tool_end'; name?: string; output?: string; isError?: boolean; callId?: string }
  | { kind: 'plan'; steps: string[] }
  | { kind: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { kind: 'permission_request'; id: string; tool: string; input?: string }
  | { kind: 'question'; id: string; question: string; options?: string[] }
  | { kind: 'final'; text: string; isError?: boolean }
  | { kind: 'error'; message: string }
  /** CPM-o Desktop 自己的状态说明（如「首次使用：正在下载适配器」），立即进进度消息。 */
  | { kind: 'status'; text: string };

/** 一次子智能体运行的身份（桥接回调据此把提问/审批挂到正确的父任务与会话上）。 */
export interface AgentRunIdentity {
  runId: string;
  /** 父 brain 任务 id（提问卡、授权卡、进度消息都挂在它下面）。 */
  taskId: string;
  sessionId?: string;
  /** 档位名（如 claude / codex / grok / opencode / openhands / dsh）。 */
  profile: string;
  policy: AgentPermissionPolicy;
  /** 委派上下文（run_agent 的轮次 / tool_call id / 父任务）；sub-agent 插件直调时没有。 */
  origin?: AgentRunOrigin;
}

/** 提问选项：纯文本，或带说明（Claude AskUserQuestion 的 description；卡片显示成「label（hint）」）。 */
export type AgentQuestionOption = string | { label: string; hint?: string };

export interface AgentQuestion {
  question: string;
  options?: AgentQuestionOption[];
  multiple?: boolean;
  /** 缺省 true：允许用户自由作答（口头回答即自由文本）。 */
  allowFreeText?: boolean;
}

export interface AgentAnswer {
  values: string[];
  freeText: string;
  /** 用户未回答 / 超时 / 让它自己定。 */
  deferred: boolean;
}

export interface AgentPermissionAsk {
  /** 子智能体内部的工具名（如 Bash、Edit、shell、write_file）。 */
  tool: string;
  /** 工具参数原文（JSON 字符串，进授权卡摘要；可能已截断，判定一律用 targets）。 */
  input: string;
  /**
   * 驱动对该请求的风险判定（workspace-auto 策略据此决定是否打扰用户）。
   * config = 写入会被下一个子智能体 / git / 编辑器自动加载或执行的配置路径（.claude/、.git/、opencode.json …）。
   */
  risk: 'read' | 'write' | 'config' | 'exec' | 'network' | 'unknown';
  /** 从**未截断**的原始参数里收集的目标路径（含 ACP locations / diff）；complete=false 表示可能没收全。 */
  targets?: { paths: string[]; complete: boolean };
  /**
   * 不论策略（含 auto-all）与会话级授权都必须问用户：Claude 自己标了要人工确认（safetyCheck / 命中 ask 规则）、
   * ACP 代理只提供「本次运行内一直允许」等。
   */
  forceAsk?: boolean;
  /** 授权卡上放在参数摘要之前的提示。 */
  note?: string;
}

/** agent-runner 注入给驱动与桥接层的回调（实现方：user-prompt + brain 任务消息）。 */
export interface AgentBridgeHandlers {
  /** 子智能体向用户提问（阻塞直到回答 / 超时 / 运行被取消）。 */
  ask(run: AgentRunIdentity, q: AgentQuestion, signal?: AbortSignal): Promise<AgentAnswer>;
  /** 子智能体请求权限：按 run.policy 决定自动放行或转给用户；超时 / 取消一律 deny。 */
  authorize(run: AgentRunIdentity, req: AgentPermissionAsk, signal?: AbortSignal): Promise<'allow' | 'deny'>;
  /** 子智能体上报一句进度（≤200 字，进父任务的中间消息流）。 */
  progress(run: AgentRunIdentity, note: string): void;
}
