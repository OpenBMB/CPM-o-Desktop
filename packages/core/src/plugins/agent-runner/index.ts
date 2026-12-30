/**
 * agent-runner 插件 —— 三方 CLI 子智能体（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh）跑在任务工作区里
 * （architecture.md §9.5 三件套之三；向大脑暴露为 run_agent，同时是 sub-agent 插件的真实实现）。
 *
 * - 档位：代码内置六档 + 用户配置按名覆盖（profiles.ts）；每个 CLI 一个驱动（drivers/）；
 * - 模式：六个内置 CLI 默认都走 acp（桥接层；claude / codex 用钉版本适配器）；原生适配（claude=interactive、codex=headless）
 *   作为备选，档位显式写 mode 才启用；
 * - 权限：用户档位 cautious/standard/hands-off → ask-all/workspace-auto/auto-all（档位 permission 可覆盖），
 *   子智能体的审批 / 提问经 user-prompt 弹卡透传给用户，等待期间暂停超时；
 * - CPM-o Desktop MCP 桥（ask_user / report_progress）按运行发一次性 token 注入；进度节流后进父任务中间消息（kind=subagent）；
 * - 全局并发上限 maxConcurrent（超出排队，排队中可取消）；完整日志落 <workdir>/.cpm-agent/<runId>.jsonl；
 * - 二进制缺失 / 档位未启用 / 策略不允许等一律返回清晰错误结果，不 throw。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  BUS_PRIORITY,
  type AgentAdapterWarmup,
  type AgentRunCancelInfo,
  type AgentRunCancelOptions,
  type AgentRunCancelResult,
  type AgentRunCountsByTask,
  type AgentRunDetail,
  type AgentRunEvent,
  type AgentRunEventType,
  type AgentRunList,
  type AgentRunListQuery,
  type AgentRunOrigin,
  type AgentRunSummary,
  type AgentRunWaiting,
  type LocalAgentScan,
  type LocalAgentScanOptions,
} from '@cpmo/protocol';
import { AGENT_RUNNER_MAX_CONCURRENT, BUS_TOPIC_AGENT_RUNNER } from '../../constants';

/** 本机扫描结果复用窗口（ms）。 */
const LOCAL_SCAN_CACHE_MS = 5_000;
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { processAlive } from '../../services/executor';
import type {} from '../brain';
import type {} from '../user-prompt';
import { ACP_ADAPTERS, adapterProcessCwd, warmAdapter, type AcpAdapterDriver } from './adapters';
import { AGENT_SESSION_ID_RULE, isSafeSessionId } from './argv-safety';
import { AgentMcpBridge } from './bridge';
import { anySignal } from './bridge/signals';
import { AGENT_DRIVERS, type AgentDriverId, type AgentMode } from './drivers';
import { clip } from './drivers/common';
import { scanLocalAgents } from './local-scan';
import {
  agentProfileSchema,
  effectiveAgentProfiles,
  resolveAgentMode,
  resolveAgentPolicy,
  type AgentProfile,
  type ResolvedAgentProfile,
} from './profiles';
import { clipMiddle, formatRunAgentReport, runAgentToolDescription, type RunAgentReport } from './report';
import { RunCatalog } from './run-catalog';
import { RunSecrets } from './run-secrets';
import { AgentRunStore, type AgentRunMeta } from './run-store';
import { finalStatus, liveSummary, RUN_RESULT_STORE_MAX_BYTES, RUN_TASK_TEXT_MAX_CHARS, RUN_TIMELINE_DETAIL, RUN_TIMELINE_KEEP, storedSummary, type LiveRunState } from './run-views';
import { executeAgentRun } from './runner';
import { createUserHandlers, type RunWaitHandle } from './user-handlers';
import { resolveWorkdir, RunCancelledError, RunSlots } from './slots';
import type { AgentBridgeHandlers, AgentEvent, AgentRunIdentity, SubscribeFollowUps } from './types';

declare module 'cordis' {
  interface Context {
    agentRunner: AgentRunnerCenter;
  }
}

export const AGENT_PROFILE_CLAUDE = 'claude';
export const AGENT_PROFILE_CODEX = 'codex';

/** 进度消息节流间隔与单条上限。 */
const PROGRESS_INTERVAL_MS = 2_000;
const PROGRESS_NOTE_CHARS = 200;
/** 运行事件（agent_run.event）里 progress 帧的尾沿合并窗口：同一运行 1s 内只留最后一帧。 */
const RUN_EVENT_MERGE_MS = 1_000;

export const agentRunnerConfigSpec = defineConfigSpec({
  namespace: 'agent-runner',
  label: '子智能体（三方 CLI）',
  description: '子智能体（内部名 agent-runner）：把三方 CLI agent（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh）跑在任务工作区里，提问与审批透传给你。',
  schema: z.object({
    defaultProfile: z.string().min(1),
    profiles: z.record(agentProfileSchema),
    maxConcurrent: z.number().int().min(1).max(16),
  }),
  defaults: {
    defaultProfile: AGENT_PROFILE_CLAUDE,
    profiles: {} as Record<string, AgentProfile>,
    maxConcurrent: AGENT_RUNNER_MAX_CONCURRENT,
  },
  uiHints: {
    defaultProfile: { label: '默认档位', help: 'run_agent 未指定 profile 时使用。', tier: 'common' },
    profiles: {
      label: '档位覆盖',
      help:
        '按名覆盖内置六档（claude / codex / grok / opencode / openhands / dsh）或新增自定义档位。每档可写：enabled、binPath、' +
        'mode（缺省 acp；原生适配备选：claude 写 interactive、codex 写 headless）、model、permission（inherit / ask-all / workspace-auto / auto-all）、timeoutMs、' +
        'extraArgs、env（显式环境变量，值按密钥脱敏）、driver（自定义档位用）。只写要改的字段，例：{"codex":{"enabled":true}}。',
      tier: 'advanced',
    },
    maxConcurrent: { label: '并发上限', help: '同时运行的子智能体上限（全局），超出的排队等待。', tier: 'common' },
  },
});

