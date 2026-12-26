/**
 * coding-agent 插件 —— O5 统一前台的执行面：所有后台任务交给本地 coding agent（Claude Code / Codex / DeepSeek Harness…）做。
 *
 * - 接管方式：向 brain 登记外部任务执行体（BrainTaskExecutor）。任务生命周期仍归 brain（状态 / 落库 / 管道回填 / 取消状态机），
 *   本插件只负责「把这件事交给哪个 agent、在哪个目录、续接哪个会话」，跑完给出一句可口播的结论（红线 §14.4）。
 * - 工作区：用户登记的真实目录（git / folder），按工作区配置 direct（直接在目录里跑，同目录排队）或 worktree（每会话独立 worktree）；
 *   没登记任何工作区时跑在临时目录（scratch，沿用任务工作区沙盒语义）。
 * - 会话：Coding 会话 = 一件事 + 一个工作目录；里面有一组 Agent 会话（同种 agent 可以有多个，一个接一个干），各自续接 agent 自己的会话
 *   （agent-runner 的 resume_session_id）；每轮 = 一个后台任务，由一个 Agent 会话跑。
 * - 交互：agent 的提问 / 审批经 agent-runner → user-prompt 弹卡，交互桥负责念给用户、接住口头回答与口头批准（低中风险）。
 * - 推送：subscribe() 的 CodingEvent（admin-server 广播 `coding.event`）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import type {
  AgentRunEvent,
  CodingAgentSession,
  CodingDiff,
  CodingEvent,
  CodingFrontState,
  CodingNewSession,
  CodingSession,
  CodingSessionDetail,
  CodingTimelineItem,
  CodingTurn,
  CodingTurnTimeline,
  CodingWorkspace,
  CodingWorkspaceCreate,
  CodingWorkspaceUpdate,
  CodingMergeResult,
} from '@cpmo/protocol';
import { CODING_PERMISSION_TIERS, type PromptLanguageBase, type ToolDefinition } from '@cpmo/protocol';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { BrainExecutorFailure, type BrainTaskExecutor, type BrainTaskExecutorIo, type DelegateTask } from '../brain';
import type {} from '../agent-runner';
import type {} from '../user-prompt';
import { runInstructions, spokenConclusion } from './spoken-summary';
import { RunTimelineReader } from './run-timeline';
import { CODING_FOREGROUND_PROMPT, CODING_FOREGROUND_PROMPT_EN, codingContextBlock, codingDelegateTool, codingPhotoTool, codingPromptWithTools, codingVisionBlock, spokenApprovalAction } from './foreground-prompt';
import { CodingStore, newAgentSessionId, type StoredAgentSession, type StoredSession } from './store';
import { matchProfile, matchWorkspace, pickSession, sessionTitle, wantsNewAgentSession, wantsNewSession } from './target-resolution';
import { checkWorkspacePath, createWorktree, dirtyFiles, initGitRepo, mergeWorktreeBranch, removeWorktree, workspaceDiff } from './workspace-git';
import { handoffNote, handoffTurnsForAgentSession } from './handoff';
import { listDirectory, type DirListingResult } from './dir-browser';

declare module 'cordis' {
  interface Context {
    codingAgent: CodingAgentCenter;
  }
}

/** 一轮结果入库上限（头尾保留）。 */
const TURN_RESULT_MAX_CHARS = 16_000;
/** 结构化进度（任务页 / 前台查进度）最短间隔。 */
const PROGRESS_MIN_INTERVAL_MS = 5_000;
/** 语音委派：交互桥还在等用户这句话的转写时，最多等多久再定 agent / 工作区（agent 冷启动本来就要几秒）。 */
const UTTERANCE_WAIT_MS = 1_500;
/** 界面先开、还没说第一句话的会话标题（第一轮改成那句话的摘要）。 */
const EMPTY_SESSION_TITLE = '新会话';
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** 任务 mode 前缀：界面直接发给某个会话 / 界面新开会话（语音委派的任务 mode=default）。 */
export const CODING_MODE_SESSION = 'coding-session:';
export const CODING_MODE_NEW = 'coding-new:';

/**
 * 拍照交给 agent（coding-agent.photoTool）：委派时附上这通电话里拍好、还没交出去的照片——最近 PHOTO_ATTACH_WINDOW_MS 内的、最多 PHOTO_ATTACH_MAX 张。
 * O5 常常拍完紧接着委派：委派到时还有一张在拍（倒计时 ≤10 s + 抓拍 ≤12 s），先等它，最多 PHOTO_IN_FLIGHT_WAIT_MS。
 */
export const PHOTO_ATTACH_WINDOW_MS = 10 * 60_000;
export const PHOTO_ATTACH_MAX = 4;
export const PHOTO_IN_FLIGHT_WAIT_MS = 25_000;
const PHOTO_IN_FLIGHT_POLL_MS = 250;

/** 接续链最多追溯几通（再早的不拼，界面也不显示）。 */
export const CALL_CHAIN_MAX = 20;

export const codingAgentConfigSpec = defineConfigSpec({
  namespace: 'coding-agent',
  label: 'Coding 前台',
  description: 'coding 前台（apps/coding-web）发起的语音会话里，委派给后台的事都交给本地 coding agent（Claude Code / Codex / DeepSeek Harness…）在你登记的工作区里做；MiniCPM-o 5.5 只负责和你对话。原管理界面的会话不受影响，照旧走任务模型。',
  schema: z.object({
    enabled: z.boolean(),
    currentWorkspaceId: z.string(),
    sessionReuseMinutes: z.number().int().min(0).max(10_080),
    summaryMaxChars: z.number().int().min(20).max(300),
    maxFollowUpRounds: z.number().int().min(0).max(10),
    worktreeRoot: z.string(),
    extraInstructions: z.string().max(4_000),
    delegateAgentParam: z.boolean(),
    sessionOpenerEnabled: z.boolean(),
    delegateOnlyTools: z.boolean(),
    foregroundPromptEnabled: z.boolean(),
    foregroundPrompt: z.string().max(12_000),
    foregroundPromptEn: z.string().max(12_000),
    permissionTier: z.enum(CODING_PERMISSION_TIERS),
    continueCallHistory: z.boolean(),
    continueCallHistoryMaxChars: z.number().int().min(1_000).max(60_000),
    photoTool: z.boolean(),
  }),
  defaults: {
    enabled: true,
    currentWorkspaceId: '',
    sessionReuseMinutes: 240,
    summaryMaxChars: 80,
    maxFollowUpRounds: 3,
    worktreeRoot: '',
    extraInstructions: '',
    delegateAgentParam: true,
    sessionOpenerEnabled: false,
    delegateOnlyTools: true,
    foregroundPromptEnabled: true,
    foregroundPrompt: '',
    foregroundPromptEn: '',
    permissionTier: 'auto',
    continueCallHistory: true,
    continueCallHistoryMaxChars: 12_000,
    photoTool: true,
  },
  uiHints: {
    enabled: { label: '交给 coding agent 执行', help: '打开时 coding 前台会话里的后台任务由 coding agent 执行（不走任务模型的 ReAct）；原管理界面的会话始终走任务模型。关掉后 coding 前台的委派也回到任务模型。', tier: 'common' },
    permissionTier: {
      label: '权限档位',
      help: 'coding agent 动手前问不问你（只管 coding 前台，不改全局 permission.tier；工作区可单独覆盖）。auto = 自动（默认，参照 Orca）：日常读写、普通命令、联网查资料直接做，删除 / push / 改写历史 / 提权 / 越出工作区 / 改写配置才弹卡片问你；standard = 命令和联网都问；cautious = 每步都问；hands-off = 全部放行。',
      tier: 'common',
    },
    currentWorkspaceId: { label: '当前工作区', help: '语音委派没点名工作区时用它（在 coding 前台左栏的工作区菜单里设为当前）。留空 = 只登记了一个时用那一个，否则跑在临时目录。', tier: 'advanced' },
    sessionReuseMinutes: { label: '续接窗口（分钟）', help: '同一工作区里，多久以内的上一次 agent 会话会被自动续接（说「新开一个」则总是新开）。0 = 每次都新开。', tier: 'common' },
    summaryMaxChars: { label: '口播摘要字数上限', help: 'agent 每轮结尾那句念给你听的总结最多多少字。', tier: 'advanced' },
    maxFollowUpRounds: { label: '追加补跑轮数', help: '支持实时追加的 agent 可在当前轮接收文字。这里限制额外执行的轮数，设为 0 关闭补跑。', tier: 'advanced' },
    worktreeRoot: { label: 'worktree 目录', help: 'worktree 隔离的工作区把每个会话的 worktree 建在这里。留空 = 数据目录下的 coding-worktrees。', tier: 'advanced' },
    extraInstructions: { label: '给 agent 的额外说明', help: '附在每轮运行说明末尾（例如「改完跑一遍单测」）。', tier: 'advanced' },
    delegateAgentParam: {
      label: '委派工具带 agent 参数（实验）',
      help: '打开后，coding 前台会话里 delegate_task 多一个可选参数 agent（可选值 = 全部 agent 档位），语音模型听到点名就填它，优先于按原话认名字与默认 agent。MiniCPM-o 5.5 没按这个参数训练过，属工具面改动（architecture.md §14.10），默认开（2026-12-03 用户决定）；模型填错或影响调用时关掉即回到训练原样。只影响 coding 前台新开的语音会话，原管理界面的工具面不变。',
      tier: 'advanced',
    },
    delegateOnlyTools: {
      label: 'MiniCPM-o 5.5 只保留委派工具',
      help: '打开时 coding 前台会话里 MiniCPM-o 5.5 的工具面只剩 delegate_task，要查要做的都交给 coding agent（2026-12-03 用户决定：「查分支数」这类话 MiniCPM-o 5.5 原先会去联网搜，因为它不知道有工作区）。关掉后也开放前台工具（web_search / calculate / 时间 / 定位 / 打开网址等，以 o5-adapter 里各工具开关为准；show_card / card_event / map_search 不开放——coding 前台没有卡片界面），coding 专用提示词的「你能做什么」段换成带工具的版本并附工具路由（MiniCPM-o 5.5 没按这段训练过）。默认开；只影响 coding 前台新开的语音会话，原管理界面的工具面不变；下次会话生效。',
      tier: 'common',
    },
    foregroundPromptEnabled: {
      label: 'MiniCPM-o 5.5 用 coding 专用提示词',
      help: '打开时 coding 前台会话里 MiniCPM-o 5.5 的提示词整段换成 coding 场景专用的一段（你是 coding 语音助手、只有 delegate_task、「这个项目」指工作区里的代码、怎么写 message、授权 / 提问怎么转、结果怎么说），并附上通话开始时的工作区 / 选中会话 / 可用 agent 快照；delegate_task 的描述也换成 coding 口径，工具面只剩它。原来的任务提示词、委派纪律、工具路由、语气 / 卡片 / 进度纪律都不再拼（双工协议段照留）。默认开（2026-12-03 用户决定）；MiniCPM-o 5.5 没按这段训练过，效果不好时关掉即回到原提示词。只影响 coding 前台新开的语音会话，原管理界面不变；下次会话生效。',
      tier: 'common',
    },
    foregroundPrompt: {
      label: 'coding 专用提示词（中文）',
      help: '留空 = 用内置的那段（coding-agent/foreground-prompt.ts）。填了就整段替换（工作区快照仍会附在后面）。',
      tier: 'advanced',
    },
    foregroundPromptEn: {
      label: 'coding 专用提示词（English）',
      help: '英文会话用的那段；留空 = 内置英文版。',
      tier: 'advanced',
    },
    continueCallHistory: {
      label: '切回会话时接上上次通话',
      help: '在 coding 前台选中一个会话（中间显示着它的上次通话）再开口时，把那通电话里 MiniCPM-o 5.5 的完整原文——你说的话、MiniCPM-o 5.5 说的话和思考、MiniCPM-o 5.5 调用的工具和收到的结果、后台发来的提问 / 授权——拼进新连接的提示词，MiniCPM-o 5.5 接着往下聊；那通电话本身是接着更早一通开的，也一起带上。原文照搬，不是记忆摘要。需要「MiniCPM-o 5.5 用 coding 专用提示词」开着。默认开（2026-12-03 用户决定）；下次会话生效。',
      tier: 'common',
    },
    continueCallHistoryMaxChars: {
      label: '接上的通话原文字数上限',
      help: '超出时从最早的开始省略，只留最近的。原文占的是 MiniCPM-o 5.5 的上下文：太长会让新连接一开始就接近会话切换阈值（interaction.sessionContextTokenLimit）。',
      tier: 'advanced',
    },
    photoTool: {
      label: 'MiniCPM-o 5.5 可以拍照交给 agent',
      help: '打开时 coding 前台会话里 MiniCPM-o 5.5 多一个 take_photo 工具：用你开着的摄像头拍一张高清照片，照片随 MiniCPM-o 5.5 下一次委派一起交给 coding agent（agent 支持图片时直接附原图，否则给照片路径让它自己打开）。不看 o5-adapter 的 take_photo 开关，「MiniCPM-o 5.5 只保留委派工具」开着也照给；要拍照得先在 coding 前台打开摄像头。默认开（2026-12-08）；只影响 coding 前台新开的语音会话，原管理界面不变；下次会话生效。',
      tier: 'common',
    },
    sessionOpenerEnabled: {
      label: '接通时 MiniCPM-o 5.5 先打招呼',
      help: 'coding 前台的语音会话接通后，是否让 MiniCPM-o 5.5 先说一句开场白（「你好呀，有什么可以帮你的吗」）。默认关（2026-12-03 用户决定）。只管 coding 前台；原管理界面照旧看 interaction.sessionOpenerEnabled。打开后还要 interaction.sessionOpenerEnabled 与 o5-adapter.standaloneEnabled 也开着才会说。变更下次会话生效。',
      tier: 'common',
    },
  },
});

