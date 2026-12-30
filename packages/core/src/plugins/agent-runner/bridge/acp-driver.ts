/**
 * ACP 驱动：一次子智能体运行 = 启动 ACP agent → initialize → new / resume / load 会话（注入 MCP 桥）
 * → prompt 一轮 → 汇总本轮文本 → 收尾（关 stdin，宽限后 SIGTERM / SIGKILL）。全程 onEvent(AgentEvent)。
 *
 * 取消（signal）：prompt 进行中先发 session/cancel，宽限 cancelGraceMs（缺省 2s）仍未收尾即杀进程；
 * 会话建立阶段取消则直接杀进程。启动前写入 launch.files（0600），结束后删除。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBridgeHandlers, AgentEvent, AgentRunIdentity, SubscribeFollowUps } from '../types';
import { AcpClient } from './acp-client';
import { CLAUDE_ACP_ADAPTER, CODEX_ACP_ADAPTER } from './acp-commands';
import type { AcpPermissionHint } from './agent-policy';
import { collectTail, removeLaunchFiles, shutdownProcess, writeLaunchFiles, type AgentProcess, type AgentSpawn } from './acp-spawn';
import type { AcpImplementation, AcpMcpServer } from './acp-types';
import { JsonRpcClosedError, JsonRpcError, JsonRpcTimeoutError } from './jsonrpc-ndjson';
import { withinMs } from './signals';

/** 随 prompt 附的一张图片（本机文件）。 */
export interface AcpPromptImage {
  path: string;
  mimeType: string;
}

/**
 * 单张图片附进 prompt 的字节上限：Anthropic API 单图 base64 后 ≤5MB（原始 ≈3.75MB）；超了不附（agent 仍可按路径自己打开，
 * 它的读文件工具会缩图）。
 */
export const ACP_PROMPT_IMAGE_MAX_BYTES = 3_750_000;

/** 图片 → ACP image 块（{ type:'image', mimeType, data }）；agent 不支持图片 / 读不了 / 太大的不附，原因记进 warnings。 */
export function promptImageBlocks(images: ReadonlyArray<AcpPromptImage>, supported: boolean, warnings: string[]): Array<Record<string, unknown>> {
  if (images.length === 0) return [];
  if (!supported) {
    warnings.push(`agent 没声明支持图片输入，${images.length} 张图片只给了路径。`);
    return [];
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const image of images) {
    let data: Buffer;
    try {
      data = fs.readFileSync(image.path);
    } catch (err) {
      warnings.push(`图片读不了，没附上：${path.basename(image.path)}（${errorText(err)}）`);
      continue;
    }
    if (data.length > ACP_PROMPT_IMAGE_MAX_BYTES) {
      warnings.push(`图片太大（${Math.round(data.length / 1024)} KB），没附上，只给了路径：${path.basename(image.path)}`);
      continue;
    }
    blocks.push({ type: 'image', mimeType: image.mimeType, data: data.toString('base64') });
  }
  return blocks;
}

export interface AcpLaunch {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  files?: Array<{ path: string; content: string; mode: number }>;
}

export interface AcpRunTimeouts {
  /** initialize / session/new|load|resume / steering。缺省 60s（npx 首次下载适配器可能更久，可调大）。 */
  requestMs?: number;
  permissionMs?: number;
  questionMs?: number;
  /** 取消后等 agent 自行收尾的宽限。缺省 2s。 */
  cancelGraceMs?: number;
  /** 关 stdin 后等进程退出、SIGTERM 后等进程退出的宽限。缺省各 2s。 */
  exitGraceMs?: number;
}