export interface AgentRunResult extends RunAgentReport {
  taskId: string;
  /** 本次子智能体运行 id（日志文件名）。 */
  runId?: string;
  /** executor 审计运行 id。 */
  execRunId?: string;
  /** workdir 的绝对路径。 */
  workdirAbs?: string;
  killed?: 'timeout' | 'cancelled';
}

export interface AgentRunOptions {
  taskId?: string;
  sessionId?: string;
  /** 任务工作区内的相对子目录（自动创建；并行运行应各用各的）。 */
  workdir?: string;
  /** 续接上一次运行的会话。 */
  resumeSessionId?: string;
  /** 支持运行中追加的 ACP 适配器在发出 prompt 后订阅。 */
  subscribeFollowUps?: SubscribeFollowUps;
  /** 外部取消（工具上下文的中止信号等）。 */
  signal?: AbortSignal;
  /** 任务正文的展示版（列表 / 详情 / 入库用；不含 run_agent 自动补在前面的运行时上下文）。缺省用 task。 */
  displayTask?: string;
  /** 委派上下文（大脑第几轮、run_agent 的 tool_call id、父任务）：进运行身份与入库 meta，界面据此说「第 N 轮委派」。 */
  origin?: AgentRunOrigin;
  /**
   * 外部工作区（coding 前台：用户登记的真实目录 / 它的 worktree）：取代任务工作区作为工作目录根。
   * runDir = 运行日志与一次性配置目录（放在 CPM-o Desktop 数据目录里，不写进用户仓库）。
   * 用户登记的目录视为受信：不做「工作区里有自动执行的项目配置」启动前拦截（那是给沙盒工作区防子智能体互相投毒的）。
   * 同一目录已有子智能体在跑时直接拒绝（不像任务工作区那样自动分子目录）；shared=true 时不拒：调用方自己排过队、
   * 明确允许同目录并行（coding 前台：同一文件夹里不同 agent 各做各的，2026-12-08 用户决定）。
   */
  workspace?: { root: string; runDir: string; shared?: boolean };
  /** 覆盖用户权限档位（coding 工作区可单独设档；缺省跟随「设置 › 权限」）。 */
  permissionTier?: string;
  /**
   * 随任务附的图片（本机文件，coding 前台：用户拍的照片）：ACP 模式下 agent 声明支持图片时作为 image 块跟在任务正文后面；
   * 原生 CLI 模式 / 不支持图片的 agent 不附（调用方要在任务正文里写上路径，agent 自己打开）。
   */
  images?: Array<{ path: string; mimeType: string }>;
}

/** 档位视图（设置页 / 就绪清单 / run_agent 描述用）。 */
export interface AgentProfileView extends ResolvedAgentProfile {
  label: string;
  /** 按能力判定后的实际模式。 */
  effectiveMode: AgentMode;
  modeNotes: string[];
}

/** 进程内的一次运行：可见状态（LiveRunState，列表 / 详情用）+ 运行控制面。cwd = 子智能体的工作目录（审批时判定「越出工作区」）。 */
interface ActiveRun extends LiveRunState {
  pause?: () => () => void;
  abort: AbortController;
  lastNoteAt: number;
  pendingNote?: string;
  /** 待发的那条来自子智能体主动 report_progress（运行结束时也补发，不丢）。 */
  pendingExplicit?: boolean;
  timer?: NodeJS.Timeout;
  /** 本次运行的密钥登记（进度消息上总线 / 进父任务前抹掉）。 */
  secrets: RunSecrets;
  /** 本运行开着的 user-prompt 卡片（单独停止时当场撤回）。 */
  promptIds: Set<string>;
  waitSeq: number;
  /** 取消的范围：run=单独停止（所属任务照常）；task=所属后台任务被停止；shutdown=CPM-o Desktop 关停。 */
  cancelScope?: 'run' | 'task' | 'shutdown';
  /** 结束状态已落库（关停时提前落，之后不再重复写）。 */
  persisted?: boolean;
  /** 还没收到 tool_end 的工具调用（键 = callId，没有 callId 时按序号）→ 工具名；最后一个即 currentTool。 */
  openTools: Map<string, string>;
  /** 最近一次运行事件帧的时刻（progress 帧按它做 1s 尾沿合并）。 */
  lastEventAt: number;
  /** 待发的合并 progress 帧。 */
  eventTimer?: NodeJS.Timeout;
  /** 落库的结束状态（finished 帧在库不可用时的兜底）。 */
  finalState?: { status: AgentRunSummary['status']; endedAt: number; error?: string };
  /** finished 帧已发（关停时提前发过，进程收尾再到这里不重复）。 */
  finishedEmitted?: boolean;
}

/** 单独停止 → run_agent 结果里的说明（所属任务没停，告诉大脑接下来怎么办）。 */
function cancelledText(cancel: AgentRunCancelInfo, started: boolean): string {
  const reason = cancel.reason !== undefined && cancel.reason !== '' ? `；原因：${cancel.reason}` : '';
  return (
    `子智能体被单独停止（发起：${cancel.by}${reason}）${started ? '' : '，还没开始运行（排队中出队）'}。所属后台任务没有停：` +
    '可以换个做法继续；要接着它已做的部分干，用 run_agent 的 resume_session_id（见 session_id）并沿用同一 workdir。'
  );
}

