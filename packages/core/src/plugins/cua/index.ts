/**
 * cua 插件 —— 桌宠「只操作电脑 / 指令操作」模式（语音 / MiniCPM-o 5.5 指令 → 动作规划 → 原生辅助进程执行；不出声，只推动作开始 / 完成的文字）。
 *
 * 三种控制方式（配置 cua.route）：
 * - livepilot：纯音频前台处理聊天和分步委派，后台 LivePilot 观察桌面、规划、执行和核验。
 * - asr（后台指令模型直接控制）：本机 silero VAD + 流式 zipformer（中途稿）+ SenseVoice（定稿）。说话过程中中途稿稳定就投机调用指令模型，
 *   定稿与投机稿足够相似即直接复用（见 audio-session.ts）。admin-server /ws/cua 接麦克风 PCM，推 cua.event。
 * - o5（MiniCPM-o 5.5 控制 / Freefall 模式）：由 interaction-bridge 接线——MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用 act / find / check / say / draw 工具控制电脑；
 *   本插件为 MiniCPM-o 5.5 的每次工具调用执行定位 / 动作 / 绘制 / 回复，并提供截图帧与提示词 / 工具定义（openLiveSession / captureVideoFrame / planner.ts）。
 *
 * 指令模式使用独立的模型设置（llmEndpoint / llmModel / llmApiKey / llmExtraBody / llmTimeoutMs / llmHedgeMs，默认取 RELEASE_PROFILE.cua），
 * 不与后台任务模型混用。提示词中英文两版（systemPromptZh/En、o5PromptZh/En），按界面语言自动选择；预热可单独开关（prewarmEnabled）。
 *
 * 本插件负责：
 * - 原生辅助进程（desktop/cua-helper）生命周期：首次用到才拉起，dispose 时停掉；
 * - 已安装应用清单（进规划提示词的缓存前缀，10 分钟刷新）；屏幕快照（1.5s 缓存 + 开口时预取）；
 * - 模型预热（节流：开口 / 会话开始时最多每 prewarmIntervalSec 一次，max_tokens=1，只为热连接与前缀缓存；prewarmEnabled=false 时一律跳过）。
 */
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import { z } from 'zod';
import type { CuaAudioSession, CuaAudioSessionOptions, CuaCommandResult, CuaEvent, CuaGateway, CuaOverlayEvent, CuaPermission, CuaPermissionStatus, CuaRoute, CuaStatusView } from '@cpmo/protocol';
import { CUA_ROUTES, CUA_SETTINGS_PANES, RELEASE_PROFILE } from '@cpmo/protocol';
import { DEFAULT_DATA_DIR, asrModelsRoot, resolveWorkspaceRoot } from '../../constants';
import { ConfigurablePlugin, defineConfigSpec, resolveSecret } from '../../services/configurable';
import { ASR_LOCAL_MODELS, ASR_STREAMING_MODELS, asrModelDir } from '../asr/local-models';
import type { CuaAsrWorkerData } from './asr-worker';
import { CuaAsrAudioSession } from './audio-session';
import { CuaHelperClient, resolveHelperBinPath } from './helper-client';
import { LivePilotSession } from './livepilot-session';
import { CuaConversation } from './conversation';
import {
  cuaPromptLanguage,
  DEFAULT_CUA_O5_PROMPT_EN,
  DEFAULT_CUA_O5_PROMPT_ZH,
  DEFAULT_CUA_SYSTEM_PROMPT,
  DEFAULT_CUA_SYSTEM_PROMPT_EN,
  prewarmPlan,
  prewarmPlanner,
  renderUserContent,
  sameScreenText,
  type CuaPlannerConfig,
} from './planner';
import { cuaTrace } from './trace';
import { CuaRunner, type CuaLiveSession } from './runner';
import type { CuaHelperApp, CuaHelperObserveResult, CuaScreenshot } from './types';

export { CuaHelperClient, resolveHelperBinPath } from './helper-client';
export { CuaRunner, describeStep, describeCommand, NO_CHANGE_NOTE, NO_CHANGE_NOTE_EN } from './runner';
export type { CuaLiveCallOutcome, CuaLiveSession, CuaLiveToolCall, CuaRunOptions, CuaRunnerDeps } from './runner';
export {
  CUA_LIVE_TOOL_NAMES,
  CUA_PLANNER_TOOL_DEFS,
  CUA_PLANNER_TOOL_DEFS_EN,
  CUA_PLANNER_TOOLS,
  CuaPlanStream,
  DEFAULT_CUA_O5_PROMPT_EN,
  DEFAULT_CUA_O5_PROMPT_ZH,
  DEFAULT_CUA_SYSTEM_PROMPT,
  DEFAULT_CUA_SYSTEM_PROMPT_EN,
  SAME_SCREEN_TEXT,
  SAME_SCREEN_TEXT_EN,
  buildPlanMessages,
  cuaPlannerToolDefs,
  cuaPromptLanguage,
  formatScreen,
  prewarmPlan,
  prewarmPlanner,
  renderUserContent,
  sameScreenText,
} from './planner';
export type { CuaPlannerConfig, CuaPromptLanguage, CuaToolCall } from './planner';
export { parseLine, lineVerb } from './commands';
export { parseDrawLine, DrawBudget } from './draw';
export { matchAx, Resolver, Grounder } from './resolve';
export { textSimilarity, CuaAsrAudioSession } from './audio-session';

export const CUA_NAMESPACE = 'cua';
/** 指令模式模型 key 兜底环境变量（先 CUA_LLM_API_KEY，再 DEEPSEEK_API_KEY）。 */
export const ENV_CUA_LLM_API_KEY = 'CUA_LLM_API_KEY';
export const ENV_DEEPSEEK_API_KEY = 'DEEPSEEK_API_KEY';

const DEFAULT_EXTRA_BODY = '{"thinking":{"type":"disabled"}}';
const INSTALLED_APPS_TTL_MS = 10 * 60_000;
const SCREEN_TTL_MS = 3_000;
const OBSERVE_TIMEOUT_MS = 1_200;
const SCREENSHOT_TIMEOUT_MS = 1_500;
/** 从录屏流取最新一帧的超时（正常 10–25ms；超时就用开口时那张）。 */
const LATEST_FRAME_TIMEOUT_MS = 400;
/** 常驻录屏帧率上限（画面不变不出帧）。 */
const STREAM_FPS = 5;
/** 等界面稳定：轮询间隔、最少等多久、动作之后画面动过并静止多久算稳定。 */
const SETTLE_POLL_MS = 100;
const SETTLE_MIN_MS = 150;
const SETTLE_QUIET_MS = 400;
const STREAM_RETRY_MS = 30_000;
/** screenshot=auto：元素少于这个数才附截图。 */
const SCREENSHOT_AUTO_MIN_ELEMENTS = 15;
const MAX_INSTALLED_APPS = 400;