interface LiveSession {
  taskId: string;
  /** 这一轮由哪个 Agent 会话跑。 */
  agentSessionId?: string;
  runId?: string;
  waiting?: CodingSession['waiting'];
  progress?: string;
  lastProgressAt: number;
  lastProgressText?: string;
  io?: BrainTaskExecutorIo;
}

interface TaskBinding {
  kind: 'session' | 'new';
  sessionId?: string;
  workspaceId?: string;
  profile?: string;
  /** 发给会话里指定的 Agent 会话。 */
  agentSessionId?: string;
  /** 新开一个 profile 这种 agent 的 Agent 会话。 */
  fresh?: boolean;
}

function parseBinding(mode: string): TaskBinding | undefined {
  if (mode.startsWith(CODING_MODE_SESSION)) {
    const rest = mode.slice(CODING_MODE_SESSION.length);
    // coding-session:{"sessionId":…,"profile"?,"agentSessionId"?,"fresh"?}（界面里指定 Agent 会话 / 新开一个）
    if (rest.startsWith('{')) {
      try {
        const value = JSON.parse(rest) as Record<string, unknown>;
        const text = (key: string): string | undefined => (typeof value[key] === 'string' && value[key] !== '' ? (value[key] as string) : undefined);
        const sessionId = text('sessionId');
        const profile = text('profile');
        const agentSessionId = text('agentSessionId');
        return {
          kind: 'session',
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(profile !== undefined ? { profile } : {}),
          ...(agentSessionId !== undefined ? { agentSessionId } : {}),
          ...(value.fresh === true ? { fresh: true } : {}),
        };
      } catch {
        return { kind: 'session' };
      }
    }
    // 老格式 coding-session:<会话号>[@<agent>]
    const [sessionId, profile] = rest.split('@');
    return { kind: 'session', sessionId, ...(profile !== undefined && profile !== '' ? { profile } : {}) };
  }
  if (mode.startsWith(CODING_MODE_NEW)) {
    try {
      const value = JSON.parse(mode.slice(CODING_MODE_NEW.length)) as { workspaceId?: unknown; profile?: unknown };
      return {
        kind: 'new',
        ...(typeof value.workspaceId === 'string' ? { workspaceId: value.workspaceId } : {}),
        ...(typeof value.profile === 'string' ? { profile: value.profile } : {}),
      };
    } catch {
      return { kind: 'new' };
    }
  }
  return undefined;
}

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - max} 字）…\n${text.slice(text.length - (max - head))}`;
}

function shellQuote(value: string): string {
  return process.platform === 'win32' ? `"${value.replace(/"/g, '""')}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 在终端里接手会话的命令（按驱动；没有会话号或不支持的返回 undefined）。 */
export function takeoverCommand(driver: string, providerSessionId: string | undefined): string | undefined {
  if (providerSessionId === undefined || !SAFE_SESSION_ID.test(providerSessionId)) return undefined;
  switch (driver) {
    case 'claude':
      return `claude --resume ${providerSessionId}`;
    case 'codex':
      return `codex resume ${providerSessionId}`;
    case 'opencode':
      return `opencode --session ${providerSessionId}`;
    case 'grok':
      return `grok --resume ${providerSessionId}`;
    case 'dsh':
      return `dsh-tui --backend=dsh --resume ${providerSessionId}`;
    default:
      return undefined;
  }
}

/** 交给 O5 的结论前点明是哪件（几件事同时在跑时，2026-12-08 用户：「返回结果时需要告诉 o5 是哪个完成的，否则它会分不清」）。 */
export function labelledConclusion(spoken: string, agentLabel: string, request: string, language: PromptLanguageBase): string {
  return language === 'en' ? `${codingTaskName(agentLabel, request, language)} is done: ${spoken}` : `${codingTaskName(agentLabel, request, language)}做完了：${spoken}`;
}

/** 口头点名一件 coding 任务：「Codex 那件（「主题前 16 字」）」/ `Codex's task ("…")`。 */
export function codingTaskName(agentLabel: string, request: string, language: PromptLanguageBase): string {
  const flat = request.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  const topic = chars.length <= 16 ? flat : `${chars.slice(0, 16).join('')}…`;
  return language === 'en' ? `${agentLabel}'s task ("${topic}")` : `${agentLabel} 那件（「${topic}」）`;
}

/** 同一目录里同一个 agent 的排队键（不同 agent 各排各的）。 */
export function dirLaneKey(cwd: string, profile: string): string {
  return `dir\u0000${cwd}\u0000${profile}`;
}

/** 按键排队（会话道 / 目录道，见 runTask）。 */
class DirQueue {
  private readonly tails = new Map<string, Promise<void>>();

  isBusy(dir: string): boolean {
    return this.tails.has(dir);
  }

  async acquire(dir: string, signal: AbortSignal): Promise<() => void> {
    const previous = this.tails.get(dir);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = (previous ?? Promise.resolve()).then(() => mine);
    this.tails.set(dir, tail);
    const done = (): void => {
      release();
      if (this.tails.get(dir) === tail) this.tails.delete(dir);
    };
    if (previous !== undefined) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onAbort = (): void => reject(new Error('aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
          previous.then(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, resolve);
        });
      } catch (error) {
        done();
        throw error;
      }
    }
    return done;
  }
}

export class CodingAgentCenter extends ConfigurablePlugin<typeof codingAgentConfigSpec.schema> {
  private readonly store: CodingStore;
  private readonly live = new Map<string, LiveSession>();
  /** 每个目录此刻在跑的那一轮（排队提示「排在 X『…』后面」用）。 */
  private readonly dirHolders = new Map<string, { label: string; title: string }>();
  /** 运行日志 → 过程时间线（增量解析缓存）。 */
  private readonly timelines = new RunTimelineReader();
  /** coding 前台右侧开着的会话（setFocus）。 */
  private focusSessionId: string | undefined;
  private readonly sessionOfTask = new Map<string, string>();
  /** 语音会话号 → 本次通话上次落到的 coding 会话。 */
  private readonly voiceSessions = new Map<string, string>();
  private readonly listeners = new Set<(event: CodingEvent) => void>();
  private readonly queue = new DirQueue();
  private disposed = false;

  constructor(ctx: Context) {
    super(ctx, codingAgentConfigSpec);
    this.store = new CodingStore(
      () => (this.disposed ? undefined : ctx.sqlite?.db),
      (message) => ctx.logger?.warn?.('coding-agent：%s', message),
    );
    this.store.init();
    const executor: BrainTaskExecutor = {
      // 只接 coding 前台的活：它发起的语音会话（session.start.surface='coding' → runtimeContext.surface）的委派，
      // 以及界面直接发给 / 新开 agent 会话的任务（mode 绑定）。原管理界面的委派照旧走任务模型。
      accepts: (task) =>
        this.enabled && this.config.enabled && task.parentTaskId === undefined && (task.runtimeContext?.surface === 'coding' || parseBinding(task.mode) !== undefined),
      run: (task, io) => this.runTask(task, io),
    };
    const offExecutor = ctx.brain.setTaskExecutor(executor);
    const offRuns = ctx.agentRunner.subscribeRuns((event) => this.onRunEvent(event));
    ctx.on('dispose', () => {
      offExecutor();
      offRuns();
      this.disposed = true;
    });
  }

  // ─── 订阅 ───