export class AgentRunnerCenter extends ConfigurablePlugin<typeof agentRunnerConfigSpec.schema> {
  private readonly slots = new RunSlots(() => this.config.maxConcurrent);
  private readonly active = new Map<string, ActiveRun>();
  /** 在用的工作目录 → 正在用它的运行数（coding 前台的 shared 工作区可能同时有几个）。 */
  private readonly busyDirs = new Map<string, number>();
  /** 运行生命周期事件的订阅者（admin-server 广播 agent_run.event）。 */
  private readonly runListeners = new Set<(event: AgentRunEvent) => void>();
  /** 已关停（库随后关闭）：之后进程收尾时的进度 / 结束状态不再写库。 */
  private disposed = false;
  /** 运行记录（executor_runs 的 agent_* 列）。 */
  private readonly store = new AgentRunStore(
    () => (this.disposed ? undefined : this.ctx.sqlite?.db),
    (message) => this.ctx.logger?.warn?.('agent-runner：%s', message),
  );
  private readonly catalog = new RunCatalog({
    live: () => this.active.values(),
    liveRun: (runId) => this.active.get(runId),
    queueAhead: (runId) => this.slots.queueAhead(runId),
    store: this.store,
    labelOf: (profile) => this.labelOf(profile),
    subtaskIds: (taskId) => this.ctx.brain?.subtasksOf(taskId).map((task) => task.id) ?? [],
    maxConcurrent: () => this.config.maxConcurrent,
    stop: (runId, cancel) => this.stopRun(runId, cancel),
    requestOf: (taskId) => this.requestOf(taskId),
  });
  private bridge: AgentMcpBridge | undefined;
  /** 适配器预热（每个适配器同时只跑一个；结果留到下次预热 / 重启）。 */
  private readonly warmups = new Map<AcpAdapterDriver, { job: AgentAdapterWarmup; abort: AbortController; done: Promise<void> }>();
  readonly handlers: AgentBridgeHandlers = createUserHandlers({
    userPrompt: () => this.ctx.userPrompt,
    runCwd: (runId) => this.active.get(runId)?.cwd,
    pauseRun: (runId) => this.active.get(runId)?.pause?.(),
    note: (runId, text) => this.noteProgress(runId, text, 'immediate'),
    progress: (runId, note) => this.noteProgress(runId, note, 'explicit'),
    waitFor: (runId, wait) => this.waitFor(runId, wait),
  });

  constructor(ctx: Context) {
    super(ctx, agentRunnerConfigSpec);
    // 任务级取消（brain.cancel / sub-agent.stop 都经 executor.cancelTask）：撤排队、收回挂起的提问
    const offTaskCancel = ctx.executor.onTaskCancel((taskId) => this.cancelTask(taskId));
    ctx.on('dispose', offTaskCancel);
    // 补列 + 把上次 CPM-o Desktop 意外退出时还没结束的运行如实标成「意外中断」（登记宿主还活着的 = 另一个实例，不动）
    if (this.store.ensureSchema()) {
      const marked = this.store.sweepInterrupted(() => false, processAlive);
      if (marked > 0) ctx.logger?.warn?.('agent-runner：上次 CPM-o Desktop 意外退出时有 %d 个子智能体没有正常结束，已标成「意外中断」', marked);
    }
    ctx.on('dispose', async () => {
      // 关停：先把结束状态落库（库此时还开着；进程收尾是异步的，等它们写库时库可能已关）
      const now = Date.now();
      for (const run of this.active.values()) {
        run.cancel ??= { by: 'CPM-o Desktop 关停', at: now };
        run.cancelScope ??= 'shutdown';
        const error = '子智能体随 CPM-o Desktop 关停一起停止。';
        this.store.finish(run.identity.runId, { status: 'cancelled', endedAt: now, error, meta: this.metaOf(run) });
        run.persisted = true;
        run.finalState = { status: 'cancelled', endedAt: now, error };
        // 客户端此刻多半还连着：如实推一帧 finished（重启后才标 interrupted 的那条路没有帧，靠界面重连对账）
        this.emitFinished(run);
      }
      this.disposed = true;
      for (const run of this.active.values()) run.abort.abort();
      for (const warmup of this.warmups.values()) warmup.abort.abort();
      await Promise.allSettled([...this.warmups.values()].map((warmup) => warmup.done));
      await this.bridge?.stop().catch(() => undefined);
    });
  }

  /**
   * 预热 claude / codex 的 ACP 适配器（下载进 npx 缓存 + 握手验证）：立即返回任务状态，进行中的不重复起；进度 / 结果经 adapterWarmup 读。
   * 用户在设置页点「预热适配器」时调（不会自动下载）。
   */
  warmAdapter(driver: AcpAdapterDriver): AgentAdapterWarmup {
    const current = this.warmups.get(driver);
    if (current?.job.state === 'running') return { ...current.job };
    const abort = new AbortController();
    const job: AgentAdapterWarmup = { state: 'running', phase: 'checking', startedAt: Date.now() };
    const executor = this.ctx.executor;
    const done = warmAdapter(driver, {
      cwd: adapterProcessCwd(executor.workspacesRoot),
      signal: abort.signal,
      onProgress: (progress) => {
        if (job.state !== 'running') return;
        job.phase = progress.phase;
        if (progress.bytes !== undefined) job.bytes = progress.bytes;
        if (progress.percent !== undefined) job.percent = progress.percent;
      },
    }).then((result) => {
      job.state = result.ok ? 'ok' : 'failed';
      delete job.phase;
      job.finishedAt = Date.now();
      job.durationMs = result.durationMs;
      job.downloaded = result.downloaded;
      job.message = result.message;
      if (result.detail !== undefined && result.detail !== '') job.detail = result.detail;
      if (!result.ok && result.reason !== undefined) job.reason = result.reason;
      if (result.ok) {
        delete job.percent;
        delete job.bytes;
      }
      this.ctx.logger?.info?.('agent-runner 适配器预热 %s：%s', ACP_ADAPTERS[driver].spec, result.message);
      try {
        this.ctx.bus.publish({
          topic: BUS_TOPIC_AGENT_RUNNER,
          priority: BUS_PRIORITY.LOW,
          summary: `适配器预热${result.ok ? '完成' : '失败'}：${ACP_ADAPTERS[driver].label}`.slice(0, 80),
          source: 'agent-runner',
        });
      } catch {
        // 旁路纪律：总线失败不影响预热结果
      }
    }).catch((error: unknown) => {
      // warmAdapter 本身不 reject；兜底防任务永远停在「进行中」
      job.state = 'failed';
      delete job.phase;
      job.finishedAt = Date.now();
      job.reason = 'unknown';
      job.message = `预热异常：${String(error).slice(0, 200)}`;
    });
    this.warmups.set(driver, { job, abort, done });
    return { ...job };
  }