/**
 * 设置页两处「推荐哪些模型」的那一句 —— 按发行口径里的清单拼，源码里不写任何模型名。
 *
 * 推荐谁是**逐发行不同的数据**（`RELEASE_PROFILE.cua.recommended`，各发行版由导出 overlay 整份替换），
 * 写死在文案里就等于把某一个发行版的模型名焊进公共代码。清单为空时显式退化成一句通用说明，
 * 而不是渲染出一个空列表或半句话。
 */
function recommendedModelsNote(): string {
  const picks = RELEASE_PROFILE.cua.recommended;
  if (picks.length === 0) return '任何 OpenAI 兼容模型均可。';
  return `推荐 ${picks.map((pick) => `${pick.label}（${pick.model}）`).join('、')}；其他 OpenAI 兼容模型也可。`;
}

export const cuaConfigSpec = defineConfigSpec({
  namespace: CUA_NAMESPACE,
  label: '指令操作',
  description:
    '桌宠「指令操作」模式：说一句（或键入一句）电脑操作指令，由指令模式模型规划动作（点击 / 输入 / 绘制标注等）并由本机辅助进程执行；' +
    '操作时保持安静，桌宠显示动作和进度。LivePilot 可用 MiniCPM-o 5.5 直接回答聊天。' +
    '控制方式三种：livepilot＝纯音频委派，后台规划执行；asr＝后台指令模型直接控制（本机 VAD + ASR，指令模型规划）；o5＝MiniCPM-o 5.5 控制（Freefall 模式，MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用工具控制电脑）。' +
    '指令模式模型独立设置（不与后台任务模型混用），可单独开关预热，提示词支持中英文两版（按界面语言自动选择）。' +
    '仅 macOS 桌面客户端可用，需要在系统设置里给应用开「辅助功能」与「屏幕录制」权限。',
  schema: z.object({
    route: z.enum(CUA_ROUTES),
    llmEndpoint: z.string().min(1),
    llmModel: z.string().min(1),
    llmApiKey: z.string(),
    llmExtraBody: z.string(),
    llmTimeoutMs: z.number().int().min(1_000).max(120_000),
    llmHedgeMs: z.number().int().min(0).max(10_000),
    prewarmEnabled: z.boolean(),
    systemPromptZh: z.string(),
    systemPromptEn: z.string(),
    o5PromptZh: z.string(),
    o5PromptEn: z.string(),
    prewarmIntervalSec: z.number().int().min(0).max(3_600),
    vadThreshold: z.number().min(0.05).max(0.99),
    vadMinSilenceMs: z.number().int().min(100).max(2_000),
    prerollMs: z.number().int().min(0).max(1_500),
    stableMs: z.number().int().min(0).max(1_000),
    earlyMs: z.number().int().min(0).max(1_000),
    speculative: z.boolean(),
    confirmRisky: z.boolean(),
    dryRun: z.boolean(),
    maxRounds: z.number().int().min(1).max(30),
    maxSteps: z.number().int().min(1).max(50),
    helperPath: z.string(),
    screenshot: z.enum(['off', 'auto', 'always']),
    screenshotMaxWidth: z.number().int().min(480).max(2560),
    livePilotRemember: z.boolean().default(false),
    screenshotReuse: z.number().min(0).max(0.2),
    historyTurns: z.number().int().min(0).max(30),
  }),
  defaults: {
    route: 'asr',
    // 指令模式的模型独立设置（不与后台任务模型混用），开箱默认跟本棵树的发行口径
    // （@cpmo/protocol 的 release-profile.ts，导出时整份替换）：端点、模型名与推荐清单都在那份数据里，
    // 这里一个具体取值都不写；已配过的用户不受影响（配置文件 > DB > 代码默认）。
    llmEndpoint: RELEASE_PROFILE.cua.endpoint,
    llmModel: RELEASE_PROFILE.cua.model,
    llmApiKey: '',
    llmExtraBody: DEFAULT_EXTRA_BODY,
    llmTimeoutMs: 15_000,
    llmHedgeMs: 1_200,
    prewarmEnabled: true,
    systemPromptZh: DEFAULT_CUA_SYSTEM_PROMPT,
    systemPromptEn: DEFAULT_CUA_SYSTEM_PROMPT_EN,
    o5PromptZh: DEFAULT_CUA_O5_PROMPT_ZH,
    o5PromptEn: DEFAULT_CUA_O5_PROMPT_EN,
    prewarmIntervalSec: 60,
    vadThreshold: 0.5,
    vadMinSilenceMs: 300,
    prerollMs: 400,
    stableMs: 100,
    earlyMs: 120,
    speculative: true,
    confirmRisky: true,
    dryRun: false,
    maxRounds: 6,
    maxSteps: 12,
    helperPath: '',
    screenshot: 'always',
    screenshotMaxWidth: 1280,
    livePilotRemember: false,
    screenshotReuse: 0.01,
    historyTurns: 8,
  },
  blankMeansUnset: ['helperPath', 'systemPromptZh', 'systemPromptEn', 'o5PromptZh', 'o5PromptEn'],
  uiHints: {
    route: {
      label: '控制方式',
      help:
        'livepilot＝OpenGenie 实时分步委派，后台指令模型看屏幕、执行和核验。' +
        'asr＝后台指令模型直接控制（默认）：本机 VAD + 语音识别，把指令交给指令模型用 act / find / check / say / draw 规划，再由本机执行；' +
        'o5＝MiniCPM-o 5.5 控制（Freefall 模式）：由 MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用 act / find / check / say / draw 工具控制电脑（需要语音模型连接可用）。',
      tier: 'common',
    },
    llmEndpoint: {
      label: '指令模式模型端点',
      help:
        '指令操作模式独立使用的模型接口根（独立于后台任务模型，不与后者混用），OpenAI 兼容接口，如 https://api.deepseek.com（自动补 /chat/completions）。' +
        recommendedModelsNote(),
      tier: 'common',
    },
    llmModel: {
      label: '指令模式模型名',
      help:
        '指令操作模式独立使用的模型名，即请求 body 里的 model 字段（独立于后台任务模型，不与后者混用）。' +
        recommendedModelsNote(),
      tier: 'common',
    },
    llmApiKey: {
      label: '指令模式模型 API Key',
      help: '指令操作模式独立模型的密钥（独立于后台任务模型），明文存本地库；留空依次回退环境变量 CUA_LLM_API_KEY、DEEPSEEK_API_KEY。',
      tier: 'common',
      secret: true,
    },
    llmExtraBody: {
      label: '额外请求参数',
      help: '合并进请求体的 JSON 对象。默认关闭思考（{"thinking":{"type":"disabled"}}）：开思考首个动作慢 0.2–0.7s。',
      tier: 'advanced',
    },
    llmTimeoutMs: { label: '指令模型超时（ms）', tier: 'advanced' },
    llmHedgeMs: {
      label: '慢请求补发（ms）',
      help: '发出后这么久还没出第一个动作，就再并行发一份同样的请求，用先出动作的那份（另一份立刻取消）。压住指令模型偶尔的慢请求，代价是偶尔多一次请求费用；0＝不补发。',
      tier: 'advanced',
    },
    prewarmEnabled: {
      label: '开启预热',
      help: '进入 LivePilot 指令模式时预先建立一条 MiniCPM-o 5.5 连接，最多保留 60 秒，不采集麦克风。会话开始或开口时预热后台指令模型。关闭后不发预热请求。',
      tier: 'common',
    },
    systemPromptZh: {
      label: '指令模型系统提示词（中文）',
      help: 'asr 路线（后台指令模型直接控制）的系统提示词，界面语言为中文（或未设置）时使用；留空用内置默认。',
      tier: 'advanced',
    },
    systemPromptEn: {
      label: '指令模型系统提示词（英文）',
      help: 'asr 路线（后台指令模型直接控制）的系统提示词，界面语言为非中文时使用；留空用内置默认。',
      tier: 'advanced',
    },
    o5PromptZh: {
      label: 'MiniCPM-o 5.5 提示词（中文）',
      help: 'o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）的系统提示词，界面语言为中文（或未设置）时使用；留空用内置默认。',
      tier: 'advanced',
    },
    o5PromptEn: {
      label: 'MiniCPM-o 5.5 提示词（英文）',
      help: 'o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）的系统提示词，界面语言为非中文时使用；留空用内置默认。',
      tier: 'advanced',
    },
    prewarmIntervalSec: {
      label: '预热间隔（秒）',
      help: '「开启预热」打开时，开口或会话开始时，若距上次请求超过这个间隔就先发一次极小请求热连接与前缀缓存；0＝不预热。',
      tier: 'advanced',
    },
    vadThreshold: { label: 'VAD 阈值', help: 'silero 人声概率阈值（asr 入口）。', tier: 'advanced' },
    vadMinSilenceMs: { label: '断句静音（ms）', help: '说完后静音多久算一句结束（asr 入口）；越短越快、越容易把一句话切断。', tier: 'advanced' },
    prerollMs: { label: '前置缓冲（ms）', help: '开口前保留的音频，防吃掉第一个字（asr 入口）。', tier: 'advanced' },
    stableMs: { label: '中途稿稳定时长（ms）', help: '中途稿多久没变就拿去投机规划（asr 入口）。', tier: 'advanced' },
    earlyMs: { label: '提前定稿静音（ms）', help: '尾部静音达到这个时长就先定稿并提前规划，断句确认后直接用（asr 入口）；0＝不提前。', tier: 'advanced' },
    speculative: { label: '边说边规划', help: '使用 ASR 时，说话过程中就用中途稿提前规划；忽略首尾空白后仅在定稿与中途稿完全一致时复用规划，否则按定稿重新规划。LivePilot 在长句中提醒 MiniCPM-o 5.5 及时委派听全的第一步和后续步骤，不启用独立语音转写。', tier: 'advanced' },
    confirmRisky: { label: '不可逆操作先确认', help: '关窗口、退出应用、发送等操作不直接执行，桌宠提示后由用户再说一遍确认。', tier: 'common' },
    dryRun: { label: '演练模式', help: '只规划、解析参数，不真正操作电脑（测试用）。', tier: 'advanced' },
    maxRounds: { label: '最多规划轮数', help: '需要看新屏幕再继续时的轮数上限。', tier: 'advanced' },
    maxSteps: { label: '单条指令最多动作数', help: '一条指令（含多轮）最多执行几个真正的操作；等待、看屏幕不算。', tier: 'advanced' },
    screenshot: {
      label: '附带截图',
      help:
        'always＝每次看屏幕都附一张截图给指令模型（默认；模型能看到元素列表读不出的界面，并按截图坐标点击）；' +
        'auto＝只在元素列表读不出多少时附；off＝只给元素列表。需要在系统设置里给应用开「屏幕录制」权限；截图会发送给指令模型服务。',
      tier: 'common',
    },
    screenshotMaxWidth: { label: '截图宽度（像素）', help: '截图缩放到的最大宽度；越大越清楚、请求越慢。', tier: 'advanced' },
    livePilotRemember: {
      label: 'LivePilot 跨会话记忆',
      help: '在本机保留最近 6 小时内最多 16 条任务摘要，可能含文件名和查到的信息。默认关闭，关闭后清除已有摘要。',
      tier: 'advanced',
    },
    screenshotReuse: {
      label: '截图沿用阈值',
      help:
        '和上次发给指令模型的截图相比，画面变化（按格子比较亮度）不超过这个比例就沿用上次那张（默认 0.01＝1%：光标闪烁、时钟走字不算变化），' +
        '模型那边的缓存能命中、规划更快；0＝每次都用最新画面。',
      tier: 'advanced',
    },
    historyTurns: {
      label: '对话历史轮数',
      help: '指令模型能看到最近几轮的指令、截图与执行结果（能接着上一句说，如回答它的提问、「再点下一个」）；超过后砍掉前一半。0＝不带历史。闲置 5 分钟自动清空。',
      tier: 'advanced',
    },
    helperPath: { label: '辅助进程路径', help: '留空自动查找（环境变量 CPM_CUA_HELPER → 仓库 desktop/cua-helper/bin → 应用包 Resources）。', tier: 'advanced' },
  },
});

