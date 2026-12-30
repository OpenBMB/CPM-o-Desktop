/**
 * interaction-bridge 插件 —— 主干接线（CoreBridge）：
 * 浏览器五轨 ⇄ admin-server session bridge ⇄ 本插件 ⇄ Fork ⇄ 小脑(o5-adapter)/大脑(brain)。
 *
 * - 实现 admin-server 现有 InteractionDuplex 接口形状，经 InteractionBridgeGateway
 *   注入（同 ConfigGateway 模式，admin-server 不直接依赖 core 实现）；
 * - 配置 namespace 'interaction'：会话接入参数与语音模型任务提示词（新会话建立时读取，
 *   下个 session 生效）；只有真实链路，没有模拟档；
 * - 上行：audio.chunk/video.frame → forkHub 复制分发（copy#1 小脑：分帧→o5-adapter；
 *   copy#2 大脑订阅者：上下文观察；copy#3 观测：wire-ledger 已在 admin-server 侧落账）；
 *   同时旁路副本喂 perception（G2 感知：feedAudio/feedFrame，独立通道不做 NS/AGC，
 *   失败绝不反噬音频时钟——两个 agent 的约定接缝）；
 *   control mute/unmute → 静音帧照发（红线 §14.1，浏览器继续发帧、本桥继续推送，
 *   仅 lane 标 muted）；interrupt → 清口播状态 + 下一拍 force_listen + 丢弃被打断回合的残留口播；
 * - 下行：o5 语义事件 → unit.tick（真实 lane：listen/speak/tool_call/think/muted）/
 *   transcript.delta / transcript.think / audio.out（24k PCM16，带口播回合号）；brain 委派 → delegation.update；
 *   模型被插话后直接转 listen（无 turn_eos）识别为让位：speaking 复位、回合记 interrupted；
 * - 管道台账（pipe-ledger.ts）：全部前台工具调用 open → closed 恰好一次；模型放弃（tool_call.aborted）的调用
 *   此后绝不回填，前台直调工具被中断，委派调用从任务摘除（不自动取消任务，interaction.cancelOnAbort 例外）；
 * - 持久化：units 表每 unit 一行（session_id/unit_index/lane/ts/interrupted）；
 *   tool_call_log 落 o5 侧 tool_call（brain 工具执行由 brain 插件落同一张表）；
 * - 监控插桩（§12.5 配对计时）：tool_call_ms（tool_call 检出→回填完成）与
 *   delegation_speak_ms（委派回填 done→小脑首个 spoken.delta，"回填到开口"）；
 * - 优雅报错：语音模型未配置 / 连不上 / 中途断开 → session.state 带 error（真实原因）+ errorKind，
 *   不崩、不断连、不回落到任何模拟回复；网关 error 帧按 code 补一句人话提示，同一会话只报一次；
 * - 准备阶段：WS 连上即 active（语义不变），语音模型侧另报 session.state.backendPhase（排队第 N 位 / 准备中 / 就绪）；
 *   排队时另带网关给的队列长度 / 预计等待 / 排队编号（queueLength / queueEstimatedWaitSeconds / queueTicketId）。
 */
import { randomUUID } from 'node:crypto';
import { CODING_HIDDEN_FOREGROUND_TOOLS } from '../coding-agent/foreground-prompt';
import { setTimeout as retryDelay } from 'node:timers/promises';
import { buildSessionMemory, contextTokens } from './session-memory';
import { RETRIEVE_MEMORY_TOOL_DEFINITION, retrieveMemoryArgsSchema } from './retrieve-memory-tool';
import { LivePilotSpeech } from './livepilot-speech';
import { UserSpeechGate } from './user-speech';
import { AudioInjector, type AudioInjectLoudnessOptions } from './audio-injector';
import { isSemanticDialect } from '../o5-adapter/wire-dialect';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  INPUT_ID_PREFIX,
  METRIC_KIND,
  type StandaloneOrigin,
  OUTPUT_SAMPLE_RATE,
  TOOL_RESULT_MAX_BYTES,
  USER_PROMPT_FREE_TEXT_MAX_CHARS,
  formatInputId,
  type InputAppendEvent,
  type InteractionBridgeGateway,
  type BrainTaskProgress,
  type ForegroundDirectToolsView,
  type ForegroundPromptPreview,
  type ForegroundPromptPreviewInput,
  type ForegroundToolInfo,
  type InteractionClientMessage,
  type InteractionDuplex,
  type InteractionLane,
  type ForegroundToolStatus,
  type InteractionServerMessage,
  type InteractionStopOptions,
  type O5ServerEvent,
  type ResponseToolCallAbortedEvent,
  type BusMessage,
  type AudioChunkMessage,
  type ImageInputMessage,
  type VideoFrameMessage,
  type CardEventMessage,
  type ClientLocationResultMessage,
  type ClientOpenUrlResultMessage,
  type ClientPhotoResultMessage,
  type PhotoInfo,
  type SessionArchivedFilter,
  type SessionDetailPayload,
  type SessionGroupItem,
  type SessionGroupMutation,
  type SessionMutationResult,
  type SessionBackendPhase,
  type SessionErrorKind,
  type SessionEventItem,
  type SessionListItem,
  type SessionMessageItem,
  type SessionStartMessage,
  type SessionStateMessage,
  type SessionToolCallItem,
  type ToolDefinition,
  type SessionRuntimeContext,
  type SessionSurface,
  type RotationHost,
  type RotationHostEvent,
  type RotationHostListener,
  type RotationBoundarySnapshot,
  type RotationTrigger,
  type CutoverResult,
  PROMPT_LANGUAGE_BASES,
  PROMPT_TEMPLATE_VARIABLES,
  SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION,
  SHOW_CARD_TOOL_DEFINITION,
  customPromptLanguageTagIssue,
  listPromptLanguages,
  resolvePromptLanguage,
  type CustomPromptLanguage,
  type PromptLanguageBase,
  type PromptLanguageInfo,
  coerceCard,
  coerceShowCardArguments,
  formatUtcOffset,
  type ContentBlockRecord,
  primaryLanguageOf,
  promptTemplateValues,
  renderPromptTemplate,
  runtimeContextPrompt,
  type SessionVoiceState,
} from '@cpmo/protocol';
import type { Database } from 'better-sqlite3';
import { ConfigurablePlugin, assertNotFileProvided, defineConfigSpec } from '../../services/configurable';
import {
  certificateHint,
  describeFetchError,
  float32Base64RmsDb,
  float32Base64ToPcm16,
  isCertificateFailure,
  orderToolsForTraining,
  type O5Adapter,
  type VoiceCheckResult,
  type WireQueueProgress,
} from '../o5-adapter';
import type { ForkFrame } from '../fork';
// brain 值引入：v2 中间消息 topic 与取消回填文案（单一事实源，避免镜像常量漂移）
import {
  BUS_TOPIC_TASK_CANCELLING,
  BUS_TOPIC_TASK_MESSAGE,
  PIPE_IGNORE_ACK,
  CANCEL_ERROR_NOTICES,
  TASK_CANCELLED_BACKFILL_NOTICE,
  cancelSpokenNotice,
  shortTaskName,
  type DelegateTask,
  type LlmMessage,
} from '../brain';
import { PipeLedger, type BackfillDropReason, type PipeCloseKind, type PipeEntry } from './pipe-ledger';
import { FIRST_GENERATION, generationOfToolCallId, toInternalToolCallId, toWireToolCallId } from './tool-call-id';
import { BackendReadyGate, ROTATION_READY_TIMEOUT_MS, TransportAttachment } from './transport-attach';
import { RotationTracker, describeCutoverFailure, summarizeDelegation, tsOrNull } from './rotation-host';
import * as sessionAdmin from './session-admin';

/** 前台工具调用收口时写进 tool_call_log 的终态（被停下记 cancelled，界面「已停止」/「被打断」按送达方式区分）。 */
type ToolLogStatus = 'done' | 'failed' | 'cancelled';
/**
 * 一次前台调用对 O5 的送达方式（tool_call_log.close_kind）：管道台账的闭合方式；result / ignore / cancel_notice
 * 只在回填真推给了 O5 时记，语音模型连接不在 / 推送失败记 undelivered。训练数据导出（services/o5-doc.ts）据此判断
 * 这条回填有没有真的送达。后台任务自己的工具调用由 brain 记 background（不是 O5 发起的调用）。
 */
type ToolLogCloseKind = PipeCloseKind | 'undelivered';

type DeferredBackendInput =
  | { kind: 'standalone'; generation: number; text: string; origin: StandaloneOrigin | undefined; shouldSend?: () => boolean }
  | {
      kind: 'tool_result';
      generation: number;
      toolCallId: string;
      result: string;
      startedAt: number;
      status: ToolLogStatus;
      metric: { name: string; refId: string; rawResult?: boolean; logResult?: string; atomic?: boolean };
      closeKind?: PipeCloseKind;
      onDelivered?: () => void;
    };
import { CALCULATE_TOOL_DEFINITION } from '../brain/calculate-tool';
import { WEB_SEARCH_TOOL_DEFINITION } from '../brain/center-tools';
import { MAP_SEARCH_TOOL_DEFINITION } from './map-search-tool';
import { AmapError, describeRoute, parseMapSearchArgs, runMapSearch } from '../../services/amap-client';
import { BUS_TOPIC_CEREBELLUM_STANDALONE, BUS_TOPIC_TASK_FRONT_REPLY, CONTENT_BLOCK_AUTO_SHOW_MAX } from '../../constants';
// 类型侧引入以激活 Context 模块增强（ctx.brain / ctx.taskSession / ctx.traceLog / ctx.perception）
import type {} from '../brain';
import type {} from '../memory';
import type {} from '../task-session';
import type {} from '../trace-log';
import type {} from '../perception';
import type {} from '../recording';
import type {} from '../canvas';
import type {} from '../turn-trace';
import { traceIdOfTraceparent } from '../turn-trace/w3c';
import type {} from '../user-prompt';
// 浏览器伴读（ctx.readingCompanion，可选）：前台 page_read / page_highlight / page_tour 经它驱动用户 Chrome 里的伴读扩展
import type {} from '../reading-companion';
import {
  READING_COMPANION_TOOL_DEFINITIONS,
  ReadingCompanionForeground,
  isReadingCompanionForegroundTool,
  type ReadingCompanionForegroundTool,
} from './reading-companion-tools';
// 照片（ctx.photoAlbum，可选）：take_photo 拍下的高清照片落盘
import type {} from '../photo-album';
import { PhotoSaveError } from '../photo-album';
// 音色库（ctx.voiceLibrary，可选）：核对时按模型回报的参考音频认出是哪个音色
import type {} from '../voice-library';
import type {} from '../session-transcript';
import type {} from '../foreground-memory';
import type { MemoryCursor } from '../foreground-memory';
import type { PreparedSession } from '../o5-adapter/prepared-session';
import { renderHandoffDelta } from './handoff-delta';
import { HandoffResults } from './handoff-results';
import type {} from '../foreground-archive';
import type { DenoiseStreamHandle } from '../denoise';
import { MicLoudnessTracker } from '../denoise/loudness';
import type { SessionRotationService } from '../session-rotation';
import type { FrontendToolProjectionEvent } from '../tool-registry';
import { BUS_TOPIC_USER_PROMPT, type UserPrompt } from '@cpmo/protocol';
import type { CuaEvent } from '@cpmo/protocol';
import { livePilotPrompt, livePilotSilenceNote, livePilotTools } from '../cua/livepilot-session';
import { CUA_LIVE_TOOL_NAMES, cuaPlannerToolDefs, cuaPromptLanguage } from '../cua/planner';
import type { CuaLiveSession } from '../cua';
import { DEFAULT_DELEGATION_CONTRACT, DEFAULT_TASK_PROMPT } from './prompts';
import {
  METRIC_KIND_DELEGATION_ROUTE,
  decideRoute,
  describeVerdict,
  syncRoute,
  type RouteVerdict,
  type RouterInput,
  type RouterMode,
  type RouterPrompt,
} from './delegation-router';
import {
  clarificationSentence,
  clipBytes,
  describeStage,
  progressKey,
  progressRepeatNotice,
  speakProgressUpdates,
  speakSessionProgress,
  speakTaskProgress,
  spokenPromptText,
  standalonePromptText,
  type ProgressSpeechTask,
  type SpeakProgressOptions,
} from './progress-speech';
import { approvalQuestion, spokenApprovalDecision, voiceApprovable } from './voice-approval';
import { PROGRESS_NOTICE_BODY_MAX_CHARS, effectivePhase, progressActivityOf, type ProgressLocale } from './progress-report';
import { PROACTIVE_PROGRESS_FIRST_MS, PROACTIVE_PROGRESS_INTERVAL_MS, ProactiveProgress, proactiveStandaloneText } from './proactive-progress';
import { FrontendNotifier } from './frontend-notifier';
import { computeSessionStartRecap, noticeForTaskEnd, readEndedSessions } from './background-notices';
import { renderCallHistory } from './call-history';
import {
  PROGRESS_QUESTION_LOOKBACK_MS,
  ProgressQuestionWatch,
  judgeProgressQuestion,
  progressQueryControlText,
  progressQuestionScope,
  unqueriedControlText,
  unqueriedNoticeText,
  type ProgressQuestion,
  type UnqueriedOutcome,
} from './progress-question';
import { CalcQuestionWatch } from './calc-question';
import { RULE_CONFIDENT } from './router-rules';
import { correctDelegationText } from './delegate-hotwords';
import { delegationActionFrame, queryActionInput, type DelegationActionInput, type RouteEffect } from './delegation-actions';
import { toSpokenText } from './spoken-text';
import { pcm16Base64RmsDb } from '../o5-adapter/pcm';
import {
  PURE_LOCAL_FOREGROUND_TOOLS,
  DEFAULT_EVAL_PROFILES,
  DEFAULT_EVAL_PROFILE_NAMES,
  EVAL_PROFILE_NAME_PATTERN,
  mergeEvalProfiles,
  resolveEvalProfile,
  type EvalProfile,
} from './eval-profiles';
import {
  BACKEND_DISABLED_BACKFILL,
  BACKEND_DISABLED_REASON,
  backendDisabled,
  directToolBackfillText,
  parseDirectToolArgs,
  resolveFrontendToolDefinitions,
  resolveProfileSurface,
} from './profile-surface';
import {
  DEFAULT_BACKFILL_SPEAK_DIRECTIVE,
  FOREGROUND_FIXED_SEGMENTS,
  buildForegroundToolHints,
  localizedProfileTaskPrompt,
  resolveForegroundSegments,
  type ForegroundFixedSegments,
} from './foreground-segments';
import { localizeForegroundTools } from './tool-locale';
import { DEFAULT_DELEGATION_CONTRACT_EN, DEFAULT_TASK_PROMPT_EN } from './prompts-en';
import { FOREGROUND_DIRECT_PROFILE, validateForegroundDirectTools, withForegroundDirectTools } from './foreground-direct';

declare module 'cordis' {
  interface Context {
    interactionBridge: InteractionBridgeCenter;
  }
}

// ─── 常量（集中定义，禁止散落） ──────────────────────────────

/** brain 委派收尾/失败/取消的总线 topic（与 brain 插件内部定义一致）。 */
const BUS_TOPIC_TASK_DONE = 'brain.task.done';
const BUS_TOPIC_TASK_FAILED = 'brain.task.failed';
const BUS_TOPIC_TASK_CANCELLED = 'brain.task.cancelled';

/** tool_call_log 参数/结果摘要截断长度。 */
const TOOL_LOG_SUMMARY_CHARS = 200;

/** delegation.update 气泡文案截断长度（给用户看的进度，一句话）。 */
const DELEGATION_SUMMARY_CHARS = 120;
/** 点名保留纪律（默认关，见配置 targetNamingContractEnabled）。 */
const DEFAULT_TARGET_NAMING_CONTRACT =
  '点名纪律：用户点名由哪个 agent 来做（如 Claude Code、Codex、DeepSeek）或在哪个项目 / 工作区里做时，把这些名字原样写进 delegate_task 的 message，不要省略或改写。';
const DEFAULT_TARGET_NAMING_CONTRACT_EN =
  'Naming rule: when the user names which agent should do it (e.g. Claude Code, Codex, DeepSeek) or which project / workspace to work in, keep those names verbatim in the delegate_task message; do not drop or paraphrase them.';
/** 委派原话：往前看多久的用户话（还没被上一次委派用掉的才算）。 */
const UTTERANCE_LOOKBACK_MS = 30_000;
/** 委派原话：委派时还没有转写，等多久内到达的第一条用户话算这次委派的原话。 */
const UTTERANCE_WAIT_MS = 3_000;

/** 同一任务两次进度口播的最小间隔（内容没变时第二次只回一句「和刚才一样」）。 */
const PROGRESS_SPEECH_MIN_INTERVAL_MS = 10_000;
/** 英文会话的问进度补报通知上限（字符；中文 60 字 × progress-report 的英文折算 2.5）。 */
const UNQUERIED_NOTICE_MAX_CHARS_EN = 150;

/** 口头取消到达时任务已经结束（判定期间刚好收尾）：如实一句话闭合这次调用。 */
const ROUTE_CANCEL_TOO_LATE_NOTICE = '这个任务已经结束了，没有可取消的。';

/** 原子回填截断时附在正文末尾的省略说明（多管道任务的回填不许拆 delta，超出 2048B 只能截断）。 */
const ATOMIC_TRUNCATED_NOTE = '（后面的内容较长，已省略）';

/** 口头回答给的是子任务里子智能体的提问、但那张卡判定期间已关闭：不改投父任务，如实一句话闭合这次调用。 */
const ROUTE_SUBTASK_PROMPT_CLOSED_NOTICE = '那个问题已经关闭了，需要的话请在屏幕上看看最新的提问。';
/** 同一任务同一工具的授权提醒最短重复口播间隔（ms）：期间新授权卡照弹，但不再让 O5 重复念。 */
const AUTH_VOICE_COOLDOWN_MS = 60_000;

/** 主动进度口播：上行音频高于该电平视为用户在说话（这时不插话）。 */
const USER_VOICE_RMS_DB = -45;
/** cua 会话：静音这么久算用户说完（开口状态复位）。 */
const CUA_SPEECH_END_SILENCE_MS = 400;
/** cua 视频帧泵间隔（O5 看屏幕：约每秒一帧）。 */
const CUA_VIDEO_FRAME_INTERVAL_MS = 1_000;

/**
 * 冷启动追帧（2026-10-15 查用户本机台账定的数）：session.created 到达时 ACK 冷启动缓冲里压着的上行 unit 数达到这个值，
 * 才先不对前端宣布就绪。台账 49 场 旧方言 会话 created 时积压都是 2–3 拍（~1–2 秒追平），低于门槛、行为不变；
 * 6 场 semantic-v5 都是 23–24 拍（created 要 24–26 秒），追平要 12–16 秒——这期间界面早已显示就绪，用户开口要晚
 * 6–24 秒才被听到、常常回两遍。
 */
export const CATCH_UP_GATE_MIN_UNITS = 5;
/** 追帧追到积压 ≤ 这么多拍（不含在途那一条）才宣布就绪：one-in-flight 稳态下排队里最多偶尔有 1 拍，再多就是还没追上。 */
export const CATCH_UP_READY_MAX_UNITS = 1;
/**
 * 追帧保底：就绪后最多等这么久（ms），到点无论积压多少都宣布就绪，同时如实标「后端比实时慢」（catchUp.lagging）。
 * 台账 v4 最慢一次追帧 16.3 秒；满 30 拍缓冲、单拍往返 0.4 秒时约 20 秒——再慢就是后端真跟不上了。
 */
export const CATCH_UP_READY_TIMEOUT_MS = 20_000;
/**
 * 追帧期间进度刷新 / 保底检查的间隔（ms）：追平靠每条 ACK 立即判，这里只管进度措辞与保底到点。对外显示的进度只在这个
 * 定时器里重算——其余 emitState（上下文用量每拍一次等）一律原样复用上次显示的值（集成树实测：每帧按瞬时积压重算时
 * 剩余秒数 17→22→14→16→18→13→23→15 来回跳）。
 */
const CATCH_UP_TICK_MS = 1_000;
/**
 * 估剩余秒数至少要见过几条 ACK（按 ACK 时刻估服务端每秒处理几拍；太少噪声大）：v4 单拍约 0.3–0.4 秒，6 条约 2 秒，
 * 首个估计就落在真值附近（4 条时尾巴上那段空等占比大，偏悲观一大截）。
 */
const CATCH_UP_ETA_MIN_ACKS = 6;
/**
 * 显示值（剩余秒数 / 待处理拍数）只许持平或下降；原始估计连续这么多次（定时器拍）都比显示值大才允许回升，且每拍最多 +1——
 * 后端确实变慢时慢慢涨上去，不会一跳好几秒。
 */
const CATCH_UP_RISE_TICKS = 3;
/** 保底之后「比实时慢约 N 秒」的 N 至少变这么多才改（积压 ±1 抖动时措辞不来回切）。 */
const CATCH_UP_LAGGING_STEP_UNITS = 2;

/** 冷启动追帧对外显示的进度（= session.state.catchUp 的形状）。 */
type CatchUpView = { units: number; etaSeconds?: number; lagging?: boolean };

const sameCatchUpView = (a: CatchUpView, b: CatchUpView): boolean =>
  a.units === b.units && a.etaSeconds === b.etaSeconds && a.lagging === b.lagging;
const HANDOFF_DEFERRED_FOR_SPEECH = Symbol('handoff_deferred_for_speech');

/** WS 1011（服务端内部错误）：真机部署冷启动首连的典型断开码（Token2Wav 初始化 ~27s 超时）。 */
const WS_CLOSE_INTERNAL_ERROR = 1011;
/** WS 1013（Try Again Later）：网关拒绝新会话（worker 忙 / 排队已满）时的断开码。 */
const WS_CLOSE_TRY_AGAIN_LATER = 1013;

/** 部署忙（网关 worker_busy / queue_full，或 1013 断开）时补的一句人话。 */
const BACKEND_BUSY_HINT = '部署忙（worker 都在用或排队已满），稍后再试';
/** 上一个会话刚结束就重连、网关建会话被 HTTP 403 拒（session_failed）时补的一句人话。 */
const BACKEND_PREVIOUS_SESSION_HINT = '上一个会话可能还没释放，等几秒再重新开始';
/**
 * 部署启动时注册了 Checkpoint Profile，init 里带的 profile 绑定字段与它不一致（MiniCPM-o-Demo fc_duplex_runtime
 * `_resolve_profile_bound_choice`：`<字段>=<请求值> conflicts with Checkpoint Profile value <注册值>`；unit_policy 不一致时无值）。
 * 不带这些字段部署就按自己注册的走——补一句怎么改成跟随部署。
 */
const PROFILE_CONFLICT_PATTERN = /conflicts with Checkpoint Profile(?: value (\S+))?/;
function profileConflictHint(message: string): string | undefined {
  const match = PROFILE_CONFLICT_PATTERN.exec(message);
  if (match === null) return undefined;
  const registered = match[1] !== undefined ? `（该部署是 ${match[1]}）` : '';
  if (message.startsWith('checkpoint_profile_id=')) {
    return (
      `本地填的 Checkpoint Profile 与部署注册的不一致${registered}：在「设置 › 模型与端点」重新「使用」这个端点（Profile 跟随部署），` +
      '或把语音模型高级设置里的 Checkpoint Profile ID 清空'
    );
  }
  return `本地配方里的 unit 策略 / 调度参数与部署注册的 Checkpoint Profile 不一致${registered}：清空语音模型高级设置里对应的项即跟随部署`;
}

/**
 * 协议与部署的协议版本不匹配（init 的 protocol_version 部署不认）：服务端原文 `requires protocol_version='<版本>'`——
 * 按部署要的版本给出该切到哪个协议；旧版本部署明确提示已不再支持。
 */
const PROTOCOL_VERSION_REQUIRED_PATTERN = /requires protocol_version='([^']+)'/;
function protocolVersionHint(message: string): string | undefined {
  const required = PROTOCOL_VERSION_REQUIRED_PATTERN.exec(message)?.[1];
  if (required === '5') return '这是 v5 部署：后端协议设为 semantic-v5 即可';
  if (required !== undefined) return `该部署要求旧协议（protocol_version='${required}'）：本版本只支持 semantic-v5，请升级部署`;
  return undefined;
}

/**
 * 语音模型关闭会话的说明：原因原文（reason + message）照旧透出，按网关 error.code 补一句怎么办——
 * worker_busy / queue_full = 部署忙；session_failed 且原文带 403 = 上一个会话还没释放（10-02 一次真实部署实测）；
 * 原文是 Checkpoint Profile 冲突 = 本地 profile 与部署注册的不一致（10-10 一次真实部署 实测），提示改成跟随部署；
 * 原文是 requires protocol_version=… = 协议与部署不匹配（见 protocolVersionHint）。
 */
export function describeBackendClosed(reason: string, message?: string): string {
  const base = `语音模型关闭了会话：${reason}${message !== undefined ? `（${message}）` : ''}`;
  let hint = '';
  if (reason === 'worker_busy' || reason === 'queue_full') hint = BACKEND_BUSY_HINT;
  else if (reason === 'session_failed' && /\b403\b/.test(message ?? '')) hint = BACKEND_PREVIOUS_SESSION_HINT;
  else if (message !== undefined) hint = profileConflictHint(message) ?? protocolVersionHint(message) ?? '';
  return hint !== '' ? `${base}。提示：${hint}` : base;
}

/** 非负整数（排队位置 / 队列长度的协议口径；别的形状当没给）。 */
function queueCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 排队进度逐项合并：这条进度带了（且形状合法）的项覆盖，没带的沿用上一条——网关 queue_update 不带 ticket_id，
 * 编号只在 session.queued 给一次。
 */
function mergeQueueProgress(previous: WireQueueProgress, update: WireQueueProgress): WireQueueProgress {
  const wait = update.estimatedWaitSeconds;
  const position = queueCount(update.position) ?? previous.position;
  const queueLength = queueCount(update.queueLength) ?? previous.queueLength;
  const estimatedWaitSeconds = wait !== undefined && Number.isFinite(wait) && wait >= 0 ? wait : previous.estimatedWaitSeconds;
  const ticketId = update.ticketId !== undefined && update.ticketId !== '' ? update.ticketId : previous.ticketId;
  return {
    ...(position !== undefined ? { position } : {}),
    ...(queueLength !== undefined ? { queueLength } : {}),
    ...(estimatedWaitSeconds !== undefined ? { estimatedWaitSeconds } : {}),
    ...(ticketId !== undefined ? { ticketId } : {}),
  };
}

function sameQueueProgress(a: WireQueueProgress, b: WireQueueProgress): boolean {
  return a.position === b.position && a.queueLength === b.queueLength && a.estimatedWaitSeconds === b.estimatedWaitSeconds && a.ticketId === b.ticketId;
}

/** 排队进度 → session.state 的可选字段（网关给了哪项带哪项）。 */
function queueStateFields(
  progress: WireQueueProgress,
): Pick<SessionStateMessage, 'queuePosition' | 'queueLength' | 'queueEstimatedWaitSeconds' | 'queueTicketId'> {
  return {
    ...(progress.position !== undefined ? { queuePosition: progress.position } : {}),
    ...(progress.queueLength !== undefined ? { queueLength: progress.queueLength } : {}),
    ...(progress.estimatedWaitSeconds !== undefined ? { queueEstimatedWaitSeconds: progress.estimatedWaitSeconds } : {}),
    ...(progress.ticketId !== undefined ? { queueTicketId: progress.ticketId } : {}),
  };
}

/** 会话列表/详情默认条数。 */
const SESSIONS_DEFAULT_LIMIT = 50;
const SESSION_DETAIL_EVENT_LIMIT = 60;

/**
 * 前台工具面（委派模式红线：delegate_task + show_card，工具不裁剪也不超预算）。
 * delegate_task 是**唯一**的后台任务入口：新建/追加/换题/取消/催进度都传 message（2026-10-16 起与训练侧一致，定义里只有 message）；
 * 旧的只读查询形态（只带 task_id / after、不带 message）不再写进定义，模型真那样调时仍按查询处理——
 * 不单列 query_task_progress（多一个函数就多一个 checkpoint 没训过的工具面）。
 */
/**
 * 前台 calculate：入参与后台同一份契约（calculate-contract.json），描述换成训练侧 2026-10-16 中文 tool_description 原文
 * （后台任务模型仍用契约里的长描述）。
 */
const FOREGROUND_CALCULATE_TOOL_DEFINITION: ToolDefinition = {
  ...CALCULATE_TOOL_DEFINITION,
  function: {
    ...CALCULATE_TOOL_DEFINITION.function,
    description:
      '使用受限 Python 表达式进行精确数值与日期时间计算。不要传 precision 或 timezone；百分比写成小数或除以一百，幂用 **，小数位用 round(x, n)。' +
      '不支持变量赋值、import、函数定义、汇率、单位换算、法定节假日与农历。',
    parameters: {
      ...CALCULATE_TOOL_DEFINITION.function.parameters,
      properties: {
        expression: {
          ...((CALCULATE_TOOL_DEFINITION.function.parameters?.properties as Record<string, Record<string, unknown>> | undefined)?.expression ?? {}),
          description: '受限的 Python 表达式，使用 Decimal 十进制算术及支持的 math、datetime、zoneinfo、dateutil 运算。',
        },
      },
    },
  },
};

/**
 * 前台 delegate_task：训练侧 2026-10-16 中文 tool_description 原文逐字（字段顺序、`strict: null` 都照抄）——只有 message 一个入参，
 * 发起 / 追加 / 换题 / 取消 / 催进度都写进 message。不带 message 的只读查询形态（task_id / after）不再写进定义，
 * 但模型真那样调时仍按查询处理（兼容旧 checkpoint）。
 */
const FOREGROUND_DELEGATE_TASK_TOOL_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_task',
    description:
      '把需要检索、计算或多步才能完成的用户请求交给后台。发起任务、追加或收窄条件、换题、取消、催问进度都走这一个工具：' +
      '只填 message 一句话，结果稍后作为工具返回回填。',
    strict: null,
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description:
            '交给后台的完整一句话。发起、追加或换题：写清当前全部要求，保留时间、地点、数量、偏好；追加须把新条件并入完整任务，不要只写增量。' +
            '取消：需要指出取消哪个任务，直接写停止指令。催进度：简单指出催问任务，只问办到哪一步，不追加条件、不重复任务正文。',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
};

/**
 * coding 前台实验（coding-agent.delegateAgentParam，默认开）：给 delegate_task 加一个可选 agent 参数（enum = 全部 agent 档位名）。
 * 违背 §14.10 工具面固定的训练约束，所以只在 coding 前台会话、开关打开时加；choices 为空或不是 delegate_task 原样返回。
 */
export function withDelegateAgentParam(
  tool: ToolDefinition,
  choices: ReadonlyArray<{ name: string; label: string }> | undefined,
  base: PromptLanguageBase,
): ToolDefinition {
  if (tool.function.name !== 'delegate_task' || choices === undefined || choices.length === 0) return tool;
  const parameters = (tool.function.parameters ?? {}) as { properties?: Record<string, unknown> } & Record<string, unknown>;
  const listed = choices.map((choice) => `${choice.name}=${choice.label}`).join(base === 'en' ? ', ' : '，');
  const description =
    base === 'en'
      ? `Which coding agent should do it. Fill only when the user names one (${listed}); leave it out otherwise.`
      : `由哪个 coding agent 来做。只在用户点名时填（${listed}）；没点名就不填。`;
  return {
    ...tool,
    function: {
      ...tool.function,
      parameters: {
        ...parameters,
        properties: { ...(parameters.properties ?? {}), agent: { type: 'string', enum: choices.map((choice) => choice.name), description } },
      },
    },
  };
}

/** take_photo 倒计时上限（秒）：再长用户会以为没拍，模型也不该让人干等。 */
export const TAKE_PHOTO_MAX_DELAY_SECONDS = 10;

/**
 * 前台拍照工具（o5-adapter.photoEnabled，默认关）：持有窗口从摄像头的**原始画面**抓一帧高清图存成照片——
 * 不是送给模型的那张（那张最长边 ≤1280、JPEG 0.7，见 admin-web utils/videoCompositor.ts）。
 * 只收一个可选的整数参数：v4 工具调用经 XML 反序列化，参数越少越不容易被打回（open_url 的教训）。
 */
export const TAKE_PHOTO_TOOL_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'take_photo',
    description:
      '用用户的摄像头拍一张高清照片并保存。要先开着摄像头；纯语音会话看不到画面，这时别假装在看，直接请他先打开摄像头。三种情形：' +
      '（1）他只说“帮我拍张照 / 拍一张 / 开始拍照”——马上调用，delay_seconds 填 3，界面会在画面上走 3、2、1 大字倒计时再拍；' +
      '他要“快拍 / 现在就拍”就不填。' +
      '（2）他自己在数“三、二、一……”——不要听到数字就拍，等他数到最后那个词（拍照 / 茄子 / 笑一个）再调用，并且不填 delay_seconds（再加一轮倒计时他就白等）。' +
      '（3）他约好“我摆好姿势 / 比个耶 / 准备好了你再拍”——盯着画面看，还没摆好就先别调用、过一会儿再看；' +
      '看到他摆好了立刻调用，同样不填 delay_seconds（带倒计时等于提前开拍，会错过姿势）。' +
      '返回 taken（已拍好并保存）/ camera_off（摄像头没开，请用户先打开）/ unavailable / timeout。' +
      '按真实返回回答，没拍成不要说拍好了。',
    parameters: {
      type: 'object',
      properties: {
        delay_seconds: {
          type: 'integer',
          description:
            `倒计时秒数（0–${TAKE_PHOTO_MAX_DELAY_SECONDS}，省略或 0 = 立刻拍）。` +
            '他只说“拍张照 / 开始拍照”这种没有任何约定的，填 3，界面走 3、2、1 大字倒计时；' +
            '他要“快拍 / 马上拍”、他自己在数数、或你正等他摆好姿势，这三种一律不填。',
        },
      },
      required: [],
    },
  },
};

const DEFAULT_FOREGROUND_TOOLS: ToolDefinition[] = [
  FOREGROUND_CALCULATE_TOOL_DEFINITION,
  // show_card 已并入大段内容卡片展示（顶层 tool_call_id 分支）：不再单列 show_content_block。默认定义不带 tool_call_id，
  // o5-adapter.contentBlockEnabled 打开时整条换成 SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION（见 composeForegroundPrompt）。
  SHOW_CARD_TOOL_DEFINITION,
  FOREGROUND_DELEGATE_TASK_TOOL_DEFINITION,
  WEB_SEARCH_TOOL_DEFINITION,
  {
    type: 'function',
    function: {
      name: 'get_client_location',
      description:
        '按需读取当前用户设备位置。只有用户的问题确实依赖当前位置时才调用；调用会触发浏览器定位授权。' +
        '返回 granted/denied/unavailable/timeout 状态；不要猜测或伪造位置。',
      strict: true,
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_current_time',
      description:
        '读取当前会话所在时区的准确日期、时间、IANA 时区和 UTC 偏移。涉及“现在/今天/明天/几点/时区”时调用。',
      strict: true,
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'card_event',
      description:
        '处理当前交互卡片的选择事件。用户通过语音明确选择某个选项时主动调用；浏览器点击也会自动上报。' +
        '把 action_id 交给后台处理并等待更新卡片，不要自行编造不存在的 action_id。',
      parameters: {
        type: 'object',
        properties: {
          action_id: { type: 'string', description: '被点元素的操作标识（来自卡片的 actionId）。' },
          card_id: { type: 'string', description: '卡片所在任务（delegationId）；可省略。' },
        },
        required: ['action_id'],
      },
    },
  },
  MAP_SEARCH_TOOL_DEFINITION,
  RETRIEVE_MEMORY_TOOL_DEFINITION,
  {
    type: 'function',
    function: {
      name: 'open_url',
      description:
        '在用户自己的设备上用默认浏览器打开一个网址。用户说“帮我打开这个链接 / 这个网址 / 打开刚才那个页面”，' +
        '或者他贴来一个链接让你打开时调用。**用户自己发来的链接：url 留空不要填**，系统会打开他最近发的那条；' +
        '只有地址是你自己从别处得到的（如搜索结果）才填 url。' +
        '只负责打开，打不开也读不到网页内容——要网页正文请改用 web_search 或 delegate_task。' +
        '返回 opened/denied/unavailable 状态；按真实返回回答，不要假称已经打开。',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '可留空：留空 = 打开用户最近发来的那条链接（推荐）。只有地址来自你自己（搜索结果等）时才填完整 http / https 地址。',
          },
        },
        required: [],
      },
    },
  },
  TAKE_PHOTO_TOOL_DEFINITION,
  // 浏览器伴读（o5-adapter.readingCompanionEnabled，默认关）：读网页结构 / 高亮讲解 / 分步导览，一个开关管三个
  ...READING_COMPANION_TOOL_DEFINITIONS,
];

/**
 * 解析成 http / https 的完整地址（open_url 用）：其它协议、相对地址、空串一律 undefined。
 * 导出供测试核对（桌面侧 /app/open-external 的白名单是 http/https/mailto，这里只收前两个——mailto 不是"打开网页"）。
 */
export function parseHttpUrl(value: string): string | undefined {
  const text = value.trim();
  if (text === '') return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** take_photo 抓拍余量（ms）：换分辨率等预览换档（≤1.5 s）+ 编码 + 经 WS 上行几 MB，留足余量。 */
export const TAKE_PHOTO_CAPTURE_TIMEOUT_MS = 12_000;

/** take_photo 的 delay_seconds：整数 / 数字串都认，钳到 0–上限；缺省 / 不合法 = 0（立刻拍）。导出供单测。 */
export function parseTakePhotoDelay(value: unknown): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(TAKE_PHOTO_MAX_DELAY_SECONDS, Math.round(number)));
}

/** 没拍成时给模型的话（按状态 + 浏览器回的机器码）。导出供单测。 */
export function takePhotoFailureText(status: ClientPhotoResultMessage['status'], code?: string): string {
  switch (status) {
    case 'camera_off':
      return code === 'camera_closed'
        ? '倒计时中摄像头被关掉了，没拍成。请用户重新打开摄像头后再说一次。'
        : '摄像头没开（只共享屏幕也拍不了）。请用户先打开摄像头，再让你拍。';
    case 'cancelled':
      return '拍照被打断了（又来了一次拍照请求或会话结束），这张没拍。';
    case 'timeout':
      return '界面没有回应拍照请求，没拍成。';
    default:
      if (code === 'paused') return '摄像头画面暂停中（会话正在切换），没拍成，稍等再试。';
      if (code === 'session_ended') return '会话已结束，没拍成。';
      return '这次没拍成（摄像头画面读不出来或编码失败），可以请用户再试一次。';
  }
}

/** 前台工具面（导出供测试/核对：工具面钳制是 checkpoint 约束的红线，_default 前缀表示它由配置开关过滤）。 */
export const FOREGROUND_TOOLS = DEFAULT_FOREGROUND_TOOLS;

const FOREGROUND_TOOL_CONFIG_KEYS = {
  delegate_task: 'delegateTaskEnabled',
  show_card: 'showCardEnabled',
  web_search: 'searchEnabled',
  calculate: 'calculateEnabled',
  get_client_location: 'locationEnabled',
  get_current_time: 'timeEnabled',
  card_event: 'cardEventEnabled',
  map_search: 'mapSearchEnabled',
  retrieve_memory: 'memoryRetrieveEnabled',
  open_url: 'openUrlEnabled',
  take_photo: 'photoEnabled',
  page_read: 'readingCompanionEnabled',
  page_highlight: 'readingCompanionEnabled',
  page_tour: 'readingCompanionEnabled',
} as const;

/**
 * 定位结果的兜底：拿不到位置（timeout / denied / unavailable）且配置了默认城市时，附上 fallback_location，
 * 并告诉模型按默认城市答、口头说明是默认城市（不是实测位置，不能冒充 granted）。granted 原样回。
 * 导出供单测。
 */
export function withLocationFallback(
  result: ClientLocationResultMessage,
  fallbackCity: string | undefined,
): ClientLocationResultMessage & { fallback_location?: string; note?: string } {
  const city = (fallbackCity ?? '').trim();
  if (result.status === 'granted' || city === '') return result;
  return {
    ...result,
    fallback_location: city,
    note: `未取到设备位置（${result.status}）。已配置默认城市「${city}」：按它回答，并向用户说明是按默认城市、不是实时定位；用户说了别的地点就以用户说的为准。`,
  };
}

/** 前台 O5 task 段上下文压缩红线（需求 4）：超过即截断，防 O5 记忆超限。 */
const TASK_PROMPT_CONTEXT_MAX_CHARS = 4_000;
/** 用户文字给 O5 的默认上限；全文仍可经 Fork 留给后台。 */
const DEFAULT_FRONTEND_TEXT_MAX_CHARS = 200;
/**
 * 实时口播开播垫量（ms）：浏览器播放器（admin-web utils/audio.ts PcmPlayer）每段口播开播前先缓冲这么久，吸收逐 unit 到达的抖动。
 * 只由前端读（会话 connect 时读一次，下次会话生效）；缺省与前端的 PLAYBACK_PREROLL_SEC（0.5s）一致。
 * 取值依据见 PLAYBACK_PREROLL_SEC 的注释（桌面库 10-04～10-14 wire 台账模拟：垫 500ms 后 96% 的口播回合零断流）。
 */
const DEFAULT_PLAYBACK_PREROLL_MS = 500;
const PLAYBACK_PREROLL_MIN_MS = 50;
const PLAYBACK_PREROLL_MAX_MS = 3_000;

/** 前台 task 段的各部分（assembleForegroundTaskPrompt 的入参）。 */
export interface ForegroundTaskPromptParts {
  /** 委派组之前的大块：双工协议、任务提示词、运行时上下文（空串跳过）。 */
  blocks: string[];
  /** 委派组：委派纪律 / 进度查询纪律 / 搜索纪律 / 工具路由（单换行连接）。 */
  policy: string[];
  /** 会话切换记忆段（session-rotation 在切换时给；首代 / 预览为空）：独立子预算，不参与尾部先截。 */
  carryover?: string;
  /** 委派协议（不委派时为空）：预算有效下限，绝不截。 */
  protocol: string;
  /** 委派协议之后的大块：语气风格 / 结构化卡片 / 进度纪律 / 多任务委派纪律（预算不够时最先截）。 */
  tail?: string[];
  /** 大块之间的分隔（中文日常档位空一行，其余单换行）。 */
  separator: string;
}

/**
 * 前台 task 段组装：[大块…（双工协议 / 任务提示词 / 运行时上下文）, 委派组（委派纪律 → 工具路由 → 记忆段 carryover → 委派协议，单换行）,
 * 协议之后的大块…]，大块之间用 separator。
 * 预算：委派协议优先保留（有效下限）；carryover（历史记忆 + 最近原文 + 后台任务）单列子预算，先给它留位置——只在超过整个预算时才截；
 * 其余按「从尾部先截」：先截协议之后的大块，再截委派组之前的内容（工具路由在最末，最先被截）。
 * separator 为单换行、tail 为空时与 2026-10-16 之前的组装逐字节一致。
 */
export function assembleForegroundTaskPrompt(parts: ForegroundTaskPromptParts, maxChars: number): string {
  const { protocol, separator } = parts;
  const policyText = parts.policy.filter((segment) => segment !== '').join('\n');
  const front = [...parts.blocks, policyText].filter((segment) => segment !== '').join(separator);
  const tailText = (parts.tail ?? []).filter((segment) => segment !== '').join(separator);
  // 极小的遗留预算以完整委派协议为下限，避免截断工具使用规则。
  const budget = Math.max(maxChars, protocol.length);
  const afterProtocol = Math.max(0, budget - protocol.length - (protocol === '' ? 0 : 1));
  const memory = (parts.carryover ?? '').slice(0, afterProtocol);
  const remaining = Math.max(0, afterProtocol - (memory === '' ? 0 : memory.length + 1));
  const frontKept = front.slice(0, remaining);
  const tailBudget = remaining - frontKept.length - (frontKept === '' ? 0 : separator.length);
  const tailKept = tailBudget > 0 ? tailText.slice(0, tailBudget) : '';
  // 委派组内部单换行；没有委派组（委派纪律 / 工具路由都空）时记忆段与协议按大块分隔接在前面
  const groupJoin = policyText !== '' ? '\n' : separator;
  let out = frontKept;
  for (const piece of [memory, protocol]) {
    if (piece === '') continue;
    out = out === '' ? piece : `${out}${out === frontKept ? groupJoin : '\n'}${piece}`;
  }
  return tailKept === '' ? out : out === '' ? tailKept : `${out}${separator}${tailKept}`;
}

/**
 * 旧签名（测试 / 外部调用沿用）：[可选段（尾部先截）, 会话切换记忆段 carryover, 委派协议默认值]，单换行连接。
 * base：委派协议用哪种语种的默认值（缺省中文）。
 */
export function buildForegroundTaskPrompt(
  segments: string[],
  maxChars: number,
  delegating: boolean,
  carryover = '',
  base: PromptLanguageBase = 'zh-CN',
): string {
  return assembleForegroundTaskPrompt(
    {
      blocks: [],
      policy: segments,
      carryover,
      protocol: delegating ? FOREGROUND_FIXED_SEGMENTS[base].delegationProtocol : '',
      separator: '\n',
    },
    maxChars,
  );
}

/** 按 Unicode 字符截断，避免把 emoji/代理对切成半个字符。 */
export function truncateCharacters(text: string, maxChars: number): string {
  const characters = Array.from(text);
  return characters.length <= maxChars ? text : characters.slice(0, maxChars).join('');
}

function normalizeTimezone(value: string | undefined): string {
  const timezone = value?.trim() || 'UTC';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

function normalizeLocale(value: string | undefined): string {
  const locale = value?.trim() || 'zh-CN';
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([locale])[0] ?? 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

/**
 * 回填后 MiniCPM-o 5.5 仍未开口的兜底：超时 → 下一拍 force_listen。2026-09-04 真机 A/B：force_listen 是"强制 listen"
 * （unified.generate force_listen_override），戳两次模型照旧沉默——默认关闭（maxAttempts=0），机制保留。
 */
const DEFAULT_SPEAK_NUDGE_TIMEOUT_MS = 3_000;
/** 指令模板占位符。 */
const SPEAK_DIRECTIVE_PLACEHOLDER = '{result}';
/** 语音模型不支持视频（协议能力 video=false）时的提示（session.rotation failed / trigger=media 帧的 error）。 */
const VIDEO_UNSUPPORTED_NOTICE = '当前语音模型不支持视频输入，本会话保持纯语音';
/**
 * 会话开场预热（sessionOpenerEnabled）内置引子：session.created 后、用户开口前注入一条 standalone，让语音模型主动开口说开场白，
 * 既把模型叫醒预热、又给用户即时反馈（解「停在 listen 不回复」）。经 origin=typed 发出，由协议 codec 包成「当作用户在跟你说话，
 * 立刻口头回应」（v4 typedStandaloneContent / gpt-live typedTextInstruction）——这是实测唯一能稳定让 v4 开口的约定，不自己再包一层。
 */
const DEFAULT_SESSION_OPENER_PROMPT =
  '用户刚刚接通语音，还没开口。请你主动、自然地用一句话简短打招呼，并询问有什么可以帮忙的。保持口语、简短。';
/** 开场引子经前台通知器发送时的字数上限（引子本身 ≤2000，不走无管道通知的 60 字口径——它是开场白指令不是简讯）。 */
const SESSION_OPENER_MAX_CHARS = 2_048;

// ─── 配置面 ──────────────────────────────────────────────────

/** `interaction.profiles` 数组元素（EvalProfileSpec）的 zod 形状：写入即校验；mergeEvalProfiles 再过一遍（去重 / 空名）。 */
const evalProfileSpecSchema = z.object({
  name: z.string().regex(EVAL_PROFILE_NAME_PATTERN, '档位名只能是小写字母、数字、`-`、`_`、`.`，1–64 字符'),
  mode: z.enum(['full', 'frontend-only', 'duplex-only']),
  frontendTools: z.array(z.string()).optional(),
  taskPrompt: z.string().optional(),
  description: z.string().optional(),
});

/** 自定义语种显示名上限（设置页列表 / 开始页选项里一行放得下）。 */
const CUSTOM_PROMPT_LANGUAGE_LABEL_MAX = 64;

/** customPromptLanguageTagIssue 的原因 → 校验报错文案。 */
const PROMPT_LANGUAGE_TAG_ISSUE_MESSAGES: Record<'format' | 'builtin' | 'duplicate', string> = {
  format: '语种标签格式不对：BCP 47 形状，如 ja、ja-JP、zh-Hant-TW',
  builtin: '与内置语种同标签（zh-CN / en-US 由 taskPrompt / taskPromptEn 管，不能再自定义）',
  duplicate: '与前面的自定义语种重复',
};

/** `interaction.customPromptLanguages` 数组元素的 zod 形状（tag 校验与前端添加弹窗共用 protocol customPromptLanguageTagIssue）。 */
const customPromptLanguageSchema = z.object({
  locale: z.string(),
  label: z.string().max(CUSTOM_PROMPT_LANGUAGE_LABEL_MAX),
  base: z.enum(PROMPT_LANGUAGE_BASES as unknown as [PromptLanguageBase, ...PromptLanguageBase[]]),
  taskPrompt: z.string(),
  delegationContract: z.string(),
});

const customPromptLanguagesSchema = z.array(customPromptLanguageSchema).superRefine((items, context) => {
  items.forEach((item, index) => {
    const issue = customPromptLanguageTagIssue(item.locale, items.slice(0, index));
    if (issue !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'locale'], message: `「${item.locale}」${PROMPT_LANGUAGE_TAG_ISSUE_MESSAGES[issue]}` });
    }
  });
});

/** 前台各段的默认值（配置面 defaults 用）。 */
const ZH_SEGMENTS = FOREGROUND_FIXED_SEGMENTS['zh-CN'];
const EN_SEGMENTS = FOREGROUND_FIXED_SEGMENTS.en;

export const interactionConfigSpec = defineConfigSpec({
  namespace: 'interaction',
  label: '会话接入',
  description: '会话接入（内部名 interaction-bridge）：语音会话的接入参数与语音模型任务提示词。',
  schema: z.object({
    // 显式声明 enabled 以携带危险项警示（基类对已声明的不再自动补）
    enabled: z.boolean(),
    taskPrompt: z.string(),
    delegationContract: z.string(),
    /** 英文会话（提示词语种 base=en：en-* 与回落 English 的 locale）的任务提示词 / 委派纪律。 */
    taskPromptEn: z.string(),
    delegationContractEn: z.string(),
    /** 自定义提示词语种（开始页「语种」可选；固定段沿用 base）。 */
    customPromptLanguages: customPromptLanguagesSchema,
    /**
     * 前台 task 段其余各段（2026-10-16 起全部开放编辑；段清单与拼装顺序见 @cpmo/protocol prompt-segments.ts，默认值见 foreground-segments.ts）：
     * 中文 = 段名，English = 段名 + En；空串 = 不拼这一段。
     */
    duplexProtocol: z.string(),
    duplexProtocolEn: z.string(),
    queryProgressContract: z.string(),
    queryProgressContractEn: z.string(),
    searchContract: z.string(),
    searchContractEn: z.string(),
    toolRoutingTitle: z.string(),
    toolRoutingTitleEn: z.string(),
    toolHintShowCard: z.string(),
    toolHintShowCardEn: z.string(),
    toolHintGetClientLocation: z.string(),
    toolHintGetClientLocationEn: z.string(),
    toolHintGetCurrentTime: z.string(),
    toolHintGetCurrentTimeEn: z.string(),
    toolHintWebSearch: z.string(),
    toolHintWebSearchEn: z.string(),
    toolHintCalculate: z.string(),
    toolHintCalculateEn: z.string(),
    toolHintMapSearch: z.string(),
    toolHintMapSearchEn: z.string(),
    toolHintDelegateTask: z.string(),
    toolHintDelegateTaskEn: z.string(),
    toolHintCardEvent: z.string(),
    toolHintCardEventEn: z.string(),
    toolHintRetrieveMemory: z.string(),
    toolHintRetrieveMemoryEn: z.string(),
    toolHintOpenUrl: z.string(),
    toolHintOpenUrlEn: z.string(),
    toolHintTakePhoto: z.string(),
    toolHintTakePhotoEn: z.string(),
    toolHintReadingCompanion: z.string(),
    toolHintReadingCompanionEn: z.string(),
    dynamicToolsHint: z.string(),
    dynamicToolsHintEn: z.string(),
    delegationProtocol: z.string(),
    delegationProtocolEn: z.string(),
    styleGuide: z.string(),
    styleGuideEn: z.string(),
    cardGuide: z.string(),
    cardGuideEn: z.string(),
    progressContract: z.string(),
    progressContractEn: z.string(),
    multiTaskContract: z.string(),
    multiTaskContractEn: z.string(),
    targetNamingContractEnabled: z.boolean(),
    targetNamingContract: z.string(),
    targetNamingContractEn: z.string(),
    localShowCardHint: z.string(),
    localShowCardHintEn: z.string(),
    frontendOnlyTaskPrompt: z.string(),
    frontendOnlyTaskPromptEn: z.string(),
    duplexOnlyTaskPrompt: z.string(),
    duplexOnlyTaskPromptEn: z.string(),
    backfillSpeakDirective: z.string(),
    speakNudgeTimeoutMs: z.number().int().min(0),
    speakNudgeMaxAttempts: z.number().int().min(0).max(5),
    /** 实时口播开播前先缓冲（防一卡一卡）：浏览器播放器读，下次开始会话生效；关 = 收到就播。 */
    playbackPrerollEnabled: z.boolean(),
    /** 开播缓冲时长（ms）：只在 playbackPrerollEnabled 开着时生效。 */
    playbackPrerollMs: z.number().int().min(PLAYBACK_PREROLL_MIN_MS).max(PLAYBACK_PREROLL_MAX_MS),
    amapJsApiKey: z.string(),
    amapJsSecurityCode: z.string(),
    amapJsServiceHost: z.string(),
    /** 高德 Web 服务 API Key（服务端 REST，与 JS Key 不同）：map_search 前台工具查 POI 用。 */
    amapWebApiKey: z.string(),
    frontendTextMaxChars: z.number().int().min(1).max(4_000),
    /** 前台 O5 上下文压缩红线（需求 4）：task 段（taskPrompt+委派/搜索契约）超限即截断，防 O5 记忆超限。 */
    contextMaxChars: z.number().int().positive(),
    sessionContextTokenLimit: z.number().int().min(0),
    sessionMemoryRatio: z.number().positive().max(1),
    sessionMemoryMaxChars: z.number().int().min(1000).max(200000),
    sessionSwitchTimeoutMs: z.number().int().min(100).max(600000),
    sessionSwitchSilenceMs: z.number().int().min(200).max(10000),
    sessionPrefillEnabled: z.boolean(),
    sessionPrefillDeltaMaxChars: z.number().int().min(1000).max(100000),
    /** 会话开场预热（模型主动开口）：session.created 后、用户开口前注入一条 standalone 引子，让语音模型先说一句开场白。 */
    sessionOpenerEnabled: z.boolean(),
    /** 开场白引子文案（留空用内置默认）：注入给模型的引子内容，决定模型开场说什么；仅在 sessionOpenerEnabled 开且文本通道可用时生效。 */
    sessionOpenerPrompt: z.string().max(2000),
    /** 前台模型放弃了某任务的全部委派调用时，是否同时停止该后台任务（默认否：取消必须来自明确意图）。 */
    cancelOnAbort: z.boolean(),
    /** 后台提问要不要念给用户（按协议能力分档；没有 standalone 的协议（旧方言 等）默认只在有多条开放管道时借较早一条回填）。 */
    voicePromptMode: z.enum(['auto', 'backfill', 'off']),
    backendInjectionTiming: z.enum(['immediate', 'after_spoken']),
    /**
     * 主动进度口播（默认 standalone）：只在协议支持 standalone 时真正发（旧方言 永远不走，红线 §14.8，只留痕；
     * semantic-v5 只在工具调用开着的会话）。节奏见 proactive-progress.ts。
     */
    proactiveProgress: z.enum(['off', 'standalone']),
    /** 主动进度首报：任务开跑多久还没收尾就报第一句（ms；0 = 第一步就报）。 */
    proactiveProgressFirstMs: z.number().int().min(0).max(600_000),
    /** 主动进度间隔：同一任务两句之间的起始间隔（ms；每报一次 ×1.5，封顶 3 倍）。 */
    proactiveProgressIntervalMs: z.number().int().min(10_000).max(600_000),
    /**
     * 后台无管道通知四细开关（都经前台通知器、都受 o5-adapter.standaloneEnabled 总开关控制；默认开）：
     * - noticeOnOrphanTaskDone：后台任务收尾时它的前台管道已不在（rotated / aborted，或根本没有：cron / 规则闸 / 上一会话遗留）→ 一句 notice；
     * - noticeOnRuleHit：规则闸 G3 speak 反射弧的 summary → notice；
     * - noticeOnSessionStartRecap：新会话开场、语音模型就绪后，上一会话「让后台做完」已完成未汇报的任务 → 一句回顾；
     * - noticeOnUnqueriedProgress：用户语音问进度、前台模型 4 秒内没调 delegate_task → 把后台真实进度递给前台念（progress-question.ts）；
     *   关着 / 通道不支持时只留痕。
     * - noticeOnUncalculatedArithmetic：用户语音问一道算式、前台模型 4 秒内没调 calculate / delegate_task 且说出口的数里没有正确结果
     *   → 把计算器算出的结果递给前台念（calc-question.ts）；关着 / 通道不支持时只留痕。
     */
    noticeOnOrphanTaskDone: z.boolean(),
    noticeOnRuleHit: z.boolean(),
    noticeOnSessionStartRecap: z.boolean(),
    noticeOnUnqueriedProgress: z.boolean(),
    noticeOnUncalculatedArithmetic: z.boolean(),
    /**
     * 后台登记的内容卡片随结论直接展示（默认开）：结论里的「详细内容在屏幕上」在用户听到时就是真的。
     * 关掉回到 2026-09-16 的口径——只给前台元信息，由前台决定要不要再调 show_card 调出（受 o5-adapter.contentBlockEnabled）。
     */
    contentBlockAutoShow: z.boolean(),
    /** 评测 / 运行档位（eval-profiles.ts）：配置里定义 / 覆盖档位，请求方按名选择；三个内置默认档位删不掉。 */
    profiles: z.array(evalProfileSpecSchema),
  }),
  defaults: {
    enabled: true,
    taskPrompt: DEFAULT_TASK_PROMPT,
    delegationContract: DEFAULT_DELEGATION_CONTRACT,
    taskPromptEn: DEFAULT_TASK_PROMPT_EN,
    delegationContractEn: DEFAULT_DELEGATION_CONTRACT_EN,
    customPromptLanguages: [] as CustomPromptLanguage[],
    duplexProtocol: ZH_SEGMENTS.duplexProtocol,
    duplexProtocolEn: EN_SEGMENTS.duplexProtocol,
    queryProgressContract: ZH_SEGMENTS.queryProgressContract,
    queryProgressContractEn: EN_SEGMENTS.queryProgressContract,
    searchContract: ZH_SEGMENTS.searchContract,
    searchContractEn: EN_SEGMENTS.searchContract,
    toolRoutingTitle: ZH_SEGMENTS.toolRoutingTitle,
    toolRoutingTitleEn: EN_SEGMENTS.toolRoutingTitle,
    toolHintShowCard: ZH_SEGMENTS.toolHints.show_card ?? '',
    toolHintShowCardEn: EN_SEGMENTS.toolHints.show_card ?? '',
    toolHintGetClientLocation: ZH_SEGMENTS.toolHints.get_client_location ?? '',
    toolHintGetClientLocationEn: EN_SEGMENTS.toolHints.get_client_location ?? '',
    toolHintGetCurrentTime: ZH_SEGMENTS.toolHints.get_current_time ?? '',
    toolHintGetCurrentTimeEn: EN_SEGMENTS.toolHints.get_current_time ?? '',
    toolHintWebSearch: ZH_SEGMENTS.toolHints.web_search ?? '',
    toolHintWebSearchEn: EN_SEGMENTS.toolHints.web_search ?? '',
    toolHintCalculate: ZH_SEGMENTS.toolHints.calculate ?? '',
    toolHintCalculateEn: EN_SEGMENTS.toolHints.calculate ?? '',
    toolHintMapSearch: ZH_SEGMENTS.toolHints.map_search ?? '',
    toolHintMapSearchEn: EN_SEGMENTS.toolHints.map_search ?? '',
    toolHintDelegateTask: ZH_SEGMENTS.toolHints.delegate_task ?? '',
    toolHintDelegateTaskEn: EN_SEGMENTS.toolHints.delegate_task ?? '',
    toolHintCardEvent: ZH_SEGMENTS.toolHints.card_event ?? '',
    toolHintCardEventEn: EN_SEGMENTS.toolHints.card_event ?? '',
    toolHintRetrieveMemory: ZH_SEGMENTS.toolHints.retrieve_memory ?? '',
    toolHintRetrieveMemoryEn: EN_SEGMENTS.toolHints.retrieve_memory ?? '',
    toolHintOpenUrl: ZH_SEGMENTS.toolHints.open_url ?? '',
    toolHintOpenUrlEn: EN_SEGMENTS.toolHints.open_url ?? '',
    toolHintTakePhoto: ZH_SEGMENTS.toolHints.take_photo ?? '',
    toolHintTakePhotoEn: EN_SEGMENTS.toolHints.take_photo ?? '',
    toolHintReadingCompanion: ZH_SEGMENTS.toolHints.page_read ?? '',
    toolHintReadingCompanionEn: EN_SEGMENTS.toolHints.page_read ?? '',
    dynamicToolsHint: ZH_SEGMENTS.dynamicToolsHint,
    dynamicToolsHintEn: EN_SEGMENTS.dynamicToolsHint,
    delegationProtocol: ZH_SEGMENTS.delegationProtocol,
    delegationProtocolEn: EN_SEGMENTS.delegationProtocol,
    styleGuide: ZH_SEGMENTS.styleGuide,
    styleGuideEn: EN_SEGMENTS.styleGuide,
    cardGuide: ZH_SEGMENTS.cardGuide,
    cardGuideEn: EN_SEGMENTS.cardGuide,
    progressContract: ZH_SEGMENTS.progressContract,
    progressContractEn: EN_SEGMENTS.progressContract,
    multiTaskContract: ZH_SEGMENTS.multiTaskContract,
    multiTaskContractEn: EN_SEGMENTS.multiTaskContract,
    targetNamingContractEnabled: false,
    targetNamingContract: DEFAULT_TARGET_NAMING_CONTRACT,
    targetNamingContractEn: DEFAULT_TARGET_NAMING_CONTRACT_EN,
    localShowCardHint: ZH_SEGMENTS.localShowCardHint,
    localShowCardHintEn: EN_SEGMENTS.localShowCardHint,
    frontendOnlyTaskPrompt: ZH_SEGMENTS.frontendOnlyTaskPrompt,
    frontendOnlyTaskPromptEn: EN_SEGMENTS.frontendOnlyTaskPrompt,
    duplexOnlyTaskPrompt: ZH_SEGMENTS.duplexOnlyTaskPrompt,
    duplexOnlyTaskPromptEn: EN_SEGMENTS.duplexOnlyTaskPrompt,
    backfillSpeakDirective: DEFAULT_BACKFILL_SPEAK_DIRECTIVE,
    speakNudgeTimeoutMs: DEFAULT_SPEAK_NUDGE_TIMEOUT_MS,
    speakNudgeMaxAttempts: 0,
    playbackPrerollEnabled: true,
    playbackPrerollMs: DEFAULT_PLAYBACK_PREROLL_MS,
    amapJsApiKey: '',
    amapJsSecurityCode: '',
    amapJsServiceHost: '',
    amapWebApiKey: '',
    frontendTextMaxChars: DEFAULT_FRONTEND_TEXT_MAX_CHARS,
    contextMaxChars: TASK_PROMPT_CONTEXT_MAX_CHARS,
    sessionContextTokenLimit: 64000,
    sessionMemoryRatio: 0.1,
    sessionMemoryMaxChars: 32000,
    sessionSwitchTimeoutMs: 600000,
    sessionSwitchSilenceMs: 2000,
    sessionPrefillEnabled: true,
    sessionPrefillDeltaMaxChars: 16000,
    sessionOpenerEnabled: true,
    sessionOpenerPrompt: DEFAULT_SESSION_OPENER_PROMPT,
    cancelOnAbort: false,
    voicePromptMode: 'auto' as const,
    backendInjectionTiming: 'immediate' as const,
    proactiveProgress: 'standalone' as const,
    proactiveProgressFirstMs: PROACTIVE_PROGRESS_FIRST_MS,
    proactiveProgressIntervalMs: PROACTIVE_PROGRESS_INTERVAL_MS,
    noticeOnOrphanTaskDone: true,
    noticeOnRuleHit: true,
    noticeOnSessionStartRecap: true,
    noticeOnUnqueriedProgress: true,
    noticeOnUncalculatedArithmetic: true,
    contentBlockAutoShow: true,
    profiles: [],
  },
  uiHints: {
    sessionPrefillEnabled: { label: '两阶段会话预热', help: 'semantic-v5 FC 音频会话达到切换阈值后后台预热；用户静音且前台不说话时注入增量交接。后台任务继续运行。不受 o5-adapter.standaloneEnabled 总开关影响。其他情况沿用单轮切换。', tier: 'advanced' },
    sessionPrefillDeltaMaxChars: { label: '预热增量字符上限', help: '近期原文、任务状态和待交接结果的总字符上限，超限废弃预热并重建快照，不截断对话。', tier: 'advanced' },
    sessionOpenerEnabled: {
      label: '会话开场预热（模型主动开口）',
      help:
        'MiniCPM-o 5.5 会话建立后自动注入一条引子，让语音模型主动说一句简短开场白，缓解会话开始后模型「停在 listen 不回复」。' +
        '仅对 MiniCPM-o 5.5 语音模型（semantic-v5）生效，且需 o5-adapter.standaloneEnabled 打开；gpt-live / 旧方言 不注入，只记日志；' +
        '每会话只注入一次，不在 64k 轮换的新连接上重复。默认开。变更下次会话生效。',
      tier: 'common',
    },
    sessionOpenerPrompt: {
      label: '开场白引子文案',
      help:
        '注入给模型的引子内容，决定模型开场说什么——作为「当作用户在跟你说话」的正文交给文本通道（不要自带包装标记）。' +
        '留空则用内置默认引子。仅在「会话开场预热」打开、且为 MiniCPM-o 5.5 语音模型（semantic-v5）并打开 o5-adapter.standaloneEnabled 时生效。变更下次会话生效。',
      tier: 'common',
    },
    enabled: {
      label: '启用（危险）',
      help: '⚠️ 主链路开关：关闭后新会话直接返回「已停用」说明，交互端完全不可用（服务与已落库数据保留）。仅消融演练用，二次确认后再关。',
      tier: 'common',
    },
    taskPrompt: {
      label: '语音模型任务提示词',
      help:
        '语音模型 init 的 task 段（system segments 之后注入）里的任务提示词：排在双工协议之后、会话运行时上下文之前。支持变量：' +
        PROMPT_TEMPLATE_VARIABLES.map((item) => `{{${item.name}}}`).join('、') +
        '。中文会话（会话语种 zh-*，或没带语种的对外 API / 评测桥会话）用这一份；英文会话用下面的 English 版。变更下次会话生效。',
      tier: 'common',
    },
    taskPromptEn: {
      label: '语音模型任务提示词（English）',
      help:
        '英文会话的任务提示词：开始页「语种」选 English，或会话语言区域是 en-*、以及没有对应提示词的其它语言（回落 English）时用这一份；' +
        '固定段（运行时上下文标题 / 委派协议 / 工具路由 / 工具描述）也随之用英文。支持变量：' +
        PROMPT_TEMPLATE_VARIABLES.map((item) => `{{${item.name}}}`).join('、') +
        '。变更下次会话生效。',
      tier: 'common',
    },
    delegationContractEn: {
      label: '委派行为契约（English）',
      help:
        '英文会话追加在任务提示词之后的委派纪律（同「委派行为契约」，用英文写）。其中的【忽略】、“后台任务已取消。”是 CPM-o Desktop 真实发给模型的中文标记，别翻译。' +
        '留空仅省略自定义纪律，固定委派协议始终保留。变更下次会话生效。',
      tier: 'common',
    },
    customPromptLanguages: {
      label: '自定义提示词语种',
      help:
        '内置中文（zh-CN）与 English（en-US）之外再加的语种，开始页「语种」里可选。数组，每项 {locale, label, base, taskPrompt, delegationContract}：' +
        'locale = BCP 47 语种标签（如 ja-JP，不能与内置同标签、不能重复），会话语言区域与它相同（或主语言相同，如 ja）时用这一套；' +
        'label = 显示名（≤64 字，如 日本語）；base = zh-CN / en，固定段（运行时上下文标题 / 委派协议 / 工具路由 / 工具描述 / 回填口播指令默认值）沿用该内置语种——固定段是 checkpoint 敏感面，不开放编辑；' +
        'taskPrompt / delegationContract = 这个语种的任务提示词（支持同样的 {{变量}}）与委派纪律，留空沿用 base 内置语种的那一份。变更下次会话生效。',
      tier: 'advanced',
    },
    duplexProtocol: { label: '双工协议', help: '语音模型 task 段最前面的 [前台协议] 块（输入输出槽位、状态管理，思考 / 语音 / 工具调用 / 提前响应四个维度），默认是训练侧提示词基线2026-10-16 中文原文。只在 MiniCPM-o 5.5 有工具面的协议、日常档位拼在任务提示词之前（GPT-Live 这类前台、评测档位、评测桥带了自己任务提示词的会话不拼）。checkpoint 敏感面，改前请与训练侧对齐。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    duplexProtocolEn: { label: '双工协议（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「双工协议」，用英文写，拼装位置与条件同中文那一项。英文默认留空（训练侧还没有英文版）。变更下次会话生效。', tier: 'advanced' },
    queryProgressContract: { label: '进度查询纪律', help: '用户追问进度时怎么查（发一段查询的 message、照着回来的进度话简洁转述）。只在启用 delegate_task 且「语音模型 › 进度纪律文案」开关（o5-adapter.queryTaskProgressEnabled，默认关）打开时拼在委派纪律之后。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    queryProgressContractEn: { label: '进度查询纪律（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「进度查询纪律」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    searchContract: { label: '搜索纪律', help: '启用 web_search 时拼在委派纪律之后，写 web_search 与 delegate_task 的分工。训练侧 2026-10-16 版没有这一段（工具路由里 web_search 那句已写了边界），中文默认留空。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    searchContractEn: { label: '搜索纪律（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「搜索纪律」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolRoutingTitle: { label: '工具路由标题', help: '工具路由各句前面的标题行；工具路由只列本次会话启用了的工具，一个工具一句（见下面「工具路由 · …」各项）。留空 = 不出标题行。变更下次会话生效。', tier: 'advanced' },
    toolRoutingTitleEn: { label: '工具路由标题（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由标题」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintShowCard: { label: '工具路由 · show_card', help: '启用 show_card 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintShowCardEn: { label: '工具路由 · show_card（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · show_card」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintGetClientLocation: { label: '工具路由 · get_client_location', help: '启用 get_client_location 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintGetClientLocationEn: { label: '工具路由 · get_client_location（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · get_client_location」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintGetCurrentTime: { label: '工具路由 · get_current_time', help: '启用 get_current_time 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintGetCurrentTimeEn: { label: '工具路由 · get_current_time（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · get_current_time」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintWebSearch: { label: '工具路由 · web_search', help: '启用 web_search 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintWebSearchEn: { label: '工具路由 · web_search（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · web_search」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintCalculate: { label: '工具路由 · calculate', help: '启用 calculate 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintCalculateEn: { label: '工具路由 · calculate（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · calculate」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintMapSearch: { label: '工具路由 · map_search', help: '启用 map_search 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintMapSearchEn: { label: '工具路由 · map_search（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · map_search」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintDelegateTask: { label: '工具路由 · delegate_task', help: '启用 delegate_task 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintDelegateTaskEn: { label: '工具路由 · delegate_task（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · delegate_task」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintCardEvent: { label: '工具路由 · card_event', help: '启用 card_event 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintCardEventEn: { label: '工具路由 · card_event（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · card_event」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintRetrieveMemory: { label: '工具路由 · retrieve_memory', help: '启用 retrieve_memory 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintRetrieveMemoryEn: { label: '工具路由 · retrieve_memory（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · retrieve_memory」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintOpenUrl: { label: '工具路由 · open_url', help: '启用 open_url 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintOpenUrlEn: { label: '工具路由 · open_url（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · open_url」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintTakePhoto: { label: '工具路由 · take_photo', help: '启用 take_photo 时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintTakePhotoEn: { label: '工具路由 · take_photo（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · take_photo」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    toolHintReadingCompanion: { label: '工具路由 · 浏览器伴读', help: '启用浏览器伴读工具（page_read / page_highlight / page_tour）时工具路由里的那一句。留空 = 不出这一句（工具本身照常下发）。变更下次会话生效。', tier: 'advanced' },
    toolHintReadingCompanionEn: { label: '工具路由 · 浏览器伴读（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · 浏览器伴读」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    dynamicToolsHint: { label: '工具路由 · 扩展工具', help: '热注册 / 从任务模型搬到前台的扩展工具（不在逐工具清单里的）那一句，{tools} 换成这些工具名。留空 = 不出这一句（工具照常下发）。变更下次会话生效。', tier: 'advanced' },
    dynamicToolsHintEn: { label: '工具路由 · 扩展工具（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「工具路由 · 扩展工具」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    delegationProtocol: { label: '委派协议', help: '启用 delegate_task 时拼在工具路由之后：唯一委派入口、查进度也走带 message 的委派、等待期间正常听说、收到【忽略】静默。checkpoint 敏感面，改前请与训练侧对齐。前台上下文压缩红线以它的长度为下限、截断时不截它。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    delegationProtocolEn: { label: '委派协议（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「委派协议」，用英文写，拼装位置与条件同中文那一项。其中【忽略】、“后台任务已取消。”是 CPM-o Desktop 真实发给模型的中文标记，别翻译。变更下次会话生效。', tier: 'advanced' },
    styleGuide: { label: '语气风格', help: '日常档位拼在委派协议之后的【语气风格】段（回答用户的语气与表达方式）。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    styleGuideEn: { label: '语气风格（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「语气风格」，用英文写，拼装位置与条件同中文那一项。0.2.62 起有英文默认值（按中文现行口径翻译，训练侧仍没有英文原文）。变更下次会话生效。', tier: 'advanced' },
    cardGuide: { label: '结构化卡片', help: '启用 show_card 时拼在语气风格之后：短结果直接口播、适合结构化展示的才出卡片。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    cardGuideEn: { label: '结构化卡片（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「结构化卡片」，用英文写，拼装位置与条件同中文那一项。0.2.62 起有英文默认值（按中文现行口径翻译，训练侧仍没有英文原文）。变更下次会话生效。', tier: 'advanced' },
    progressContract: { label: '进度纪律', help: '启用 delegate_task 时拼在结构化卡片之后：什么时候不主动查进度、不插进度汇报，多任务只汇报回执所属的任务，最终结果到了就停查。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    progressContractEn: { label: '进度纪律（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「进度纪律」，用英文写，拼装位置与条件同中文那一项。英文默认留空（训练侧还没有英文版）。变更下次会话生效。', tier: 'advanced' },
    multiTaskContract: { label: '多任务委派纪律', help: '启用 delegate_task 时拼在最后：新需求直接并行发起，补充 / 改口 / 换题 / 取消交给对应任务并点明是哪一件，各任务回执互不混淆。留空 = 不拼。变更下次会话生效。', tier: 'advanced' },
    multiTaskContractEn: { label: '多任务委派纪律（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「多任务委派纪律」，用英文写，拼装位置与条件同中文那一项。英文默认留空（训练侧还没有英文版）。变更下次会话生效。', tier: 'advanced' },
    targetNamingContractEnabled: {
      label: '点名保留纪律',
      help:
        '委派时追加一句：用户点名由哪个 coding agent 做、在哪个项目 / 工作区里做时，把名字原样写进 delegate_task 的 message。' +
        '没训练过的句子（checkpoint 敏感面，architecture.md §14.10），默认关；真机 A/B 确认不影响委派与口播后再开。' +
        '关着也不影响点名识别：coding 前台同时用用户原话（语音转写 / 键入）认 agent 与工作区。变更下次会话生效。',
      tier: 'advanced',
    },
    targetNamingContract: { label: '点名保留纪律文案', help: '「点名保留纪律」打开时，中文会话委派组最后拼的这一句。变更下次会话生效。', tier: 'advanced' },
    targetNamingContractEn: { label: '点名保留纪律文案（English）', help: '英文会话（提示词语种 base=en）用的同一句，用英文写。变更下次会话生效。', tier: 'advanced' },
    localShowCardHint: { label: '评测档位 · show_card 路由句', help: '屏蔽后台的评测档位（frontend-only / duplex-only）里 show_card 那句工具路由（只讲自产卡片，不提后台内容卡片）。留空 = 不出这一句。变更下次会话生效。', tier: 'advanced' },
    localShowCardHintEn: { label: '评测档位 · show_card 路由句（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「评测档位 · show_card 路由句」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    frontendOnlyTaskPrompt: { label: '评测档位 · frontend-only 任务提示词', help: 'frontend-only 档位（没有后台协作者，只留纯本地工具）的默认任务提示词；interaction.profiles 里给档位自己写了 taskPrompt 的以档位为准。变更下次会话生效。', tier: 'advanced' },
    frontendOnlyTaskPromptEn: { label: '评测档位 · frontend-only 任务提示词（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「评测档位 · frontend-only 任务提示词」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    duplexOnlyTaskPrompt: { label: '评测档位 · duplex-only 任务提示词', help: 'duplex-only 档位（纯双工、没有任何工具）的默认任务提示词；interaction.profiles 里给档位自己写了 taskPrompt 的以档位为准。变更下次会话生效。', tier: 'advanced' },
    duplexOnlyTaskPromptEn: { label: '评测档位 · duplex-only 任务提示词（English）', help: '英文会话（提示词语种 base=en，含沿用英文固定段的自定义语种）用的「评测档位 · duplex-only 任务提示词」，用英文写，拼装位置与条件同中文那一项。变更下次会话生效。', tier: 'advanced' },
    sessionContextTokenLimit: {
      label: '模型会话切换阈值（tokens）',
      help: '优先使用模型 metrics.kv_cache_length（或 context_tokens），缺失时使用本地上下文估算。达到阈值后等待用户连续静音且工具与口播收束，再将记忆写入新 session.init。前台记忆停用、未配置或后台压缩正在失败重试时不切（留在当前连接，记忆恢复后再切）。0 关闭。',
      tier: 'common',
    },
    sessionMemoryRatio: {
      label: '切换记忆占上下文阈值比例',
      help: '记忆预算 = floor(切换 token 阈值 × 此比例)，默认 10%（64k 对应 6.4k）。暂以 UTF-8 字节数保守估算；仅将事件的标题、状态、时间和摘要按更新时间从新到旧加入，下一条超限就停止，不注入原文或工具结果。',
      tier: 'advanced',
    },
    sessionMemoryMaxChars: {
      label: '切换记忆最大字符数',
      help: '事件渲染文本的附加字符上限，与 sessionMemoryRatio 预算同时生效；下一条事件超限就停止。',
      tier: 'advanced',
    },
    sessionSwitchSilenceMs: {
      label: '会话切换前用户静音时长（ms）',
      help: '检测到用户语音后，必须收到连续静音达到此时长才切换，默认 2000ms。短暂停顿或音频断流不算说完；旧连接关闭前再次开口会推迟切换。',
      tier: 'advanced',
    },
    sessionSwitchTimeoutMs: {
      label: '会话切换超时（ms）',
      help: '暂停接收输入后等待旧输入、转写、剩余文本压缩和新连接初始化重试的总时限，默认 600000ms（10 分钟）。压缩或初始化请求失败保持阻塞并退避重试，总超时后才报错；用户可随时结束。',
      tier: 'advanced',
    },
    contextMaxChars: {
      label: '前台上下文压缩红线',
      help:
        'MiniCPM-o 5.5 记忆超限的基础压缩策略（需求 4）：task 段（任务提示词 + 委派/搜索契约）超过此字符数即截断，' +
        '固定委派协议优先保留，预算有效下限为该协议长度。按中文字符计：提示词语种 base=en 的会话（English 与沿用英文固定段的自定义语种）' +
        '按 3 倍字符数计（英文每 token 的字符数约为中文的 3 倍）。变更下次会话生效。',
      tier: 'advanced',
    },
    backfillSpeakDirective: {
      label: '回填口播指令',
      help:
        '委派结论回填 MiniCPM-o 5.5 时包在结论前面的转述指令（`{result}` 占位）。线上部署 A/B 实测：' +
        '带实际答案的结论无论有无指令都念；纯反问/报错/"需要更多信息"无论怎么包（指令/陈述句/JSON/归因）都沉默——' +
        '开口与否由回填内容是否"有答案"决定，指令只是保险不是解药，根治靠任务模型 systemPrompt（假设默认值出结论 / ask_user 提问）。' +
        '留空=原样回填（【忽略】ACK / 取消文案 / 非委派工具回填永不包装）。变更立即生效。',
      tier: 'common',
    },
    speakNudgeTimeoutMs: {
      label: '回填后开口超时（ms）',
      help:
        '回填后超过这么久 MiniCPM-o 5.5 仍未开口 → 下一拍带 force_listen 戳一次。注意 force_listen 语义是"强制本拍 listen"（打断用），' +
        '线上部署 A/B 证实它不能让沉默的模型开口——默认关闭（0）；留作协议/部署支持 standalone 唤醒时的挂点。',
      tier: 'advanced',
    },
    speakNudgeMaxAttempts: {
      label: '开口兜底最多戳几次',
      help: '每次超时戳一拍，戳满仍不开口就放弃（避免无限扰动时钟）；0=关闭。',
      tier: 'advanced',
    },
    playbackPrerollEnabled: {
      label: '播放前先缓冲（防卡顿）',
      help:
        '开（默认）：AI 每次开口说话前，先缓冲一小段（时长见「开口缓冲时长」）再开始播放，换来说话连贯、不一卡一卡。' +
        '关：收到声音就立刻播放，开口最快，但网络或模型稍慢一点就会断断续续、一卡一卡。' +
        '改动从下一次开始会话起生效（正在进行的会话不变）。',
      tier: 'common',
    },
    playbackPrerollMs: {
      label: '开口缓冲时长（ms）',
      help:
        `AI 每次开口说话前先缓冲这么久再播放：越长越不容易卡顿断续，但每次开口越晚；越短开口越快，但更容易一卡一卡。` +
        `推荐 ${DEFAULT_PLAYBACK_PREROLL_MS}ms（默认），可设 ${PLAYBACK_PREROLL_MIN_MS}–${PLAYBACK_PREROLL_MAX_MS}ms。` +
        '只在「播放前先缓冲」打开时生效；改动从下一次开始会话起生效（正在进行的会话不变）。',
      tier: 'common',
    },
    amapJsApiKey: {
      label: '高德地图 JS API Key',
      help: '地图卡片的高德底图客户端 Key；需同时配置安全代理地址或安全密钥，否则自动使用 OSM。',
      tier: 'advanced',
    },
    amapJsSecurityCode: {
      label: '高德地图安全密钥',
      help: '仅用于客户端 JS API；正式环境优先使用安全代理地址。留空时可由安全代理提供保护。',
      tier: 'advanced',
    },
    amapJsServiceHost: {
      label: '高德地图安全代理',
      help:
        '高德 JS API 安全代理地址；配置后优先于安全密钥。' +
        '这里若填的是自建网关的高德服务地址（路径以 /services/amap 结尾），它同时用作 map_search 的 REST 请求地址（走 Bearer 鉴权）。',
      tier: 'advanced',
    },
    amapWebApiKey: {
      label: '高德 Web 服务 API Key',
      help:
        '服务端 REST API 用的 Key（与上面的 JS API Key 是两把不同的 Key，在高德控制台按「Web 服务」类型申请）；' +
        '上面的安全代理填成 …/services/amap 形态的自建网关地址时，这把 Key 改用 Bearer 发给该网关；没配网关就直连高德官方 REST（?key=）。' +
        'map_search（前台工具与后台任务工具）靠它查地点 / 坐标和两地路线。留空时 map_search 只回「未配置」提示。明文存本地 SQLite（单机库）。',
      tier: 'advanced',
      secret: true,
    },
    frontendTextMaxChars: {
      label: '前台文字截断长度',
      help:
        '用户输入文字进入 Fork 前保留全文，但只把前 N 个字符送给 MiniCPM-o 5.5（默认 200）。' +
        'MiniCPM-o 5.5 调用 delegate_task 后，后台可从同一会话的 Fork 上下文取得完整原文。变更下次输入生效。',
      tier: 'common',
    },
    cancelOnAbort: {
      label: '前台放弃即停止后台任务',
      help:
        '语音模型可能在调用发出后放弃它（response.tool_call.abort）：被放弃的调用此后绝不回填。默认关——' +
        '后台任务照常跑完，结果只进界面并提示「前台已不再等待此结果」（用户可能仍想要结果，取消必须来自明确意图）。' +
        '打开后：某任务的全部委派调用都被放弃时立即停止该任务（停止原因记「前台已放弃」）。变更立即生效。',
      tier: 'advanced',
    },
    voicePromptMode: {
      label: '后台提问口播',
      help:
        '后台用 ask_user 提问时要不要念给用户。auto（默认）：语音模型支持文本通道（standalone）时直接念；' +
        '不支持（旧方言部署；semantic-v5 关了工具调用的会话）时，该任务有 2 条以上未闭合的前台调用才借较早的一条回填一句澄清话' +
        '（最新一条留给最终结论），否则只弹卡——用户在卡片上选或直接说出答案都行，追问进度时也会听到问题。' +
        'backfill（实验档，真机 A/B 用）：只有 1 条调用也用它回填澄清句，最终结论改由用户回答那次调用承接' +
        '（用户只在卡片上答时结论不再口播）。off：只弹卡。授权卡一律只弹卡（授权只认点选）。' +
        'auto 档直接念需要 o5-adapter.standaloneEnabled 打开（总开关关着时与「不支持」同处理）。变更立即生效。',
      tier: 'advanced',
    },
    backendInjectionTiming: {
      label: '后台消息注入时机',
      help:
        'immediate（默认）：后台 standalone 和 tool_result 立即注入 MiniCPM-o 5.5；after_spoken：MiniCPM-o 5.5 正在口播时先排队，' +
        '等 spoken.end（turn_eos，或用户插话产生的 listen）后按顺序注入。用户输入与 UI 卡片不等待。变更下次会话生效。',
      tier: 'advanced',
    },
    proactiveProgress: {
      label: '主动进度口播',
      help:
        'standalone（默认）：后台任务跑得久时，按时间节奏经文本通道（input.standalone）给语音模型一句有信息量的阶段进度——' +
        '正在做什么（如「在搜「上半年汽车销量」」）、刚拿到什么（如「刚看完「…」」、后台这一步说了什么）、做了几步、已用多久，不念轮次与英文工具名。' +
        '任务开跑「主动进度首报时间」（默认 20 秒）后还没收尾才报第一句；之后距前台上次听到它的进度（上一句主动进度 / 查进度回答 / 补报）' +
        '满「主动进度间隔」（默认 40 秒，每报一次 ×1.5，最长 3 倍）且内容有变化才再报，内容一直没变但沉默满两个间隔会照报一句带用时的。' +
        '用户正在说话或刚说完、模型正在说、前台刚收到结论或通知、任务在收尾或在等你回答 / 授权时都不报，会话内两句至少隔 15 秒；任务完成 / 取消即停，用户打断顺延一个间隔。' +
        '只有语音模型支持文本通道时才真正发：需 o5-adapter.standaloneEnabled 打开；semantic-v5（工具调用开着的会话）经 input.standalone_event 发，' +
        '实测模型会把进度念出来；GPT-Live 只进上下文、不念。旧方言部署不支持（发了会被掐会话），不会发，只在任务过程里记一行' +
        '「当前语音通道不支持主动播报」。off：关闭。变更下次会话生效。',
      tier: 'advanced',
    },
    proactiveProgressFirstMs: {
      label: '主动进度首报时间（ms）',
      help:
        '任务开跑多久还没收尾就主动报第一句进度（默认 20000 = 20 秒）；这段时间里用户问过进度的，从那次回答起再等一个「主动进度间隔」。' +
        '0 = 第一步就报。只在「主动进度口播」为 standalone 时生效。变更下次会话生效。',
      tier: 'advanced',
    },
    proactiveProgressIntervalMs: {
      label: '主动进度间隔（ms）',
      help:
        '同一任务两句主动进度之间至少隔多久（默认 40000 = 40 秒，最小 10000），从前台上次听到它的进度（上一句主动进度 / 查进度回答 / 补报）起算；' +
        '每报一次间隔 ×1.5，最长 3 倍——任务越长报得越疏。内容没变化时不报，沉默满两个间隔会照报一句带用时的。' +
        '会话内两句主动进度（不论哪个任务）至少隔 15 秒。只在「主动进度口播」为 standalone 时生效。变更下次会话生效。',
      tier: 'advanced',
    },
    noticeOnOrphanTaskDone: {
      label: '后台任务无管道收尾通知',
      help:
        '后台任务做完 / 失败时，若它的前台调用已不在（会话已切换到新连接、模型放弃了调用、或任务根本不是本会话委派的：定时任务、规则闸、' +
        '上一会话「让后台做完」的任务在本会话里做完），经文本通道给语音模型一句 ≤60 字的通知（任务题目 + 结论），同一任务只通知一次；' +
        '模型正在说时排队、说完再发。有前台调用的任务仍走正常回填，不受影响。需 o5-adapter.standaloneEnabled 打开且协议支持，否则一律不发。默认开。变更立即生效。',
      tier: 'advanced',
    },
    noticeOnRuleHit: {
      label: '规则闸 speak 通知',
      help:
        '规则闸命中 speak 动作（唤醒词 / 人脸 / 定时 / 事件规则的「说一句」）时，把规则文本经文本通道通知语音模型念出；同一规则 60 秒内只发一次。' +
        '需 o5-adapter.standaloneEnabled 打开且协议支持（旧方言 部署下 speak 规则只记日志）。默认开。变更立即生效。',
      tier: 'advanced',
    },
    noticeOnSessionStartRecap: {
      label: '开场后台回顾通知',
      help:
        '新会话开始、语音模型就绪后，若上一会话「让后台做完」的任务已经做完但还没向用户汇报过，经文本通道给语音模型一句' +
        '「上次让后台做的 N 件事已完成：<首个题目>」（≤60 字）。界面上的提醒照旧保留。需 o5-adapter.standaloneEnabled 打开且协议支持。默认开。变更下次会话生效。',
      tier: 'advanced',
    },
    noticeOnUnqueriedProgress: {
      label: '问进度没查时补报',
      help:
        '用户语音问进度（「进度怎么样了」「好了没」）且本会话有在办的后台任务、或最近一个任务两分钟内刚结束时，若前台模型 4 秒内没去查' +
        '（没调 delegate_task），系统把后台的真实进度经文本通道递给语音模型一句（≤60 字）让它念出来，免得它说「还在处理中，具体进度看不到」' +
        '或对已办完的事说「还在处理」。只在语音通道支持独立通知时生效（需 o5-adapter.standaloneEnabled 打开且协议支持；旧方言 不支持）；' +
        '不论开关与协议，每次都在该任务的过程里留一行记录。键入文字不触发。默认开。变更立即生效。',
      tier: 'advanced',
    },
    noticeOnUncalculatedArithmetic: {
      label: '算式没调计算器时补报',
      help:
        '用户语音问一道算式（整句就是两个数的加减乘除，如「帮我算一下 3125 乘以 2512 是多少」，中文数字也认）而前台模型 4 秒内没调 calculate' +
        '（也没委派；或调了但算的不是这两个数，比如把 2512 听成 512）时，系统用同一个计算器算一遍，等它说完再看：说出口的数里有正确结果就不打扰；说错了或没给结果，就经文本通道递一句' +
        '「【计算结果】3125×2512=7850000」让它更正 / 补上（它说的 / 算的不是转写里那两个数时，说不准是谁听错了，改为请它向用户核对）。只在语音通道支持独立通知时生效（需 o5-adapter.standaloneEnabled 打开且协议支持；' +
        '旧方言 不支持），calculate 不在前台工具面时不触发。不论开关与协议，每次都在 wire 台账留一条记录（bridge.calc_question）；' +
        '前台说「算出来了」却没调过工具也会留一条（bridge.calc_claim_unbacked）。键入文字不触发。默认开。变更立即生效。',
      tier: 'advanced',
    },
    contentBlockAutoShow: {
      label: '内容卡片随结论自动展示',
      help:
        '开（默认）：后台任务登记过的内容卡片（publish_content_block 的细节 / 表格 / 长文，或服务端兜底登记的大段输出）在任务收尾时' +
        '直接展示到屏幕上（最新 6 块以内），结论里的「详细内容在屏幕上」才是真的，前台只需一句话转述。' +
        '关：只把卡片元信息随结论回填给语音模型，由它决定要不要再调 show_card 调出——线上语音模型几乎从不这么做，' +
        '而且那条路还受「大段内容卡片开关（show_card 承接）」控制，关掉等于基本不展示。变更对下一个收尾的任务生效。',
      tier: 'common',
    },
    profiles: {
      label: '评测 / 运行档位',
      help:
        '数组，每项 {name, mode, frontendTools?, taskPrompt?, description?}。mode：full=全量 Agent（前台 + 后台委派 + 标准前台工具面）；' +
        'frontend-only=只靠前台模型——工具面只留纯本地工具（calculate / get_current_time / show_card 自产卡片），提示词不拼委派契约与进度纪律，' +
        '后台委派在该回路硬拒（不在工具面的调用回填 {"status":"unavailable","reason":"backend_disabled"} 并记 foreground_tool_rejected）；' +
        'duplex-only=纯双工（强制 fc=false，无工具面）。frontendTools：从任务模型工具表（内建 / MCP / 热注册）选配给前台直调的工具名，' +
        '前台调用时直接执行、不经后台模型，任何 mode 下都生效（找不到的名字记一次 warn 并跳过）；逐工具开关仍取交集。' +
        'taskPrompt：顶替该档位的语音模型任务提示词模板（请求方自带的优先）。内置三个同名默认档位（full / frontend-only / duplex-only）' +
        '可被同名条目覆盖但删不掉；档位由请求方选择（eval-bridge `--profile`），浏览器日常会话恒为 full。变更对之后创建的回路生效。',
      tier: 'advanced',
    },
    delegationContract: {
      label: '委派行为契约',
      help:
        '启用 delegate_task 时接在运行时上下文之后的委派纪律（垫场换说法 / 结果回来前不报数字 / 不连发 / 收到【忽略】静默 / 查进度发查询 message）。' +
        '线上 MiniCPM-o 5.5 部署的工具描述会被裁到约 80 token，行为约束只能放这里。留空仅省略这一段，委派协议是单独一段（interaction.delegationProtocol）。变更下次会话生效。',
      tier: 'advanced',
    },
  },
});

/**
 * 单条回路的会话级选项（Center.createDuplex 入参；浏览器连接不带，eval-bridge 带）。
 * taskPrompt：本回路的语音模型任务提示词模板，顶替 interaction.taskPrompt（不落配置中心、不影响其他会话 / 预览），
 * 仍走同一条模板变量渲染、纪律拼接与 contextMaxChars 截断链。
 */
export interface DuplexOptions {
  taskPrompt?: string;
  /**
   * 评测 / 运行档位名（eval-profiles.ts）：缺省 `full`。由请求方选择（eval-bridge `--profile`、评测前门路径前缀），
   * 回路按档位决定 Agent 模式（全量 / 只前台 / 纯双工）与前台工具面；未知档位名在 createDuplex 处报错，不静默回落。
   */
  profile?: string;
}

/** 插件级注入项（仅进程内对象，测试用）；页面可配内容一律走配置中心。 */
export interface InteractionBridgeConfig {
  /** 后端连接函数（测试注入以跳过真实 WS 连接；缺省 adapter.connect()）。 */
  connect?: (adapter: O5Adapter) => Promise<void>;
  /** 冷启动追帧的保底等待（ms，测试注入用；缺省 CATCH_UP_READY_TIMEOUT_MS）。 */
  catchUpReadyTimeoutMs?: number;
}

// ─── CoreDuplex（每个浏览器连接一个实例） ─────────────────────

/**
 * delegate_task 参数解析（单工具双形态）：
 * - 发起/追加：{message}（兼容旧的 request 别名）；
 * - 查进度：不带 message——{task_id?, after?}；task_id 省略、留空（前台不知道任务号）或干脆是 {} / 空参数
 *   都算查询（query=true），按本会话在办任务回答，不报参数错误。
 * JSON 解析失败时整串当 message（前台只会发 JSON；兜底不吞用户内容）。
 */
export function parseDelegateArgs(argsRaw: string): { message: string; taskId?: string; after?: number; query?: boolean; agent?: string } {
  try {
    const parsed: unknown = JSON.parse(argsRaw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { message: '' };
    const args = parsed as Record<string, unknown>;
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    const legacy = typeof args.request === 'string' ? args.request.trim() : '';
    const taskId = typeof args.task_id === 'string' && args.task_id.trim() !== '' ? args.task_id.trim() : undefined;
    const after = typeof args.after === 'number' && Number.isFinite(args.after) ? args.after : undefined;
    const query = message === '' && legacy === '';
    // coding 前台实验参数（delegateAgentParam 开着才声明）：点名的 agent 档位名；只有 coding agent 执行器读
    const agent = typeof args.agent === 'string' && args.agent.trim() !== '' ? args.agent.trim() : undefined;
    return {
      message: message || legacy,
      ...(agent !== undefined && !query ? { agent } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(query ? { query } : {}),
    };
  } catch {
    const raw = argsRaw.trim();
    // 空参数（模型只发了函数名）：同 {}，按查进度处理
    return raw === '' ? { message: '', query: true } : { message: raw };
  }
}

/** 一次带 message 的 delegate_task（委派路由器的执行单元）。 */
interface DelegationJob {
  toolCallId: string;
  name: string;
  /** tool_call 检出时刻（tool_call_ms 配对计时起点）。 */
  startedAt: number;
  /** 交给后台的请求（Fork 缓存里截断前的完整原文优先）。 */
  request: string;
  /** Fork 文字上下文（≤4000 字）。 */
  context?: LlmMessage[];
  /** delegate_task 的 agent 参数（coding 前台实验开关）；只在新建任务时生效，追加进活任务时忽略。 */
  agent?: string;
}

/** 一次路由执行的落点（留痕用）。 */
interface RouteOutcome {
  taskId?: string;
  note?: string;
  /** query 专用：回出去的进度句（路由留痕与它合成一行「前台查进度（路由判定）：…」）。 */
  spoken?: string;
  /** 实际处置（对话流的委派动作标记；与判定可能不同，见 delegation-actions.ts）。缺省按判定的路由算。 */
  effect?: RouteEffect;
}

/** input_id（unit_%03d）→ unit_index。 */
function unitIndexOf(inputId: string): number {
  const parsed = Number(inputId.slice(INPUT_ID_PREFIX.length));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 上行音频块的随行元数据（decouple 降噪异步链：捕获当期 force_listen / 视频帧 / seq）。 */
interface ForegroundAudioMeta {
  forceListen?: boolean;
  videoFrames?: string[];
  framingSeq?: number;
}

class CoreInteractionDuplex implements InteractionDuplex {
  private listener: ((message: InteractionServerMessage) => void) | undefined;
  private sessionId: string | undefined;
  /** 本连接承载的 core 会话 id（session.start 建行前为 undefined；Center 判「进行中」用）。 */
  get coreSessionId(): string | undefined {
    return this.sessionId;
  }
  private startedAt: number | undefined;
  private active = false;
  private muted = false;
  /** 后端链路是否可用（连接失败/中途关闭后降级：会话保留，仅报错误状态）。 */
  private backendUp = false;
  /**
   * 语音模型侧已宣告会话结束（session.closed / 网关 error 帧 / 门控超时）：同一会话只报这一次——随后的 WS close
   * 不再叠报「连接已断开」；关闭帧随握手同包、先于握手续体到达时，续体也不再把会话置回 active。
   */
  private backendClosed = false;
  /**
   * 语音模型侧准备阶段（随 session.state 下发，active 语义不变）：WS 连上 = preparing，网关排队帧 = queued（带排队进度），
   * queue_done = preparing，session.created（或首个模型下行事件）= ready。握手续体之前到达的阶段只记不发。
   */
  private backendPhase: SessionBackendPhase | undefined;
  /**
   * 冷启动追帧（只改「什么时候对外宣布就绪」，不改发给模型的帧、不改 ACK 流控）：会话开头那次 backendPhase 变 ready 时
   * ACK 冷启动缓冲里还压着 ≥ CATCH_UP_GATE_MIN_UNITS 拍 → 记下；session.state 先照报 preparing + catchUp 进度，
   * 积压 ≤ CATCH_UP_READY_MAX_UNITS 才报 ready；保底到点照报 ready 并带 lagging，追上后清掉。内部 backendPhase 照旧是 ready
   * （通知器 / 文本通道 / 切换判据不受影响）。
   */
  private catchUp: {
    startedAt: number;
    startUnits: number;
    /** 最近一次读到的积压（原始值：1 秒来一拍、约 0.3 秒走一拍，会 ±1 抖）。 */
    units: number;
    deadline: number;
    lagging: boolean;
    timer: ReturnType<typeof setInterval>;
    /** 追帧以来见到的 ACK 条数与首条时刻（按 ACK 时刻估服务端每秒处理几拍，比按定时器边界数积压稳）。 */
    acks: number;
    firstAckAt?: number;
    /** 对外显示的进度：只在 1 秒定时器里更新（平滑后），其余 emitState 一律原样带这份。 */
    shown: CatchUpView;
    /** 原始估计连续几拍高于显示值（≥ CATCH_UP_RISE_TICKS 才允许回升，每拍 +1）。 */
    unitsRise: number;
    etaRise: number;
  } | undefined;
  /** 网关排队进度（只在 backendPhase=queued 时有内容；某条进度没带的项沿用上一条——queue_update 不带 ticket_id）。 */
  private queueProgress: WireQueueProgress = {};
  private stopping = false;
  private rotationRequested = false;
  /** 自动切换被前台记忆挡住的原因（foregroundMemoryHold；同一原因只记一条 wire 备注）。 */
  private switchHeldReason: string | undefined;
  private warmup: { controller: AbortController; prepared?: PreparedSession; ready: boolean;
    init?: Parameters<PreparedSession['initialize']>[0];
    cursor?: MemoryCursor; resultWatermark: number; signature: string } | undefined;
  private warmupRetryAt = 0;
  private frontendToolsVersion = 0;
  private readonly handoffResults = new HandoffResults();
  private readonly pendingToolArgs = new Set<string>();
  private handoff: AbortController | undefined;
  private handoffMayDefer = false;
  private handoffFailure: Error | undefined;
  private handoffAttempt: AbortController | undefined;
  private readonly userSpeech = new UserSpeechGate();
  private handoffReady: (() => void) | undefined;
  private get modelGeneration(): number { return this.rotation.generation; }
  private freshContextCheck = false;
  private unitOffset = 0;
  private lastLogicalUnit = 0;

  /** 本会话实际生效的媒体模式（session.start 意图优先，回落配置；随 session.state 下发）。 */
  private mediaMode: 'audio' | 'video' | undefined;
  /** 本会话工具调用开关（session.start.fc；缺省开）。 */
  private fcEnabled = true;
  /** 本会话记忆空间（session.start.memoryNamespace；缺省走 memory.namespace 配置）。 */
  private memoryNamespace: string | undefined;
  /** 完整文字是否通过 Fork 提供给后台；开始页会话选项，默认开启。 */
  private shareFullTextWithBackground = true;
  /**
   * 发起会话的界面（session.start.surface）。'coding' = coding 前台：委派经 runtimeContext 带上它，coding agent 只接这类会话的任务；
   * 低中风险授权可口头批准。缺省 = 原管理界面：委派走任务模型、授权只认点选（与改造前逐字一致）。
   */
  private surface: SessionSurface | undefined;
  /**
   * 接着上次通话（session.start.continueCall）：前几通电话里 O5 的完整原文（call-history.ts）。
   * 本场每一代连接的任务段都带上（首代 + 之后每次会话切换），排在本场记忆之前；不接续时为空串。
   */
  private inheritedHistory = '';
  private timezone = 'UTC';
  private locale = 'zh-CN';
  private utcOffsetMinutes = 0;
  private sessionStartedAt = new Date(0).toISOString();
  /** session.init 实际下发的工具名快照；拒绝旧 checkpoint 或中途关停后绕过工具面的调用。 */
  private readonly enabledToolNames = new Set<string>();
  /**
   * 本回路的评测 / 运行档位（构造时解析一次、固定本回路；配置热更新只影响之后创建的回路）。
   * 只读暴露给 eval-bridge 等调用方（getDuplexProfile）。
   */
  readonly profile: EvalProfile;
  /** init 实际下发的 frontendTools 直调名字（命中即 brain.executeTool(surface=frontend)，不经后台 LLM）。 */
  private readonly directToolNames = new Set<string>();
  /** 文本通道可用（协议支持 input.standalone）。 */
  private textChannel = false;
  /** 本场会话的音色（semantic-v5 会话才有；会话开始时定下，核对结果随 session.state.voice 下发）。 */
  private voiceState: SessionVoiceState | undefined;
  /** 会话标题（自动起名后随 session.state 下发）。 */
  private title: string | undefined;
  /** lane 状态机（unit.tick 的真实 lane 来源）。 */
  private speaking = false;
  /** after_spoken 模式下暂缓发送的后台消息，保持全局 FIFO。 */
  private readonly deferredBackendInputs: DeferredBackendInput[] = [];
  private pendingToolCallTick = false;
  private markInterrupt = false;
  private forceListenPending = false;
  /** 回填后开口兜底：等待首个 spoken.delta 的计时器（回填时起，开口/打断/会话结束清）。 */
  private speakNudgeTimer: NodeJS.Timeout | undefined;
  private speakNudgeAttempts = 0;
  /** 上一次戳出的 force_listen 尚未被 unit 消费（消费后才起下一次计时，避免连续计时叠成一次）。 */
  private speakNudgeAwaitingUnit = false;
  private lastVideoFrame: string | undefined;
  /** lastVideoFrame 到达 core 的时刻与来源（video_frame_age_ms 指标：切点时这一帧已经旧了多久）。跨代保留，与 lastVideoFrame 同口径。 */
  private lastVideoFrameAt: number | undefined;
  private lastVideoFrameSource: string | undefined;
  /** 正在 pushAudio 的上行音频块 seq：onUnitFramed 随 unit.tick 回报「凑满本 unit 的那一块」（push 返回后清掉）。 */
  private framingAudioSeq: number | undefined;
  /** 手动音频注入队列：上行音频块到达时用注入片段替换麦克风内容（注入期间麦克风被占位丢弃，时钟照走）。 */
  private readonly audioInjector = new AudioInjector();
  /** 近端麦克风响度（门控功率 EMA）：手动注入音频「与麦克风语音响度对齐」的目标来源。 */
  private readonly micLoudness = new MicLoudnessTracker();
  /** 输入降噪流（按会话懒开；config 热更新或会话切换时由 worker 内部按配置重建状态）。 */
  private denoiseStream: DenoiseStreamHandle | undefined;
  /** 降噪异步链（严格保序：chunk N 的处理结果先于 N+1 进入 o5.pushAudio，绝不乱序/丢块）。 */
  private denoiseChain: Promise<void> = Promise.resolve();
  /** 会话代次：停止 / 重新开会话时 +1，作废在途的降噪结果。 */
  private denoiseGeneration = 0;
  /**
   * 本连接在跑的委派：taskId → settle（解除该任务的回填订阅；任务终态或会话收尾时调用）
   * + 首调用 toolCallId / startedAt。
   */
  private readonly runningDelegations = new Map<string, { settle: () => void; toolCallId: string; startedAt: number }>();
  /**
   * 会话结束时选了「让后台做完」且还有任务在跑：任务不取消，回填订阅留到任务终态（台账已把这些调用记为
   * session_gone，不再推 O5、不发浏览器帧），只把最终结论落进本会话的 tool_call_log；
   * 会话级清理推迟到最后一个任务收尾。
   */
  private keepingBackground = false;
  /** 「让后台做完」时仍挂在在跑任务上的前台调用：会话关闭后它们的最终结论只补记工具日志（各一次）。 */
  private readonly keptToolCalls = new Set<string>();
  /** 会话级清理（便签 / 本会话授权）已做过（幂等）。 */
  private sessionScopeReleased = false;
  /** 「让后台做完」期间盯任务状态（暂停也算不再干活）的退订函数。 */
  private keptStatusOff: (() => void) | undefined;
  /** 前台工具调用管道台账（每会话一本）：open → closed 恰好一次，迟到/重复/已放弃的回填一律丢弃。 */
  private readonly pipes = new PipeLedger();
  /** 助手口播回合序号（新 spoken turn 开始时 +1；随 audio.out / transcript.delta 下发）。 */
  private assistantTurn = 0;
  /** unit_index 随连接换代归零。仅最近一次正常结束、且还没开新回合的口播可以补异步尾音。 */
  private closedSpeech?: { generation: number; through: number; after: number; acceptTail: boolean };
  /** 用户打断后丢弃被打断回合的残留口播（音频/文字），直到该回合收束（listen/turn_eos）。 */
  private suppressResidual = false;
  /** 委派路由串行队列（同会话后到的话等前一句判定执行完再判）与在途计数。 */
  private routeChain: Promise<void> = Promise.resolve();
  private routePending = 0;
  /**
   * 在途 / 排队判定各自挂着的「本会话任务暂缓收尾」（brain.holdFinalize 的释放函数，幂等）：判定落地时释放；
   * 会话结束时一次放行——会话已关，判定结果到了也不再执行（routable），「让后台做完」的任务不必等判定超时才收尾。
   */
  private readonly routeHolds = new Set<() => void>();
  /** 进度口播节流：taskId（或 'session'）→ 上次说的内容键与时刻。 */
  private readonly lastProgressSpeech = new Map<string, { key: string; at: number }>();
  /** 路由判定时归到父任务名下的子任务提问（提问已关闭时不改投父任务 mailbox）。 */
  private readonly subtaskPrompts = new Set<string>();
  /** 已念过（或已决定不念）的后台提问，避免队首轮换时重复念。 */
  private readonly voicedPrompts = new Set<string>();
  /** 最近一次给用户念授权提醒的时刻（键 taskId:toolName）：同一任务同一工具短时间内反复要授权时不重复念——否则 O5 会连说一串一模一样的「请在屏幕上选择允许或拒绝」。 */
  private readonly recentAuthVoices = new Map<string, number>();
  /** 主动进度口播（仅 standalone 协议 + interaction.proactiveProgress=standalone 时创建）。 */
  private proactive: ProactiveProgress | undefined;
  /**
   * 前台通知器（后台无管道通知的唯一出口；每会话一个，总开关 o5-adapter.standaloneEnabled 关着 / 协议不支持时所有通知被它丢弃）。
   * 四条来源见 attachFrontendNotifier；noticedTasks 保证同一任务只通知一次。
   */
  private notifier: FrontendNotifier | undefined;
  /** 浏览器伴读的本会话状态（口播尾巴估算 / 导览位置 / 扩展重连纠正）；会话开始时建。 */
  private readingCompanion: ReadingCompanionForeground | undefined;
  private readonly noticedTasks = new Set<string>();
  /**
   * 会话开场引子（sessionOpenerEnabled）是否已对本交互会话处理过：保证一个物理用户会话生命周期内最多注入一次，
   * 且只在最初那次后端会话建立时——64k 轮换 / 预热交接产生的 session.created 不重发（走 handoffReady 分支，不触及开场逻辑）。
   */
  private openerFired = false;
  /** 桌宠「指令操作」（surface=cua，O5 freefall 路线）：live 会话句柄、中止控制器、视频帧泵与开口状态。 */
  private cuaLiveSession: CuaLiveSession | undefined;
  private cuaLiveAbort: AbortController | undefined;
  private cuaVideoTimer: NodeJS.Timeout | undefined;
  private cuaVideoInflight = false;
  private cuaUserSpeaking = false;
  // Pinned for the entire logical call, including transport rotation.
  private livePilotAudio = false;
  private readonly liveSpeech = new LivePilotSpeech();
  private readoutTurn = 0;
  /** 进度提问兜底的窗口（每会话一个；屏蔽后台的档位不挂）：用户语音问进度、前台 4 秒内没调 delegate_task → 留痕并补报。 */
  private progressQuestion: ProgressQuestionWatch | undefined;
  /** 算式提问兜底 + 计算声称留痕（calc-question.ts；每会话一个，屏蔽后台的档位不挂）。 */
  private calcQuestion: CalcQuestionWatch | undefined;
  /** 前台最近一次收到新信息的时刻（回填真推给了 O5（【忽略】不算）/ 通知器递出一句）：进度提问兜底据此不和刚送达的结论撞车。 */
  private lastFrontInformedAt = 0;
  /** 用户最近一次出声（上行电平高于阈值）的时刻：主动进度口播不插用户的话。 */
  private lastUserVoiceAt = 0;
  /**
   * delegation_speak_ms 配对计时（§12.5 委派全链路末段）：委派回填 done 时刻
   * 入 map（key=delegation id），小脑首个 spoken.delta 到达即整批结算清空——
   * 即"回填到开口"。模型不开口则标记随会话丢弃（不落半条脏数据）。
   */
  private readonly pendingSpeakMarks = new Map<string, number>();
  /** copy#2 大脑订阅者的轨道观察窗；媒体 payload 当前不送入文本模型。 */
  private readonly observedFrames: Array<{ track: string; ts: number }> = [];
  /** Fork text 轨的被动上下文缓存；只有 delegate_task 才会作为上下文交给后台。 */
  private readonly observedText: Array<{
    role: 'user' | 'assistant';
    text: string;
    frontendText: string;
    source: string;
    ts: number;
  }> = [];
  /** 已经归给某次委派的用户话的时间水位（之后的才算下一次委派的原话）。 */
  private utteranceCursor = 0;
  /** 每个后台任务已经归属/注入的 ASR 时间水位；追加旧任务时据此补齐迟到的 ASR。 */
  private readonly taskUtteranceCursors = new Map<string, number>();
  /** 委派时还没拿到用户这句话的转写：等它到达再交给 brain。 */
  private pendingUtterance: { taskId: string; until: number; timer: NodeJS.Timeout } | undefined;
  /** pending 的短等待结束后仍保留的最新任务归属；ASR 晚于 3 秒但任务仍活跃时继续注入。 */
  private lateUtteranceTask: string | undefined;
  private readonly locationRequests = new Map<
    string,
    { resolve: (result: ClientLocationResultMessage) => void; timer: NodeJS.Timeout }
  >();
  /** open_url 的待回执（同 locationRequests：只有持有窗口能回，会话结束时按 unavailable 收口）。 */
  private readonly openUrlRequests = new Map<
    string,
    { resolve: (result: ClientOpenUrlResultMessage) => void; timer: NodeJS.Timeout }
  >();
  /** take_photo 的待回执（同上：只有持有窗口能拍，会话结束时按 unavailable 收口）。 */
  private readonly photoRequests = new Map<
    string,
    { resolve: (result: ClientPhotoResultMessage) => void; timer: NodeJS.Timeout }
  >();
  private readonly cleanups: Array<() => void> = [];
  /**
   * 本代连接层上的回调退订（ws.onLifecycle / ws.onClose），与会话级 cleanups 分开：会话切换时先退订上一代的回调再关
   * 它的 ws（关旧连接不许报「语音模型断开」）；会话收尾时随 cleanups 整体退订。
   */
  private readonly transport = new TransportAttachment();
  /** 本代「语音模型就绪」闸门（session.created / 兜底的首个模型事件）：切换时等它，上限 ROTATION_READY_TIMEOUT_MS。 */
  private readyGate: BackendReadyGate | undefined;
  /** 会话切换状态：代次 / 切换中 / 全局 unit 号 / 用户活动时刻 / 服务端会话号（一个 core 会话串行承载多条 O5 连接）。 */
  private readonly rotation = new RotationTracker();
  /** 已向 session-rotation 插件挂出的 RotationHost（startSession 成功后 attach，stop 时 detach）。 */
  private rotationHost: RotationHost | undefined;

  constructor(
    private readonly center: InteractionBridgeCenter,
    private readonly duplexOptions: DuplexOptions = {},
  ) {
    // 档位在这里定死：createDuplex 已校验过名字，这里只是把解析结果固定到本回路（配置之后再改不影响在跑的会话）
    const profile = center.resolveProfile(duplexOptions.profile);
    if (profile === undefined) throw new Error(`未知的运行档位「${duplexOptions.profile ?? ''}」`);
    this.profile = profile;
  }

  /** 屏蔽后台的档位（frontend-only / duplex-only）：所有通向 brain LLM / 后台任务的路径在本回路一律不触发。 */
  private get backendOff(): boolean {
    return backendDisabled(this.profile);
  }

  // ── InteractionDuplex 接口 ──

  private get audioInputPaused(): boolean {
    return this.sessionId !== undefined && (!this.backendUp || this.backendPhase !== 'ready') &&
      this.center.context.o5.requiresCreatedForAudio;
  }

  handleClientMessage(message: InteractionClientMessage): void {
    // A local reply belongs to the blocked worker, not the voice transcript or foreground archive.
    if (message.type === 'cua.answer') {
      if (!this.stopping && this.sessionId !== undefined && this.surface === 'cua' && !this.handoff) {
        this.cuaLiveSession?.answer?.(message);
      }
      return;
    }
    // 本地冷启动时直接丢弃早到的音频，不入档、不进 ASR / 分帧器，也不占用 ACK 队列。
    if ((message.type === 'audio.chunk' || message.type === 'audio.inject') && this.audioInputPaused) {
      if (message.type === 'audio.inject') {
        this.emit({ type: 'audio.inject.state', status: 'error', id: message.id, error: '语音模型尚未就绪，请在连接完成后重新注入音频' });
      }
      return;
    }
    this.center.context.foregroundArchive?.record(this.sessionId, 'interaction', 'in', message, this.modelGeneration);
    if (this.stopping) return;
    // A client may still have frames in flight when it receives switching=true.
    // Only speech that cancels preparation can return to the still-open old session.
    if (this.handoff && !this.handoffMayDefer &&
        ['audio.chunk', 'video.frame', 'image.input', 'text.input'].includes(message.type)) return;
    // 手动音频注入：用注入片段替换本块麦克风内容（等长 128ms 块），音频时钟仍由浏览器上行驱动；
    // 仅在语音模型侧已就绪时消费，否则保持排队（避免注入片段在后端未就绪时被安静丢掉）。
    // 替换前先把原始麦克风字节留档（响度跟踪只看真实麦克风，注入内容不参与目标估计）。
    let micPcm16: Uint8Array | undefined;
    if (message.type === 'audio.chunk' && this.sessionId !== undefined) {
      try {
        micPcm16 = new Uint8Array(Buffer.from(message.pcm16, 'base64'));
      } catch {
        micPcm16 = undefined; // 旁路纪律：解码失败不拦消息流转
      }
    }
    if (message.type === 'audio.chunk' && this.sessionId !== undefined && this.backendUp && this.audioInjector.hasPending()) {
      const samples = Math.floor((micPcm16 ?? Buffer.from(message.pcm16, 'base64')).length / 2);
      if (samples > 0) {
        const injected = this.audioInjector.take(samples, Date.now());
        if (injected !== undefined) {
          for (const event of injected.events) this.emit(event);
          // injected 标记只在本进程内流转（不进 zod 校验 / 台账）：声纹锁对显式手动注入放行
          message = { ...message, pcm16: Buffer.from(injected.pcm16).toString('base64'), injected: true } as InteractionClientMessage;
        }
      }
    }
    if (message.type === 'audio.chunk' && this.sessionId !== undefined) {
      // 近端麦克风响度跟踪（注入归一化的对齐目标；只统计真实麦克风块，无声块在跟踪器内部门控）
      if (micPcm16 !== undefined && (message as { injected?: unknown }).injected !== true) {
        try {
          this.micLoudness.observePcm16(micPcm16);
        } catch {
          // 旁路纪律
        }
      }
      const pcm = Buffer.from(message.pcm16, 'base64');
      const voiced = this.userSpeech.observe(pcm, USER_VOICE_RMS_DB);
      if (voiced) {
        this.lastUserVoiceAt = Date.now();
        this.rotation.noteUserSpeech(this.lastUserVoiceAt);
      }
      if (this.livePilotAudio) {
        this.liveSpeech.observe(pcm, phase => {
          if (phase === 'resume') {
            if (!this.pendingToolArgs.size && !this.center.context.speakerLock?.gating) this.cuaLiveSession?.clauseBreak?.();
          } else this.observeCuaSpeech(phase === 'start');
        });
        const session = this.cuaLiveSession;
        if (session?.firstReminder && !session.busy && this.textChannel && this.backendUp && !this.backendClosed &&
            !this.handoff && !this.rotation.rotating && !this.speaking && !this.pendingToolArgs.size &&
            !this.center.context.speakerLock?.gating) {
          const hint = this.liveSpeech.firstReminder();
          if (hint) session.firstReminder(hint.audioMs, hint.paused);
        }
      } else if (this.surface === 'cua') this.observeCuaSpeech(voiced);
      // Speech arriving while the old session is still alive belongs to that session.
      if (this.handoffMayDefer && (voiced || !this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs))) {
        this.handoff?.abort(HANDOFF_DEFERRED_FOR_SPEECH);
      }
    }
    if (this.handoff && ['audio.chunk', 'video.frame', 'image.input', 'text.input'].includes(message.type)) {
      if (this.handoff.signal.reason !== HANDOFF_DEFERRED_FOR_SPEECH) return;
    }
    this.dispatchClientMessage(message);
  }

  private dispatchClientMessage(message: InteractionClientMessage): void {
    if (this.stopping) return; // 会话已收尾：断连前残留的上行帧一律丢弃
    switch (message.type) {
      case 'session.start':
        void this.startSession(message.options);
        break;
      case 'session.end':
        // 用户显式结束：按结束弹窗的选择收尾（随后浏览器断连触发的 stop() 幂等无副作用）
        this.stop({ keepBackground: message.keepBackground === true });
        break;
      case 'audio.chunk':
      case 'video.frame':
      case 'image.input': {
        // G2 旁路接缝：媒体帧副本喂感知（独立通道，先于会话判定——感知不依赖会话建立）
        this.feedPerception(message);
        // 五轨归一入口：复制分发经 forkHub（F1 一拆多），本桥自身不直接喂小脑
        if (this.sessionId === undefined) break;

        // 录音旁路：用户上行 PCM16 副本喂 VAD 分段（失败绝不反噬音频时钟）
        if (message.type === 'audio.chunk') {
          try {
            this.center.context.recording?.feedUserAudio(
              this.sessionId,
              new Uint8Array(Buffer.from(message.pcm16, 'base64')),
            );
          } catch {
            // 旁路纪律
          }
        }
        this.center.context.forkHub.publish({
          track: message.type === 'audio.chunk' ? 'audio' : message.type === 'video.frame' ? 'video' : 'image',
          payload: message,
          ts: Date.now(),
        });
        break;
      }
      case 'prompt.response':
        // 授权 / 提问回应（REST POST /prompts/:id/respond 同语义）
        this.center.context.userPrompt?.respond(message.promptId, message.response);
        break;
      case 'client.location.result': {
        const pending = this.locationRequests.get(message.requestId);
        if (pending === undefined) break;
        clearTimeout(pending.timer);
        this.locationRequests.delete(message.requestId);
        pending.resolve(message);
        break;
      }
      case 'client.open_url.result': {
        const pending = this.openUrlRequests.get(message.requestId);
        if (pending === undefined) break;
        clearTimeout(pending.timer);
        this.openUrlRequests.delete(message.requestId);
        pending.resolve(message);
        break;
      }
      case 'client.photo.result': {
        const pending = this.photoRequests.get(message.requestId);
        if (pending === undefined) break;
        clearTimeout(pending.timer);
        this.photoRequests.delete(message.requestId);
        pending.resolve(message);
        break;
      }
      case 'text.input':
        // 文字也走统一 Fork：小脑订阅者按协议注入，后台订阅者只缓存、不启动任务。
        if (this.sessionId === undefined) break;
        const frontendText = truncateCharacters(message.text, this.center.config.frontendTextMaxChars);
        this.center.context.forkHub.publish({
          track: 'text',
          payload: {
            role: 'user',
            fullText: this.shareFullTextWithBackground ? message.text : frontendText,
            source: 'typed',
          },
          ts: Date.now(),
        });
        this.emit({ type: 'transcript.delta', role: 'user', text: message.text, source: 'typed' });
        this.noteTitle(message.text, 'user');
        this.rotation.noteUserInput();
        break;
      case 'card.event':
        // 可交互卡片点选：浏览器 → 本桥 → brain（完全绕过 O5 worker——旧方言 真机不支持 input.standalone）。
        // 委托 brain 处理事件并产新卡；不回任何直接文案（点选的回应是后来下发的 card.update）。
        this.delegateCardEvent(message);
        break;
      case 'audio.inject': {
        if (this.sessionId === undefined || this.stopping) {
          this.emit({
            type: 'audio.inject.state',
            status: 'error',
            id: message.id,
            ...(message.name !== undefined ? { name: message.name } : {}),
            error: '会话尚未开始，无法注入音频',
          });
          break;
        }
        const pcm16 = new Uint8Array(Buffer.from(message.pcm16, 'base64'));
        const result = this.audioInjector.enqueue(
          {
            id: message.id,
            ...(message.name !== undefined ? { name: message.name } : {}),
            pcm16,
            sampleRate: message.sampleRate ?? 16_000,
          },
          this.resolveInjectionLoudness(),
        );
        for (const event of result.events) this.emit(event);
        break;
      }
      case 'audio.inject.stop': {
        for (const event of this.audioInjector.stop(message.id, Date.now())) this.emit(event);
        break;
      }
      case 'control':
        switch (message.action) {
          case 'mute':
            this.muted = true; // 静音≠停止：浏览器静音帧照发，本桥照推（红线 §14.1）
            this.emitState();
            break;
          case 'unmute':
            this.muted = false;
            this.emitState();
            break;
          case 'interrupt':
            this.interrupt();
            this.proactive?.hush(); // 用户打断：主动进度顺延一个间隔（不进打断函数本体）
            break;
          case 'media.video.on':
            // 纯音频会话中途启用视频：O5 视频槽在 init 定死，同一条连接改不了——经会话切换换一代 mode=video 的连接
            void this.requestMediaMode('video');
            break;
          case 'camera.on':
          case 'camera.off':
            break; // 视频轨以 video.frame 到达与否为准
        }
        break;
    }
  }

  onMessage(listener: (message: InteractionServerMessage) => void): void {
    this.listener = listener;
  }

  start(): void {
    // 上行节拍由浏览器驱动（每秒静音帧照发），unit.tick 按分帧出 unit 触发——无独立时钟
  }

  stop(options: InteractionStopOptions = {}): void {
    if (this.stopping) return;
    this.stopping = true;
    this.resetAudioPipeline();
    this.settlePendingUtterance();
    this.stopCuaLive();
    this.endCatchUp(false);
    this.cancelWarmup();
    this.handoff?.abort(new Error('会话已结束'));
    this.handoffReady = undefined;
    this.transport.detach();
    this.deferredBackendInputs.length = 0;
    // 正在等新一代连接就绪的切换（cutover）立即失败返回：会话都结束了，不再等
    this.readyGate?.fail(new Error('会话已结束'));
    // 「让后台做完」（session.end{keepBackground:true}）且还有任务在跑：任务不取消，继续跑完、正常落库。
    // 先记下这些任务名下仍开放的前台调用——下面的台账收尾照样把它们记为 session_gone（不再推 O5、不发浏览器帧），
    // 但工具日志先不收口，等任务终态时只补记最终结论（各一次，见 backfill）。
    const keep = options.keepBackground === true && this.runningDelegations.size > 0;
    if (keep) {
      this.keepingBackground = true;
      for (const [taskId, delegation] of this.runningDelegations) {
        const ids = [delegation.toolCallId, ...this.center.context.brain.pipesOf(taskId).map((pipe) => pipe.toolCallId)];
        for (const id of ids) if (this.pipes.isOpen(id)) this.keptToolCalls.add(id);
      }
      // 暂停的任务不再干活（可能永远不恢复）：任务状态一变就复核——都已终态或暂停时做会话级清理，不永远等下去
      this.keptStatusOff = this.center.context.brain.onTaskStatus(() => this.releaseKeptScopeIfIdle());
    }
    // 委派路由器：在途 / 排队的判定一律放行暂缓收尾（会话已关，判定落地后也不执行——routable 看 stopping）。
    // 「让后台做完」的任务据此立即收尾，不必等判定超时；停止的任务本来就不等（取消闸放行）
    for (const release of [...this.routeHolds]) release();
    this.routeHolds.clear();
    // cleanups 含 closePipesOnSessionEnd（开放的前台调用一律闭合为 session_gone、中断在途前台工具、工具日志收口成
    // 一条 cancelled 终态记录）与各订阅的退订；委派回填订阅不在其中，由下面按选项处置
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // 收尾失败不影响其余清理
      }
    }
    if (!keep) {
      // 默认（停止 / 直接断连）：本连接在跑的委派随会话停止——先解除回填订阅（会话已关，不写垂死连接），
      // 再走打断线停止状态机（cancelReason=session_end：中断推理与工具、杀子进程，宽限内落 cancelled）
      for (const [taskId, delegation] of [...this.runningDelegations]) {
        delegation.settle();
        this.center.context.brain.cancel(taskId, { reason: 'session_end' });
      }
    }
    if (this.backendUp) this.center.context.o5.ws.close();
    this.backendUp = false;
    this.active = false;
    this.clearSpeakNudge();
    // 回合 trace 收尾：未闭合回合冲掉（flushed）并注销会话——须先于 recording.endSession
    // （其 VAD 强制收段不应再开新回合）；turnTrace 全入口自吞异常（旁路纪律）
    if (this.sessionId !== undefined) this.center.context.turnTrace?.detachSession(this.sessionId);
    // 录音旁路：会话收尾（VAD 未收段强制收掉、助手 turn 收束）
    try {
      if (this.sessionId !== undefined) this.center.context.recording?.endSession(this.sessionId);
    } catch {
      // 旁路纪律
    }
    // 会话转写旁路：收束残段（助手最后一句 / 未闭合的思考）落库（插件内自吞异常）
    this.center.context.sessionTranscript?.endSession(this.sessionId);
    this.center.context.foregroundMemory?.endSession(this.sessionId);
    if (this.sessionId !== undefined) {
      this.center.context.o5.setSession(undefined);
      // 本场会话定下的参考音频随会话放掉（下一场按届时的配置重新定）
      this.center.context.o5.releaseSessionAudio?.();
      this.center.context.taskSession.setStatus(this.sessionId, 'closed');
    }
    // 「让后台做完」的任务还在按本会话的授权与便签干活：会话级清理推迟到它们都已终态或暂停
    if (!this.keepingBackground) this.releaseSessionScope();
    else this.releaseKeptScopeIfIdle();
    for (const [requestId, pending] of this.locationRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'client.location.result', requestId, status: 'unavailable', message: '会话已结束。' });
    }
    this.locationRequests.clear();
    for (const [requestId, pending] of this.openUrlRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'client.open_url.result', requestId, status: 'unavailable', message: '会话已结束。' });
    }
    this.openUrlRequests.clear();
    for (const [requestId, pending] of this.photoRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'client.photo.result', requestId, status: 'unavailable', message: 'session_ended' });
    }
    this.photoRequests.clear();
    this.center.release(this);
    // session-rotation 插件：本会话的 RotationHost 失效（stop 幂等，这里只发一次）
    if (this.rotationHost !== undefined) {
      const host = this.rotationHost;
      this.rotationHost = undefined;
      this.center.detachRotationHost(host.sessionId);
    }
    this.listener = undefined;
  }

  /**
   * 「让后台做完」：本会话留下的任务都已终态或暂停（暂停的不再按会话授权干活，可能永远不恢复）时做会话级清理。
   * 暂停后又恢复的任务照常跑完，届时再需要授权就重新问。
   */
  private releaseKeptScopeIfIdle(): void {
    if (!this.keepingBackground || this.sessionScopeReleased) return;
    const brain = this.center.context.brain;
    const busy = [...this.runningDelegations.keys()].some((taskId) => {
      const status = brain.observe(taskId)?.status;
      return status !== undefined && status !== 'paused' && status !== 'done' && status !== 'failed' && status !== 'cancelled' && status !== 'destroyed';
    });
    if (busy) return;
    this.keptStatusOff?.();
    this.keptStatusOff = undefined;
    this.releaseSessionScope();
  }

  /** 会话级状态收尾：会话关闭时做；「让后台做完」时等留下的任务都已终态或暂停再做（幂等）。 */
  private releaseSessionScope(): void {
    if (this.sessionId === undefined || this.sessionScopeReleased) return;
    this.sessionScopeReleased = true;
    // 会话便签随会话销毁（scratchpad 是分钟级会话态，不持久化——跨会话沉淀归 L2 记忆）
    this.center.context.brain.clearScratchpad(this.sessionId);
    // 会话级授权随会话失效（「本会话都允许」只管这一次会话及其让后台做完的任务）
    this.center.context.userPrompt?.clearSessionGrants(this.sessionId);
  }

  // ── 会话建立 ──

  private async startSession(options: SessionStartMessage['options']): Promise<void> {
    const muteOnConnect = options.muteOnConnect;
    if (this.sessionId !== undefined) return; // 幂等：重复 session.start 忽略
    const ctx = this.center.context;
    // 插件级开关（消融说明 §四①）：停用时优雅拒绝，不崩、不断浏览器连接
    if (!this.center.enabled) {
      this.emitRejected(muteOnConnect, 'disabled', this.center.disabledStateNotice());
      return;
    }
    // 运行期保障（可选注入）：核心插件缺席时优雅报错，不崩
    if (!ctx.o5 || !ctx.brain || !ctx.forkHub || !ctx.taskSession) {
      this.emitRejected(
        muteOnConnect,
        'unavailable',
        '语音会话依赖的服务未就绪（o5-adapter/brain/fork/task-session），请检查启动日志。',
      );
      return;
    }
    // 模型端点留空 = 未配置：直接说清楚，不去连一个不存在的地址（也不回落到任何模拟回复）
    if (!ctx.o5.endpointConfigured) {
      this.emitRejected(
        muteOnConnect,
        'unconfigured',
        '语音模型未配置：请在「设置 › 模型与端点 › 前台语音模型」填写模型端点（MiniCPM-o 5.5 backend WebSocket 地址）后重新开始会话。',
      );
      return;
    }
    if (!this.center.acquire(this)) {
      // 单 O5 通道纪律：同一时刻只有一个会话持有小脑连接
      this.emitRejected(muteOnConnect, 'busy', '语音模型通道被占用：已有进行中的语音会话，请先结束它再开始。');
      return;
    }
    // 拿到通道后定下本场会话的语音参数（之后每一代连接都用它，中途改设置只影响下一场）
    ctx.o5.pinSessionAudio?.();
    this.resetAudioPipeline();
    this.muted = muteOnConnect;
    const record = ctx.taskSession.create();
    this.sessionId = record.id;
    ctx.foregroundArchive?.record(record.id, 'interaction', 'in', { type: 'session.start', options }, this.modelGeneration);
    // 开始页 / 侧栏分组上点「新会话」带来的分组：存在才落表，不存在静默回落默认分组
    this.center.applyStartGroup(record.id, options.groupId);

    const adapter = ctx.o5;
    // 每次会话重建连接层：配置中心端点/协议/token 的变更在此生效（下次会话生效）。
    // 媒体模式是连接级语义（O5 视频槽 init 定死，一条连接内不可切；中途启用视频由 cutover 换一代连接）：session.start 的
    // video 意图优先，未携带（老客户端）回落 o5-adapter.mediaMode 配置；video 时连接 URL 带 ?mode=video。
    // 会话级工具调用开关（fc）与记忆空间随会话意图定死；fc=false 走普通双工；duplex-only 档位强制 fc=false（无工具面）
    this.fcEnabled = this.profile.mode === 'duplex-only' ? false : (options.fc ?? true);
    this.memoryNamespace = options.memoryNamespace ?? String(ctx.configCenter.getNamespace('memory').namespace || 'default');
    ctx.foregroundMemory?.startSession(record.id, this.memoryNamespace);
    this.switchHeldReason = undefined;
    this.shareFullTextWithBackground = options.shareFullTextWithBackground ?? true;
    this.surface = options.surface;
    this.livePilotAudio = this.surface === 'cua' && ctx.cua?.route === 'livepilot';
    if (this.livePilotAudio) {
      ctx.recording?.disableTranscription(record.id);
      if (!ctx.cua?.prewarmEnabled || !ctx.cua.config.prewarmIntervalSec || this.duplexOptions.taskPrompt !== undefined ||
          !this.fcEnabled || this.backendOff) adapter.cancelLivePilotStandby();
    }
    this.timezone = normalizeTimezone(options.timezone);
    this.locale = normalizeLocale(options.locale);
    this.utcOffsetMinutes = options.utcOffsetMinutes ?? 0;
    this.sessionStartedAt = new Date().toISOString();
    this.inheritedHistory = this.surface !== undefined && options.continueCall !== undefined ? this.continuedCallHistory(record.id, options.continueCall) : '';
    // 桌宠「指令操作」（surface=cua，O5 freefall 路线）：O5 要看到屏幕才能定位，方言支持视频就强制 video；
    // 方言不支持视频（capabilities.video=false）时不强行 video，照旧走 audio（cua 工具仍可用，只是 O5 看不到画面）
    const wantVideo = options.surface === 'cua' ? ctx.cua?.route !== 'livepilot' && ctx.o5.capabilities.video === true : options.video === true;
    adapter.resetTransport({
      livePilotAudio: this.livePilotAudio,
      ...(options.video !== undefined || options.surface === 'cua' ? { mediaMode: wantVideo ? 'video' : 'audio' } : {}),
      fc: this.fcEnabled,
    });
    this.mediaMode = adapter.activeMediaMode;
    // 请求了视频但语音模型不支持（协议能力 video=false，adapter 已按纯语音建连）：会话建立后如实提示一次
    const videoDowngraded = wantVideo && this.mediaMode !== 'video';
    if (options.surface === 'cua' && ctx.cua?.route !== 'livepilot' && this.mediaMode !== 'video') {
      this.recordWireNote('cua_video_unavailable', { reason: ctx.o5.capabilities.video ? 'adapter_audio' : 'dialect_no_video' });
    }
    this.textChannel = adapter.textChannelSupported;
    adapter.setSession(this.sessionId);
    // 本场会话的音色：落 wire note 对账，核对结果随 session.state.voice 下发
    const voice = adapter.sessionVoice;
    this.voiceState = voice !== undefined ? { ...voice } : undefined;
    if (voice !== undefined) {
      this.recordWireNote('voice', { ...voice, sha256: adapter.sessionAudioSha256 ?? {} });
      this.cleanups.push(adapter.onVoiceCheck((result) => this.onVoiceCheck(result)));
    }
    // 端到端回合 trace：注册会话并关联本连接 WS 握手 traceparent（回合 attrs 带上，
    // 网关透传时 Tempo 可把模型侧串进同一链路）
    ctx.turnTrace?.attachSession(record.id, adapter.wsTraceparent);
    // 会话级媒体模式落 wire（对账：video 意图 → 实际生效 mode 一眼可查）
    ctx.wireLedger?.record({
      sessionId: record.id,
      direction: 'up',
      payload: {
        type: 'session.media_mode',
        mode: this.mediaMode,
        source: options.video !== undefined ? 'session-intent' : 'config',
        traceparent: adapter.wsTraceparent,
      },
    });
    // 档位留痕（非默认 full 才记：评测报告按 agentMode 分桶，不许把两种对象混在一起）
    if (this.profile.name !== DEFAULT_EVAL_PROFILE_NAMES.full) {
      this.recordWireNote('profile', { name: this.profile.name, mode: this.profile.mode, frontendTools: this.profile.frontendTools });
    }

    if (this.livePilotAudio) this.cleanups.push(adapter.onOutbound(event => {
      if (event.type === 'session.init') this.liveSpeech.resetTransport();
      if (event.type === 'input.append') this.liveSpeech.sent(event.input_id);
    }));
    this.cleanups.push(adapter.onUnitFramed((unit) => this.onUnitFramed(unit)));
    this.cleanups.push(adapter.onServerEvent((event) => this.onServerEvent(event)));
    this.cleanups.push(adapter.onContextUsage(() => {
      if (this.stopping || this.backendClosed) return;
      this.considerSessionRotation({ type: 'response.context.usage', metrics: {}, boundary: false });
      this.emitState();
    }));
    // 本代连接层的 onLifecycle / onClose 由 attachTransport 挂（切换时按代换）；会话收尾时整体退订
    this.cleanups.push(() => this.transport.detach());
    // cua live 会话与视频帧泵随会话收尾（stop() 也直接调一次，幂等）
    this.cleanups.push(() => this.stopCuaLive());

    // 授权 / 提问弹卡：user-prompt 总线 → 本会话的 prompt.request/closed 下行帧；
    // 要不要把问题念给用户按 interaction.voicePromptMode 与协议能力分档（voicePrompt），只念队首
    // 屏蔽后台的档位：没有后台任务就没有后台提问，整段不挂（voicePromptMode 回填 / 弹卡都是后台路径）
    const userPrompt = ctx.userPrompt;
    if (userPrompt !== undefined && !this.backendOff) {
      const sessionId = this.sessionId;
      this.cleanups.push(
        ctx.bus.subscribe(BUS_TOPIC_USER_PROMPT, (message) => {
          if (message.session_id !== sessionId || message.body_ref === undefined) return;
          const prompt = userPrompt.list(sessionId).find((item) => item.id === message.body_ref);
          if (message.summary.startsWith('opened:')) {
            if (prompt === undefined) return;
            this.emit({ type: 'prompt.request', prompt });
            this.voicePrompt(prompt);
          } else if (message.summary.startsWith('closed:')) {
            const reason = message.summary.split(':')[2];
            this.emit({
              type: 'prompt.closed',
              promptId: message.body_ref,
              reason: reason === 'answered' || reason === 'expired' ? reason : 'cancelled',
            });
            // 队首换人：下一张若还没念过，按同一策略念
            const head = userPrompt.list(sessionId)[0];
            if (head !== undefined) this.voicePrompt(head);
          }
        }, { subscriber: 'interaction-bridge' }),
      );
    }
    // 主动进度口播与前台通知器（standalone 协议专属：gpt-live / 开着工具调用的 semantic-v5；旧方言 永远不走——红线 §14.8）；
    // 屏蔽后台的档位（frontend-only / duplex-only）两者都不挂：评测只测前台模型本身，不让后台进度 / 规则闸 / 开场回顾混进来
    if (!this.backendOff) {
      this.attachProactiveProgress();
      this.attachFrontendNotifier();
      this.attachProgressQuestionWatch();
      this.attachCalcQuestionWatch();
    }

    // Fork 订阅：copy#1 小脑。音频/视频进入实时 unit；仅用户键入文字按协议走 standalone；
    // 浏览器上传会先统一转成 JPEG，作为最近视频帧保留。
    this.cleanups.push(
      ctx.forkHub.subscribe(`interaction-o5:${this.sessionId}`, (frame) => this.feedCerebellum(frame), {
        tracks: ['audio', 'video', 'image', 'text'],
      }),
    );
    // copy#2 大脑订阅者：四类内容均经过订阅接口；当前后台是文本模型，因此只缓存 text，
    // 媒体仅保留轨道到达观测。缓存本身不触发 ReAct，显式 delegate_task 才会提交。
    // 屏蔽后台的档位：大脑副本不订阅（缓存只为 delegate_task 的上下文服务，本回路永不委派）
    if (!this.backendOff) {
      this.cleanups.push(
        ctx.forkHub.subscribe(`interaction-brain:${this.sessionId}`, (frame) => this.observeBrainFrame(frame)),
      );
    }
    const sessionId = this.sessionId;
    const recording = ctx.recording;
    if (recording !== undefined && !this.livePilotAudio) {
      this.cleanups.push(
        recording.onUserTranscript((event) => {
          if (event.sessionId !== sessionId || event.text.trim() === '') return;
          ctx.forkHub.publish({
            track: 'text',
            payload: {
              role: 'user',
              fullText: this.shareFullTextWithBackground
                ? event.text
                : truncateCharacters(event.text, this.center.config.frontendTextMaxChars),
              source: 'asr',
            },
            ts: event.ts,
          });
          // 定稿带录音段 id：两遍式下界面把同一段的临时字原位替换成这条，而不是另起气泡
          this.emit({ type: 'transcript.delta', role: 'user', text: event.text, source: 'asr', ...(event.utteranceId !== undefined ? { utteranceId: event.utteranceId } : {}) });
          this.rotation.noteUserInput(event.ts);
          // 进度提问兜底只认语音定稿（键入文字走 text.input，不经这里）
          this.considerProgressQuestion(event.text);
          if (!this.stopping) this.calcQuestion?.userFinal(event.text);
        }),
      );
      // 两遍式第一遍：说话期间的临时字（只给界面看：不进 Fork / O5 / 后台上下文，也不进会话转写库）
      if (typeof recording.onUserPartial === 'function') {
        this.cleanups.push(
          recording.onUserPartial((event) => {
            if (event.sessionId !== sessionId) return;
            if (event.discard !== true && event.text.trim() !== '') this.rotation.noteUserSpeech();
            this.emit({ type: 'transcript.partial', role: 'user', utteranceId: event.utteranceId, text: event.text, ...(event.discard === true ? { discard: true } : {}) });
          }),
        );
      }
    }

    // 停止状态机（brain.task.cancelling）：本会话任务开始停止时立即闭合前台管道并下发「正在停止…」
    this.cleanups.push(
      ctx.bus.subscribe(BUS_TOPIC_TASK_CANCELLING, (message) => this.onTaskCancelling(message), {
        subscriber: 'interaction-bridge',
      }),
    );
    // 会话结束：台账里仍开放的前台调用闭合为 session_gone（中断在途前台工具，迟到结果不再回填）
    this.cleanups.push(() => this.closePipesOnSessionEnd());
    // 浏览器伴读：本会话的口播尾巴估算 + 扩展事件订阅（用户点气泡注入 / 扩展重连纠正）
    this.attachReadingCompanion();

    // 本代连接层：onLifecycle / onClose 回调 + init 先入 outbox（后端要求首帧必须是 init），连接后按序冲刷
    try {
      this.attachTransport('');
      if (this.livePilotAudio && this.fcEnabled && !this.backendOff && this.duplexOptions.taskPrompt === undefined) {
        // Queue the policy directly behind init. The WS created gate still applies,
        // so it reaches O5 before any buffered speech even on a cold connection.
        if (this.textChannel) {
          try { adapter.sendStandalone(livePilotSilenceNote, 'progress'); }
          catch { this.recordWireNote('livepilot_policy_skipped', { reason: 'channel_unavailable' }); }
        }
        this.startCuaLive();
        if (adapter.preconnectedSessionId !== undefined) {
          this.rotation.serverSessionId = adapter.preconnectedSessionId || undefined;
          this.setBackendPhase('ready');
          this.maybeSendSessionOpener();
        }
      }
    } catch (error) {
      // init 组装失败：不去连接，如实报错（同连接失败的出口：会话留着等用户结束；进程绝不能崩）
      const reason = error instanceof Error ? error.message : String(error);
      ctx.traceLog?.append('interaction.connect.failed', `组装语音模型 init 失败：${reason.slice(0, 200)}`, { sessionId: this.sessionId });
      this.emitState({ error: `语音模型配置有误：${reason}`, errorKind: 'unconfigured' });
      return;
    }
    // 屏蔽后台的档位工具面在 init 定死：动态工具的热发布不再注入本会话
    if (ctx.toolRegistry !== undefined && !this.backendOff) {
      // init 已先入 outbox，后续投影事件天然排在它之后；发布后当前会话立即获得/收回工具定义。
      this.cleanups.push(
        ctx.toolRegistry.onFrontendProjection((event) => this.updateCurrentSessionTool(event)),
      );
    }

    // 握手期间会话可能已收尾（「连接中」点结束、浏览器断网 / 刷新）：stop() 当时 backendUp 还是 false，
    // 不会关 O5 连接——握手完成后由这里补关，否则这条连接一直占着单通道那头的 worker，直到下一次会话
    // resetTransport 才被关掉。关的是连接前记下的本会话那条 transport（resetTransport 每次新建一条），
    // 下一个会话已重建的连接不受影响。
    const transport = adapter.ws;
    try {
      await this.center.connectBackend(adapter);
      if (this.stopping) {
        transport.close();
        return;
      }
      // 网关的 error / closed 帧随握手同包到达、先于本续体派发（错误已如实报过）：不再把会话置回 active
      if (this.backendClosed) return;
      this.backendUp = true;
      this.active = true;
      this.startedAt = Date.now();
      // WS 连上 ≠ 模型就绪：等 session.created 之前算准备中（排队帧 / created 随握手同包先到时已记下，不覆盖）
      if (this.backendPhase === undefined) this.backendPhase = 'preparing';
      this.emitState();
      if (videoDowngraded) this.emitMediaSwitchRejected('video', VIDEO_UNSUPPORTED_NOTICE);
      // 会话建立成功：向 session-rotation 插件挂出本会话的 RotationHost（切换编排只经它动连接）
      this.attachRotationHost();
    } catch (error) {
      // 优雅报错：不崩、不断浏览器连接，session.state 带真实原因（不回落）
      this.backendUp = false;
      if (this.livePilotAudio) this.stopCuaLive();
      // Node 多地址连接全失败抛 AggregateError（message 为空）：展开 errors[].code，原因绝不为空
      const reason = describeFetchError(error);
      ctx.traceLog?.append('interaction.connect.failed', `连接语音模型失败：${reason.slice(0, 200)}`, {
        sessionId: this.sessionId,
      });
      // 证书校验没通过（自签证书部署的常见情形）：指到「跳过 TLS 证书校验」在哪勾（与测试连接同一句），不再让人去查端点与鉴权
      const hint = isCertificateFailure(reason)
        ? certificateHint(reason)
        : '检查「设置 › 模型与端点 › 前台语音模型」里的模型端点与鉴权，确认部署在线';
      this.emitState({ error: `连不上语音模型：${reason.slice(0, 200)}（${hint}）`, errorKind: 'unreachable' });
    }
  }

  /**
   * 挂接当前连接层（首代 startSession 与切换 cutover 共用）：本代 ws 的 onLifecycle / onClose 回调（退订函数记在
   * transport——切换时先退订再关旧 ws）、就绪闸门、按当前配置与 carryover 组装 init 并先入 outbox
   * （后端要求首帧必须是 init，必须先于任何 pushAudio）。返回 init 任务段字数（切换记录计量用）。
   */
  /**
   * 接着上次通话：优先问 coding agent 要接哪几通，普通桌面会话也可以回落到当前这通；
   * 记下接续关系、关着 / 那一通不存在时不接，并把原文拼好。旁路纪律是读库失败只记一笔，照常开会话（不带原文）。
   */
  private continuedCallHistory(sessionId: string, request: { voiceSessionId: string; codingSessionId?: string }): string {
    const ctx = this.center.context;
    try {
      const plan = this.surface === 'coding' ? ctx.codingAgent?.continueCall({
        voiceSessionId: sessionId,
        fromVoiceSessionId: request.voiceSessionId,
        ...(request.codingSessionId !== undefined ? { codingSessionId: request.codingSessionId } : {}),
      }) : undefined;
      if (this.surface === 'coding' && plan === undefined) {
        this.recordWireNote('call_continued', { from: request.voiceSessionId, skipped: 'disabled_or_unknown' });
        return '';
      }
      if (ctx.sqlite?.db === undefined || request.voiceSessionId === sessionId) {
        this.recordWireNote('call_continued', { from: request.voiceSessionId, skipped: 'no_db_or_same_session' });
        return '';
      }
      ctx.sessionTranscript?.flushSession(request.voiceSessionId);
      const calls = plan?.calls ?? ctx.codingAgent?.linkVoiceCall({
        voiceSessionId: sessionId,
        fromVoiceSessionId: request.voiceSessionId,
        ...(request.codingSessionId !== undefined ? { codingSessionId: request.codingSessionId } : {}),
      }) ?? [request.voiceSessionId];
      const maxChars = plan?.maxChars ?? 12_000;
      const history = renderCallHistory(ctx.sqlite.db, calls, { maxChars, base: this.center.promptLanguageFor(this.locale).base, timezone: this.timezone });
      this.recordWireNote('call_continued', {
        from: request.voiceSessionId,
        ...(request.codingSessionId !== undefined ? { codingSessionId: request.codingSessionId } : {}),
        chain: calls,
        calls: history.calls,
        lines: history.lines,
        omitted: history.omitted,
        chars: history.text.length,
      });
      return history.text;
    } catch (error) {
      this.recordWireNote('call_continued', { from: request.voiceSessionId, failed: error instanceof Error ? error.message : String(error) });
      return '';
    }
  }

  private attachTransport(
    carryover: string,
    memory?: { text: string; prompt: ReturnType<InteractionBridgeCenter['composeForegroundPrompt']> },
    initialized = false,
  ): { initChars: number; gate: BackendReadyGate } {
    const adapter = this.center.context.o5;
    // v3 init：任务段 = 任务提示词 + 运行时上下文 + 纪律 + 工具提示 + [记忆段 carryover] + 固定协议
    const withHistory = [this.inheritedHistory, carryover].filter((text) => text !== '').join('\n\n');
    const composed = memory?.prompt ?? this.center.composeForegroundPrompt(this.runtimeContext([]), {
      ...(withHistory !== '' ? { carryover: withHistory } : {}),
      ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
      ...(this.duplexOptions.taskPrompt !== undefined ? { taskPrompt: this.duplexOptions.taskPrompt } : {}),
      profile: this.profile,
    });
    this.enabledToolNames.clear();
    for (const name of composed.enabledTools) this.enabledToolNames.add(name);
    this.directToolNames.clear();
    for (const name of composed.directTools) this.directToolNames.add(name);
    const init = initialized ? undefined : adapter.buildInit({ taskPrompt: composed.finalTaskPrompt,
      tools: composed.toolDefinitions, forcedToolNames: composed.forcedTools,
      ...(this.surface === 'cua' && !this.livePilotAudio ? { generateAudio: false } : {}),
      ...(memory !== undefined ? { memoryText: memory.text } : {}) });
    // Claim before attaching listeners. A standby has received no user input and is used only once.
    const claimed = init && this.livePilotAudio && !this.handoff && !this.backendOff &&
      this.duplexOptions.taskPrompt === undefined && this.center.context.cua?.prewarmEnabled &&
      adapter.claimLivePilot(init);
    const gate = new BackendReadyGate();
    this.readyGate = gate;
    this.transport.hold(
      adapter.ws.onLifecycle((event) => {
        if (event.type === 'session.closed') {
          if (this.warmup) {
            this.deferredBackendInputs.length = 0;
            this.backendClosed = true; this.backendUp = false; this.active = false;
            this.cancelWarmup();
            const error = describeBackendClosed(event.reason, event.message);
            this.handoff?.abort(new Error(error));
            gate.fail(new Error(error));
            this.emitState({ error, errorKind: 'closed' });
            return;
          }
          if (this.handoff) {
            const error = new Error(describeBackendClosed(event.reason, event.message));
            if (this.handoffAttempt) this.handoffAttempt.abort(error);
            else {
              this.handoffFailure = error;
              this.handoff.abort(error);
            }
            return;
          }
          // 同一会话只报一次（服务端 closed 之后的门控超时等不再叠报）
          if (this.backendClosed) return;
          this.deferredBackendInputs.length = 0;
          this.backendClosed = true;
          this.backendUp = false;
          this.active = false;
          // 进行中回合无法完成：闭合为 rejected（服务端关闭会话）
          this.center.context.turnTrace?.endTurn(this.sessionId, 'rejected');
          // 网关 error 帧（codec 译成 closed，reason=error.code）按 code 补一句人话提示
          const error = describeBackendClosed(event.reason, event.message);
          gate.fail(new Error(error));
          this.emitState({ error, errorKind: 'closed' });
        } else if (event.type === 'session.queue') {
          // 网关排队进度（queued / update 带位置 / 队列长度 / 预计等待，queued 另带编号）；
          // queue_done = 已分配 worker、init 随即放行 → 准备中
          if (event.phase === 'done') this.setBackendPhase('preparing');
          else this.setBackendPhase('queued', event);
        } else if (event.type === 'session.created') {
          // 服务端 O5 会话号（排障 / 切换记录用）
          this.rotation.serverSessionId = event.sessionId !== '' ? event.sessionId : undefined;
          if (this.handoffReady) this.handoffReady();
          else if (!this.handoff) {
            this.setBackendPhase('ready');
            // 首个后端会话就绪：注入一次开场引子（轮换 / 接力的 created 走上面 handoffReady 分支，不到这里）
            this.maybeSendSessionOpener();
          }
        }
      }),
    );
    this.transport.hold(
      adapter.ws.onClose((code, reason) => {
        if (this.warmup) {
          this.deferredBackendInputs.length = 0;
          this.backendClosed = true; this.backendUp = false; this.active = false;
          this.cancelWarmup();
          const error = new Error(`与语音模型的连接已断开（${code}）：${reason}`);
          this.handoff?.abort(error); gate.fail(error);
          this.emitState({ error: error.message, errorKind: 'closed' });
          return;
        }
        if (this.handoff) {
          const error = new Error(`切换连接关闭（${code}）：${reason}`);
          if (this.handoffAttempt) this.handoffAttempt.abort(error);
          else {
            this.handoffFailure = error;
            this.handoff.abort(error);
          }
          return;
        }
        gate.fail(new Error(`与语音模型的连接已断开（code=${code}）`));
        // 服务端已宣告关闭（closed / error 帧，已报过一次）：网关随后关连接（1000 / 1013）不再叠报
        if (this.stopping || this.backendClosed || !this.backendUp) return;
        this.backendUp = false;
        this.active = false;
        // 进行中回合无法完成：闭合为 rejected（后端断开）
        this.center.context.turnTrace?.endTurn(this.sessionId, 'rejected');
        // 后端 close reason 原样透出（真机路径诊断：不吞、不概括）
        const reasonText = reason.trim() !== '' ? `：${reason.trim()}` : '';
        const hint =
          code === WS_CLOSE_INTERNAL_ERROR
            ? '。提示：部署冷启动首连可能因 Token2Wav 初始化超时被 1011 断开，重连一次即可'
            : code === WS_CLOSE_TRY_AGAIN_LATER
              ? `。提示：${BACKEND_BUSY_HINT}`
              : '';
        this.emitState({ error: `与语音模型的连接已断开（code=${code}${reasonText}）${hint}`, errorKind: 'closed' });
      }),
    );
    if (init && !claimed) adapter.ws.send(init);
    if (initialized) gate.ready();
    return { initChars: composed.finalTaskPrompt.length, gate };
  }

  // ── 会话切换（RotationHost：session-rotation 插件只经它动连接） ──

  /** 会话建立成功后向 session-rotation 插件挂出本会话的 RotationHost（每会话一次；stop 时 detach）。 */
  private attachRotationHost(): void {
    if (this.rotationHost !== undefined || this.sessionId === undefined || this.stopping) return;
    // 屏蔽后台的档位（frontend-only / duplex-only）：不挂 RotationHost——会话切换与记忆压缩都要后台模型整理 carryover
    if (this.backendOff) return;
    // 协议不支持会话切换（gpt-live 自己管上下文窗口）：不挂 RotationHost，session-rotation 不会对本会话触发
    if (!this.center.context.o5.capabilities.rotation) return;
    const mediaModeOf = (): 'audio' | 'video' => this.mediaMode ?? 'audio';
    const host: RotationHost = {
      sessionId: this.sessionId,
      // 当前这代连接的媒体模式：中途启用视频后随切换变化（计量的视频系数 / 看门狗跟着换），所以是取值器不是快照
      get mediaMode() {
        return mediaModeOf();
      },
      startedAt: this.startedAt ?? Date.now(),
      generation: () => this.rotation.generation,
      snapshot: () => this.rotationSnapshot(),
      cutover: (carryover, options) => this.cutover(carryover, options),
      emit: (frame) => this.emit(frame),
    };
    this.rotationHost = host;
    this.center.attachRotationHost(host);
  }

  /**
   * 会话中途改媒体模式（control media.video.on）：交给 session-rotation 编排一次切换（trigger=media：先把更早的对话整理成
   * 记忆，等助手这句说完就换一代 mode=video 的连接；插件关着也走 recent 带最近原文；后台任务不取消）。
   * 请求被拒（已是视频会话 / 正在切换中 / 插件未装）以 session.rotation{phase:failed, trigger:media} 如实报给浏览器——
   * 连接本身没坏，前端据 trigger 出「没能切换到视频会话」而不是「请重新连接」。
   */
  private async requestMediaMode(mediaMode: 'audio' | 'video'): Promise<void> {
    if (this.sessionId === undefined || !this.active) return; // 会话未建立：与 camera.on 一样忽略
    const rotation: SessionRotationService | undefined = this.center.context.sessionRotation;
    const result =
      mediaMode === 'video' && !this.center.context.o5.capabilities.video
        ? { accepted: false, reason: VIDEO_UNSUPPORTED_NOTICE }
        : rotation === undefined
          ? { accepted: false, reason: '会话切换功能未装载，无法中途切换到视频会话' }
          : await rotation.switchMedia(this.sessionId, mediaMode).catch((error: unknown) => ({
              accepted: false,
              reason: error instanceof Error ? error.message : String(error),
            }));
    if (result.accepted) return;
    this.emitMediaSwitchRejected(mediaMode, result.reason ?? '切换请求未被接受');
  }

  /** 媒体模式切换没成（含语音模型不支持视频）：session.rotation{phase:failed, trigger:media} 如实报给浏览器。 */
  private emitMediaSwitchRejected(mediaMode: 'audio' | 'video', reason: string): void {
    this.recordWireNote('media_switch_rejected', { mediaMode, reason });
    this.emit({
      type: 'session.rotation',
      phase: 'failed',
      generation: this.rotation.generation,
      ratio: 0,
      blocking: false,
      trigger: 'media',
      mediaMode,
      error: reason,
      ts: Date.now(),
    });
  }

  /** 该前台调用挂在本会话的后台任务上（delegate_task 且 brain 认领了它的任务）。 */
  private isTaskOwnedPipe(entry: PipeEntry): boolean {
    return entry.name === 'delegate_task' && this.center.context.brain.taskIdForToolCall(this.sessionId, entry.toolCallId) !== undefined;
  }

  /** 稳定边界判定所需的瞬时状态（编排每次轮询 / 每 unit 读取）。 */
  private rotationSnapshot(): RotationBoundarySnapshot {
    const brain = this.center.context.brain;
    const open = this.pipes.openIds();
    const openToolCalls = open.length;
    // 前台直调（搜索 / 计算 / 定位…）在途的条数：委派调用不算——切换时它们进 keptToolCalls、任务照跑
    const openForeground = open.filter((id) => {
      const entry = this.pipes.get(id);
      return entry === undefined || !this.isTaskOwnedPipe(entry);
    }).length;
    return {
      aiSpeaking: this.speaking,
      pendingToolCall: this.pendingToolCallTick || openToolCalls > 0,
      openToolCalls,
      pendingForegroundToolCall: this.pendingToolCallTick || openForeground > 0,
      runningDelegations: [...this.runningDelegations].map(([taskId, delegation]) => ({
        taskId,
        toolCallId: delegation.toolCallId,
        summary: summarizeDelegation(brain.observe(taskId)?.request),
        startedAt: delegation.startedAt,
      })),
      lastUserSpeechAt: tsOrNull(this.rotation.lastUserSpeechAt),
      lastUserInputAt: tsOrNull(this.rotation.lastUserInputAt),
      backendReady: this.backendPhase === 'ready' && !this.handoff && this.center.context.o5.ackQueue.isIdle,
      lastUnitIndex: this.rotation.lastUnitIndex,
    };
  }

  /** O5 下发的 tool_call_id → 本代内部 id（首代原样；之后带 .g<n> 后缀，跨代同名不再撞号）。 */
  private internalToolCallId(raw: string): string {
    return toInternalToolCallId(raw, this.rotation.generation);
  }

  /**
   * 串行硬切（RotationHost.cutover，顺序按 IMPL-SPEC §9）：关 A 不报错、不取消后台任务、不发 active:false、不发 interrupted、
   * 不收会话转写、不设 stopping；B 的 init 任务段附 carryover；连 B；等就绪。全程 backendUp 保持 true——麦克风帧进新连接的
   * outbox / ACK 冷启动缓冲，不丢。失败（连不上 / 超时 / 中止 / 服务端拒）如实报 session.state{error} 并抛错给编排。
   * options.mediaMode：B 的媒体模式（缺省沿用本会话）。中途启用视频 = audio → video：B 的 URL 带 ?mode=video，分帧器每 unit
   * 附最近一帧（lastVideoFrame 跨代保留；首帧未到用黑帧占位），完成后的 session.state.mediaMode 变为 video。
   */
  private async cutover(
    carryover: string,
    options: { trigger: RotationTrigger; signal?: AbortSignal; mediaMode?: 'audio' | 'video' },
  ): Promise<CutoverResult> {
    const ctx = this.center.context;
    const sessionId = this.sessionId;
    if (sessionId === undefined || !this.active || !this.backendUp || this.stopping) {
      throw new Error('会话不在可切换状态（未建立 / 已结束 / 语音模型连接不在）');
    }
    if (this.rotation.rotating || this.handoff) throw new Error('上一次会话切换尚未完成');
    this.cancelWarmup();
    if (options.signal?.aborted) throw new Error('切换被中止');
    const adapter = ctx.o5;
    const startedAt = Date.now();
    const fromGeneration = this.rotation.generation;
    const fromMediaMode = this.mediaMode ?? adapter.activeMediaMode;
    const toMediaMode = options.mediaMode ?? fromMediaMode;
    this.rotation.rotating = true;
    try {
      // 1. 退订 A 的 onLifecycle / onClose：下面关 A 触发的 close / closed 帧不再被当成「语音模型断开」
      this.transport.detach();
      this.readyGate = undefined;
      // 2. A 上仍开放的前台调用：委派调用放进 keptToolCalls（任务不取消；终态只补日志 + delegation.update，绝不回填给 B），
      //    其余前台直调收口为 cancelled；台账全部闭合为 rotated
      const kept = this.rotateOpenPipes(startedAt);
      // 3. 复位本代瞬时状态（保留 assistantTurn / startedAt / lastVideoFrame / observedText / runningDelegations / routeChain / mediaMode）
      this.resetGenerationState();
      this.recordWireNote('rotation', {
        from: fromGeneration,
        to: fromGeneration + 1,
        trigger: options.trigger,
        carryoverChars: carryover.length,
        keptToolCalls: kept,
        lastUnitIndex: this.rotation.lastUnitIndex,
        mediaMode: toMediaMode,
      });
      // 4. 重建连接层（关 A 的 ws）：媒体模式按目标（缺省沿用本会话；中途启用视频 = video，URL 带 ?mode=video）、
      //    工具开关沿用本会话，unit 号接着上一代（全会话单调）
      this.unitOffset = 0;
      adapter.resetTransport({ mediaMode: toMediaMode, fc: this.fcEnabled, livePilotAudio: this.livePilotAudio, startUnitSeq: this.rotation.lastUnitIndex });
      this.mediaMode = adapter.activeMediaMode;
      // 换代即新连接：回合 trace 跟上这条连接的握手 traceparent（start 路径同口径；记忆延续换代在交接完成处另挂）
      ctx.turnTrace?.attachSession(sessionId, adapter.wsTraceparent);
      if (this.mediaMode !== fromMediaMode) {
        // 会话级媒体模式变更落 wire（与 startSession 的 session.media_mode 行同形：意图 → 实际生效 mode 一眼可查）
        ctx.wireLedger?.record({
          sessionId,
          direction: 'up',
          payload: { type: 'session.media_mode', mode: this.mediaMode, source: 'media-switch', traceparent: adapter.wsTraceparent },
        });
      }
      const toGeneration = this.rotation.advance();
      adapter.setSession(sessionId, toGeneration);
      // 5. 挂 B 的回调 + init 先入 outbox（必须先于任何 pushAudio；此后 feedCerebellum 的帧进 B 的 outbox / ACK 冷启动缓冲）
      const { initChars, gate } = this.attachTransport(carryover);
      // 6. 连 B（排队 + 冷启动）并等就绪：握手失败即切换失败；会话结束 / 中止 / 超时时不再等一个可能永远不回来的握手
      const connecting = this.center.connectBackend(adapter).catch((error: unknown) => {
        gate.fail(new Error(describeFetchError(error)));
      });
      await gate.wait(ROTATION_READY_TIMEOUT_MS, options.signal);
      await connecting;
      if (this.stopping) throw new Error('会话已结束');
      this.rotation.rotating = false;
      // 7. 一帧 session.state：active 不变、同 sessionId、backendPhase ready（不带 interrupted / error）
      this.emitState();
      const latencyMs = Date.now() - startedAt;
      ctx.traceLog?.append(
        'interaction.rotation.switched',
        `会话切换完成：第 ${fromGeneration} 代 → 第 ${toGeneration} 代（${latencyMs}ms，init 任务段 ${initChars} 字）`,
        { sessionId, trigger: options.trigger, generation: toGeneration, mediaMode: this.mediaMode },
      );
      return {
        generation: toGeneration,
        initChars,
        latencyMs,
        ...(this.rotation.serverSessionId !== undefined ? { serverSessionId: this.rotation.serverSessionId } : {}),
      };
    } catch (error) {
      this.rotation.rotating = false;
      this.failCutover(error);
      throw error;
    }
  }

  /** 切换失败：新一代连接关掉、会话随之结束——如实报错（不装成功）；会话已在收尾时由 stop() 自己处理。 */
  private failCutover(error: unknown): void {
    const ctx = this.center.context;
    ctx.traceLog?.append('interaction.rotation.failed', `会话切换失败：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`, {
      sessionId: this.sessionId,
      generation: this.rotation.generation,
    });
    if (this.stopping) return;
    this.transport.detach();
    ctx.o5.ws.close();
    if (this.backendClosed) return; // 服务端 closed / 连接断开已经如实报过一次
    this.backendClosed = true;
    this.backendUp = false;
    this.active = false;
    ctx.turnTrace?.endTurn(this.sessionId, 'rejected');
    this.emitState({ error: describeCutoverFailure(error), errorKind: 'closed' });
  }

  /**
   * 切换时处置上一代连接上仍开放的前台调用（台账全部闭合为 rotated，在途前台直调工具被中断）：
   * - 挂在后台任务上的委派调用：任务不取消，放进 keptToolCalls——任务终态时只补记工具日志（不回填新连接：它没下发过这个 id）；
   * - 其余前台直调（搜索 / 计算 / 定位…）：结果已无处可回，收口成一条 cancelled 终态记录。
   * 返回放进 keptToolCalls 的 id（切换记录用）。
   */
  private rotateOpenPipes(now: number): string[] {
    const kept: string[] = [];
    for (const entry of this.pipes.closeAll(now, 'rotated')) {
      if (this.isTaskOwnedPipe(entry)) {
        this.keptToolCalls.add(entry.toolCallId);
        this.markToolLogCloseKind(entry.toolCallId, 'rotated');
        kept.push(entry.toolCallId);
      } else {
        this.updateToolLog(entry.toolCallId, 'cancelled', '会话已切换到新一代连接，未回填', now - entry.openedAt, 'rotated');
      }
    }
    return kept;
  }

  /** 切换时复位本代瞬时状态（保留 assistantTurn / startedAt / lastVideoFrame / observedText / runningDelegations / routeChain；mediaMode 由 cutover 按目标重设）。 */
  private resetGenerationState(): void {
    this.deferredBackendInputs.length = 0;
    this.rotationRequested = false;
    this.freshContextCheck = false;
    this.pendingToolArgs.clear();
    this.speaking = false;
    this.pendingToolCallTick = false;
    this.markInterrupt = false;
    this.forceListenPending = false;
    this.clearSpeakNudge();
    this.suppressResidual = false;
    this.endCatchUp(false);
    this.backendPhase = undefined;
    this.backendClosed = false;
    this.queueProgress = {};
    // 「回填到开口」配对计时：上一代的回填不会在新一代开口时结算
    this.pendingSpeakMarks.clear();
    this.proactive?.hush(); // 切换：主动进度顺延一个间隔（任务照跑，新一代连接稍后再报）
  }

  private considerSessionRotation(event: O5ServerEvent): void {
    if (this.stopping || !this.backendUp || this.backendClosed) return;
    // rotation.enabled 显式选用独立编排；默认仍由前台事件记忆负责自动切换。
    if (!this.center.context.o5.capabilities.rotation || this.center.context.sessionRotation?.enabled || this.rotation.rotating) return;
    const limit = this.center.config.sessionContextTokenLimit;
    if (limit === 0) { this.rotationRequested = false; this.cancelWarmup(); return; }
    if (this.warmup && !this.prefillEnabled()) this.cancelWarmup();
    const reported = contextTokens((event as { metrics?: Record<string, unknown> }).metrics);
    const usage = this.center.context.o5.contextUsage;
    const tokens = reported ?? usage?.tokens;
    if (this.freshContextCheck && (reported !== undefined || usage !== undefined)) {
      this.freshContextCheck = false;
      if ((reported ?? usage!.initialTokens) >= limit) {
        const error = new Error('新 session 的首个上下文用量已达到切换阈值，请减少 init/记忆长度或提高阈值');
        if (this.handoff) this.handoff.abort(error);
        else {
          this.backendUp = false;
          this.backendClosed = true;
          this.active = false;
          this.center.context.o5.ws.close();
          this.emitState({ error: error.message, errorKind: 'closed' });
        }
        return;
      }
    }
    if (reported !== undefined) this.rotationRequested = reported >= limit;
    else if (tokens !== undefined && tokens >= limit) this.rotationRequested = true;
    if (this.handoff) return;
    if (this.prefillEnabled()) {
      if (this.warmup && this.warmup.signature !== this.prefillSignature()) this.cancelWarmup();
      if (this.rotationRequested && !this.warmup && Date.now() >= this.warmupRetryAt && this.foregroundMemoryHold() === undefined) {
        void this.startWarmup();
      }
      if (this.warmup?.ready && this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs) && !this.speaking &&
          (event.type === 'response.unit.committed' || (event.type === 'response.context.usage' && event.boundary))) {
        void this.promoteWarmup();
      }
      return;
    }
    // Commit is a complete model unit; never cut an open tool call or spoken turn.
    if (this.rotationRequested && (event.type === 'response.unit.committed' ||
        (event.type === 'response.context.usage' && event.boundary)) &&
        this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs) &&
        !this.speaking && this.pendingToolArgs.size === 0 && this.pipes.openIds().length === 0 && this.routePending === 0 &&
        this.foregroundMemoryHold() === undefined) {
      void this.rotateModelSession();
    }
  }

  /** 预热交接走 input.standalone_event，只看协议能力（semantic-v5 且工具调用开着），不看 standalone 总开关（它只管面向用户的注入）。 */
  private prefillEnabled(): boolean {
    return this.center.config.sessionPrefillEnabled && isSemanticDialect(this.center.context.o5.dialect) &&
      this.center.context.o5.standaloneDialectSupported && this.mediaMode === 'audio' && this.fcEnabled;
  }

  private prefillSignature(): string {
    return JSON.stringify([this.center.context.o5.config, this.center.config, this.mediaMode, this.fcEnabled, this.frontendToolsVersion, this.surface]);
  }

  private cancelWarmup(): void {
    const warmup = this.warmup;
    this.warmup = undefined;
    warmup?.controller.abort(new Error('预热已取消'));
    warmup?.prepared?.close();
  }

  private async startWarmup(): Promise<void> {
    const ctx = this.center.context;
    const warmup = { controller: new AbortController(), ready: false, resultWatermark: this.handoffResults.snapshotWatermark,
      signature: this.prefillSignature() } as NonNullable<CoreInteractionDuplex['warmup']>;
    this.warmup = warmup;
    const timeout = setTimeout(() => warmup.controller.abort(new Error('后台预热超时')), this.center.config.sessionSwitchTimeoutMs);
    const signal = warmup.controller.signal;
    try {
      if (!ctx.foregroundMemory || !ctx.sessionTranscript) throw new Error('预热需要 foreground-memory 与 session-transcript');
      // This preparation is entirely asynchronous; A continues receiving and speaking.
      await this.waitHandoff(ctx.recording?.flushForHandoff(this.sessionId!) ?? Promise.resolve(), signal);
      ctx.sessionTranscript.flushSession(this.sessionId!);
      let memoryText = '';
      await ctx.foregroundMemory.flushForHandoff(this.sessionId!, this.memoryNamespace!, signal, (cursor) => {
        warmup.cursor = cursor;
        memoryText = buildSessionMemory(ctx.sqlite.db, this.sessionId!, this.memoryNamespace!, {
          contextTokenLimit: this.center.config.sessionContextTokenLimit,
          memoryRatio: this.center.config.sessionMemoryRatio, maxChars: this.center.config.sessionMemoryMaxChars,
        }).text;
      });
      signal.throwIfAborted();
      if (warmup.signature !== this.prefillSignature()) throw new Error('配置变化，重新预热');
      const prompt = this.center.composeForegroundPrompt(this.runtimeContext([]), {
        ...(this.inheritedHistory !== '' ? { carryover: this.inheritedHistory } : {}),
        ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
        ...(this.duplexOptions.taskPrompt !== undefined ? { taskPrompt: this.duplexOptions.taskPrompt } : {}),
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        profile: this.profile,
      });
      const init = ctx.o5.buildInit({ taskPrompt: prompt.finalTaskPrompt, tools: prompt.toolDefinitions, forcedToolNames: prompt.forcedTools, memoryText, ...(this.surface === 'cua' && !this.livePilotAudio ? { generateAudio: false } : {}) });
      warmup.init = init;
      warmup.prepared = ctx.o5.createPreparedSession();
      const standbyClosed = (): void => {
        if (this.warmup !== warmup || this.handoff) return;
        this.cancelWarmup(); this.warmupRetryAt = Date.now() + 15000;
        this.recordWireNote('prefill_failed', { reason: '预热连接关闭，保留旧连接' });
      };
      warmup.prepared.signal.addEventListener('abort', standbyClosed, { once: true });
      warmup.prepared.hold(() => warmup.prepared?.signal.removeEventListener('abort', standbyClosed));
      this.recordWireNote('prefill_start', { connectionId: warmup.prepared.id, cursor: warmup.cursor, memoryChars: memoryText.length });
      await warmup.prepared.initialize(init, signal);
      signal.throwIfAborted();
      warmup.ready = true;
      this.recordWireNote('prefill_ready', { connectionId: warmup.prepared.id });
      this.emitState();
      // If A is already idle, do not require another model event to discover the boundary.
      if (!this.speaking && ctx.o5.inputsIdle && this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs)) void this.promoteWarmup();
    } catch (error) {
      if (this.warmup === warmup) {
        this.cancelWarmup();
        this.warmupRetryAt = Date.now() + 15000;
        this.recordWireNote('prefill_failed', { reason: describeFetchError(error) });
      }
    } finally { clearTimeout(timeout); }
  }

  private waitHandoff<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const abort = (): void => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    });
  }

  private async promoteWarmup(): Promise<void> {
    const warmup = this.warmup;
    if (this.handoff || !warmup?.ready || !warmup.prepared || !warmup.cursor || this.stopping) return;
    if (this.speaking || !this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs)) return;
    const ctx = this.center.context;
    const controller = new AbortController();
    this.handoff = controller; this.handoffMayDefer = true;
    const signal = AbortSignal.any([controller.signal, warmup.controller.signal]);
    const timer = setTimeout(() => controller.abort(new Error('增量交接超时')), this.center.config.sessionSwitchTimeoutMs);
    const started = Date.now();
    this.clearSpeakNudge(); this.proactive?.hush(); this.emitState();
    try {
      await this.waitHandoff(new Promise<void>((resolve) => setImmediate(resolve)), signal);
      if (ctx.o5.framer.hasBufferedAudio) ctx.o5.pushAudio({ forceCommit: true });
      // Do not wait for tools or background routing. Only drain finite accepted audio units.
      while (!ctx.o5.inputsIdle) await retryDelay(10, undefined, { signal });
      if (this.speaking) throw HANDOFF_DEFERRED_FOR_SPEECH;
      await this.waitHandoff(ctx.recording?.flushForHandoff(this.sessionId!) ?? Promise.resolve(), signal);
      signal.throwIfAborted();
      if (this.speaking || !this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs)) throw HANDOFF_DEFERRED_FOR_SPEECH;
      ctx.sessionTranscript.flushSession(this.sessionId!);
      const limit = this.center.config.sessionPrefillDeltaMaxChars;
      const delta = renderHandoffDelta(ctx.sqlite.db, this.sessionId!, warmup.cursor, limit);
      const carried = this.handoffResults.carry(warmup.resultWatermark);
      const tasks = this.pipes.openIds().map((id) => {
        const taskId = [...this.runningDelegations].find(([, value]) => value.toolCallId === id)?.[0];
        return { callId: id, name: this.pipes.get(id)?.name, status: 'running', taskId,
          request: taskId ? ctx.brain.observe(taskId)?.request : undefined };
      });
      const text = [delta, '已启动任务，不要重复执行：' + JSON.stringify(tasks),
        '已发生的工具结果：' + JSON.stringify(carried.map((item) => ({ id: item.id, text: item.text })))].join('\n');
      if (text.length > limit) throw new Error('预热增量超限，重新构建快照');
      if (warmup.signature !== this.prefillSignature()) throw new Error('配置变化，重新预热');
      this.handoffMayDefer = false;
      // Rebuild B on uncertain consumption; never replay delta into an already modified KV.
      // Keep the input gate closed throughout retries, under the same 10-minute deadline.
      let attempt = 0;
      while (true) {
        signal.throwIfAborted();
        try {
          if (attempt > 0) {
            warmup.prepared = ctx.o5.createPreparedSession();
            await warmup.prepared.initialize(warmup.init!, signal);
          }
          await warmup.prepared.prefill(text, signal);
          break;
        } catch (error) {
          warmup.prepared.close();
          signal.throwIfAborted();
          if (warmup.signature !== this.prefillSignature()) throw new Error('配置变化，重新预热');
          this.recordWireNote('prefill_attempt_failed', { attempt: ++attempt, reason: describeFetchError(error) });
          await retryDelay(Math.min(5000, 250 * 2 ** Math.min(attempt - 1, 5)), undefined, { signal });
        }
      }
      signal.throwIfAborted();
      if (warmup.signature !== this.prefillSignature()) throw new Error('配置变化，重新预热');
      await this.waitHandoff(warmup.prepared.estimator?.settle() ?? Promise.resolve(), signal);
      signal.throwIfAborted();
      if (warmup.signature !== this.prefillSignature()) throw new Error('配置变化，重新预热');
      const preparedUsage = warmup.prepared.estimator?.usage;
      if (preparedUsage && preparedUsage.tokens >= this.center.config.sessionContextTokenLimit) {
        throw new Error('预热上下文已达到切换阈值，请减少记忆/增量或提高阈值');
      }
      this.transport.detach();
      this.unitOffset = this.lastLogicalUnit - warmup.prepared.units;
      const retired = ctx.o5.adoptPreparedSession(warmup.prepared);
      ctx.o5.setSession(this.sessionId, this.rotation.advance());
      this.rotation.serverSessionId = warmup.prepared.serverSessionId;
      this.attachTransport('', undefined, true);
      for (const result of carried) this.handoffResults.consumeEvent(result.id);
      this.handoffResults.prune(this.handoffResults.watermark);
      this.pendingToolArgs.clear();
      this.warmup = undefined; this.handoff = undefined; this.handoffMayDefer = false;
      this.rotationRequested = false; this.freshContextCheck = true;
      this.backendPhase = 'ready'; this.backendUp = true;
      retired.close();
      this.flushHandoffResults();
      this.flushDeferredBackendInputs();
      this.recordWireNote('prefill_promoted', { generation: this.modelGeneration, deltaChars: text.length, pauseMs: Date.now() - started });
      this.emitState();
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      if (reason !== HANDOFF_DEFERRED_FOR_SPEECH) {
        this.cancelWarmup(); this.warmupRetryAt = Date.now() + 15000;
        this.recordWireNote('prefill_retry', { reason: describeFetchError(reason) });
      }
      if (controller.signal.aborted && reason !== HANDOFF_DEFERRED_FOR_SPEECH && !this.stopping && !this.backendClosed) {
        this.backendClosed = true; this.backendUp = false; this.active = false;
        ctx.o5.ws.close();
        this.emitState({ error: `增量交接失败：${describeFetchError(reason)}`, errorKind: 'closed' });
      }
      // Until promotion A retains ownership. Resume it and route queued completions there.
      if (!this.stopping) {
        this.handoff = undefined;
        this.handoffMayDefer = false;
        this.flushHandoffResults();
        this.flushDeferredBackendInputs();
        this.emitState();
      }
    } finally { clearTimeout(timer); this.handoff = undefined; this.handoffMayDefer = false; }
  }

  private flushHandoffResults(): void {
    if (this.handoff || this.stopping || !this.backendUp || this.backendClosed || !isSemanticDialect(this.center.context.o5.dialect) ||
        !this.center.context.o5.standaloneDialectSupported || this.delayingBackendInputs) return;
    for (const result of this.handoffResults.pending(this.modelGeneration)) {
      this.center.context.o5.ws.send({ type: 'input.standalone', text: result.text, origin: 'notice', event_id: result.id });
      result.sentGeneration = this.modelGeneration;
    }
  }

  /**
   * 自动切换的前提：前台记忆可用。切换要先把剩余原文压缩进记忆——记忆停用 / 未配置时切换直接失败、整场会话报错结束；
   * 后台压缩正在失败重试（任务模型连不上、Key 失效）时切换会暂停输入、一直重试到切换超时（默认 10 分钟）再报错。
   * 这两种情况都先留在旧连接（与没有自动切换时一样），记忆恢复后下一个提交点再切。返回挡住的原因；可以切 = undefined。
   */
  private foregroundMemoryHold(): string | undefined {
    const view = this.center.context.foregroundMemory?.get(this.sessionId!, this.memoryNamespace);
    const reason = view === undefined ? 'missing'
      : view.status === 'disabled' || view.status === 'unconfigured' ? view.status
        : view.failures > 0 ? `retrying:${view.lastError ?? 'compression_failed'}` : undefined;
    if (reason !== this.switchHeldReason) {
      this.switchHeldReason = reason;
      if (reason !== undefined) this.recordWireNote('session_rotation_held', { reason });
    }
    return reason;
  }

  private async rotateModelSession(): Promise<void> {
    if (this.handoff || this.rotation.rotating) return;
    if (!this.userSpeech.canSwitch(this.center.config.sessionSwitchSilenceMs)) return;
    const ctx = this.center.context;
    const adapter = ctx.o5;
    const sessionId = this.sessionId!;
    const controller = new AbortController();
    this.handoff = controller;
    this.handoffMayDefer = true;
    this.handoffFailure = undefined;
    this.rotationRequested = false;
    this.backendPhase = 'preparing';
    this.queueProgress = {};
    this.clearSpeakNudge();
    this.proactive?.hush();
    this.emitState();
    const timer = setTimeout(() => controller.abort(new Error('会话切换超时（等待旧输入、转写、剩余文本压缩或新 session.created）')), this.center.config.sessionSwitchTimeoutMs);
    const check = (): void => { controller.signal.throwIfAborted(); };
    const wait = <T>(promise: Promise<T>, signal = controller.signal): Promise<T> => new Promise((resolve, reject) => {
      const aborted = (): void => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
      if (signal.aborted) aborted();
    });
    const drain = async (tools = true): Promise<void> => {
      do {
        await wait(new Promise<void>((resolve) => setTimeout(resolve, 10)));
        check();
      } while (!adapter.inputsIdle || (tools && (this.pendingToolArgs.size > 0 || this.pipes.openIds().length > 0 || this.routePending > 0)));
    };
    let transport = adapter.ws;
    let offRetiredClose: (() => void) | undefined;
    let lastInitError: unknown;
    try {
      // Fork 中已接收的消息先到旧连接；余下不足一秒的音频也交给旧模型。
      await wait(new Promise<void>((resolve) => setImmediate(resolve)));
      check();
      if (adapter.framer.hasBufferedAudio) adapter.pushAudio({ forceCommit: true,
        ...(this.lastVideoFrame ? { videoFrames: [this.lastVideoFrame] } : {}) });
      await drain();
      // Drain can produce another partial spoken turn; record what actually arrived and clear playback.
      if (this.speaking) this.onModelYield();
      await wait(ctx.recording?.flushForHandoff(sessionId) ?? Promise.resolve());
      check();
      if (!ctx.sessionTranscript) throw new Error('会话切换需要启用 session-transcript');
      ctx.sessionTranscript.flushSession(sessionId);
      if (!ctx.foregroundMemory) throw new Error('会话切换需要启用 foreground-memory');
      this.recordWireNote('session_rotation_memory', { phase: 'start' });
      const through = await wait(ctx.foregroundMemory.flushForHandoff(sessionId, this.memoryNamespace!, controller.signal));
      check();
      this.recordWireNote('session_rotation_memory', { phase: 'complete', through });
      const memory = buildSessionMemory(ctx.sqlite.db, sessionId, this.memoryNamespace!, {
        contextTokenLimit: this.center.config.sessionContextTokenLimit,
        memoryRatio: this.center.config.sessionMemoryRatio,
        maxChars: this.center.config.sessionMemoryMaxChars,
      });
      const memoryText = memory.text;
      // 新一代连接沿用本会话的档位与会话级任务提示词（评测档位 / eval-bridge 下发的 system_prompt 不因切换退回 full）
      const composed = this.center.composeForegroundPrompt(this.runtimeContext([]), {
        ...(this.inheritedHistory !== '' ? { carryover: this.inheritedHistory } : {}),
        ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
        ...(this.duplexOptions.taskPrompt !== undefined ? { taskPrompt: this.duplexOptions.taskPrompt } : {}),
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        profile: this.profile,
      });
      this.handoffMayDefer = false;
      this.transport.detach();
      this.backendUp = false;
      this.unitOffset = this.lastLogicalUnit;
      const released = transport.isConnected ? new Promise<void>((resolve) => {
        offRetiredClose = transport.onClose(() => resolve());
      }) : Promise.resolve();
      transport.close();
      await wait(released);
      check();
      // Input stays paused across attempts; each attempt only sends the same frozen init.
      for (let attemptNumber = 1; ; attemptNumber++) {
        check();
        adapter.resetTransport({ mediaMode: this.mediaMode, fc: this.fcEnabled, livePilotAudio: this.livePilotAudio, rotation: true });
        transport = adapter.ws;
        adapter.setSession(sessionId, this.rotation.advance());
        this.rotationRequested = false;
        this.freshContextCheck = false;
        this.speaking = false;
        this.suppressResidual = false;
        this.forceListenPending = false;
        this.pendingToolCallTick = false;
        this.enabledToolNames.clear();
        for (const name of composed.enabledTools) this.enabledToolNames.add(name);
        const attempt = new AbortController();
        this.handoffAttempt = attempt;
        const cancelled = (): void => attempt.abort(controller.signal.reason);
        controller.signal.addEventListener('abort', cancelled, { once: true });
        const attemptTimer = setTimeout(() => attempt.abort(new Error('等待新连接或 session.created 超时')), 60000);
        let initialized = false;
        try {
          const ready = new Promise<void>((resolve) => { this.handoffReady = resolve; });
          this.attachTransport('', { text: memoryText, prompt: composed });
          this.recordWireNote('session_rotation', { generation: this.modelGeneration, attempt: attemptNumber, memoryChars: memoryText.length,
            memoryTokenBudget: memory.tokenBudget, memoryEstimatedTokens: memory.estimatedTokens,
            memoryTokenCounting: memory.tokenCounting, selectedEvents: memory.selectedEvents, omittedEvents: memory.omittedEvents });
          const connectingTransport = transport;
          const connecting = this.center.connectBackend(adapter).then(() => {
            if (attempt.signal.aborted) connectingTransport.close();
          });
          await wait(connecting, attempt.signal);
          await wait(ready, attempt.signal);
          attempt.signal.throwIfAborted();
          check();
          initialized = true;
        } catch (error) {
          lastInitError = error;
          attempt.abort(error);
          this.transport.detach();
          transport.close();
          check();
        } finally {
          clearTimeout(attemptTimer);
          controller.signal.removeEventListener('abort', cancelled);
          this.handoffAttempt = undefined;
          this.handoffReady = undefined;
        }
        if (initialized) break;
        const retryMs = Math.min(10000, 2000 * 2 ** Math.min(attemptNumber - 1, 3));
        this.backendPhase = 'preparing';
        this.queueProgress = {};
        this.recordWireNote('session_rotation_retry', { generation: this.modelGeneration, attempt: attemptNumber,
          retryMs, reason: describeFetchError(lastInitError) });
        this.emitState();
        await retryDelay(retryMs, undefined, { signal: controller.signal });
      }
      this.handoffReady = undefined;
      this.backendUp = true;
      this.freshContextCheck = true;
      this.backendPhase = 'ready';
      ctx.turnTrace?.attachSession(sessionId, adapter.wsTraceparent);
      this.handoff = undefined;
      this.emitState();
    } catch (error) {
      if (error === HANDOFF_DEFERRED_FOR_SPEECH && !this.stopping && this.handoffFailure === undefined) {
        // Resume the old session without waiting for an outstanding ASR request. Its eventual
        // transcript still lands in this logical session and will be captured at the next boundary.
        this.handoff = undefined;
        this.handoffMayDefer = false;
        this.rotationRequested = true;
        this.backendPhase = 'ready';
        this.flushDeferredBackendInputs();
        this.emitState();
        return;
      }
      this.transport.detach();
      transport.close();
      if (!this.stopping) {
        this.handoff = undefined;
        this.backendUp = false;
        this.backendClosed = true;
        this.active = false;
        const reason = this.handoffFailure ?? (controller.signal.aborted ? controller.signal.reason : error);
        const lastAttempt = lastInitError ? `；最近初始化错误：${describeFetchError(lastInitError)}` : '';
        this.emitState({ error: `会话切换失败：${describeFetchError(reason)}${lastAttempt}。请结束后重新开始会话。`, errorKind: 'closed' });
      }
    } finally {
      clearTimeout(timer);
      offRetiredClose?.();
      this.handoffMayDefer = false;
      this.handoffFailure = undefined;
      this.handoffAttempt = undefined;
      this.handoffReady = undefined;
      this.handoff = undefined;
      this.flushDeferredBackendInputs();
    }
  }
  // ── 上行：Fork copy#1 → 小脑 ──

  /** G2 感知旁路：上行媒体帧副本喂 perception.feedAudio/feedFrame（缺席/异常静默跳过）。 */
  private feedPerception(message: AudioChunkMessage | VideoFrameMessage | ImageInputMessage): void {
    const perception = this.center.context.perception;
    if (!perception) return;
    try {
      if (message.type === 'audio.chunk') {
        perception.feedAudio(Buffer.from(message.pcm16, 'base64'));
      } else if (message.type === 'video.frame') {
        void perception.feedFrame(Buffer.from(message.jpeg, 'base64'));
      } else {
        void perception.feedFrame(Buffer.from(message.data, 'base64'));
      }
    } catch {
      // 旁路纪律：感知失败绝不反噬音频时钟
    }
  }

  private feedCerebellum(frame: ForkFrame): void {
    if (!this.backendUp) return; // 后端不可用：安静丢弃（错误已经 session.state 报过）
    if (frame.track === 'text') {
      const payload = frame.payload as { role?: unknown; fullText?: unknown; text?: unknown; source?: unknown };
      if (
        payload.role === 'user' &&
        payload.source === 'typed' &&
        typeof payload.fullText === 'string' &&
        this.textChannel
      ) {
        this.center.context.o5.sendStandalone(
          (this.surface === 'cua' && this.center.context.cua?.route === 'livepilot' ? '[用户输入] ' : '') +
            truncateCharacters(payload.fullText, this.center.config.frontendTextMaxChars),
        );
      }
      return;
    }
    // 桌宠「指令操作」O5 路线（surface=cua）：视频输入只认 cua 视频帧泵（cua-helper 截屏，startCuaVideoPump 每秒写 lastVideoFrame）。
    // 浏览器那一侧没有真实画面，发来的是占位黑帧——照收会在 unit 切点前把刚截到的屏幕帧顶掉，O5 只能看到黑屏；一律丢弃。
    if (this.surface === 'cua' && (frame.track === 'image' || frame.track === 'video')) return;
    if (frame.track === 'image') {
      const payload = frame.payload as { data?: unknown; mimeType?: unknown };
      if (payload.mimeType === 'image/jpeg' && typeof payload.data === 'string') {
        this.lastVideoFrame = payload.data;
        this.lastVideoFrameAt = frame.ts;
        this.lastVideoFrameSource = 'image';
      }
      return;
    }
    if (frame.track === 'video') {
      const payload = frame.payload as { jpeg: string; source?: unknown };
      this.lastVideoFrame = payload.jpeg;
      this.lastVideoFrameAt = frame.ts;
      this.lastVideoFrameSource = typeof payload.source === 'string' ? payload.source : undefined;
      return;
    }
    const chunk = frame.payload as { pcm16: string; seq?: unknown; injected?: unknown };
    let pcm16 = new Uint8Array(Buffer.from(chunk.pcm16, 'base64'));
    // 声纹门控上移：enforce 模式判为非主人的片换成等长静音喂 O5——既挡住非主人声音进模型、又不断 unit 时钟。
    // 旁路纪律全在 gateForegroundAudio 里：缺席 / 不在门控 / 判定未回 / 异常一律原样放行，绝不吞音频时钟。
    // 手动注入（injected=true）是用户显式点选的文件输入，不走声纹门控（否则非主人音频会被静默换成静音）。
    if (chunk.injected !== true) pcm16 = this.gateForegroundAudio(pcm16);
    const forceListen = this.forceListenPending;
    this.forceListenPending = false;
    const framingSeq = typeof chunk.seq === 'number' && Number.isInteger(chunk.seq) && chunk.seq >= 0 ? chunk.seq : undefined;
    // video 模式每 unit 附最后一帧（audio 模式下 framer 自动忽略）
    const videoFrames = this.lastVideoFrame !== undefined ? [this.lastVideoFrame] : undefined;
    const meta: ForegroundAudioMeta = {
      ...(forceListen ? { forceListen: true } : {}),
      ...(videoFrames !== undefined ? { videoFrames } : {}),
      ...(framingSeq !== undefined ? { framingSeq } : {}),
    };
    // 输入降噪（denoise 插件）：只在进 O5 的咽喉处处理（感知旁路保持裸采集）；关闭时保持同步直通原行为
    const denoise = this.center.context.denoise;
    if (denoise !== undefined && (denoise.active || this.denoiseStream !== undefined) && pcm16.length >= 2) {
      this.enqueueDenoisedAudio(pcm16, meta);
      return;
    }
    this.pushForegroundAudio(pcm16, meta);
  }

  /** 把一块（可能已降噪的）上行音频交给 O5 适配器（原 feedCerebellum 尾段逻辑）。 */
  private pushForegroundAudio(pcm16: Uint8Array, meta: ForegroundAudioMeta): void {
    // 回填兜底：戳出的 force_listen 随本片段上行后，才起下一轮等待（还有次数的话）
    if (meta.forceListen === true && this.speakNudgeAwaitingUnit) {
      this.speakNudgeAwaitingUnit = false;
      if (this.speakNudgeAttempts < this.center.config.speakNudgeMaxAttempts) this.scheduleSpeakNudge();
    }
    this.framingAudioSeq = meta.framingSeq;
    try {
      this.center.context.o5.pushAudio({
        pcm16,
        ...(meta.forceListen === true ? { forceListen: true } : {}),
        ...(meta.videoFrames !== undefined ? { videoFrames: meta.videoFrames } : {}),
      });
    } catch {
      // 分帧器关闭等瞬态：丢本片，不拖累时钟
    } finally {
      this.framingAudioSeq = undefined;
    }
  }

  /**
   * 降噪异步链：严格保序（上一块处理完才处理下一块），处理完才 pushAudio；会话结束 / 切换代次作废在途结果。
   * 旁路纪律：denoise 流句柄内部已 fail-open（失败返回原片），这里再兜一层 catch——绝不让降噪异常吞掉音频时钟。
   */
  private enqueueDenoisedAudio(pcm16: Uint8Array, meta: ForegroundAudioMeta): void {
    const denoise = this.center.context.denoise;
    if (denoise === undefined) {
      this.pushForegroundAudio(pcm16, meta);
      return;
    }
    let stream = this.denoiseStream;
    if (stream === undefined) {
      try {
        stream = denoise.createStream();
        this.denoiseStream = stream;
      } catch {
        this.pushForegroundAudio(pcm16, meta);
        return;
      }
    }
    const currentStream = stream;
    const generation = this.denoiseGeneration;
    this.denoiseChain = this.denoiseChain
      .then(async () => {
        if (generation !== this.denoiseGeneration || this.stopping) return;
        let processed = pcm16;
        try {
          processed = await currentStream.process(pcm16);
        } catch {
          processed = pcm16;
        }
        if (generation !== this.denoiseGeneration || this.stopping) return;
        this.pushForegroundAudio(processed, meta);
      })
      .catch(() => undefined);
  }

  /** 会话收尾 / 新会话：清空注入队列、关闭降噪流并作废在途降噪结果。 */
  private resetAudioPipeline(): void {
    this.denoiseGeneration += 1;
    const stream = this.denoiseStream;
    this.denoiseStream = undefined;
    this.denoiseChain = Promise.resolve();
    if (stream !== undefined) {
      try {
        stream.close();
      } catch {
        // 旁路纪律
      }
    }
    this.audioInjector.clear();
  }

  /**
   * 注入音频的响度归一化参数（denoise 配置面 normalize/targetRmsDb/peakLimitDb + 近端麦克风响度）：
   * match＝对齐麦克风语音响度（无历史回落 targetRmsDb），target＝对齐 targetRmsDb；
   * denoise 插件缺席 / 停用 / normalize=off 时 undefined＝原样入队（与降噪模式无关性只在插件在场时成立——
   * 响度字段住在 denoise 命名空间，插件总开关关闭即整体停用）。
   */
  private resolveInjectionLoudness(): AudioInjectLoudnessOptions | undefined {
    const denoise = this.center.context.denoise;
    if (denoise === undefined || !denoise.enabled) return undefined;
    const loudness = denoise.loudness;
    if (loudness.normalize === 'off') return undefined;
    const micDb = this.micLoudness.rmsDb;
    return {
      normalize: loudness.normalize,
      targetRmsDb: loudness.targetRmsDb,
      peakLimitDb: loudness.peakLimitDb,
      ...(micDb !== undefined ? { referenceDb: Math.min(-8, Math.max(-40, micDb)) } : {}),
    };
  }

  /**
   * 前台实时声纹门：问 speakerLock 本上行片该放行还是压制；压制 → 返回等长静音（保持每秒喂 unit、不断时钟）。
   * 旁路纪律：声纹锁缺席 / 不在门控（停用、mode=off、模型未就绪、observe 只观察）/ 判定未回 / 任何异常
   * → 原样放行，绝不吞用户的音频时钟。实时 barge-in 的头一窗（约 earlyScoreSec）必然先漏过去，判定回来后才压制。
   */
  private gateForegroundAudio(pcm16: Uint8Array): Uint8Array {
    if (this.sessionId === undefined) return pcm16;
    const lock = this.center.context.speakerLock;
    let gating = false;
    try {
      gating = lock !== undefined && lock.gating;
    } catch {
      gating = false;
    }
    if (!gating || lock === undefined) return pcm16;
    try {
      if (lock.foregroundDecision(this.sessionId, pcm16) === 'suppress') return new Uint8Array(pcm16.length);
    } catch {
      // 旁路纪律：放行
    }
    return pcm16;
  }

  /** 后台 Fork 消费端：所有轨道都到达；当前仅文字进入可提交上下文。 */
  private observeBrainFrame(frame: ForkFrame): void {
    this.observedFrames.push({ track: frame.track, ts: frame.ts });
    if (this.observedFrames.length > 300) this.observedFrames.splice(0, 100);
    if (frame.track !== 'text') return;
    const payload = frame.payload as { role?: unknown; fullText?: unknown; text?: unknown; source?: unknown };
    if ((payload.role !== 'user' && payload.role !== 'assistant') || typeof payload.fullText !== 'string') return;
    const text = payload.fullText.trim();
    const source = typeof payload.source === 'string' ? payload.source : 'unknown';
    const frontendText = source === 'typed' ? truncateCharacters(text, this.center.config.frontendTextMaxChars).trim() : text;
    if (text === '') return;
    const previous = this.observedText[this.observedText.length - 1];
    if (payload.role === 'assistant' && previous?.role === 'assistant' && previous.source === source && frame.ts - previous.ts < 3_000) {
      previous.text = `${previous.text}${text}`;
      previous.frontendText = `${previous.frontendText}${frontendText}`;
      previous.ts = frame.ts;
    } else {
      this.observedText.push({ role: payload.role, text, frontendText, source, ts: frame.ts });
    }
    if (this.observedText.length > 80) this.observedText.splice(0, this.observedText.length - 60);
    if (payload.role === 'user' && (source === 'asr' || source === 'typed')) {
      if (source === 'typed') {
        if (this.livePilotAudio) this.liveSpeech.begin();
        this.cuaLiveSession?.typedInput?.(text);
      }
      this.deliverPendingUtterance(text, frame.ts, source);
    }
  }

  /**
   * 委派原话（O5 转述的 message 可能丢了「让 codex」「在 xx 项目里」这类点名）：把还没被上一次委派用掉的最近用户话交给 brain，
   * 外部执行器（coding 前台）据此补认 agent / 工作区。一句都没有（ASR 还没出字）就标「等转写」，UTTERANCE_WAIT_MS 内到达的第一条归它。
   * 旁路纪律：失败不影响委派本身。
   */
  private attachUtterance(taskId: string, startedAt: number): void {
    try {
      const brain = this.center.context.brain;
      this.settlePendingUtterance();
      this.lateUtteranceTask = undefined;
      const since = Math.max(this.utteranceCursor, startedAt - UTTERANCE_LOOKBACK_MS);
      const fresh = this.observedText.filter((frame) => frame.role === 'user' && frame.ts > since);
      let cursor = since;
      let waitingForAsr = false;
      if (fresh.length > 0) {
        // ReAct 任务也要看到已经定稿但晚于 delegate_task 的原话；初始 request/context
        // 已含同一句时 Brain 会在轮边界去重，coding 外部执行器则继续从 utterance() 读取。
        for (const frame of fresh) {
          if (frame.source === 'asr') {
            const outcome = brain.injectUtterance(taskId, frame.text);
            if (!outcome.sent) {
              waitingForAsr = true;
              continue;
            }
          }
          brain.setUtterance(taskId, frame.text);
          cursor = frame.ts;
        }
        this.taskUtteranceCursors.set(taskId, cursor);
        this.utteranceCursor = Math.max(this.utteranceCursor, cursor);
        if (waitingForAsr) this.lateUtteranceTask = taskId;
        return;
      }
      this.taskUtteranceCursors.set(taskId, cursor);
      this.lateUtteranceTask = taskId;
      brain.expectUtterance(taskId);
      const timer = setTimeout(() => this.settlePendingUtterance(), UTTERANCE_WAIT_MS);
      timer.unref?.();
      this.pendingUtterance = { taskId, until: Date.now() + UTTERANCE_WAIT_MS, timer };
    } catch {
      // 旁路纪律
    }
  }

  private deliverPendingUtterance(text: string, ts: number, source: 'asr' | 'typed'): void {
    const pending = this.pendingUtterance;
    // 键入只补当前短等待中的原话；过了窗口，只有 ASR 定稿允许追到后台任务。
    if (source === 'typed' && (!pending || Date.now() > pending.until)) return;
    const taskId = pending?.taskId ?? this.lateUtteranceTask;
    if (taskId === undefined) return;
    try {
      const task = this.center.context.brain.observe(taskId);
      const active = task !== undefined &&
        (task.status === 'pending' || task.status === 'running' || task.status === 'waiting_tool' || task.status === 'paused');
      if (!active) {
        this.taskUtteranceCursors.delete(taskId);
        if (this.lateUtteranceTask === taskId) this.lateUtteranceTask = undefined;
        return;
      }
      const cursor = this.taskUtteranceCursors.get(taskId) ?? 0;
      if (ts <= cursor) return;
      if (source === 'typed' || this.center.context.brain.injectUtterance(taskId, text).sent) {
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingUtterance = undefined;
        }
        this.center.context.brain.setUtterance(taskId, text);
        this.taskUtteranceCursors.set(taskId, ts);
        this.utteranceCursor = Math.max(this.utteranceCursor, ts);
        if (this.lateUtteranceTask === taskId) this.lateUtteranceTask = undefined;
      }
    } catch {
      // 旁路纪律
    }
  }

  private settlePendingUtterance(): void {
    const pending = this.pendingUtterance;
    if (pending === undefined) return;
    this.pendingUtterance = undefined;
    clearTimeout(pending.timer);
    try {
      this.center.context.brain.settleUtterance(pending.taskId);
    } catch {
      // 旁路纪律
    }
  }

  /** 追加旧任务前，把该任务游标之后尚未注入的 ASR 原话补进 ReAct / utterance。 */
  private injectUnassignedAsr(taskId: string): void {
    try {
      const task = this.center.context.brain.observe(taskId);
      if (task === undefined || (task.status !== 'pending' && task.status !== 'running' && task.status !== 'waiting_tool' && task.status !== 'paused')) return;
      let cursor = this.taskUtteranceCursors.get(taskId) ?? task.createdAt - UTTERANCE_LOOKBACK_MS;
      for (const frame of this.observedText) {
        if (frame.role !== 'user' || frame.source !== 'asr' || frame.ts <= cursor) continue;
        const outcome = this.center.context.brain.injectUtterance(taskId, frame.text);
        if (!outcome.sent) continue;
        this.center.context.brain.setUtterance(taskId, frame.text);
        cursor = frame.ts;
      }
      this.taskUtteranceCursors.set(taskId, cursor);
    } catch {
      // 旁路：追加本身仍按 mailbox 语义继续
    }
  }

  /** 被动缓存转成后台上下文；剔除与本次 delegate message 完全相同的尾部用户句，避免重复。 */
  private delegationInput(request: string): { request: string; context?: LlmMessage[] } {
    const frames = [...this.observedText];
    let effectiveRequest = request;
    let latestFullInput: LlmMessage | undefined;
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      const frame = frames[index]!;
      if (frame.role !== 'user') continue;
      if (frame.frontendText.trim() === request.trim()) {
        effectiveRequest = frame.text;
        frames.splice(index, 1);
      } else if (frame.text.trim() === request.trim()) {
        frames.splice(index, 1);
      } else if (frame.text !== frame.frontendText) {
        frames.splice(index, 1);
        latestFullInput = {
          role: 'user',
          content: `【前台截断前的完整用户输入】\n${frame.text}`,
        };
      }
      break;
    }
    const result: LlmMessage[] = [];
    let chars = 0;
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      const frame = frames[index]!;
      if (chars + frame.text.length > 4_000) break;
      result.unshift({ role: frame.role, content: frame.text });
      chars += frame.text.length;
    }
    if (latestFullInput !== undefined) result.push(latestFullInput);
    return { request: effectiveRequest, ...(result.length > 0 ? { context: result } : {}) };
  }

  /** 授权卡可口头批准（D4）：只对 coding 前台发起的会话开。 */
  private get voiceApprovals(): boolean {
    return this.surface === 'coding';
  }

  private runtimeContext(enabledTools: string[]): SessionRuntimeContext {
    return {
      sessionId: this.sessionId ?? '',
      timezone: this.timezone,
      locale: this.locale,
      utcOffsetMinutes: this.utcOffsetMinutes,
      sessionStartedAt: this.sessionStartedAt,
      currentTimeIso: new Date().toISOString(),
      enabledTools,
      ...(this.surface === 'coding' || this.surface === 'cua' ? { surface: this.surface } : {}),
      ...(this.mediaMode !== undefined ? { mediaMode: this.mediaMode } : {}),
    };
  }

  /**
   * 请求持有窗口用默认浏览器打开一个网址（前台 open_url）。只接受 http / https 的完整地址——
   * 其它协议直接按 unavailable 回，不下发帧（桌面侧 /app/open-external 也只放行 http/https/mailto）。
   */
  private requestClientOpenUrl(url: string, timeoutMs = 8_000): Promise<ClientOpenUrlResultMessage> {
    const requestId = `url_${randomUUID().slice(0, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.openUrlRequests.delete(requestId);
        resolve({ type: 'client.open_url.result', requestId, status: 'timeout', url, message: '界面没有回应打开请求。' });
      }, timeoutMs + 250);
      timer.unref?.();
      this.openUrlRequests.set(requestId, { resolve, timer });
      this.emit({ type: 'client.open_url.request', requestId, url, timeoutMs });
    });
  }

  /**
   * 请求持有窗口拍一张照片（前台 take_photo）：界面倒计时 delaySeconds 秒后从摄像头原始画面抓一帧回传。
   * 超时 = 倒计时 + 抓拍余量（换分辨率 + 编码 + 上行几 MB）。
   */
  private requestClientPhoto(delaySeconds: number): Promise<ClientPhotoResultMessage> {
    const requestId = `photo_${randomUUID().slice(0, 8)}`;
    const timeoutMs = delaySeconds * 1_000 + TAKE_PHOTO_CAPTURE_TIMEOUT_MS;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.photoRequests.delete(requestId);
        resolve({ type: 'client.photo.result', requestId, status: 'timeout' });
      }, timeoutMs + 250);
      timer.unref?.();
      this.photoRequests.set(requestId, { resolve, timer });
      this.emit({ type: 'client.photo.request', requestId, delaySeconds, timeoutMs });
    });
  }

  private requestClientLocation(timeoutMs = 10_000): Promise<ClientLocationResultMessage> {
    const requestId = `loc_${randomUUID().slice(0, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.locationRequests.delete(requestId);
        resolve({ type: 'client.location.result', requestId, status: 'timeout', message: '浏览器定位请求超时。' });
      }, timeoutMs + 250);
      timer.unref?.();
      this.locationRequests.set(requestId, { resolve, timer });
      this.emit({ type: 'client.location.request', requestId, timeoutMs });
    });
  }

  // ── unit.tick + units 落库（每个分帧出的 unit 一拍） ──

  private currentLane(): InteractionLane {
    if (this.pendingToolCallTick) return 'tool_call';
    if (this.speaking) return 'speak';
    if (this.runningDelegations.size > 0) return 'think';
    return this.muted ? 'muted' : 'listen';
  }

  private onUnitFramed(unit: InputAppendEvent): void {
    const lane = this.currentLane();
    this.pendingToolCallTick = false;
    const interrupted = this.markInterrupt;
    this.markInterrupt = false;
    const unitIndex = this.unitOffset + unitIndexOf(unit.input_id);
    this.lastLogicalUnit = unitIndex;
    const now = Date.now();
    this.rotation.noteUnit(unitIndex);
    // 锁相参考：凑满本 unit 的上行块 + 切完后的余量 → 浏览器在凑满下一个 unit 的那一块之前抓帧（只在由上行块切出时带）
    const audioSeq = this.framingAudioSeq;
    let pendingSamples: number | undefined;
    if (audioSeq !== undefined) {
      try {
        pendingSamples = this.center.context.o5.bufferedSamples;
      } catch {
        pendingSamples = undefined;
      }
    }
    this.emit({
      type: 'unit.tick',
      unitIndex,
      lane,
      ...(interrupted ? { interrupted: true } : {}),
      ts: now,
      ...(audioSeq !== undefined && pendingSamples !== undefined ? { audioSeq, pendingSamples } : {}),
    });
    // 画面新鲜度：video 模式下本 unit 附的那一帧在切点时已经到了多久（还没收到过帧 = 黑帧占位，不记）
    if (this.mediaMode === 'video' && this.lastVideoFrameAt !== undefined) {
      try {
        this.center.context.metrics?.record({
          kind: METRIC_KIND.VIDEO_FRAME_AGE,
          value: Math.max(0, now - this.lastVideoFrameAt),
          refId: unit.input_id,
          ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
          ...(this.lastVideoFrameSource !== undefined ? { payload: { source: this.lastVideoFrameSource } } : {}),
        });
      } catch {
        // 旁路纪律：观测失败绝不反噬音频时钟
      }
    }
    // 录音旁路：unit 序号同步（utterances.unit_from/unit_to 归属）
    try {
      if (this.sessionId !== undefined) this.center.context.recording?.noteUnit(this.sessionId, unitIndex);
    } catch {
      // 旁路纪律
    }
    // 上行 RMS：指标（防盲调：全零上行在 metrics 里一眼可见）+ 用户出声时刻（会话切换的稳定边界判据）——
    // 同一次计算，旁路纪律 try/catch
    try {
      const rmsDb = float32Base64RmsDb(unit.input.audio);
      if (rmsDb > USER_VOICE_RMS_DB) {
        this.lastUserVoiceAt = now;
        this.rotation.noteUserSpeech(now);
      }
      this.center.context.metrics?.record({
        kind: METRIC_KIND.UPLINK_RMS,
        value: rmsDb,
        refId: unit.input_id,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      });
    } catch {
      // 旁路纪律：观测失败绝不反噬音频时钟
    }
    // units 表每 unit 一行（payload 只存小结构，绝不落媒体 base64）；generation = 这一拍属于本会话第几代连接
    try {
      this.center.context.sqlite.db
        .prepare(
          `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at, generation)
           VALUES (?, ?, ?, 'up', ?, ?, ?, ?, ?)`,
        )
        .run(
          this.sessionId ?? '',
          unit.input_id,
          unitIndex,
          JSON.stringify({ force_listen: unit.input.force_listen ?? false }),
          lane,
          interrupted ? 1 : 0,
          now,
          this.rotation.generation,
        );
    } catch {
      // 旁路纪律：落库失败绝不反噬音频时钟
    }
  }

  // ── 下行：o5 语义事件 → 浏览器帧 ──

  private onServerEvent(event: O5ServerEvent): void {
    if (this.stopping || this.backendClosed) return;
    if (this.handoff && !this.backendUp) return;
    if (event.type === 'response.unit.started') {
      for (const result of event.tool_events) {
        if (result.type === 'tool_result') this.handoffResults.consumeCall(this.internalToolCallId(result.tool_call_id));
      }
      for (const result of event.standalone_events ?? []) this.handoffResults.consumeEvent(result.event_id);
      if (!this.warmup) this.handoffResults.prune(this.handoffResults.watermark);
    }
    // 模型已经在出事件 = 会话已建立（兜底没发 session.created 的部署，免得一直显示「准备中」）
    if (!this.handoff && this.backendPhase !== 'ready' && !this.center.context.o5.requiresCreatedForAudio) this.setBackendPhase('ready');
    // 冷启动追帧中：每条 ACK（adapter 已先放行下一拍）后看积压追平没有，追平立即对外报就绪
    if (event.type === 'response.unit.committed' && this.catchUp !== undefined) this.noteCatchUpAck();
    if (this.livePilotAudio) {
      if (!this.liveSpeech.accept(event, this.cuaLiveSession?.busy === true)) return;
      if (event.type === 'response.spoken.delta' && this.cuaLiveSession?.chatMuted) {
        if (event.text) this.emit({ type: 'transcript.delta', role: 'assistant', text: event.text });
        return;
      }
      if (!this.liveSpeech.stale && this.speaking && (event.type === 'response.tool_call.begin' || event.type === 'response.tool_call.delta' ||
          event.type === 'response.tool_call.done')) this.onModelYield();
    }
    switch (event.type) {
      case 'response.spoken.delta': {
        // O5 的 turn_eos 可早于同一拍的 PCM，甚至要等下一拍 listen 后才收到。
        // 只补音频，不重开口播、不结算首响；否则下一拍 listen 会误触发让位并清空客户端队列。
        const closed = this.closedSpeech;
        if (closed?.generation === this.modelGeneration && event.unit_index !== undefined &&
            event.unit_index <= closed.through && event.text === '' && event.audio) {
          if (closed.acceptTail && event.unit_index > closed.after) {
            this.emitSpeechAudio(event.audio);
            if (this.sessionId !== undefined) this.center.context.recording?.endAssistantTurn(this.sessionId);
          } else this.noteResidualDropped(true, '');
          break;
        }
        // 打断后的残留：被打断回合还没收束前到达的口播（音频/文字）一律丢弃——用户已经听不到也不该再看到
        if (this.suppressResidual) {
          this.noteResidualDropped(event.audio !== undefined && event.audio !== '', event.text);
          break;
        }
        // 回填兜底只认「新开的 spoken turn」：回填常落在垫场口播（"我帮你查一下…"）还没念完的当口，
        // 垫场的后续 delta 不算"念了结果"——9-03 真机现场就是垫场 turn_eos 之后一直 listen 不念结论
        if (!this.speaking) {
          if (closed) closed.acceptTail = false;
          this.clearSpeakNudge();
          this.assistantTurn += 1; // 新回合：口播回合号随 audio.out / transcript.delta 下发
        }
        this.speaking = true;
        // 回合内首个 spoken.delta：补「说完→开口」总首响 span（turn-trace 内部每回合一次）
        this.center.context.turnTrace?.markFirstSpeak(this.sessionId);
        this.settlePendingSpeakMarks();
        if (event.text !== '') {
          this.emit({ type: 'transcript.delta', role: 'assistant', text: event.text, turn: this.assistantTurn });
          this.noteTitle(event.text, 'assistant');
          this.calcQuestion?.assistantText(event.text);
          if (this.sessionId !== undefined) {
            this.center.context.forkHub.publish({
              track: 'text',
              payload: { role: 'assistant', fullText: event.text, source: 'o5' },
              ts: Date.now(),
            });
          }
          // 录音旁路：spoken turn 文字聚合（text_source=model；带回合号，一个回合一行）
          try {
            if (this.sessionId !== undefined) this.center.context.recording?.feedAssistantText(this.sessionId, event.text, this.assistantTurn);
          } catch {
            // 旁路纪律
          }
        }
        if (event.audio) this.emitSpeechAudio(event.audio);
        break;
      }
      case 'response.spoken.end':
        if ((this.speaking || this.suppressResidual) && (event.reason === 'turn_eos' || event.reason === 'listen')) {
          const previous = this.closedSpeech;
          this.closedSpeech = event.unit_index === undefined ? undefined : {
            generation: this.modelGeneration,
            after: previous?.generation === this.modelGeneration ? previous.through : -1,
            through: event.unit_index,
            acceptTail: event.reason === 'turn_eos' && !this.suppressResidual,
          };
        }
        // 打断残留期：被打断回合以 listen / turn_eos 收束后，下一段口播才是新回合
        if (this.suppressResidual) {
          if (event.reason === 'listen' || event.reason === 'turn_eos') {
            this.suppressResidual = false;
            this.flushDeferredBackendInputs();
          }
          break;
        }
        // 只有 turn_eos 结束回合（slot_eos 仅 unit 内 slice 收束，speak 延续）
        if (event.reason === 'turn_eos') {
          this.speaking = false;
          this.flushDeferredBackendInputs();
          // 端到端回合闭合：completed（模型正常开口并收束）
          this.center.context.turnTrace?.endTurn(this.sessionId, 'completed');
          this.notifier?.kick(); // 模型说完：排队的后台通知可发
          this.proactive?.kick(); // 到点的主动进度同理
          this.calcQuestion?.assistantTurnEnded();
        } else if (event.reason === 'listen' && this.speaking) {
          // 让位：口播回合没有 turn_eos 就直接转 listen = 被用户插话打断后让出话轮（真机每 unit 一条
          // spoken.end；listen 语义是本 unit 在听、不产生口播，与 tts_pad「同一回合内的空拍」不同）
          this.onModelYield();
          this.calcQuestion?.assistantTurnEnded();
        }
        // 录音旁路：口播段只在回合真正结束时收——turn_eos、让位（没有 turn_eos 就转 listen）；slot_eos 只是本 unit 的
        // 片段结束（guidebook ch2：`<|spoken_slot_eos|>` 时 turn 未结束），不收，否则一拍一行、回放成一串碎气泡。
        // 用户打断在 interrupt() 里收；用户开口切段、会话结束由录音插件自己收
        if (event.reason !== 'slot_eos') {
          try {
            if (this.sessionId !== undefined) this.center.context.recording?.endAssistantTurn(this.sessionId);
          } catch {
            // 旁路纪律
          }
        }
        break;
      case 'response.tool_call.begin':
      case 'response.tool_call.delta':
        this.pendingToolArgs.add(event.tool_call_id);
        break;
      case 'response.tool_call.done':
        this.pendingToolArgs.delete(event.tool_call_id);
        this.handleToolCall(this.internalToolCallId(event.tool_call_id), event.name, event.args_raw);
        break;
      case 'response.tool_call.aborted':
        this.pendingToolArgs.delete(event.tool_call_id);
        this.handleToolCallAborted({ ...event, tool_call_id: this.internalToolCallId(event.tool_call_id) });
        break;
      // 模型思考流转发（与 transcript.delta 同信封；持久化按 type 落库，回放界面负责渲染）
      case 'response.think.begin':
      case 'response.think.end':
        this.emit({
          type: 'transcript.think',
          phase: event.type === 'response.think.begin' ? 'begin' : 'end',
          text: '',
          ...(event.unit_index !== undefined ? { unitIndex: this.unitOffset + event.unit_index } : {}),
        });
        break;
      case 'response.think.delta':
        this.emit({
          type: 'transcript.think',
          phase: 'delta',
          text: event.delta,
          ...(event.unit_index !== undefined ? { unitIndex: this.unitOffset + event.unit_index } : {}),
        });
        break;
      default:
        break; // begin/delta/committed：committed 已在 adapter 内消化
    }
    this.considerSessionRotation(event);
  }

  /**
   * 推进语音模型侧准备阶段（排队 → 准备中 → 就绪），有变化才下发；握手续体之前只记不发（续体发首个 active 状态时带上）。
   * 就绪后不再回退；服务端已关会话后不再变。排队进度（位置 / 队列长度 / 预计等待 / 编号）逐项合并：某条进度没带的项
   * 沿用上一条（queue_update 不带 ticket_id）；离开排队阶段即清空。进度没变（同位置同预计）不重复下发。
   */
  private setBackendPhase(phase: SessionBackendPhase, progress: WireQueueProgress = {}): void {
    if (this.backendClosed || this.backendPhase === 'ready') return;
    const next: WireQueueProgress = phase === 'queued' ? mergeQueueProgress(this.queueProgress, progress) : {};
    if (this.backendPhase === phase && sameQueueProgress(this.queueProgress, next)) return;
    this.backendPhase = phase;
    this.queueProgress = next;
    if (phase === 'ready') {
      this.readyGate?.ready();
      this.notifier?.kick(); // 排队等模型就绪的后台通知（开场回顾）此刻可发
      this.beginCatchUp();
    }
    if (this.backendUp && !this.stopping) this.emitState();
  }

  // ── 冷启动追帧（只改对外宣布就绪的时机，见 catchUp 字段） ──

  /** 就绪这一刻 ACK 冷启动缓冲里积压 ≥ CATCH_UP_GATE_MIN_UNITS 拍：开始追帧（先不对外报就绪）。没有积压时什么都不做。 */
  private beginCatchUp(): void {
    if (this.catchUp !== undefined || this.handoff) return;
    const units = this.center.context.o5.inputBacklogUnits;
    if (units < CATCH_UP_GATE_MIN_UNITS) return;
    const now = Date.now();
    const timer = setInterval(() => this.checkCatchUp(false), CATCH_UP_TICK_MS);
    timer.unref?.();
    this.catchUp = {
      startedAt: now,
      startUnits: units,
      units,
      deadline: now + this.center.catchUpReadyTimeoutMs,
      lagging: false,
      timer,
      acks: 0,
      shown: { units },
      unitsRise: 0,
      etaRise: 0,
    };
    this.recordWireNote('catch_up_start', { units, timeoutMs: this.center.catchUpReadyTimeoutMs });
  }

  /** 追帧中的每条 ACK（adapter 已先放行下一拍）：记一笔（估处理速度用），看积压追平没有。 */
  private noteCatchUpAck(): void {
    const catchUp = this.catchUp;
    if (catchUp === undefined) return;
    catchUp.acks += 1;
    catchUp.firstAckAt ??= Date.now();
    this.checkCatchUp(true);
  }

  /**
   * 追帧推进：积压 ≤ CATCH_UP_READY_MAX_UNITS → 结束并对外报就绪（保底后的 lagging 一并清掉）；保底到点还没追上 → 照报就绪、
   * 标 lagging（「比实时慢约 N 秒」的 N 积压变化 ≥ CATCH_UP_LAGGING_STEP_UNITS 才改）；其余按平滑规则更新显示值，变了才发一帧。
   * fromAck=true（每条 ACK 后）只判追平，不碰显示值——显示值只在 1 秒定时器里算。
   */
  private checkCatchUp(fromAck: boolean): void {
    const catchUp = this.catchUp;
    if (catchUp === undefined) return;
    if (this.stopping || this.backendClosed || !this.active || this.handoff) {
      this.endCatchUp(false);
      return;
    }
    catchUp.units = this.center.context.o5.inputBacklogUnits;
    if (catchUp.units <= CATCH_UP_READY_MAX_UNITS) {
      this.endCatchUp(true);
      return;
    }
    if (fromAck) return;
    if (!catchUp.lagging && Date.now() >= catchUp.deadline) {
      catchUp.lagging = true;
      catchUp.shown = { units: catchUp.units, lagging: true };
      this.recordWireNote('catch_up_timeout', { units: catchUp.units, waitedMs: Date.now() - catchUp.startedAt });
      this.emitState();
      return;
    }
    const next: CatchUpView = catchUp.lagging
      ? Math.abs(catchUp.units - catchUp.shown.units) >= CATCH_UP_LAGGING_STEP_UNITS
        ? { units: catchUp.units, lagging: true }
        : catchUp.shown
      : this.nextCatchUpView(catchUp);
    if (sameCatchUpView(next, catchUp.shown)) return;
    catchUp.shown = next;
    this.emitState();
  }

  /**
   * 追帧中下一拍的显示值：待处理拍数与剩余秒数都按「只降不升」平滑——原始值 ≤ 显示值就跟下去；比显示值大时连续
   * CATCH_UP_RISE_TICKS 拍才回升、每拍最多 +1（后端确实变慢时慢慢涨，不一跳好几秒）。剩余秒数估不出（ACK 太少 / 不在变少）时沿用上一次的。
   */
  private nextCatchUpView(catchUp: NonNullable<CoreInteractionDuplex['catchUp']>): CatchUpView {
    const smooth = (shown: number, raw: number, rise: 'unitsRise' | 'etaRise'): number => {
      if (raw <= shown) {
        catchUp[rise] = 0;
        return raw;
      }
      catchUp[rise] += 1;
      return catchUp[rise] >= CATCH_UP_RISE_TICKS ? shown + 1 : shown;
    };
    const units = smooth(catchUp.shown.units, catchUp.units, 'unitsRise');
    const rawEta = this.estimateCatchUpEta(catchUp);
    const shownEta = catchUp.shown.etaSeconds;
    const etaSeconds = rawEta === undefined ? shownEta : shownEta === undefined ? rawEta : smooth(shownEta, rawEta, 'etaRise');
    return { units, ...(etaSeconds !== undefined ? { etaSeconds } : {}) };
  }

  /**
   * 剩余秒数的原始估计：服务端每秒处理几拍按 ACK 时刻算（追帧以来第 1 条 ACK 到现在），减去上行每秒 1 拍得净消化速度，
   * 积压降到 CATCH_UP_READY_MAX_UNITS 要多久。ACK 不到 CATCH_UP_ETA_MIN_ACKS 条 / 净速度太慢估不出 → undefined。
   */
  private estimateCatchUpEta(catchUp: NonNullable<CoreInteractionDuplex['catchUp']>): number | undefined {
    if (catchUp.acks < CATCH_UP_ETA_MIN_ACKS || catchUp.firstAckAt === undefined) return undefined;
    const spanSec = (Date.now() - catchUp.firstAckAt) / 1000;
    if (spanSec < 0.5) return undefined;
    const netPerSec = (catchUp.acks - 1) / spanSec - 1;
    if (netPerSec < 0.1) return undefined;
    return Math.max(1, Math.ceil((catchUp.units - CATCH_UP_READY_MAX_UNITS) / netPerSec));
  }

  /** 结束追帧：announce=true 时立即下发一帧（此时 backendPhase 照实报 ready、不再带 catchUp）。 */
  private endCatchUp(announce: boolean): void {
    const catchUp = this.catchUp;
    if (catchUp === undefined) return;
    clearInterval(catchUp.timer);
    this.catchUp = undefined;
    this.recordWireNote('catch_up_done', {
      units: catchUp.units,
      waitedMs: Date.now() - catchUp.startedAt,
      ...(catchUp.lagging ? { lagging: true } : {}),
      ...(announce ? {} : { aborted: true }),
    });
    if (announce && this.backendUp && !this.stopping) this.emitState();
  }

  /**
   * 随 session.state 下发的追帧进度：原样带定时器上次算好的显示值（不在这里按瞬时积压重算——上下文用量等每拍一次的 emitState
   * 会绕过节流、让数字来回跳）。会话切换中 / 内部还没就绪时不带。
   */
  private catchUpShown(): CatchUpView | undefined {
    const catchUp = this.catchUp;
    if (catchUp === undefined || this.backendPhase !== 'ready' || this.handoff) return undefined;
    return catchUp.shown;
  }

  /** 正常口播和异步尾音共用下发、伴读时钟和录音路径。 */
  private emitSpeechAudio(audio: string): void {
    try {
      const pcm16 = float32Base64ToPcm16(audio);
      this.emit({
        type: 'audio.out',
        pcm: Buffer.from(pcm16).toString('base64'),
        sampleRate: OUTPUT_SAMPLE_RATE,
        turn: this.assistantTurn,
      });
      this.readingCompanion?.noteAudio(pcm16.length, OUTPUT_SAMPLE_RATE);
      if (this.sessionId !== undefined) this.center.context.recording?.feedAssistantAudio(this.sessionId, pcm16, this.assistantTurn);
    } catch {
      // 形状异常的音频帧丢弃
    }
  }

  /** 模型被插话后让位：speaking 复位、回合记 interrupted、浏览器清掉已缓冲的口播（同用户打断的下行语义）。 */
  private onModelYield(): void {
    this.speaking = false;
    this.flushDeferredBackendInputs();
    this.center.context.turnTrace?.endTurn(this.sessionId, 'interrupted');
    this.markInterrupt = true; // 下一拍 unit.tick 打标
    this.recordWireNote('turn_yield', { turn: this.assistantTurn });
    // 录音侧的口播段由 spoken.end 分支随后收束（listen 也走那里），这里不重复收
    this.emitState({ interrupted: true, interruptedTurn: this.assistantTurn });
  }

  /** after_spoken 模式下，口播未结束时不把后台内容送进 O5。 */
  private get delayingBackendInputs(): boolean {
    return !this.livePilotAudio && this.center.config.backendInjectionTiming === 'after_spoken' && (this.speaking || this.suppressResidual);
  }

  private queueBackendStandalone(text: string, origin?: StandaloneOrigin, shouldSend?: () => boolean): boolean {
    if (!this.delayingBackendInputs) return false;
    this.deferredBackendInputs.push({ kind: 'standalone', generation: this.modelGeneration, text, origin, shouldSend });
    this.recordWireNote('backend_injection_queued', { kind: 'standalone', origin, chars: Array.from(text).length });
    return true;
  }

  private flushDeferredBackendInputs(): void {
    if (this.delayingBackendInputs || this.stopping || !this.backendUp || this.backendClosed || this.handoff) return;
    for (const input of this.deferredBackendInputs.splice(0)) {
      if (input.generation !== this.modelGeneration) continue;
      try {
        if (input.kind === 'standalone') {
          if (input.shouldSend !== undefined && !input.shouldSend()) continue;
          this.center.context.o5.sendStandalone(input.text, input.origin);
        } else {
          this.backfill(input.toolCallId, input.result, input.startedAt, input.status, input.metric, input.closeKind, input.onDelivered);
        }
      } catch {
        this.recordWireNote('backend_injection_dropped', { kind: input.kind, toolCallId: input.kind === 'tool_result' ? input.toolCallId : undefined });
      }
    }
    this.flushHandoffResults();
  }

  /** 打断残留丢弃记账（wire 台账对账用：被打断回合还冒出了多少口播）。 */
  private noteResidualDropped(hasAudio: boolean, text: string): void {
    this.recordWireNote('residual_dropped', {
      turn: this.assistantTurn,
      audio: hasAudio,
      ...(text !== '' ? { text: text.slice(0, 40) } : {}),
    });
  }

  // ── 管道台账：检出 / 放弃 / 停止 / 会话结束 ──

  /** 检出前台调用：开管道；重复下发或已被放弃的 id 不再执行（记账）。 */
  private openPipe(toolCallId: string, name: string): boolean {
    if (this.pipes.open(toolCallId, name)) return true;
    this.recordWireNote('tool_call_ignored', {
      toolCallId,
      name,
      reason: this.pipes.get(toolCallId)?.closedAs === 'aborted' ? 'aborted' : 'duplicate',
    });
    return false;
  }

  /**
   * 模型放弃了一个工具调用（两种 wire 形态归一，见 o5-adapter wire-dialect）：
   * - 参数流没闭合（stage=args，从未检出）：不执行、不回填，登记墓碑并在 tool_call_log 留一行 aborted/invalid；
   * - 已检出、正在执行：台账闭合为 aborted（此后绝不回填），前台直调工具经取消闸中断；
   *   delegate_task 调用从任务摘除——**不自动取消任务**（用户可能仍要结果）；该任务已无开放管道时结果只进界面，
   *   并下发 delegation.update 说明「前台已不再等待此结果」（interaction.cancelOnAbort 打开时改为停止任务）。
   */
  /** get_current_time 的结果（直调与写坏格式后的补救共用）。 */
  private currentTimeResult(now = new Date()): { iso: string; local: string; timezone: string; utc_offset: string } {
    return {
      iso: now.toISOString(),
      local: new Intl.DateTimeFormat(this.locale, { timeZone: this.timezone, dateStyle: 'full', timeStyle: 'long' }).format(now),
      timezone: this.timezone,
      utc_offset: formatUtcOffset(this.utcOffsetMinutes),
    };
  }

  /**
   * 模型写坏了无参数工具的调用格式（2026-12-07 真机：`<function name="get_current_time"></param></function>`，
   * 多一个没有开头的 </param>，语音模型服务端 XML 反序列化失败、调用被作废）——无参数工具的参数本来就没有内容，照样执行，
   * 结果经 standalone 通知补给模型（**绝不**往被作废的 tool_call_id 回填：服务端不一定还认这个 id，无主回填会被掐会话，§14.8）。
   * 只在 coding 前台会话、只对 get_current_time、且该工具在本会话工具面里时做；通道不可用返回 undefined（照常记作废）。
   * 返回补给模型的那句话。
   */
  private recoverMalformedToolCall(event: ResponseToolCallAbortedEvent): string | undefined {
    if (this.surface !== 'coding' || event.stage !== 'args' || event.name !== 'get_current_time') return undefined;
    if (!this.enabledToolNames.has('get_current_time') || !/O5ToolDeserializeError|invalid_tool_arguments/.test(event.reason)) return undefined;
    const now = new Date();
    const en = /^en\b/i.test(this.locale);
    const local = new Intl.DateTimeFormat(en ? 'en-US' : 'zh-CN', {
      timeZone: this.timezone,
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(now);
    const text = en
      ? `It is now ${local} (${this.timezone}). The time lookup just failed; this is the current time — tell the user.`
      : `现在是 ${local}（${this.timezone}）。刚才查时间的调用没成功，这是查到的时间，直接告诉用户。`;
    const accepted = this.notifier?.notify(text, 'notice', { dedupeKey: `tool-recover:${event.tool_call_id}`, maxChars: 160 }) ?? false;
    this.recordWireNote('foreground_tool_recovered', { toolCallId: event.tool_call_id, name: event.name, accepted });
    return accepted ? text : undefined;
  }

  /** coding 前台：前台工具调用（不含 delegate_task）的开始 / 收尾下发给界面（对话记录里出一行）。 */
  private emitForegroundTool(
    toolCallId: string,
    name: string,
    status: ForegroundToolStatus,
    detail: { args?: string; result?: string; reason?: string } = {},
  ): void {
    if (this.surface !== 'coding' || name === 'delegate_task' || name === '') return;
    const clip = (text: string | undefined): string | undefined => {
      const trimmed = text?.replace(/\s+/g, ' ').trim();
      if (trimmed === undefined || trimmed === '' || trimmed === '{}') return undefined;
      return trimmed.length > 200 ? `${trimmed.slice(0, 199)}…` : trimmed;
    };
    const args = clip(detail.args);
    const result = clip(detail.result);
    const reason = clip(detail.reason);
    this.emit({
      type: 'foreground.tool',
      toolCallId,
      name,
      status,
      ...(args !== undefined ? { args } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ts: Date.now(),
    });
  }

  private handleToolCallAborted(event: ResponseToolCallAbortedEvent): void {
    const toolCallId = event.tool_call_id;
    const outcome = this.pipes.abort(toolCallId, event.name ?? '');
    if (outcome.previous === 'closed') return; // 结果已回填后才到的放弃：无事可做
    const recovered = this.recoverMalformedToolCall(event);
    this.emitForegroundTool(toolCallId, event.name ?? '', recovered !== undefined ? 'recovered' : 'aborted', {
      ...(recovered !== undefined ? { result: recovered } : {}),
      reason: event.reason,
    });
    if (outcome.previous === 'unknown') {
      this.insertToolLog(toolCallId, event.name ?? '', '', event.reason === 'aborted' ? 'aborted' : 'invalid');
      this.updateToolLog(toolCallId, event.reason === 'aborted' ? 'aborted' : 'invalid', event.reason, 0, 'aborted');
      return;
    }
    const entry = outcome.entry;
    const elapsed = Date.now() - entry.openedAt;
    this.updateToolLog(toolCallId, 'aborted', `模型放弃（${event.reason}）`, elapsed, 'aborted');
    this.center.context.turnTrace?.addSpan(this.sessionId, `tool:${entry.name}`, entry.openedAt, elapsed, {
      status: 'aborted',
      toolCallId,
    });
    if (entry.name === 'delegate_task') this.detachDelegationCall(toolCallId);
  }

  /** 委派调用被放弃：从任务摘除；任务已无前台管道 → 结果只进界面（或按 cancelOnAbort 停止任务）。 */
  private detachDelegationCall(toolCallId: string): void {
    const brain = this.center.context.brain;
    const taskId = brain.taskIdForToolCall(this.sessionId, toolCallId);
    if (taskId === undefined) return;
    const remaining = brain.detachPipe(taskId, toolCallId);
    const task = brain.observe(taskId);
    if (remaining !== 0 || task === undefined) return;
    if (task.status !== 'pending' && task.status !== 'running' && task.status !== 'waiting_tool' && task.status !== 'paused') return;
    if (this.center.config.cancelOnAbort) {
      brain.cancel(taskId, { reason: 'model_abort' });
      return;
    }
    this.emit({
      type: 'delegation.update',
      delegationId: taskId,
      status: 'running',
      summary: '前台已不再等待此结果',
      frontDetached: true,
      ts: Date.now(),
    });
  }

  /**
   * 本会话任务开始停止（brain.task.cancelling，含总超时）：立即下发「正在停止…」并闭合前台管道——
   * 只有**最新**那条开放管道出声（口头取消回一句带任务简称的确认、停止按钮/前台放弃回契约字面量
   * 「后台任务已取消。」、超时说明时间不够），其余开放管道回【忽略】（无事实，避免前台连念两遍）。
   * 每个调用仍恰好闭合一次：之后 cancelled/failed 落定时这些管道已闭合，收口回填自动跳过。
   */
  private onTaskCancelling(message: BusMessage): void {
    const taskId = message.body_ref;
    if (taskId === undefined || this.sessionId === undefined) return;
    const task = this.center.context.brain.observe(taskId);
    // 子任务（run_subtask）对外隔离：没有前台管道、对话页不出任务卡，停止只经父任务收口
    if (task === undefined || task.sessionId !== this.sessionId || task.parentTaskId !== undefined) return;
    const reason = task.cancelReason ?? 'user_stop';
    this.emit({
      type: 'delegation.update',
      delegationId: taskId,
      status: 'cancelling',
      summary: message.summary.slice(0, DELEGATION_SUMMARY_CHARS),
      cancelReason: reason,
      ...(task.frontDetached === true ? { frontDetached: true } : {}),
      ts: Date.now(),
    });
    const spoken = cancelSpokenNotice(reason, task.request);
    if (spoken === undefined) return; // 会话结束 / 重启：无活连接可回填
    // 工具日志与任务终态同口径：被停下（停止按钮 / 口头取消 / 前台放弃）记 cancelled（界面「已停止」），
    // 总超时落 failed(timeout)；回填原文（停止原因的说法）照写。契约字面量「后台任务已取消。」小脑按原文识别，不加尾行；
    // 口头取消 / 超时的说法尾部加一行「后台现状」（点名停的是哪个、并入的要求随它结束、还剩哪些任务）
    const text = spoken === TASK_CANCELLED_BACKFILL_NOTICE ? spoken : `${spoken}\n${this.backgroundStateLine(task, '已停止')}`;
    this.closeTaskPipes(taskId, task.toolCallId, text, reason === 'timeout' ? 'failed' : 'cancelled', 'cancel_notice');
  }

  /**
   * 回填尾部的一行「后台现状」：这次结束的是哪个任务（并入它的追加要求随它一起结束——前台没有这句会把并进来的那句当成
   * 另一个还在跑的任务）、本会话还有没有别的任务在进行（没有就明说，前台不再凭记忆说「还有一个在处理中」）。
   * 只给事实、不替前台组织口播；【后台现状】是内部标记（同【忽略】/【追加指令】口径），前台不念标记本身。
   */
  private backgroundStateLine(task: DelegateTask, outcome: '已完成' | '已失败' | '已停止'): string {
    const brain = this.center.context.brain;
    const nameOf = (request: string): string => {
      const short = shortTaskName(request);
      if (short !== '') return short;
      const characters = Array.from(request.trim());
      return characters.length <= 12 ? characters.join('') : characters.slice(0, 12).join('');
    };
    const merged = brain
      .pipesOf(task.id)
      .filter((pipe) => pipe.appended === true && pipe.message.trim() !== '')
      .map((pipe) => `『${nameOf(pipe.message)}』`);
    const remaining = this.sessionId !== undefined ? brain.activeTasks(this.sessionId).filter((item) => item.id !== task.id) : [];
    const mergedNote = task.unappliedFollowUps
      ? `（有 ${task.unappliedFollowUps} 条追加指令未及生效）`
      : merged.length === 0 ? '' : `（并入它的要求 ${merged.join('')} 也随它${outcome === '已完成' ? '一起处理了' : '一起结束，没做成'}）`;
    const rest =
      remaining.length === 0
        ? '现在没有进行中的后台任务。'
        : `还在进行的后台任务：${remaining.map((item) => `『${nameOf(item.request) || '未命名'}』`).join('')}（${remaining.length} 个）。`;
    return `【后台现状】『${nameOf(task.request) || '这个任务'}』${outcome}${mergedNote}；${rest}`;
  }

  /**
   * 收口一个任务名下仍开放的全部前台管道：最新一条回 text，其余回【忽略】（红线 §14.9：每个调用恰好闭合一次，
   * 【忽略】不含事实）。已闭合 / 已放弃的管道跳过，不重复回填。
   */
  private closeTaskPipes(
    taskId: string,
    firstToolCallId: string | undefined,
    text: string,
    status: ToolLogStatus,
    kind: PipeCloseKind,
  ): void {
    const open = this.openPipesOfTask(taskId, firstToolCallId);
    const latest = open[open.length - 1];
    for (const id of open) {
      const startedAt = this.pipes.get(id)?.openedAt ?? Date.now();
      if (id === latest) this.backfill(id, text, startedAt, status, { name: 'delegate_task', refId: taskId }, kind);
      else this.backfill(id, PIPE_IGNORE_ACK, startedAt, 'done', { name: 'delegate_task', refId: taskId }, 'ignore');
    }
  }

  /**
   * 任务名下仍开放的前台管道（按检出先后：首调用在前、最新追加在后）。会话已结束、选了「让后台做完」时，
   * 等着补记最终结论的调用（keptToolCalls）也算——收口照常分「最新一条出声、其余【忽略】」，backfill 里只落日志。
   */
  private openPipesOfTask(taskId: string, firstToolCallId: string | undefined): string[] {
    const ids = [
      ...(firstToolCallId !== undefined ? [firstToolCallId] : []),
      ...this.center.context.brain.pipesOf(taskId).map((pipe) => pipe.toolCallId),
    ];
    const unique = [...new Set(ids)].filter((id) => this.pipes.isOpen(id) || this.keptToolCalls.has(id));
    return unique.sort((a, b) => (this.pipes.get(a)?.openedAt ?? 0) - (this.pipes.get(b)?.openedAt ?? 0));
  }

  /** 会话结束（cleanups 里调用，先于 stop() 停止任务）：开放调用闭合为 session_gone，工具日志收口。 */
  private closePipesOnSessionEnd(): void {
    const now = Date.now();
    for (const entry of this.pipes.closeAll(now)) {
      // 「让后台做完」的任务名下的调用：任务终态时补记最终结论（只落日志），这里不收口状态；
      // 送达方式此刻就定了——会话已关，之后的结论不会再送达 O5
      if (this.keptToolCalls.has(entry.toolCallId)) {
        this.markToolLogCloseKind(entry.toolCallId, 'session_gone');
        continue;
      }
      // 在途调用收口成一条终态记录（cancelled：界面显示「被打断」，不是失败）；挂在后台任务上的委派调用
      // 用停止原因的说法（任务随会话停止），其余前台工具说明未回填。之后迟到的结果被台账拒收，不再写新记录
      const ownedByTask = this.isTaskOwnedPipe(entry);
      this.updateToolLog(
        entry.toolCallId,
        'cancelled',
        ownedByTask ? CANCEL_ERROR_NOTICES.session_end : '会话已结束，未回填',
        now - entry.openedAt,
        'session_gone',
      );
    }
    // 上一代连接留下、等任务终态补记结论的委派调用（切换时记为 rotated）：会话停止（不「让后台做完」）时任务随会话取消、
    // 回填订阅已注销，这里收口成 cancelled 终态，不留 running
    if (!this.keepingBackground) {
      for (const id of [...this.keptToolCalls]) {
        const entry = this.pipes.get(id);
        if (entry?.closedAs !== 'rotated') continue;
        this.keptToolCalls.delete(id);
        this.updateToolLog(id, 'cancelled', CANCEL_ERROR_NOTICES.session_end, now - entry.openedAt);
      }
    }
  }

  // ── 工具调用：delegate_task → brain → 回填闭环 ──

  private handleToolCall(toolCallId: string, name: string, argsRaw: string): void {
    const ctx = this.center.context;
    // 管道台账：全部前台调用检出一次；重复下发的 done / 已被模型放弃的调用不再执行（恰好闭合一次）
    if (!this.openPipe(toolCallId, name)) return;
    // 前台调了 delegate_task（任何形态，含被停用 / 参数错的）：用户刚问的进度视为前台已处理，撤掉兜底窗口
    if (name === 'delegate_task') this.progressQuestion?.frontendQueried();
    this.calcQuestion?.toolCalled(name, argsRaw);
    const startedAt = Date.now();
    // 回合 trace 补桩：「说完→tool_call 检出」detect span（无 VAD 锚时以此刻兜底开回合）
    ctx.turnTrace?.markToolCall(this.sessionId, name, startedAt);
    this.pendingToolCallTick = true;
    this.insertToolLog(toolCallId, name, argsRaw, 'running');
    this.emitForegroundTool(toolCallId, name, 'running', { args: argsRaw });
    // 评测 / 运行档位总闸：屏蔽后台的档位里，不在本回路工具面的调用（含幻觉出来的 delegate_task、未开放的标准工具、
    // 未注册的名字）一律回填 backend_disabled 并记 foreground_tool_rejected；full 模式保持原行为（下面按工具名各自处置）
    if (this.backendOff && !this.enabledToolNames.has(name)) {
      this.rejectForegroundTool(toolCallId, name, startedAt);
      if (name === 'delegate_task') this.emitDelegationAction({ toolCallId, action: 'rejected', detail: 'backend_off', ts: Date.now() });
      return;
    }
    // 选配给前台直调的后台工具（profile.frontendTools，任何 mode）：直接执行，不经后台 LLM
    if (this.directToolNames.has(name)) {
      this.executeDirectTool(toolCallId, name, argsRaw, startedAt);
      return;
    }
    if (FOREGROUND_TOOLS.some((tool) => tool.function.name === name) && !this.enabledToolNames.has(name)) {
      this.backfill(toolCallId, `[已停用] ${name} 未向当前前台会话开放。`, startedAt, 'failed', {
        name,
        refId: toolCallId,
      });
      if (name === 'delegate_task') this.emitDelegationAction({ toolCallId, action: 'rejected', detail: 'disabled', ts: Date.now() });
      return;
    }
    // Intercept before the ordinary Brain delegate_task parser. A CUA queue command
    // must never create a general background task, even on invalid input.
    if (this.surface === 'cua' && (this.cuaLiveSession?.speechStart || ctx.cua?.route === 'livepilot')) {
      if (name === 'delegate_task' && this.enabledToolNames.has(name)) {
        void this.handleCuaLiveTool(toolCallId, name, argsRaw, startedAt);
      } else this.rejectForegroundTool(toolCallId, name, startedAt);
      return;
    }
    // 桌宠「指令操作」（surface=cua，O5 freefall 路线）：O5 直接调 act / find / check / say / draw，
    // 交给 ctx.cua 的 live 会话定位与执行，结果 JSON 原样回填
    if (this.surface === 'cua' && ctx.cua !== undefined && (CUA_LIVE_TOOL_NAMES as readonly string[]).includes(name)) {
      void this.handleCuaLiveTool(toolCallId, name, argsRaw, startedAt);
      return;
    }
    if (name === 'delegate_task') {
      const { message, taskId, after, query, agent } = parseDelegateArgs(argsRaw);
      // 查询形态：不带 message、只带 task_id/after（用户追问进度）——只读，不建任务；回一句可口播的进度话
      if (query === true) {
        this.answerProgressQuery(toolCallId, name, startedAt, taskId, after);
        return;
      }
      if (message === '') {
        this.backfill(
          toolCallId,
          '参数错误：没有收到具体任务内容，请提供非空 message（查进度则只带 task_id，不要带 message）。',
          startedAt,
          'failed',
          { name, refId: toolCallId },
        );
        this.emitDelegationAction({ toolCallId, action: 'rejected', detail: 'empty', ts: Date.now() });
        return;
      }
      // 原话按专有名词纠错表改一遍（cloud code → Claude Code …）：改前原话附进上下文，台账照存原始参数
      const delegated = correctDelegationText(this.delegationInput(message), {
        config: ctx.configCenter,
        ...(ctx.traceLog !== undefined ? { traceLog: ctx.traceLog } : {}),
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        toolCallId,
      });
      // 后台模型只在前台明确调用 delegate_task 后启动；会话期间的 Fork 文字此前只被动缓存。
      void ctx.brain.warmup(this.sessionId);
      // 去向交给委派路由器：追加 / 新建并行任务 / 口头回答 / 取消 / 查进度（路由器关闭 = 旧的「追加到最新任务」）
      this.dispatchDelegation({
        toolCallId,
        name,
        startedAt,
        request: delegated.request,
        ...(delegated.context !== undefined ? { context: delegated.context } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
    } else if (name === 'delegation_control') {
      // 历史工具：已并入 delegate_task（查询形态），老 checkpoint 残留调用给指路回填
      this.backfill(toolCallId, JSON.stringify({ ok: false, error: '工具已停用，请使用 delegate_task（查进度只带 task_id）' }), startedAt, 'failed', { name, refId: toolCallId });
    } else if (name === 'web_search') {
      // 前后台共用 web_search 定义与自动降级实现。
      let searchArgs: unknown;
      try {
        searchArgs = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
      } catch {
        searchArgs = {};
      }
      ctx.brain
        .executeTool('web_search', searchArgs, {
          // 前台直调工具记为会话级（不挂「最新任务」：任务被停止时不该连带中断/归档前台搜索）
          taskId: this.frontTaskId('session'),
          ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
          ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
          surface: 'frontend',
          runtime: this.runtimeContext([]),
          // 本次调用的取消闸：模型放弃 / 会话结束时中断在途搜索
          signal: this.pipes.signalFor(toolCallId),
        })
        .then((result) => {
          // 模型已放弃该调用：结果与卡片都作废（台账会拒收回填，卡片也不再直出）
          if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
          this.backfill(toolCallId, result.spoken, startedAt, 'done', { name, refId: toolCallId });
          // 命中有展示价值的卡片才直出（coerceCard 归一化防御：坏卡/无卡不推帧）；会话级卡片不挂任务
          const card = coerceCard(result.card);
          if (card !== null) this.emit({ type: 'delegation.card', card, ts: Date.now() });
        })
        .catch((error) => {
          this.backfill(toolCallId, `[搜索失败] ${String(error).slice(0, 200)}`, startedAt, 'failed', {
            name,
            refId: toolCallId,
          });
        });
    } else if (name === 'calculate') {
      // 与后台 ReAct 共用同一个显式注册项；calculator worker 每次调用独立拉起并退出。
      // 设置页开关热生效（会话中途关掉，残留调用也不执行 worker）；例外：屏蔽后台的档位（frontend-only）强制开启了
      // 纯本地三件套，本会话工具面里有它就照常算——否则提示词写着能用、调用却回【已停用】
      if (!ctx.o5.config.calculateEnabled && !(this.backendOff && this.enabledToolNames.has(name))) {
        this.backfill(toolCallId, '[已停用] calculate 未向当前前台会话开放。', startedAt, 'failed', {
          name,
          refId: toolCallId,
        });
        return;
      }
      ctx.brain
        .executeTool(name, argsRaw, {
          taskId: this.frontTaskId('session'),
          ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
          ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
          surface: 'frontend',
          runtime: this.runtimeContext([]),
          signal: this.pipes.signalFor(toolCallId),
        })
        .then((result) => {
          this.backfill(toolCallId, result.spoken, startedAt, 'done', { name, refId: toolCallId });
        })
        .catch((error) => {
          this.backfill(toolCallId, `[工具失败] calculate：${String(error).slice(0, 200)}`, startedAt, 'failed', {
            name,
            refId: toolCallId,
          });
        });
    } else if (name === 'get_current_time') {
      this.backfill(toolCallId, JSON.stringify(this.currentTimeResult()), startedAt, 'done', { name, refId: toolCallId });
    } else if (name === 'get_client_location') {
      this.requestClientLocation()
        .then((result) => {
          this.backfill(toolCallId, JSON.stringify(withLocationFallback(result, ctx.o5.config.locationFallback)), startedAt, 'done', {
            name,
            refId: toolCallId,
            logResult: JSON.stringify({ status: result.status, location: '[redacted]' }),
          });
        })
        .catch((error) => {
          this.backfill(toolCallId, JSON.stringify({ status: 'unavailable', message: String(error) }), startedAt, 'failed', {
            name,
            refId: toolCallId,
          });
        });
    } else if (name === 'card_event') {
      // 保留 O5 主动调用能力；真实用户点选仍优先走浏览器 card.event 旁路。
      let eventArgs: unknown;
      try {
        eventArgs = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
      } catch {
        eventArgs = {};
      }
      ctx.brain
        .executeTool('card_event', eventArgs, {
          // 归属只认调用自带的 card_id（本会话的任务号）；否则会话级，不猜「最新任务」
          taskId: this.cardOwnerTaskId((eventArgs as { card_id?: unknown } | null)?.card_id),
          ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
          surface: 'frontend',
          runtime: this.runtimeContext([]),
          signal: this.pipes.signalFor(toolCallId),
        })
        .then((result) => {
          if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
          const card = coerceCard(result.card);
          if (card !== null) this.emit({ type: 'card.update', card, ts: Date.now() });
          this.backfill(toolCallId, result.spoken, startedAt, 'done', { name, refId: toolCallId });
        })
        .catch((error) => {
          this.backfill(toolCallId, `[工具失败] card_event：${String(error).slice(0, 200)}`, startedAt, 'failed', {
            name,
            refId: toolCallId,
          });
        });
    } else if (name === 'open_url') {
      void this.handleOpenUrl(toolCallId, name, argsRaw, startedAt);
    } else if (name === 'take_photo') {
      void this.handleTakePhoto(toolCallId, name, argsRaw, startedAt);
    } else if (isReadingCompanionForegroundTool(name)) {
      void this.handleReadingCompanionTool(toolCallId, name, argsRaw, startedAt);
    } else if (name === 'retrieve_memory') {
      void this.handleMemoryRetrieve(toolCallId, argsRaw, startedAt);
    } else if (name === 'map_search') {
      void this.handleMapSearch(toolCallId, name, argsRaw, startedAt);
    } else if (name === 'show_card') {
      // v2 两条互斥通路：{ card }=自产六型卡片（原路一字不动）；{ tool_call_id }=展示后台
      // 已备好的内容卡片（大段代码/改动/长文，2026-09-16 起并入 show_card，取代 show_content_block）。
      let rawArgs: unknown;
      try {
        rawArgs = argsRaw.trim() === '' ? null : JSON.parse(argsRaw);
      } catch {
        rawArgs = null;
      }
      const args = coerceShowCardArguments(rawArgs);
      if (args === null) {
        this.backfill(toolCallId, JSON.stringify({ status: 'rejected', reason: 'invalid_card' }), startedAt, 'done', {
          name,
          refId: toolCallId,
        });
      } else if (args.kind === 'card') {
        // 前台自产卡片记为会话级：调用本身不带任务号，不按「最新任务」猜归属（活动流按会话展示）
        this.emit({ type: 'delegation.card', card: args.card, ts: Date.now() });
        this.backfill(toolCallId, JSON.stringify({ status: 'shown' }), startedAt, 'done', { name, refId: toolCallId });
      } else if (this.backendOff) {
        // 屏蔽后台的档位：`{tool_call_id}` 形态依赖后台产出的内容块，本回路不存在——按后台硬拒回填
        this.rejectForegroundTool(toolCallId, name, startedAt);
      } else {
        // 展示后台已备好的内容卡片：按产出它的 delegate_task 调用 id 反查已存块并下发（六型卡片逻辑不动）。
        this.showBlockByToolCall(args.toolCallId, toolCallId, startedAt, name);
      }
    } else {
      // 动态前台工具：仅会出现在新会话 init 的已审核+frontend 开启清单中。
      // 未注册名字通常来自旧 checkpoint 的历史卡片函数（hint/list/weather 等）；
      // 只确认收到，不把幻觉出来的名字交给动态执行器。
      const dynamicTool = ctx.toolRegistry?.get(name);
      if (dynamicTool === undefined) {
        this.backfill(toolCallId, JSON.stringify({ status: 'ok' }), startedAt, 'done', { name, refId: toolCallId });
        return;
      }
      let dynamicArgs: unknown;
      try {
        dynamicArgs = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
      } catch {
        dynamicArgs = {};
      }
      ctx.brain
        .executeTool(name, dynamicArgs, {
          taskId: this.frontTaskId('session'),
          ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
          ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
          surface: 'frontend',
          runtime: this.runtimeContext([]),
          signal: this.pipes.signalFor(toolCallId),
        })
        .then((result) => this.backfill(toolCallId, result.spoken, startedAt, 'done', { name, refId: toolCallId }))
        .catch((error) =>
          this.backfill(toolCallId, `[工具失败] ${name}：${String(error).slice(0, 200)}`, startedAt, 'failed', {
            name,
            refId: toolCallId,
          }),
        );
    }
  }

  /**
   * 档位总闸的硬拒回填：{"status":"unavailable","reason":"backend_disabled"}（每个 tool_call_id 恰好闭合一次，走同一条
   * backfill 路径），指标 foreground_tool_rejected + wire 台账留痕。full 模式永不走到这里。
   */
  private rejectForegroundTool(toolCallId: string, name: string, startedAt: number): void {
    this.recordWireNote('foreground_tool_rejected', {
      toolCallId,
      name,
      reason: BACKEND_DISABLED_REASON,
      profile: this.profile.name,
      mode: this.profile.mode,
    });
    try {
      this.center.context.metrics?.record({
        kind: METRIC_KIND.FOREGROUND_TOOL_REJECTED,
        value: 1,
        refId: toolCallId,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        payload: { name, reason: BACKEND_DISABLED_REASON, ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}) },
      });
    } catch {
      // 旁路纪律：插桩失败不影响回填
    }
    this.backfill(toolCallId, BACKEND_DISABLED_BACKFILL, startedAt, 'failed', { name, refId: toolCallId });
  }

  /**
   * frontendTools 直调（任何 mode）：brain.executeTool(surface=frontend)，不建任务、不进后台 ReAct。
   * 回填与动态工具同一条路（spoken ≤2048B 由执行器截断，更长的由适配器切 delta/done）；card 结果照 card_event 分支发 card.update；
   * 登记了内容块的结果直接上屏（content.block）并在回填尾部注明「完整内容已在屏幕上」；失败回填「[工具失败] name：…」。
   */
  private executeDirectTool(toolCallId: string, name: string, argsRaw: string, startedAt: number): void {
    const ctx = this.center.context;
    ctx.brain
      .executeTool(name, parseDirectToolArgs(argsRaw), {
        // 会话级归属（不挂「最新任务」）：与 web_search / 动态工具分支同口径
        taskId: this.frontTaskId('session'),
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
        surface: 'frontend',
        runtime: this.runtimeContext([]),
        signal: this.pipes.signalFor(toolCallId),
      })
      .then((result) => {
        // 模型已放弃该调用：结果与卡片都作废（台账会拒收回填，卡片也不再直出）
        if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
        const card = coerceCard(result.card);
        if (card !== null) this.emit({ type: 'card.update', card, ts: Date.now() });
        const shown = this.showDirectToolBlock(result.contentBlockId, toolCallId);
        this.backfill(toolCallId, directToolBackfillText(result, shown), startedAt, 'done', { name, refId: toolCallId });
      })
      .catch((error) => {
        this.backfill(toolCallId, `[工具失败] ${name}：${String(error).slice(0, 200)}`, startedAt, 'failed', {
          name,
          refId: toolCallId,
        });
      });
  }

  /** 直调工具登记的内容块直接上屏（受 interaction.contentBlockAutoShow）；返回是否真的下发了。旁路纪律：失败不影响回填。 */
  private showDirectToolBlock(contentBlockId: string | undefined, toolCallId: string): boolean {
    if (contentBlockId === undefined || !this.center.config.contentBlockAutoShow) return false;
    try {
      const store = this.center.context.contentBlocks;
      if (store === undefined) return false;
      const record: ContentBlockRecord | null = store.bindToToolCall(contentBlockId, toolCallId) ?? store.get(contentBlockId);
      if (record === null) return false;
      this.emit({ type: 'content.block', toolCallId: record.toolCallId ?? toolCallId, seq: record.seq, block: record.block, ts: Date.now() });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * map_search 前台工具（o5-adapter.mapSearchEnabled 开关管）：HTTP 调用、参数解析、组卡全在 services/amap-client.ts
   * （与后台同名工具共用；配了自建网关走 Bearer，否则直连 restapi.amap.com）。
   * - 地点结果：照旧回填 { status, count, card }，由前台模型把 card 交给 show_card（checkpoint 训练的顺序）；
   * - 路线结果：折线点多、塞不进 2KB 回填，这里直接推 delegation.card 上屏（会话级，与前台 web_search 直出同口径），
   *   回填只给距离 / 用时摘要，并告诉模型卡片已在屏幕上、不要再调 show_card。
   * Key 读 interaction.amapWebApiKey（与 amapJs* 同一配置面）；未配置时回「未配置」提示而不是报错。
   */
  /**
   * 用户最近发来的那条链接（open_url 不填 url 时的回落）：从 Fork text 轨的被动缓存里倒着找用户说/打的话，
   * 取最后一个 http / https 地址。打字（source=typed）与转写都算——转写里一般没有完整地址，不额外区分。
   */
  private recentUserUrl(): string | undefined {
    for (let index = this.observedText.length - 1; index >= 0; index -= 1) {
      const item = this.observedText[index];
      if (item === undefined || item.role !== 'user') continue;
      const matches = item.text.match(/https?:\/\/[^\s「」『』"'<>，。、）)]+/g);
      const last = matches?.[matches.length - 1];
      const parsed = last !== undefined ? parseHttpUrl(last) : undefined;
      if (parsed !== undefined) return parsed;
    }
    return undefined;
  }

  /**
   * open_url：把用户给的地址交给持有窗口的默认浏览器打开（桌面版 → /app/open-external；浏览器 → 新标签页）。
   * 只放行 http / https（其它协议不下发帧、直接回 unavailable）；回填里如实带状态，模型据此确认或说明，
   * 不要假称已经打开。本工具不读网页内容——要正文走 web_search / delegate_task（提示词里也这么写）。
   */
  private async handleOpenUrl(toolCallId: string, name: string, argsRaw: string, startedAt: number): Promise<void> {
    let raw: unknown;
    try {
      raw = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
    } catch {
      this.backfill(toolCallId, '[参数错误] open_url 参数不是合法 JSON', startedAt, 'failed', { name, refId: toolCallId });
      return;
    }
    const rawUrl = (raw as { url?: unknown } | null)?.url;
    const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    // url 留空（推荐用法）或填得不对 → 回落到用户最近发来的那条链接：
    // v4 真机实测，参数里带 & 的工具调用会被服务端的 XML 反序列化打回（O5ToolDeserializeError），
    // 而用户发来的链接恰恰常带 query（?a=1&b=2）——所以常规路径是模型不填、CPM-o Desktop 自己认。
    const fromArgs = parseHttpUrl(candidate);
    const target = fromArgs ?? this.recentUserUrl();
    if (target === undefined) {
      this.backfill(
        toolCallId,
        JSON.stringify({
          status: 'unavailable',
          message:
            candidate === ''
              ? '最近没有用户发来的链接可打开；请让用户把要打开的地址发给你（或你自己有完整 http / https 地址时填进 url）。'
              : 'url 不是完整的 http / https 地址，也没有用户最近发来的链接可回落。',
        }),
        startedAt,
        'failed',
        { name, refId: toolCallId },
      );
      return;
    }
    try {
      const result = await this.requestClientOpenUrl(target);
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      this.backfill(
        toolCallId,
        JSON.stringify({
          status: result.status,
          url: target,
          ...(result.message !== undefined ? { message: result.message } : {}),
          // 回执里每次都说清边界：真机实测光靠工具描述 / 路由提示词挡不住「把这个文档整理成摘要」误调 open_url，
          // 模型还会接着说「我这就去读」。这句让它在打开之后自己改走 delegate_task，而不是空口承诺。
          ...(result.status === 'opened'
            ? { note: '只是在用户的浏览器里打开了这个页面，你读不到里面的内容。用户要正文 / 摘要 / 总结 / 里面写了什么，请再用 delegate_task 交给后台去读。' }
            : {}),
        }),
        startedAt,
        result.status === 'opened' ? 'done' : 'failed',
        { name, refId: toolCallId },
      );
    } catch (error) {
      this.backfill(toolCallId, JSON.stringify({ status: 'unavailable', message: String(error).slice(0, 200) }), startedAt, 'failed', {
        name,
        refId: toolCallId,
      });
    }
  }

  /**
   * 浏览器伴读的会话接线：建本会话状态（垫量与前端 PcmPlayer 同口径），订阅扩展事件（会话结束退订）。
   * 用户点气泡的注入只走前台通知器（standalone，通道不可用时通知器自己丢弃）——绝不退化成 tool_result（红线 §14.8）。
   */
  private attachReadingCompanion(): void {
    const ctx = this.center.context;
    const config = this.center.config;
    const foreground = new ReadingCompanionForeground({
      service: () => ctx.get('readingCompanion') ?? undefined,
      notify: (text, dedupeKey) => this.notifier?.notify(text, 'notice', { dedupeKey }) ?? false,
      prerollMs: config.playbackPrerollEnabled ? config.playbackPrerollMs : 0,
      note: (kind, detail) => this.recordWireNote(kind, detail),
    });
    this.readingCompanion = foreground;
    const detach = foreground.attach();
    this.cleanups.push(() => {
      detach();
      foreground.clearPlayback();
      if (this.readingCompanion === foreground) this.readingCompanion = undefined;
    });
  }

  /** 前台 page_read / page_highlight / page_tour：交给本会话的伴读状态执行，结果按回填纪律闭合（被放弃 / 会话结束的不回填）。 */
  private async handleReadingCompanionTool(toolCallId: string, name: ReadingCompanionForegroundTool, argsRaw: string, startedAt: number): Promise<void> {
    const metric = { name, refId: toolCallId };
    const foreground = this.readingCompanion;
    if (foreground === undefined) {
      this.backfill(toolCallId, JSON.stringify({ status: 'failed', reason: 'disabled' }), startedAt, 'failed', metric);
      return;
    }
    try {
      const outcome = await foreground.execute(name, argsRaw, this.pipes.signalFor(toolCallId));
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      this.backfill(toolCallId, outcome.result, startedAt, outcome.status, metric);
    } catch (error) {
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      this.backfill(toolCallId, JSON.stringify({ status: 'failed', reason: 'script_error', message: String(error).slice(0, 200) }), startedAt, 'failed', metric);
    }
  }

  /**
   * take_photo：请持有窗口从摄像头原始画面抓一帧高清图（不是送给模型的压缩帧），存进照片库（成果页 / 对话流可见），
   * 再给持有窗口发 photo.taken。回填只带状态与尺寸（照片本体不进模型上下文）；没拍成如实说原因。
   * 被打断（管道 aborted）时照片照样保存——用户可能只是打断了模型说话，快门已经按下了。
   */
  private async handleTakePhoto(toolCallId: string, name: string, argsRaw: string, startedAt: number): Promise<void> {
    let raw: unknown;
    try {
      raw = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
    } catch {
      raw = {};
    }
    const delaySeconds = parseTakePhotoDelay((raw as { delay_seconds?: unknown } | null)?.delay_seconds);
    const album = this.center.context.get('photoAlbum');
    if (album === undefined) {
      this.backfill(toolCallId, JSON.stringify({ status: 'unavailable', message: '照片库没有装载，拍不了照。' }), startedAt, 'failed', { name, refId: toolCallId });
      return;
    }
    let result: ClientPhotoResultMessage;
    try {
      result = await this.requestClientPhoto(delaySeconds);
    } catch (error) {
      this.backfill(toolCallId, JSON.stringify({ status: 'unavailable', message: String(error).slice(0, 200) }), startedAt, 'failed', { name, refId: toolCallId });
      return;
    }
    if (result.status !== 'taken' || result.jpeg === undefined || result.width === undefined || result.height === undefined) {
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      const status = result.status === 'taken' ? 'unavailable' : result.status;
      this.backfill(toolCallId, JSON.stringify({ status, message: takePhotoFailureText(status, result.message) }), startedAt, 'failed', {
        name,
        refId: toolCallId,
      });
      return;
    }
    let photo: PhotoInfo;
    const jpeg = Buffer.from(result.jpeg, 'base64');
    try {
      photo = album.save({
        jpeg,
        width: result.width,
        height: result.height,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      });
    } catch (error) {
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      const detail = error instanceof PhotoSaveError ? error.message : String(error).slice(0, 200);
      this.backfill(toolCallId, JSON.stringify({ status: 'unavailable', message: `照片没存下来：${detail}` }), startedAt, 'failed', { name, refId: toolCallId });
      return;
    }
    this.emit({ type: 'photo.taken', photo, ts: Date.now() });
    this.rememberPhoto(photo, jpeg);
    if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
    this.backfill(
      toolCallId,
      JSON.stringify({
        status: 'taken',
        width: photo.width,
        height: photo.height,
        // coding 前台：照片随下一次 delegate_task 交给 coding agent（coding-agent 委派时按本会话没交出去的照片附上）
        note:
          this.surface === 'coding' && this.center.context.codingAgent?.photoToolEnabled() === true
            ? '照片已经拍好，会随你下一次 delegate_task 一起交给 coding agent。'
            : '照片已经拍好并保存，用户在对话里和「成果」页都能看到。用一句话告诉用户拍好了，不用描述照片细节。',
      }),
      startedAt,
      'done',
      { name, refId: toolCallId },
    );
  }

  /**
   * 照片进入记忆（旁路，不阻塞回填）：任务模型看图描述 → 转写行（source=vision，meta.photoId）→
   * 前台定时压缩成带照片引用的事件，前台 retrieve_memory 与后台 search_memory 都能检索到。
   * 描述失败也落一行「内容未识别」，事件仍能关联到这张照片。
   */
  private rememberPhoto(photo: PhotoInfo, jpeg: Buffer): void {
    const ctx = this.center.context;
    const sessionId = this.sessionId;
    const memory = ctx.foregroundMemory;
    const transcript = ctx.sessionTranscript;
    if (sessionId === undefined || memory?.photoCaptionEnabled !== true || transcript === undefined) return;
    const takenAt = Date.now();
    void memory.describePhoto(jpeg).then((result) => {
      transcript.appendVision(sessionId, {
        ts: takenAt,
        text: 'text' in result ? `【照片】${result.text}` : '【照片】用户拍了一张照片（内容未识别）',
        meta: { photoId: photo.id, ...('error' in result ? { captionError: result.error } : {}) },
      });
    });
  }

  private async handleMapSearch(toolCallId: string, name: string, argsRaw: string, startedAt: number): Promise<void> {
    let raw: unknown;
    try {
      raw = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
    } catch {
      this.backfill(toolCallId, '[参数错误] map_search 参数不是合法 JSON', startedAt, 'failed', { name, refId: toolCallId });
      return;
    }
    const parsed = parseMapSearchArgs(raw);
    if (!parsed.ok) {
      this.backfill(toolCallId, `[参数错误] map_search：${parsed.message}`, startedAt, 'failed', { name, refId: toolCallId });
      return;
    }
    const credentials = { apiKey: this.center.config.amapWebApiKey, serviceHost: this.center.config.amapJsServiceHost };
    try {
      const signal = this.pipes.signalFor(toolCallId);
      const outcome = await runMapSearch(parsed.args, credentials, signal !== undefined ? { signal } : {});
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      if (outcome.kind === 'unconfigured') {
        this.backfill(
          toolCallId,
          '[未配置] map_search 需要高德 Web 服务 API Key（设置 › 对话 › 会话接入 › 高德 Web 服务 API Key）；未配置前请直接口头回答，不要编造坐标或估算距离。',
          startedAt,
          'done',
          { name, refId: toolCallId },
        );
      } else if (outcome.kind === 'empty') {
        this.backfill(toolCallId, `[无结果] ${outcome.message}`, startedAt, 'done', { name, refId: toolCallId });
      } else if (outcome.kind === 'places') {
        this.backfill(toolCallId, JSON.stringify({ status: 'ok', count: outcome.places.length, card: outcome.card }), startedAt, 'done', { name, refId: toolCallId });
      } else {
        // 路线卡直接上屏（会话级：前台直调不挂任务），回填只给摘要
        this.emit({ type: 'delegation.card', card: outcome.card, ts: Date.now() });
        const { route } = outcome;
        this.backfill(
          toolCallId,
          JSON.stringify({
            status: 'shown',
            summary: `${route.origin.name} → ${route.destination.name}：${describeRoute(route)}`,
            mode: route.mode,
            distance_meters: route.distanceMeters,
            duration_seconds: route.durationSeconds,
            note: '路线地图已显示在屏幕上，不要再调 show_card；一句话说距离和用时即可。',
          }),
          startedAt,
          'done',
          { name, refId: toolCallId },
        );
      }
    } catch (error) {
      if (this.pipes.get(toolCallId)?.closedAs === 'aborted') return;
      const reason = error instanceof AmapError ? error.message : String(error).slice(0, 200);
      this.backfill(toolCallId, `[地图搜索失败] ${reason}`, startedAt, 'failed', { name, refId: toolCallId });
    }
  }

  // ── 委派路由：带 message 的 delegate_task 去哪儿（delegation-router.ts 判定，这里执行） ──

  /**
   * 一句带 message 的 delegate_task：交给委派路由器判定去向再执行。
   * - 路由器关闭 / 大脑停用 → 旧行为（legacyDelegate：追加到最新活任务，被拒才新建）；
   * - 同会话串行：前一句还在判定时后到的话排队，保证「先开任务、后追加」的顺序；
   * - 不问模型就能定的（本会话没有活任务 / rules 模式 / hybrid 下规则有把握 / 判定模型不可用回落规则）且前面没排队时，
   *   当场同步执行（0ms）；
   * - 要问模型的判定全程异步：前台调用本来就开着等回填，音频时钟不受影响。
   */
  private dispatchDelegation(job: DelegationJob): void {
    const ctx = this.center.context;
    if (!ctx.brain.enabled || !ctx.brain.routerSettings.enabled) {
      this.legacyDelegate(job);
      return;
    }
    if (this.routePending === 0) {
      const sync = syncRoute(this.routerInput(job.request), this.routerMode(), ctx.brain.routerLlmAvailable);
      if (sync !== undefined) {
        this.executeRoute(job, sync, 0);
        return;
      }
    }
    this.routePending += 1;
    // 判定在途期间本会话任务暂缓收尾（这句可能是给它的追加，别让判定耗时把追加挤出收尾窗口）
    const releaseHold = ctx.brain.holdFinalize(this.sessionId ?? '');
    this.routeHolds.add(releaseHold);
    this.routeChain = this.routeChain.then(() => this.routeLater(job, releaseHold));
  }

  /** 排队判定（永不 reject：判定失败回落规则，执行期异常回落旧路径，各层去重保证不会重复闭合）。 */
  private async routeLater(job: DelegationJob, releaseHold: () => void): Promise<void> {
    const ctx = this.center.context;
    try {
      if (!this.routable(job)) return;
      const began = Date.now();
      const input = this.routerInput(job.request);
      const complete = ctx.brain.routerLlmAvailable
        ? (messages: LlmMessage[]) => ctx.brain.routerComplete(messages)
        : undefined;
      const verdict = await decideRoute(input, complete, this.routerMode(), this.center.context.brain.routerSettings.config.systemPrompt);
      if (this.routable(job)) this.executeRoute(job, verdict, Date.now() - began);
    } catch {
      try {
        if (this.routable(job)) this.legacyDelegate(job);
      } catch {
        // 旁路纪律：兜底也失败只丢这一句（会话收尾时的竞态）
      }
    } finally {
      this.routePending -= 1;
      this.routeHolds.delete(releaseHold);
      releaseHold();
    }
  }

  /**
   * 排队的话此刻还能不能执行：会话在收尾，或这次调用在判定期间已被模型放弃（台账已闭合为 aborted /
   * session_gone）→ 不执行。被放弃的调用此后绝不回填（打断线），也不该再产生副作用——不新建任务、不追加、
   * 不取消、不替用户提交回答。同步直判的话在检出当拍执行，不会走到这里。
   */
  private routable(job: DelegationJob): boolean {
    if (this.stopping) return false;
    if (this.pipes.isOpen(job.toolCallId)) return true;
    this.recordWireNote('route_skipped', {
      toolCallId: job.toolCallId,
      reason: this.pipes.get(job.toolCallId)?.closedAs ?? 'unknown',
    });
    return false;
  }

  /** 当前路由模式（brain-router.mode，热生效）。 */
  private routerMode(): RouterMode {
    return this.center.context.brain.routerSettings.config.mode;
  }

  /** 路由判定输入：本会话活任务（需求/最近追加/一句进度）+ 队首提问 + 最近几句对话 + 这句话。 */
  private routerInput(message: string): RouterInput {
    const ctx = this.center.context;
    const tasks = ctx.brain.routingView(this.sessionId ?? '').map((view) => ({
      id: view.id,
      request: view.request,
      appends: view.appends,
      status: describeStage(view.progress),
    }));
    const head = this.headQuestion();
    const recent = this.observedText.slice(-6).map((turn) => ({ role: turn.role, text: turn.text }));
    return { tasks, ...(head !== undefined ? { prompt: head } : {}), recent, message };
  }

  /** 本会话待回答提问的队首（屏幕上同一时刻只展示一张；口头回答只绑它）。队首是授权卡时没有可口头回答的提问。 */
  private headQuestion(): RouterPrompt | undefined {
    const queue = this.center.context.userPrompt?.list(this.sessionId) ?? [];
    const head = queue[0];
    if (head === undefined) return undefined;
    if (head.kind === 'authorize') {
      // 授权卡的口头批准只在 coding 前台的会话里开；原界面授权只认点选
      if (!this.voiceApprovals) return undefined;
      // 低中风险、且只有这一张授权卡：当作是非问句交给路由（「可以 / 不行」判成 answer，routeAnswer 再按口头批准规则提交）
      if (!voiceApprovable(head, queue)) return undefined;
      const owner = this.promptOwnerTask(head.taskId);
      if (owner !== head.taskId) this.subtaskPrompts.add(head.id);
      const spoken = this.spokenPrompt(head);
      const asked = approvalQuestion(spoken.kind === 'authorize' ? spoken.action : head.action);
      return { id: head.id, taskId: owner, question: asked.question, options: asked.options };
    }
    // 子任务（run_subtask）名下的提问（子任务里 run_agent 的子智能体转来的）：归到父任务名下——路由视图只列顶层任务，
    // 口头回答据此判成 answer、提交给这张子任务卡；卡片上的「【子 Agent …】」来源标签不进判定文本
    const owner = this.promptOwnerTask(head.taskId);
    if (owner !== head.taskId) this.subtaskPrompts.add(head.id);
    return { id: head.id, taskId: owner, question: spokenPromptText(head.question), options: head.options.map((option) => option.label) };
  }

  /**
   * 转给 O5 的卡片：coding 前台会话里，子智能体授权卡的 action（「执行 run_agent:claude:Bash：command=…」）换成人话
   * （「Claude Code 想运行命令：…」），O5 不必再从内部名里猜；其它会话 / 其它卡片原样。
   */
  private spokenPrompt(prompt: UserPrompt): UserPrompt {
    if (this.surface !== 'coding' || prompt.kind !== 'authorize') return prompt;
    const action = this.center.context.codingAgent?.spokenApprovalAction(prompt.toolName, prompt.action, this.center.promptLanguageFor(this.locale).base);
    return action !== undefined ? { ...prompt, action } : prompt;
  }

  /** 提问卡归属的顶层任务：子任务名下的卡归到父任务（子任务对前台隔离，前台只认顶层任务）。 */
  private promptOwnerTask(taskId: string): string {
    return this.center.context.brain.observe(taskId)?.parentTaskId ?? taskId;
  }

  private executeRoute(job: DelegationJob, verdict: RouteVerdict, latencyMs: number): void {
    const decision = verdict.decision;
    let outcome: RouteOutcome;
    switch (decision.route) {
      case 'new':
        outcome = this.routeNew(job);
        break;
      case 'append':
        outcome = this.routeAppend(job, decision.taskId);
        break;
      case 'answer':
        outcome = this.routeAnswer(job, decision.promptId, decision.taskId);
        break;
      case 'cancel':
        // cancelAll / followUp 只有规则引擎看得出（模型判定不出这两个附加项）；rules 每次都先跑，判成 cancel 时附带
        outcome = this.routeCancel(
          job,
          decision.taskId,
          verdict.rules.decision.route === 'cancel' ? verdict.rules.cancelAll : undefined,
          verdict.rules.decision.route === 'cancel' ? verdict.rules.followUp : undefined,
        );
        break;
      case 'query':
        outcome = this.routeQuery(job, decision.taskId);
        break;
    }
    this.recordRoute(job, verdict, outcome, latencyMs);
    this.emitRouteAction(job, decision.route, outcome);
  }

  /** new：新建独立任务并行执行；本会话已到并行上限时降级为追加到最新任务。 */
  private routeNew(job: DelegationJob): RouteOutcome {
    return this.startWithinCap(job);
  }

  /**
   * 路由器的新建入口（new 与「追加被拒回落新建」都走这里）：先过并行上限 brain-router.maxParallelTasks——
   * 只数本会话未收尾的活任务（收尾中 / 最后一轮的任务很快结束，新请求另开是对的）。已到上限时追加到其中最新的
   * 一个（它恰好不收就试下一个，exclude=刚拒收的目标）；都不收（都已在最后一轮）才新建。
   */
  private startWithinCap(job: DelegationJob, exclude?: string): RouteOutcome {
    const brain = this.center.context.brain;
    const open = brain.activeTasks(this.sessionId ?? '').filter((task) => !brain.isFinalizing(task.id));
    const cap = brain.routerSettings.config.maxParallelTasks;
    if (open.length >= cap) {
      for (const task of [...open].reverse()) {
        if (task.id === exclude) continue;
        if (this.appendToTask(task.id, job)) {
          return {
            taskId: task.id,
            note: `已有 ${open.length} 个并行任务（上限 ${cap}），改为追加到最新任务`,
            effect: { action: 'append', detail: 'over_cap' },
          };
        }
      }
    }
    return { taskId: this.startDelegation(job).id, effect: { action: 'new' } };
  }

  /**
   * append：投进目标任务的 mailbox 并挂成管道；目标已在收尾/已结束时新建（绝不让调用悬空）。
   * 例外：目标在这句话到达之后才被用户停下（停止按钮 / 口头取消）——停止是更晚的明确意图，判定期间排队的这句
   * 追加 / 回答不另开任务接着做，由这里一次闭合、如实说已停（用户停了之后才说的话照常新建）。
   */
  private routeAppend(job: DelegationJob, taskId: string): RouteOutcome {
    // coding 前台：点名了另一个 agent 就是另一件事，不并进别的 agent 正在做的任务（不论规则还是模型判的）
    const mismatch = this.codingAgentMismatch(taskId, job);
    if (mismatch !== undefined) {
      const created = this.startWithinCap(job, taskId);
      return { ...created, note: created.note ?? `点名的是 ${mismatch.named}，那件事是 ${mismatch.running} 在做，另开新任务` };
    }
    if (this.appendToTask(taskId, job)) return { taskId, effect: { action: 'append' } };
    const stopped = this.stoppedAfterCall(job, taskId);
    if (stopped !== undefined) {
      const name = shortTaskName(stopped.request);
      const notice = `${name !== '' ? `「${name}」` : '这个任务'}已经停了，还需要的话再说一次。`;
      this.backfill(job.toolCallId, notice, job.startedAt, 'done', { name: job.name, refId: taskId }, 'cancel_notice');
      return { taskId, note: '目标任务在这句话之后被用户停止，不另开任务', effect: { action: 'rejected', detail: 'target_stopped' } };
    }
    const created = this.startWithinCap(job, taskId);
    // 另开了新任务：标记点名原目标（「「X」已在收尾，这句另开了新任务」）；并行已满并进别的任务时照追加标
    const effect: RouteEffect | undefined = created.effect?.action === 'new' ? { action: 'new', detail: 'target_finished', targetTaskId: taskId, taskIds: created.taskId !== undefined ? [created.taskId] : [] } : created.effect;
    return { ...created, note: created.note ?? '目标任务已在收尾或已结束，改为新建', ...(effect !== undefined ? { effect } : {}) };
  }

  /** 目标任务是否在这次调用检出之后被用户停下（停止按钮 / 口头取消；cancelling 或 cancelled）。 */
  private stoppedAfterCall(job: DelegationJob, taskId: string): DelegateTask | undefined {
    const task = this.center.context.brain.observe(taskId);
    if (task === undefined || (task.status !== 'cancelling' && task.status !== 'cancelled')) return undefined;
    if (task.cancelReason !== 'user_stop' && task.cancelReason !== 'voice') return undefined;
    return (task.cancelRequestedAt ?? 0) >= job.startedAt ? task : undefined;
  }

  /**
   * answer：这句话当作队首提问的口头回答——经 respond 提交（卡片与语音同时答由 respond 幂等兜底），
   * 本次调用只挂成该任务的管道、不进 mailbox（答案已作为 ask_user 的结果送达），由任务收尾统一闭合——
   * 这里不自己回填（管道台账只认一次闭合，自己回填会让收尾那次被丢掉或让前台听到两遍）。
   * 提问已关闭（卡片先答了 / 已超时）时按追加处理。
   */
  private routeAnswer(job: DelegationJob, promptId: string, taskId: string): RouteOutcome {
    const ctx = this.center.context;
    const gate = ctx.userPrompt;
    // 提问还开着：口头回答截到作答上限照样提交——超长只是过不了校验，不是「提问已关闭」（不能因此改投 mailbox）
    const queue = gate?.list(this.sessionId) ?? [];
    const pending = queue.find((prompt) => prompt.id === promptId);
    const open = pending !== undefined;
    const freeText = clipUtf16(job.request, USER_PROMPT_FREE_TEXT_MAX_CHARS);
    // 授权卡的口头批准：只认低中风险、单卡、明确的短答；拿不准就不替用户做决定，按追加交给任务
    let response: { freeText?: string; decision?: 'once' | 'deny'; source: 'voice' } = { freeText, source: 'voice' };
    if (pending?.kind === 'authorize') {
      // 判定看用户自己在卡片出现后说的话（ASR 定稿），不只看 O5 的转述
      const userSaid = this.observedText.filter((frame) => frame.role === 'user' && frame.ts >= pending.createdAt).map((frame) => frame.text);
      const decision = this.voiceApprovals && voiceApprovable(pending, queue) ? spokenApprovalDecision(userSaid, job.request) : undefined;
      if (decision === undefined) {
        const appended = this.routeAppend(job, taskId);
        return { ...appended, note: `授权卡不接受这句口头回答，按追加处理${appended.note !== undefined ? `；${appended.note}` : ''}` };
      }
      response = { decision, source: 'voice' };
      this.recordWireNote('prompt_voice_decision', { promptId, decision, risk: pending.risk });
    }
    if (open && gate!.respond(promptId, response)) {
      const attached = ctx.brain.attachPipe(taskId, job.toolCallId, job.request);
      if (attached.sent) {
        this.emit({
          type: 'delegation.update',
          delegationId: taskId,
          status: 'running',
          summary: `回答：${job.request.slice(0, DELEGATION_SUMMARY_CHARS)}`,
          ts: Date.now(),
        });
      } else {
        // 没挂上（提问不属于任何后台任务 / 任务恰好收尾）：这次调用不归任何任务，只能由这里一次闭合；
        // 答案已经送达，没有可回的事实 → 无事实的【忽略】
        this.backfill(job.toolCallId, PIPE_IGNORE_ACK, job.startedAt, 'done', { name: job.name, refId: taskId });
      }
      return { taskId, effect: { action: 'answer' } };
    }
    // 子任务名下的提问已关闭（已答 / 过期 / 撤回）：这句回答是给子任务里那个子智能体的，不能改投父任务 mailbox
    // （父任务没问过这个问题）——如实说一句，这次调用由这里一次闭合
    if (this.subtaskPrompts.has(promptId)) {
      this.backfill(job.toolCallId, ROUTE_SUBTASK_PROMPT_CLOSED_NOTICE, job.startedAt, 'done', { name: job.name, refId: taskId });
      return { taskId, note: '子任务的提问已关闭，不改投父任务', effect: { action: 'rejected', detail: 'prompt_closed' } };
    }
    const appended = this.routeAppend(job, taskId);
    return { ...appended, note: `提问已关闭，按追加处理${appended.note !== undefined ? `；${appended.note}` : ''}` };
  }

  /**
   * cancel：先把这次调用挂成该任务的（最新）管道，再立即取消——取消文案经 CANCELLED 订阅闭合全部管道
   * （打断线合入后：最新管道=这次口头取消出声确认，其余【忽略】）。挂上了就不自己回填。
   */
  /**
   * cancel：停掉目标任务，这次调用挂到它身上由取消通知回填。
   * - all（「取消所有 / 全部任务」）：本会话全部活任务都停；一个 tool_call_id 只能归一个任务（§14.9 只闭合一次），
   *   所以只挂到判定出的那一个（挂不上就挨个试），其余活任务直接 cancel——它们各自的原调用由 brain 用取消通知回填。
   * - followUp（「结束这个任务，你来直接做」）：目标任务停掉，这次调用不挂到被取消的任务上，而是转去给按接续要求新建的任务
   *   （新任务的需求 = 原需求 + 用户追加要求，模型才知道「直接做」的是什么）；结论回这次调用。
   */
  private routeCancel(job: DelegationJob, taskId: string, all?: boolean, followUp?: string): RouteOutcome {
    const ctx = this.center.context;
    const others = all && this.sessionId !== undefined ? ctx.brain.activeTasks(this.sessionId).map((task) => task.id).filter((id) => id !== taskId) : [];
    const targets = [taskId, ...others];
    if (followUp !== undefined) {
      const origin = ctx.brain.observe(taskId);
      const stoppedIds: string[] = [];
      for (const tid of targets) if (ctx.brain.cancel(tid, { reason: 'voice' })) stoppedIds.push(tid);
      const cancelled = stoppedIds.length;
      const request = origin !== undefined && origin.request.trim() !== '' ? `${origin.request}\n【用户追加要求】${followUp}` : followUp;
      const outcome = this.routeNew({ ...job, request });
      return {
        ...outcome,
        note: `已停止 ${cancelled} 个任务，按接续要求另开新任务`,
        effect: { action: 'cancel', detail: 'follow_up', targetTaskId: taskId, taskIds: [...stoppedIds, ...(outcome.taskId !== undefined ? [outcome.taskId] : [])], count: cancelled },
      };
    }
    let attachedTo: string | undefined;
    const stoppedIds: string[] = [];
    for (const tid of targets) {
      if (attachedTo === undefined) {
        const attached = ctx.brain.attachPipe(tid, job.toolCallId, job.request);
        if (!attached.sent) continue; // 刚结束 / 已归他任务：换下一个挂
        attachedTo = tid;
        ctx.brain.cancel(tid, { reason: 'voice' });
        stoppedIds.push(tid);
        continue;
      }
      if (ctx.brain.cancel(tid, { reason: 'voice' })) stoppedIds.push(tid);
    }
    const cancelled = stoppedIds.length;
    if (attachedTo !== undefined) {
      return {
        taskId: attachedTo,
        ...(cancelled > 1 ? { note: `已停止 ${cancelled} 个任务` } : {}),
        effect: { action: 'cancel', ...(cancelled > 1 ? { detail: 'all' as const } : {}), taskIds: stoppedIds, count: cancelled },
      };
    }
    // 没挂上：判定期间任务刚好结束，或已被别的途径停下（停止按钮 / 总超时抢先进入 cancelling）——这次调用不归
    // 任何任务，由这里一次闭合。已在停止中就如实确认「停了」（与打断线口头取消同一句），否则说没有可取消的
    const current = ctx.brain.observe(taskId);
    if (current?.status === 'cancelling') {
      const confirm = cancelSpokenNotice('voice', current.request) ?? ROUTE_CANCEL_TOO_LATE_NOTICE;
      this.backfill(job.toolCallId, confirm, job.startedAt, 'done', { name: job.name, refId: taskId }, 'cancel_notice');
      return { taskId, note: '任务已在停止中', effect: { action: 'cancel', detail: 'already_stopping' } };
    }
    this.backfill(job.toolCallId, ROUTE_CANCEL_TOO_LATE_NOTICE, job.startedAt, 'done', { name: job.name, refId: taskId });
    return { taskId, note: '任务已结束，无可取消', effect: { action: 'cancel', detail: 'already_ended' } };
  }

  /** query：立即用一句可口播的进度话闭合这次调用（原管道留给结论）。 */
  private routeQuery(job: DelegationJob, taskId: string): RouteOutcome {
    const status = this.center.context.brain.observe(taskId)?.status;
    const line = this.throttledProgress(taskId, this.namedProgress(taskId, this.progressLineFor(taskId)), status !== undefined && isProgressing(status));
    const spoken = this.fitSpoken(line);
    this.backfill(job.toolCallId, spoken, job.startedAt, 'done', { name: job.name, refId: taskId });
    this.noteProgressHeard([taskId]);
    return { taskId, spoken };
  }

  /**
   * 路由留痕：control 中间消息挂目标任务（写明规则判的还是模型判的、规则把握度；首个任务的「本会话没有在办的任务 → 新建」
   * 不挂，免得每个任务都多一行噪声）+ trace + 指标 + wire。query 把回出去的进度句合进同一行
   * （「前台查进度（路由判定）：<进度句>——<理由>（<判定来源>）」，一问一行）并另记 wire 备注 progress_query。
   */
  private recordRoute(job: DelegationJob, verdict: RouteVerdict, outcome: RouteOutcome, latencyMs: number): void {
    const ctx = this.center.context;
    try {
      const topic = outcome.taskId !== undefined ? ctx.brain.observe(outcome.taskId)?.request : undefined;
      const text =
        verdict.decision.route === 'query' && outcome.spoken !== undefined
          ? progressQueryControlText(outcome.spoken, 'router', verdictBasis(verdict))
          : `${describeVerdict(verdict, topic)}${outcome.note !== undefined ? `；${outcome.note}` : ''}`;
      const route = verdict.decision.route;
      const trivial = verdict.via === 'rule' && verdict.rules.rule === 'no-active-task';
      const detail = { via: verdict.via, mode: verdict.mode, rule: verdict.rules.rule, confidence: verdict.rules.confidence };
      if (outcome.taskId !== undefined && !trivial) ctx.brain.noteTaskControl(outcome.taskId, text);
      ctx.traceLog?.append('interaction.route', text, {
        sessionId: this.sessionId,
        toolCallId: job.toolCallId,
        taskId: outcome.taskId,
        route,
        ...detail,
        latencyMs,
      });
      ctx.metrics?.record({
        kind: METRIC_KIND_DELEGATION_ROUTE,
        value: latencyMs,
        refId: outcome.taskId ?? job.toolCallId,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        payload: { route, via: verdict.via, mode: verdict.mode, rule: verdict.rules.rule },
      });
      if (!trivial) {
        this.recordWireNote('route', { toolCallId: job.toolCallId, route, ...detail, taskId: outcome.taskId, latencyMs });
      }
      if (route === 'query' && outcome.spoken !== undefined) {
        this.recordWireNote('progress_query', {
          toolCallId: job.toolCallId,
          via: 'router',
          taskIds: outcome.taskId !== undefined ? [outcome.taskId] : [],
          text: outcome.spoken,
        });
      }
    } catch {
      // 旁路纪律：留痕失败不影响路由执行
    }
  }

  /** 旧行为（路由器关闭 / 判定兜底）：本会话有活任务就追加到最新的那个，被拒（收尾/已结束）才新建。 */
  private legacyDelegate(job: DelegationJob): void {
    const ctx = this.center.context;
    if (ctx.brain.enabled) {
      const active = ctx.brain.latestActive(this.sessionId);
      if (active !== undefined && this.appendToTask(active.id, job)) {
        this.emitDelegationAction({ toolCallId: job.toolCallId, action: 'append', taskId: active.id, text: job.request, ts: Date.now() });
        return;
      }
    }
    const task = this.startDelegation(job);
    this.emitDelegationAction({ toolCallId: job.toolCallId, action: 'new', taskId: task.id, text: job.request, ts: Date.now() });
  }

  /** 路由执行完的委派动作标记：按实际处置出帧（outcome.effect；缺省按判定的路由）。 */
  private emitRouteAction(job: DelegationJob, route: RouteVerdict['decision']['route'], outcome: RouteOutcome): void {
    const effect: RouteEffect = outcome.effect ?? { action: route };
    if (effect.action === 'query') {
      const taskIds = outcome.taskId !== undefined ? [outcome.taskId] : [];
      // 标记写此刻的真实进度句（回填可能被节流成「进度和刚才说的一样」——那是给前台模型的，界面上要看得到进度本身）；
      // 与 routeQuery 同一拍，任务状态没变
      const reply = outcome.taskId !== undefined ? this.progressLineFor(outcome.taskId) : (outcome.spoken ?? '');
      this.emitDelegationAction(queryActionInput({ toolCallId: job.toolCallId, taskIds, reply, text: job.request, ts: Date.now() }));
      return;
    }
    const target = effect.targetTaskId ?? outcome.taskId;
    this.emitDelegationAction({
      toolCallId: job.toolCallId,
      action: effect.action,
      ...(effect.detail !== undefined ? { detail: effect.detail } : {}),
      ...(target !== undefined ? { taskId: target } : {}),
      ...(effect.taskIds !== undefined ? { taskIds: effect.taskIds } : {}),
      ...(effect.count !== undefined ? { count: effect.count } : {}),
      text: job.request,
      ts: Date.now(),
    });
  }

  /**
   * 前台委派动作 → delegation.action 下行帧（对话流在动作发生时刻的一行小标记；拼装在 delegation-actions.ts）。
   * 点名的任务原话从任务台账取（任务已不在视图里也写得出名字）。会话收尾中不发；旁路纪律：失败不影响这次调用的处置。
   */
  private emitDelegationAction(input: DelegationActionInput): void {
    if (this.stopping) return;
    try {
      const title = input.title ?? (input.taskId !== undefined ? this.center.context.brain.observe(input.taskId)?.request : undefined);
      this.emit(delegationActionFrame({ ...input, ...(title !== undefined ? { title } : {}) }));
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 单工具投信：消息追加进活任务的 mailbox，本 tool_call_id 登记为新的回传管道（收尾时按路由回填，
   * 没答案则【忽略】闭合）。sendPipe 拒收（活任务已进收尾/预算尽）返回 false，调用方新建——绝不悬空。
   */
  private appendToTask(taskId: string, job: DelegationJob): boolean {
    // 兜底（并行已满并进最新任务 / 路由器关着的旧路径也走这里）：点名的 agent 和这件事的不同就不收
    if (this.codingAgentMismatch(taskId, job) !== undefined) return false;
    this.injectUnassignedAsr(taskId);
    const piped = this.center.context.brain.sendPipe(taskId, job.toolCallId, job.request);
    if (!piped.sent) return false;
    this.emit({
      type: 'delegation.update',
      delegationId: taskId,
      status: 'running',
      summary: `追加：${job.request.slice(0, DELEGATION_SUMMARY_CHARS)}`,
      ts: Date.now(),
    });
    return true;
  }

  /** coding 前台会话：这句话点名的 agent 和 taskId 那件事用的不同（见 CodingAgentCenter.agentMismatch）；其它会话 undefined。 */
  private codingAgentMismatch(taskId: string, job: DelegationJob): { named: string; running: string } | undefined {
    if (this.surface !== 'coding') return undefined;
    return this.center.context.codingAgent?.agentMismatch(taskId, job.request, job.agent);
  }

  /** 新建一个后台任务并订阅它的收尾（同 tool_call_id 重传由 brain 去重返回已有任务）。 */
  private startDelegation(job: DelegationJob): DelegateTask {
    const ctx = this.center.context;
    // v2 分离语义：tool_call_id 仅承担"最终结果回填"路由；同 tool_call_id 重传
    // brain 去重返回已有任务——此时原订阅仍在途（同一 toolCallId 会被它回填），
    // 不重复建订阅/不重复发 running 气泡。
    const task = ctx.brain.delegate(
      job.request,
      undefined,
      this.sessionId,
      job.toolCallId,
      job.context,
      this.memoryNamespace,
      this.runtimeContext([]),
      undefined,
      job.agent !== undefined ? { agent: job.agent } : undefined,
    );
    if (this.runningDelegations.has(task.id)) return task;
    // 重传到达时任务已终态（原回填可能丢失）：直接以终态结论收口，不再订阅
    if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'destroyed') {
      const settled = task.result ?? task.error ?? TASK_CANCELLED_BACKFILL_NOTICE;
      this.backfill(job.toolCallId, settled, job.startedAt, task.status === 'done' ? 'done' : 'failed', {
        name: job.name,
        refId: task.id,
      });
      return task;
    }
    this.attachUtterance(task.id, job.startedAt);
    this.trackDelegation(task, job.toolCallId, job.startedAt, job.name, job.request);
    return task;
  }

  /**
   * 订阅一个任务的收尾 / 失败 / 取消 / 中途回复 / 中间消息（原 handleToolCall 委派段原样平移）。
   * 每个前台调用恰好闭合一次：首调用 toolCallId + 任务上全部管道（结论 / 【忽略】 / 取消文案三选一）。
   */
  private trackDelegation(task: DelegateTask, toolCallId: string, startedAt: number, name: string, request: string): void {
    const ctx = this.center.context;
    // 中间消息透传游标（brain.task.message 总线只递摘要，全文按 seq 增量拉取）
    let messageCursor = 0;
    this.emit({
      type: 'delegation.update',
      delegationId: task.id,
      status: 'running',
      summary: request.slice(0, DELEGATION_SUMMARY_CHARS),
      ts: Date.now(),
    });
    const cleanup: Array<() => void> = [];
    // 回填订阅不进会话 cleanups：会话收尾时由 stop() 按选项处置（停止 → 先 settle 再 cancel；让后台做完 → 留到任务终态）
    const settle = (): void => {
      for (const unsubscribe of cleanup.splice(0)) unsubscribe();
      if (!this.runningDelegations.delete(task.id)) return;
      this.taskUtteranceCursors.delete(task.id);
      if (this.lateUtteranceTask === task.id) this.lateUtteranceTask = undefined;
      // 会话已结束、选了「让后台做完」：留下的任务都已终态或暂停时补做推迟的会话级清理
      if (this.keepingBackground) this.releaseKeptScopeIfIdle();
    };
    this.runningDelegations.set(task.id, { settle, toolCallId, startedAt });
    cleanup.push(
      ctx.bus.subscribe(BUS_TOPIC_TASK_DONE, (message) => {
        if (message.body_ref !== task.id) return;
        settle();
        // 收尾前补推还没推出去的上屏卡片（子任务产出的、或最后一条中间消息通知还没到）：用户听到结论时卡片已在屏幕上
        this.flushScreenCards(task.id);
        const result = ctx.brain.observe(task.id)?.result ?? message.summary;
        // 口播出口去 Markdown（加粗 / 标题 / 列表 / 表格 / 链接 / emoji → 口语纯文本）；工具日志与任务台账留原文
        const spokenResult = toSpokenText(result);
        // 内容块（飞书需求 2026-09-14；2026-09-16 展示入口并入 show_card；2026-10-10 起默认随结论直接展示）：
        // 本任务备好过大段内容时，先把块绑到本次 delegate_task 调用（canonical = 本次 toolCallId），再按
        // interaction.contentBlockAutoShow 直接下发 content.block 帧并在结论尾部注明「已展示」；关着时回到旧口径——
        // 只给元信息、引导前台要展示就再调 show_card。尾注只贴结论尾部（uncached tail 纪律，architecture §14.12）。
        const blockHint = this.settleContentBlocks(task.id, toolCallId);
        // 路由管道拿到的可能只有部分结论，尾行也要说明有多少追加要求未生效。
        const live = ctx.brain.observe(task.id) ?? task;
        const hasFollowUps = live.unappliedFollowUps !== undefined || ctx.brain.pipesOf(task.id).some((pipe) => pipe.appended === true);
        const stateLine = hasFollowUps ? this.backgroundStateLine(live, '已完成') : '';
        const tail = [blockHint, stateLine].filter((item) => item !== '').join('\n');
        const spoken = tail === '' ? spokenResult : `${spokenResult}\n${tail}`;
        const original = tail === '' ? result : `${result}\n${tail}`;
        const backfillStart = Date.now();
        // 多管道收尾：路由到的管道各回一段；未命中的旧管道回【忽略】闭合；
        // 首管道（本 toolCallId）若被路由则用路由文本，否则整段结论——每个前台调用恰好闭合一次。
        const replies = ctx.brain.takeReplies(task.id);
        const pipes = ctx.brain.pipesOf(task.id);
        const routedIds = new Set(replies.map((reply) => reply.toolCallId));
        // 多管道收尾（这次要闭合 ≥2 个前台调用）：每段一律原子回填（包上口播指令后 ≤2048B，超出截断并注明省略，
        // 绝不拆 delta——红线 §14.4 / §14.9）；只有一个管道时保持原样
        const atomic = new Set([...routedIds, ...pipes.map((pipe) => pipe.toolCallId), toolCallId]).size > 1;
        // 真推给了 O5 的回填才记时延与「回填到开口」配对（会话已结束 / 已切换到新一代连接时上面只补记了工具日志）
        let delivered = false;
        const noteDelivered = (): void => {
          if (delivered || this.stopping) return;
          delivered = true;
          ctx.metrics?.record({
            kind: METRIC_KIND.DELEGATION_BACKFILL,
            refId: task.id,
            ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
            value: Date.now() - backfillStart,
          });
          this.pendingSpeakMarks.set(task.id, Date.now());
        };
        for (const reply of replies) {
          // 路由文本也要带块提示与后台现状——否则前台模型手里只有半句结论、不知道有卡片可展示 / 并入的要求结束了没有。
          const text = reply.text === '' ? spoken : `${toSpokenText(reply.text)}\n${tail}`.trimEnd();
          const logResult = reply.text === '' ? original : `${reply.text}\n${tail}`.trimEnd();
          this.backfill(reply.toolCallId, text, startedAt, 'done', { name, refId: task.id, atomic, logResult }, undefined, noteDelivered);
        }
        for (const pipe of pipes) {
          if (!routedIds.has(pipe.toolCallId)) {
            this.backfill(pipe.toolCallId, PIPE_IGNORE_ACK, startedAt, 'done', { name, refId: task.id, atomic }, undefined, noteDelivered);
          }
        }
        if (!routedIds.has(toolCallId) && !pipes.some((pipe) => pipe.toolCallId === toolCallId)) {
          this.backfill(toolCallId, spoken, startedAt, 'done', { name, refId: task.id, atomic, logResult: original }, undefined, noteDelivered);
        }
        // 会话已结束（让后台做完）/ 调用属于上一代连接：上面只补记了工具日志，没有回填、也不会开口——不记这两项时延
        this.emit({
          type: 'delegation.update',
          delegationId: task.id,
          status: 'done',
          summary: result.slice(0, DELEGATION_SUMMARY_CHARS),
          ts: Date.now(),
        });
      }, { subscriber: 'interaction-bridge' }),
      ctx.bus.subscribe(BUS_TOPIC_TASK_FAILED, (message) => {
        if (message.body_ref !== task.id) return;
        settle();
        // brain 的失败摘要自带「任务失败：」前缀，回填时去掉，免得念成「任务执行失败：任务失败：…」。
        // 尾行「后台现状」点名是哪个任务失败、并入它的追加要求也一起没做成、本会话还剩哪些任务——
        // 前台没有这行会把并进来的那句当成另一个还在跑的任务（2026-10-04 真机：对数画布超时三次，前台一直说「正弦那个还在处理中」）
        const reason = message.summary.replace(/^任务失败：/, '');
        this.backfillAllPipes(task.id, toolCallId, `任务执行失败：${reason}\n${this.backgroundStateLine(ctx.brain.observe(task.id) ?? task, '已失败')}`, startedAt, 'failed', name);
        this.emit({
          type: 'delegation.update',
          delegationId: task.id,
          status: 'failed',
          summary: message.summary.slice(0, DELEGATION_SUMMARY_CHARS),
          ts: Date.now(),
        });
      }, { subscriber: 'interaction-bridge' }),
      // 停止落定（brain.task.cancelled：cancel 落定 / destroy）：前台管道通常已在 cancelling 时闭合
      // （onTaskCancelling：最新管道出声、其余【忽略】），这里只收口仍开放的（destroy 不经 cancelling）——
      // 最新一条回「后台任务已取消。」、其余【忽略】，台账保证每个调用恰好闭合一次。
      // 会话已关闭时本订阅已随会话注销，不会写垂死连接。
      ctx.bus.subscribe(BUS_TOPIC_TASK_CANCELLED, (message) => {
        if (message.body_ref !== task.id) return;
        settle();
        this.backfillAllPipes(task.id, toolCallId, TASK_CANCELLED_BACKFILL_NOTICE, startedAt, 'cancelled', name);
        this.emit({
          type: 'delegation.update',
          delegationId: task.id,
          status: 'cancelled',
          summary: message.summary.slice(0, DELEGATION_SUMMARY_CHARS),
          ts: Date.now(),
        });
      }, { subscriber: 'interaction-bridge' }),
      // 中途回复：某管道已有结论、线程继续跑 → 即时回填该管道（不发 done 气泡）
      ctx.bus.subscribe(BUS_TOPIC_TASK_FRONT_REPLY, (message) => {
        if (message.body_ref !== task.id) return;
        const separator = message.summary.indexOf('|');
        if (separator <= 0) return;
        const pipeId = message.summary.slice(0, separator);
        const text = message.summary.slice(separator + 1);
        // 中途【回复】只在多管道时发生：同样原子回填（≤2048B，不拆 delta）；口播去 Markdown，日志留原文
        this.backfill(pipeId, toSpokenText(text), startedAt, 'done', { name, refId: task.id, atomic: true, logResult: text });
      }, { subscriber: 'interaction-bridge' }),
      // v2 中间消息透传：brain.task.message（总线只递红点摘要）→ 按 seq 增量拉全文
      // → delegation.message 下行帧（旁路观察通道，绝不占用最终 tool_result 结果通道）
      ctx.bus.subscribe(BUS_TOPIC_TASK_MESSAGE, (message) => {
        // 会话已结束（让后台做完）：没有浏览器可推，中间消息留在任务页 / 回放按需拉取
        if (message.body_ref !== task.id || this.stopping) return;
        for (const item of ctx.brain.messages(task.id, messageCursor) ?? []) {
          messageCursor = item.seq;
          this.emit({
            type: 'delegation.message',
            delegationId: task.id,
            seq: item.seq,
            role: item.role,
            kind: item.kind,
            content: item.content,
            ...(item.card !== undefined ? { card: item.card } : {}),
            ...(item.progress !== undefined ? { progress: item.progress } : {}),
            // 工具标识透传（tool_call / tool_result 的 callId；subagent 的 runId——对话页据此把进度折进子行）
            ...(item.tool !== undefined ? { tool: item.tool } : {}),
            iteration: item.iteration,
            ts: item.ts,
          });
        }
        // 工具结果里直接上屏的卡片（后台 map_search 的地图 / 路线等）：随这条中间消息的通知一起推（O5 / GPT-Live 同一条路）
        this.flushScreenCards(task.id);
      }, { subscriber: 'interaction-bridge' }),
    );
  }

  /**
   * 后台任务的上屏卡片（BrainToolResult.screenCard，brain 记在顶层任务上）→ delegation.card 独立卡片行（带 delegationId，
   * 活动流里不随过程组收起；回放按 delegationId 归入任务过程）。前台模型不用调 show_card——GPT-Live 这类没有工具面的前台
   * 也能看到卡片。取走即清空，同一张只推一次；坏卡（coerceCard 不过）丢弃。会话已结束（让后台做完）时不推、留在任务上。
   * 旁路纪律：任何失败都不影响中间消息 / 结论回填。
   */
  private flushScreenCards(taskId: string): void {
    if (this.stopping) return;
    try {
      for (const entry of this.center.context.brain.takeScreenCards(taskId)) {
        const card = coerceCard(entry.card);
        if (card === null) continue;
        this.emit({ type: 'delegation.card', delegationId: taskId, card, iteration: entry.iteration, ts: entry.ts });
      }
    } catch {
      // 旁路纪律
    }
  }

  // ── 进度口播（查询形态 / 路由器 query） ──

  /**
   * delegate_task 只读查询形态（只带 task_id / after）：回一句可口播的进度话，不再回裸 JSON。
   * task_id 属于本会话 → 说该任务；缺省/编的/别的会话的（前台模型拿不到真实任务号，常会编一个）→
   * 说本会话全部在办任务。after → 进度句 + 有界的「最近进展」（≤2048B）。回填后留痕（recordProgressQuery：说到的任务上各一行 control）。
   */
  private answerProgressQuery(toolCallId: string, name: string, startedAt: number, taskId: string | undefined, after: number | undefined): void {
    const ctx = this.center.context;
    const own = taskId !== undefined ? ctx.brain.observe(taskId) : undefined;
    // 子任务不单独口播（只在父任务那句进度里带「子任务 k/N 已完成」）
    const target = own !== undefined && own.sessionId === this.sessionId && own.parentTaskId === undefined ? own : undefined;
    const locale = this.progressLocale();
    let text: string;
    /** 委派动作标记里写的进度句：当时的真实进度（不走「和刚才说的一样」节流——节流是给前台模型的）。 */
    let raw: string;
    let taskIds: string[];
    if (after !== undefined) {
      const task = target ?? ctx.brain.latestActive(this.sessionId);
      if (task === undefined) {
        text = speakSessionProgress([], Date.now(), { locale });
        taskIds = [];
      } else {
        const items = ctx.brain.messages(task.id, after) ?? [];
        const next = items.length > 0 ? items[items.length - 1]!.seq : after;
        text = speakProgressUpdates(this.progressLineFor(task.id), items, next, locale);
        taskIds = [task.id];
      }
      raw = text;
    } else if (target !== undefined) {
      raw = this.progressLineFor(target.id);
      text = this.throttledProgress(target.id, raw, isProgressing(target.status));
      taskIds = [target.id];
    } else {
      const session = this.sessionProgressLine(ctx.brain.activeTasks(this.sessionId ?? ''));
      raw = session.line;
      text = this.throttledProgress(session.key, session.line, session.progressing);
      taskIds = session.taskIds;
    }
    const spoken = this.fitSpoken(text);
    this.backfill(toolCallId, spoken, startedAt, 'done', { name, refId: target?.id ?? toolCallId });
    this.noteProgressHeard(taskIds);
    this.recordProgressQuery(toolCallId, taskIds, spoken);
    this.emitDelegationAction(queryActionInput({ toolCallId, taskIds, reply: raw, ts: Date.now() }));
  }

  /** 前台刚听到这些任务的进度（查询回填 / 补报 / 提问口播）：主动进度从此刻起顺延一个间隔。 */
  private noteProgressHeard(taskIds: readonly string[]): void {
    for (const taskId of taskIds) this.proactive?.heard(taskId);
  }

  /** 进度句的语言：会话语种 base 是 en → 英文句式，其余中文。 */
  private progressLocale(): ProgressLocale {
    return this.center.promptLanguageFor(this.locale).base === 'en' ? 'en' : 'zh';
  }

  /**
   * 本会话在办任务的一句进度（查询形态不带 task_id、进度提问兜底共用）：一个任务说它自己（节流键 = 任务号），
   * 多个合并成一句（节流键 'session'），没有任务说「现在没有在办的后台任务」。只算句子，不节流。
   */
  private sessionProgressLine(
    tasks: readonly DelegateTask[],
    options: SpeakProgressOptions = {},
  ): { key: string; line: string; progressing: boolean; taskIds: string[] } {
    const taskIds = tasks.map((task) => task.id);
    if (tasks.length === 1) {
      const only = tasks[0]!;
      return { key: only.id, line: this.namedProgress(only.id, this.progressLineFor(only.id, options)), progressing: isProgressing(only.status), taskIds };
    }
    return {
      key: 'session',
      line: speakSessionProgress(tasks.map((task) => this.speechTaskOf(task)), Date.now(), { locale: this.progressLocale(), ...options }),
      progressing: tasks.some((task) => isProgressing(task.status)),
      taskIds,
    };
  }

  /**
   * 查询形态的留痕（路由 query 的那行由 recordRoute 与路由留痕合成一行）：说到的每个任务上一条 control
   * （会话级合并句挂到句中各在办任务上——各任务的过程组里都看得出前台查过、回了什么）+ wire 备注 progress_query + trace。
   * 旁路纪律：留痕失败不影响回填。
   */
  private recordProgressQuery(toolCallId: string, taskIds: readonly string[], spoken: string): void {
    const ctx = this.center.context;
    try {
      const text = progressQueryControlText(spoken, 'query_form');
      for (const taskId of taskIds) ctx.brain.noteTaskControl(taskId, text);
      this.recordWireNote('progress_query', { toolCallId, via: 'query_form', taskIds: [...taskIds], text: spoken });
      ctx.traceLog?.append('interaction.progress_query', text, { sessionId: this.sessionId, toolCallId, via: 'query_form', taskIds: [...taskIds] });
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 口播文本按「包上回填口播指令之后 ≤2048B」截断（红线 §14.4/§14.9：多管道任务一律原子回填，
   * 超 2048B 会被 adapter 拆成 delta 流）。指令模板可配，开销按当前模板现算。
   */
  private fitSpoken(text: string): string {
    const overhead = Buffer.byteLength(this.wrapSpeakDirective(''), 'utf8');
    return clipBytes(text, Math.max(256, 2_048 - overhead));
  }

  /**
   * 单任务进度句（被动回答 ≤80 字，主动进度 / 补报按调用方给的预算；在等用户回答时直接说问题）。
   * 四处共用：查询形态、路由 query、问进度补报、主动进度——句子都出自 speakTaskProgress → describeRunningTask。
   */
  private progressLineFor(taskId: string, options: SpeakProgressOptions = {}): string {
    const task = this.center.context.brain.observe(taskId);
    const locale = this.progressLocale();
    if (task === undefined) return locale === 'en' ? "I can't find that background task." : '找不到这个后台任务。';
    return speakTaskProgress(this.speechTaskOf(task), Date.now(), { locale, ...options });
  }

  /**
   * coding 前台：本会话还有别的任务在办时，单件的进度句前点明是哪个 agent 的哪件（「Codex 那件（「…」）：还在办…」）——
   * 几件同时在跑、主题又差不多时 O5 分不清（2026-12-08 用户：「进度查询也一起点明是哪件」）。其它会话原样。
   */
  private namedProgress(taskId: string, line: string): string {
    if (this.surface !== 'coding') return line;
    const ctx = this.center.context;
    if (!ctx.brain.activeTasks(this.sessionId ?? '').some((task) => task.id !== taskId)) return line;
    const name = ctx.codingAgent?.taskName(taskId, this.progressLocale() === 'en' ? 'en' : 'zh-CN');
    if (name === undefined) return line;
    return this.progressLocale() === 'en' ? `${name}: ${line}` : `${name}：${line}`;
  }

  private speechTaskOf(task: DelegateTask): ProgressSpeechTask {
    const ctx = this.center.context;
    // coding 前台：合并句里每项带上是哪个 agent 在做（两件主题一样时也分得清）
    const owner = this.surface === 'coding' ? ctx.codingAgent?.agentLabelOfTask(task.id) : undefined;
    // 父任务派出的子任务在等用户授权时，父任务这句进度同样说「在等你确认」（子任务自己不出声）
    const owners = new Set([task.id, ...ctx.brain.subtasksOf(task.id).map((child) => child.id)]);
    const queue = ctx.userPrompt?.list(this.sessionId) ?? [];
    const prompts = queue.filter((prompt) => owners.has(prompt.taskId));
    const question = prompts.find((prompt) => prompt.kind === 'question');
    const authorization = prompts.find((prompt) => prompt.kind === 'authorize');
    const progress = ctx.brain.latestProgress(task.id);
    // 进度事实（正在执行的调用与搜索词、已完成计数、最近发现、后台前导、这一步起点、子智能体自述）：从任务中间消息里算，
    // 终态任务不用算（只说结论 / 原因）
    const activity = isProgressing(task.status) ? progressActivityOf(ctx.brain.messages(task.id, 0) ?? [], progress, this.progressLocale()) : undefined;
    return {
      request: task.request,
      ...(owner !== undefined ? { owner } : {}),
      status: task.status,
      createdAt: task.createdAt,
      ...(progress !== undefined ? { progress } : {}),
      ...(activity !== undefined ? { activity } : {}),
      // 口头回答只认会话队首的提问（路由器 answer 只投队首）：这个问题正好排在队首才能说「直接说就行」
      ...(question?.kind === 'question'
        ? { pendingQuestion: toSpokenText(spokenPromptText(question.question)), questionByVoice: queue[0]?.id === question.id }
        : {}),
      // 授权卡只给工具名（口播说中文说法；卡片上的动作描述带参数，不念）
      ...(authorization?.kind === 'authorize' ? { pendingAuthorization: authorization.toolName } : {}),
      // 进度句里的结论同样去 Markdown（「已经办完了：…」）
      ...(task.result !== undefined ? { result: toSpokenText(task.result) } : {}),
      // 失败 / 停止只给分类与原因（口播走 failureSpokenNotice 等说法），task.error 原文不进口播
      ...(task.failureKind !== undefined ? { failureKind: task.failureKind } : {}),
      ...(task.cancelReason !== undefined ? { cancelReason: task.cancelReason } : {}),
    };
  }

  /** 进度口播节流：同一任务 10 秒内再问且内容没变 → 只回一句「和刚才一样」，不重复刚说过的内容。 */
  /**
   * 进度口播节流：只有进行中的任务（排队 / 推理 / 工具执行）才节流——短时间内再问、内容没变时只回一句中性的
   * 「和刚才说的一样」；没有任务、已完成、失败、已取消、停止中、暂停的一律如实回答（不能对办完的事说「还在办」）。
   */
  private throttledProgress(key: string, line: string, progressing: boolean): string {
    if (!progressing) {
      this.lastProgressSpeech.delete(key);
      return line;
    }
    const now = Date.now();
    const contentKey = progressKey(line);
    const last = this.lastProgressSpeech.get(key);
    if (last !== undefined && now - last.at < PROGRESS_SPEECH_MIN_INTERVAL_MS && last.key === contentKey) {
      return progressRepeatNotice(this.progressLocale());
    }
    this.lastProgressSpeech.set(key, { key: contentKey, at: now });
    return line;
  }

  // ── 后台提问口播（interaction.voicePromptMode）与主动进度口播（interaction.proactiveProgress） ──

  /**
   * 后台提问要不要念给用户：
   * - off：只弹卡；
   * - auto（默认）：协议支持 standalone → 文本通道念（授权卡也提醒去屏幕上点）；否则该任务有 ≥2 条未闭合的
   *   前台调用时，用较早的一条回填一句可口播的澄清句（最新一条留给最终结论）；只有一条 → 只弹卡（口头回答照样可用）；
   * - backfill（实验档）：只要有未闭合调用就用最早一条回填（单管道时最终结论改由用户回答那次调用承接）。
   * 只念队首；授权卡不经管道回填（授权只认点选）。回填走 replyToPipe → FRONT_REPLY 订阅，恰好闭合一次。
   */
  private voicePrompt(prompt: UserPrompt): void {
    const ctx = this.center.context;
    if (this.voicedPrompts.has(prompt.id)) return;
    if (ctx.userPrompt?.list(this.sessionId)[0]?.id !== prompt.id) return;
    const mode = this.center.config.voicePromptMode;
    if (mode === 'off' || !this.backendUp || this.handoff) return;
    this.voicedPrompts.add(prompt.id);
    // 同任务同工具刚念过授权提醒（60 秒内）：卡片照弹，不再让 O5 重复念同一句（内测反馈：连续点允许时 O5 刷了一屏同样的提醒）
    if (prompt.kind === 'authorize') {
      const key = `${prompt.taskId}:${prompt.toolName}`;
      const now = Date.now();
      const last = this.recentAuthVoices.get(key);
      if (last !== undefined && now - last < AUTH_VOICE_COOLDOWN_MS) {
        this.recordWireNote('prompt_voice_skipped', { promptId: prompt.id, reason: 'repeat_authorize' });
        return;
      }
      this.recentAuthVoices.set(key, now);
      if (this.recentAuthVoices.size > 128) this.recentAuthVoices.delete(this.recentAuthVoices.keys().next().value as string);
    }
    if (mode === 'auto' && ctx.o5.textChannelSupported) {
      const queue = ctx.userPrompt?.list(this.sessionId) ?? [];
      const text = standalonePromptText(this.spokenPrompt(prompt), this.voiceApprovals ? voiceApprovable(prompt, queue) : undefined);
      const stillCurrent = (): boolean =>
        this.center.config.voicePromptMode === 'auto' &&
        ctx.o5.textChannelSupported &&
        ctx.userPrompt?.list(this.sessionId)[0]?.id === prompt.id;
      if (!this.queueBackendStandalone(text, 'prompt', stillCurrent)) ctx.o5.sendStandalone(text, 'prompt');
      this.recordWireNote('prompt_voice', { promptId: prompt.id, via: 'standalone' });
      this.recordStandaloneMetric('prompt', { promptId: prompt.id });
      this.noteProgressHeard([this.promptOwnerTask(prompt.taskId)]);
      return;
    }
    if (prompt.kind !== 'question') return;
    // 子任务名下的提问借父任务的前台管道念（子任务没有前台管道）
    const owner = this.promptOwnerTask(prompt.taskId);
    const pipes = ctx.brain.pipesOf(owner);
    if (pipes.length < (mode === 'backfill' ? 1 : 2)) return;
    const earliest = pipes[0]!;
    const sentence = this.fitSpoken(clarificationSentence(prompt));
    if (!ctx.brain.replyToPipe(owner, earliest.toolCallId, sentence)) return;
    this.noteProgressHeard([owner]);
    this.recordWireNote('prompt_voice', { promptId: prompt.id, via: 'backfill', toolCallId: earliest.toolCallId });
    ctx.brain.noteTaskControl(owner, `【澄清口播】经 ${earliest.toolCallId} 回填：${sentence}`);
  }

  /**
   * 主动进度挂载（会话开始时按配置决定，下次会话生效）：proactiveProgress=standalone（默认）就挂上节奏器
   * （proactive-progress.ts：首报 / 间隔 / 撞车 / 内容没变不报）。本会话的顶层任务一有中间消息就开始跟踪，
   * 完成 / 失败 / 进入停止即撤。句子 = speakTaskProgress（带主题、≤54 字），与查进度同一套。
   * 通道不支持（旧方言 / standaloneEnabled 关着）时不发，首报到点时在任务过程里如实记一行（每任务一次）。
   */
  private attachProactiveProgress(): void {
    const ctx = this.center.context;
    const config = this.center.config;
    if (config.proactiveProgress !== 'standalone') return;
    const sessionId = this.sessionId;
    const proactive = new ProactiveProgress({
      compose: (taskId) => this.proactiveLineFor(taskId),
      deliver: (taskId, line) => {
        if (!ctx.o5.textChannelSupported) return false;
        const text = proactiveStandaloneText(line.text, this.progressLocale());
        if (!this.queueBackendStandalone(text, 'progress')) ctx.o5.sendStandalone(text, 'progress');
        this.lastFrontInformedAt = Date.now();
        this.recordStandaloneMetric('progress', { taskId, chars: Array.from(text).length });
        // gpt-live 把 origin=progress 译成 thinking.append：只进上下文、不念（留痕如实说）
        this.recordProactiveProgress(taskId, line.text, ctx.o5.dialect === 'gpt-live' ? 'context' : 'spoken');
        return true;
      },
      onUnsupported: (taskId, line) => this.recordProactiveProgress(taskId, line.text, 'unsupported'),
      // 用户刚问了进度、兜底窗口还开着：让兜底 / 前台自己的查询去答，主动进度不抢
      canSpeak: () => this.canSpeakStandalone() && this.progressQuestion?.pending === undefined,
      lastUserVoiceAt: () => this.lastUserVoiceAt,
      lastFrontInformedAt: () => this.lastFrontInformedAt,
      firstDelayMs: config.proactiveProgressFirstMs,
      intervalMs: config.proactiveProgressIntervalMs,
    });
    this.proactive = proactive;
    this.cleanups.push(() => {
      proactive.clearAll();
      if (this.proactive === proactive) this.proactive = undefined;
    });
    this.cleanups.push(
      ctx.bus.subscribe(BUS_TOPIC_TASK_MESSAGE, (message) => {
        if (message.session_id !== sessionId || message.body_ref === undefined) return;
        const task = ctx.brain.observe(message.body_ref);
        // 子任务绝不对前台说话（brain 侧子任务消息本就不带会话号，这里再守一道）
        if (task === undefined || task.parentTaskId !== undefined || !isProgressing(task.status)) return;
        proactive.track(task.id, task.createdAt);
      }, { subscriber: 'interaction-bridge' }),
    );
    // 停止从 cancelling 起算（打断线）：用户此刻已听到「停了」，宽限期里不能再冒出进度
    for (const topic of [BUS_TOPIC_TASK_DONE, BUS_TOPIC_TASK_FAILED, BUS_TOPIC_TASK_CANCELLING, BUS_TOPIC_TASK_CANCELLED]) {
      this.cleanups.push(
        ctx.bus.subscribe(topic, (message) => {
          if (message.session_id === sessionId && message.body_ref !== undefined) proactive.clearTask(message.body_ref);
        }, { subscriber: 'interaction-bridge' }),
      );
    }
  }

  /**
   * 主动进度此刻的一句：undefined = 此刻不宜报（暂停、在等用户回答或授权——提问口播另有出口、在收尾——结论马上回，免得撞车），
   * null = 任务已不在（找不到 / 停止中 / 已结束 / 不归本会话），不再跟踪。句子带主题、≤54 字（加「【后台进度】」后 ≤60 字）。
   */
  private proactiveLineFor(taskId: string): { text: string; key: string } | undefined | null {
    const task = this.center.context.brain.observe(taskId);
    if (task === undefined || task.sessionId !== this.sessionId || task.parentTaskId !== undefined) return null;
    if (task.status === 'paused') return undefined;
    if (!isProgressing(task.status)) return null;
    const speech = this.speechTaskOf(task);
    if (speech.pendingQuestion !== undefined || speech.pendingAuthorization !== undefined) return undefined;
    // 实际阶段：快照落后于消息（上一步已出结果、这一轮在推理）时按消息校正过的为准
    const phase = effectivePhase(speech);
    if (phase === 'finalizing' || phase === 'awaiting_user' || phase === 'awaiting_auth' || phase === 'cancelling') return undefined;
    const text = speakTaskProgress(speech, Date.now(), { locale: this.progressLocale(), maxChars: PROGRESS_NOTICE_BODY_MAX_CHARS, withTopic: true });
    return { text, key: progressKey(text) };
  }

  /**
   * 主动进度留痕：spoken = 已经由文本通道递给前台（任务过程里一行「主动汇报进度：…」）；context = gpt-live（译成 thinking.append，
   * 只进上下文不念）；unsupported = 语音通道不支持主动播报（v3 等），只记录这一句本来要说什么（每任务一次）。
   * 另记 wire 备注 proactive_progress 与 trace。旁路纪律：失败不反噬。
   */
  private recordProactiveProgress(taskId: string, line: string, outcome: 'spoken' | 'context' | 'unsupported'): void {
    const ctx = this.center.context;
    try {
      const control =
        outcome === 'spoken'
          ? `主动汇报进度：${line}`
          : outcome === 'context'
            ? `主动汇报进度（只进语音模型上下文，不念）：${line}`
            : `主动汇报进度：当前语音通道不支持主动播报（只能等用户问），仅记录：${line}`;
      ctx.brain.noteTaskControl(taskId, control);
      this.recordWireNote('proactive_progress', { taskId, outcome, line });
      ctx.traceLog?.append('interaction.proactive_progress', control, { sessionId: this.sessionId, taskId, outcome });
    } catch {
      // 旁路纪律
    }
  }

  // ── 后台无管道通知（前台通知器；docs/后台主动性设计说明.md §3「无管道通知」） ──

  /**
   * 挂前台通知器与四条通知源（会话开始时按配置决定）。全部受 o5-adapter.standaloneEnabled 总开关 × 协议能力控制
   * （notifier.enabled = adapter.textChannelSupported）：开关关着或 旧方言 部署下通知器把每条都丢弃、
   * 一个 wire 帧都不发——与开关出现之前的行为完全一致。各源另有 interaction.noticeOn* 细开关（默认开）。
   * 红线：这些都是 standalone 通知，不是 tool_result——绝不走 backfill、绝不捏造 tool_call_id（§14.8）。
   */
  private attachFrontendNotifier(): void {
    this.openerFired = false; // 每次会话开始重新武装开场引子（duplex 复用时也从头来）
    const ctx = this.center.context;
    const sessionId = this.sessionId;
    const notifier = new FrontendNotifier({
      send: (text, origin) => {
        if (!this.queueBackendStandalone(text, origin)) ctx.o5.sendStandalone(text, origin);
      },
      enabled: () => ctx.o5.textChannelSupported,
      canSpeak: () => this.canSpeakStandalone(),
      lastUserVoiceAt: () => this.lastUserVoiceAt,
      onSent: (text, origin, dedupeKey) => {
        this.lastFrontInformedAt = Date.now();
        this.recordStandaloneMetric(origin, { ...(dedupeKey !== undefined ? { dedupeKey } : {}), chars: Array.from(text).length });
      },
      onDropped: (text, origin, reason) => {
        if (reason === 'disabled') return; // 开关关着 / 协议不支持是常态（v3 用户），不刷台账
        this.recordWireNote('standalone_notice_dropped', { origin, reason, chars: Array.from(text).length });
      },
    });
    this.notifier = notifier;
    this.cleanups.push(() => {
      notifier.dispose();
      if (this.notifier === notifier) this.notifier = undefined;
    });
    // (a) 后台任务无管道收尾：done / failed 都看一眼——它的前台调用在本会话台账里是不是已经没了
    if (this.center.config.noticeOnOrphanTaskDone) {
      for (const [topic, outcome] of [[BUS_TOPIC_TASK_DONE, 'done'], [BUS_TOPIC_TASK_FAILED, 'failed']] as const) {
        this.cleanups.push(
          ctx.bus.subscribe(topic, (message) => {
            if (message.body_ref === undefined) return;
            this.noticeOrphanTaskEnd(message.body_ref, outcome);
          }, { subscriber: 'interaction-bridge' }),
        );
      }
    }
    // (b) 规则闸 G3 speak 反射弧：rule-gate 把 summary 发到 cerebellum.standalone，这里是它唯一的订阅方
    if (this.center.config.noticeOnRuleHit) {
      this.cleanups.push(
        ctx.bus.subscribe(BUS_TOPIC_CEREBELLUM_STANDALONE, (message) => {
          if (message.summary.trim() === '') return;
          notifier.notify(message.summary, 'notice', { dedupeKey: `rule:${message.body_ref ?? message.summary}` });
        }, { subscriber: 'interaction-bridge' }),
      );
    }
    // (c) 新会话开场的后台回顾：上一会话「让后台做完」已完成未汇报的任务；排队到语音模型就绪后才发（canSpeak 看 ready）
    if (this.center.config.noticeOnSessionStartRecap && sessionId !== undefined) {
      try {
        const line = computeSessionStartRecap(ctx.brain.list(), readEndedSessions(ctx.sqlite.db), sessionId);
        if (line !== undefined) notifier.notify(line, 'notice', { dedupeKey: `recap:${sessionId}` });
      } catch {
        // 旁路纪律：回顾算不出来不影响开会话
      }
    }
  }

  /** 此刻能不能经 standalone 插话：后端在线且模型就绪、没在停止 / 切换 / 接力、模型没在说。 */
  private canSpeakStandalone(): boolean {
    return this.backendUp && this.backendPhase === 'ready' && !this.handoff && !this.rotation.rotating && !this.stopping && !this.speaking;
  }

  // ── 桌宠「指令操作」（surface=cua，O5 freefall 路线）：O5 实时听 + 看屏幕，直接调 act / find / check / say / draw；ctx.cua 只做定位与执行 ──

  /** LivePilot 在开口时预热。视频直控沿用通用能量检测。 */
  private observeCuaSpeech(voiced: boolean): void {
    if (voiced) {
      if (!this.cuaUserSpeaking) {
        this.cuaUserSpeaking = true;
        if (this.livePilotAudio && this.speaking) this.onModelYield();
        if (this.cuaLiveSession?.speechStart) this.cuaLiveSession.speechStart();
        else if (this.center.context.cua?.route !== 'livepilot') this.center.context.cua?.onSpeechStart(this.locale);
        this.emit({ type: 'cua.event', kind: 'speech_start', route: this.center.context.cua?.route === 'livepilot' ? 'livepilot' : 'o5', ts: Date.now() });
      }
      return;
    }
    // LivePilot already confirmed 700 ms of silence on its own 50 ms frame clock.
    if (this.cuaUserSpeaking && (this.livePilotAudio || this.userSpeech.canSwitch(CUA_SPEECH_END_SILENCE_MS))) {
      this.cuaUserSpeaking = false;
      this.cuaLiveSession?.speechEnd?.();
    }
  }

  /** 启动（或取回已启动的）O5 live 会话：O5 的 act / find / check / say / draw 落在这里，事件原样透传给浏览器。 */
  private startCuaLive(): CuaLiveSession | undefined {
    if (this.cuaLiveSession !== undefined) return this.cuaLiveSession;
    if (this.stopping || this.backendClosed) return undefined;
    const cua = this.center.context.cua;
    if (cua === undefined) return undefined;
    if (cua.route === 'livepilot' && (this.backendOff || !this.fcEnabled || !this.enabledToolNames.has('delegate_task') ||
        !this.center.context.o5.configuredCapabilities.foregroundTools || this.duplexOptions.taskPrompt !== undefined)) {
      this.emit({ type: 'cua.event', kind: 'error', route: 'livepilot', message: 'LivePilot 需要启用前台工具和后台委派。', ts: Date.now() });
      return undefined;
    }
    const controller = new AbortController();
    this.cuaLiveAbort = controller;
    this.cuaLiveSession = cua.openLiveSession({
      readAloud: (text, signal) => this.center.context.o5.readCuaText(text, signal),
      playReadout: pcm => {
        if (this.stopping || controller.signal.aborted || this.cuaUserSpeaking || this.speaking || this.handoff) return;
        this.readoutTurn = ++this.assistantTurn;
        this.emit({ type: 'audio.out', pcm: pcm.toString('base64'), sampleRate: OUTPUT_SAMPLE_RATE, turn: this.readoutTurn });
      },
      stopReadout: () => {
        if (this.readoutTurn && !this.stopping && !controller.signal.aborted && this.readoutTurn === this.assistantTurn) {
          this.emitState({ interrupted: true, interruptedTurn: this.readoutTurn });
        }
        this.readoutTurn = 0;
      },
      onClose: () => {
        if (!this.stopping && !controller.signal.aborted && this.cuaLiveAbort === controller) {
          this.emit({ type: 'cua.event', kind: 'error', route: 'livepilot', message: 'LivePilot 已停止，请重新开始指令会话。', ts: Date.now() });
        }
      },
      feedback: (text) => {
        if (this.stopping || controller.signal.aborted || !this.textChannel) return;
        if (!this.queueBackendStandalone(text, 'progress')) this.center.context.o5.sendStandalone(text, 'progress');
      },
      emit: (event: CuaEvent) => {
        if (!this.stopping) this.emit(event);
      },
      locale: this.locale,
      signal: controller.signal,
    });
    if (this.livePilotAudio && this.cuaUserSpeaking) this.cuaLiveSession.speechStart?.();
    if (cua.route !== 'livepilot') {
      cua.warmUp(this.locale);
      this.startCuaVideoPump();
    }
    return this.cuaLiveSession;
  }

  /** 结束 O5 live 会话（幂等）：关会话、中止在途定位 / 执行、停视频帧泵。 */
  private stopCuaLive(): void {
    if (this.cuaVideoTimer !== undefined) {
      clearInterval(this.cuaVideoTimer);
      this.cuaVideoTimer = undefined;
    }
    this.cuaVideoInflight = false;
    const session = this.cuaLiveSession;
    this.cuaUserSpeaking = false;
    this.cuaLiveAbort?.abort();
    this.cuaLiveSession = undefined;
    try {
      session?.close();
    } catch {
      // 收尾失败不影响其余清理
    }
    this.cuaLiveAbort = undefined;
  }

  /** 视频帧泵（仅本会话 mediaMode=video 时）：每秒取一帧屏幕作为 O5 的 video 输入（立刻先取一帧）。 */
  private startCuaVideoPump(): void {
    if (this.cuaVideoTimer !== undefined || this.mediaMode !== 'video') return;
    const tick = (): void => {
      if (this.stopping || this.cuaVideoInflight) return;
      const cua = this.center.context.cua;
      if (cua === undefined) return;
      this.cuaVideoInflight = true;
      void cua
        .captureVideoFrame()
        .then((frame) => {
          if (frame === undefined || this.stopping) return;
          this.lastVideoFrame = frame;
          this.lastVideoFrameAt = Date.now();
          this.lastVideoFrameSource = 'cua';
        })
        .catch(() => undefined)
        .finally(() => {
          this.cuaVideoInflight = false;
        });
    };
    tick();
    this.cuaVideoTimer = setInterval(tick, CUA_VIDEO_FRAME_INTERVAL_MS);
    this.cuaVideoTimer.unref?.();
  }

  /** O5 直接调 act / find / check / say / draw：交给 live 会话执行，结果（JSON）原样回填给 O5。 */
  private async handleCuaLiveTool(toolCallId: string, name: string, argsRaw: string, startedAt: number): Promise<void> {
    const session = this.startCuaLive();
    if (session === undefined) {
      this.backfill(toolCallId, JSON.stringify({ ok: false, error: 'cua_unavailable' }), startedAt, 'failed', { name, rawResult: true, refId: toolCallId });
      return;
    }
    let args: Record<string, unknown> = {};
    let invalid = false;
    try {
      const parsed: unknown = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) invalid = true;
      else args = parsed as Record<string, unknown>;
    } catch {
      invalid = true;
    }
    if (this.livePilotAudio && this.liveSpeech.stale && args.cmd !== 'stop') {
      this.backfill(toolCallId, JSON.stringify({ status: 'cancelled', silent: true, say: '' }), startedAt,
        'cancelled', { name, rawResult: true, refId: toolCallId });
      this.recordWireNote('livepilot_stale_delegate', { toolCallId });
      return;
    }
    try {
      const outcome = await session.callTool({ id: toolCallId, name, args, rawArgs: argsRaw, ...(invalid ? { invalid: true } : {}) });
      if (this.stopping) return;
      this.backfill(toolCallId, outcome.text, startedAt, outcome.ok ? 'done' : 'failed', {
        name,
        rawResult: true, refId: toolCallId,
        logResult: outcome.text.slice(0, 200),
      });
    } catch (error) {
      if (this.stopping) return;
      const message = error instanceof Error ? error.message : String(error);
      this.backfill(toolCallId, JSON.stringify({ ok: false, error: message }), startedAt, 'failed', { name, rawResult: true, refId: toolCallId });
    }
  }

  /**
   * 会话开场引子（sessionOpenerEnabled）：首个后端会话建立就绪后注入一次，让语音模型主动说一句开场白。
   * 每会话只处理一次（openerFired），轮换 / 预热交接产生的 session.created 走 handoffReady 分支、根本不进这里；
   * 真发走前台通知器同一条 standalone 发送路径，origin=typed——由协议 codec 包成「当作用户在跟你说话，立刻口头回应」
   * （v4 实测唯一稳定让模型开口的约定），不自己再包一层。通道不支持（开关关 / 旧方言）时只记一行 wire note。
   */
  private maybeSendSessionOpener(): void {
    if (this.openerFired) {
      this.recordWireNote('session_opener_skipped', { reason: 'already_fired' });
      return;
    }
    // 桌宠「指令操作」（surface=cua，O5 freefall 路线）：不说开场白，启动 O5 live 会话（O5 直接调 act / find / check / say / draw），
    // 并拉起辅助进程 / 预热定位模型 / 启动视频帧泵
    if (this.surface === 'cua' && this.center.context.cua !== undefined) {
      this.openerFired = true;
      this.recordWireNote('session_opener_skipped', { reason: 'cua_surface' });
      if (!this.startCuaLive()) return;
      this.emit({ type: 'cua.event', kind: 'ready', route: this.center.context.cua?.route === 'livepilot' ? 'livepilot' : 'o5', ts: Date.now() });
      return;
    }
    if (this.handoff !== undefined || this.rotation.rotating) {
      // 防御：轮换 / 接力期的 created 不该走到这里（走 handoffReady）；真到了也不当作首次开场
      this.recordWireNote('session_opener_skipped', { reason: 'rotation' });
      return;
    }
    this.openerFired = true;
    if (!this.center.config.sessionOpenerEnabled) {
      this.recordWireNote('session_opener_skipped', { reason: 'disabled' });
      return;
    }
    const ctx = this.center.context;
    // coding 前台会话另有自己的开关（coding-agent.sessionOpenerEnabled，默认关）；原管理界面会话不看它
    if (this.surface === 'coding' && ctx.codingAgent !== undefined && !ctx.codingAgent.sessionOpenerAllowed()) {
      this.recordWireNote('session_opener_skipped', { reason: 'coding_surface_disabled' });
      return;
    }
    if (this.notifier === undefined || !ctx.o5.textChannelSupported) {
      this.recordWireNote('session_opener_skipped', { reason: 'channel_unsupported' });
      return;
    }
    if (!isSemanticDialect(ctx.o5.dialect)) {
      // 开场引子是 O5 语音模型特性（缓解「停在 listen 不回复」）；gpt-live 等非 O5 协议虽支持 standalone 也不注入
      this.recordWireNote('session_opener_skipped', { reason: 'dialect_excluded' });
      return;
    }
    const configured = this.center.config.sessionOpenerPrompt.trim();
    const prompt = configured !== '' ? configured : DEFAULT_SESSION_OPENER_PROMPT;
    const accepted = this.notifier.notify(prompt, 'typed', {
      dedupeKey: `opener:${this.sessionId ?? ''}`,
      maxChars: SESSION_OPENER_MAX_CHARS,
    });
    this.recordWireNote(accepted ? 'session_opener_sent' : 'session_opener_skipped', {
      chars: Array.from(prompt).length,
      ...(accepted ? {} : { reason: 'not_delivered' }),
    });
  }

  /**
   * 任务终态时它在本会话还有没有活的前台管道：有开放的（正常回填会闭合它）或已用结论闭合的（已经答过）→ 不是孤儿；
   * 全部 rotated / aborted / session_gone 或本会话台账里根本没有（cron / 规则闸 / 上一会话遗留）→ 孤儿，发一句 notice。
   */
  private noticeOrphanTaskEnd(taskId: string, outcome: 'done' | 'failed'): void {
    const notifier = this.notifier;
    if (notifier === undefined || this.noticedTasks.has(taskId)) return;
    const ctx = this.center.context;
    const task = ctx.brain.observe(taskId);
    if (task === undefined || task.parentTaskId !== undefined) return;
    const ids = [task.toolCallId, ...(task.pipes ?? []).map((pipe) => pipe.toolCallId)].filter((id): id is string => id !== undefined);
    for (const id of ids) {
      const entry = this.pipes.get(id);
      if (entry === undefined) continue;
      if (entry.state === 'open') return;
      if (entry.closedAs === 'result' || entry.closedAs === 'ignore' || entry.closedAs === 'cancel_notice') return;
    }
    this.noticedTasks.add(taskId);
    const accepted = notifier.notify(noticeForTaskEnd(task, outcome), 'notice', { dedupeKey: `task:${taskId}` });
    if (accepted) this.recordWireNote('orphan_task_notice', { taskId, outcome, pipes: ids.length });
  }

  // ── 算式提问兜底（calc-question.ts）：用户问算式、前台没调 calculate → 留痕并（能的话）补报真实结果；口播声称算过却没调 → 留痕 ──

  /** 挂算式提问窗口（会话开始时；屏蔽后台的档位不挂——评测只测前台模型本身）。会话停止 / 结束清计时器。 */
  private attachCalcQuestionWatch(): void {
    const ctx = this.center.context;
    const watch = new CalcQuestionWatch({
      calculateOnSurface: () => this.enabledToolNames.has('calculate'),
      // 与前台 calculate 调用同一个 worker（brain 注册项）；不建任务、不进 ReAct
      calculate: async (expression) =>
        (
          await ctx.brain.executeTool('calculate', JSON.stringify({ expression }), {
            taskId: this.frontTaskId('session'),
            ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
            surface: 'frontend',
            runtime: this.runtimeContext([]),
          })
        ).spoken,
      speaking: () => this.speaking,
      hasActiveWork: () =>
        this.pipes.openIds().length > 0 ||
        ctx.brain.list().some((task) => task.sessionId === this.sessionId && task.parentTaskId === undefined && isProgressing(task.status)),
      lastInformedAt: () => this.lastFrontInformedAt,
      deliver: (text, dedupeKey) => {
        if (!this.center.config.noticeOnUncalculatedArithmetic) return 'disabled';
        if (this.notifier === undefined || !ctx.o5.textChannelSupported) return 'unsupported';
        return this.notifier.notify(text, 'notice', { dedupeKey }) ? 'spoken' : 'repeated';
      },
      note: (type, payload, summary) => {
        this.recordWireNote(type, payload);
        ctx.traceLog?.append(`interaction.${type}`, summary, { sessionId: this.sessionId, ...payload });
      },
    });
    this.calcQuestion = watch;
    this.cleanups.push(() => {
      watch.clear();
      if (this.calcQuestion === watch) this.calcQuestion = undefined;
    });
  }

  // ── 进度提问兜底（progress-question.ts）：用户语音问进度、前台没去查 → 留痕并（能的话）补报真实进度 ──

  /** 挂进度提问窗口（会话开始时；屏蔽后台的档位不挂）。会话停止 / 结束清计时器。 */
  private attachProgressQuestionWatch(): void {
    const watch = new ProgressQuestionWatch({ onExpire: (question) => this.answerUnqueriedProgress(question) });
    this.progressQuestion = watch;
    this.cleanups.push(() => {
      watch.clear();
      if (this.progressQuestion === watch) this.progressQuestion = undefined;
    });
  }

  /**
   * 用户一句语音定稿：规则引擎判成进度提问（query / progress）且本会话有在办 / 两分钟内刚结束的顶层任务 → 开窗；
   * 否则撤窗（窗口内又来一句按新句子重判）。定稿前 3 秒内前台已调过 delegate_task 的不开窗（前台听音频，常比定稿快）。
   * 旁路纪律：判定失败不影响转写下发。
   */
  private considerProgressQuestion(text: string): void {
    const watch = this.progressQuestion;
    if (watch === undefined || this.stopping) return;
    try {
      const ctx = this.center.context;
      if (!ctx.brain.enabled) return;
      const now = Date.now();
      const scope = progressQuestionScope(ctx.brain.list(), this.sessionId, now);
      watch.ask(scope !== undefined ? judgeProgressQuestion(this.routerInput(text), scope, now) : undefined);
    } catch {
      watch.clear();
    }
  }

  /**
   * 窗口到期、前台没调 delegate_task：按此刻的任务状态现算进度句（unqueriedProgressLine），总是留痕——说到的任务上各一行
   * control、wire 备注 progress_question_unqueried、trace；开关 noticeOnUnqueriedProgress 开着且通道支持独立通知时，
   * 再经通知器递给前台一句（origin=notice：v4 是 standalone_event，gpt-live 译成会被转述的 commentary）。
   *
   * 撞车保护：提问前 3 秒起前台收到过任何回填 / 通知（任务恰好收尾、结论正在念）→ 不再递，只留痕（outcome=answered）。
   *
   * 节流取舍：不走 throttledProgress 的「和刚才一样」——前台没查过、用户没听到过，对他们不是重复；只有同样的内容 10 秒内
   * 刚经查询回填 / 上次补报递给过前台（它的上下文里已有）才不再递，只留痕。递出去后记进节流表：紧跟着的前台查询照常回
   * 「进度和刚才说的一样」。同任务同内容的补报 60 秒内只递一次（通知器 dedupeKey 带任务键 + 内容键；内容变了照递）。
   */
  private answerUnqueriedProgress(question: ProgressQuestion): void {
    if (this.stopping || this.sessionId === undefined) return;
    const ctx = this.center.context;
    try {
      const scope = progressQuestionScope(ctx.brain.list(), this.sessionId, Date.now());
      if (scope === undefined) return;
      const { key, line, progressing, taskIds } = this.unqueriedProgressLine(scope, question);
      const contentKey = progressKey(line);
      const notifier = this.notifier;
      let outcome: UnqueriedOutcome;
      if (!this.center.config.noticeOnUnqueriedProgress) outcome = 'disabled';
      else if (notifier === undefined || !ctx.o5.textChannelSupported) outcome = 'unsupported';
      // 提问前后前台刚收到过回填 / 通知（多半正是任务结论，模型正在念）：再递一句进度只会重复
      else if (this.lastFrontInformedAt >= question.askedAt - PROGRESS_QUESTION_LOOKBACK_MS) outcome = 'answered';
      else if (this.recentlyDelivered(key, contentKey)) outcome = 'repeated';
      else {
        const accepted = notifier.notify(unqueriedNoticeText(line), 'notice', {
          dedupeKey: `progress-question:${key}:${contentKey}`,
          // 英文句子按字母算长得多：通知上限同 progress-report 的折算口径放宽
          ...(this.progressLocale() === 'en' ? { maxChars: UNQUERIED_NOTICE_MAX_CHARS_EN } : {}),
        });
        outcome = accepted ? 'spoken' : 'repeated';
      }
      if (outcome === 'spoken' && progressing) this.lastProgressSpeech.set(key, { key: contentKey, at: Date.now() });
      if (outcome === 'spoken') this.noteProgressHeard(taskIds);
      const control = unqueriedControlText(line, outcome);
      for (const taskId of taskIds) ctx.brain.noteTaskControl(taskId, control);
      // 对话流标记「助手没去查进度（已自动补报）」：没有调用，toolCallId 缺省
      this.emitDelegationAction({
        action: 'unqueried',
        ...(outcome === 'spoken' ? { detail: 'reported' as const } : {}),
        ...(taskIds.length === 1 ? { taskId: taskIds[0]! } : {}),
        taskIds,
        count: taskIds.length,
        text: question.text,
        reply: line,
        ts: Date.now(),
      });
      this.recordWireNote('progress_question_unqueried', {
        text: question.text,
        taskIds,
        line,
        spoken: outcome === 'spoken',
        outcome,
        waitedMs: Date.now() - question.askedAt,
      });
      ctx.traceLog?.append('interaction.progress_question', control, {
        sessionId: this.sessionId,
        taskIds,
        outcome,
        question: question.text,
        confidence: question.confidence,
      });
    } catch {
      // 旁路纪律：兜底失败不反噬会话
    }
  }

  /**
   * 兜底要说的那句：有在办任务时，用户点名了 / 只有一个 / 最近提到的（规则把握 ≥0.8）说那一个，多任务靠猜的说合并句
   * （同查询形态不带 task_id）；没有在办 → 刚结束的那个（「已经办完了：…」「没办成：…」）。
   */
  private unqueriedProgressLine(
    scope: { active: DelegateTask[]; ended?: DelegateTask },
    question: ProgressQuestion,
  ): { key: string; line: string; progressing: boolean; taskIds: string[] } {
    // 补报经通知器递（≤60 字，含「【后台进度】」）：进行中那句按通知预算成句，免得被截成半句
    const budget: SpeakProgressOptions = { maxChars: PROGRESS_NOTICE_BODY_MAX_CHARS };
    const target = scope.active.find((task) => task.id === question.taskId);
    if (target !== undefined && (scope.active.length === 1 || question.confidence >= RULE_CONFIDENT)) {
      return { key: target.id, line: this.progressLineFor(target.id, budget), progressing: isProgressing(target.status), taskIds: [target.id] };
    }
    if (scope.active.length > 0) return this.sessionProgressLine(scope.active, budget);
    const ended = scope.ended!;
    return { key: ended.id, line: this.progressLineFor(ended.id, budget), progressing: false, taskIds: [ended.id] };
  }

  /** 同样的进度（内容键）10 秒内刚经查询回填 / 补报递给过前台（节流表口径同 throttledProgress）。 */
  private recentlyDelivered(key: string, contentKey: string): boolean {
    const last = this.lastProgressSpeech.get(key);
    return last !== undefined && Date.now() - last.at < PROGRESS_SPEECH_MIN_INTERVAL_MS && last.key === contentKey;
  }

  /** 经 standalone 发出一条后的指标（standalone_notice{origin}）；wire 台账由各发送点自己记。 */
  private recordStandaloneMetric(origin: StandaloneOrigin, payload: Record<string, unknown>): void {
    this.recordWireNote('standalone_sent', { origin, ...payload });
    try {
      this.center.context.metrics?.record({
        kind: METRIC_KIND.STANDALONE_NOTICE,
        value: 1,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        payload: { origin, ...payload },
      });
    } catch {
      // 旁路纪律
    }
  }

  /** 动态工具前台投影热更新：同步本地会话闸门，并作为 input event 推给当前 O5 session。 */
  private updateCurrentSessionTool(event: FrontendToolProjectionEvent): void {
    this.frontendToolsVersion++;
    if (
      this.sessionId === undefined ||
      this.stopping ||
      !this.fcEnabled ||
      !this.center.context.o5.liveToolUpdateEnabled
    ) {
      return;
    }
    const name = event.definition.function.name;
    if (event.action === 'upsert') this.enabledToolNames.add(name);
    else this.enabledToolNames.delete(name);
    this.center.context.o5.pushToolDefinition(event.action, event.definition);
  }

  /**
   * 交互卡片点选：浏览器 WS `card.event` 上行 → 本桥 → brain。
   * 完全绕过 O5 worker（旧方言 真机不支持 input.standalone，发进会杀会话）。点选的回应是后台处理后
   * 下发的 `card.update`（新卡片）——这里不回填任何 MiniCPM-o 5.5 tool_result，只把事件交给 brain。
   */
  private delegateCardEvent(message: CardEventMessage): void {
    const ctx = this.center.context;
    const actionId = message.actionId;
    if (actionId === '') return;
    // 屏蔽后台的档位：卡片点选不再交给 brain（后台路径），只留痕
    if (this.backendOff) {
      this.recordWireNote('card_event_rejected', { actionId, reason: BACKEND_DISABLED_REASON });
      return;
    }
    const context = {
      // 点选归属只认卡片自带的 cardId（本会话任务号）；否则会话级，不猜「最新任务」
      taskId: this.cardOwnerTaskId(message.cardId),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
    };
    const args = {
      ...(actionId !== undefined ? { action_id: actionId } : {}),
      ...(message.eventId !== undefined ? { event_id: message.eventId } : {}),
      ...(message.cardId !== undefined ? { card_id: message.cardId } : {}),
      ...(message.payload !== undefined ? { payload: message.payload } : {}),
    };
    ctx.brain
      .executeTool('card_event', args, context)
      .then((result) => {
        const card = coerceCard(result.card);
        if (card === null) return; // 后台没产新卡：点选无交互结果，不推任何帧
        this.emit({
          type: 'card.update',
          ...(message.cardId !== undefined ? { cardId: message.cardId } : {}),
          ...(message.eventId !== undefined ? { eventId: message.eventId } : {}),
          card,
          ts: Date.now(),
        });
      })
      .catch(() => {
        // 旁路：点选失败绝不反噬会话/回填，静默丢弃
      });
  }

  /**
   * 失败/取消收口：首管道 + 全部仍开放的管道恰好闭合一次——最新一条回 text，其余回【忽略】（不让前台把同一句
   * 失败/取消连念几遍；已闭合 / 已被模型放弃的管道跳过，不重复回填）。
   */
  private backfillAllPipes(
    taskId: string,
    firstToolCallId: string,
    text: string,
    _startedAt: number,
    status: ToolLogStatus,
    _name: string,
  ): void {
    this.closeTaskPipes(taskId, firstToolCallId, text, status, text === TASK_CANCELLED_BACKFILL_NOTICE ? 'cancel_notice' : 'result');
  }

  /** 前台直调工具的执行归属（会话级，不挂任务）。 */
  private frontTaskId(prefix: 'session' | 'card'): string {
    return `${prefix}_${this.sessionId ?? 'none'}`;
  }

  /** 卡片交互的归属：调用/点选自带的任务号属于本会话才认，否则会话级。 */
  private cardOwnerTaskId(cardId: unknown): string {
    if (typeof cardId === 'string' && cardId !== '') {
      const task = this.center.context.brain.observe(cardId);
      if (task !== undefined && task.sessionId === this.sessionId && task.parentTaskId === undefined) return task.id;
    }
    return this.frontTaskId('card');
  }

  /**
   * tool_result 回填（≤2048B 原子 / 超限 delta+done 由 adapter 处理）并更新工具日志。
   * 配对计时落 tool_call_ms（§12.5）：o5 侧 tool_call 检出（handleToolCall 的 startedAt）
   * → 本次回填完成，即前台视角的工具调用全程时延。delegate_task 以委派 id 为 refId
   * （并入监控页 delegations trace 聚合），其余前台工具以 tool_call_id 为 refId。
   */
  /**
   * 任务收尾时结算本任务的内容块，返回贴在结论尾部的尾注（无块回空串）。
   *
   * 1. 先把块统一绑到「产出它的 delegate_task 调用」（本次 toolCallId）：show_card 的 tool_call_id 分支按它 `listByToolCall`
   *    反查，前端也按它 `GET /content-blocks?toolCallId=` 找回本次调用产出的块。多管道收尾时每条回填都回显同一个 canonical id。
   * 2. interaction.contentBlockAutoShow 开（默认）：直接下发 `content.block` 帧（最新 ≤ CONTENT_BLOCK_AUTO_SHOW_MAX 块），
   *    尾注说「内容卡片已展示在屏幕上，一句话转述即可、不要再调 show_card」——后台结论里的「详细内容在屏幕上」在用户听到时已经成立
   *    （2026-10-10 反馈：此前只登记不展示、等前台再调 show_card，而线上语音模型从不这么做，用户屏幕上永远是空的）。
   *    关：保持 2026-09-16 的口径，只给元信息、由前台决定要不要调 show_card（那条路另受 o5-adapter.contentBlockEnabled）。
   *
   * 尾注只进结论尾部（uncached tail），绝不进 system 段（缓存前缀纪律 §14.12）。旁路纪律：任何一步失败都不影响结论回填。
   */
  private settleContentBlocks(taskId: string, toolCallId: string): string {
    try {
      const ctx = this.center.context;
      const store = ctx.contentBlocks;
      if (store === undefined) return '';
      const ids = ctx.brain.contentBlocksOf(taskId);
      if (ids.length === 0) return '';
      const records = ids
        .map((blockId) => store.bindToToolCall(blockId, toolCallId) ?? store.get(blockId))
        .filter((record): record is ContentBlockRecord => record !== null);
      if (records.length === 0) return '';
      if (!this.center.config.contentBlockAutoShow) return store.hintFor(records, toolCallId);
      const shown = records.slice(-CONTENT_BLOCK_AUTO_SHOW_MAX);
      for (const record of shown) {
        this.emit({
          type: 'content.block',
          ...(record.taskId !== null ? { delegationId: record.taskId } : {}),
          toolCallId: record.toolCallId ?? toolCallId,
          seq: record.seq,
          block: record.block,
          ts: Date.now(),
        });
      }
      return store.shownNoteFor(shown);
    } catch {
      return '';
    }
  }

  /**
   * show_card 的 block 分支：按产出块的 delegate_task 调用 id 反查已存内容块并下发。
   *
   * 展示入口统一后（2026-09-16），前台不再记 blk_N，只在 show_card 顶层填 tool_call_id
   * （= 那次 delegate_task 的调用 id）。这里 `listByToolCall` 取该 id 名下最新一块下发
   * （一任务多块取最新，配合「一次回答最多一张」）。前端仍按 blockId 去重渲染，切换引用键不动渲染。
   *
   * 受 contentBlockEnabled 总闸控（默认关，等 checkpoint 训练到位）：关时只回 disabled，
   * 不影响 show_card 自产六型卡片路径。
   *
   * @param ref        反查键：产出块的 delegate_task 调用 tool_call_id
   * @param toolCallId 本次 show_card 调用自身的 id（回填目标）
   */
  private showBlockByToolCall(ref: string, toolCallId: string, startedAt: number, name: string): void {
    const ctx = this.center.context;
    if (!ctx.o5.config.contentBlockEnabled) {
      this.backfill(toolCallId, JSON.stringify({ status: 'rejected', reason: 'disabled' }), startedAt, 'done', {
        name,
        refId: toolCallId,
      });
      return;
    }
    const lookup = (key: string): ContentBlockRecord | null => ctx.contentBlocks?.listByToolCall(key).at(-1) ?? null;
    // 块绑在产出它的 delegate_task 调用的内部 id 上；会话切换后内部 id 带 .g<n> 后缀，模型抄回来时可能把后缀丢了——
    // 先按原样查，查不到再按当前代次补后缀查一次
    const record =
      lookup(ref) ??
      (generationOfToolCallId(ref) === FIRST_GENERATION && this.rotation.generation > FIRST_GENERATION
        ? lookup(toInternalToolCallId(ref, this.rotation.generation))
        : null);
    if (record !== null) {
      // 归属以内容块自身登记的任务为准（调用能确定归属），不按「最新任务」猜
      const delegationId = record.taskId ?? undefined;
      this.emit({
        type: 'content.block',
        ...(delegationId !== undefined ? { delegationId } : {}),
        // 前端按 blockId 去重渲染，这个 toolCallId 只是元信息：以登记值（后台产块时已绑）为准。
        toolCallId: record.toolCallId ?? ref,
        seq: record.seq,
        block: record.block,
        ts: Date.now(),
      });
    }
    const result =
      record === null
        ? { status: 'rejected', reason: 'unknown_block' }
        : { status: 'shown', block_id: record.blockId, lines: record.block.lineCount };
    this.backfill(toolCallId, JSON.stringify(result), startedAt, 'done', { name, refId: toolCallId });
  }

  private async handleMemoryRetrieve(toolCallId: string, argsRaw: string, startedAt: number): Promise<void> {
    const metric = { name: 'retrieve_memory', refId: toolCallId };
    let args: unknown;
    try { args = JSON.parse(argsRaw); } catch { args = null; }
    const parsed = retrieveMemoryArgsSchema.safeParse(args);
    if (!parsed.success) {
      this.backfill(toolCallId, '[参数错误] retrieve_memory 只接受非空 query（最多 1000 字符）。', startedAt, 'failed', metric);
      return;
    }
    const memory = this.center.context.foregroundMemory;
    if (!memory?.enabled || !this.memoryNamespace) {
      this.backfill(toolCallId, '[已停用] 前台记忆服务不可用。', startedAt, 'failed', metric);
      return;
    }
    try {
      const result = await memory.retrieve(parsed.data.query, this.memoryNamespace, this.pipes.signalFor(toolCallId));
      this.backfill(toolCallId, JSON.stringify(result), startedAt, 'done', metric);
    } catch {
      this.backfill(toolCallId, '[工具失败] 记忆检索暂时不可用。', startedAt, 'failed', metric);
    }
  }

  /** 回填一次前台调用。返回结论是否真推给了 O5（只补日志 / 被台账拒收 / 连接不在 / 上一代的调用都返回 false）。 */
  private backfill(
    toolCallId: string,
    result: string,
    startedAt: number,
    status: ToolLogStatus,
    metric: { name: string; refId: string; rawResult?: boolean; logResult?: string; atomic?: boolean },
    closeKind?: PipeCloseKind,
    onDelivered?: () => void,
  ): boolean {
    if (
      this.delayingBackendInputs &&
      this.backendUp &&
      !this.backendClosed &&
      !this.stopping &&
      this.pipes.isOpen(toolCallId) &&
      generationOfToolCallId(toolCallId) === this.modelGeneration &&
      !this.deferredBackendInputs.some((input) => input.kind === 'tool_result' && input.toolCallId === toolCallId)
    ) {
      this.deferredBackendInputs.push({
        kind: 'tool_result',
        generation: this.modelGeneration,
        toolCallId,
        result,
        startedAt,
        status,
        metric,
        closeKind,
        onDelivered,
      });
      this.recordWireNote('backend_injection_queued', { kind: 'tool_result', toolCallId });
      return true;
    }
    // 管道台账认领：每个前台调用恰好闭合一次。已闭合 / 已被模型放弃 / 会话已结束 / 从未下发的 id 一律丢弃
    const kind: PipeCloseKind =
      closeKind ?? (result === PIPE_IGNORE_ACK ? 'ignore' : result === TASK_CANCELLED_BACKFILL_NOTICE ? 'cancel_notice' : 'result');
    const claim = this.pipes.claim(toolCallId, kind);
    if (!claim.ok) {
      // 「让后台做完」的任务在会话关闭后收尾（session_gone）/ 上一代连接上的委派在会话切换后收尾（rotated）：
      // 台账里这些调用已闭合（绝不再推 O5——旧连接已关；新连接没下发过这个 id，无主 tool_result 会让 O5 断会话），
      // 只把最终结论补记进本会话的工具日志，每个调用一次
      if ((claim.reason === 'session_gone' || claim.reason === 'rotated') && this.keptToolCalls.delete(toolCallId)) {
        // 送达方式保持 session_gone / rotated（没有送达 O5，训练导出据此不落回填段）
        this.updateToolLog(toolCallId, status, metric.logResult ?? result, Date.now() - startedAt, claim.reason);
        return false;
      }
      this.noteBackfillDropped(toolCallId, metric.name, kind, claim.reason);
      return false;
    }
    // 防御：会话已收尾却仍有调用在台账里开着（stop() 的 closePipesOnSessionEnd 已把开放调用全部闭合为
    // session_gone，「让后台做完」的调用走上面的补记分支，正常走不到这里）——绝不再推 O5（旧连接已关，
    // 共享的 o5 适配器此时可能已归下一个会话），只落这一条终态日志；没有回填也就不记回填时延与回合 span。
    if (this.stopping) {
      this.updateToolLog(toolCallId, status, metric.logResult ?? result, Date.now() - startedAt, 'session_gone');
      return false;
    }
    // 委派结论包口播指令；【忽略】ACK / 「后台任务已取消。」（契约字面量，小脑按原文识别）/
    // 非委派工具的 JSON 回填一律原样；进度查询形态（delegate_task 只带 task_id）以 rawResult
    // 标记——结构化 JSON 不包口播指令，否则模型会把 JSON 念出来；日志/审计仍存原文。
    // 前台模型会自动转述回填的协议（gpt-live commentary）不包口播指令——包了反而会把「请转述…」念出来
    const wraps =
      metric.name === 'delegate_task' &&
      !this.center.context.o5.capabilities.narratesBackfill &&
      metric.rawResult !== true &&
      result !== PIPE_IGNORE_ACK &&
      result !== TASK_CANCELLED_BACKFILL_NOTICE &&
      // 档位硬拒的结构化 JSON 不包口播指令（包了模型会把 JSON 念出来；它也不是「后台回复」）
      result !== BACKEND_DISABLED_BACKFILL;
    const wrap = (text: string): string => (wraps ? this.wrapSpeakDirective(text) : text);
    // 原子回填（多管道）：包上口播指令后仍 ≤2048B——超出就截断正文并注明省略（适配器不会再拆 delta）
    const wire = wrap(metric.atomic === true ? fitAtomic(result, wrap) : result);
    const tracked = isSemanticDialect(this.center.context.o5.dialect)
      ? this.handoffResults.add(toolCallId, JSON.stringify({ taskId: metric.refId, callId: toolCallId, tool: metric.name,
        request: metric.refId ? this.center.context.brain.observe(metric.refId)?.request : undefined,
        status, result: wire })) : undefined;
    // 送达方式落库（tool_call_log.close_kind）：真推给了 O5 才记台账的闭合方式（result / ignore / cancel_notice），
    // 语音模型连接不在 / 推送失败记 undelivered——训练数据导出只给真送达的调用落回填段
    let delivered = false;
    let deliveredAs: ToolLogCloseKind = 'undelivered';
    if (this.backendUp) {
      const generation = generationOfToolCallId(toolCallId);
      // 只有预热交接（warmup 在）才排队给 B；单轮切换 drain 期间 A 仍在线，照常回填给 A（drain 本就在等这些结果）
      if (tracked && ((this.handoff && this.warmup) || generation !== this.rotation.generation)) {
        this.flushHandoffResults();
        delivered = tracked.sentGeneration === this.modelGeneration;
        deliveredAs = delivered ? 'rotated' : 'undelivered';
      } else if (generation !== this.rotation.generation) {
        // 第二道保险（第一道是切换时的台账闭合 rotated）：上一代连接上的调用绝不回填给新连接——新连接没下发过这个 id，
        // 无主 tool_result 会让 O5 当场断会话（architecture §14.8）。只落日志
        this.recordWireNote('backfill_stale_generation', { toolCallId, name: metric.name, generation, current: this.rotation.generation });
        deliveredAs = 'rotated';
      } else {
        try {
          // 回填前还原成 O5 下发的原始 tool_call_id（内部 id 的代次后缀只在 bridge / brain / 台账里）
          this.center.context.o5.pushToolResult(toWireToolCallId(toolCallId), wire);
          if (tracked) tracked.sentGeneration = this.modelGeneration;
          delivered = true;
          deliveredAs = kind;
          if (kind !== 'ignore') this.lastFrontInformedAt = Date.now();
          if (wraps) this.armSpeakNudge();
        } catch {
          // 回填失败（连接已断）：日志仍记，浏览器已有 delegation.update
        }
      }
    }
    this.updateToolLog(toolCallId, status, metric.logResult ?? result, Date.now() - startedAt, deliveredAs);
    this.emitForegroundTool(toolCallId, metric.name, status === 'done' ? 'done' : status === 'cancelled' ? 'aborted' : 'failed', {
      result: metric.logResult ?? result,
    });
    // 回合 trace 补桩：tool_call 检出→回填完成全程（delegate_task 时 refId=委派 id，
    // 与 metrics 订阅关联进来的 delegation_* 逐段 span 同一回合内可对照）
    this.center.context.turnTrace?.addSpan(this.sessionId, `tool:${metric.name}`, startedAt, Date.now() - startedAt, {
      status,
      toolCallId,
      refId: metric.refId,
    });
    // 旁路纪律：插桩失败绝不反噬回填链路
    try {
      this.center.context.metrics?.record({
        kind: METRIC_KIND.TOOL_CALL,
        refId: metric.refId,
        value: Date.now() - startedAt,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        // 被停下的调用不算工具失败（监控页失败计数只数 error）
        payload: { name: metric.name, status: status === 'done' ? 'ok' : status === 'cancelled' ? 'cancelled' : 'error', toolCallId },
      });
    } catch {
      // 同上
    }
    if (delivered) onDelivered?.();
    return delivered;
  }

  /** 回填被台账丢弃：wire 台账 + 指标（bridge.backfill_dropped），旁路纪律不抛错。 */
  private noteBackfillDropped(toolCallId: string, name: string, kind: PipeCloseKind, reason: BackfillDropReason): void {
    this.recordWireNote('backfill_dropped', { toolCallId, name, kind, reason });
    try {
      this.center.context.metrics?.record({
        kind: METRIC_KIND.BRIDGE_BACKFILL_DROPPED,
        value: 1,
        refId: toolCallId,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        payload: { name, kind, reason },
      });
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 委派结论 → 口播指令包装（模板留空=原样；占位符缺失=指令 + 空格 + 结论）。
   * 英文等非中文 base 的会话：配置仍是中文默认指令时换成该语种的默认指令（center.speakDirectiveFor）。
   */
  private wrapSpeakDirective(result: string): string {
    const template = this.center.speakDirectiveFor(this.center.promptLanguageFor(this.locale).base).trim();
    if (template === '') return result;
    return template.includes(SPEAK_DIRECTIVE_PLACEHOLDER)
      ? template.replace(SPEAK_DIRECTIVE_PLACEHOLDER, result)
      : `${template} ${result}`;
  }

  /**
   * 回填后开口兜底：计时器到点 O5 仍未 spoken.delta → 下一拍带 force_listen（与打断同一唤醒机制，
   * 让模型重新决策一次），最多戳 speakNudgeMaxAttempts 次。开口 / 打断 / 会话结束即清。
   */
  private armSpeakNudge(): void {
    const { speakNudgeTimeoutMs, speakNudgeMaxAttempts } = this.center.config;
    this.clearSpeakNudge();
    if (speakNudgeTimeoutMs <= 0 || speakNudgeMaxAttempts <= 0) return;
    if (!this.center.context.o5.capabilities.forceListen) return; // 兜底靠 force_listen，协议没有就不启用
    this.scheduleSpeakNudge();
  }

  /** 起一轮等待：到点仍未开口 → 标记下一拍 force_listen，等该拍上行后再决定是否续戳。 */
  private scheduleSpeakNudge(): void {
    const { speakNudgeTimeoutMs } = this.center.config;
    if (speakNudgeTimeoutMs <= 0) return;
    this.speakNudgeTimer = setTimeout(() => {
      this.speakNudgeTimer = undefined;
      if (!this.backendUp) return;
      // 垫场口播还没念完：等它收束（turn_eos）再算超时，不打断也不算次数
      if (this.speaking) {
        this.scheduleSpeakNudge();
        return;
      }
      this.speakNudgeAttempts += 1;
      this.forceListenPending = true;
      this.speakNudgeAwaitingUnit = true;
      this.recordWireNote('speak_nudge', { attempt: this.speakNudgeAttempts });
    }, speakNudgeTimeoutMs);
    this.speakNudgeTimer.unref?.();
  }

  private clearSpeakNudge(): void {
    if (this.speakNudgeTimer !== undefined) {
      clearTimeout(this.speakNudgeTimer);
      this.speakNudgeTimer = undefined;
    }
    this.speakNudgeAttempts = 0;
    this.speakNudgeAwaitingUnit = false;
  }

  /**
   * 音色核对（v4 每条连接 session.created 时一次，含预热中的备用连接）：wire note 一律记；对用户可见的结果随 session.state.voice.check
   * 下发（前端 toast + 对话页提示）——replaced（服务端换掉了：网关配方没放行自定义音色等）总是报；unreported（服务端没回报）只在
   * 用户选了具体音色时报（跟随模型设置时老部署大多不回报，只记 wire note，不打扰）。最新一次结果为准（切换后新一代对上了就回到 ok）。
   */
  private onVoiceCheck(result: VoiceCheckResult): void {
    const state = this.voiceState;
    if (state === undefined || this.stopping) return;
    const reportedTts = result.reported.ttsPrompt;
    const actualVoice = result.status === 'replaced' && reportedTts !== undefined ? this.center.context.voiceLibrary?.findBySha(reportedTts) : undefined;
    this.recordWireNote('voice_check', {
      connection: result.connection,
      status: result.status,
      voiceId: state.id,
      ...(state.name !== undefined ? { voiceName: state.name } : {}),
      sent: result.sent,
      reported: result.reported,
      ...(actualVoice !== undefined ? { actualId: actualVoice.id, actualName: actualVoice.name } : {}),
      generation: this.modelGeneration,
    });
    const visible = result.status !== 'unreported' || state.id !== '';
    if (!visible) return;
    if (result.status !== 'ok') {
      const named = state.name !== undefined ? `「${state.name}」` : '（跟随模型设置）';
      this.center.context.traceLog?.append(
        'interaction.voice.check',
        result.status === 'replaced'
          ? `模型服务没有用选的音色${named}${actualVoice !== undefined ? `，用的是「${actualVoice.name}」` : '，换成了服务端自己的音色'}`
          : `模型服务没有回报用的是哪个音色，选的音色${named}可能没有生效`,
        { sessionId: this.sessionId, status: result.status, connection: result.connection },
      );
    }
    const next: SessionVoiceState = {
      id: state.id,
      ...(state.name !== undefined ? { name: state.name } : {}),
      ...(state.builtin !== undefined ? { builtin: state.builtin } : {}),
      check: result.status,
      ...(actualVoice !== undefined ? { actual: { id: actualVoice.id, name: actualVoice.name, builtin: actualVoice.builtin } } : {}),
    };
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    this.voiceState = next;
    this.emitState();
  }

  /** 桥侧动作落 wire 台账（对账：兜底何时戳了几次一眼可查；缺席静默）。 */
  private recordWireNote(type: string, payload: Record<string, unknown>): void {
    try {
      this.center.context.wireLedger?.record({
        sessionId: this.sessionId ?? '',
        direction: 'up',
        payload: { type: `bridge.${type}`, ...payload },
      });
    } catch {
      // 旁路纪律
    }
  }

  /** 小脑首个 spoken.delta 到达：结算全部待记的"回填到开口"时延（delegation_speak_ms）。 */
  private settlePendingSpeakMarks(): void {
    if (this.pendingSpeakMarks.size === 0) return;
    const now = Date.now();
    for (const [delegationId, backfilledAt] of this.pendingSpeakMarks) {
      try {
        this.center.context.metrics?.record({
          kind: METRIC_KIND.DELEGATION_SPEAK,
          refId: delegationId,
          value: now - backfilledAt,
          ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        });
      } catch {
        // 旁路纪律：插桩失败绝不反噬下行链路
      }
    }
    this.pendingSpeakMarks.clear();
  }

  private insertToolLog(toolCallId: string, name: string, argsRaw: string, status: string): void {
    try {
      this.center.context.sqlite.db
        .prepare(
          `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(this.sessionId ?? null, toolCallId, name, argsRaw.slice(0, TOOL_LOG_SUMMARY_CHARS), status, Date.now());
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 工具日志收口。closeKind = 这次调用对 O5 的送达方式（tool_call_log.close_kind）：缺省不改已记的值——
   * 「让后台做完」的调用在会话关闭时已记 session_gone，任务终态补记结论时保持不变。
   */
  private updateToolLog(toolCallId: string, status: string, result: string, durationMs: number, closeKind?: ToolLogCloseKind): void {
    try {
      this.center.context.sqlite.db
        .prepare(
          `UPDATE tool_call_log SET status = ?, result = ?, duration_ms = ?, close_kind = COALESCE(?, close_kind)
           WHERE tool_call_id = ? AND session_id ${this.sessionId !== undefined ? '= ?' : 'IS NULL'}`,
        )
        .run(
          status,
          result.slice(0, TOOL_LOG_SUMMARY_CHARS),
          durationMs,
          closeKind ?? null,
          ...(this.sessionId !== undefined ? [toolCallId, this.sessionId] : [toolCallId]),
        );
    } catch {
      // 旁路纪律
    }
  }

  /** 只记送达方式（状态 / 结论留给之后的收口）。旁路纪律同 updateToolLog。 */
  private markToolLogCloseKind(toolCallId: string, closeKind: ToolLogCloseKind): void {
    try {
      this.center.context.sqlite.db
        .prepare(`UPDATE tool_call_log SET close_kind = ? WHERE tool_call_id = ? AND session_id ${this.sessionId !== undefined ? '= ?' : 'IS NULL'}`)
        .run(closeKind, ...(this.sessionId !== undefined ? [toolCallId, this.sessionId] : [toolCallId]));
    } catch {
      // 旁路纪律
    }
  }

  // ── 打断（即时，不等下一拍） ──

  private interrupt(): void {
    if (this.closedSpeech) this.closedSpeech.acceptTail = false;
    // 进行中回合闭合为 interrupted（用户打断）
    this.center.context.turnTrace?.endTurn(this.sessionId, 'interrupted');
    // 正在口播时被打断：该回合还在路上的残留口播（模型未必下一拍就停）丢弃到它收束为止
    if (this.speaking) {
      this.suppressResidual = true;
      try {
        if (this.sessionId !== undefined) this.center.context.recording?.endAssistantTurn(this.sessionId);
      } catch {
        // 旁路纪律
      }
      // 被打断的回合到此为止（之后的残留口播被丢弃、不会再有 turn_eos）：计算声称按这一轮已说出口的判
      this.calcQuestion?.assistantTurnEnded();
    }
    this.speaking = false; // 清口播状态（浏览器收 session.state.interrupted 后清本地播放队列）
    this.readingCompanion?.clearPlayback(); // 浏览器清了播放队列：伴读翻页闸门的播放尾巴同步清零
    this.pendingToolCallTick = false;
    // 下一个上行片段带 force_listen；没有 unit 级 force_listen 的协议（gpt-live）改由 adapter 立即发一条「立刻停下」指示
    if (!this.backendUp || !this.center.context.o5.interruptSpeech()) this.forceListenPending = true;
    this.clearSpeakNudge(); // 用户打断：不再替后台催口播
    this.markInterrupt = true; // 下一拍 unit.tick 打标
    this.emitState({ interrupted: true, ...(this.assistantTurn > 0 ? { interruptedTurn: this.assistantTurn } : {}) });
  }

  // ── 下行发射 ──

  private emit(message: InteractionServerMessage): void {
    this.center.context.foregroundArchive?.record(this.sessionId, 'interaction', 'out', message, this.modelGeneration);
    // 会话转写旁路：发往浏览器的帧按回合聚合落库（只认 transcript/思考/提示类帧，其余立即返回；自吞异常）
    this.center.context.sessionTranscript?.observe(this.sessionId, message);
    this.listener?.(message);
  }

  /** 自动起标题旁路：起到名就随 session.state 下发一次（旁路纪律 try/catch）。 */
  private noteTitle(text: string, role: 'user' | 'assistant'): void {
    try {
      if (this.sessionId === undefined) return;
      const title = this.center.autoTitle(this.sessionId, text, role);
      if (title !== undefined) {
        this.title = title;
        this.emitState();
      }
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 会话未建立就被拒（停用 / 服务未就绪 / 未配置 / 通道被占用）：只下发一次带原因的状态。
   * errorField = 出错的配置键（`<命名空间>.<键>`，原因落在某个具体字段上时才带，如 v4 参考音频读不出来）。
   */
  private emitRejected(muted: boolean, errorKind: SessionErrorKind, error: string, errorField?: string): void {
    this.emit({ type: 'session.state', active: false, muted, error, errorKind, ...(errorField !== undefined ? { errorField } : {}) });
  }

  private emitState(
    extra: { interrupted?: boolean; interruptedTurn?: number; error?: string; errorKind?: SessionErrorKind; errorField?: string } = {},
  ): void {
    // A terminal voice disconnect must not leave a desktop queue running unattended.
    if (extra.errorKind === 'closed' && this.surface === 'cua') this.stopCuaLive();
    // 冷启动追帧：内部已就绪、对外照报 preparing（保底到点后照报 ready + lagging），进度原样带定时器算好的显示值
    const catchUp = this.active ? this.catchUpShown() : undefined;
    const announcedPhase: SessionBackendPhase | undefined = catchUp !== undefined && catchUp.lagging !== true ? 'preparing' : this.backendPhase;
    this.emit({
      type: 'session.state',
      active: this.active,
      muted: this.muted,
      ...(this.startedAt !== undefined ? { startedAt: this.startedAt } : {}),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      // 连接 trace id = 本代握手 traceparent 的中间段；没有握手（mock / 未建连）不带。不把整段 traceparent 写进状态帧
      ...(() => {
        const traceId = this.active ? traceIdOfTraceparent(this.center.context.o5.wsTraceparent) : undefined;
        return traceId !== undefined ? { traceId } : {};
      })(),
      ...(this.mediaMode !== undefined ? { mediaMode: this.mediaMode } : {}),
      fcEnabled: this.fcEnabled,
      switching: this.handoff !== undefined,
      modelGeneration: this.modelGeneration,
      ...(this.center.context.o5.contextUsage ? { contextUsage: this.center.context.o5.contextUsage } : {}),
      agentMode: this.profile.mode,
      ...(this.memoryNamespace !== undefined ? { memoryNamespace: this.memoryNamespace } : {}),
      textChannel: this.textChannel,
      fullTextShared: this.shareFullTextWithBackground,
      ...(this.title !== undefined ? { title: this.title } : {}),
      ...(this.voiceState !== undefined ? { voice: this.voiceState } : {}),
      // 发起界面（coding 前台）：台账据此给会话列表标界面，coding 前台只回灌 / 跟随自己的会话
      ...(this.surface !== undefined ? { surface: this.surface } : {}),
      // 准备阶段只在会话 active 时有意义（已结束 / 报错的状态不带）；排队进度只随 queued 带、网关给了哪项带哪项
      ...(this.active && announcedPhase !== undefined ? { backendPhase: announcedPhase } : {}),
      ...(this.active && this.audioInputPaused ? { audioInputPaused: true } : {}),
      ...(this.active && this.backendPhase === 'queued' ? queueStateFields(this.queueProgress) : {}),
      ...(catchUp !== undefined ? { catchUp } : {}),
      ...(extra.interrupted !== undefined ? { interrupted: extra.interrupted } : {}),
      ...(extra.interruptedTurn !== undefined ? { interruptedTurn: extra.interruptedTurn } : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
      ...(extra.errorKind !== undefined ? { errorKind: extra.errorKind } : {}),
      ...(extra.errorField !== undefined ? { errorField: extra.errorField } : {}),
    });
  }
}

// ─── Center（gateway 面 + 会话查询） ─────────────────────────

/** 助手口播累计到这么多字才拿来起标题（增量太短起不出名）。 */
const TITLE_MIN_CHARS = 12;
const TITLE_MAX_CHARS = 24;

/** 会话列表上的连接 trace id：最近一个回合根 span（name='turn'）的 trace_id；没有回合不带。 */
export function latestTurnTraceId(db: Database, sessionId: string): string | undefined {
  const row = db
    .prepare(`SELECT trace_id FROM trace_spans WHERE session_id = ? AND name = 'turn' ORDER BY start_ms DESC LIMIT 1`)
    .get(sessionId) as { trace_id: string } | undefined;
  return row !== undefined && row.trace_id !== '' ? row.trace_id : undefined;
}

/** 标题规整：去首尾空白/标点、压空白、截 24 字。 */
function normalizeTitle(text: string): string {
  const cleaned = text
    .replace(/\s+/g, ' ')
    .replace(/^[\s，。！？,.!?、:：;；"'「」『』（）()]+/, '')
    .replace(/[\s，。！？,.!?、:：;；"'「」『』（）()]+$/, '')
    .trim();
  return cleaned.length > TITLE_MAX_CHARS ? `${cleaned.slice(0, TITLE_MAX_CHARS)}…` : cleaned;
}

interface SessionRow {
  id: string;
  copy_id: string;
  parent_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  /** 保留标记（v13 迁移；1=豁免 wire 台账与录音环形清理）。 */
  pinned: number;
  /** 会话标题与来源（v18）。 */
  title: string;
  title_source: string;
  /** 非正常结束原因（v25；interrupted=进程退出时未收口、启动时补收口；正常结束为 NULL）。 */
  end_reason?: string | null;
  /** 所属分组（会话分组线，按列存在性补列；NULL = 默认分组）。 */
  group_id?: string | null;
  /** 归档时间（同上；NULL = 未归档）。 */
  archived_at?: number | null;
}

interface UnitRow {
  id: number;
  unit_index: number | null;
  lane: string | null;
  interrupted: number | null;
  created_at: number;
}

interface ToolLogRow {
  id: number;
  tool_call_id: string;
  name: string;
  status: string;
  duration_ms: number | null;
  result: string | null;
  close_kind: string | null;
}

interface BusRow {
  id: string;
  topic: string;
  source: string;
  summary: string;
  created_at: number;
}

/**
 * 原子回填的正文：包装（口播指令）后超过 2048B 时截断正文并附省略说明，保证包装后 ≤2048B（不拆 delta）。
 * wrap('') 的字节数即包装开销（指令模板与占位符替换同口径）。
 */
function fitAtomic(text: string, wrap: (body: string) => string): string {
  if (Buffer.byteLength(wrap(text), 'utf8') <= TOOL_RESULT_MAX_BYTES) return text;
  const room = TOOL_RESULT_MAX_BYTES - Buffer.byteLength(wrap(''), 'utf8') - Buffer.byteLength(ATOMIC_TRUNCATED_NOTE, 'utf8');
  return `${clipBytes(text, Math.max(64, room))}${ATOMIC_TRUNCATED_NOTE}`;
}

/** 按 UTF-16 码元截断（与 zod string.max 同口径），不切半个代理对。 */
function clipUtf16(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

/** 进度口播节流的对象：仍在推进的任务（排队 / 推理 / 工具执行；暂停、停止中、终态都不算）。 */
function isProgressing(status: string): boolean {
  return status === 'pending' || status === 'running' || status === 'waiting_tool';
}

/**
 * 路由判定的依据（「查进度 / 催促（规则判定，把握 0.92）」）：describeVerdict 去掉「路由：查…的进度——」前缀
 * （不带题目调用，前缀里没有破折号，剥得干净；措辞变了剥不掉时退回整句，留痕照样可读）。
 */
function verdictBasis(verdict: RouteVerdict): string {
  return describeVerdict(verdict, undefined).replace(/^路由：[^—]*——/u, '');
}

/**
 * db 状态词 → 前端 ToolCallBadge 词表。cancelled 按送达方式分两种：会话中途被停下（停止原因已回给 O5，
 * close_kind=cancel_notice 等送达方式）显示「已停止」；会话结束收口（session_gone）、重启收口（undelivered）
 * 与老库行（无送达记录）显示「被打断」。
 */
function badgeStatusOf(status: string, closeKind: string | null = null): string {
  if (status === 'done') return 'success';
  if (status === 'failed') return 'failed';
  if (status === 'running') return 'running';
  if (status === 'cancelled') return closeKind === 'result' || closeKind === 'ignore' || closeKind === 'cancel_notice' ? 'stopped' : 'aborted';
  if (status === 'aborted') return 'aborted';
  if (status === 'invalid') return 'failed';
  return 'detected';
}

export class InteractionBridgeCenter extends ConfigurablePlugin<typeof interactionConfigSpec.schema> {
  /** 助手口播增量累计（起标题用；起完即删）。 */
  private readonly titleBuffer = new Map<string, string>();
  /** 当前持有小脑连接的 core 会话（单通道纪律）。 */
  private activeDuplex: CoreInteractionDuplex | undefined;
  readonly connectBackend: (adapter: O5Adapter) => Promise<void>;
  /** 冷启动追帧的保底等待（ms；见 CATCH_UP_READY_TIMEOUT_MS）。 */
  readonly catchUpReadyTimeoutMs: number;
  /** session-rotation 插件的 RotationHost 订阅者，与当前活跃会话的 host（后注册的订阅者立即补发 attach）。 */
  private readonly rotationHostListeners = new Set<RotationHostListener>();
  private activeRotationHost: RotationHost | undefined;

  constructor(ctx: Context, options: InteractionBridgeConfig = {}) {
    super(ctx, interactionConfigSpec);
    if (!ctx.configCenter.hasFile('interaction', 'sessionContextTokenLimit') &&
        ctx.configCenter.dbVersion('interaction', 'sessionContextTokenLimit') === 1 &&
        ctx.configCenter.getDb('interaction', 'sessionContextTokenLimit') === 20000) {
      ctx.configCenter.migrateValue('interaction', 'sessionContextTokenLimit', 64000);
    }
    if (!ctx.configCenter.hasFile('interaction', 'sessionSwitchTimeoutMs') &&
        ctx.configCenter.dbVersion('interaction', 'sessionSwitchTimeoutMs') === 1 &&
        ctx.configCenter.getDb('interaction', 'sessionSwitchTimeoutMs') === 60000) {
      ctx.configCenter.migrateValue('interaction', 'sessionSwitchTimeoutMs', 600000);
    }
    this.connectBackend = options.connect ?? ((adapter) => adapter.connect());
    this.catchUpReadyTimeoutMs = options.catchUpReadyTimeoutMs ?? CATCH_UP_READY_TIMEOUT_MS;
  }

  /** ctx 暴露给 duplex 使用（插件内协作的受控出口；ConfigurablePlugin.ctx 为 protected）。 */
  get context(): Context {
    return this.ctx;
  }

  /**
   * 订阅 RotationHost 的挂出 / 失效：每个会话 startSession 成功后发 attach，stop() 时发 detach；
   * 注册时若已有活跃会话立即补发 attach。订阅者异常不反噬会话。
   */
  onRotationHost(listener: RotationHostListener): () => void {
    this.rotationHostListeners.add(listener);
    if (this.activeRotationHost !== undefined) this.notifyRotationHost(listener, { type: 'attach', host: this.activeRotationHost });
    return () => {
      this.rotationHostListeners.delete(listener);
    };
  }

  /** duplex 会话建立成功：挂出本会话的 RotationHost。 */
  attachRotationHost(host: RotationHost): void {
    this.activeRotationHost = host;
    for (const listener of this.rotationHostListeners) this.notifyRotationHost(listener, { type: 'attach', host });
  }

  /** duplex 收尾：本会话的 RotationHost 失效。 */
  detachRotationHost(sessionId: string): void {
    if (this.activeRotationHost?.sessionId === sessionId) this.activeRotationHost = undefined;
    for (const listener of this.rotationHostListeners) this.notifyRotationHost(listener, { type: 'detach', sessionId });
  }

  private notifyRotationHost(listener: RotationHostListener, event: RotationHostEvent): void {
    try {
      listener(event);
    } catch {
      // 订阅者异常不反噬会话链路
    }
  }

  /**
   * 新会话唯一的前台工具与 task prompt 组装入口；预览 API 与真实 init 共用，防显示/运行漂移。
   * extras.carryover：会话切换带入新一代 init 的记忆段（历史记忆 + 最近原文 + 后台任务），独立段、单列子预算
   * （不参与可选段的尾部先截）；首代 / 预览为空。
   */
  /** frontendTools 里任务模型工具表解析不到的名字：每个档位 / 名字只 warn 一次（配置改了会重新评估）。 */
  private readonly warnedMissingFrontendTools = new Set<string>();

  private warnMissingFrontendTools(profile: EvalProfile, missing: string[]): void {
    for (const toolName of missing) {
      const key = `${profile.name}:${toolName}`;
      if (this.warnedMissingFrontendTools.has(key)) continue;
      this.warnedMissingFrontendTools.add(key);
      this.ctx.logger?.warn?.(
        `interaction.profiles「${profile.name}」的 frontendTools 含未知工具「${toolName}」（任务模型工具表里没有或已停用），已跳过`,
      );
    }
  }

  composeForegroundPrompt(
    runtimeInput: SessionRuntimeContext,
    extras: { carryover?: string; taskPrompt?: string; profile?: EvalProfile; memoryNamespace?: string; sessionId?: string } = {},
  ): ForegroundPromptPreview & { toolDefinitions: ToolDefinition[]; directTools: string[]; forcedTools: string[] } {
    // 评测 / 运行档位：缺省 full（浏览器日常会话 / 预览）。frontend-only 裁工具面 + 去后台段；duplex-only 空工具面；
    // 任何 mode 都可经 frontendTools 把任务模型工具搬到前台直调
    const profile = extras.profile ?? this.resolveProfile(undefined) ?? DEFAULT_EVAL_PROFILES[0]!;
    const backendOff = backendDisabled(profile);
    // 提示词语种：会话 locale（开始页「语种」）→ 内置 / 自定义语种；固定段（运行时上下文标题 / 纪律 / 路由 / 协议 / 工具描述）按 base
    const promptLanguage = this.promptLanguageFor(runtimeInput.locale);
    const { base } = promptLanguage;
    // 各段现值：配置里的（设置 › 系统提示词可改，空串 = 不拼）> 该 base 的默认
    const segments = this.segmentsFor(base);
    const languagePrompts = this.promptsFor(promptLanguage);
    // 任务提示词：会话级覆盖（eval-bridge 把评测平台下发的 system_prompt 当本会话任务提示词）> 档位自带（内置中文默认按 base 换语种）
    // > 语种的任务提示词；走同一条模板渲染 / 纪律拼接 / 上限截断链，固定委派协议与工具提示不受影响
    const taskPromptTemplate =
      extras.taskPrompt ??
      (profile.taskPrompt !== undefined ? localizedProfileTaskPrompt(profile.taskPrompt, base, segments) : undefined) ??
      languagePrompts.taskPrompt;
    const adapter = this.ctx.o5;
    // show_card：「show_card 承接内容卡片」（o5-adapter.contentBlockEnabled，默认关）打开时才下发带 tool_call_id 的那版定义
    const builtinTools = adapter.config.contentBlockEnabled
      ? FOREGROUND_TOOLS.map((tool) => (tool.function.name === 'show_card' ? SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION : tool))
      : FOREGROUND_TOOLS;
    const standardDefinitions = [
      ...builtinTools,
      ...(this.ctx.toolRegistry?.frontendDefinitions() ?? []),
    ];
    const standardNames = new Set(standardDefinitions.map((tool) => tool.function.name));
    // frontendTools：任务模型工具表里的定义搬到前台工具面（同名标准工具以标准定义为准；找不到的 warn 一次并跳过）
    const frontend = resolveFrontendToolDefinitions(profile, standardNames, (toolName) =>
      this.ctx.brain?.toolExecutor.definitionOf(toolName),
    );
    this.warnMissingFrontendTools(profile, frontend.missing);
    // 前台模型没有工具面的协议（gpt-live client 委派）：只认 delegate_task（由协议的委派事件译出，管道闸门照常），
    // 任务段不拼工具提示 / 委派纪律 / 固定委派协议——那些是 O5 function calling 的口径，委派口径由协议 codec 补
    const foregroundTools = adapter.configuredCapabilities.foregroundTools;
    // 逐工具开关（o5-adapter / tools.switchOverrides）先过一遍，再按档位裁剪：两者取交集。
    // 例外：frontend-only 的纯本地三件套由档位强制开启、不受设置页逐工具开关影响（2026-10-13 联调：timeEnabled 默认关导致
    // get_current_time 掉出工具面；评测对象的工具面必须可预期，两个 Target 对比才成立）
    // coding 前台专用提示词（coding-agent.foregroundPromptEnabled，默认开）：只在 coding 前台会话、日常档位、O5 有工具面、
    // 不是评测桥带来的整段任务提示词时用；工具面只剩 delegate_task（描述换 coding 口径），提示词整段换掉（见下方 coding 分支）
    const coding =
      runtimeInput.surface === 'coding' && !backendOff && foregroundTools && extras.taskPrompt === undefined
        ? this.ctx.codingAgent?.foregroundPrompt(base)
        : undefined;
    // coding 前台的工具面只看 coding-agent.delegateOnlyTools（默认开 = 只留 delegate_task）；关掉时开放前台工具，但卡片类不下发（coding 前台没有卡片界面）
    const delegateOnly = runtimeInput.surface === 'coding' && this.ctx.codingAgent?.delegateOnlyTools() === true;
    const codingHidden = runtimeInput.surface === 'coding' && !delegateOnly ? CODING_HIDDEN_FOREGROUND_TOOLS : [];
    const candidates = [...standardDefinitions, ...frontend.appended];
    // coding 前台的拍照（coding-agent.photoTool，默认开；要 coding 专用提示词开着）：照片随下一次委派交给 coding agent。
    // 不看 o5-adapter.photoEnabled，「只保留委派工具」开着也照给
    const codingPhoto = coding !== undefined && this.ctx.codingAgent?.photoToolEnabled() === true;
    const switchedOn = new Set(adapter.enabledToolDefinitions(candidates).map((tool) => tool.function.name));
    if (codingPhoto) switchedOn.add('take_photo');
    // 桌宠「指令操作」（surface=cua，O5 freefall 路线）：标准 / 前台工具候选全部过滤掉，工具面换成 cua 的
    // act / find / check / say / draw，提示词整段换成 O5 freefall 提示词；定位与执行由 ctx.cua 的 live 会话承接
    const cua = runtimeInput.surface === 'cua' && this.ctx.cua !== undefined && !backendOff && foregroundTools && extras.taskPrompt === undefined;
    const forceLocal = profile.mode === 'frontend-only';
    // 工具描述先按语种本地化、再套 tools.descriptionOverrides（用户覆盖仍优先）；未知工具（动态 / 任务模型工具）不动
    const enabledDefinitions = adapter
      .toolDefinitionsWithOverrides(localizeForegroundTools(candidates, base))
      .filter((tool) => switchedOn.has(tool.function.name) || (forceLocal && PURE_LOCAL_FOREGROUND_TOOLS.includes(tool.function.name)))
      .filter((tool) => foregroundTools || tool.function.name === 'delegate_task')
      // coding 前台：O5 只保留 delegate_task（coding-agent.delegateOnlyTools，默认开）——要查要做的都交给 coding agent，
      // 不再拿 web_search 去公网搜「这个项目有几个分支」（2026-12-03 case）；原管理界面会话永远不裁
      .filter((tool) => !delegateOnly || tool.function.name === 'delegate_task' || (codingPhoto && tool.function.name === 'take_photo'))
      .filter((tool) => !cua)
      .filter((tool) => !codingHidden.includes(tool.function.name))
      .map((tool) => (coding !== undefined ? coding.delegateTool(tool) : tool))
      // coding 前台实验：delegate_task 多一个可选 agent 参数（coding-agent.delegateAgentParam，默认开；原管理界面会话永远不加）
      .map((tool) => (runtimeInput.surface === 'coding' ? withDelegateAgentParam(tool, this.ctx.codingAgent?.delegateAgentChoices(), base) : tool));
    const surface = resolveProfileSurface({
      profile,
      enabled: enabledDefinitions,
      standardNames,
      resolvedFrontendTools: frontend.resolved,
    });
    // 与 init system.tools 同一个训练顺序（show_card → … → web_search → calculate → … → delegate_task …）：工具路由的逐工具句也按它排
    // cua freefall：直接用 cua 指令模型工具定义（act / find / check / say / draw），不掺任何标准工具
    const cuaLocale = cua ? cuaPromptLanguage(runtimeInput.locale) : undefined;
    const livePilot = cua && this.ctx.cua?.route === 'livepilot';
    const toolDefinitions = livePilot ? livePilotTools : cuaLocale !== undefined ? cuaPlannerToolDefs(cuaLocale) : orderToolsForTraining(surface.toolDefinitions);
    const enabledTools = toolDefinitions.map((tool) => tool.function.name);
    const runtime = { ...runtimeInput, enabledTools, currentTimeIso: new Date().toISOString() };
    // 长期记忆（偏好 / 事实 / 约定 / 未完成待办）：每次 init 都带（含首代），排在会话切换记忆之前，同属记忆段、预算优先于前部大块；
    // 评测档位（后台关）与评测桥整段任务提示词不带——评测对象的提示词必须可预期
    const longTermMemory = backendOff || extras.taskPrompt !== undefined
      ? ''
      // 会话切换时本会话压缩出的事件已在切换记忆段里，长期记忆段不重复放
      : (this.ctx.memory?.buildLongTermMemory(extras.memoryNamespace, base === 'en' ? 'en' : 'zh', extras.sessionId) ?? '');
    const carryoverWithMemory = [longTermMemory, extras.carryover?.trim() ?? ''].filter((text) => text !== '').join('\n\n');
    if (coding !== undefined) return this.composeCodingForegroundPrompt(coding, runtime, base, segments, carryoverWithMemory, toolDefinitions, surface.directTools, promptLanguage);
    if (cua) {
      // O5 freefall 提示词（按 locale 取中 / 英文）：整段自带工具口径，不再拼双工协议（那是 delegate_task 口径）；
      // 不带运行时上下文 / 长期记忆 / 切换记忆——O5 实时看屏幕听用户，上下文越短首个工具调用越稳
      const taskPromptTemplate = livePilot ? livePilotPrompt() : this.ctx.cua!.o5Prompt(cuaLocale);
      const renderedTaskPrompt = renderPromptTemplate(taskPromptTemplate, runtime);
      const finalTaskPrompt = renderedTaskPrompt;
      const values = promptTemplateValues(runtime);
      return {
        promptLanguage,
        systemSegments: livePilot ? [] : [...adapter.config.systemSegments],
        taskPromptTemplate,
        renderedTaskPrompt,
        runtimeContext: '',
        generatedToolHints: '',
        policySegments: [],
        finalTaskPrompt,
        carryover: '',
        enabledTools,
        toolDescriptions: toolDefinitions.map((tool) => ({ name: tool.function.name, description: tool.function.description ?? '' })),
        runtime,
        variables: PROMPT_TEMPLATE_VARIABLES.map((variable) => ({ ...variable, placeholder: `{{${variable.name}}}`, value: values[variable.name] })),
        toolDefinitions,
        directTools: [],
        forcedTools: [],
      };
    }
    const renderedTaskPrompt = renderPromptTemplate(taskPromptTemplate, runtime);
    const runtimeContext = [runtimeContextPrompt(runtime, base), this.foregroundReplyLanguageHint(promptLanguage, runtimeInput.locale)].filter((line) => line !== '').join('\n');
    // 屏蔽后台的档位：show_card 只提自产卡片形态（`{tool_call_id}` 形态依赖后台产出的内容块）
    const generatedToolHints = foregroundTools
      ? buildForegroundToolHints(enabledTools, backendOff ? { show_card: segments.localShowCardHint } : {}, base, segments)
      : '';
    // 后台相关段（委派纪律 / 进度查询纪律 / 搜索纪律 / 委派协议 / 进度纪律 / 多任务委派纪律）只在 full 档位拼；屏蔽后台的档位只留
    // 任务提示词 + 运行时上下文 + 本地工具提示（仍走模板变量渲染与 contextMaxChars 截断链，版式与改动前一致）
    const delegating = !backendOff && foregroundTools && enabledTools.includes('delegate_task');
    const policySegments = (foregroundTools && !backendOff
      ? [
          enabledTools.includes('delegate_task') ? languagePrompts.delegationContract.trim() : '',
          enabledTools.includes('delegate_task') && adapter.config.queryTaskProgressEnabled ? segments.queryProgressContract.trim() : '',
          enabledTools.includes('web_search') ? segments.searchContract.trim() : '',
        ]
      : []
    ).filter((segment) => segment !== '');
    // 双工协议：O5 有工具面的协议、日常档位、且不是评测桥带来的整段任务提示词（那是评测平台的原文，不往前加东西）。
    // 「unit / slot」口径是 O5 训练协议：第三方前台模型（gemini-live / qwen-omni-realtime，o5Native=false）不拼
    const duplexProtocol = foregroundTools && adapter.configuredCapabilities.o5Native && !backendOff && extras.taskPrompt === undefined
      ? segments.duplexProtocol.trim()
      : '';
    // 委派协议之后的大块（训练侧 2026-10-16 版式）：语气风格（日常档位）/ 结构化卡片（启用 show_card）/ 进度纪律、多任务委派纪律（委派时）
    const tailSegments = backendOff
      ? []
      : [
          segments.styleGuide.trim(),
          foregroundTools && enabledTools.includes('show_card') ? segments.cardGuide.trim() : '',
          delegating ? segments.progressContract.trim() : '',
          delegating ? segments.multiTaskContract.trim() : '',
          delegating && this.config.targetNamingContractEnabled
            ? (base === 'en' ? this.config.targetNamingContractEn : this.config.targetNamingContract).trim()
            : '',
        ].filter((segment) => segment !== '');
    const carryover = carryoverWithMemory;
    const finalTaskPrompt = assembleForegroundTaskPrompt(
      {
        blocks: [duplexProtocol, renderedTaskPrompt, runtimeContext],
        policy: [...policySegments, generatedToolHints],
        carryover,
        protocol: delegating ? segments.delegationProtocol.trim() : '',
        tail: tailSegments,
        // 中文日常档位照训练侧版式各大块之间空一行；评测档位与 English 单换行（与改动前一致）
        separator: backendOff ? '\n' : segments.blockSeparator,
      },
      Math.round(this.config.contextMaxChars * segments.contextBudgetScale),
    );
    const values = promptTemplateValues(runtime);
    return {
      promptLanguage,
      systemSegments: [...adapter.config.systemSegments],
      taskPromptTemplate,
      renderedTaskPrompt,
      runtimeContext,
      generatedToolHints,
      policySegments,
      finalTaskPrompt,
      // 会话切换带入的记忆段（cutover 时由 session-rotation 给；首代 / 预览为空）
      carryover,
      enabledTools,
      toolDescriptions: toolDefinitions.map((tool) => ({ name: tool.function.name, description: tool.function.description ?? '' })),
      runtime,
      variables: PROMPT_TEMPLATE_VARIABLES.map((variable) => ({
        ...variable,
        placeholder: `{{${variable.name}}}`,
        value: values[variable.name],
      })),
      toolDefinitions,
      directTools: surface.directTools,
      // 档位强制开启、开关其实关着的工具：buildInit 照留（forcedToolNames），提示词与 system.tools 才一致
      forcedTools: forceLocal ? enabledTools.filter((name) => PURE_LOCAL_FOREGROUND_TOOLS.includes(name) && !switchedOn.has(name)) : [],
    };
  }

  /**
   * coding 前台专用提示词的拼装：[前台协议]（双工槽位协议，照留）→ coding 任务提示词（走模板变量渲染）→ 运行时上下文 →
   * [coding 前台现状] → 会话切换记忆段。旧的任务提示词 / 委派纪律 / 工具路由 / 委派协议 / 语气 / 卡片 / 进度纪律一概不拼。
   * 预算：不截 coding 提示词本身（固定段 + 记忆段装得下就按配置上限，装不下放宽到刚好装下）。
   */
  private composeCodingForegroundPrompt(
    coding: { prompt: string; context: string; vision: string; withTools(tools: readonly string[]): string },
    runtime: SessionRuntimeContext & { enabledTools: string[] },
    base: PromptLanguageBase,
    segments: ForegroundFixedSegments,
    carryoverInput: string | undefined,
    toolDefinitions: ToolDefinition[],
    directTools: string[],
    promptLanguage: ForegroundPromptPreview['promptLanguage'],
  ): ForegroundPromptPreview & { toolDefinitions: ToolDefinition[]; directTools: string[]; forcedTools: string[] } {
    // 开放了前台工具（coding-agent.delegateOnlyTools 关）：「你能做什么」段换带工具的版本，后面附这些工具的路由句（delegate_task 的口径在 coding 段里，不出路由句）
    const ownTools = runtime.enabledTools.filter((name) => name !== 'delegate_task');
    const taskPromptTemplate = coding.withTools(ownTools);
    const renderedTaskPrompt = renderPromptTemplate(taskPromptTemplate, runtime);
    // take_photo 的口径全在它的 coding 版工具描述里（照片随下一次委派交给 agent），不出原管理界面那句路由（摆姿势 / 存进成果）
    const generatedToolHints = buildForegroundToolHints(ownTools.filter((name) => name !== 'take_photo'), {}, base, segments);
    const runtimeContext = [runtimeContextPrompt(runtime, base), this.foregroundReplyLanguageHint(promptLanguage, runtime.locale)].filter((line) => line !== '').join('\n');
    const carryover = carryoverInput?.trim() ?? '';
    // 视频连接（开了摄像头 / 屏幕共享）才加「你能看到画面」一段；纯语音一字不变
    const vision = runtime.mediaMode === 'video' ? coding.vision.trim() : '';
    const blocks = [segments.duplexProtocol.trim(), renderedTaskPrompt, vision, generatedToolHints, runtimeContext, coding.context.trim()];
    const separator = segments.blockSeparator;
    const needed = blocks.filter((block) => block !== '').join(separator).length + (carryover === '' ? 0 : carryover.length + separator.length);
    const finalTaskPrompt = assembleForegroundTaskPrompt(
      { blocks, policy: [], carryover, protocol: '', tail: [], separator },
      Math.max(Math.round(this.config.contextMaxChars * segments.contextBudgetScale), needed),
    );
    const values = promptTemplateValues(runtime);
    return {
      promptLanguage,
      systemSegments: [...this.ctx.o5.config.systemSegments],
      taskPromptTemplate,
      renderedTaskPrompt,
      runtimeContext,
      generatedToolHints,
      policySegments: [],
      finalTaskPrompt,
      carryover,
      enabledTools: runtime.enabledTools,
      toolDescriptions: toolDefinitions.map((tool) => ({ name: tool.function.name, description: tool.function.description ?? '' })),
      runtime,
      variables: PROMPT_TEMPLATE_VARIABLES.map((variable) => ({ ...variable, placeholder: `{{${variable.name}}}`, value: values[variable.name] })),
      toolDefinitions,
      directTools,
      // coding 前台的 take_photo 不看 o5-adapter.photoEnabled（coding-agent.photoTool 管）：buildInit 按开关再筛一遍时照留
      forcedTools: runtime.enabledTools.includes('take_photo') && this.ctx.codingAgent?.photoToolEnabled() === true ? ['take_photo'] : [],
    };
  }

  /** 一种 base 的前台各段现值（配置值优先，空串 = 不拼；缺键回落默认）。 */
  segmentsFor(base: PromptLanguageBase): ForegroundFixedSegments {
    return resolveForegroundSegments(base, this.config as unknown as Record<string, unknown>);
  }

  /** 全部可选提示词语种（内置中文 / English 在前，配置 customPromptLanguages 里合法的按顺序在后）。 */
  listPromptLanguages(): PromptLanguageInfo[] {
    return listPromptLanguages(this.config.customPromptLanguages);
  }

  /** 会话 locale → 提示词语种（规则见 @cpmo/protocol prompt-language.ts）。 */
  promptLanguageFor(locale: string | undefined): PromptLanguageInfo {
    return resolvePromptLanguage(locale, this.config.customPromptLanguages);
  }

  /**
   * 非中文会话的回复语言指令（挂在运行时上下文之后；中文会话保持原样不加，基线逐字节不变）：
   * 用户说中文就回中文、说英文就回英文——会话 locale 只是用户没露语种时的缺省，不再强行把所有回复钉在该语种上
   * （内测反馈：英文界面下说中文，助手一直用英文回）。与 brain 的 replyLanguageLine 同口径。
   *
   * 「语种不明时的缺省」带会话 locale 原文（sessionLocale）：提示词语种解析里没有对应语种时固定段回落 English
   * （@cpmo/protocol resolvePromptLanguage），那只决定提示词用哪套；缺省语种不能跟着回成 en-US——否则 pt-BR / ja-JP
   * 这类语种不明时会被引导用英文回（#9 葡萄牙语会话）。会话 locale 主语言是中文时不加这一行（与 brain 一致）。
   * 注意：这一行进模型输入（uncached 运行时上下文尾），改它等于改非中文会话的前台行为。
   */
  foregroundReplyLanguageHint(language: PromptLanguageInfo, sessionLocale: string): string {
    if (language.base !== 'en') return '';
    const tag = sessionLocale.trim();
    if (tag === '' || primaryLanguageOf(tag) === 'zh') return '';
    return `Reply language: reply in the language the user speaks in this conversation; use ${tag} only when the user's language is unclear (tool arguments stay as they are).`;
  }

  /**
   * 一种语种的任务提示词与委派纪律：内置中文 → taskPrompt / delegationContract，English → taskPromptEn / delegationContractEn；
   * 自定义语种 → 该项自己的两段，留空的那段沿用 base 内置语种的配置值。
   */
  promptsFor(language: PromptLanguageInfo): { taskPrompt: string; delegationContract: string } {
    const builtin =
      language.base === 'en'
        ? { taskPrompt: this.config.taskPromptEn, delegationContract: this.config.delegationContractEn }
        : { taskPrompt: this.config.taskPrompt, delegationContract: this.config.delegationContract };
    if (language.builtin) return builtin;
    const custom = this.config.customPromptLanguages.find((item) => item.locale.trim() === language.locale);
    const taskPrompt = custom?.taskPrompt ?? '';
    const delegationContract = custom?.delegationContract ?? '';
    return {
      taskPrompt: taskPrompt.trim() !== '' ? taskPrompt : builtin.taskPrompt,
      delegationContract: delegationContract.trim() !== '' ? delegationContract : builtin.delegationContract,
    };
  }

  /**
   * 回填口播指令：会话语种 base 不是中文、而配置仍是中文默认值时用该 base 的默认指令（用户改过就用用户的，留空仍是原样回填）。
   */
  speakDirectiveFor(base: PromptLanguageBase): string {
    const configured = this.config.backfillSpeakDirective;
    return base !== 'zh-CN' && configured.trim() === DEFAULT_BACKFILL_SPEAK_DIRECTIVE
      ? FOREGROUND_FIXED_SEGMENTS[base].backfillSpeakDirective
      : configured;
  }

  /**
   * 前台工具目录：固定内建（builtin）在前，其后是热注册投影到前台的（dynamic）与档位 full 的前台直调（direct）。
   * 后两类的 enabled = 新会话 init 最终会不会下发（与真实 init 同一条组装链 composeForegroundPrompt，防显示 / 运行漂移）。
   */
  listForegroundTools(): ForegroundToolInfo[] {
    const adapter = this.ctx.o5;
    const effective = adapter.toolDefinitionsWithOverrides(FOREGROUND_TOOLS);
    const enabled = new Set(adapter.enabledToolDefinitions(FOREGROUND_TOOLS).map((tool) => tool.function.name));
    const builtin: ForegroundToolInfo[] = effective.map((tool) => {
      const name = tool.function.name as keyof typeof FOREGROUND_TOOL_CONFIG_KEYS;
      const configKey = FOREGROUND_TOOL_CONFIG_KEYS[name];
      return {
        name,
        description: tool.function.description ?? '',
        source: 'builtin',
        parameters: tool.function.parameters,
        enabled: enabled.has(name),
        configuredEnabled: configKey === undefined ? true : adapter.config[configKey],
        ...(configKey !== undefined ? { configKey } : {}),
      };
    });
    return [...builtin, ...this.listProjectedForegroundTools()];
  }

  /**
   * dynamic 行：toolRegistry.frontendDefinitions()（已审核 active、三层开关 frontend 层开着）；
   * direct 行：档位 full 的 frontendTools 逐个列出（解析不到的也列：description 为空、enabled=false），
   * brainSource / mcpServer 取自任务模型工具表，needsAuthorization 同 GET /tools/brain 的口径。
   */
  private listProjectedForegroundTools(): ForegroundToolInfo[] {
    const profile = this.resolveProfile(FOREGROUND_DIRECT_PROFILE) ?? DEFAULT_EVAL_PROFILES[0]!;
    const now = new Date();
    const surface = this.composeForegroundPrompt(
      {
        sessionId: 'preview',
        timezone: normalizeTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone),
        locale: normalizeLocale(undefined),
        utcOffsetMinutes: -now.getTimezoneOffset(),
        sessionStartedAt: now.toISOString(),
        currentTimeIso: now.toISOString(),
        enabledTools: [],
      },
      { profile },
    );
    const delivered = new Set(surface.enabledTools);
    const direct = new Set(surface.directTools);
    const dynamicRows: ForegroundToolInfo[] = this.ctx.o5
      .toolDefinitionsWithOverrides(this.ctx.toolRegistry?.frontendDefinitions() ?? [])
      .map((tool) => ({
        name: tool.function.name,
        description: tool.function.description ?? '',
        source: 'dynamic',
        parameters: tool.function.parameters,
        enabled: delivered.has(tool.function.name),
        configuredEnabled: true,
      }));
    const executor = this.ctx.brain?.toolExecutor;
    const brainTools = new Map((executor?.listTools() ?? []).map((info) => [info.name, info]));
    const directRows: ForegroundToolInfo[] = profile.frontendTools.map((name) => {
      const info = brainTools.get(name);
      const definition = executor?.definitionOf(name);
      const needsAuthorization = executor?.needsAuthorization(name);
      return {
        name,
        description: definition?.function.description ?? info?.description ?? '',
        source: 'direct',
        parameters: definition?.function.parameters ?? {},
        enabled: direct.has(name),
        configuredEnabled: true,
        ...(info !== undefined ? { brainSource: info.source } : {}),
        ...(info?.mcpServer !== undefined ? { mcpServer: info.mcpServer } : {}),
        ...(needsAuthorization !== undefined ? { needsAuthorization } : {}),
      };
    });
    return [...dynamicRows, ...directRows];
  }

  /** 前台直调清单（日常会话 = 档位 full 的 frontendTools）；fileLocked = interaction.profiles 由配置文件提供。 */
  getForegroundDirectTools(): ForegroundDirectToolsView {
    return {
      profile: FOREGROUND_DIRECT_PROFILE,
      tools: [...(this.resolveProfile(FOREGROUND_DIRECT_PROFILE)?.frontendTools ?? [])],
      fileLocked: this.ctx.configCenter.hasFile(this.configSpec.namespace, 'profiles'),
    };
  }

  /**
   * 整体替换前台直调清单：写 interaction.profiles 里 full 档的 frontendTools（config_history 留痕，新会话生效）。
   * 校验见 foreground-direct.ts（需授权的拒收、新加的须在任务模型工具面里且不与前台工具同名、≤32 个）；
   * interaction.profiles 由配置文件提供时拒写。
   */
  setForegroundDirectTools(input: unknown): ForegroundDirectToolsView {
    assertNotFileProvided(this.ctx.configCenter, this.configSpec, ['profiles']);
    const executor = this.ctx.brain?.toolExecutor;
    const standard = new Set(
      [...FOREGROUND_TOOLS, ...(this.ctx.toolRegistry?.frontendDefinitions() ?? [])].map((tool) => tool.function.name),
    );
    const tools = validateForegroundDirectTools(input, this.getForegroundDirectTools().tools, {
      registered: (name) => executor?.has(name) === true,
      needsAuthorization: (name) => executor?.needsAuthorization(name),
      standard: (name) => standard.has(name),
    });
    // 整组再过一遍档位 schema（与设置页 PUT /config/interaction 同口径：坏值绝不落库）
    const profiles = z.array(evalProfileSpecSchema).parse(withForegroundDirectTools(this.config.profiles, tools));
    this.ctx.configCenter.set(this.configSpec.namespace, 'profiles', profiles);
    return this.getForegroundDirectTools();
  }

  previewForegroundPrompt(input: ForegroundPromptPreviewInput): ForegroundPromptPreview {
    const now = new Date();
    const timezone = normalizeTimezone(input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
    const locale = normalizeLocale(input.locale);
    const utcOffsetMinutes = input.utcOffsetMinutes ?? -now.getTimezoneOffset();
    const { toolDefinitions: _toolDefinitions, directTools: _directTools, forcedTools: _forcedTools, ...preview } = this.composeForegroundPrompt({
      sessionId: 'preview',
      timezone,
      locale,
      utcOffsetMinutes,
      sessionStartedAt: now.toISOString(),
      currentTimeIso: now.toISOString(),
      enabledTools: [],
      ...(input.surface !== undefined ? { surface: input.surface } : {}),
    });
    return preview;
  }

  /** 停用说明（duplex 用；disabledNotice 为 protected，经此受控暴露）。 */
  disabledStateNotice(): string {
    return this.disabledNotice();
  }

  createDuplex(options: DuplexOptions = {}): InteractionDuplex {
    if (options.profile !== undefined && this.resolveProfile(options.profile) === undefined) {
      throw new Error(`未知的运行档位「${options.profile}」（可用：${this.listProfiles().map((profile) => profile.name).join(' / ')}）`);
    }
    return new CoreInteractionDuplex(this, options);
  }

  /** 全部可选档位（三个内置默认在前；配置 `interaction.profiles` 里同名条目覆盖默认）。 */
  listProfiles(): EvalProfile[] {
    return mergeEvalProfiles(this.config.profiles);
  }

  /** 按名解析档位（缺省 = full）；未知返回 undefined——调用方必须报错，评测口径下不许静默换档位。 */
  resolveProfile(name?: string): EvalProfile | undefined {
    return resolveEvalProfile(this.listProfiles(), name);
  }

  /** A pet entering command mode may prepare one blank connection for its next click. */
  prepareLivePilot(enabled: boolean): void {
    const { o5, cua } = this.ctx;
    if (!o5 || this.activeDuplex) return;
    if (!enabled || !this.enabled || !cua?.enabled || cua.route !== 'livepilot' || !cua.prewarmEnabled ||
        !cua.config.prewarmIntervalSec || !cua.status().llmConfigured) {
      o5.cancelLivePilotStandby();
      return;
    }
    o5.prepareLivePilot({ taskPrompt: livePilotPrompt(), tools: livePilotTools });
  }

  acquire(duplex: CoreInteractionDuplex): boolean {
    if (this.activeDuplex !== undefined && this.activeDuplex !== duplex) return false;
    this.activeDuplex = duplex;
    return true;
  }

  release(duplex: CoreInteractionDuplex): void {
    if (this.activeDuplex === duplex) this.activeDuplex = undefined;
  }

  // ── 会话查询（SessionsPage 真表数据源） ──

  /** 会话列表（新→旧）；archived 在 SQL 里过滤（limit 对过滤后的结果生效），缺省 all = 老口径。 */
  listSessions(limit: number = SESSIONS_DEFAULT_LIMIT, archived: SessionArchivedFilter = 'all'): SessionListItem[] {
    const rows = sessionAdmin.listSessionRows<SessionRow>(this.ctx.sqlite.db, limit, archived);
    return rows.map((row) => this.toListItem(row));
  }

  sessionDetail(sessionId: string): SessionDetailPayload | undefined {
    const row = this.ctx.sqlite.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as SessionRow | undefined;
    if (!row) return undefined;
    const db = this.ctx.sqlite.db;
    const units = db
      .prepare(
        `SELECT id, unit_index, lane, interrupted, created_at FROM units
         WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(sessionId, SESSION_DETAIL_EVENT_LIMIT) as UnitRow[];
    const events: SessionEventItem[] = units.reverse().map((unit) => ({
      id: `unit-${unit.id}`,
      ts: unit.created_at,
      stage: unit.lane ?? 'listen',
      payload: `unit #${unit.unit_index ?? 0}${unit.interrupted === 1 ? ' · 打断' : ''}`,
    }));
    const toolRows = db
      .prepare(
        `SELECT id, tool_call_id, name, status, duration_ms, result, close_kind FROM tool_call_log
         WHERE session_id = ? ORDER BY id ASC LIMIT ?`,
      )
      .all(sessionId, SESSION_DETAIL_EVENT_LIMIT) as ToolLogRow[];
    const toolCalls: SessionToolCallItem[] = toolRows.map((tool) => ({
      id: `tc-${tool.id}`,
      toolName: tool.name,
      status: badgeStatusOf(tool.status, tool.close_kind),
      ...(tool.duration_ms !== null ? { durationMs: tool.duration_ms } : {}),
      ...(tool.result !== null ? { result: tool.result } : {}),
    }));
    const busRows = db
      .prepare(
        `SELECT id, topic, source, summary, created_at FROM bus_messages
         WHERE session_id = ? ORDER BY created_at ASC LIMIT ?`,
      )
      .all(sessionId, SESSION_DETAIL_EVENT_LIMIT) as BusRow[];
    const messages: SessionMessageItem[] = busRows.map((message, index) => ({
      id: message.id,
      seq: index + 1,
      role: message.source === 'brain' ? 'brain' : 'assistant',
      modality: message.topic,
      content: message.summary,
    }));
    return { session: this.toListItem(row), events, toolCalls, messages };
  }

  private toListItem(row: SessionRow): SessionListItem {
    const db = this.ctx.sqlite.db;
    const toolCount = db
      .prepare('SELECT COUNT(*) AS n FROM tool_call_log WHERE session_id = ?')
      .get(row.id) as { n: number };
    const lastUnit = db
      .prepare('SELECT lane FROM units WHERE session_id = ? ORDER BY id DESC LIMIT 1')
      .get(row.id) as { lane: string | null } | undefined;
    const firstResponse = db
      .prepare('SELECT value FROM metrics_events WHERE kind = ? AND session_id = ? ORDER BY ts ASC LIMIT 1')
      .get(METRIC_KIND.FIRST_RESPONSE, row.id) as { value: number | null } | undefined;
    const unitCount = db.prepare('SELECT COUNT(*) AS n FROM units WHERE session_id = ?').get(row.id) as { n: number };
    const utteranceCount = db
      .prepare('SELECT COUNT(*) AS n FROM utterances WHERE session_id = ?')
      .get(row.id) as { n: number };
    const traceId = latestTurnTraceId(db, row.id);
    // 结束时间：非 active 会话以 updated_at 为准；活跃会话时长为查询时刻快照
    const endedAt = row.status !== 'active' ? row.updated_at : undefined;
    const durationMs = Math.max(0, (endedAt ?? Date.now()) - row.created_at);
    return {
      sessionId: row.id,
      inputMode: 'duplex',
      modelState: lastUnit?.lane ?? 'listen',
      toolCallCount: toolCount.n,
      firstReplyMs: Math.round(firstResponse?.value ?? 0),
      startedAt: row.created_at,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(row.end_reason === 'interrupted' ? { endReason: 'interrupted' as const } : {}),
      durationMs,
      unitCount: unitCount.n,
      utteranceCount: utteranceCount.n,
      forkPath: row.copy_id === '0' || row.copy_id === '' ? 'root' : `fork-${row.copy_id}`,
      status: row.status,
      pinned: row.pinned === 1,
      title: row.title ?? '',
      titleSource: row.title_source ?? '',
      groupId: sessionAdmin.effectiveGroupId(db, row.group_id),
      archived: row.archived_at !== null && row.archived_at !== undefined,
      ...(row.archived_at !== null && row.archived_at !== undefined ? { archivedAt: row.archived_at } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
    };
  }

  /**
   * 自动起标题：有内容即起——用户第一句优先（text.input / ASR 回填），其次助手第一句
   * （spoken 增量累计到一句/够长才定）。用户改过（title_source=user）绝不覆盖；
   * 助手起的标题可被后来的用户第一句覆盖一次。返回是否改动（调用方据此下发 session.state）。
   */
  autoTitle(sessionId: string, text: string, role: 'user' | 'assistant'): string | undefined {
    if (sessionId === '') return undefined;
    const row = this.ctx.sqlite.db.prepare('SELECT title, title_source FROM sessions WHERE id = ?').get(sessionId) as
      | { title: string; title_source: string }
      | undefined;
    if (row === undefined || row.title_source === 'user') return undefined;
    if (row.title_source === 'auto-user') return undefined;
    if (role === 'assistant' && row.title_source === 'auto-assistant') return undefined;
    let candidate = text;
    if (role === 'assistant') {
      const buffered = `${this.titleBuffer.get(sessionId) ?? ''}${text}`;
      const sentenceEnd = buffered.search(/[。！？!?\n]/);
      if (sentenceEnd < 0 && buffered.length < TITLE_MIN_CHARS) {
        this.titleBuffer.set(sessionId, buffered);
        return undefined;
      }
      candidate = sentenceEnd >= 0 ? buffered.slice(0, sentenceEnd) : buffered;
      this.titleBuffer.delete(sessionId);
    }
    const title = normalizeTitle(candidate);
    if (title === '') return undefined;
    this.ctx.sqlite.db
      .prepare('UPDATE sessions SET title = ?, title_source = ? WHERE id = ?')
      .run(title, role === 'user' ? 'auto-user' : 'auto-assistant', sessionId);
    return title;
  }

  /** 用户改标题（PUT /sessions/:id/title）：title_source=user，自动起名不再覆盖。 */
  setTitle(sessionId: string, title: string): boolean {
    const normalized = normalizeTitle(title);
    if (normalized === '') return false;
    return (
      this.ctx.sqlite.db.prepare(`UPDATE sessions SET title = ?, title_source = 'user' WHERE id = ?`).run(normalized, sessionId)
        .changes > 0
    );
  }

  /**
   * 会话保留开关（PUT /sessions/:id/pin 落点）：只改 pinned 列、不动 updated_at
   * （updated_at 兼作已结束会话的 endedAt，改它会伪造结束时间）。不存在返回 false。
   */
  setPinned(sessionId: string, pinned: boolean): boolean {
    return (
      this.ctx.sqlite.db.prepare('UPDATE sessions SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, sessionId)
        .changes > 0
    );
  }

  // ── 会话管理：分组 / 归档 / 删除（SQL 在 session-admin.ts；这里只粘合「进行中」判定、跨插件内存缓存与磁盘） ──

  /**
   * 会话是否进行中：当前持有小脑连接的会话、本进程里还开着的会话（task-session 实时状态），
   * 或库里还没收口（status = active / paused——上次进程遗留的僵尸行启动时已被收口，这里不会误判）。
   */
  isSessionActive(sessionId: string): boolean {
    if (this.activeDuplex?.coreSessionId === sessionId) return true;
    if (this.ctx.taskSession?.isLive(sessionId) === true) return true;
    const row = this.ctx.sqlite.db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as { status: string } | undefined;
    return row?.status === 'active' || row?.status === 'paused';
  }

  /** 归档开关（PUT /sessions/:id/archive）：进行中的会话不能归档；不动 updated_at / pinned。 */
  setArchived(sessionId: string, archived: boolean): SessionMutationResult {
    return sessionAdmin.setSessionArchived(this.ctx.sqlite.db, sessionId, archived, (id) => this.isSessionActive(id));
  }

  /** 移动到分组（PUT /sessions/:id/group）；'default' = 回默认分组。 */
  setSessionGroup(sessionId: string, groupId: string): SessionMutationResult {
    return sessionAdmin.setSessionGroup(this.ctx.sqlite.db, sessionId, groupId);
  }

  listSessionGroups(): SessionGroupItem[] {
    return sessionAdmin.listSessionGroups(this.ctx.sqlite.db);
  }

  createSessionGroup(name: string): SessionGroupMutation {
    return sessionAdmin.createSessionGroup(this.ctx.sqlite.db, name);
  }

  renameSessionGroup(groupId: string, name: string): SessionGroupMutation {
    return sessionAdmin.renameSessionGroup(this.ctx.sqlite.db, groupId, name);
  }

  deleteSessionGroup(groupId: string): { movedSessions: number } | undefined {
    return sessionAdmin.deleteSessionGroup(this.ctx.sqlite.db, groupId);
  }

  /** session.start 带 groupId：分组存在才落表，不存在静默回落默认分组（记一条 warn）。 */
  applyStartGroup(sessionId: string, groupId: string | undefined): void {
    try {
      if (sessionAdmin.applyStartGroup(this.ctx.sqlite.db, sessionId, groupId) === 'missing') {
        this.ctx.logger?.warn?.('interaction-bridge: session.start groupId %s 不存在，会话 %s 落默认分组', groupId, sessionId);
      }
    } catch {
      // 旁路：分组落不上只影响侧栏归类，不拦会话
    }
  }

  /**
   * 删除会话（DELETE /sessions/:id，不可恢复）：
   * 1. 拒绝：会话或它的任一 fork 副本进行中 → 'active'；名下还有未结束的后台任务（库里状态不在终态集合、或 brain 内存里
   *    还没到终态）或子智能体运行 → 'running_tasks'；
   * 2. 单事务删库（逐表口径见 session-admin.ts deleteSessionRows）；
   * 3. 提交后：删录音目录 / 文件与前台原始存档目录；清各插件对这些会话 / 任务的内存缓存（wire 台账游标与媒体桶、brain 任务台账、画布工作集、
   *    录音状态、转写聚合器）——之后不会被异步回写复活，也不会出现在 GET /tasks 等内存视图里。插件缺席时跳过。
   */
  deleteSession(sessionId: string): SessionMutationResult {
    const db = this.ctx.sqlite.db;
    const plan = sessionAdmin.planSessionDeletion(db, sessionId);
    if (plan === undefined) return 'not_found';
    if (plan.sessionIds.some((id) => this.isSessionActive(id))) return 'active';
    const sessionSet = new Set(plan.sessionIds);
    // 内存里属于这些会话的任务（含库里没登记上的——落库失败过的）一并纳入判定与清理
    const taskIds = new Set(plan.taskIds);
    const memoryTasks = (this.ctx.brain?.list() ?? []).filter(
      (task) => taskIds.has(task.id) || (task.sessionId !== undefined && sessionSet.has(task.sessionId)),
    );
    for (const task of memoryTasks) taskIds.add(task.id);
    plan.taskIds = [...taskIds];
    if (
      memoryTasks.some((task) => !sessionAdmin.TERMINAL_TASK_STATUSES.includes(task.status)) ||
      sessionAdmin.unfinishedTaskIds(db, plan.taskIds).length > 0 ||
      sessionAdmin.unfinishedAgentRuns(db, plan.sessionIds, plan.taskIds) > 0
    ) {
      return 'running_tasks';
    }
    sessionAdmin.deleteSessionRows(db, plan);
    this.forgetDeletedSessions(plan);
    return 'ok';
  }

  /** 删除提交后的收尾：磁盘与各插件内存缓存（全部旁路：任何一步失败都不影响已提交的删除）。 */
  private forgetDeletedSessions(plan: sessionAdmin.SessionDeletionPlan): void {
    const taskIds = plan.taskIds;
    const guard = (step: () => void): void => {
      try {
        step();
      } catch {
        // 旁路纪律
      }
    };
    const recording = this.ctx.recording;
    guard(() => {
      if (recording !== undefined) sessionAdmin.removeRecordingFiles(recording.recordingsRoot, plan);
    });
    guard(() => recording?.forgetSessions?.(plan.sessionIds));
    // 前台原始存档目录（foreground-l0/<id>，0.2.22 写下的也删；前台记忆各表由外键级联随 sessions 行删掉）
    guard(() => {
      for (const id of plan.sessionIds) void this.ctx.foregroundArchive?.remove(id).catch(() => undefined);
    });
    guard(() => this.ctx.wireLedger?.forgetSessions?.(plan.wireSessionIds));
    guard(() => this.ctx.brain?.forgetTasks?.(taskIds, plan.sessionIds));
    guard(() => this.ctx.get('canvas')?.forgetSessions?.(plan.sessionIds, taskIds));
    // take_photo 拍下的照片（行 + 文件）随会话一起删
    guard(() => this.ctx.get('photoAlbum')?.forgetSessions(plan.sessionIds));
    guard(() => {
      for (const id of plan.sessionIds) this.ctx.sessionTranscript?.endSession(id);
    });
    for (const id of plan.sessionIds) this.titleBuffer.delete(id);
  }
}

/** admin-server 交互桥网关（与 createConfigGateway 同一模式）。 */
export function createInteractionBridgeGateway(center: InteractionBridgeCenter): InteractionBridgeGateway {
  return {
    createDuplex: () => center.createDuplex(),
    listSessions: (limit, archived) => center.listSessions(limit, archived),
    sessionDetail: (sessionIdValue) => center.sessionDetail(sessionIdValue),
    setPinned: (sessionIdValue, pinned) => center.setPinned(sessionIdValue, pinned),
    setTitle: (sessionIdValue, title) => center.setTitle(sessionIdValue, title),
    setArchived: (sessionIdValue, archived) => center.setArchived(sessionIdValue, archived),
    setSessionGroup: (sessionIdValue, groupId) => center.setSessionGroup(sessionIdValue, groupId),
    deleteSession: (sessionIdValue) => center.deleteSession(sessionIdValue),
    listSessionGroups: () => center.listSessionGroups(),
    createSessionGroup: (name) => center.createSessionGroup(name),
    renameSessionGroup: (groupId, name) => center.renameSessionGroup(groupId, name),
    deleteSessionGroup: (groupId) => center.deleteSessionGroup(groupId),
    listForegroundTools: () => center.listForegroundTools(),
    previewForegroundPrompt: (input) => center.previewForegroundPrompt(input),
    listPromptLanguages: () => center.listPromptLanguages(),
    getForegroundDirectTools: () => center.getForegroundDirectTools(),
    setForegroundDirectTools: (tools) => center.setForegroundDirectTools(tools),
  };
}

/**
 * 读取一条回路已解析的评测 / 运行档位（eval-bridge / 评测前门留痕用）：只有 core 回路（createDuplex 的产物）带；
 * 其它 InteractionDuplex 实现返回 undefined。
 */
export function getDuplexProfile(duplex: InteractionDuplex): EvalProfile | undefined {
  return duplex instanceof CoreInteractionDuplex ? duplex.profile : undefined;
}

export { BACKEND_DISABLED_BACKFILL, BACKEND_DISABLED_REASON, backendDisabled } from './profile-surface';
export { FOREGROUND_DELEGATION_PROTOCOL } from './foreground-segments';
export { localizeForegroundTools } from './tool-locale';

export const name = 'interaction-bridge';
/**
 * forkHub/o5/brain/taskSession 声明为可选注入：这些服务经 ctx.provide 注册
 * （provide 不广播事件，不会唤醒先装载还在等待的 required 注入——见 config-center
 * 注释的教训），而本插件目录名字典序在它们之前。运行期 session.start 时它们必然
 * 已就位（同一 loadPlugins 批次），startSession 内仍做就绪校验并优雅报错。
 * metrics/wireLedger/traceLog/perception 为真可选：缺席时插桩/落账/流水/感知旁路静默跳过。
 */
export const inject = {
  sqlite: { required: true },
  bus: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  forkHub: { required: false },
  o5: { required: false },
  brain: { required: false },
  taskSession: { required: false },
  metrics: { required: false },
  wireLedger: { required: false },
  traceLog: { required: false },
  perception: { required: false },
  recording: { required: false },
  asr: { required: false },
  // turn-trace 目录序在本插件之后（provide 不广播）：运行期会话建立时已就位；缺席时回合 trace 静默跳过
  turnTrace: { required: false },
  // user-prompt 同理：缺席时不弹卡不口播
  userPrompt: { required: false },
  // 动态工具注册器：缺席时仅使用固定前台工具；在场时新会话走 init，当前会话走 input.tool_definition。
  toolRegistry: { required: false },
  // 内容块存储（大段内容卡片）：随壳子常驻；缺席时 show_card 的内容卡片分支反查落空回 unknown_block、不炸链路。
  contentBlocks: { required: false },
  // 会话转写（目录序在本插件之后、provide 不广播：运行期会话建立时已就位）；缺席时不落转写。
  sessionTranscript: { required: false },
  foregroundMemory: { required: false },
  // 长期记忆事件（每次 init 注入任务段；缺席 = 不注入）
  memory: { required: false },
  foregroundArchive: { required: false },
  // 会话切换（目录序在本插件之后）：中途启用视频经它换一代 video 连接；缺席时该请求如实报「功能未装载」。
  sessionRotation: { required: false },
  // 声纹锁（可选）：前台实时门控在 feedCerebellum 喂 O5 前逐片问它；缺席 / 不在门控时全放行。
  speakerLock: { required: false },
  // 输入降噪（可选）：feedCerebellum 喂 O5 前把上行音频交它处理（频谱/神经网络/组合，失败 fail-open）；缺席时直通。
  denoise: { required: false },
  // coding 前台（可选）：delegate_task 的 agent 参数可选值（实验开关）；缺席时工具面不变
  codingAgent: { required: false },
  // 桌宠「指令操作」模式（surface=cua，O5 freefall 路线）：act / find / check / say / draw 交给 ctx.cua 的 live 会话执行；缺席时 cua 会话照普通会话走
  cua: { required: false },
};

export function apply(ctx: Context, config: InteractionBridgeConfig = {}): void {
  ctx.provide('interactionBridge', new InteractionBridgeCenter(ctx, config));
}
