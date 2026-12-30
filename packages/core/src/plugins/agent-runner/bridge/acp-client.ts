/**
 * ACP 客户端（JSON-RPC 2.0 / NDJSON over stdio）：initialize → session/new|load|resume → session/prompt，
 * session/update 归一化为 AgentEvent；agent 发来的审批 / 表单提问转给 AgentBridgeHandlers。
 *
 * - 不声明 fs / terminal 能力，这类请求回标准 Method not found；
 * - 审批：按 option.kind 选 allow_once；代理只给 allow_always 时非放手档一律问用户（卡上注明），代理特有的「必须问人」提示
 *   （permissionHint，如 Claude 适配器的默认拒绝）任何档位都问；拒绝 / 我方超时 → reject 类；运行取消 → cancelled；
 * - 我方对每个挂起的 agent 请求设超时（协议本身没有），对每个我方请求也设超时（session/prompt 除外）；
 * - session/load 期间 agent 回放的历史不产出事件、不计入本轮文本。
 */
import type { Readable, Writable } from 'node:stream';
import { guardLeadingSlash } from '../argv-safety';
import type { AgentBridgeHandlers, AgentEvent, AgentRunIdentity } from '../types';
import { createTurnState, finalText, normalizeSessionUpdate, resetTurnText, type AcpTurnState } from './acp-events';
import {
  ALWAYS_ONLY_NOTE,
  answerToElicitationValue,
  elicitationFields,
  isBridgeToolCall,
  offersOnlyAlwaysAllow,
  selectPermissionOutcome,
  toPermissionAsk,
} from './acp-requests';
import {
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
  type AcpAgentCapabilities,
  type AcpCreateElicitationRequest,
  type AcpCreateElicitationResponse,
  type AcpElicitationContentValue,
  type AcpInitializeResponse,
  type AcpMcpServer,
  type AcpPromptResponse,
  type AcpRequestPermissionRequest,
  type AcpRequestPermissionResponse,
  type AcpSessionNotification,
  type AcpUsage,
} from './acp-types';
import type { AcpPermissionHint } from './agent-policy';
import { JSONRPC_ERROR, JsonRpcError, NdjsonRpcConnection, type IncomingRequestContext } from './jsonrpc-ndjson';
import { ABORTED, anySignal, isAborted, timeoutSignal, untilAborted } from './signals';

export interface AcpClientOptions {
  run: AgentRunIdentity;
  handlers: AgentBridgeHandlers;
  onEvent?: (event: AgentEvent) => void;
  /** MCP 桥的 server 名：它的内置工具（ask_user / report_progress）的审批请求直接放行。 */
  bridgeServerName?: string;
  /** 等 agent 响应 initialize / session/new|load|resume 的上限。缺省 60s。 */
  requestTimeoutMs?: number;
  /** 一次审批的上限（到点按拒绝处理）。缺省 150s（> 用户确认超时 120s）。 */
  permissionTimeoutMs?: number;
  /** 一次表单提问的上限（到点按未回答处理）。缺省 300s。 */
  questionTimeoutMs?: number;
  /** 声明 elicitation.form 能力；缺省 false——提问统一走 MCP 桥的 ask_user。 */
  elicitation?: boolean;
  clientInfo?: { name: string; title?: string; version: string };
  onProtocolError?: (detail: string) => void;
  /** 审批请求的额外提示：返回非空 = 不论策略、不复用会话级授权都问用户，返回值放在授权卡最前（Claude 适配器的「默认拒绝」）。 */
  permissionHint?: AcpPermissionHint;
}

export interface AcpTurnResult {
  stopReason: string;
  /** 本轮 agent_message_chunk 拼接。 */
  text: string;
  usage?: AcpUsage;
}

export class AcpClient {
  readonly connection: NdjsonRpcConnection;
  private capabilities: AcpAgentCapabilities = {};
  /** 每会话一份归一化状态（工具名跨轮保留，文本按轮清空）。 */
  private readonly states = new Map<string, AcpTurnState>();
  private readonly replaying = new Set<string>();
  private readonly cancels = new Map<string, AbortController>();
  private readonly modeChecks = new Map<string, string | undefined>();