export interface CuaStatus extends CuaStatusView {
  permissions: NonNullable<CuaStatusView['permissions']>;
}

const UNKNOWN_PERMISSIONS: NonNullable<CuaStatusView['permissions']> = {
  accessibility: null,
  screen_recording: null,
  post_events: null,
  input_monitoring: null,
  microphone: null,
};

export interface CuaRunCommandOptions {
  commandId?: string;
  route?: CuaRoute;
  emit?: (event: CuaEvent) => void;
  signal?: AbortSignal;
  /** 界面语言（决定提示词语言；缺省沿用最近一次音频会话记录的语言）。 */
  locale?: string;
}

/** MiniCPM-o 5.5 freefall live 会话的打开选项（interaction-bridge 接线用）。 */
export interface CuaLiveSessionOptions {
  readAloud?(text: string, signal: AbortSignal): Promise<Buffer | undefined>;
  playReadout?(pcm: Buffer): void;
  stopReadout?(): void;
  feedback?: (text: string) => void;
  onClose?: () => void;
  emit: (event: CuaEvent) => void;
  locale?: string;
  signal?: AbortSignal;
}

function parseExtraBody(raw: string, log: (message: string) => void): Record<string, unknown> {
  const text = raw.trim();
  if (text === '') return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fallthrough
  }
  log(`[cua] cua.llmExtraBody 不是 JSON 对象，已忽略：${text.slice(0, 80)}`);
  return {};
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