  /** 最近一次预热的状态（副本；没预热过 undefined）。 */
  adapterWarmup(driver: AcpAdapterDriver): AgentAdapterWarmup | undefined {
    const job = this.warmups.get(driver)?.job;
    return job !== undefined ? { ...job } : undefined;
  }

  /** 生效档位（内置 + 覆盖）及按能力判定的实际模式（按当前用户权限档位）。 */
  profiles(): AgentProfileView[] {
    const tier = this.permissionTier();
    return effectiveAgentProfiles(this.config.profiles).map((profile) => {
      const resolution = resolveAgentMode(profile, resolveAgentPolicy(profile, tier));
      return { ...profile, label: AGENT_DRIVERS[profile.driver].label, effectiveMode: resolution.mode, modeNotes: resolution.notes };
    });
  }

  /** run_agent 的工具描述（按已启用档位动态生成）。 */
  toolDescription(): string {
    const enabled = this.enabled ? this.profiles().filter((profile) => profile.enabled) : [];
    return runAgentToolDescription(
      enabled.map((profile) => ({ name: profile.name, driver: profile.driver, mode: profile.effectiveMode })),
      this.config.defaultProfile,
    );
  }

  /** 跑一个子智能体。二进制缺失等一律返回清晰错误结果（不 throw）。 */
  async run(task: string, profileName?: string, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    const name = profileName ?? this.config.defaultProfile;
    const taskId = options.taskId ?? `agent_${randomUUID().slice(0, 8)}`;
    const fail = (error: string, extra: Partial<AgentRunResult> = {}): AgentRunResult => ({ ok: false, profile: name, taskId, exitCode: null, durationMs: 0, error, ...extra });
    if (!this.enabled) return fail(this.disabledNotice());
    const profile = effectiveAgentProfiles(this.config.profiles).find((item) => item.name === name);
    if (profile === undefined) {
      const enabled = this.profiles().filter((item) => item.enabled).map((item) => item.name);
      return fail(`未知 agent 档位：${name}（已启用：${enabled.join('、') || '无'}；「能力」页 › 子智能体 › 设置（档位覆盖） 可新增）`);
    }
    if (!profile.enabled) return fail(`agent 档位未启用：${name}（「能力」页 › 子智能体 可开启）`, { driver: profile.driver });
    if (profile.binPath.trim() === '') return fail(`agent 档位 ${name} 没有配置 binPath`, { driver: profile.driver });
    const executor = this.ctx.executor;
    if (!executor) return fail('executor service 未装配，无法运行 agent');
    const policy = resolveAgentPolicy(profile, options.permissionTier ?? this.permissionTier());
    const resolution = resolveAgentMode(profile, policy);
    const base = { driver: profile.driver, mode: resolution.mode, policy };
    if (resolution.refuse !== undefined) return fail(resolution.refuse, base);
    // 第二层校验（第一层在 run_agent 参数 schema）：resume_session_id 会进各家 CLI 的 argv，绝不能被当成选项
    if (options.resumeSessionId !== undefined && !isSafeSessionId(options.resumeSessionId)) {
      return fail(`resume_session_id 不合法（${AGENT_SESSION_ID_RULE}）：${clip(JSON.stringify(options.resumeSessionId), 80)}`, base);
    }

    const external = options.workspace;
    const workspace = external?.root ?? executor.workspaceDir(taskId);
    const workdir = resolveWorkdir(workspace, options.workdir);
    if (!workdir.ok) return fail(workdir.error, base);
    const runId = `ar_${randomUUID().slice(0, 8)}`;
    const notes = [...resolution.notes];
    let cwd = workdir.dir;
    let rel = workdir.rel;
    if (external !== undefined && external.shared !== true && this.busyDirs.has(cwd)) {
      return fail(`这个目录里已经有一个子智能体在跑（${cwd}），等它结束再来，或给工作区开 worktree 隔离。`, base);
    }
    if (external === undefined && options.workdir === undefined && this.busyDirs.has(cwd)) {
      // 同一工作区已有子智能体在跑：自动分开目录，免得互相改同一批文件
      const isolated = resolveWorkdir(workspace, `agent-${runId.slice(3)}`);
      if (isolated.ok) {
        cwd = isolated.dir;
        rel = isolated.rel;
        notes.push(`任务工作区根目录已有子智能体在跑，本次自动改用 workdir=${rel}。`);
      }
    }
    // 同步占住工作目录（排队中也算），免得并发的下一个运行在 await 间隙里挑中同一目录
    this.busyDirs.set(cwd, (this.busyDirs.get(cwd) ?? 0) + 1);
    const identity: AgentRunIdentity = {
      runId,
      taskId,
      profile: name,
      policy,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.origin !== undefined ? { origin: options.origin } : {}),
    };
    const secrets = new RunSecrets();
    for (const value of Object.values(profile.env)) secrets.add(value);
    const createdAt = Date.now();
    const run: ActiveRun = {
      identity,
      state: 'queued',
      label: AGENT_DRIVERS[profile.driver].label,
      driver: profile.driver,
      mode: resolution.mode,
      policy,
      createdAt,
      task: Array.from(secrets.redact(options.displayTask ?? task)).slice(0, RUN_TASK_TEXT_MAX_CHARS).join(''),
      workdir: rel,
      cwd,
      logPath: path.join(external?.runDir ?? path.join(cwd, '.cpm-agent'), `${runId}.jsonl`),
      ...(options.resumeSessionId !== undefined ? { resumedFrom: options.resumeSessionId } : {}),
      timeline: [],
      waiting: new Map(),
      textTail: '',
      stats: { toolCalls: 0, toolErrors: 0, notes: 0 },
      abort: new AbortController(),
      lastNoteAt: 0,
      secrets,
      promptIds: new Set(),
      waitSeq: 0,
      openTools: new Map(),
      lastEventAt: 0,
    };
    this.active.set(runId, run);
    // 受理即落库（排队中也算）：CLI 进程起来后 executor 的审计按同一 id 写进这一行
    this.store.insertAccepted({
      runId,
      taskId,
      profile: name,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      task: run.task,
      workdir: rel,
      workdirAbs: cwd,
      createdAt,
      placeholderCmd: `run_agent ${name}（${run.label}，进程还没启动）`,
      meta: this.metaOf(run),
    });
    this.emitLive('queued', run);
    const merged = anySignal([options.signal, run.abort.signal]);
    const signal = merged.signal;
    let release: (() => void) | undefined;
    let result: AgentRunResult;
    try {
      release = await this.slots.acquire(
        taskId,
        signal,
        (ahead) => this.noteProgress(runId, `排队中：前面还有 ${ahead} 个子智能体（并发上限 ${this.config.maxConcurrent}）`, 'immediate'),
        runId,
      );
      run.state = 'running';
      run.startedAt = Date.now();
      this.store.markRunning(runId, run.startedAt);
      this.emitLive('started', run);
      this.noteProgress(runId, `开始：${AGENT_DRIVERS[profile.driver].label}（${resolution.mode}）`, 'immediate');
      const outcome = await executeAgentRun({
        executor,
        profile,
        mode: resolution.mode,
        policy,
        identity,
        task,
        cwd,
        workspaceRoot: workspace,
        ...(external !== undefined ? { runDir: external.runDir, trustedWorkspace: true } : {}),
        handlers: this.handlers,
        onEvent: (event) => this.onRunEvent(runId, event),
        registerPause: (pause) => {
          run.pause = pause;
        },
        signal,
        secrets: run.secrets,
        bridge: this.mcpBridge(),
        ...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
        ...(options.images !== undefined && options.images.length > 0 ? { images: options.images } : {}),
        ...(options.subscribeFollowUps !== undefined ? { subscribeFollowUps: options.subscribeFollowUps } : {}),
      });
      result = {
        ...base,
        ok: outcome.ok,
        profile: name,
        taskId,
        runId,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        resultText: outcome.text,
        workdir: rel,
        workdirAbs: cwd,
        logPath: outcome.logPath,
        notes: [...notes, ...outcome.notes].map((note) => run.secrets.redact(note)),
        ...(outcome.execRunId !== undefined ? { execRunId: outcome.execRunId } : {}),
        ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
        ...(outcome.error !== undefined ? { error: run.secrets.redact(outcome.error) } : {}),
        ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
        ...(outcome.killed !== undefined ? { killed: outcome.killed } : {}),
      };
    } catch (error) {
      result =
        error instanceof RunCancelledError
          ? fail(`子智能体${error.message}。`, { ...base, runId, killed: 'cancelled', workdir: rel, workdirAbs: cwd })
          : fail(`子智能体运行异常：${String(error).slice(0, 300)}`, { ...base, runId, workdir: rel, workdirAbs: cwd });
    } finally {
      merged.dispose();
      release?.();
      const users = (this.busyDirs.get(cwd) ?? 1) - 1;
      if (users > 0) this.busyDirs.set(cwd, users);
      else this.busyDirs.delete(cwd);
      if (run.timer !== undefined) clearTimeout(run.timer);
      // 子智能体主动上报的最后一句进度不丢（工具调用之类的过程摘要到这里已过时，直接丢）
      if (run.pendingNote !== undefined && run.pendingExplicit === true) this.publishProgress(run.identity, run.pendingNote);
    }
    // 被单独停止：如实告诉所属任务是谁、为什么停的（任务本身没停，大脑接着干）
    if (run.cancel !== undefined && run.cancelScope === 'run' && !result.ok) result = { ...result, killed: 'cancelled', error: cancelledText(run.cancel, run.startedAt !== undefined) };
    this.persistFinish(run, result, options.signal?.aborted === true);
    // finished 帧用库里的行（与 GET /agent-runner/runs/:id 完全一致）；库不可用时按进程内状态兜底
    this.emitFinished(run);
    // 结束状态先落库、再从登记里摘掉：列表永远在两边之一看得到它（摘早了会被当成「登记宿主不在」标成中断）
    this.active.delete(runId);
    return result;
  }

  /** 订阅运行生命周期事件（queued / started / progress / waiting / finished）；返回退订函数。 */
  subscribeRuns(listener: (event: AgentRunEvent) => void): () => void {
    this.runListeners.add(listener);
    return () => {
      this.runListeners.delete(listener);
    };
  }

  /** 进行中（含排队中）的子智能体运行（诊断 / 界面用）。 */
  activeRuns(): Array<AgentRunIdentity & { cwd: string }> {
    return [...this.active.values()].map((run) => ({ ...run.identity, cwd: run.cwd }));
  }

  /** 撤掉某任务排队中的运行，收回其挂起的提问。 */
  cancelTask(taskId: string): void {
    const now = Date.now();
    for (const run of this.active.values()) {
      if (run.identity.taskId !== taskId) continue;
      run.cancel ??= { by: '所属后台任务被停止', at: now };
      run.cancelScope ??= 'task';
    }
    this.slots.cancelTask(taskId);
    for (const run of this.active.values()) if (run.identity.taskId === taskId) run.abort.abort();
  }

  /** 运行列表：排队中 / 运行中（跨会话、跨后台任务）+ 最近结束（含旧版记录与上次意外中断的运行）。 */
  listRuns(query: AgentRunListQuery = {}): AgentRunList {
    return this.catalog.list(query);
  }

  /** 单次运行详情（没有这个 run_id 返回 undefined）。 */
  getRun(runId: string): AgentRunDetail | undefined {
    return this.catalog.get(runId);
  }

  /** 只停这一个子智能体（不连带停所属的后台任务；它的 run_agent 拿到「被单独停止」）。by / reason 记进运行记录。 */
  cancelRun(runId: string, options: AgentRunCancelOptions): AgentRunCancelResult {
    return this.catalog.cancel(runId, options);
  }

  /** 按所属任务聚合的运行计数（任务列表徽标）。 */
  countsByTask(): AgentRunCountsByTask {
    return this.catalog.countsByTask();
  }

  /** 最近一次本机扫描（同参数 LOCAL_SCAN_CACHE_MS 内复用，免得大脑并行调两次各扫一遍）。 */
  private localScanCache = new Map<string, { at: number; pending: Promise<LocalAgentScan> }>();

  /**
   * 扫本机正在运行的 CLI 进程（不限 CPM-o Desktop 派出的）：进程表 + Claude Code / Codex 自己的会话登记。
   * 缺省只扫启用的档位（用户要求「打开开关的都支持」）；指名 profile 时该档位未启用也扫。只能看，不能从这里停。
   */
  scanLocal(options: LocalAgentScanOptions = {}): Promise<LocalAgentScan> {
    const key = JSON.stringify([options.profile ?? '', options.includeDisabled === true, options.limit ?? 0]);
    const now = Date.now();
    const cached = this.localScanCache.get(key);
    if (cached !== undefined && now - cached.at < LOCAL_SCAN_CACHE_MS) return cached.pending;
    const profiles = this.profiles().map((view) => ({ name: view.name, label: view.label, driver: view.driver, binPath: view.binPath, enabled: view.enabled }));
    const pending = scanLocalAgents(profiles, options).catch((error: unknown) => {
      this.localScanCache.delete(key);
      throw error;
    });
    this.localScanCache.set(key, { at: now, pending });
    return pending;
  }

  private stopRun(runId: string, cancel: AgentRunCancelInfo): void {
    const run = this.active.get(runId);
    if (run === undefined || run.cancel !== undefined) return;
    run.cancel = cancel;
    run.cancelScope = 'run';
    const reason = cancel.reason !== undefined ? `；原因：${cancel.reason}` : '';
    this.ctx.logger?.info?.('agent-runner 单独停止 %s（%s，所属任务 %s）：发起 %s%s', runId, run.identity.profile, run.identity.taskId, cancel.by, reason);
    this.noteProgress(runId, `被单独停止（发起：${cancel.by}${reason}）`, 'immediate');
    // 排队中的随信号出队；运行中的走取消链路（ACP session/cancel → 进程组 SIGINT → SIGTERM → SIGKILL）
    run.abort.abort();
    // 挂起的提问卡 / 授权卡当场撤回（MCP ask_user 的卡要等进程收尾才撤，这里不等）
    for (const promptId of [...run.promptIds]) this.ctx.userPrompt?.cancel(promptId);
  }

  private waitFor(runId: string, wait: { kind: 'question' | 'approval'; text: string }): RunWaitHandle | undefined {
    const run = this.active.get(runId);
    if (run === undefined) return undefined;
    run.waitSeq += 1;
    const key = run.waitSeq;
    const entry: AgentRunWaiting = { kind: wait.kind, text: clip(run.secrets.redact(wait.text).replace(/\s+/g, ' ').trim(), 200), since: Date.now() };
    run.waiting.set(key, entry);
    this.emitLive('waiting', run);
    let promptId: string | undefined;
    return {
      prompt: (id) => {
        promptId = id;
        entry.promptId = id;
        run.promptIds.add(id);
        // 卡片 id 补上后再推一帧：界面「去回答」要靠 waiting.promptId 找到卡
        this.emitLive('waiting', run);
      },
      done: () => {
        run.waiting.delete(key);
        if (promptId !== undefined) run.promptIds.delete(promptId);
        if (this.active.get(runId) === run) this.emitLive('waiting', run);
      },
    };
  }

  /** 档位名 → 展示名（档位已删 / 旧行推断的档位按驱动名找）。 */
  private labelOf(profile: string): string {
    const found = effectiveAgentProfiles(this.config.profiles).find((item) => item.name === profile);
    const driver = found?.driver ?? (profile in AGENT_DRIVERS ? (profile as AgentDriverId) : undefined);
    return driver !== undefined ? AGENT_DRIVERS[driver].label : profile;
  }

  private metaOf(run: ActiveRun, extra: Partial<AgentRunMeta> = {}): AgentRunMeta {
    return {
      label: run.label,
      driver: run.driver,
      mode: run.mode,
      policy: run.policy,
      workdirAbs: run.cwd,
      logPath: run.logPath,
      ...(run.resumedFrom !== undefined ? { resumedFrom: run.resumedFrom } : {}),
      ...(run.cancel !== undefined ? { cancel: run.cancel } : {}),
      ...(run.timeline.length > 0 ? { timeline: run.timeline.slice(-RUN_TIMELINE_DETAIL) } : {}),
      ...(run.identity.origin !== undefined ? { origin: run.identity.origin } : {}),
      stats: { ...run.stats },
      ...extra,
    };
  }

  /** 结束状态落库（关停时已提前落过的跳过）。 */
  private persistFinish(run: ActiveRun, result: AgentRunResult, externallyAborted: boolean): void {
    if (run.persisted === true) return;
    run.persisted = true;
    const text = result.resultText ?? '';
    const stored = text !== '' ? clipMiddle(text, RUN_RESULT_STORE_MAX_BYTES) : undefined;
    const status = finalStatus(result, externallyAborted || run.abort.signal.aborted);
    const endedAt = Date.now();
    run.finalState = { status, endedAt, ...(result.error !== undefined ? { error: result.error } : {}) };
    this.store.finish(run.identity.runId, {
      status,
      endedAt,
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      ...(stored !== undefined ? { result: stored } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.sessionId !== undefined ? { agentSessionId: result.sessionId } : {}),
      meta: this.metaOf(run, {
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
        ...(result.notes !== undefined && result.notes.length > 0 ? { notes: [...new Set(result.notes)].slice(0, 20) } : {}),
        ...(stored !== undefined && stored !== text ? { resultTruncated: true } : {}),
      }),
    });
  }

  /** 格式化给大脑的 run_agent 结果（≤8KB）。 */
  formatForBrain(result: AgentRunResult): string {
    return formatRunAgentReport(result);
  }

  // ─── 内部：MCP 桥 / 权限档位 / 回调 ──────────────────────────

  private mcpBridge(): AgentMcpBridge {
    this.bridge ??= new AgentMcpBridge(this.handlers, {
      onError: (error) => this.ctx.logger?.warn?.('agent-runner MCP 桥：%s', String(error)),
    });
    return this.bridge;
  }

  private permissionTier(): string | undefined {
    const prompt = this.ctx.userPrompt;
    if (prompt === undefined || !prompt.enabled) return 'hands-off'; // 权限中心缺席 / 停用 = 不问（与大脑授权门同口径）
    return prompt.tier;
  }

  private onRunEvent(runId: string, event: AgentEvent): void {
    const run = this.active.get(runId);
    if (run === undefined) return;
    switch (event.kind) {
      case 'text':
        run.textTail = `${run.textTail}${event.text}`.slice(-400);
        this.noteProgress(runId, `说：${run.textTail.slice(-150)}`);
        return;
      case 'tool_start': {
        run.textTail = '';
        run.stats.toolCalls += 1;
        run.openTools.set(event.callId ?? `#${run.stats.toolCalls}`, event.name);
        run.currentTool = event.name;
        this.noteProgress(runId, `调用 ${event.name}${event.input !== undefined && event.input !== '' ? `：${event.input}` : ''}`);
        this.emitProgress(run); // 进度句被 ≥2s 节流，但「正在哪个工具」要尽快到界面（1s 合并）
        return;
      }
      case 'tool_end': {
        if (event.isError === true) run.stats.toolErrors += 1;
        this.closeTool(run, event);
        this.emitProgress(run);
        return;
      }
      case 'plan':
        this.noteProgress(runId, `计划：${event.steps.slice(0, 6).join(' → ')}`);
        return;
      case 'error':
        this.noteProgress(runId, `出错：${event.message}`, 'immediate');
        return;
      case 'status':
        this.noteProgress(runId, event.text, 'immediate');
        return;
      default:
        return;
    }
  }

  /**
   * 进度：节流 ≥2s（窗口内只留最新一条，窗口到点补发），每条 ≤200 字。
   * immediate = 状态转变（开始 / 排队 / 等你回答 / 出错）立即发；explicit = 子智能体主动 report_progress（节流，结束时补发）。
   */
  private noteProgress(runId: string, note: string, mode: 'immediate' | 'throttled' | 'explicit' = 'throttled'): void {
    const run = this.active.get(runId);
    if (run === undefined) return;
    // 进度消息进父任务消息流与总线：先抹掉密钥（工具参数里可能带着档位 env / 继承的 provider key）
    const text = clip(run.secrets.redact(note).replace(/\s+/g, ' ').trim(), PROGRESS_NOTE_CHARS);
    if (text === '') return;
    const wait = run.lastNoteAt + PROGRESS_INTERVAL_MS - Date.now();
    if (mode === 'immediate' || wait <= 0) {
      if (run.timer !== undefined) clearTimeout(run.timer);
      run.timer = undefined;
      // 状态转变插队时，先把还没发的主动上报补上（不丢子智能体自己说的进度）
      if (run.pendingExplicit === true && run.pendingNote !== undefined) this.publishProgress(run.identity, run.pendingNote);
      run.pendingNote = undefined;
      run.pendingExplicit = undefined;
      run.lastNoteAt = Date.now();
      this.publishProgress(run.identity, text);
      return;
    }
    // 主动上报的进度不被随后的过程摘要（工具调用 / 文本）挤掉
    if (run.pendingExplicit !== true || mode === 'explicit') {
      run.pendingNote = text;
      run.pendingExplicit = mode === 'explicit';
    }
    run.timer ??= setTimeout(() => {
      run.timer = undefined;
      const pending = run.pendingNote;
      run.pendingNote = undefined;
      run.pendingExplicit = undefined;
      if (pending !== undefined && this.active.get(runId) === run) {
        run.lastNoteAt = Date.now();
        this.publishProgress(run.identity, pending);
      }
    }, wait);
    run.timer.unref?.();
  }

  /** tool_end：按 callId 摘掉对应的 tool_start；没有 callId 的驱动按名字摘最近一个；都没有就摘最近一个。 */
  private closeTool(run: ActiveRun, event: { callId?: string; name?: string }): void {
    if (event.callId !== undefined && run.openTools.has(event.callId)) {
      run.openTools.delete(event.callId);
    } else {
      const keys = [...run.openTools.keys()].reverse();
      const key = event.name !== undefined ? keys.find((item) => run.openTools.get(item) === event.name) : keys[0];
      if (key !== undefined) run.openTools.delete(key);
    }
    const names = [...run.openTools.values()];
    run.currentTool = names[names.length - 1];
  }

  private publishProgress(run: AgentRunIdentity, text: string): void {
    // 进度时间线（agent_run_detail）+ 库里的最新一条（重启后「意外中断前最后在干什么」）
    const live = this.active.get(run.runId);
    if (live !== undefined) {
      const at = Date.now();
      live.timeline.push({ at, text });
      if (live.timeline.length > RUN_TIMELINE_KEEP) live.timeline.splice(0, live.timeline.length - RUN_TIMELINE_KEEP);
      live.stats.notes += 1;
      this.store.noteProgress(run.runId, text, at);
    }
    try {
      // 带上 runId：父任务消息流里这条进度属于哪次运行（界面把它折进对应子行）
      this.ctx.brain?.publishSubagentMessage(run.taskId, `[子 Agent ${run.profile}] ${text}`, { runId: run.runId, profile: run.profile });
    } catch {
      // 旁路纪律
    }
    if (live !== undefined) this.emitProgress(live);
    try {
      this.ctx.bus.publish({
        topic: BUS_TOPIC_AGENT_RUNNER,
        priority: BUS_PRIORITY.LOW,
        summary: `agent(${run.profile})：${text}`.slice(0, 80),
        source: 'agent-runner',
        body_ref: run.taskId,
        ...(run.sessionId !== undefined ? { session_id: run.sessionId } : {}),
      });
    } catch {
      // 旁路纪律：总线失败不反噬运行
    }
  }

  // ─── 内部：运行生命周期事件（agent_run.event） ──────────────────────────

  /** 所属后台任务的请求原文（任务不在台账里 / brain 缺席时 undefined）。 */
  private requestOf(taskId: string): string | undefined {
    return this.ctx.brain?.observe(taskId)?.request;
  }

  private emit(event: AgentRunEvent): void {
    for (const listener of this.runListeners) {
      try {
        listener(event);
      } catch {
        // 旁路纪律：订阅者异常不反噬运行
      }
    }
  }

  private summaryOf(run: ActiveRun, now: number): AgentRunSummary {
    return liveSummary(run, now, run.state === 'queued' ? this.slots.queueAhead(run.identity.runId) : undefined, this.requestOf(run.identity.taskId));
  }

  /** 状态转变帧（queued / started / waiting）：立即发，并作为 progress 合并窗口的起点。 */
  private emitLive(type: Exclude<AgentRunEventType, 'progress' | 'finished'>, run: ActiveRun): void {
    if (this.runListeners.size === 0) return;
    const now = Date.now();
    run.lastEventAt = now;
    this.emit({ type, run: this.summaryOf(run, now), ts: now });
  }

  /** progress 帧：同一运行 1s 内只留最后一帧（尾沿合并；进度句本身已 ≥2s 节流，这里还兼顾 currentTool 变化）。 */
  private emitProgress(run: ActiveRun): void {
    if (this.runListeners.size === 0) return;
    const flush = (): void => {
      const now = Date.now();
      run.lastEventAt = now;
      this.emit({ type: 'progress', run: this.summaryOf(run, now), ts: now });
    };
    const wait = run.lastEventAt + RUN_EVENT_MERGE_MS - Date.now();
    if (wait <= 0) {
      flush();
      return;
    }
    if (run.eventTimer !== undefined) return;
    run.eventTimer = setTimeout(() => {
      run.eventTimer = undefined;
      if (this.active.get(run.identity.runId) === run) flush();
    }, wait);
    run.eventTimer.unref?.();
  }

  /** finished 帧：用库里的行（与 REST 详情同口径）；库不可用时按进程内状态补出终态。 */
  private emitFinished(run: ActiveRun): void {
    if (run.eventTimer !== undefined) {
      clearTimeout(run.eventTimer);
      run.eventTimer = undefined;
    }
    if (run.finishedEmitted === true) return;
    run.finishedEmitted = true;
    if (this.runListeners.size === 0) return;
    const now = Date.now();
    const stored = this.store.get(run.identity.runId);
    let summary: AgentRunSummary;
    if (stored !== undefined && stored.status !== 'queued' && stored.status !== 'running') {
      summary = storedSummary(stored, now, (profile) => this.labelOf(profile));
    } else {
      const final = run.finalState ?? { status: 'failed' as const, endedAt: now };
      const { currentTool: _tool, queueAhead: _ahead, waiting: _waiting, ...base } = this.summaryOf(run, now);
      summary = {
        ...base,
        status: final.status,
        endedAt: final.endedAt,
        ...(run.startedAt !== undefined ? { durationMs: Math.max(0, final.endedAt - run.startedAt) } : {}),
        ...(final.error !== undefined ? { error: final.error.slice(0, 300) } : {}),
      };
    }
    run.lastEventAt = now;
    this.emit({ type: 'finished', run: summary, ts: now });
  }
}

export { autoDecision } from './user-handlers';
export { effectiveAgentProfiles, policyForTier, resolveAgentMode, resolveAgentPolicy, type AgentProfile, type ResolvedAgentProfile } from './profiles';
export { createAgentRunnerGateway } from './gateway';
export type { AgentDriverId, AgentMode };

export const name = 'agent-runner';
export const inject = {
  bus: { required: true },
  executor: { required: true },
  sqlite: { required: false },
  configCenter: { required: true },
  configRegistry: { required: true },
  userPrompt: { required: false },
  brain: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('agentRunner', new AgentRunnerCenter(ctx));
}