  constructor(
    input: Readable,
    output: Writable,
    private readonly opts: AcpClientOptions,
  ) {
    this.connection = new NdjsonRpcConnection(input, output, {
      onRequest: (method, params, ctx) => this.onRequest(method, params, ctx),
      onNotification: (method, params) => this.onNotification(method, params),
      cancelNotification: ACP_METHODS.cancelRequest,
      ...(opts.onProtocolError !== undefined ? { onProtocolError: opts.onProtocolError } : {}),
    });
  }

  get agentCapabilities(): AcpAgentCapabilities {
    return this.capabilities;
  }

  async initialize(): Promise<AcpInitializeResponse> {
    const res = await this.connection.request<AcpInitializeResponse>(
      ACP_METHODS.initialize,
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(this.opts.elicitation === true ? { elicitation: { form: {} } } : {}),
        },
        // name 是机器标识（第三方 agent 可能按它分支），更名后保持原值；title 是人类可读展示名，跟随产品名。
        clientInfo: this.opts.clientInfo ?? { name: 'cpm-harness', title: 'CPM-o Desktop', version: '0.1.0' },
      },
      { timeoutMs: this.requestTimeoutMs },
    );
    if (res?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`agent 的 ACP 协议版本不受支持：${String(res?.protocolVersion)}（本端只支持 v${ACP_PROTOCOL_VERSION}）`);
    }
    this.capabilities = res.agentCapabilities ?? {};
    return res;
  }

  async newSession(params: { cwd: string; mcpServers?: AcpMcpServer[]; _meta?: Record<string, unknown> }): Promise<string> {
    const res = await this.connection.request<{ sessionId?: unknown }>(
      ACP_METHODS.sessionNew,
      { cwd: params.cwd, mcpServers: params.mcpServers ?? [], ...(params._meta !== undefined ? { _meta: params._meta } : {}) },
      { timeoutMs: this.requestTimeoutMs },
    );
    if (typeof res?.sessionId !== 'string' || res.sessionId === '') throw new Error('session/new 未返回 sessionId');
    return res.sessionId;
  }

  /** session/load：agent 声明 loadSession 时可用；回放的历史不产出事件。 */
  async loadSession(params: { sessionId: string; cwd: string; mcpServers?: AcpMcpServer[]; _meta?: Record<string, unknown> }): Promise<void> {
    this.replaying.add(params.sessionId);
    try {
      await this.connection.request(
        ACP_METHODS.sessionLoad,
        { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers ?? [], ...(params._meta !== undefined ? { _meta: params._meta } : {}) },
        { timeoutMs: this.requestTimeoutMs },
      );
    } finally {
      this.replaying.delete(params.sessionId);
    }
  }

  /** session/resume：agent 声明 sessionCapabilities.resume 时可用（不回放历史）。 */
  async resumeSession(params: { sessionId: string; cwd: string; mcpServers?: AcpMcpServer[]; _meta?: Record<string, unknown> }): Promise<void> {
    await this.connection.request(
      ACP_METHODS.sessionResume,
      { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers ?? [], ...(params._meta !== undefined ? { _meta: params._meta } : {}) },
      { timeoutMs: this.requestTimeoutMs },
    );
  }

  /** session/set_mode：显式切到与权限策略一致的模式（如 OpenHands 的 always-ask）。 */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    // Claude 可能用 current_mode_update 报告实际生效的模式，随后仍以 {} 成功答复 set_mode。
    this.modeChecks.set(sessionId, undefined);
    try {
      await this.connection.request(ACP_METHODS.sessionSetMode, { sessionId, modeId }, { timeoutMs: this.requestTimeoutMs });
      const reported = this.modeChecks.get(sessionId);
      if (reported !== undefined && reported !== modeId) throw new Error('session/set_mode: current_mode_update mismatch');
    } finally {
      this.modeChecks.delete(sessionId);
    }
  }

  /** 追加到已有轮次，不重置本轮输出，不允许适配器在空闲时自行开一个无人等待的新轮次。 */
  async steer(sessionId: string, message: string, signal: AbortSignal): Promise<boolean> {
    try {
      const response = await this.connection.request<{ outcome: string; reason?: string }>(
        ACP_METHODS.sessionSteering,
        { sessionId, prompt: [{ type: 'text', text: guardLeadingSlash(message) }], _meta: { steering: { idleBehavior: 'promptRequired' } } },
        { signal, timeoutMs: this.requestTimeoutMs },
      );
      if (response?.outcome === 'injected') return true;
      if (response?.outcome === 'promptRequired' && response.reason === 'noRunningTurn') return false;
    } catch (error) {
      if (error instanceof JsonRpcError && error.code === JSONRPC_ERROR.methodNotFound) return false;
      throw error;
    }
    throw new Error('_session/steering 未确认追加指令是否送达，未自动重发');
  }

  /**
   * 发一轮 prompt，直到 agent 回 stopReason（无超时：由调用方的取消 / 宽限 / kill 兜底）。
   * extra = 跟在文字后面的内容块（图片：调用方先按 agentCapabilities.promptCapabilities.image 判断过）。
   */
  async prompt(sessionId: string, text: string, extra: ReadonlyArray<Record<string, unknown>> = []): Promise<AcpTurnResult> {
    const turn = this.stateFor(sessionId);
    resetTurnText(turn);
    this.cancels.set(sessionId, new AbortController());
    try {
      const res = await this.connection.request<AcpPromptResponse>(ACP_METHODS.sessionPrompt, {
        sessionId,
        prompt: [{ type: 'text', text }, ...extra],
      });
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn';
      const usage = res?.usage ?? undefined;
      if (usage !== undefined) {
        this.emit({
          kind: 'usage',
          ...(typeof usage.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {}),
          ...(typeof usage.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
        });
      }
      return { stopReason, text: finalText(turn), ...(usage !== undefined ? { usage } : {}) };
    } finally {
      this.cancels.delete(sessionId);
    }
  }

  /**
   * session/cancel：挂起的审批 / 提问先以「已取消」答复（规范要求），下一轮事件循环再通知 agent 停止本轮——
   * 这样 agent 收到 cancel 时已拿到全部 cancelled 答复。
   */
  cancel(sessionId: string): void {
    this.cancels.get(sessionId)?.abort(new Error('turn cancelled'));
    setImmediate(() => this.connection.notify(ACP_METHODS.sessionCancel, { sessionId }));
  }

  close(): void {
    for (const c of this.cancels.values()) c.abort(new Error('client closed'));
    this.connection.close();
  }

  /** 该会话本轮到目前为止的文本（取消 / 出错时作为已流出的部分产出；与最终文本同一份，有上限）。 */
  partialText(sessionId: string | undefined): string {
    if (sessionId === undefined) return '';
    const state = this.states.get(sessionId);
    return state === undefined ? '' : finalText(state);
  }

  private get requestTimeoutMs(): number {
    return this.opts.requestTimeoutMs ?? 60_000;
  }

  private emit(event: AgentEvent): void {
    try {
      this.opts.onEvent?.(event);
    } catch {
      // 事件回调异常不影响协议处理
    }
  }

  private stateFor(sessionId: string): AcpTurnState {
    let state = this.states.get(sessionId);
    if (state === undefined) {
      state = createTurnState();
      this.states.set(sessionId, state);
    }
    return state;
  }

  private cancelSignal(sessionId: string | undefined): AbortSignal | undefined {
    return sessionId === undefined ? undefined : this.cancels.get(sessionId)?.signal;
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== ACP_METHODS.sessionUpdate) return; // elicitation/complete 等：无需处理
    const note = params as AcpSessionNotification;
    if (typeof note?.sessionId !== 'string' || typeof note.update?.sessionUpdate !== 'string') return;
    if (this.replaying.has(note.sessionId)) return;
    if (note.update.sessionUpdate === 'current_mode_update' && typeof note.update.currentModeId === 'string' && this.modeChecks.has(note.sessionId)) {
      this.modeChecks.set(note.sessionId, note.update.currentModeId);
    }
    for (const event of normalizeSessionUpdate(note.update, this.stateFor(note.sessionId))) this.emit(event);
  }

  private async onRequest(method: string, params: unknown, ctx: IncomingRequestContext): Promise<unknown> {
    if (method === ACP_METHODS.requestPermission) {
      return this.onPermission(params as AcpRequestPermissionRequest, ctx);
    }
    if (method === ACP_METHODS.elicitationCreate) {
      return this.onElicitation(params as AcpCreateElicitationRequest, ctx);
    }
    // fs/* 与 terminal/* 未声明能力；其余未知方法同样回标准错误
    throw new JsonRpcError(JSONRPC_ERROR.methodNotFound, `Method not found: ${method}`);
  }

  private async onPermission(req: AcpRequestPermissionRequest, ctx: IncomingRequestContext): Promise<AcpRequestPermissionResponse> {
    const options = Array.isArray(req?.options) ? req.options : [];
    const turnCancel = this.cancelSignal(req?.sessionId);
    if (turnCancel?.aborted === true || ctx.signal.aborted) return selectPermissionOutcome(options, 'cancelled');
    // 代理只给「一直允许」（没有一次性允许）：选了它代理此后不再问。只有放手档可以自动选；其余档位一律问用户并在卡上注明
    const alwaysOnly = offersOnlyAlwaysAllow(options);
    // 只带 toolCallId 的请求（dsh / codex-acp 关联请求）：用之前 tool_call 记下的标题 / kind / 参数补全
    const callId = req?.toolCall?.toolCallId;
    const remembered = typeof callId === 'string' && typeof req?.sessionId === 'string' ? this.states.get(req.sessionId)?.toolCalls.get(callId) : undefined;
    if (this.opts.bridgeServerName !== undefined && isBridgeToolCall(req.toolCall, this.opts.bridgeServerName, remembered)) {
      return selectPermissionOutcome(options, 'allow', { allowAlways: true });
    }
    const ask = toPermissionAsk(req, remembered);
    const notes: string[] = [];
    let hint: string | undefined;
    try {
      hint = this.opts.permissionHint?.(req);
    } catch {
      hint = undefined; // 提示函数异常不影响审批（照常按策略判）
    }
    if (hint !== undefined && hint !== '') notes.push(hint);
    if (alwaysOnly && this.opts.run.policy !== 'auto-all') notes.push(ALWAYS_ONLY_NOTE);
    if (notes.length > 0) {
      ask.forceAsk = true;
      ask.note = notes.join('\n');
    }
    this.emit({ kind: 'permission_request', id: String(ctx.id), tool: ask.tool, input: ask.input });
    const timeout = timeoutSignal(this.opts.permissionTimeoutMs ?? 150_000);
    const combined = anySignal([ctx.signal, turnCancel, timeout.signal]);
    try {
      const decision = await untilAborted(this.opts.handlers.authorize(this.opts.run, ask, combined.signal), combined.signal);
      // alwaysOnly 时 allow 只可能来自放手档或用户看过注明后的确认：此时才允许选「一直允许」
      if (decision !== ABORTED) return selectPermissionOutcome(options, decision === 'allow' ? 'allow' : 'deny', { allowAlways: alwaysOnly });
      // 运行取消 / 连接关闭 → cancelled；只是我方超时 → 按拒绝处理
      return selectPermissionOutcome(options, isAborted(ctx.signal) || isAborted(turnCancel) ? 'cancelled' : 'deny');
    } catch {
      return selectPermissionOutcome(options, 'deny');
    } finally {
      timeout.clear();
      combined.dispose();
    }
  }

  private async onElicitation(req: AcpCreateElicitationRequest, ctx: IncomingRequestContext): Promise<AcpCreateElicitationResponse> {
    const request: AcpCreateElicitationRequest = req ?? { message: '' };
    const fields = elicitationFields(request);
    if (fields === undefined) return { action: 'decline' };
    const turnCancel = this.cancelSignal(typeof request.sessionId === 'string' ? request.sessionId : undefined);
    const content: Record<string, AcpElicitationContentValue> = {};
    for (const [i, field] of fields.entries()) {
      const timeout = timeoutSignal(this.opts.questionTimeoutMs ?? 300_000);
      const combined = anySignal([ctx.signal, turnCancel, timeout.signal]);
      try {
        const q = field.question;
        const labels = q.options?.map((option) => (typeof option === 'string' ? option : option.label));
        this.emit({ kind: 'question', id: `${String(ctx.id)}#${i}`, question: q.question, ...(labels ? { options: labels } : {}) });
        const answer = await untilAborted(this.opts.handlers.ask(this.opts.run, q, combined.signal), combined.signal);
        if (answer === ABORTED) return { action: 'cancel' };
        const value = answerToElicitationValue(field, answer);
        if (field.key === undefined) {
          return value === true ? { action: 'accept', content: {} } : value === false ? { action: 'decline' } : { action: 'cancel' };
        }
        if (value === undefined) {
          if (field.required) return { action: 'cancel' };
          continue;
        }
        content[field.key] = value;
      } catch {
        return { action: 'cancel' };
      } finally {
        timeout.clear();
        combined.dispose();
      }
    }
    return { action: 'accept', content };
  }
}