export class CuaCenter extends ConfigurablePlugin<typeof cuaConfigSpec.schema> {
  readonly runner: CuaRunner;
  private helper: CuaHelperClient | undefined;
  private helperBin: string | undefined;
  private helperError: string | undefined;
  private permissions: NonNullable<CuaStatusView['permissions']> = { ...UNKNOWN_PERMISSIONS };
  private permissionsInflight: Promise<void> | undefined;
  private readonly overlayListeners = new Set<(event: CuaOverlayEvent) => void>();
  private installedAppNames: string[] = [];
  private installedAppsAt = 0;
  private screen: { at: number; value: CuaHelperObserveResult | undefined } | undefined;
  private screenInflight: Promise<CuaHelperObserveResult | undefined> | undefined;
  /** 辅助进程的常驻录屏流是否开着（开着时截图直接取最新一帧）。 */
  private streaming = false;
  private streamStarting = false;
  private streamTriedAt = 0;
  private lastLlmAt = 0;
  /** 跨指令的对话历史（规划时带上；只追加 → 前缀缓存连续命中）。 */
  readonly conversation: CuaConversation;
  /** 最近一次拿到的截图：下一次截图先和它比，变化不大就沿用（同一份字节 → 模型那边缓存命中）。 */
  private lastShot: CuaScreenshot | undefined;
  /** 最近一次预热的内容签名（同样的东西不重复预热）。 */
  private lastWarmKey = '';
  private readonly log: (message: string) => void;
  private readonly sessions = new Set<CuaAudioSession>();
  /** MiniCPM-o 5.5 freefall live 会话（dispose 时关闭）。 */
  private readonly liveSessions = new Set<CuaLiveSession>();
  /** 最近一次报告的界面语言（音频会话；runCommand 未带 locale 时沿用）。 */
  private lastLocale: string | undefined;