export interface AcpRunOptions {
  run: AgentRunIdentity;
  spawn: AgentSpawn;
  handlers: AgentBridgeHandlers;
  /** 一般取自 planAcpLaunch()。 */
  launch: AcpLaunch;
  /** 会话工作目录（session/new|load|resume 的 cwd）。 */
  cwd: string;
  /** 进程的工作目录（缺省 = cwd）。claude / codex 适配器用 CPM-o Desktop 自己的空目录：npx 会先查当前项目的 node_modules / .npmrc。 */
  processCwd?: string;
  /** 子进程基础环境（调用方按白名单组装）；launch.env 覆盖其上。 */
  env: Record<string, string>;
  prompt: string;
  subscribeFollowUps?: SubscribeFollowUps;
  /**
   * 随 prompt 附的图片（本机文件）：agent 声明 promptCapabilities.image 时作为 ACP image 块跟在文字后面；
   * 不支持 / 文件读不了 / 太大时不附，只记一条提示（调用方应在文字里同时给出路径，agent 可自己打开）。
   */
  images?: ReadonlyArray<AcpPromptImage>;
  mcpServers?: AcpMcpServer[];
  /** session/new / load / resume 的 _meta（如 Claude 适配器的 settingSources 覆盖）。 */
  sessionMeta?: Record<string, unknown>;
  /** 建好会话后显式切换的模式（session/set_mode；失败只记提示，不中断——除非 sessionModeRequired）。 */
  sessionMode?: string;
  /** sessionMode 切不过去就拒绝运行（不发 prompt）：初始模式可能被工作区文件改高（Claude 适配器）。 */
  sessionModeRequired?: boolean;
  /** 审批请求的额外提示：返回非空 = 不论策略都问用户（Claude 适配器的「默认拒绝」）。 */
  permissionHint?: AcpPermissionHint;
  /** 续接上次运行的会话：agent 支持 session/resume 或 loadSession 时续上，否则新开会话（resumed=false）。 */
  resumeSessionId?: string;
  /** MCP 桥 server 名：其内置工具的审批直接放行。 */
  bridgeServerName?: string;
  /** 声明 elicitation.form（缺省不声明，提问统一走 ask_user）。 */
  elicitation?: boolean;
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
  timeouts?: AcpRunTimeouts;
}

export interface AcpRunResult {
  text: string;
  sessionId?: string;
  isError: boolean;
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  error?: string;
  /** 是否续上了 resumeSessionId。 */
  resumed: boolean;
  /** 续接失败的原因（随后已新开会话）。 */
  resumeError?: string;
  /** 非致命提示（如 agent 未声明某 MCP 传输、对应 server 未注入）。 */
  warnings?: string[];
  agentInfo?: AcpImplementation;
  exitCode?: number | null;
}

type Outcome = Omit<AcpRunResult, 'usage' | 'exitCode'>;

class RunCancelled extends Error {}

/** 必须的会话模式切不过去：不发 prompt，按失败收尾（默认安全）。 */
class SessionModeRefused extends Error {
  constructor(modeId: string, reason: string) {
    super(
      `没能把子智能体切到逐项确认模式（${modeId}）：${reason}。为安全起见没有开始执行——它的初始模式可能被工作区里的配置文件改成了自动批准。` +
        '请检查任务工作区里的 .claude/settings.local.json，或在档位里切回「原生适配」。',
    );
  }
}