  subscribe(listener: (event: CodingEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: CodingEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 旁路纪律
      }
    }
  }

  private emitSession(id: string): void {
    const stored = this.store.getSession(id);
    if (stored !== undefined) this.emit({ type: 'session', session: this.decorate(stored), ts: Date.now() });
  }

  private emitTurn(turn: CodingTurn): void {
    this.emit({ type: 'turn', turn, ts: Date.now() });
  }

  private emitWorkspaces(): void {
    this.emit({ type: 'workspaces', state: this.frontState(), ts: Date.now() });
  }

  // ─── 工作区 ───

  private enabledProfiles(): Array<{ name: string; label: string; driver: string }> {
    return this.ctx.agentRunner.profiles().filter((profile) => profile.enabled).map((profile) => ({ name: profile.name, label: profile.label, driver: profile.driver }));
  }

  /** coding 前台会话接通时要不要让 MiniCPM-o 5.5 先打招呼（coding-agent.sessionOpenerEnabled，默认关）；交互桥在 surface='coding' 时问它。 */
  sessionOpenerAllowed(): boolean {
    return this.config.sessionOpenerEnabled;
  }

  /** coding 前台会话里 O5 有没有 take_photo（coding-agent.photoTool，默认开；coding 前台停用时 false = 跟着 o5-adapter 的开关）。 */
  photoToolEnabled(): boolean {
    return this.config.enabled && this.config.photoTool;
  }

  /** coding 前台会话里 O5 是否只保留 delegate_task（coding-agent.delegateOnlyTools，默认开；coding 前台停用时不裁）。 */
  delegateOnlyTools(): boolean {
    return this.config.enabled && this.config.delegateOnlyTools;
  }

  /**
   * coding 前台的 MiniCPM-o 5.5 提示词（coding-agent.foregroundPromptEnabled，默认开；coding 前台停用时 undefined = 用原提示词）：
   * 任务提示词（配置里填了用配置，否则内置）+ [coding 前台现状] 快照。交互桥在 surface='coding' 时问它。
   */
  foregroundPrompt(
    base: PromptLanguageBase,
  ): { prompt: string; context: string; vision: string; delegateTool(tool: ToolDefinition): ToolDefinition; withTools(tools: readonly string[]): string } | undefined {
    if (!this.config.enabled || !this.config.foregroundPromptEnabled) return undefined;
    const custom = (base === 'en' ? this.config.foregroundPromptEn : this.config.foregroundPrompt).trim();
    const prompt = custom !== '' ? custom : base === 'en' ? CODING_FOREGROUND_PROMPT_EN : CODING_FOREGROUND_PROMPT;
    const workspaces = this.listWorkspaces();
    const current = this.currentWorkspace(workspaces);
    const focusedStored = this.focusedSession();
    const focused = focusedStored !== undefined ? this.decorate(focusedStored) : undefined;
    const defaultProfile = this.defaultProfileName();
    const context = codingContextBlock(
      {
        workspaces: workspaces.map((workspace) => ({ name: workspace.name, aliases: workspace.aliases, ...(workspace.missing === true ? { missing: true } : {}) })),
        ...(current !== undefined ? { currentWorkspace: current.name } : {}),
        ...(focused !== undefined
          ? { focused: { title: focused.title, ...(focused.workspaceName !== undefined ? { workspace: focused.workspaceName } : {}), agent: focused.profileLabel, status: focused.status } }
          : {}),
        agents: this.ctx.agentRunner.profiles().map((profile) => ({ label: profile.label, enabled: profile.enabled, isDefault: profile.enabled && profile.name === defaultProfile })),
      },
      base,
    );
    return {
      prompt,
      context,
      // 有 take_photo 时（拍照开关，条件同交互桥下发 take_photo）让 O5 先拍再交；没有时写进 message
      vision: codingVisionBlock(base, this.config.photoTool),
      delegateTool: (tool) => codingPhotoTool(codingDelegateTool(tool, base), base),
      withTools: (tools) => codingPromptWithTools(prompt, base, tools),
    };
  }

  /**
   * 路由要把一句话追加进 taskId 那件事之前问一下（coding 前台）：这句话点名的 agent（delegate_task 的 agent 参数 > 话里的名字）
   * 和那件事用的 agent 不同 → 返回两边的显示名，路由改成新开一件交给点名的 agent（2026-12-08 用户：「用 Codex 做月亮」被并进了
   * Claude Code 正在做的事）。没点名、点的就是同一个、或那件事不是 coding 任务 → undefined。
   */
  agentMismatch(taskId: string, request: string, agent?: string): { named: string; running: string } | undefined {
    if (!this.config.enabled) return undefined;
    const known = this.ctx.agentRunner.profiles().map((profile) => ({ name: profile.name, label: profile.label }));
    const named = agent !== undefined && known.some((profile) => profile.name === agent) ? agent : matchProfile(request, known);
    if (named === undefined) return undefined;
    const running = this.profileOfTask(taskId);
    if (running === undefined || running === named) return undefined;
    const labelOf = (name: string): string => known.find((profile) => profile.name === name)?.label ?? name;
    return { named: labelOf(named), running: labelOf(running) };
  }

  /** coding 任务用的 agent 的显示名（进度句点名用）；不是 coding 任务 undefined。 */
  agentLabelOfTask(taskId: string): string | undefined {
    const profile = this.profileOfTask(taskId);
    if (profile === undefined) return undefined;
    return this.ctx.agentRunner.profiles().find((item) => item.name === profile)?.label ?? profile;
  }

  /** 口头点名这件 coding 任务（「Codex 那件（「…」）」）；不是 coding 任务 undefined。 */
  taskName(taskId: string, language: PromptLanguageBase): string | undefined {
    const label = this.agentLabelOfTask(taskId);
    const task = this.ctx.brain.observe(taskId);
    return label !== undefined && task !== undefined ? codingTaskName(label, task.request, language) : undefined;
  }

  /** 这件 coding 任务用的 agent：已排上的看它这一轮；还在等原话、没排上的按它自己点的名（都没有 = 不确定）。 */
  private profileOfTask(taskId: string): string | undefined {
    const turn = this.store.turnOfTask(taskId);
    if (turn?.profile !== undefined) return turn.profile;
    const task = this.ctx.brain.observe(taskId);
    if (task === undefined || task.parentTaskId !== undefined || task.runtimeContext?.surface !== 'coding') return undefined;
    const known = this.ctx.agentRunner.profiles().map((profile) => ({ name: profile.name, label: profile.label }));
    return task.agent !== undefined && known.some((profile) => profile.name === task.agent) ? task.agent : matchProfile(task.request, known);
  }

  /** 授权卡转给 O5 念的那句人话（「Claude Code 想运行命令：…」）；不是子智能体审批时 undefined。 */
  spokenApprovalAction(toolName: string, action: string, base: PromptLanguageBase = 'zh-CN'): string | undefined {
    const labels = new Map(this.ctx.agentRunner.profiles().map((profile) => [profile.name, profile.label]));
    return spokenApprovalAction(toolName, action, (profile) => labels.get(profile) ?? profile, base);
  }

  /**
   * delegate_task 的 agent 参数可选值（开关 delegateAgentParam，默认开；关着 / coding 前台停用返回 undefined）。
   * 含没启用的档位：只列已启用的，用户点了没启用的 agent 时模型会就近填一个已启用的、又悄悄换人；列全了由 planTarget 明说没启用。
   */
  delegateAgentChoices(): Array<{ name: string; label: string; enabled: boolean }> | undefined {
    if (!this.config.enabled || !this.config.delegateAgentParam) return undefined;
    const choices = this.ctx.agentRunner.profiles().map((profile) => ({ name: profile.name, label: profile.label, enabled: profile.enabled }));
    return choices.length > 0 ? choices : undefined;
  }

  private defaultProfileName(): string {
    const enabled = this.enabledProfiles();
    const preferred = this.ctx.agentRunner.config.defaultProfile;
    return enabled.some((profile) => profile.name === preferred) ? preferred : (enabled[0]?.name ?? preferred);
  }

  frontState(): CodingFrontState {
    const workspaces = this.listWorkspaces();
    const current = this.currentWorkspace(workspaces);
    const defaultProfile = this.defaultProfileName();
    return {
      ...(current !== undefined ? { currentWorkspaceId: current.id } : {}),
      workspaces,
      profiles: this.enabledProfiles().map((profile) => ({ name: profile.name, label: profile.label, isDefault: profile.name === defaultProfile })),
    };
  }

  listWorkspaces(): CodingWorkspace[] {
    return this.store.listWorkspaces().map((workspace) => (fs.existsSync(workspace.path) ? workspace : { ...workspace, missing: true }));
  }

  private currentWorkspace(workspaces = this.store.listWorkspaces()): CodingWorkspace | undefined {
    const configured = workspaces.find((workspace) => workspace.id === this.config.currentWorkspaceId);
    if (configured !== undefined) return configured;
    return workspaces.length === 1 ? workspaces[0] : undefined;
  }

  createWorkspace(input: CodingWorkspaceCreate): { ok: true; workspace: CodingWorkspace } | { ok: false; error: string } {
    const check = checkWorkspacePath(input.path);
    if (!check.ok || check.path === undefined || check.kind === undefined) return { ok: false, error: check.error ?? '目录不可用' };
    const existing = this.store.workspaceByPath(check.path);
    if (existing !== undefined) return { ok: false, error: `这个目录已经登记过了（工作区「${existing.name}」）` };
    if (input.defaultProfile !== undefined && !this.enabledProfiles().some((profile) => profile.name === input.defaultProfile)) {
      return { ok: false, error: `agent 档位 ${input.defaultProfile} 不存在或没启用` };
    }
    const now = Date.now();
    const workspace: CodingWorkspace = {
      id: `ws_${randomUUID().slice(0, 8)}`,
      name: input.name ?? path.basename(check.path),
      aliases: [...new Set(input.aliases ?? [])],
      path: check.path,
      kind: check.kind,
      isolation: check.kind === 'git' ? (input.isolation ?? 'direct') : 'direct',
      ...(input.defaultProfile !== undefined ? { defaultProfile: input.defaultProfile } : {}),
      ...(input.permissionTier !== undefined ? { permissionTier: input.permissionTier } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveWorkspace(workspace);
    // 第一个工作区自动成为当前工作区
    if (this.config.currentWorkspaceId === '' && this.store.listWorkspaces().length === 1) this.setCurrentWorkspace(workspace.id);
    this.emitWorkspaces();
    return { ok: true, workspace };
  }

  updateWorkspace(id: string, patch: CodingWorkspaceUpdate): { ok: true; workspace: CodingWorkspace } | { ok: false; error: string; notFound?: boolean } {
    const current = this.store.getWorkspace(id);
    if (current === undefined) return { ok: false, error: '没有这个工作区', notFound: true };
    if (typeof patch.defaultProfile === 'string' && !this.enabledProfiles().some((profile) => profile.name === patch.defaultProfile)) {
      return { ok: false, error: `agent 档位 ${patch.defaultProfile} 不存在或没启用` };
    }
    if (patch.isolation === 'worktree' && current.kind !== 'git') return { ok: false, error: '只有 git 仓库能用 worktree 隔离' };
    const next: CodingWorkspace = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.aliases !== undefined ? { aliases: [...new Set(patch.aliases)] } : {}),
      ...(patch.isolation !== undefined ? { isolation: patch.isolation } : {}),
      updatedAt: Date.now(),
    };
    if (patch.defaultProfile === null) delete next.defaultProfile;
    else if (patch.defaultProfile !== undefined) next.defaultProfile = patch.defaultProfile;
    if (patch.permissionTier === null) delete next.permissionTier;
    else if (patch.permissionTier !== undefined) next.permissionTier = patch.permissionTier;
    this.store.saveWorkspace(next);
    this.emitWorkspaces();
    return { ok: true, workspace: next };
  }

  /**
   * 普通文件夹 → git 仓库（见 workspace-git.initGitRepo），成功后工作区类型改 git；worktree=true 时同时切到 worktree 隔离
   * （新开的会话各用一个 worktree，可以并行；已有会话照旧在原目录）。工作区里有 agent 在跑时不做（它正在改文件，快照会混进半成品）。
   */
  async initWorkspaceGit(id: string, options: { worktree?: boolean } = {}): Promise<{ ok: true; workspace: CodingWorkspace; created: boolean } | { ok: false; error: string; notFound?: boolean }> {
    const current = this.store.getWorkspace(id);
    if (current === undefined) return { ok: false, error: '没有这个工作区', notFound: true };
    const busy = this.store.listSessions().some((session) => session.workspaceId === id && this.live.has(session.id));
    if (busy) return { ok: false, error: '这个工作区里还有 agent 在跑，等它做完（或先停掉）再初始化' };
    if (!fs.existsSync(current.path)) return { ok: false, error: `目录不存在：${current.path}` };
    const result = await initGitRepo(current.path);
    if (!result.ok) return result;
    const next: CodingWorkspace = { ...current, kind: 'git', ...(options.worktree === true ? { isolation: 'worktree' as const } : {}), updatedAt: Date.now() };
    this.store.saveWorkspace(next);
    this.emitWorkspaces();
    return { ok: true, workspace: next, created: result.created };
  }

  deleteWorkspace(id: string): { ok: boolean; error?: string; notFound?: boolean } {
    if (this.store.getWorkspace(id) === undefined) return { ok: false, error: '没有这个工作区', notFound: true };
    const busy = this.store.listSessions().some((session) => session.workspaceId === id && this.live.has(session.id));
    if (busy) return { ok: false, error: '这个工作区里还有 agent 在跑，先停掉再删' };
    this.store.deleteWorkspace(id);
    if (this.config.currentWorkspaceId === id) this.setCurrentWorkspace(null);
    this.emitWorkspaces();
    return { ok: true };
  }

  /**
   * coding 前台右侧开着的会话（界面打开 / 切换 / 关上抽屉时报来；页面关掉时报 null）。只在内存里：
   * 语音委派没点名工作区、也没点名别的 agent 时，接着在这个会话里做（不再按「当前工作区」另开）。
   */
  setFocus(sessionId: string | null): { ok: boolean; error?: string } {
    if (sessionId !== null && this.store.getSession(sessionId) === undefined) return { ok: false, error: '没有这个会话' };
    this.focusSessionId = sessionId ?? undefined;
    return { ok: true };
  }

  /**
   * 新的一通电话接着上一通开（session.start.continueCall；交互桥在 surface='coding' 的会话开始时调）：
   * 记下接续关系；选中的 coding 会话的「上次通话」改成这一通（再切回来就接这一通——它的原文里已经带着更早的），本通没点名的委派也先落到它。
   * 返回要拼给 O5 的那几通（从早到晚）与字数上限。关着（coding 前台停用 / 专用提示词关着 / continueCallHistory 关着）或那一通不存在时 undefined。
   */
  continueCall(input: { voiceSessionId: string; fromVoiceSessionId: string; codingSessionId?: string }): { calls: string[]; maxChars: number } | undefined {
    if (!this.config.enabled || !this.config.foregroundPromptEnabled || !this.config.continueCallHistory) return undefined;
    const calls = this.linkVoiceCall(input);
    if (calls === undefined) return undefined;
    return { calls, maxChars: this.config.continueCallHistoryMaxChars };
  }

  /** 记录任意前台通话的接续关系并返回接续前的完整链。Desktop 不依赖 coding 前台开关，但共用这张链表。 */
  linkVoiceCall(input: { voiceSessionId: string; fromVoiceSessionId: string; codingSessionId?: string }): string[] | undefined {
    if (input.fromVoiceSessionId === input.voiceSessionId || !this.store.voiceSessionExists(input.fromVoiceSessionId)) return undefined;
    const calls = this.callChain(input.fromVoiceSessionId);
    this.store.linkCall(input.voiceSessionId, input.fromVoiceSessionId, input.codingSessionId);
    const session = input.codingSessionId !== undefined ? this.store.getSession(input.codingSessionId) : undefined;
    if (session !== undefined) {
      this.voiceSessions.set(input.voiceSessionId, session.id);
      this.store.saveSession({ ...session, lastVoiceSessionId: input.voiceSessionId });
      this.emitSession(session.id);
    }
    return calls;
  }

  /** 一通电话的接续链：从最早那通到它自己（最多 CALL_CHAIN_MAX 通，成环就停）。 */
  callChain(voiceSessionId: string): string[] {
    const chain = [voiceSessionId];
    const seen = new Set(chain);
    for (let from = this.store.continuedFrom(voiceSessionId); from !== undefined && !seen.has(from) && chain.length < CALL_CHAIN_MAX; from = this.store.continuedFrom(from)) {
      chain.unshift(from);
      seen.add(from);
    }
    return chain;
  }

  /** 这一通在不在语音会话表里（接续链接口用）。 */
  hasVoiceSession(voiceSessionId: string): boolean {
    return this.store.voiceSessionExists(voiceSessionId);
  }

  private focusedSession(): StoredSession | undefined {
    if (this.focusSessionId === undefined) return undefined;
    const session = this.store.getSession(this.focusSessionId);
    if (session === undefined) this.focusSessionId = undefined;
    return session;
  }

  setCurrentWorkspace(id: string | null): { ok: boolean; error?: string } {
    if (id !== null && this.store.getWorkspace(id) === undefined) return { ok: false, error: '没有这个工作区' };
    try {
      this.ctx.configCenter.set('coding-agent', 'currentWorkspaceId', id ?? '');
    } catch (error) {
      return { ok: false, error: `写配置失败：${String((error as Error).message ?? error)}` };
    }
    this.emitWorkspaces();
    return { ok: true };
  }

  // ─── 会话视图 ───

  /** Agent 会话的展示名：同种 agent 在这个会话里不止一个时带序号（「Claude Code #2」）。 */
  private agentLabel(agent: Pick<StoredAgentSession, 'profile' | 'ordinal'>, siblings: readonly Pick<StoredAgentSession, 'profile'>[]): string {
    const base = this.ctx.agentRunner.profiles().find((item) => item.name === agent.profile)?.label ?? agent.profile;
    return agent.ordinal > 1 || siblings.filter((item) => item.profile === agent.profile).length > 1 ? `${base} #${agent.ordinal}` : base;
  }

  /** 会话里的 Agent 会话视图（带展示名；正在跑的那个按实时状态）。 */
  private agentSessionViews(sessionId: string, rows = this.store.agentSessionsOf(sessionId)): CodingAgentSession[] {
    const live = this.live.get(sessionId);
    return rows.map((row) => ({
      ...row,
      label: this.agentLabel(row, rows),
      status: live !== undefined && live.agentSessionId === row.id ? (live.waiting !== undefined ? 'needs_you' : 'working') : row.status,
    }));
  }

  private decorate(stored: StoredSession): CodingSession {
    const workspace = stored.workspaceId !== undefined ? this.store.getWorkspace(stored.workspaceId) : undefined;
    const profile = this.ctx.agentRunner.profiles().find((item) => item.name === stored.profile);
    const live = this.live.get(stored.id);
    const agentSessionList = this.agentSessionViews(stored.id);
    const current = agentSessionList.find((item) => item.id === stored.currentAgentSessionId);
    const recent = [...agentSessionList].sort((a, b) => b.updatedAt - a.updatedAt);
    const agentSessions: Record<string, string> = {};
    for (const item of recent) if (item.providerSessionId !== undefined && agentSessions[item.profile] === undefined) agentSessions[item.profile] = item.providerSessionId;
    return {
      ...stored,
      ...(workspace !== undefined ? { workspaceName: workspace.name } : stored.workspaceId !== undefined ? { workspaceName: '（已删除的工作区）' } : {}),
      profileLabel: current?.label ?? profile?.label ?? stored.profile,
      agents: [...new Set([stored.profile, ...recent.map((item) => item.profile)])],
      agentSessionList,
      ...(Object.keys(agentSessions).length > 0 ? { agentSessions } : {}),
      ...(live !== undefined ? { activeTaskId: live.taskId } : {}),
      ...(live?.runId !== undefined ? { activeRunId: live.runId } : {}),
      ...(live?.waiting !== undefined ? { waiting: live.waiting } : {}),
      ...(live?.progress !== undefined ? { progress: live.progress } : {}),
    };
  }

  listSessions(limit = 200): CodingSession[] {
    return this.store.listSessions(limit).map((session) => this.decorate(session));
  }

  getSession(id: string): CodingSessionDetail | undefined {
    const stored = this.store.getSession(id);
    if (stored === undefined) return undefined;
    const driverOf = (name: string): string => this.ctx.agentRunner.profiles().find((item) => item.name === name)?.driver ?? name;
    const command = takeoverCommand(driverOf(stored.profile), stored.providerSessionId);
    const agentTakeovers: Record<string, string> = {};
    for (const agent of this.store.agentSessionsOf(id)) {
      const each = takeoverCommand(driverOf(agent.profile), agent.providerSessionId);
      if (each !== undefined) agentTakeovers[agent.id] = `cd ${shellQuote(stored.cwd)} && ${each}`;
    }
    return {
      session: this.decorate(stored),
      turns: this.store.turnsOf(id),
      ...(command !== undefined ? { takeover: { cwd: stored.cwd, command: `cd ${shellQuote(stored.cwd)} && ${command}` } } : {}),
      ...(Object.keys(agentTakeovers).length > 0 ? { agentTakeovers } : {}),
    };
  }

  /**
   * 一轮里 agent 的过程时间线（右侧抽屉逐条展示，像 Orca 那样）：这一轮的各次运行（含正在跑的那次）按顺序从运行日志还原，
   * 追加补跑的运行之间插一条 round。会话 / 轮次不存在时 undefined。
   */
  turnTimeline(sessionId: string, turnId: string): CodingTurnTimeline | undefined {
    const turn = this.store.turnsOf(sessionId).find((item) => item.id === turnId);
    if (turn === undefined) return undefined;
    const live = this.live.get(sessionId);
    const runIds = [...turn.runIds];
    if (turn.status === 'running' && live?.taskId === turn.taskId && live.runId !== undefined && !runIds.includes(live.runId)) runIds.push(live.runId);
    const items: CodingTimelineItem[] = [];
    let truncated = false;
    runIds.forEach((runId, index) => {
      const logPath = this.ctx.agentRunner.getRun(runId)?.logPath;
      if (logPath === undefined) return;
      const part = this.timelines.read(logPath);
      if (index > 0 && part.items.length > 0) items.push({ kind: 'round', id: `round-${index}`, index });
      items.push(...part.items.map((item) => ({ ...item, id: `${index}:${item.id}` }) as CodingTimelineItem));
      truncated ||= part.truncated;
    });
    return { turnId, items, ...(truncated ? { truncated: true } : {}) };
  }

  /** 本会话名下的 agent 会话一句话清单（委派路由 / 前台查进度用）。 */
  sessionOfTaskId(taskId: string): CodingSession | undefined {
    const id = this.sessionOfTask.get(taskId) ?? this.store.turnOfTask(taskId)?.sessionId;
    const stored = id !== undefined ? this.store.getSession(id) : undefined;
    return stored !== undefined ? this.decorate(stored) : undefined;
  }

  // ─── 界面操作 ───

  /**
   * 界面里直接给某个会话发话：会话正在跑 → 追加到当前任务；否则新起一轮。
   * 交给谁（正在跑时不能换，等这一轮做完）：agentSessionId = 会话里指定的 Agent 会话；newAgent = 新开一个这种 agent 的 Agent 会话；
   * profile = 这种 agent（会话里最近的那个，没有就新开）；都不给 = 当前 Agent 会话。
   */
  sendToSession(
    id: string,
    message: string,
    options: { profile?: string; agentSessionId?: string; newAgent?: string; language?: PromptLanguageBase } = {},
  ): { ok: true; taskId: string; appended: boolean } | { ok: false; error: string; notFound?: boolean } {
    const stored = this.store.getSession(id);
    if (stored === undefined) return { ok: false, error: '没有这个会话', notFound: true };
    const enabled = (name: string): boolean => this.enabledProfiles().some((item) => item.name === name);
    let binding: Record<string, unknown> = { sessionId: id };
    let switching = false;
    if (options.agentSessionId !== undefined) {
      const agent = this.store.agentSessionsOf(id).find((item) => item.id === options.agentSessionId);
      if (agent === undefined) return { ok: false, error: '这个会话里没有这个 agent 会话', notFound: true };
      if (!enabled(agent.profile)) return { ok: false, error: `agent 档位 ${agent.profile} 不存在或没启用` };
      switching = agent.id !== stored.currentAgentSessionId;
      binding = { ...binding, agentSessionId: agent.id };
    } else if (options.newAgent !== undefined) {
      if (!enabled(options.newAgent)) return { ok: false, error: `agent 档位 ${options.newAgent} 不存在或没启用` };
      switching = true;
      binding = { ...binding, profile: options.newAgent, fresh: true };
    } else if (options.profile !== undefined) {
      if (!enabled(options.profile)) return { ok: false, error: `agent 档位 ${options.profile} 不存在或没启用` };
      switching = options.profile !== stored.profile;
      if (switching) binding = { ...binding, profile: options.profile };
    }
    const live = this.live.get(id);
    if (live !== undefined) {
      if (switching) return { ok: false, error: '这一轮还在跑，等它做完（或先停掉）再换 agent' };
      const sent = this.ctx.brain.send(live.taskId, message);
      if (sent.sent) return { ok: true, taskId: live.taskId, appended: true };
    }
    const language = options.language;
    const task = this.ctx.brain.delegate(message, `${CODING_MODE_SESSION}${JSON.stringify(binding)}`, undefined, undefined, undefined, undefined, undefined, undefined, language !== undefined ? { language } : undefined);
    return { ok: true, taskId: task.id, appended: false };
  }

  /** 界面上把会话里的某个 Agent 会话设为当前（之后没点名 agent 的话都交给它）。会话正在跑时不能换。 */
  setCurrentAgentSession(id: string, agentSessionId: string): { ok: boolean; error?: string; notFound?: boolean } {
    const stored = this.store.getSession(id);
    if (stored === undefined) return { ok: false, error: '没有这个会话', notFound: true };
    const agent = this.store.agentSessionsOf(id).find((item) => item.id === agentSessionId);
    if (agent === undefined) return { ok: false, error: '这个会话里没有这个 agent 会话', notFound: true };
    if (this.live.has(id)) return { ok: false, error: '这一轮还在跑，等它做完（或先停掉）再换' };
    if (stored.currentAgentSessionId === agent.id) return { ok: true };
    const next: StoredSession = { ...stored, currentAgentSessionId: agent.id, profile: agent.profile, updatedAt: Date.now() };
    if (agent.providerSessionId !== undefined) next.providerSessionId = agent.providerSessionId;
    else delete next.providerSessionId;
    this.store.saveSession(next);
    this.emitSession(id);
    return { ok: true };
  }

  newSession(input: CodingNewSession): { ok: true; taskId?: string; sessionId?: string } | { ok: false; error: string } {
    if (input.workspaceId !== undefined && this.store.getWorkspace(input.workspaceId) === undefined) return { ok: false, error: '没有这个工作区' };
    if (input.profile !== undefined && !this.enabledProfiles().some((profile) => profile.name === input.profile)) return { ok: false, error: `agent 档位 ${input.profile} 不存在或没启用` };
    if (input.message === undefined || input.message === '') return this.openEmptySession(input);
    const binding = JSON.stringify({ ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}), ...(input.profile !== undefined ? { profile: input.profile } : {}) });
    const task = this.ctx.brain.delegate(input.message, `${CODING_MODE_NEW}${binding}`, undefined, undefined, undefined, undefined, undefined, undefined, input.language !== undefined ? { language: input.language } : undefined);
    const sessionId = this.sessionOfTask.get(task.id);
    return { ok: true, taskId: task.id, ...(sessionId !== undefined ? { sessionId } : {}) };
  }

  /**
   * 只开会话、先不跑：定好工作区 / agent / 工作目录就落一行 idle 会话（标题「新会话」，第一轮用那句话改名）。
   * worktree 不在这里建——第一轮 planTarget 见 turnCount=0 且目录不在时照常建。
   */
  private openEmptySession(input: CodingNewSession): { ok: true; sessionId: string } | { ok: false; error: string } {
    const profiles = this.enabledProfiles();
    if (profiles.length === 0) return { ok: false, error: '没有启用的 coding agent（「能力」页 › 子智能体 开启 Claude Code / Codex / DeepSeek Harness）' };
    const workspace = input.workspaceId !== undefined ? this.store.getWorkspace(input.workspaceId) : undefined;
    const preferred = input.profile ?? workspace?.defaultProfile;
    const profile = preferred !== undefined && profiles.some((item) => item.name === preferred) ? preferred : this.defaultProfileName();
    const id = `cs_${randomUUID().slice(0, 8)}`;
    const isolation = workspace === undefined ? 'scratch' : workspace.kind === 'git' && workspace.isolation === 'worktree' ? 'worktree' : 'direct';
    const cwd = workspace === undefined ? this.ctx.executor.sessionWorkspaceDir(id) : isolation === 'worktree' ? path.join(this.worktreeRoot(), workspace.id, id) : workspace.path;
    const now = Date.now();
    const agentSessionId = newAgentSessionId();
    this.store.saveAgentSession({ id: agentSessionId, sessionId: id, profile, ordinal: 1, status: 'idle', turnCount: 0, createdAt: now, updatedAt: now });
    this.store.saveSession({
      id,
      ...(workspace !== undefined ? { workspaceId: workspace.id } : {}),
      profile,
      cwd,
      isolation,
      title: EMPTY_SESSION_TITLE,
      status: 'idle',
      currentAgentSessionId: agentSessionId,
      turnCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    // 新建会话时选的工作区就是「当前」：之后没点名工作区的语音委派也落在这里
    if (workspace !== undefined && this.config.currentWorkspaceId !== workspace.id) this.setCurrentWorkspace(workspace.id);
    this.emitSession(id);
    return { ok: true, sessionId: id };
  }

  stopSession(id: string): { ok: boolean; error?: string } {
    const live = this.live.get(id);
    if (live === undefined) return { ok: false, error: '这个会话现在没有在跑' };
    this.ctx.brain.cancel(live.taskId, { reason: 'user_stop' });
    return { ok: true };
  }

  async closeSession(id: string, options: { removeWorktree?: boolean } = {}): Promise<{ ok: boolean; error?: string; note?: string }> {
    const stored = this.store.getSession(id);
    if (stored === undefined) return { ok: false, error: '没有这个会话' };
    if (this.live.has(id)) return { ok: false, error: '会话还在跑，先停掉再关' };
    let note: string | undefined;
    if (options.removeWorktree === true && stored.isolation === 'worktree') {
      const workspace = stored.workspaceId !== undefined ? this.store.getWorkspace(stored.workspaceId) : undefined;
      if (workspace !== undefined) {
        const removed = await removeWorktree(workspace.path, stored.cwd);
        note = removed.removed ? `已删除 worktree（分支 ${stored.branch ?? ''} 保留）` : removed.reason;
      }
    }
    this.store.saveSession({ ...stored, status: 'closed', updatedAt: Date.now() });
    this.emitSession(id);
    return { ok: true, ...(note !== undefined ? { note } : {}) };
  }

  /** 「合回主目录」：worktree 会话的分支合进工作区主目录当前分支（未提交的改动先提交一次）。冲突时撤销、列出冲突文件。 */
  async mergeSession(id: string): Promise<CodingMergeResult & { notFound?: boolean }> {
    const stored = this.store.getSession(id);
    if (stored === undefined) return { ok: false, error: '没有这个会话', notFound: true };
    if (stored.isolation !== 'worktree' || stored.branch === undefined) return { ok: false, error: '这个会话不在独立 worktree 里，改动已经直接在主目录' };
    if (this.live.has(id)) return { ok: false, error: '会话还在跑，等它做完再合并' };
    const workspace = stored.workspaceId !== undefined ? this.store.getWorkspace(stored.workspaceId) : undefined;
    if (workspace === undefined) return { ok: false, error: '找不到这个会话的工作区' };
    const result = await mergeWorktreeBranch(workspace.path, stored.cwd, stored.branch, `CPM-o：${stored.title}`.slice(0, 200));
    if (result.ok) this.emitSession(id);
    return result;
  }

  deleteSession(id: string): { ok: boolean; error?: string } {
    if (this.store.getSession(id) === undefined) return { ok: false, error: '没有这个会话' };
    if (this.live.has(id)) return { ok: false, error: '会话还在跑，先停掉再删' };
    this.store.deleteSession(id);
    if (this.focusSessionId === id) this.focusSessionId = undefined;
    this.emit({ type: 'session_removed', sessionId: id, ts: Date.now() });
    return { ok: true };
  }

  /** 选工作区用的目录浏览（只列子目录；标出已登记的工作区）。 */
  browse(dir?: string): DirListingResult {
    return listDirectory(dir, new Set(this.store.listWorkspaces().map((workspace) => workspace.path)));
  }

  async diff(id: string): Promise<CodingDiff | undefined> {
    const stored = this.store.getSession(id);
    if (stored === undefined) return undefined;
    if (stored.isolation === 'scratch') return { cwd: stored.cwd, available: false, stat: '', patch: '', truncated: false, untracked: [], reason: '临时目录没有改动对比' };
    return workspaceDiff(stored.cwd);
  }

  // ─── 执行体 ───

  private dataDir(): string {
    return path.dirname(this.ctx.executor.workspacesRoot);
  }

  private worktreeRoot(): string {
    const configured = this.config.worktreeRoot.trim();
    return configured !== '' ? configured : path.join(this.dataDir(), 'coding-worktrees');
  }

  /**
   * 定目标（同步：任务一受理就有会话行与轮次行，界面立刻看得到）。
   *
   * 会话：界面指定的 > （语音）界面上开着 / 选中的会话 > 本次通话上次落到的会话 > 同工作区续接窗口内最近的会话 > 新开。
   * 点名了别的工作区时前两个不算；说「新开一个」总是新开（在点名的 / 开着的会话的 / 当前工作区里）。
   * agent：点名的（界面选的 / 话里说的） > 会话当前的 agent > 工作区默认 > 全局默认。
   * Agent 会话（会话里同种 agent 可以有多个）：界面指定的 > 说了「新开一个 X」→ 新开 X 的 > 点名了 X → 会话里最近的 X（没有就新开）
   * > 当前的。换了 Agent 会话 = 这一轮由它接手（runTask 附它没见过的轮次的交接；新开的不续上下文，只有交接）。
   */
  private planTarget(
    task: DelegateTask,
    binding: TaskBinding | undefined,
    utterance?: string,
  ): {
    session: StoredSession;
    workspace?: CodingWorkspace;
    turn: CodingTurn;
    needsWorktree: boolean;
    previousProfile: string;
    agent: StoredAgentSession;
    createdAgent: boolean;
  } {
    const profiles = this.enabledProfiles();
    if (profiles.length === 0) {
      throw new BrainExecutorFailure('没有启用的 coding agent（「能力」页 › 子智能体 开启 Claude Code / Codex / DeepSeek Harness）', '还没有可用的 coding agent，请先在设置里开启 Claude Code 或 Codex');
    }
    const usable = (name: string | undefined): string | undefined => (name !== undefined && profiles.some((item) => item.name === name) ? name : undefined);
    const now = Date.now();
    const voice = binding === undefined;
    let session: StoredSession | undefined;
    let workspace: CodingWorkspace | undefined;
    let named: string | undefined;
    /** 新开一个 Agent 会话（profile 缺省 = 当前这种 agent）。 */
    let freshAgent: { profile?: string } | undefined;
    if (binding?.kind === 'session' && binding.sessionId !== undefined) {
      session = this.store.getSession(binding.sessionId);
      if (session === undefined) throw new BrainExecutorFailure(`会话 ${binding.sessionId} 不存在`, '那个 agent 会话已经不在了');
      workspace = session.workspaceId !== undefined ? this.store.getWorkspace(session.workspaceId) : undefined;
      named = usable(binding.profile);
      if (binding.profile !== undefined && named === undefined) throw new BrainExecutorFailure(`agent 档位 ${binding.profile} 不存在或没启用`, '选的这个 agent 现在用不了');
      if (binding.fresh === true) freshAgent = named !== undefined ? { profile: named } : {};
    } else {
      const workspaces = this.store.listWorkspaces();
      const workspaceOf = (item: StoredSession): CodingWorkspace | undefined => (item.workspaceId !== undefined ? workspaces.find((entry) => entry.id === item.workspaceId) : undefined);
      const text = utterance !== undefined ? `${task.request}\n${utterance}` : task.request;
      const namedWorkspace = matchWorkspace(task.request, workspaces) ?? (utterance !== undefined ? matchWorkspace(utterance, workspaces) : undefined);
      // O5 转述的 message 优先；它没点名时用用户原话（语音转写 / 键入）补认——转述可能丢了「让 codex」「在 xx 里」
      // 点名按全部档位认（含没启用的）：点了没启用的 agent 就明说，不悄悄落到正开着的会话 / 默认 agent 上
      const known = this.ctx.agentRunner.profiles().map((profile) => ({ name: profile.name, label: profile.label }));
      // 语音模型填了 delegate_task 的 agent 参数（实验开关）：认得的档位名优先于按话认名字；不认得的忽略，照旧按话认 / 默认
      const requested = task.agent !== undefined && known.some((profile) => profile.name === task.agent) ? task.agent : undefined;
      const spoken = binding?.profile ?? requested ?? matchProfile(task.request, known) ?? (utterance !== undefined ? matchProfile(utterance, known) : undefined);
      if (spoken !== undefined && usable(spoken) === undefined) {
        const label = this.ctx.agentRunner.profiles().find((profile) => profile.name === spoken)?.label ?? spoken;
        throw new BrainExecutorFailure(`点名的 agent「${label}」（${spoken}）没启用，未执行（coding 前台 › 设置 › Coding agent 打开它）`, `${label} 还没启用，请先在设置里打开它，我再交给它做`);
      }
      named = spoken;
      // 「新开一个 Claude Code」「换个新的」：同一个 Coding 会话里新开一个 Agent 会话（不是新开 Coding 会话）
      freshAgent = voice ? wantsNewAgentSession(text, known) : undefined;
      // 语音委派的锚点：界面上开着 / 选中的会话，其次本次通话上次落到的会话（点名了别的工作区就不算）
      const candidate = voice
        ? [this.focusedSession(), this.voiceBoundSession(task.sessionId)].find(
            (item): item is StoredSession => item !== undefined && (namedWorkspace === undefined || item.workspaceId === namedWorkspace.id),
          )
        : undefined;
      // 锚点正有一轮在跑（不是在停止中）：走到这里的都是新建的任务（补充 / 改口已并进正在跑的任务），所以这是另一件事——
      // 不塞进那个会话，在它的工作区新开一个（2026-12-08 用户：「先让 cc 做件事，再让 codex 做件事，结果都切到了 codex 并且排队」）
      const busyAnchor = candidate !== undefined && this.busyWithOther(candidate.id, task.id) ? candidate : undefined;
      const anchor = busyAnchor === undefined ? candidate : undefined;
      const fresh = binding?.kind === 'new' || (wantsNewSession(text) && freshAgent === undefined) || busyAnchor !== undefined;
      const anchorWorkspace = anchor ?? busyAnchor;
      workspace =
        binding?.workspaceId !== undefined
          ? workspaces.find((item) => item.id === binding.workspaceId)
          : (namedWorkspace ?? (anchorWorkspace !== undefined ? workspaceOf(anchorWorkspace) : this.currentWorkspace(workspaces)));
      if (!fresh && anchor !== undefined) session = anchor;
      else if (!fresh && this.config.sessionReuseMinutes > 0) {
        // 复用最近的会话也跳过正在跑别的事的
        const sessions = this.store.listSessions().filter((item) => !this.busyWithOther(item.id, task.id));
        session = pickSession({ text, sessions, workspaceId: workspace?.id, reuseSince: now - this.config.sessionReuseMinutes * 60_000 });
      }
      if (session === undefined) {
        const profile = named ?? usable(workspace?.defaultProfile) ?? this.defaultProfileName();
        const id = `cs_${randomUUID().slice(0, 8)}`;
        const isolation = workspace === undefined ? 'scratch' : workspace.kind === 'git' && workspace.isolation === 'worktree' ? 'worktree' : 'direct';
        const cwd = workspace === undefined ? this.ctx.executor.sessionWorkspaceDir(task.sessionId ?? id) : isolation === 'worktree' ? path.join(this.worktreeRoot(), workspace.id, id) : workspace.path;
        session = {
          id,
          ...(workspace !== undefined ? { workspaceId: workspace.id } : {}),
          profile,
          cwd,
          isolation,
          title: sessionTitle(task.request),
          status: 'working',
          ...(task.sessionId !== undefined ? { originVoiceSessionId: task.sessionId } : {}),
          turnCount: 0,
          createdAt: now,
          updatedAt: now,
        };
      }
    }
    const previousProfile = session.profile;
    // 这一轮的 Agent 会话（见上）；新开的先落一行（界面马上看得到），没开跑就被停的 runTask 再删掉
    const existing = this.store.agentSessionsOf(session.id);
    const current = existing.find((item) => item.id === session!.currentAgentSessionId);
    let agent: StoredAgentSession | undefined;
    let createdAgent = false;
    if (binding?.agentSessionId !== undefined) {
      agent = existing.find((item) => item.id === binding.agentSessionId);
      if (agent === undefined) throw new BrainExecutorFailure(`agent 会话 ${binding.agentSessionId} 不存在`, '选的那个 agent 会话已经不在了');
      if (usable(agent.profile) === undefined) throw new BrainExecutorFailure(`agent 档位 ${agent.profile} 不存在或没启用`, '选的这个 agent 现在用不了');
    } else {
      const currentProfile = current !== undefined ? usable(current.profile) : undefined;
      const profile = usable(freshAgent?.profile) ?? named ?? currentProfile ?? usable(session.profile) ?? this.defaultProfileName();
      if (freshAgent === undefined) {
        agent =
          profile === currentProfile && current !== undefined
            ? current
            : existing.filter((item) => item.profile === profile).sort((a, b) => b.updatedAt - a.updatedAt)[0];
      }
      if (agent === undefined) {
        const ordinal = Math.max(0, ...existing.filter((item) => item.profile === profile).map((item) => item.ordinal)) + 1;
        agent = { id: newAgentSessionId(), sessionId: session.id, profile, ordinal, status: 'idle', turnCount: 0, createdAt: now, updatedAt: now };
        createdAgent = true;
        this.store.saveAgentSession(agent);
      }
    }
    const profile = agent.profile;
    session = { ...session, profile, currentAgentSessionId: agent.id };
    if (agent.providerSessionId !== undefined) session.providerSessionId = agent.providerSessionId;
    else delete session.providerSessionId;
    if (session.status === 'closed') session = { ...session, status: 'working' };
    // 界面先开的空会话：第一轮用这句话起标题
    if (session.turnCount === 0 && session.title === EMPTY_SESSION_TITLE) session = { ...session, title: sessionTitle(task.request) };
    const needsWorktree = session.isolation === 'worktree' && session.turnCount === 0 && !fs.existsSync(session.cwd);
    const voiceSessionId = voice ? task.sessionId : undefined;
    session = { ...session, status: 'working', turnCount: session.turnCount + 1, updatedAt: now, ...(voiceSessionId !== undefined ? { lastVoiceSessionId: voiceSessionId } : {}) };
    delete session.lastError;
    if (voiceSessionId !== undefined) this.voiceSessions.set(voiceSessionId, session.id);
    const turn: CodingTurn = {
      id: `ct_${randomUUID().slice(0, 8)}`,
      sessionId: session.id,
      taskId: task.id,
      runIds: [],
      prompt: task.request,
      status: 'running',
      source: voice ? 'voice' : 'ui',
      profile,
      agentSessionId: agent.id,
      ...(voiceSessionId !== undefined ? { voiceSessionId } : {}),
      startedAt: now,
    };
    // 会话的当前 agent 等这一轮真正开跑才换（runTask 拿到目录之后）：排队期间界面上还是正在跑的那个 agent
    const stored = this.store.getSession(session.id);
    const persisted: StoredSession = stored === undefined ? session : { ...session, profile: stored.profile };
    if (stored !== undefined) {
      if (stored.providerSessionId !== undefined) persisted.providerSessionId = stored.providerSessionId;
      else delete persisted.providerSessionId;
      if (stored.currentAgentSessionId !== undefined) persisted.currentAgentSessionId = stored.currentAgentSessionId;
    }
    this.store.saveSession(persisted);
    this.store.saveTurn(turn);
    return { session, ...(workspace !== undefined ? { workspace } : {}), turn, needsWorktree, previousProfile, agent, createdAgent };
  }

  /**
   * 这通电话里拍好、还没交给 agent 的照片（从早到晚）。先等正在拍的那张（take_photo 还在 running），最多 PHOTO_IN_FLIGHT_WAIT_MS。
   * 不是语音委派 / 开关关着 / 照片库没装载时为空。
   */
  private async pendingPhotos(voiceSessionId: string | undefined, signal: AbortSignal): Promise<Array<{ id: string; width: number; height: number; path: string }>> {
    if (voiceSessionId === undefined || !this.photoToolEnabled() || !this.ctx.get('photoAlbum')) return [];
    const started = Date.now();
    while (!signal.aborted && Date.now() - started < PHOTO_IN_FLIGHT_WAIT_MS && this.store.photoCallInFlight(voiceSessionId, started - PHOTO_IN_FLIGHT_WAIT_MS)) {
      await new Promise((resolve) => setTimeout(resolve, PHOTO_IN_FLIGHT_POLL_MS));
    }
    return this.readyPhotos(voiceSessionId);
  }

  private readyPhotos(voiceSessionId: string): Array<{ id: string; width: number; height: number; path: string }> {
    const album = this.ctx.get('photoAlbum');
    if (album === undefined) return [];
    const handed = this.store.photosHandedOver(voiceSessionId);
    const since = Date.now() - PHOTO_ATTACH_WINDOW_MS;
    return album
      .list({ sessionId: voiceSessionId, limit: 50 })
      .filter((photo) => !handed.has(photo.id) && photo.createdAt >= since)
      .slice(0, PHOTO_ATTACH_MAX)
      .reverse()
      .flatMap((photo) => {
        const file = album.filePath(photo.id);
        return file !== undefined ? [{ id: photo.id, width: photo.width, height: photo.height, path: file }] : [];
      });
  }

  /**
   * 这一轮跑的这段时间里，同一通电话还有没有别的轮次在跑（还在跑的，或结束在这一轮开始之后的）。
   * 没结束记录的只算 brain 里确实还没收尾的（后台重启留下的残行不算）。
   */
  private overlapsOthers(turn: CodingTurn): boolean {
    if (turn.voiceSessionId === undefined) return false;
    return this.store.voiceTurnsSince(turn.voiceSessionId, turn.startedAt).some((other) => {
      if (other.taskId === turn.taskId) return false;
      if (other.endedAt !== undefined) return true;
      const status = this.ctx.brain.observe(other.taskId)?.status;
      return status !== undefined && status !== 'done' && status !== 'failed' && status !== 'cancelled' && status !== 'destroyed';
    });
  }

  /** 先排会话道再排目录道（固定顺序，不会互相等死）；排队中被停时已占的道一并放掉。 */
  private async acquireLanes(sessionLane: string, dirLane: string, signal: AbortSignal): Promise<() => void> {
    const releaseSession = await this.queue.acquire(sessionLane, signal);
    try {
      const releaseDir = await this.queue.acquire(dirLane, signal);
      return () => {
        releaseDir();
        releaseSession();
      };
    } catch (error) {
      releaseSession();
      throw error;
    }
  }

  /** 这个会话此刻是否有别的任务的一轮在跑（不算正在停止 / 已停的：叫停后换 agent 重做仍落回原会话）。 */
  private busyWithOther(sessionId: string, taskId: string): boolean {
    const running = this.live.get(sessionId);
    if (running === undefined || running.taskId === taskId) return false;
    const status = this.ctx.brain.observe(running.taskId)?.status;
    return status !== 'cancelling' && status !== 'cancelled';
  }

  /** 本次通话上次落到的会话（语音委派没点名工作区、界面上也没开着会话时接着用它）。 */
  private voiceBoundSession(voiceSessionId: string | undefined): StoredSession | undefined {
    if (voiceSessionId === undefined) return undefined;
    const id = this.voiceSessions.get(voiceSessionId);
    if (id === undefined) return undefined;
    const session = this.store.getSession(id);
    if (session === undefined) this.voiceSessions.delete(voiceSessionId);
    return session;
  }

  /**
   * 换了 Agent 会话：把接手的那个没见过的几轮（+ 工作目录里未提交的改动）写成交接说明；不用交接返回 undefined。
   * 新开的 Agent 会话（同种 agent 再开一个也一样）没见过任何一轮：交接这个会话最近几轮。
   */
  private async handoffFor(session: StoredSession, turn: CodingTurn, agent: StoredAgentSession, previousProfile: string): Promise<{ note: string; from: string[] } | undefined> {
    const prior = this.store.turnsOf(session.id).filter((item) => item.id !== turn.id);
    const turns = handoffTurnsForAgentSession(prior, agent.id, previousProfile);
    if (turns.length === 0) return undefined;
    const rows = this.store.agentSessionsOf(session.id);
    const labelOf = (item: CodingTurn): string => {
      const owner = rows.find((row) => row.id === item.agentSessionId);
      if (owner !== undefined) return this.agentLabel(owner, rows);
      const name = item.profile ?? previousProfile;
      return this.ctx.agentRunner.profiles().find((profile) => profile.name === name)?.label ?? name;
    };
    const dirty = session.isolation === 'scratch' ? undefined : await dirtyFiles(session.cwd).catch(() => undefined);
    const labelled = turns.map((item) => ({ ...item, agentLabel: labelOf(item) }));
    const note = handoffNote({ turns: labelled, resumed: agent.providerSessionId !== undefined, ...(dirty !== undefined ? { dirty } : {}) });
    return { note, from: [...new Set(labelled.map((item) => item.agentLabel))] };
  }

  /**
   * 同一个普通文件夹里此刻还有别的 Coding 会话在跑（直接在目录里改，会互相覆盖）：它们是谁、在做什么。
   * worktree / 临时目录各用各的目录，不算。
   */
  private sharedFolderPeers(session: StoredSession): Array<{ agent: string; title: string }> {
    if (session.isolation !== 'direct') return [];
    const peers: Array<{ agent: string; title: string }> = [];
    for (const [sessionId, live] of this.live) {
      if (sessionId === session.id) continue;
      const other = this.store.getSession(sessionId);
      if (other === undefined || other.cwd !== session.cwd || other.isolation !== 'direct') continue;
      const rows = this.store.agentSessionsOf(sessionId);
      const owner = rows.find((row) => row.id === live.agentSessionId);
      const agent = owner !== undefined ? this.agentLabel(owner, rows) : (this.ctx.agentRunner.profiles().find((item) => item.name === other.profile)?.label ?? other.profile);
      peers.push({ agent, title: this.ctx.brain.observe(live.taskId)?.request ?? other.title });
    }
    return peers;
  }

  private async runTask(task: DelegateTask, io: BrainTaskExecutorIo): Promise<{ conclusion: string }> {
    const binding = parseBinding(task.mode);
    const utterance = binding === undefined ? await io.utterance(UTTERANCE_WAIT_MS) : undefined;
    if (io.signal.aborted) throw new BrainExecutorFailure('任务已停止', '任务已停止');
    const plan = this.planTarget(task, binding, utterance);
    let session = plan.session;
    let turn = plan.turn;
    let agent = plan.agent;
    const live: LiveSession = { taskId: task.id, agentSessionId: agent.id, lastProgressAt: 0, io };
    // 同一会话里已有一轮在跑（叫停后换 agent 重做）：先不占它的位置，拿到目录再接手
    if (!this.live.has(session.id)) this.live.set(session.id, live);
    this.sessionOfTask.set(task.id, session.id);
    this.emitSession(session.id);
    this.emitTurn(turn);
    const label = this.agentLabel(agent, this.store.agentSessionsOf(session.id));
    let release: (() => void) | undefined;
    const holder = { label, title: task.request };
    // 排队的两条道：同一会话的轮次一个接一个（叫停后换 agent 重做也等前一轮停干净）；同一目录里同一个 agent 一个接一个，
    // 不同 agent 不互等（2026-12-08 用户：「换了 coding agent 肯定不是排队了」）——worktree 会话本来就各用各的目录
    let sessionLane = '';
    let dirLane = '';
    let outcome: { status: CodingTurn['status']; summary?: string; result?: string; error?: string } = { status: 'failed' };
    try {
      if (plan.needsWorktree && plan.workspace !== undefined) {
        io.progress('tool', '正在为这个会话建独立的 git worktree');
        const created = await createWorktree(plan.workspace.path, this.worktreeRoot(), plan.workspace.id, session.id, session.title);
        if (!created.ok) throw new BrainExecutorFailure(created.error, '没能给这个任务建独立的工作目录');
        session = { ...session, cwd: created.dir, branch: created.branch };
        this.store.saveSession(session);
        this.emitSession(session.id);
      }
      sessionLane = `session\u0000${session.id}`;
      dirLane = dirLaneKey(session.cwd, session.profile);
      if (!fs.existsSync(session.cwd)) {
        throw new BrainExecutorFailure(`工作目录不见了：${session.cwd}`, '这个工作区的目录已经不在了，请在界面里检查工作区');
      }
      if (this.queue.isBusy(sessionLane) || this.queue.isBusy(dirLane)) {
        const ahead = this.dirHolders.get(dirLane) ?? this.dirHolders.get(sessionLane);
        const aheadText = ahead !== undefined ? `${ahead.label}「${clipMiddle(ahead.title, 24)}」` : '另一个 agent';
        io.progress('thinking', `同一个目录里 ${aheadText} 还在跑，排在它后面，做完就轮到这件`);
        this.setLive(session.id, { progress: `排队中：排在 ${aheadText} 后面` });
      }
      release = await this.acquireLanes(sessionLane, dirLane, io.signal);
      this.dirHolders.set(sessionLane, holder);
      this.dirHolders.set(dirLane, holder);
      // 拿到目录、真正开跑：这时才把会话的当前 Agent 会话换成这一轮的（规划时只记在这一轮上）
      this.live.set(session.id, live);
      {
        const latest = this.store.getSession(session.id) ?? session;
        const started: StoredSession = { ...latest, profile: agent.profile, currentAgentSessionId: agent.id, status: 'working', updatedAt: Date.now() };
        if (agent.providerSessionId !== undefined) started.providerSessionId = agent.providerSessionId;
        else delete started.providerSessionId;
        this.store.saveSession(started);
        agent = { ...(this.store.getAgentSession(agent.id) ?? agent), status: 'working', updatedAt: Date.now() };
        this.store.saveAgentSession(agent);
        this.emitSession(session.id);
      }
      const runDir = path.join(this.dataDir(), 'coding-runs', session.id);
      let request = [task.request, ...io.takeMailbox(), ...originalWordsNote(task.request, utterance)].join('\n');
      // 同一会话里换了 agent：把它没见过的轮次交接给它（不替用户回退任何改动）
      const handoff = await this.handoffFor(session, turn, agent, plan.previousProfile);
      if (handoff !== undefined) io.progress('thinking', `把 ${handoff.from.join('、')} 之前做的交接给 ${label}`, label);
      let prompt = handoff !== undefined ? `${handoff.note}\n\n【用户这次的要求】\n${request}` : request;
      let text = '';
      // 同一个普通文件夹里别的会话也在改：提醒 agent 别动对方的文件（worktree 才真正隔开）
      const peers = this.sharedFolderPeers(session);
      if (peers.length > 0) io.progress('thinking', `同一个文件夹里 ${peers.map((peer) => peer.agent).join('、')} 也在改，已提醒 ${label} 别动它的文件`, label);
      for (let round = 0; ; round += 1) {
        const instructions = runInstructions({
          ...(peers.length > 0 ? { sharedWith: peers } : {}),
          agentLabel: label,
          cwd: session.cwd,
          ...(plan.workspace !== undefined ? { workspaceName: plan.workspace.name } : {}),
          isolation: session.isolation,
          ...(session.branch !== undefined ? { branch: session.branch } : {}),
          summaryMaxChars: this.config.summaryMaxChars,
          extra: this.config.extraInstructions,
          language: taskLanguage(task),
        });
        // 这通电话里拍好、还没交出去的照片随这一轮交给 agent（文字里给路径，支持图片的 agent 另附原图）
        const photos = await this.pendingPhotos(turn.voiceSessionId, io.signal);
        if (photos.length > 0) {
          turn.photos = [...(turn.photos ?? []), ...photos.map(({ id, width, height }) => ({ id, width, height }))];
          this.store.saveTurn(turn);
          this.emitTurn(turn);
        }
        io.progress('tool', round === 0 ? `交给 ${label} 处理` : `把你补充的要求接着交给 ${label}`, label);
        if (session.isolation === 'scratch') this.ctx.executor.aliasWorkspace(task.id, session.cwd);
        const photoText = photos.length > 0 ? `\n${photosNote(photos, taskLanguage(task))}` : '';
        const result = await this.ctx.agentRunner.run(`${prompt}${photoText}\n${instructions}`, session.profile, {
          taskId: task.id,
          ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
          displayTask: request,
          signal: io.signal,
          subscribeFollowUps: (deliver) => io.watchMailbox(async (message) => {
            // 纯文字可以随时追加；拍摄中或待交付的照片仍和说明一起走普通 prompt。
            const sid = turn.voiceSessionId;
            if (sid !== undefined && this.photoToolEnabled()) {
              if (this.store.photoCallInFlight(sid, Date.now() - PHOTO_IN_FLIGHT_WAIT_MS) || this.readyPhotos(sid).length > 0) return false;
            }
            return deliver(message);
          }),
          ...(session.providerSessionId !== undefined ? { resumeSessionId: session.providerSessionId } : {}),
          // 权限档：工作区单独设了用它，否则用 coding 前台自己的（默认 auto：只问高风险）——不跟全局 permission.tier
          permissionTier: plan.workspace?.permissionTier ?? this.config.permissionTier,
          // shared：同一目录里不同 agent 可以同时跑（上面按 agent 排过队了）
          ...(session.isolation !== 'scratch' ? { workspace: { root: session.cwd, runDir, shared: true } } : {}),
          ...(photos.length > 0 ? { images: photos.map((photo) => ({ path: photo.path, mimeType: 'image/jpeg' })) } : {}),
        });
        if (result.runId !== undefined) turn.runIds.push(result.runId);
        if (result.sessionId !== undefined && result.sessionId !== agent.providerSessionId) {
          agent = { ...agent, providerSessionId: result.sessionId, updatedAt: Date.now() };
          this.store.saveAgentSession(agent);
          session = { ...session, providerSessionId: result.sessionId };
          const latest = this.store.getSession(session.id);
          if (latest !== undefined && latest.currentAgentSessionId === agent.id) this.store.saveSession({ ...latest, providerSessionId: result.sessionId });
        }
        this.store.saveTurn(turn);
        if (io.signal.aborted) {
          outcome = { status: 'cancelled', ...(result.resultText !== undefined ? { result: result.resultText } : {}) };
          return { conclusion: '' };
        }
        if (!result.ok) {
          const reason = (result.error ?? '未知原因').split('\n')[0]!.slice(0, 300);
          outcome = { status: 'failed', error: result.error ?? reason, ...(result.resultText !== undefined ? { result: result.resultText } : {}) };
          throw new BrainExecutorFailure(`${label}：${result.error ?? reason}`, `${label}这次没做完：${reason.slice(0, 60)}`);
        }
        text = result.resultText ?? '';
        if (round >= this.config.maxFollowUpRounds) break; // 留给 brain 收尾时报告未送达的条数
        const more = io.takeMailbox();
        if (more.length === 0) break;
        prompt = more.join('\n');
        request = prompt;
        text = '';
      }
      const spoken = spokenConclusion(text, label, this.config.summaryMaxChars, taskLanguage(task));
      outcome = { status: 'done', summary: spoken.spoken, result: spoken.body };
      // 回给 O5 的那句：这通电话里同时还有别的在跑（或刚跑完）时点明是哪个 agent 的哪件，界面上的摘要不变
      return { conclusion: this.overlapsOthers(turn) ? labelledConclusion(spoken.spoken, label, task.request, taskLanguage(task)) : spoken.spoken };
    } catch (error) {
      if (io.signal.aborted) {
        outcome = { status: 'cancelled' };
        return { conclusion: '' };
      }
      if (outcome.error === undefined) outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      for (const lane of [sessionLane, dirLane]) if (this.dirHolders.get(lane) === holder) this.dirHolders.delete(lane);
      const started = release !== undefined;
      release?.();
      // 只删自己的：同一会话里后一轮可能已经接手
      if (this.live.get(session.id) === live) this.live.delete(session.id);
      const now = Date.now();
      // 新开的 Agent 会话没开跑就被停了：不留空壳
      if (!started && plan.createdAgent) {
        this.store.deleteAgentSession(agent.id);
        const { agentSessionId: _dropped, ...rest } = turn;
        turn = rest;
      }
      const finalTurn: CodingTurn = {
        ...turn,
        status: outcome.status,
        endedAt: now,
        ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
        ...(outcome.result !== undefined ? { result: clipMiddle(outcome.result, TURN_RESULT_MAX_CHARS) } : {}),
        ...(outcome.error !== undefined ? { error: outcome.error.slice(0, 2_000) } : {}),
      };
      this.store.saveTurn(finalTurn);
      const latest = this.store.getSession(session.id) ?? session;
      // 排队时就被停的一轮（没开跑）不动会话的 agent；同一会话里还有别的一轮在跑时也不把会话标成空闲
      const othersRunning = this.live.has(session.id);
      const next: StoredSession = {
        ...latest,
        ...(started ? { profile: agent.profile, currentAgentSessionId: agent.id, providerSessionId: agent.providerSessionId ?? latest.providerSessionId } : {}),
        status: othersRunning ? latest.status : outcome.status === 'failed' ? 'failed' : 'idle',
        updatedAt: now,
        ...(outcome.summary !== undefined ? { lastSummary: outcome.summary } : {}),
      };
      if (next.providerSessionId === undefined) delete next.providerSessionId;
      if (outcome.status === 'failed' && outcome.error !== undefined) next.lastError = outcome.error.slice(0, 500);
      else delete next.lastError;
      this.store.saveSession(next);
      if (started) {
        const row = this.store.getAgentSession(agent.id) ?? agent;
        this.store.saveAgentSession({
          ...row,
          status: outcome.status === 'failed' ? 'failed' : 'idle',
          turnCount: row.turnCount + 1,
          updatedAt: now,
          ...(outcome.summary !== undefined ? { lastSummary: outcome.summary } : {}),
        });
      }
      this.emitTurn(finalTurn);
      this.emitSession(session.id);
    }
  }

  private setLive(sessionId: string, patch: Partial<Pick<LiveSession, 'progress' | 'waiting' | 'runId'>>): void {
    const live = this.live.get(sessionId);
    if (live === undefined) return;
    Object.assign(live, patch);
    if ('waiting' in patch && patch.waiting === undefined) delete live.waiting;
    const stored = this.store.getSession(sessionId);
    if (stored === undefined) return;
    const status = live.waiting !== undefined ? 'needs_you' : 'working';
    if (stored.status !== status) this.store.saveSession({ ...stored, status, updatedAt: Date.now() });
    this.emitSession(sessionId);
  }

  /** agent-runner 运行事件 → 会话的进度 / 等你（只看本插件派出的任务）。 */
  private onRunEvent(event: AgentRunEvent): void {
    const sessionId = this.sessionOfTask.get(event.run.taskId);
    if (sessionId === undefined) return;
    const live = this.live.get(sessionId);
    if (live === undefined || live.taskId !== event.run.taskId) return;
    if (event.type === 'finished') return;
    const waiting = event.run.waiting;
    const progressText = event.run.progressText ?? event.run.lastProgress?.text;
    const nextWaiting: CodingSession['waiting'] | undefined =
      waiting !== undefined ? { kind: waiting.kind, text: waiting.text, ...(waiting.promptId !== undefined ? { promptId: waiting.promptId } : {}) } : undefined;
    const waitingChanged = JSON.stringify(nextWaiting) !== JSON.stringify(live.waiting);
    this.setLive(sessionId, {
      runId: event.run.runId,
      waiting: nextWaiting,
      ...(progressText !== undefined ? { progress: progressText.slice(0, 120) } : {}),
    });
    const io = live.io;
    if (io === undefined) return;
    if (waitingChanged && nextWaiting !== undefined) {
      io.progress(nextWaiting.kind === 'approval' ? 'awaiting_auth' : 'awaiting_user', nextWaiting.text);
      return;
    }
    const now = Date.now();
    if (progressText !== undefined && progressText !== live.lastProgressText && now - live.lastProgressAt >= PROGRESS_MIN_INTERVAL_MS) {
      live.lastProgressAt = now;
      live.lastProgressText = progressText;
      io.progress('tool', progressText.slice(0, 200), event.run.currentTool);
    }
  }
}

export { takeoverCommand as codingTakeoverCommand };

export const name = 'coding-agent';
export const inject = {
  sqlite: { required: false },
  configCenter: { required: true },
  configRegistry: { required: true },
  executor: { required: true },
  brain: { required: true },
  agentRunner: { required: true },
  userPrompt: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('codingAgent', new CodingAgentCenter(ctx));
}

/** 用户原话和转述明显不同时附给 agent（转述可能丢了条件；原话是语音转写，可能有误听）。 */
/** agent 口播总结用的语言：界面直接发的看界面语言，语音委派看会话的 locale（session.start.locale，跟随 coding 前台的界面语言）。 */
export function taskLanguage(task: { language?: PromptLanguageBase; runtimeContext?: { locale?: string } }): PromptLanguageBase {
  if (task.language !== undefined) return task.language;
  return /^en\b/i.test(task.runtimeContext?.locale ?? '') ? 'en' : 'zh-CN';
}

/** 交给 agent 的照片说明：路径 + 尺寸；支持图片的 agent 同时收到原图，不支持的按路径自己打开。 */
export function photosNote(photos: ReadonlyArray<{ path: string; width: number; height: number }>, language: PromptLanguageBase): string {
  const list = photos.map((photo) => `- ${photo.path}（${photo.width}×${photo.height}）`).join('\n');
  if (language === 'en') {
    const enList = photos.map((photo) => `- ${photo.path} (${photo.width}×${photo.height})`).join('\n');
    return `[Photos from the user]\nThe user just took ${photos.length === 1 ? 'a photo' : `${photos.length} photos`} with their camera:\n${enList}\nIf the image${photos.length === 1 ? ' is' : 's are'} not attached to this message, open the path${photos.length === 1 ? '' : 's'} above.`;
  }
  return `【用户拍的照片】\n用户刚用摄像头拍了 ${photos.length} 张照片：\n${list}\n这条消息里没有附带图片时，打开上面的路径查看。`;
}

function originalWordsNote(request: string, utterance: string | undefined): string[] {
  if (utterance === undefined) return [];
  const flat = (text: string): string => text.replace(/\s+/g, '');
  if (flat(utterance) === '' || flat(request).includes(flat(utterance))) return [];
  return ['', `【用户原话（语音转写，可能有误听）】${utterance}`];
}