  constructor(ctx: Context) {
    super(ctx, cuaConfigSpec);
    // eslint-disable-next-line no-console
    this.log = (message) => console.info(message);
    this.conversation = new CuaConversation({ maxTurns: () => this.config.historyTurns });
    this.runner = new CuaRunner({
      conversation: this.conversation,
      actuator: {
        request: async <T>(op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number; dry?: boolean }) => {
          const helper = await this.ensureHelper();
          if (helper === undefined) throw new Error(`helper_unavailable: ${this.helperError ?? '找不到辅助进程'}`);
          return helper.request<T>(op, args ?? {}, opts ?? {});
        },
      },
      plannerConfig: (locale) => {
        this.lastLlmAt = Date.now();
        return this.plannerConfig(locale);
      },
      installedApps: () => this.installedAppNames,
      observe: (options) => this.observe(options),
      waitSettled: (maxMs, actionEndedAt) => this.waitSettled(maxMs, actionEndedAt),
      confirmRisky: () => this.config.confirmRisky,
      dryRun: () => this.config.dryRun,
      maxRounds: () => this.config.maxRounds,
      maxSteps: () => this.config.maxSteps,
      overlay: (event) => this.broadcastOverlay(event),
      log: this.log,
    });
    ctx.on('dispose', () => {
      for (const session of this.sessions) session.close();
      this.sessions.clear();
      for (const session of this.liveSessions) session.close();
      this.liveSessions.clear();
      void this.helper?.stop();
    });
  }

  private rememberEnabled = this.config.livePilotRemember && this.config.historyTurns > 0;

  private get historyPath(): string {
    return path.join(DEFAULT_DATA_DIR, 'cua', 'livepilot-recent.json');
  }

  protected override onConfigChanged(): void {
    // LivePilot settings are a snapshot, including dry-run and the screenshot policy.
    // Do not let an already-open worker continue under old permissions.
    for (const session of this.liveSessions ?? []) {
      if (session instanceof LivePilotSession) session.close();
    }
    if (!this.liveSessions) return;
    if (this.route === 'livepilot') this.syncScreenStream();
    const remember = this.config.livePilotRemember && this.config.historyTurns > 0;
    if (this.rememberEnabled && !remember) {
      try { fs.rmSync(this.historyPath, { force: true }); } catch { this.log('[cua] 无法清除 LivePilot 任务摘要'); }
    }
    this.rememberEnabled = remember;
  }

  get route(): CuaRoute {
    return this.config.route;
  }

  /** 预热开关（prewarmEnabled）。 */
  get prewarmEnabled(): boolean {
    return this.config.prewarmEnabled;
  }

  /** 是否允许发预热请求：prewarmEnabled 打开且预热间隔 > 0。 */
  private prewarmAllowed(): boolean {
    return this.config.prewarmEnabled && this.config.prewarmIntervalSec > 0;
  }

  /** 指令模型系统提示词（按界面语言选中文/英文版；空白回退对应的内置默认）。 */
  plannerPrompt(locale?: string): string {
    const lang = cuaPromptLanguage(locale);
    const custom = (lang === 'en' ? this.config.systemPromptEn : this.config.systemPromptZh).trim();
    if (custom !== '') return custom;
    return lang === 'en' ? DEFAULT_CUA_SYSTEM_PROMPT_EN : DEFAULT_CUA_SYSTEM_PROMPT;
  }

  /** MiniCPM-o 5.5 freefall 提示词（按界面语言选中文/英文版；空白回退对应的内置默认）。 */
  o5Prompt(locale?: string): string {
    const lang = cuaPromptLanguage(locale);
    const custom = (lang === 'en' ? this.config.o5PromptEn : this.config.o5PromptZh).trim();
    if (custom !== '') return custom;
    return lang === 'en' ? DEFAULT_CUA_O5_PROMPT_EN : DEFAULT_CUA_O5_PROMPT_ZH;
  }

  private apiKey(): string | undefined {
    const fromConfig = resolveSecret(this.ctx.configCenter, CUA_NAMESPACE, 'llmApiKey', ENV_CUA_LLM_API_KEY);
    if (fromConfig !== undefined) return fromConfig;
    const env = process.env[ENV_DEEPSEEK_API_KEY]?.trim();
    return env !== undefined && env !== '' ? env : undefined;
  }

  plannerConfig(locale?: string): CuaPlannerConfig {
    const config = this.config;
    const lang = cuaPromptLanguage(locale);
    return {
      endpoint: config.llmEndpoint,
      model: config.llmModel,
      apiKey: this.apiKey() ?? '',
      extraBody: parseExtraBody(config.llmExtraBody, this.log),
      timeoutMs: config.llmTimeoutMs,
      hedgeMs: config.llmHedgeMs,
      systemPrompt: this.plannerPrompt(lang),
      locale: lang,
    };
  }

  // ─── 辅助进程 ───

  /** 拉起辅助进程（幂等）；拿不到返回 undefined，原因记在 helperError。 */
  async ensureHelper(): Promise<CuaHelperClient | undefined> {
    if (this.helper?.running) return this.helper;
    if (process.platform !== 'darwin') {
      this.helperError = '仅 macOS 可用';
      return undefined;
    }
    const configured = this.config.helperPath.trim();
    const bin = configured !== '' ? configured : resolveHelperBinPath(resolveWorkspaceRoot());
    if (bin === undefined || !fs.existsSync(bin)) {
      this.helperError = bin === undefined ? '找不到辅助进程（desktop/cua-helper 需先执行 build.sh）' : `辅助进程不存在：${bin}`;
      return undefined;
    }
    if (this.helper === undefined || this.helperBin !== bin) {
      void this.helper?.stop();
      this.helperBin = bin;
      this.helper = new CuaHelperClient({ binPath: bin, log: (line) => this.log(line.startsWith('[cua-helper]') ? line : `[cua-helper] ${line}`) });
      this.helper.onInterrupt = (reason) => {
        for (const session of this.liveSessions) if (session instanceof LivePilotSession) session.interrupt(reason);
      };
    }
    try {
      await this.helper.start();
      this.helperError = undefined;
      // 新起的辅助进程还没开录屏
      this.streaming = false;
      this.streamTriedAt = 0;
    } catch (error) {
      this.helperError = error instanceof Error ? error.message : String(error);
      this.log(`[cua] 辅助进程启动失败：${this.helperError}`);
      return undefined;
    }
    void this.refreshPermissions();
    void this.refreshInstalledApps();
    this.syncScreenStream();
    return this.helper;
  }

  /** 读辅助进程的全部权限状态（辅助功能 / 录屏 / 事件投递 / 输入监听 / 麦克风）。 */
  refreshPermissions(): Promise<void> {
    if (this.permissionsInflight !== undefined) return this.permissionsInflight;
    const run = (async () => {
      const helper = this.helper;
      if (!helper?.running) return;
      try {
        const { result } = await helper.request<Partial<CuaPermissionStatus>>('permissions', {}, { timeoutMs: 1_500 });
        this.permissions = {
          accessibility: typeof result.accessibility === 'boolean' ? result.accessibility : null,
          screen_recording: typeof result.screen_recording === 'boolean' ? result.screen_recording : null,
          post_events: typeof result.post_events === 'boolean' ? result.post_events : null,
          input_monitoring: typeof result.input_monitoring === 'boolean' ? result.input_monitoring : null,
          microphone: typeof result.microphone === 'boolean' ? result.microphone : null,
        };
      } catch {
        // 读不到就保留上一次的值
      }
    })().finally(() => {
      if (this.permissionsInflight === run) this.permissionsInflight = undefined;
    });
    this.permissionsInflight = run;
    return run;
  }

  /** 请求系统权限（弹授权框）：并行的系统请求都发一遍，返回请求后的状态（已授权的不再弹）。 */
  async requestPermissions(_which?: CuaPermission[]): Promise<CuaPermissionStatus> {
    const helper = await this.ensureHelper();
    if (helper === undefined) {
      return { accessibility: false, screen_recording: false, post_events: false, input_monitoring: false, microphone: false };
    }
    try {
      const { result } = await helper.request<Partial<CuaPermissionStatus>>('permissions.request', {}, { timeoutMs: 6_000 });
      this.permissions = {
        accessibility: typeof result.accessibility === 'boolean' ? result.accessibility : null,
        screen_recording: typeof result.screen_recording === 'boolean' ? result.screen_recording : null,
        post_events: typeof result.post_events === 'boolean' ? result.post_events : null,
        input_monitoring: typeof result.input_monitoring === 'boolean' ? result.input_monitoring : null,
        microphone: typeof result.microphone === 'boolean' ? result.microphone : null,
      };
    } catch (error) {
      this.log(`[cua] 请求权限失败：${error instanceof Error ? error.message : String(error)}`);
      await this.refreshPermissions();
    }
    return {
      accessibility: this.permissions.accessibility === true,
      screen_recording: this.permissions.screen_recording === true,
      post_events: this.permissions.post_events === true,
      input_monitoring: this.permissions.input_monitoring === true,
      microphone: this.permissions.microphone === true,
    };
  }

  /** 打开系统设置的对应隐私面板。 */
  async openPermissionPane(pane: CuaPermission): Promise<boolean> {
    const anchor = CUA_SETTINGS_PANES[pane];
    const url = `x-apple.systempreferences:com.apple.preference.security?${anchor}`;
    return new Promise((resolve) => {
      execFile('/usr/bin/open', [url], (error) => resolve(error === null));
    });
  }

  // ─── 覆盖层事件 ───

  /** 覆盖层事件广播给所有订阅者（admin-server /ws/cua-overlay 的各覆盖层窗口）。 */
  broadcastOverlay(event: CuaOverlayEvent): void {
    for (const listener of this.overlayListeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者出错不影响其它
      }
    }
  }

  subscribeOverlay(listener: (event: CuaOverlayEvent) => void): () => void {
    this.overlayListeners.add(listener);
    return () => {
      this.overlayListeners.delete(listener);
    };
  }

  private async refreshInstalledApps(force = false): Promise<void> {
    if (!force && Date.now() - this.installedAppsAt < INSTALLED_APPS_TTL_MS && this.installedAppNames.length > 0) return;
    const helper = this.helper;
    if (!helper?.running) return;
    try {
      const { result } = await helper.request<CuaHelperApp[]>('app.list', {}, { timeoutMs: 10_000 });
      const names = [...new Set(result.map((app) => app.name).filter((name) => typeof name === 'string' && name !== ''))];
      names.sort((a, b) => a.localeCompare(b));
      this.installedAppNames = names.slice(0, MAX_INSTALLED_APPS);
      this.installedAppsAt = Date.now();
    } catch (error) {
      this.log(`[cua] 读取已安装应用失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ─── 屏幕快照 ───

  /**
   * 当前前台窗口的可操作元素 + 截图（元素 3s 内复用；辅助进程不可用 / 超时返回 undefined，规划照常进行）。
   * 开着常驻录屏时，复用缓存也会换上录屏流的最新一帧（约 10–25ms），模型看到的是此刻的画面。
   * fresh：动作执行后再规划，不用缓存。
   */
  observe(options: { fresh?: boolean } = {}): Promise<CuaHelperObserveResult | undefined> {
    this.syncScreenStream();
    const cached = this.screen;
    if (options.fresh !== true) {
      if (cached !== undefined && Date.now() - cached.at < SCREEN_TTL_MS) return this.withLatestFrame(cached.value);
      if (this.screenInflight !== undefined) return this.screenInflight;
    }
    const run = (async () => {
      const helper = await this.ensureHelper();
      if (helper === undefined) return undefined;
      const response = await withTimeout(helper.request<CuaHelperObserveResult>('observe', { max_elements: 80 }, { timeoutMs: OBSERVE_TIMEOUT_MS }), OBSERVE_TIMEOUT_MS);
      let value = response?.result;
      // 截图：always＝每次都附；auto＝元素列表读不出多少（Electron 应用 / 画廊视图等）时才附；off＝不附
      const mode = this.config.screenshot;
      const sparse = (value?.elements?.length ?? 0) < SCREENSHOT_AUTO_MIN_ELEMENTS;
      if (mode === 'always' || (mode === 'auto' && sparse)) {
        const screenshot = await this.requestScreenshot(SCREENSHOT_TIMEOUT_MS);
        if (screenshot !== undefined) value = { ...(value ?? {}), screenshot };
      }
      this.screen = { at: Date.now(), value };
      return value;
    })().finally(() => {
      if (this.screenInflight === run) this.screenInflight = undefined;
    });
    this.screenInflight = run;
    return run;
  }

  /**
   * 已带截图的快照换上录屏流的最新一帧（没开录屏 / 取不到就原样返回）。
   * 和快照里那张比变化不超过 screenshotReuse 时原样返回（同一份字节，开口时的预热能命中）。
   */
  async withLatestFrame(screen: CuaHelperObserveResult | undefined): Promise<CuaHelperObserveResult | undefined> {
    if (!this.streaming || screen?.screenshot === undefined || this.helper?.running !== true) return screen;
    const screenshot = await this.requestScreenshot(LATEST_FRAME_TIMEOUT_MS, screen.screenshot);
    return screenshot === undefined || screenshot === screen.screenshot ? screen : { ...screen, screenshot };
  }

  /**
   * 动作后的等待：等到界面稳定就提前结束，maxMs 只是上限。
   * 「稳定」= 动作之后画面动过（录屏帧变化 > 0.2%），且之后 SETTLE_QUIET_MS 没再动。
   * 没开录屏 / 不知道动作何时结束 → 等满；动作后一直没动（点了没反应）/ 一直在动（视频、加载动画）→ 也等满。
   * actionEndedAt：最近一个动作结束的 performance.now()。
   */
  async waitSettled(maxMs: number, actionEndedAt?: number): Promise<void> {
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    const startedAt = performance.now();
    const deadline = startedAt + maxMs;
    const helper = this.helper;
    if (!this.streaming || helper?.running !== true || actionEndedAt === undefined) return sleep(maxMs);
    while (performance.now() < deadline) {
      await sleep(Math.min(SETTLE_POLL_MS, deadline - performance.now()));
      if (performance.now() - startedAt < SETTLE_MIN_MS) continue;
      const response = await helper.request<{ streaming: boolean; quiet_ms?: number }>('screen.activity', {}, { timeoutMs: 500 }).catch(() => undefined);
      const activity = response?.result;
      if (activity?.streaming !== true) return sleep(deadline - performance.now());
      if (activity.quiet_ms === undefined) continue;
      // 最近一次画面在动发生在动作结束之后（留 30ms 余量：点击按下时就可能开始变）
      const movedAfterAction = activity.quiet_ms < performance.now() - actionEndedAt + 30;
      if (movedAfterAction && activity.quiet_ms >= SETTLE_QUIET_MS) {
        cuaTrace('wait_settled', `waited=${Math.round(performance.now() - startedAt)} max=${maxMs}`);
        return;
      }
    }
  }

  /** 取一张截图；reference（缺省上一次那张）是录屏帧且画面基本没变时，直接返回 reference。 */
  private async requestScreenshot(timeoutMs: number, reference: CuaScreenshot | undefined = this.lastShot): Promise<CuaScreenshot | undefined> {
    const helper = this.helper;
    if (helper?.running !== true) return undefined;
    const reuse = this.config.screenshotReuse;
    const since = reference?.seq !== undefined && reuse > 0 && reference.width <= this.config.screenshotMaxWidth ? reference.seq : undefined;
    const response = await withTimeout(
      helper.request<{
        unchanged?: boolean;
        image_base64: string;
        mime: string;
        image_width: number;
        image_height: number;
        scale: number;
        screen_frame: number[];
        source?: string;
        seq?: number;
        changed_fraction?: number;
      }>(
        'screenshot',
        { max_width: this.config.screenshotMaxWidth, quality: 0.6, ...(since !== undefined ? { since_seq: since, reuse_below: reuse } : {}) },
        { timeoutMs },
      ),
      timeoutMs,
    ).catch(() => undefined);
    const r = response?.result;
    if (r === undefined) return undefined;
    if (r.unchanged === true && reference !== undefined) {
      cuaTrace('shot_reuse', `seq=${reference.seq} changed=${r.changed_fraction}`);
      return reference;
    }
    // 以为开着录屏、辅助进程却现截了一张：流被系统停了（权限收回 / 显示器变化），稍后重开
    if (this.streaming && r.source === 'oneshot') {
      this.streaming = false;
      this.log('[cua] 常驻录屏已停止，退回单次截图');
    }
    cuaTrace('shot_new', `seq=${r.seq} changed=${r.changed_fraction}`);
    const shot: CuaScreenshot = {
      base64: r.image_base64,
      mime: r.mime,
      width: r.image_width,
      height: r.image_height,
      scale: r.scale,
      originX: r.screen_frame[0] ?? 0,
      originY: r.screen_frame[1] ?? 0,
      ...(typeof r.seq === 'number' ? { seq: r.seq } : {}),
      ...(since !== undefined && typeof r.changed_fraction === 'number' ? { changedFraction: r.changed_fraction, sinceSeq: since } : {}),
    };
    this.lastShot = shot;
    return shot;
  }

  /** 常驻录屏：截图没关就一直开着（辅助进程起来时开；没权限 / 被停了每 30s 重试一次）；截图关了就停。 */
  private syncScreenStream(): void {
    const helper = this.helper;
    if (helper?.running !== true) return;
    if (this.config.screenshot === 'off' || this.route === 'livepilot') {
      if (this.streaming) {
        this.streaming = false;
        void helper.request('screen.stream.stop', {}).catch(() => undefined);
      }
      return;
    }
    if (this.streaming || this.streamStarting || Date.now() - this.streamTriedAt < STREAM_RETRY_MS) return;
    this.streamStarting = true;
    this.streamTriedAt = Date.now();
    void helper
      .request('screen.stream.start', { max_width: this.config.screenshotMaxWidth, fps: STREAM_FPS }, { timeoutMs: 5_000 })
      .then(
        () => {
          this.streaming = helper === this.helper && helper.running;
          if (this.streaming) this.log('[cua] 常驻录屏已开启');
        },
        (error: unknown) => {
          this.streaming = false;
          this.log(`[cua] 常驻录屏未开启（退回单次截图）：${error instanceof Error ? error.message : String(error)}`);
        },
      )
      .finally(() => {
        this.streamStarting = false;
      });
  }

  /** 开口时预取（丢掉旧缓存重新取）：说完时屏幕快照已在手，规划不用再等。 */
  prefetchScreen(): Promise<CuaHelperObserveResult | undefined> {
    if (this.screenInflight !== undefined) return this.screenInflight;
    this.screen = undefined;
    return this.observe();
  }

  /** 节流预热：prewarmEnabled 打开、预热间隔 > 0 且距上次请求超过 prewarmIntervalSec 才发一次 max_tokens=1。 */
  prewarm(locale?: string): void {
    if (!this.prewarmAllowed()) return;
    const interval = this.config.prewarmIntervalSec;
    if (Date.now() - this.lastLlmAt < interval * 1_000) return;
    const config = this.plannerConfig(locale);
    if (config.apiKey === '') return;
    this.lastLlmAt = Date.now();
    void prewarmPlanner(config, this.installedAppNames).catch(() => undefined);
  }

  /** 会话开始时调用：拉起辅助进程、读应用清单、预热指令模型（关闭预热或间隔为 0 时整个跳过）。 */
  warmUp(locale?: string): void {
    if (!this.prewarmAllowed()) return;
    void this.ensureHelper().then(() => this.prewarm(locale));
  }

  /**
   * 用户开口（两条路线共用）：预取屏幕，拿到后把「历史 + 截图 + 屏幕文字」预热进模型缓存，
   * 说完时的正式请求只剩指令要现算。屏幕和上一轮完全相同时不用预热（上一轮的请求已经缓存了）。
   * 关闭预热或间隔为 0 时整个跳过。
   */
  onSpeechStart(locale?: string): void {
    if (!this.prewarmAllowed()) return;
    const screen = this.prefetchScreen();
    void screen.then((value) => this.warmScreen(value, locale)).catch(() => undefined);
  }

  private warmScreen(screen: CuaHelperObserveResult | undefined, locale?: string): void {
    if (!this.prewarmAllowed()) return;
    const lang = cuaPromptLanguage(locale);
    const config = this.plannerConfig(lang);
    if (config.apiKey === '') return;
    if (screen === undefined) {
      this.prewarm(lang);
      return;
    }
    const turns = this.conversation.current();
    const content = renderUserContent({ command: '', screen, turns }, lang);
    const head = content[0];
    if (turns.length > 0 && head?.type === 'text' && head.text === sameScreenText(lang)) {
      cuaTrace('warm_skip', 'same_screen');
      return;
    }
    const key = `${lang}|${turns.length}|${screen.screenshot?.seq ?? ''}|${screen.screenshot?.base64.length ?? 0}|${content.map((part) => (part.type === 'text' ? part.text : '')).join('|')}`;
    if (key === this.lastWarmKey) {
      cuaTrace('warm_skip', 'same_key');
      return;
    }
    this.lastWarmKey = key;
    this.lastLlmAt = Date.now();
    void prewarmPlan(config, { screen, turns, installedApps: this.installedAppNames }).catch(() => undefined);
  }

  // ─── 执行 ───

  /** 执行一条独立文字指令。连续问答和队列指令通过 openLiveSession 传入。 */
  async runCommand(command: string, options: CuaRunCommandOptions = {}): Promise<CuaCommandResult> {
    const commandId = options.commandId ?? randomUUID();
    const emit = options.emit ?? (() => {});
    if (!this.enabled) {
      const message = this.disabledNotice();
      emit({ type: 'cua.event', kind: 'error', commandId, message, ts: Date.now() });
      return { commandId, ok: false, summary: message, steps: 0 };
    }
    if (this.apiKey() === undefined) {
      const message = '指令模式模型未配置 API Key（cua.llmApiKey 或环境变量 CUA_LLM_API_KEY / DEEPSEEK_API_KEY）';
      emit({ type: 'cua.event', kind: 'error', commandId, message, ts: Date.now() });
      return { commandId, ok: false, summary: message, steps: 0 };
    }
    if ((options.route ?? this.route) === 'livepilot') {
      return this.runLivePilotCommand(commandId, command, options);
    }
    if (this.installedAppNames.length === 0) await withTimeout(this.ensureHelper(), 1_000);
    return this.runner.run({
      commandId,
      route: options.route ?? this.route,
      command,
      emit,
      locale: cuaPromptLanguage(options.locale ?? this.lastLocale),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  }

  /** One-shot programmatic calls finish on ask. Interactive answers use openLiveSession. */
  private async runLivePilotCommand(commandId: string, command: string, options: CuaRunCommandOptions): Promise<CuaCommandResult> {
    if (this.route !== 'livepilot' || this.liveSessions.size || options.signal?.aborted) {
      return { commandId, ok: false, summary: 'LivePilot 未启用、正在使用或已取消', steps: 0 };
    }
    return new Promise(resolve => {
      let steps = 0;
      const finish = (ok: boolean, summary: string) => {
        resolve({ commandId, ok, summary, steps });
        session.close();
      };
      const session = this.openLiveSession({
        signal: options.signal, locale: options.locale,
        emit: event => {
          options.emit?.({ ...event, commandId });
          if (event.kind === 'action' && event.status !== 'running') steps++;
          if (['done', 'ask', 'error'].includes(event.kind)) finish(event.ok === true, event.message ?? event.kind);
        },
        onClose: () => resolve({ commandId, ok: false, summary: '操作已取消', steps }),
      });
      session.typedInput?.(command);
      const args = { cmd: 'new', task: command };
      void session.callTool({ id: commandId, name: 'delegate_task', args, rawArgs: JSON.stringify(args) })
        .then(result => { if (!result.ok) finish(false, result.text); }, () => finish(false, '委派失败'));
    });
  }

  private asrWorkerData(): CuaAsrWorkerData | { error: string } {
    const root = asrModelsRoot();
    const vadModel = path.join(path.dirname(root), 'silero_vad.onnx');
    const streaming = ASR_STREAMING_MODELS['zipformer-ctc-small-zh'];
    const offline = ASR_LOCAL_MODELS['sensevoice-small'];
    const streamingDir = asrModelDir(root, streaming);
    const offlineDir = asrModelDir(root, offline);
    const data: CuaAsrWorkerData = {
      vadModel,
      vadThreshold: this.config.vadThreshold,
      vadMinSilenceMs: this.config.vadMinSilenceMs,
      vadMinSpeechMs: 200,
      prerollMs: this.config.prerollMs,
      stableMs: this.config.stableMs,
      streamingModel: path.join(streamingDir, streaming.model.rel),
      streamingTokens: path.join(streamingDir, streaming.tokens.rel),
      offlineModel: path.join(offlineDir, offline.model.rel),
      offlineTokens: path.join(offlineDir, offline.tokens.rel),
      offlineThreads: 2,
      earlyMs: this.config.earlyMs,
    };
    const missing = [data.vadModel, data.streamingModel, data.streamingTokens, data.offlineModel, data.offlineTokens].filter((file) => !fs.existsSync(file));
    if (missing.length > 0) return { error: `本地语音模型缺失：${missing.map((file) => path.basename(path.dirname(file)) + '/' + path.basename(file)).join('、')}` };
    return data;
  }

  /** asr 路线：开一路麦克风会话（PCM16 16kHz mono），事件经 onEvent 推出。options.locale 决定提示词语言。 */
  openAudioSession(onEvent: (event: CuaEvent) => void, options?: CuaAudioSessionOptions): CuaAudioSession {
    if (options?.locale !== undefined) this.lastLocale = options.locale;
    const locale = cuaPromptLanguage(this.lastLocale);
    const workerData = this.asrWorkerData();
    if ('error' in workerData) {
      onEvent({ type: 'cua.event', kind: 'error', message: workerData.error, ts: Date.now() });
      return { feed: () => {}, text: (text) => void this.runCommand(text, { emit: onEvent, locale }), cancel: () => {}, close: () => {} };
    }
    this.warmUp(locale);
    const session = new CuaAsrAudioSession({
      runner: this.runner,
      workerData,
      locale,
      speculative: () => this.config.speculative,
      observe: () => this.observe(),
      latestFrame: (screen) => this.withLatestFrame(screen),
      onSpeechStart: () => this.onSpeechStart(locale),
      emit: onEvent,
      log: this.log,
    });
    this.sessions.add(session);
    const close = session.close.bind(session);
    session.close = () => {
      this.sessions.delete(session);
      close();
    };
    return session;
  }

  /**
   * o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）：开一条 live 会话，MiniCPM-o 5.5 的每次工具调用经 callTool 执行；
   * 整个会话共用一个 commandId 与持久上下文。插件停用时回一条 error 事件，callTool 恒回失败。
   */
  openLiveSession(options: CuaLiveSessionOptions): CuaLiveSession {
    const locale = cuaPromptLanguage(options.locale ?? this.lastLocale);
    if (!this.enabled) {
      const message = this.disabledNotice();
      options.emit({ type: 'cua.event', kind: 'error', route: 'o5', message, ts: Date.now() });
      const errorText = JSON.stringify({ ok: false, error: message });
      return {
        commandId: `cua-live-${randomUUID().slice(0, 8)}`,
        callTool: async () => ({ ok: false, text: errorText, label: 'cua' }),
        close: () => {},
      };
    }
    if (this.route === 'livepilot') {
      this.syncScreenStream();
      // Only one queue can own the physical pointer. A reconnect retires the old worker.
      for (const prior of this.liveSessions) prior.close();
      const session = new LivePilotSession({
        ...options,
        config: this.plannerConfig(locale),
        settings: this.config,
        historyPath: this.config.livePilotRemember && this.config.historyTurns ? this.historyPath : undefined,
        overlay: (event) => this.broadcastOverlay(event),
        helper: async (method, params, dry) => {
          const helper = await this.ensureHelper();
          if (!helper) throw new Error('helper_unavailable');
          if (!this.liveSessions.has(session) && !['hands.end', 'hands.cancel'].includes(method)) throw new Error('cancelled');
          return (await helper.request<Record<string, unknown>>('livepilot', { method, params }, { dry, timeoutMs: 25_000 })).result;
        },
        shell: (request) => this.ctx.executor?.launch(request),
        dispose: () => { this.liveSessions.delete(session); options.onClose?.(); },
      });
      this.liveSessions.add(session);
      return session;
    }
    const session = this.runner.beginLiveSession({
      emit: options.emit,
      overlay: (event) => this.broadcastOverlay(event),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      locale,
    });
    const tracked: CuaLiveSession = {
      get commandId() {
        return session.commandId;
      },
      callTool: (call) => session.callTool(call),
      close: () => {
        this.liveSessions.delete(tracked);
        session.close();
      },
    };
    this.liveSessions.add(tracked);
    void this.ensureHelper();
    return tracked;
  }

  /** 取当前屏幕的一帧（JPEG base64），供 MiniCPM-o 5.5 看屏幕视频用；辅助进程不可用 / 失败返回 undefined。 */
  async captureVideoFrame(): Promise<string | undefined> {
    const helper = await this.ensureHelper();
    if (helper === undefined) return undefined;
    this.syncScreenStream();
    const shot = await this.requestScreenshot(SCREENSHOT_TIMEOUT_MS).catch(() => undefined);
    return shot?.base64;
  }

  status(): CuaStatus {
    const reasons: string[] = [];
    const llmConfigured = this.apiKey() !== undefined;
    if (!llmConfigured) reasons.push('指令模式模型未配置 API Key');
    const helper = this.helper?.running === true;
    if (!helper && this.helperError !== undefined) reasons.push(this.helperError);
    if (this.permissions.accessibility === false) reasons.push('未授予辅助功能权限');
    // LivePilot auto falls back to AX when screen recording is unavailable.
    const needsScreen = this.config.screenshot !== 'off' && !(this.route === 'livepilot' && this.config.screenshot === 'auto');
    if (needsScreen && this.permissions.screen_recording === false) reasons.push('未授予屏幕录制权限（看不到屏幕）');
    const asr = this.asrWorkerData();
    const asrReady = !('error' in asr);
    if (!asrReady && this.route === 'asr') reasons.push(asr.error);
    return {
      enabled: this.enabled,
      route: this.route,
      screenshot: this.config.screenshot,
      helper,
      accessibility: this.permissions.accessibility,
      llmConfigured,
      asrReady,
      screenStream: this.streaming,
      permissions: { ...this.permissions },
      planner: { endpoint: this.config.llmEndpoint, model: this.config.llmModel },
      ...(reasons.length > 0 ? { reason: reasons.join('；') } : {}),
    };
  }
}

/** admin-server /ws/cua 用的网关（admin-server 不直接依赖插件类）。 */
export function createCuaGateway(center: CuaCenter): CuaGateway {
  return {
    openAudioSession: (onEvent, options) => center.openAudioSession(onEvent, options),
    status: async () => {
      // 拉起辅助进程并读到最新的系统权限状态再返回（首次进设置/桌宠页时权限是真实的，不是 null）
      const helper = await center.ensureHelper();
      if (helper?.running === true) await center.refreshPermissions();
      return center.status();
    },
    subscribeOverlay: (onEvent) => center.subscribeOverlay(onEvent),
    requestPermissions: (which) => center.requestPermissions(which),
    openPermissionPane: (pane) => center.openPermissionPane(pane),
  };
}

declare module 'cordis' {
  interface Context {
    cua: CuaCenter;
  }
}

export const name = 'cua';
export const inject = {
  executor: { required: false },
  configCenter: { required: true },
  configRegistry: { required: true },
};

export function apply(ctx: Context): void {
  ctx.provide('cua', new CuaCenter(ctx));
}