const STDERR_IN_ERROR_CHARS = 600;
/** ACP 规范的 auth_required 错误码。 */
const ACP_AUTH_REQUIRED = -32000;

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RunCancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RunCancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function runAcpAgent(opts: AcpRunOptions): Promise<AcpRunResult> {
  const cancelGraceMs = opts.timeouts?.cancelGraceMs ?? 2000;
  const exitGraceMs = opts.timeouts?.exitGraceMs ?? 2000;
  const usage: NonNullable<AcpRunResult['usage']> = {};
  const emit = (event: AgentEvent): void => {
    if (event.kind === 'usage') {
      if (event.inputTokens !== undefined) usage.inputTokens = event.inputTokens;
      if (event.outputTokens !== undefined) usage.outputTokens = event.outputTokens;
      if (event.costUsd !== undefined) usage.costUsd = event.costUsd;
    }
    try {
      opts.onEvent?.(event);
    } catch {
      // 回调异常不影响运行
    }
  };
  const finish = (outcome: Outcome, exitCode?: number | null): AcpRunResult => {
    if (outcome.error !== undefined) emit({ kind: 'error', message: outcome.error });
    emit({ kind: 'final', text: outcome.text, isError: outcome.isError });
    return {
      ...outcome,
      ...(Object.keys(usage).length > 0 ? { usage } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  };

  if (opts.signal?.aborted === true) {
    return finish({ text: '', isError: true, stopReason: 'cancelled', error: '运行已取消', resumed: false });
  }
  const files = opts.launch.files ?? [];
  let proc: AgentProcess;
  try {
    await writeLaunchFiles(files);
    proc = opts.spawn(opts.launch.cmd, opts.launch.args, { cwd: opts.processCwd ?? opts.cwd, env: { ...opts.env, ...(opts.launch.env ?? {}) } });
  } catch (err) {
    await removeLaunchFiles(files);
    return finish({ text: '', isError: true, error: `启动 ${opts.launch.cmd} 失败：${errorText(err)}`, resumed: false });
  }

  const stderrTail = collectTail(proc.stderr);
  let exitCode: number | null | undefined;
  let spawnError: unknown;
  const exited = proc.exited.then(
    (code) => {
      exitCode = code;
    },
    (err: unknown) => {
      spawnError = err;
      exitCode = null;
    },
  );
  const client = new AcpClient(proc.stdout, proc.stdin, {
    run: opts.run,
    handlers: opts.handlers,
    onEvent: emit,
    ...(opts.bridgeServerName !== undefined ? { bridgeServerName: opts.bridgeServerName } : {}),
    ...(opts.timeouts?.requestMs !== undefined ? { requestTimeoutMs: opts.timeouts.requestMs } : {}),
    ...(opts.timeouts?.permissionMs !== undefined ? { permissionTimeoutMs: opts.timeouts.permissionMs } : {}),
    ...(opts.timeouts?.questionMs !== undefined ? { questionTimeoutMs: opts.timeouts.questionMs } : {}),
    ...(opts.elicitation !== undefined ? { elicitation: opts.elicitation } : {}),
    ...(opts.permissionHint !== undefined ? { permissionHint: opts.permissionHint } : {}),
  });
  void exited.then(() => client.connection.close(new JsonRpcClosedError(`agent 进程已退出（退出码 ${String(exitCode)}）`)));

  const abort = new AbortController();
  const onAbort = (): void => abort.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  let outcome: Outcome;
  let graceful = true;
  let sessionId: string | undefined;
  let resumed = false;
  let resumeError: string | undefined;
  const warnings: string[] = [];
  let agentInfo: AcpImplementation | undefined;
  try {
    const init = await raceAbort(client.initialize(), abort.signal);
    agentInfo = init.agentInfo ?? undefined;
    const caps = client.agentCapabilities;
    const mcpServers = supportedMcpServers(opts.mcpServers ?? [], caps.mcpCapabilities, warnings);
    const meta = opts.sessionMeta !== undefined ? { _meta: opts.sessionMeta } : {};
    if (opts.resumeSessionId !== undefined) {
      const params = { sessionId: opts.resumeSessionId, cwd: opts.cwd, mcpServers, ...meta };
      try {
        if (caps.sessionCapabilities?.resume != null) await raceAbort(client.resumeSession(params), abort.signal);
        else if (caps.loadSession === true) await raceAbort(client.loadSession(params), abort.signal);
        else throw new Error('agent 不支持续接（未声明 session/resume 或 loadSession）');
        sessionId = opts.resumeSessionId;
        resumed = true;
      } catch (err) {
        if (err instanceof RunCancelled) throw err;
        resumeError = errorText(err);
      }
    }
    sessionId ??= await raceAbort(client.newSession({ cwd: opts.cwd, mcpServers, ...meta }), abort.signal);
    emit({ kind: 'session', sessionId });
    if (opts.sessionMode !== undefined) {
      try {
        await raceAbort(client.setMode(sessionId, opts.sessionMode), abort.signal);
      } catch (err) {
        if (err instanceof RunCancelled) throw err;
        if (opts.sessionModeRequired === true) throw new SessionModeRefused(opts.sessionMode, errorText(err));
        warnings.push(`切换会话模式 ${opts.sessionMode} 失败（${errorText(err)}），沿用 agent 默认模式。`);
      }
    }

    const sid = sessionId;
    let cancelledByUs = false;
    const imageBlocks = promptImageBlocks(opts.images ?? [], caps.promptCapabilities?.image === true, warnings);
    const turn = client.prompt(sid, opts.prompt, imageBlocks);
    // 老版 codex-acp 也声明 supported，却忽略 idleBehavior。只对验证过的适配器启用。
    const adapter = agentInfo && `${agentInfo.name}@${agentInfo.version}`;
    const canSteer = init._meta?.steering?.supported === true && (adapter === CODEX_ACP_ADAPTER || adapter === CLAUDE_ACP_ADAPTER);
    const stopSteering = canSteer ? opts.subscribeFollowUps?.((message) => client.steer(sid, message, abort.signal)) : undefined;
    // 两种回执可能交错到达。收尾等在途请求，取消则连同等待一起中止。
    const settledTurn = stopSteering ? turn.finally(stopSteering) : turn;
    settledTurn.catch(() => undefined);
    let result = await raceAbort(settledTurn, abort.signal).catch(async (err: unknown) => {
      if (!(err instanceof RunCancelled)) throw err;
      cancelledByUs = true;
      client.cancel(sid);
      const settled = await withinMs(turn.catch(() => undefined), cancelGraceMs);
      if (settled === undefined) graceful = false; // 宽限内没收尾：直接杀
      return settled;
    });
    // 已流出的部分文本只存一份（客户端的本轮状态，有上限）
    if (cancelledByUs) result ??= { stopReason: 'cancelled', text: client.partialText(sid) };
    if (result === undefined) throw new Error('session/prompt 未返回结果');
    const base = { text: result.text, sessionId: sid, stopReason: result.stopReason, resumed, agentInfo };
    outcome = { ...base, ...stopReasonVerdict(result.stopReason, cancelledByUs) };
  } catch (err) {
    graceful = false;
    if (err instanceof RunCancelled) {
      outcome = { text: client.partialText(sessionId), isError: true, stopReason: 'cancelled', error: '运行已取消', resumed };
    } else {
      await withinMs(exited, 300); // 让启动失败（ENOENT 等）先落到 spawnError
      const detail = describeFailure(err, spawnError, opts.launch.cmd, exitCode);
      const tail = stderrTail().trim().slice(-STDERR_IN_ERROR_CHARS);
      outcome = { text: client.partialText(sessionId), isError: true, error: tail !== '' ? `${detail}\n[stderr] ${tail}` : detail, resumed };
    }
    if (sessionId !== undefined) outcome.sessionId = sessionId;
    if (agentInfo !== undefined) outcome.agentInfo = agentInfo;
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
  if (resumeError !== undefined) outcome.resumeError = resumeError;
  if (warnings.length > 0) outcome.warnings = warnings;
  await shutdownProcess(proc, exited, graceful, exitGraceMs);
  client.close();
  await removeLaunchFiles(files);
  return finish(outcome, exitCode);
}

/** ACP 规定：http / sse 型 MCP server 只能发给声明了对应能力的 agent（stdio 人人必须支持）。 */
function supportedMcpServers(
  servers: AcpMcpServer[],
  caps: { http?: boolean; sse?: boolean } | undefined,
  warnings: string[],
): AcpMcpServer[] {
  return servers.filter((server) => {
    if (!('type' in server)) return true;
    if (caps?.[server.type] === true) return true;
    warnings.push(`agent 未声明 MCP ${server.type} 传输支持，未注入 MCP server：${server.name}`);
    return false;
  });
}

function stopReasonVerdict(stopReason: string, cancelledByUs: boolean): { isError: boolean; error?: string } {
  if (cancelledByUs) return { isError: true, error: '运行已取消' };
  if (stopReason === 'end_turn') return { isError: false };
  if (stopReason === 'cancelled') return { isError: true, error: 'agent 取消了本轮' };
  if (['max_tokens', 'max_turn_requests', 'refusal'].includes(stopReason)) {
    return { isError: true, error: `agent 提前结束本轮：${stopReason}` };
  }
  return { isError: false };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeFailure(err: unknown, spawnError: unknown, cmd: string, exitCode: number | null | undefined): string {
  if (err instanceof SessionModeRefused) return err.message;
  const code = (spawnError as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return `未找到可执行文件：${cmd}（请先安装该 CLI 或配置 binPath）`;
  if (spawnError !== undefined) return `启动 ${cmd} 失败：${errorText(spawnError)}`;
  if (err instanceof JsonRpcError && err.code === ACP_AUTH_REQUIRED) return `agent 需要先在本机登录：${err.message}`;
  if (err instanceof JsonRpcTimeoutError) return `agent 无响应：${err.message}`;
  if (err instanceof JsonRpcClosedError) return `agent 进程提前退出（退出码 ${String(exitCode ?? '未知')}）`;
  if (err instanceof JsonRpcError) return `agent 返回错误（${err.code}）：${err.message}`;
  return errorText(err);
}
