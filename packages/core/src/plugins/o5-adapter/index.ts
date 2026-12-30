/**
 * o5-adapter 插件 —— 小脑（前台 MiniCPM-o 5.5）。
 *
 * 已实现：PCM 互转、1 秒 unit 分帧（force_commit 静音补齐）、one-in-flight ACK 队列、
 *         semantic-v5 init 构造（system.segments/system.tools、训练顺序重排）、
 *         tool_result 回填（≤2048B 原子，超限 delta/done 切片）、
 *         WS 连接（O5WsClient：wire 协议互译 / outbox 缓存 / 网关队列门控 / 鉴权头）、
 *         监控插桩（unit RTT / 一句话 / 首响 / model metrics 附着字段）。
 * 边界：不做自动重连（MiniCPM-o 5.5 会话与连接同生命周期，断连由上层重建，见 ws-client.ts 头注释）；
 *       spoken/tool_call 语义事件的落库（units / tool_call_log）在 interaction-bridge 完成。
 */
import crypto from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  METRIC_KIND,
  LOCAL_O55_ENDPOINT,
  O5_PROTOCOL_VERSION_V5,
  TOOL_RESULT_MAX_BYTES,
  savedVoiceEndpointSchema,
  QUEUE_HOLD_MAX_UNITS,
  type AudioRef,
  type InputAppendEvent,
  type InputToolDefinitionEvent,
  type InputToolResultDeltaEvent,
  type InputToolResultDoneEvent,
  type InputToolResultEvent,
  type O5ClientEvent,
  type O5ServerEvent,
  type SessionInitEvent,
  type StandaloneOrigin,
  type SystemSegment,
  type ToolDefinition,
  VOICE_FOLLOW_MODEL,
  type SessionVoiceCheck,
} from '@cpmo/protocol';
import {
  ENV_O5_BACKEND_TOKEN,
  TOOL_RESULT_DELTA_CHUNK_BYTES,
  WIRE_DEFAULT_O5_SESSION,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
// 纯函数工具（无插件依赖）：WS 握手注入 traceparent（agent-service-go 先例——网关透传即可在 Tempo 串起模型侧）
import { formatTraceparent, newSpanId, newTraceId } from '../turn-trace/w3c';
// 类型侧引入以激活 Context 模块增强（ctx.traceLog，可选依赖：outbox 丢帧流水）
import type {} from '../trace-log';
import { AckQueue, type AckQueueOptions } from './ack-queue';
import { LivePilotStandby } from './livepilot-standby';
import { PreparedSession } from './prepared-session';
import { certificateHint, isCertificateFailure } from './net-diagnostics';
import { UnitFramer, type MediaMode, type UnitFragment } from './unit-framer';
import {
  createWireCodec,
  dialectCapabilities,
  isThirdPartyRealtimeDialect,
  DIALECTS_HOLD_INPUT_UNTIL_CREATED,
  DIALECTS_STANDALONE_NEEDS_FC,
  DIALECTS_WITH_QUEUE_GATE,
  DIALECTS_WITH_STANDALONE,
  DIALECTS_WITHOUT_ACK,
  WIRE_DIALECTS,
  isSemanticDialect,
  type DialectCapabilities,
  type WireDialect,
  type WireLifecycleEvent,
  type WireUsageSnapshot,
} from './wire-dialect';
import { GPT_LIVE_DEFAULT_MODEL, GPT_LIVE_DEFAULT_VOICE, GPT_LIVE_DIALECT } from './wire-dialect-gpt-live';
import { MOSS_DEFAULT_MODEL, MOSS_LIVE_DIALECT } from './moss-live';
import {
  QWEN_OMNI_DEFAULT_MODEL,
  QWEN_OMNI_REALTIME_DIALECT,
} from './wire-dialect-qwen-omni-realtime';
import { GEMINI_LIVE_DIALECT } from './wire-dialect-gemini-live';
import { O5WsClient } from './ws-client';
import { readLivePilotText } from './livepilot-reader';
import { BUILTIN_REF_AUDIO, loadInitAudio, type InitAudio } from './init-audio';
import { LocalContextEstimator, type ContextUsage } from './context-estimator';
import { fetchContextLimits, type ContextLimits } from './context-limits';
import { SdkTokenCounter, type TextTokenCounter } from './token-counter';

export type { ContextUsage } from './context-estimator';
export type { ContextLimits } from './context-limits';

export * from './pcm';
export * from './init-audio';
export * from './net-diagnostics';
export * from './unit-framer';
export * from './ack-queue';
export * from './ws-client';
export * from './wire-dialect';
export * from './wire-dialect-gpt-live';
export * from './moss-live';
export * from './wire-dialect-qwen-omni-realtime';
export * from './wire-dialect-gemini-live';

declare module 'cordis' {
  interface Context {
    o5: O5Adapter;
  }
}

/** 插件级注入项（仅协议流控逃生口；页面可配内容一律走配置中心）。 */
export interface O5AdapterConfig extends AckQueueOptions {
  tokenCounter?: TextTokenCounter;
}

/** ui_card 训练数据的工具顺序（工具按训练顺序重排；未知工具保持相对顺序排后）。 */
const TOOL_TRAINING_RANK: Record<string, number> = {
  show_card: 0,
  get_client_location: 1,
  get_current_time: 2,
  web_search: 3,
  calculate: 4,
  map_search: 5,
  amap_weather: 6,
};
const UNKNOWN_TOOL_RANK = Object.keys(TOOL_TRAINING_RANK).length;

export function orderToolsForTraining(tools: ToolDefinition[]): ToolDefinition[] {
  return tools
    .map((tool, index) => ({ tool, index }))
    .sort((a, b) => {
      const rankA = TOOL_TRAINING_RANK[a.tool.function.name] ?? UNKNOWN_TOOL_RANK;
      const rankB = TOOL_TRAINING_RANK[b.tool.function.name] ?? UNKNOWN_TOOL_RANK;
      return rankA - rankB || a.index - b.index; // 稳定排序
    })
    .map((item) => item.tool);
}

export interface BuildInitParams {
  memoryText?: string;
  taskPrompt: string;
  tools: ToolDefinition[];
  /**
   * 档位强制开启、不受逐工具开关影响的工具名（frontend-only 的纯本地三件套，见 interaction-bridge composeForegroundPrompt）：
   * 调用方已按档位定好工具面，这里不再按开关把它们剔掉——否则提示词里写着能用、system.tools 里却没有。
   */
  forcedToolNames?: readonly string[];
  generateAudio?: boolean;
  mode?: string;
}

/** 委派/卡片开关对应的工具名（配置中心开关关掉即从 system.tools 剔除）。 */
const TOOL_NAME_DELEGATE_TASK = 'delegate_task';
const TOOL_NAME_SHOW_CARD = 'show_card';
/** 历史窄控制工具（观察/追加/取消）：已并入 delegate_task，仅挡老 checkpoint 的残留调用。 */
const TOOL_NAME_DELEGATION_CONTROL = 'delegation_control';
/** 历史进度查询工具：已并入 delegate_task（只带 task_id 的查询形态），同上只作挡板。 */
const TOOL_NAME_QUERY_TASK_PROGRESS = 'query_task_progress';
/** 前台搜索工具（公开名 web_search；复用 brain 的多服务商自动降级实现）。 */
const TOOL_NAME_SEARCH = 'web_search';
/** 前台精确计算工具（独立 Python worker）。 */
const TOOL_NAME_CALCULATE = 'calculate';
const TOOL_NAME_CLIENT_LOCATION = 'get_client_location';
const TOOL_NAME_CURRENT_TIME = 'get_current_time';
const TOOL_NAME_CARD_EVENT = 'card_event';
/** 前台地点搜索工具（高德 POI → show_card 地图卡）。 */
const TOOL_NAME_MAP_SEARCH = 'map_search';
const TOOL_NAME_MEMORY_RETRIEVE = 'retrieve_memory';
const TOOL_NAME_OPEN_URL = 'open_url';
/** 前台拍照工具：从用户摄像头的原始画面抓一帧高清图存成照片（不是喂给模型的压缩帧）。 */
const TOOL_NAME_TAKE_PHOTO = 'take_photo';
/** 浏览器伴读的三个前台工具（一个开关 readingCompanionEnabled 管）。 */
const READING_COMPANION_TOOL_NAMES = ['page_read', 'page_highlight', 'page_tour'] as const;

/**
 * 模型端点默认留空 = 「未配置」：没有随手可连的本地 MiniCPM-o 5.5 服务，写一个开发占位地址只会让新用户
 * 看到一串连接失败；留空时开始会话直接报「语音模型未配置 → 去设置」。
 */
const DEFAULT_O5_WS_URL = '';
/** outbox 丢帧流水的节流：首次与之后每 N 次各记一行（丢帧按秒发生，逐条记会刷屏）。 */
const OUTBOX_DROP_LOG_EVERY = 30;

/**
 * video 模式连接 URL：后端按 ?mode=video 查询串分配视频槽（会话级，init 后不可切）。
 * audio 模式原样返回；video 模式下带的是 mode=audio（v4 文档给的地址自带 ?mode=audio）改写成 mode=video，
 * 已带别的 mode= 取值不动，没带就追加。
 */
export function withMediaModeUrl(url: string, mediaMode: MediaMode, dialect?: string): string {
  if (dialect === 'semantic-v5' && url !== '') {
    const parsed = new URL(url);
    parsed.searchParams.set('mode', mediaMode === 'video' ? 'omni' : 'audio');
    return parsed.toString();
  }
  if (mediaMode !== 'video' || url === '') return url;
  if (/[?&]mode=audio(?=&|$)/.test(url)) return url.replace(/([?&])mode=audio(?=&|$)/, '$1mode=video');
  if (/[?&]mode=/.test(url)) return url;
  return url.includes('?') ? `${url}&mode=video` : `${url}?mode=video`;
}

/**
 * moss-live 连接 URL：网关要求 `model` 必填，`user` 可选。URL 里已经写了的参数不覆盖。
 * 视频来源走 video.state，这里绝不追加 mode=video。
 */
export function withMossLiveQuery(url: string, model: string, user: string): string {
  if (url === '') return url;
  const parsed = new URL(url);
  if (!parsed.searchParams.has('model')) parsed.searchParams.set('model', model.trim() || MOSS_DEFAULT_MODEL);
  const stableUser = user.trim();
  if (stableUser !== '' && !parsed.searchParams.has('user')) parsed.searchParams.set('user', stableUser);
  return parsed.toString().replace(/\+/g, '%20');
}

/**
 * qwen-omni-realtime 连接 URL：模型走 `?model=`（URL 里已经写了 model= 时以地址为准，不覆盖）。
 * providerModel 留空 = 默认（qwen3.8-omni-flash-realtime）。
 */
export function withRealtimeModelQuery(url: string, providerModel: string | undefined): string {
  if (url === '') return url;
  const parsed = new URL(url);
  if (parsed.searchParams.has('model')) return url;
  parsed.searchParams.set('model', providerModel?.trim() || QWEN_OMNI_DEFAULT_MODEL);
  return parsed.toString();
}

/**
 * 按协议拼连接地址。moss-live 走 model/user；qwen-omni-realtime 走 model；
 * gemini-live 原样（模型在 setup 帧里）；其余（MiniCPM-o 5.5）协议仍按媒体模式补 mode。
 */
export function buildBackendUrl(options: {
  url: string;
  dialect: string;
  mediaMode: MediaMode;
  mossModel: string;
  mossUser: string;
  providerModel?: string;
  refAudioLang?: 'zh' | 'en';
}): string {
  if (options.dialect === 'moss-live') return withMossLiveQuery(options.url, options.mossModel, options.mossUser);
  if (options.dialect === QWEN_OMNI_REALTIME_DIALECT) {
    return withRealtimeModelQuery(options.url, options.providerModel);
  }
  if (options.dialect === GEMINI_LIVE_DIALECT) return options.url;
  const mediaUrl = withMediaModeUrl(options.url, options.mediaMode, options.dialect);
  if (options.dialect !== 'semantic-v5' || options.refAudioLang === undefined || mediaUrl === '') return mediaUrl;
  const parsed = new URL(mediaUrl);
  parsed.searchParams.set('ref_audio_lang', options.refAudioLang);
  return parsed.toString();
}

/** 解码策略（session.init config.decoding_policy，semantic-v5 发；服务端缺省 raise_protocol_error，Demo 用 constrained_decoding）。 */
export const O5_DECODING_POLICIES = ['constrained_decoding', 'raise_protocol_error'] as const;

/**
 * 本场会话的音色：会话开始时定下（pinSessionAudio），之后这场会话的每一代连接（会话切换 / 预热交接 / 中途换媒体模式）沿用，
 * 中途改设置只影响下一场会话。
 */
export interface InitAudioPlan {
  dialect: string;
  generateAudio: boolean;
  /** 发出去的参考音频 sha256（普通 semantic-v5 会话为空）。 */
  sha256: { systemRef?: string; ttsPrompt?: string };
  /** 选用的音色：id = o5-adapter.voice（'' = 跟随模型设置）。 */
  voice: { id: string; name?: string; builtin?: boolean };
}

/**
 * 一次音色核对（session.created 回报的 resume.tts_prompt_audio_sha256 对发出去的 TTS 参考音频；system_audio_sha256 只记录）：
 * ok=对上；replaced=对不上；unreported=服务端没回报。没发 TTS 参考音频的连接不核对。
 */
export interface VoiceCheckResult {
  connection: 'active' | 'prepared';
  status: SessionVoiceCheck;
  sent: { systemRef?: string; ttsPrompt?: string };
  reported: { systemRef?: string; ttsPrompt?: string };
}

/** init 里两份 base64 音频的 sha256（tts_prompt_audio / 首个音频段）。 */
export function initAudioSha256(init: SessionInitEvent): { systemRef?: string; ttsPrompt?: string } {
  const sha = (ref: AudioRef | undefined): string | undefined =>
    ref !== undefined && ref.source === 'base64' ? crypto.createHash('sha256').update(Buffer.from(ref.data, 'base64')).digest('hex') : undefined;
  const segment = init.system.segments.find((item): item is Extract<SystemSegment, { kind: 'audio' }> => item.kind === 'audio');
  const systemRef = sha(segment?.audio);
  const ttsPrompt = sha(init.tts_prompt_audio);
  return { ...(systemRef !== undefined ? { systemRef } : {}), ...(ttsPrompt !== undefined ? { ttsPrompt } : {}) };
}

/** 发出去的 vs session.created 回报的（只在发了 TTS 参考音频时核对；没发 = undefined）。 */
export function checkVoiceEcho(
  sent: { systemRef?: string; ttsPrompt?: string },
  created: Record<string, unknown>,
): Omit<VoiceCheckResult, 'connection'> | undefined {
  if (sent.ttsPrompt === undefined) return undefined;
  const resume = created.resume !== null && typeof created.resume === 'object' ? (created.resume as Record<string, unknown>) : {};
  const read = (key: string): string | undefined => {
    const value = resume[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim().toLowerCase() : undefined;
  };
  const reported = {
    ...(read('system_audio_sha256') !== undefined ? { systemRef: read('system_audio_sha256')! } : {}),
    ...(read('tts_prompt_audio_sha256') !== undefined ? { ttsPrompt: read('tts_prompt_audio_sha256')! } : {}),
  };
  // 只按 TTS 参考音频判：system_audio_sha256 服务端是按自己处理过的音频算的（10-18 G32 实测：原样发随包 WAV，
  // tts 回报与文件 sha 一致，system 回报是另一个值），对不上文件字节——只记进台账，不参与判定
  const status: SessionVoiceCheck =
    reported.ttsPrompt === undefined ? 'unreported' : reported.ttsPrompt === sent.ttsPrompt ? 'ok' : 'replaced';
  return { status, sent, reported };
}

/**
 * 鉴权 headers：token 优先配置中心 o5-adapter.backendToken，回退环境变量
 * O5_BACKEND_TOKEN（env 仅兜底）；有则带 Bearer。
 * 第三方 provider（传 dialect）：token 再回退各家惯用环境变量（PROVIDER_TOKEN_ENV）；gemini-live 用 `x-goog-api-key` 头（不是 Bearer）。
 * 不传 dialect = MiniCPM-o 5.5 口径，与改动前逐字节一致。
 */
export function buildAuthHeaders(env: NodeJS.ProcessEnv = process.env, configToken?: string, dialect?: string): Record<string, string> {
  const token = resolveBackendToken(env, configToken, dialect);
  if (token === '') return {};
  if (dialect === GEMINI_LIVE_DIALECT) return { 'x-goog-api-key': token };
  return { Authorization: `Bearer ${token}` };
}

/**
 * 第三方 provider 的 Key 兜底环境变量（配置中心 backendToken 与 O5_BACKEND_TOKEN 都没有时才读）。
 * Key 只在运行时从这里 / 配置中心读，绝不写进代码、配置样例或日志。
 */
export const PROVIDER_TOKEN_ENV: Readonly<Record<string, readonly string[]>> = {
  [GEMINI_LIVE_DIALECT]: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  [QWEN_OMNI_REALTIME_DIALECT]: ['DASHSCOPE_API_KEY'],
  [MOSS_LIVE_DIALECT]: ['MOSS_API_KEY'],
};

/** 后端鉴权 token：配置中心 o5-adapter.backendToken 优先，回退环境变量 O5_BACKEND_TOKEN（第三方 provider 再回退 PROVIDER_TOKEN_ENV）；都没有为空串。 */
export function resolveBackendToken(env: NodeJS.ProcessEnv = process.env, configToken?: string, dialect?: string): string {
  const fromConfig = configToken?.trim();
  const token = fromConfig !== undefined && fromConfig !== '' ? fromConfig : env[ENV_O5_BACKEND_TOKEN];
  const resolved = token?.trim() ?? '';
  if (resolved !== '' || dialect === undefined) return resolved;
  for (const name of PROVIDER_TOKEN_ENV[dialect] ?? []) {
    const value = env[name]?.trim();
    if (value !== undefined && value !== '') return value;
  }
  return '';
}

/**
 * 前台模型配置面 —— 界面复杂度纪律：前台侧只暴露必要项（端点、音色、system segments、
 * delegate_task/show_card 开关）；协议参数进高级档；训练锁定项只读展示并标注锁定原因。
 */
export const o5ConfigSpec = defineConfigSpec({
  namespace: 'o5-adapter',
  label: '语音模型（MiniCPM-o 5.5）',
  description: '语音模型（内部名 o5-adapter）配置面刻意保持最小：复杂度归任务模型（brain 命名空间）。',
  // 配置文件里 backendWsUrl 留空 = 文件没提供（不锁设置页，到设置页填），与留空密钥同口径
  blankMeansUnset: ['backendWsUrl'],
  schema: z.object({
    /** 留空 = 未配置（开始会话直接报「语音模型未配置」，不去连占位地址）。 */
    backendWsUrl: z.string(),
    backendToken: z.string(),
    contextEstimateEnabled: z.boolean(),
    tokenizerPython: z.string(),
    /** 选用的音色：'' = 跟随模型设置；否则是音色库里的音色 id（builtin:<文件名> / v_<16 位>）。semantic-v5 使用 refAudioLang。 */
    voice: z.string().max(128),
    /** semantic-v5 通过 URL 参数选择中文或英文音色，不上传本机参考 WAV。 */
    refAudioLang: z.enum(['zh', 'en']),
    systemSegments: z.array(z.string()),
    delegateTaskEnabled: z.boolean(),
    queryTaskProgressEnabled: z.boolean(),
    showCardEnabled: z.boolean(),
    contentBlockEnabled: z.boolean(),
    searchEnabled: z.boolean(),
    calculateEnabled: z.boolean(),
    locationEnabled: z.boolean(),
    /** 定位拿不到（超时 / 拒绝 / 不支持）时按这个默认城市答（留空 = 不兜底，只回状态）。 */
    locationFallback: z.string().max(80),
    timeEnabled: z.boolean(),
    cardEventEnabled: z.boolean(),
    mapSearchEnabled: z.boolean(),
    memoryRetrieveEnabled: z.boolean(),
    /** open_url：让语音模型在用户自己的设备上用默认浏览器打开一个网址（只打开，不读网页内容）。 */
    openUrlEnabled: z.boolean(),
    /** take_photo：用户让拍照 / 摆好姿势时，从摄像头原始画面抓一帧高清图存成照片。默认关。 */
    photoEnabled: z.boolean(),
    /** 浏览器伴读：page_read / page_highlight / page_tour（在用户自己的 Chrome 网页上读结构、高亮讲解、分步导览）。默认关。 */
    readingCompanionEnabled: z.boolean(),
    /** MiniCPM-o 5.5 后端是否支持会话内动态工具定义更新；旧 worker 不认识该事件，默认关闭。 */
    liveToolUpdateEnabled: z.boolean(),
    /**
     * standalone 总开关（默认开）：允许 CPM-o Desktop 经 input.standalone 独立向语音模型注入文字 / 事件（键入文字、后台提问口播、
     * 主动进度、后台无管道通知）。只有协议支持（semantic-v5 且工具调用开着 / gpt-live / gemini-live / qwen-omni-realtime）且开关打开时
     * textChannelSupported 才为 true。
     */
    standaloneEnabled: z.boolean(),
    dialect: z.enum(WIRE_DIALECTS),
  /** dialect=gpt-live 时 session.start 的模型名（其余协议不读）。 */
    liveModel: z.string().min(1),
  /** dialect=gpt-live 时的音色（其余协议不读）。 */
    liveVoice: z.string().min(1),
    /** moss-live：URL model 查询参数。URL 已写 model= 时不覆盖。 */
    mossModel: z.string().min(1),
    /** moss-live：稳定终端用户 ID。memory_scope=user 时必填，重连必须用同一个。 */
    mossUser: z.string(),
    /** moss-live：attach_session.memory_scope。 */
    mossMemoryScope: z.enum(['session', 'user']),
    /** moss-live：persona.name。留空则只发 persona.prompt。 */
    mossPersonaName: z.string(),
    /** moss-live：session.instructions。留空不发。 */
    mossInstructions: z.string(),
    /** moss-live：视频 JPEG 的 tagged-v1 前缀，以及 video.state.source。 */
    mossVideoSource: z.enum(['camera', 'screen']),
    /** 第三方 provider（gemini-live / qwen-omni-realtime）的模型名；'' = 各家默认。moss-live 模型用 mossModel。 */
    providerModel: z.string().max(200),
    /** 第三方 provider 的音色；'' = 各家默认。 */
    providerVoice: z.string().max(100),
    /** 第三方 provider：请求服务端输入转写（只落台账；委派原文由本机 ASR / 前台模型自己给）。 */
    providerInputTranscription: z.boolean(),
    /** 第三方 provider：服务端 VAD 静音收尾时长 ms；0 = 服务端默认。 */
    providerVadSilenceMs: z.number().int().min(0).max(10_000),
    /** gemini-live：工具声明成 NON_BLOCKING（委派等待期间模型照常接话）。 */
    geminiNonBlockingTools: z.boolean(),
    tlsInsecureSkipVerify: z.boolean(),
    queueGate: z.boolean(),
    queueDoneTimeoutMs: z.number().int().positive(),
    mediaMode: z.enum(['audio', 'video']),
    maxSliceNums: z.enum(['default', '1', '2', '3', '4']),
    generateAudio: z.boolean(),
    checkpointProfileId: z.string(),
    unitPolicy: z.record(z.unknown()),
    nonSpokenScheduling: z.enum(['latency', 'quality']),
    /** 写进 init config.decoding_policy：semantic-v5 发，其余协议不读。 */
    decodingPolicy: z.enum(O5_DECODING_POLICIES),
    /** 设置页「模型与端点」保存的多个端点（整数组覆盖写入；核心不读它，「使用」时由前端写进上面的运行键）。 */
    savedEndpoints: z.array(savedVoiceEndpointSchema),
    /**
     * 当前用的是哪一条（核心不读，前端 / admin-server 维护）：savedEndpoints 里的条目 id，
     * 或本发行自带的账户集成写进来的 `<来源>:<标识>` 形态（取值对核心完全不透明，不做任何解析）；
     * 空串 = 未记录，按运行键反推。
     */
    activeEntryId: z.string().max(128),
  }),
  defaults: {
    backendWsUrl: DEFAULT_O5_WS_URL,
    backendToken: '',
    contextEstimateEnabled: true,
    tokenizerPython: '',
    voice: VOICE_FOLLOW_MODEL,
    refAudioLang: 'zh' as const,
    systemSegments: [],
    delegateTaskEnabled: true,
    queryTaskProgressEnabled: true,
    showCardEnabled: true,
    contentBlockEnabled: true,
    searchEnabled: true,
    calculateEnabled: true,
    locationEnabled: false,
    locationFallback: '',
    timeEnabled: true,
    cardEventEnabled: true,
    mapSearchEnabled: false,
    memoryRetrieveEnabled: false,
    openUrlEnabled: true,
    photoEnabled: false,
    readingCompanionEnabled: false,
    liveToolUpdateEnabled: false,
    standaloneEnabled: true,
    dialect: 'semantic-v5' as const,
    liveModel: GPT_LIVE_DEFAULT_MODEL,
    liveVoice: GPT_LIVE_DEFAULT_VOICE,
    mossModel: MOSS_DEFAULT_MODEL,
    mossUser: '',
    mossMemoryScope: 'session' as const,
    mossPersonaName: '',
    mossInstructions: '',
    mossVideoSource: 'camera' as const,
    providerModel: '',
    providerVoice: '',
    providerInputTranscription: false,
    providerVadSilenceMs: 0,
    geminiNonBlockingTools: true,
    tlsInsecureSkipVerify: false,
    queueGate: true,
    queueDoneTimeoutMs: 30_000,
    mediaMode: 'audio' as const,
    maxSliceNums: 'default' as const,
    generateAudio: true,
    checkpointProfileId: '',
    unitPolicy: {},
    nonSpokenScheduling: 'quality' as const,
    decodingPolicy: 'constrained_decoding' as const,
    savedEndpoints: [],
    activeEntryId: '',
  },
  uiHints: {
    contextEstimateEnabled: {
      label: '本地上下文估算',
      help: '服务端没有持续返回上下文用量时，按已发送输入和模型输出估算并触发切换；服务端用量优先。新会话生效。',
      tier: 'advanced',
    },
    tokenizerPython: {
      label: 'MiniCPM-o 5.5 tokenizer Python',
      help: '安装 minicpm-o5-sdk 的 Python 可执行文件路径；留空 = 自动（环境变量 CPM_TOKENIZER_PYTHON → 桌面版随包 Python → python3）。异步计算文本 token；不可用时明确降级为 UTF-8 字节估算。新会话生效。',
      tier: 'advanced',
    },
    backendWsUrl: {
      label: '模型端点',
      help:
        '语音模型服务的 WebSocket 地址（ws:// 或 wss:// 开头），变更下次连接生效。留空 = 还没配置，开始会话时会提示先来这里填写。' +
        '连不上时先确认服务在运行，再核对地址和端口——服务重新部署后端口可能会变。',
      tier: 'common',
    },
    backendToken: {
      label: '后端鉴权 Token',
      help: '访问语音模型服务的凭证，服务不需要鉴权就留空。只保存在本机（本地数据库，未加密）；留空时会改用环境变量 O5_BACKEND_TOKEN。变更下次连接生效。',
      tier: 'common',
      secret: true,
    },
    voice: {
      label: '音色',
      help:
        '语音模型用哪个音色。semantic-v5 通过「参考音频语言」选择中文或英文，不上传本机参考音频。留空 = 跟随模型设置；' +
        '否则是音色库里的音色（在「设置 › 音色」里导入 / 录制 / 选用）。GPT-Live 有自己的音色名，这里不生效。',
      tier: 'common',
    },
    refAudioLang: {
      label: '参考音频语言',
      help: 'semantic-v5 通过端点 URL 的 ref_audio_lang 选择模型音色。支持中文（zh）和英文（en）。LivePilot 语音回复另附随包默认音色。变更下次连接生效。',
      tier: 'common',
      visibleWhen: { key: 'dialect', equals: ['semantic-v5'] },
    },
    systemSegments: {
      label: 'System Segments',
      help: 'system 文本段（shell 段，逐段注入在任务提示词之前）。sysalign checkpoint 首段必须填训练壳原文（末尾含换行）；task_only 布局留空。',
      tier: 'common',
    },
    delegateTaskEnabled: { label: 'delegate_task 开关', help: '关闭后语音模型不再暴露委派工具。新建、追加、换题、取消、查进度统一通过 delegate_task。', tier: 'common' },
    showCardEnabled: { label: 'show_card 开关', help: '关闭后语音模型不再暴露卡片工具。', tier: 'common' },
    contentBlockEnabled: {
      label: '大段内容卡片开关（show_card 承接）',
      help:
        '前台按需调出内容卡片那条路（show_card 填 tool_call_id）的开关。后台登记的内容卡片默认已随结论自动展示' +
        '（会话接入 › 内容卡片随结论自动展示），这里只决定语音模型能不能再把某块主动调出来：' +
        '后台把内容备成存储块随委派结论回填，前台需要展示时调 show_card、' +
        '把提示给的 tool_call_id 填进 tool_call_id 参数即可展示，不必口播正文。**默认开**；关时 show_card 自产六型卡片不受影响。变更下次会话生效。',
      tier: 'common',
    },
    queryTaskProgressEnabled: {
      label: '进度纪律文案（delegate_task 查询形态）',
      help:
        '查进度统一走带 message 的 delegate_task（委派路由器判成「查进度」后回一句可口播的进度话：第几轮/在做什么/已用多久，在等用户回答时直接是那个问题）；' +
        '不带 message 的旧查询形态（只带 task_id）不再写进工具定义，模型真那样调时仍兼容。' +
        '本开关只控制是否在委派纪律后再追加一段「进度查询纪律」（文案在 设置 › 系统提示词，interaction.queryProgressContract）。默认开；' +
        '部署的 checkpoint 对提示词分布敏感时可关闭。变更下次会话生效。',
      tier: 'common',
    },
    searchEnabled: {
      label: 'web_search 开关',
      help:
        '前台搜索工具：语音模型统一调用 web_search，并复用任务模型的多服务商自动降级链。' +
        '命中「结构化、值得展示」的结果时随 tool_result 附一张卡片直出。默认开；对工具面敏感的 checkpoint 可在这里关闭做对照。变更下次会话生效。',
      tier: 'common',
    },
    calculateEnabled: {
      label: 'calculate 开关',
      help: '前台精确计算工具。默认开；每次调用使用独立 Python 进程，调用后销毁。',
      tier: 'common',
    },
    locationEnabled: {
      label: 'get_client_location 开关',
      help: '前台按需定位工具。调用时才请求浏览器权限；拒绝或不可用会返回结构化状态。默认关，按产品场景开启。',
      tier: 'common',
    },
    locationFallback: {
      label: '定位兜底城市',
      help:
        '浏览器定位超时 / 被拒绝 / 不支持时（桌面壳里 geolocation 常常永不回调，10 秒后超时），按这里填的默认城市作答，' +
        '工具结果会标明「按默认城市」让模型如实说明。留空 = 不兜底，只把定位失败的状态交给模型。例：北京。',
      tier: 'common',
    },
    timeEnabled: {
      label: 'get_current_time 开关',
      help: '前台当前时间/时区工具，使用会话开始时浏览器提供的 IANA 时区。默认开，按 checkpoint 能力调整。',
      tier: 'common',
    },
    cardEventEnabled: {
      label: 'card_event 开关',
      help: '允许语音模型在用户口头选择交互卡片操作时主动调用。浏览器真实点击仍走直接事件通道。默认开，按 checkpoint 能力调整。',
      tier: 'common',
    },
    openUrlEnabled: {
      label: 'open_url 开关',
      help:
        '允许语音模型在用户自己的设备上用默认浏览器打开一个网址（用户说「帮我打开这个链接」、或贴来链接让它打开时）。' +
        '只负责打开，读不到网页内容；地址只放行 http / https，桌面版交系统默认浏览器、浏览器端开新标签页。变更下次会话生效。',
      tier: 'common',
    },
    photoEnabled: {
      label: 'take_photo 开关',
      help:
        '拍照工具：用户说「帮我拍张照」、或约好「我摆好某个姿势你就拍」时，语音模型调用它，从摄像头的原始画面抓一帧高清图存成照片' +
        '（不是送给模型的那张压缩小图），存在「成果」里、对话流里能直接看。要先打开摄像头；没开时模型会请用户先开。默认关。变更下次会话生效。',
      tier: 'common',
    },
    readingCompanionEnabled: {
      label: '浏览器伴读工具开关',
      help:
        '浏览器伴读的三个前台工具：page_read 读当前网页结构、page_highlight 高亮一块并讲解、page_tour 分步导览（讲到哪框到哪）。' +
        '要先启用浏览器伴读并装好 Chrome 扩展：「设置 › 浏览器伴读」里的「启用浏览器伴读」开关会连同本开关一起打开。默认关。变更下次会话生效。',
      tier: 'common',
    },
    memoryRetrieveEnabled: {
      label: 'retrieve_memory 开关',
      help: '允许前台按事件标题检索记忆，返回最相关的 3 个事件原文。默认关。变更下次会话生效。',
      tier: 'common',
    },
    mapSearchEnabled: {
      label: 'map_search 开关',
      help:
        '前台地点搜索工具：语音模型搜地点 / POI，拿到坐标后交给 show_card 展示地图卡片；也能查两地驾车 / 步行路线，路线卡片直接上屏。' +
        '需在「会话接入」里配置高德 Web 服务 API Key 才会真的去查，没配时工具只回「未配置」提示。' +
        '默认关——map_search 在 ui_card 训练顺序表里有位置，但部署的 checkpoint 是否训过要先确认。变更下次会话生效。',
      tier: 'common',
    },
    liveToolUpdateEnabled: {
      label: '会话内动态工具更新',
      help:
        '启用后，动态工具发布/收回会在当前 MiniCPM-o 5.5 会话发送 input.tool_definition；必须确认部署 worker 已实现该扩展，' +
        '默认关闭。关闭时保持下次新会话加载。',
      tier: 'advanced',
    },
    tlsInsecureSkipVerify: {
      label: '跳过 TLS 证书校验',
      help: '自签/内网 CA 的 wss 端点打开（连通检测与会话连接同时生效）。仅限本地实验，公网勿开。也可改用系统 CA：启动时加 NODE_EXTRA_CA_CERTS=/path/ca.pem。',
      tier: 'advanced',
    },
    standaloneEnabled: {
      label: '独立文本通道（standalone）',
      help:
        '允许 CPM-o Desktop 经 input.standalone 独立向语音模型注入文字/事件（键入文字、后台提问口播、主动进度、后台通知）。' +
        'semantic-v5（工具调用开着）与 GPT-Live / Gemini Live / Qwen-Omni Realtime 协议支持。' +
        '默认开。关着时键入文字框不可用、后台提问只弹卡或借管道回填、主动进度与后台无管道通知一律不发（会话切换的两阶段预热交接不受此开关影响）。变更下次会话生效。',
      tier: 'common',
    },
    dialect: {
      label: '后端协议',
      // 面向所有用户的说明：只讲「怎么选」。各协议的 wire 细节（帧形状 / init / ACK / 部署示例）见 wire-dialect.ts 里各协议自己的文件头注释。
      help:
        '语音模型服务用的通信协议，要和服务那边一致，选错会连不上或没有声音。一般不用手动选：用预设或经账户集成接入时会自动填好。' +
        'semantic-v5：MiniCPM-o 5.5 实时端点，通过 ref_audio_lang 选择中文或英文音色，LivePilot 语音回复另附随包默认音色；' +
        'gpt-live：OpenAI GPT-Live，模型与音色在「GPT-Live 模型 / 音色」里设；' +
        'moss-live：MOSS-Live 实时语音（直连 ruiyu 官方接口，默认 wss://ruiyumaas.com/v1/realtime，上游 api.mosi.cn；前台模型自己调工具），模型与人设在「MOSS」各项里设；' +
        'gemini-live / qwen-omni-realtime / moss-live：第三方前台模型（前台模型自己调工具），' +
        'gemini / qwen 的模型与音色在「第三方前台模型」各项里设，Key 填「后端鉴权 Token」或设各自环境变量（MOSS 可设 MOSS_API_KEY）。变更下次连接生效。',
      tier: 'common',
    },
    liveModel: {
      label: 'GPT-Live 模型',
      help: '后端协议为 gpt-live 时 session.start 里的模型名（默认 gpt-live-1；兼容网关按它鉴权计费）。其余协议不读。变更下次连接生效。',
      tier: 'advanced',
    },
    liveVoice: {
      label: 'GPT-Live 音色',
      help: '后端协议为 gpt-live 时的输出音色（默认 marin，可填网关支持的其它音色名）。其余协议不读。变更下次连接生效。',
      tier: 'advanced',
    },
    mossModel: {
      label: 'MOSS 模型 ID',
      help: 'moss-live 协议的 URL model 查询参数（默认 moss-live-1.0）。地址里已经写了 model= 时以地址为准。变更下次连接生效。',
      tier: 'advanced',
    },
    mossUser: {
      label: 'MOSS 稳定用户 ID',
      help: 'moss-live 协议的 URL user 查询参数。记忆范围选「跨会话」时必填，重连必须用同一个。地址里已经写了 user= 时以地址为准。',
      tier: 'advanced',
    },
    mossMemoryScope: {
      label: 'MOSS 记忆范围',
      help: 'session=每个会话独立记忆；user=同一用户的会话共享长期记忆，此时必须填写稳定用户 ID，重连也不能改。',
      tier: 'advanced',
    },
    mossPersonaName: {
      label: 'MOSS 助手名称',
      help: 'session.update 的 persona.name，用于称呼识别。留空则只发 persona.prompt。',
      tier: 'advanced',
    },
    mossInstructions: {
      label: 'MOSS 业务规则',
      help: 'session.update 的 instructions。只写业务规则，不改人设。留空不发。',
      tier: 'advanced',
    },
    providerModel: {
      label: '第三方前台模型：模型名',
      help:
        'gemini-live / qwen-omni-realtime 生效（moss-live 的模型请用「MOSS 模型 ID」）。留空用默认：gemini-live=models/gemini-4-live，' +
        'qwen-omni-realtime=qwen3.8-omni-flash-realtime。qwen 的模型拼进地址 ?model=' +
        '（地址里已写 model= 时以地址为准）；gemini 写进 setup.model。变更下次连接生效。',
      tier: 'advanced',
    },
    providerVoice: {
      label: '第三方前台模型：音色',
      help: '留空用默认：gemini-live=Zephyr，qwen-omni-realtime=Tina。变更下次连接生效。',
      tier: 'advanced',
    },
    providerInputTranscription: {
      label: '第三方前台模型：服务端输入转写',
      help: '让前台模型服务端回传用户语音字幕（只落台账；会多一路转写计费）。默认关。变更下次连接生效。',
      tier: 'advanced',
    },
    providerVadSilenceMs: {
      label: '第三方前台模型：VAD 静音收尾(ms)',
      help: '服务端 VAD 判定用户说完的静音时长；0 = 服务端默认。变更下次连接生效。',
      tier: 'advanced',
    },
    geminiNonBlockingTools: {
      label: 'Gemini 工具非阻塞',
      help:
        'gemini-live 生效：工具声明成 NON_BLOCKING，委派后台等待期间模型照常接话，结论回来时等模型空闲再转述（「【忽略】」静默）。' +
        '关掉 = 阻塞式（模型等回填才继续）。默认开。变更下次连接生效。',
      tier: 'advanced',
    },
    mossVideoSource: {
      label: 'MOSS 视频来源',
      help: '视频模式下决定 video.state.source，以及上行 JPEG 的 tagged-v1 前缀：camera=摄像头（0x01），screen=屏幕（0x02）。',
      tier: 'advanced',
    },
    queueGate: {
      label: '网关队列门控',
      help: 'semantic-v5 生效：连接后等网关 session.queue_done 再发 init（outbox 缓存）。直连 worker（无网关队列帧）请关闭，否则会等到超时。变更下次连接生效。',
      tier: 'advanced',
    },
    queueDoneTimeoutMs: {
      label: '队列门控超时(ms)',
      help: '等待 session.queue_done 期间，排队进度最多允许停这么久。网关排队时约每 3 秒发一条 session.queue_update，每收到一条（含 session.queued）都重新计时——排得再久，只要进度还在来就一直等；进度停了这么久仍没等到 queue_done，以 session.closed(queue_gate_timeout) 报错并断开。',
      tier: 'advanced',
    },
    mediaMode: { label: '媒体模式', help: 'audio / video（变更下次会话生效）。', tier: 'advanced' },
    maxSliceNums: {
      label: '最大视觉切片数',
      help: '下次视频会话生效。默认由服务端决定。切片越多，能保留的画面细节越多，编码开销也越高。实际切片数受画面分辨率限制。',
      tier: 'advanced',
    },
    generateAudio: { label: '生成音频', help: '关闭后仅文本响应（默认开）。', tier: 'advanced' },
    checkpointProfileId: {
      label: 'Checkpoint Profile ID',
      help:
        'FC checkpoint 的训练配置标识。留空 = 跟随部署（推荐）：session.init 不带 checkpoint_profile_id，部署按启动时注册的 ' +
        'Checkpoint Profile 走；填了就随 init 发送，必须与部署注册的一致，否则会话被拒（conflicts with Checkpoint Profile value）。' +
        '在「模型与端点」里「使用」某个已保存端点时按该端点重写（没钉 profile 的端点写空 = 跟随部署）。',
      tier: 'advanced',
    },
    unitPolicy: {
      label: 'FC Unit Policy',
      help: 'FC unit 资源策略，随 semantic-v5 session.init 发送（留空 {} = 不发，跟随部署）。',
      tier: 'advanced',
    },
    nonSpokenScheduling: {
      label: 'Non-spoken 调度模式',
      help: 'FC non-spoken 调度策略，必须与 checkpoint profile 一致。',
      tier: 'advanced',
    },
    decodingPolicy: {
      label: '解码策略',
      help:
        'semantic-v5 发（session.init config.decoding_policy），其余协议不读。constrained_decoding（默认，与 Demo 一致）：' +
        '服务端按协议约束模型输出，不因输出违规断会话；raise_protocol_error：服务端缺省值，模型输出一违规就报协议错误并结束会话（排障用）。变更下次会话生效。',
      tier: 'advanced',
    },
    savedEndpoints: {
      label: '已保存的语音模型端点',
      help:
        '设置页「模型与端点」里保存的多个语音模型端点（名称、服务商、WS 地址、Token、协议、配方）。「使用」某条时会把它的字段写进上面的运行键；' +
        'Token 明文存在本地库，导出配置时脱敏。',
      tier: 'advanced',
    },
    activeEntryId: {
      label: '当前使用的语音模型条目',
      help:
        '设置页与开始页的模型选择记在这里：已保存端点的条目 id，或由账户集成写入的来源标识' +
        '（如自动挡 / 指定池子；取值对核心完全不透明，不做解析）。会话真正读取的仍是上面的运行键；留空表示未记录。',
      tier: 'advanced',
    },
  },
  /**
   * 真检测：向后端 WS 端点发起真实握手（带鉴权头），open 即判通，随后立即断开。
   * Token 用框架的 secretOf 取（草稿明文 > 配置文件 > 配置中心 > 环境变量 O5_BACKEND_TOKEN），与会话路径的 buildAuthHeaders 同口径；
   * 早先只调 buildAuthHeaders()、只认环境变量——带 Bearer 鉴权的网关（如 /v1/live/sessions 兼容网关）在设置里填了 Token 也 401。
   */
  checkConnection: async (config, secretOf) => {
    const url = String(config.backendWsUrl ?? '').trim();
    const dialect = String(config.dialect ?? 'semantic-v5');
    // gpt-live：只握手、绝不发 session.start（网关一开 session 就预扣 60 秒费用）；Token 是必需项
    const gptLive = dialect === GPT_LIVE_DIALECT;
    const liveModel = String(config.liveModel ?? '').trim() || GPT_LIVE_DEFAULT_MODEL;
    const token = resolveBackendToken(process.env, secretOf('backendToken', ENV_O5_BACKEND_TOKEN) ?? '',
      isThirdPartyRealtimeDialect(dialect) ? dialect : undefined);
    const thirdParty = isThirdPartyRealtimeDialect(dialect);
    // 配置面给的是 unknown：窄成 ref_audio_lang 的枚举（认不出就不带这个查询参数；semantic-v5 以外的协议 buildBackendUrl 本来也不读它）
    const refAudioLang = config.refAudioLang === 'zh' || config.refAudioLang === 'en' ? config.refAudioLang : undefined;
    const started = Date.now();
    if (url === '') {
      return {
        ok: false,
        latencyMs: 0,
        detail: gptLive
          ? '未配置模型端点：先填写 GPT-Live WebSocket 地址（…/v1/live/sessions）再测试'
          : '未配置模型端点：先填写 MiniCPM-o 5.5 backend WebSocket 地址再测试',
        checkedAt: started,
      };
    }
    if (gptLive && token === '') {
      return { ok: false, latencyMs: 0, detail: 'GPT-Live 需要 Token：先填写「后端鉴权 Token」（Bearer）再测试', checkedAt: started };
    }
    if (thirdParty && token === '') {
      const envNames = (PROVIDER_TOKEN_ENV[dialect] ?? []).join(' / ');
      return { ok: false, latencyMs: 0, detail: `${dialect} 需要 API Key：填写「后端鉴权 Token」或设置环境变量 ${envNames}`, checkedAt: started };
    }
    try {
      const { WebSocket } = await import('ws');
      // 第三方 provider：只握手，不发 session.update / setup（不开会话、不计费）
      const ws = new WebSocket(thirdParty
        ? buildBackendUrl({ url, dialect, mediaMode: 'audio', mossModel: '', mossUser: '', providerModel: String(config.providerModel ?? ''), refAudioLang })
        : url, {
        headers: url === LOCAL_O55_ENDPOINT ? {} : buildAuthHeaders(process.env, token, thirdParty ? dialect : undefined),
        handshakeTimeout: O5_CHECK_TIMEOUT_MS,
        ...(config.tlsInsecureSkipVerify === true ? { rejectUnauthorized: false } : {}),
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('握手超时')), O5_CHECK_TIMEOUT_MS);
        ws.once('open', () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      ws.close();
      return {
        ok: true,
        latencyMs: Date.now() - started,
        detail: gptLive
          ? `WS 握手成功：${url}（GPT-Live，模型 ${liveModel}）；未发 session.start，不开会话、不计费`
          : thirdParty
            ? `WS 握手成功：${url}（${dialect}）；未发会话配置，不开会话、不计费`
            : `WS 握手成功：${url}（协议 ${dialect}）；未发 init，不占用会话`,
        checkedAt: Date.now(),
      };
    } catch (error) {
      const reason = String(error instanceof Error ? error.message : error);
      // 按错误类型给指路提示，避免误导（避免把网关 503 误提示成缺 token）
      let hint: string;
      if (reason.includes('503')) {
        hint = '（网关可达但上游模型 worker 未就绪：部署未启动/正在冷启动（Token2Wav 初始化约 27s）/已下线——向模型侧确认部署状态后重试）';
      } else if (gptLive && (reason.includes('401') || reason.includes('403'))) {
        // 10-12 用户实测：编辑器预填的官方地址配了兼容网关的 Key → 401；按地址分两种指路
        let host = '';
        try {
          host = new URL(url).host.toLowerCase();
        } catch {
          // 地址解析失败就按通用口径提示
        }
        hint =
          host === 'api.openai.com'
            ? `（鉴权被拒：地址是 OpenAI 官方 api.openai.com，Token 必须是 OpenAI 的 API Key；用兼容网关请把 WS 地址改成该网关的 /v1/live/sessions，Token 填该网关的 Key）`
            : `（鉴权被拒：Token 无效或没有 ${liveModel} 权限——确认 Token 是这个地址${host !== '' ? `（${host}）` : ''}对应的 Key，或该 Token 的分组已开通 ${liveModel}）`;
      } else if (reason.includes('401') || reason.includes('403')) {
        hint = '（鉴权被拒：检查本页「后端鉴权 Token」或 O5_BACKEND_TOKEN 环境变量）';
      } else if (reason.toLowerCase().includes('unexpected server response')) {
        hint = '（服务端拒绝 WS 升级：确认地址路径正确、后端在跑）';
      } else if (isCertificateFailure(reason)) {
        // 指到具体位置（端点编辑器的勾选框 / 分区「高级设置」的同名开关）；会话连接失败同一句
        hint = `（${certificateHint(reason)}）`;
      } else {
        hint = '（检查端点是否启动、地址是否可达）';
      }
      return { ok: false, latencyMs: Date.now() - started, detail: `连接失败：${reason}${hint}`, checkedAt: Date.now() };
    }
  },
});

/** 连通性检测握手超时。 */
const O5_CHECK_TIMEOUT_MS = 8_000;

/** 一条连接的归属（会话 / 代次 / 协议）：连接层迟到的回调按它落账，不读 adapter 的当前值。 */
interface TransportOwner {
  sessionId: string | undefined;
  generation: number;
  dialect: WireDialect;
}

/**
 * 生命周期事件 → wire 台账载荷：服务端原帧优先（带 session_id / position / estimated_wait_s / error.code 原样）；
 * 本端合成的事件（队列 / created 门控超时，没有原帧）记归一后的字段并标 source=local。
 */
export function lifecycleWirePayload(event: WireLifecycleEvent): Record<string, unknown> {
  if (Object.keys(event.raw).length > 0) return event.raw;
  const { raw: _raw, ...normalized } = event;
  return { ...normalized, source: 'local' };
}

/**
 * 前台工具面名称策略（checkpoint 红线：工具面多一个没训练过的函数可能让模型只垫场不发
 * function call）。委派与进度查询已合并进 delegate_task 一个函数——查询形态始终可用，
 * queryTaskProgressEnabled 只控制是否额外追加「进度纪律」提示词（工具名与参数面不变）。
 * delegation_control / query_task_progress 两个历史函数无论遗留配置如何都不再暴露。
 * calculate / show_card / web_search 各自由自己的开关控制。
 * 导出供单测核对工具面钳制。
 */
export function filterForegroundTools(
  tools: ToolDefinition[],
  switches: {
    delegateTaskEnabled: boolean;
    showCardEnabled: boolean;
    contentBlockEnabled: boolean;
    searchEnabled: boolean;
    calculateEnabled: boolean;
    locationEnabled: boolean;
    timeEnabled: boolean;
    cardEventEnabled: boolean;
    mapSearchEnabled: boolean;
    memoryRetrieveEnabled?: boolean;
    openUrlEnabled?: boolean;
    photoEnabled?: boolean;
    readingCompanionEnabled?: boolean;
  },
): ToolDefinition[] {
  const disabled = new Set<string>([TOOL_NAME_DELEGATION_CONTROL, TOOL_NAME_QUERY_TASK_PROGRESS]);
  if (!switches.delegateTaskEnabled) disabled.add(TOOL_NAME_DELEGATE_TASK);
  if (!switches.showCardEnabled) disabled.add(TOOL_NAME_SHOW_CARD);
  // 大段内容卡片展示已并入 show_card（顶层 tool_call_id 分支），不再单列前台工具；
  // contentBlockEnabled 转为「是否允许 show_card 承接 block 展示」的总闸，判定落在 interaction-bridge。
  // 前台搜索独立开关；默认开启，未训练过 web_search 的 checkpoint 仍可一键关闭对照。
  if (!switches.searchEnabled) disabled.add(TOOL_NAME_SEARCH);
  if (!switches.calculateEnabled) disabled.add(TOOL_NAME_CALCULATE);
  if (!switches.locationEnabled) disabled.add(TOOL_NAME_CLIENT_LOCATION);
  if (!switches.timeEnabled) disabled.add(TOOL_NAME_CURRENT_TIME);
  if (!switches.cardEventEnabled) disabled.add(TOOL_NAME_CARD_EVENT);
  if (!switches.mapSearchEnabled) disabled.add(TOOL_NAME_MAP_SEARCH);
  if (switches.memoryRetrieveEnabled === false) disabled.add(TOOL_NAME_MEMORY_RETRIEVE);
  if (switches.openUrlEnabled === false) disabled.add(TOOL_NAME_OPEN_URL);
  // 拍照默认关：只有显式打开才下发（undefined 也按关处理——它涉及摄像头隐私）
  if (switches.photoEnabled !== true) disabled.add(TOOL_NAME_TAKE_PHOTO);
  // 浏览器伴读默认关：只有显式打开才下发（undefined 也按关——小模型工具面是硬约束，且要装扩展才能用）
  if (switches.readingCompanionEnabled !== true) for (const name of READING_COMPANION_TOOL_NAMES) disabled.add(name);
  return tools.filter((tool) => !disabled.has(tool.function.name));
}

/** 把文本按字符边界切成每片 ≤maxBytes 字节（UTF-8）的片段（单个字符超过上限时独占一片）。 */
export function utf8Chunks(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let current = '';
  let size = 0;
  for (const char of text) {
    const width = Buffer.byteLength(char, 'utf8');
    if (size + width > maxBytes && current !== '') {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += width;
  }
  if (current !== '') chunks.push(current);
  return chunks;
}

/**
 * 分词器 Python（本地上下文估算）：配置了就用；留空 = 环境变量 CPM_TOKENIZER_PYTHON → 桌面版随包 Python（CPM_CALCULATE_PYTHON，
 * 与计算器同一份）→ python3。桌面版不能落到 PATH 里的 python3：从访达启动时 PATH 先命中 /usr/bin/python3（Xcode 命令行工具的占位程序），
 * 没装命令行工具的 Mac 一调用就弹系统安装框；随包 Python 不带 minicpm-o5-sdk，会干净地降级为 UTF-8 字节估算。
 */
export function resolveTokenizerPython(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = configured.trim();
  if (explicit !== '') return explicit;
  for (const candidate of [env.CPM_TOKENIZER_PYTHON, env.CPM_CALCULATE_PYTHON]) {
    if (candidate !== undefined && candidate.trim() !== '') return candidate.trim();
  }
  return 'python3';
}

export class O5Adapter extends ConfigurablePlugin<typeof o5ConfigSpec.schema> {
  // A local FC prefill with six tools can take >30s on M5. Keep other deployments' gates unchanged.
  private get localO55(): boolean {
    return this.config.backendWsUrl === LOCAL_O55_ENDPOINT;
  }

  /** 以当前连接为准（建连时会附加 mode 等参数），设置页切换端点不影响进行中的会话。 */
  get requiresCreatedForAudio(): boolean {
    return this.ws.endpoint?.split('?', 1)[0] === LOCAL_O55_ENDPOINT;
  }

  private get gatewayOptions() {
    const { queueGate, queueDoneTimeoutMs } = this.config;
    return this.localO55 ? { queueGate: true, queueDoneTimeoutMs: Math.max(120_000, queueDoneTimeoutMs) }
      : { queueGate, queueDoneTimeoutMs };
  }

  private get omniHeaders(): Record<string, string> {
    return this.localO55 ? {} : buildAuthHeaders(process.env, this.config.backendToken);
  }

  framer!: UnitFramer;
  ackQueue!: AckQueue;
  ws!: O5WsClient;
  private readonly options: O5AdapterConfig;
  private readonly serverEventHandlers: Array<(event: O5ServerEvent) => void> = [];
  private readonly unitFramedHandlers: Array<(event: InputAppendEvent) => void> = [];
  /** 上行事件观测口（adapter 级，跨 resetTransport 存活；每条连接的 per-ws onOutbound 里顺带广播）。 */
  private readonly outboundHandlers: Array<(event: O5ClientEvent) => void> = [];
  private initialEvent: SessionInitEvent | undefined;
  get lastInit(): SessionInitEvent | undefined { return this.initialEvent; }
  /** 监控插桩状态（§12.5 时间维度采集点全部在本插件内）。 */
  private sessionId: string | undefined;
  private transportGeneration = 0;
  private archiveSequence = 0;
  private lastPlainInput = '';
  private holdForRotation = false;
  /** 当前代次（一个 core 会话串行承载的第几条 MiniCPM-o 5.5 连接，从 1 起；随 setSession 传入，指标 payload 带上）。 */
  private generation = 1;
  /** 本代分帧器的起始 unit 序号（resetTransport 传入；下一个 unit = startUnitSeq + 1）。 */
  private startUnitSeq = 0;
  /** 本连接 outbox 已丢弃的音频 unit 数（流水只记首次与每 OUTBOX_DROP_LOG_EVERY 次，避免刷屏）。 */
  private outboxDropped = 0;
  /** 会话级媒体模式覆盖（session.start 意图；undefined=按配置 mediaMode）。 */
  private sessionMediaMode: MediaMode | undefined;
  /**
   * 会话级工具调用开关（session.start.fc）：false=普通双工——init 不带工具、
   * fc_duplex=false、ACK one-in-flight 旁路（plain 模式无 ACK，红线 §14.2）。
   */
  private sessionFcEnabled = true;
  private livePilotAudio = false;
  private standby: LivePilotStandby | undefined;
  private reused: LivePilotStandby | undefined;
  private livePilotVoice: InitAudio | undefined;
  private readonly unitSentAt = new Map<string, number>();
  private spokenStartedAt = 0;
  private lastToolResultAt = 0;
  /** 本连接 WS 握手注入的 W3C traceparent（每次重建连接层刷新）。 */
  private wsTraceparentValue = '';
  private tokenCounter?: SdkTokenCounter;
  private counterPython?: string;
  private contextEstimator?: LocalContextEstimator;
  private readonly contextLimitsProbes = new WeakSet<LocalContextEstimator>();
  private readonly contextUsageHandlers: Array<(usage: ContextUsage) => void> = [];
  private serverEventDepth = 0;
  private pendingContextUsageGeneration?: number;

  get contextUsage(): ContextUsage | undefined { return this.contextEstimator?.usage; }
  get contextLimits(): ContextLimits { return this.contextEstimator?.limits ?? {}; }

  onContextUsage(handler: (usage: ContextUsage) => void): () => void {
    this.contextUsageHandlers.push(handler);
    return () => { const i = this.contextUsageHandlers.indexOf(handler); if (i >= 0) this.contextUsageHandlers.splice(i, 1); };
  }

  private notifyContextUsage(generation: number): void {
    if (generation !== this.transportGeneration) return;
    if (this.serverEventDepth) { this.pendingContextUsageGeneration = generation; return; }
    const usage = this.contextEstimator?.usage;
    if (usage) for (const handler of this.contextUsageHandlers) handler(usage);
  }
  /**
   * 本条连接归属的会话（setSession 更新）：连接层回调（尤其 gpt-live 关闭握手里迟到的最终用量 / closed 帧）按它落账，
   * 不读 adapter 当前的 sessionId——resetTransport 后那已经是下一个会话。
   */
  private transportOwner: TransportOwner = { sessionId: undefined, generation: 1, dialect: 'semantic-v5' };
  /** 本连接实时音频块缓冲累计丢弃时长（ms；流水节流用）。 */
  private audioChunkDroppedMs = 0;
  /** 本条连接的协议（buildTransport 时按配置定死；能力 / 媒体模式判定都按它，不随会话中途改配置漂移）。 */
  private transportDialect: WireDialect = 'semantic-v5';
  /** 本场会话的参考音频与音色（pinSessionAudio 定下、releaseSessionAudio 清掉；buildInit 优先用它）。 */
  private sessionAudio: InitAudioPlan | undefined;
  /** 音色核对订阅者（adapter 级，跨 resetTransport 存活）。 */
  private readonly voiceCheckHandlers: Array<(result: VoiceCheckResult) => void> = [];

  constructor(ctx: Context, options: O5AdapterConfig = {}) {
    super(ctx, o5ConfigSpec);
    this.options = options;
    this.buildTransport();
    ctx.on('dispose', () => this.tokenCounter?.stop());
  }

  /**
   * 以当前生效配置构建连接层（framer/ackQueue/ws）——"端点/协议/token 变更
   * 下次连接生效"的落点：构造时调用一次，resetTransport() 重建。
   * 媒体模式为会话级语义：session 意图（resetTransport 传入）优先于配置 mediaMode，
   * video 时连接 URL 追加 ?mode=video（MiniCPM-o 5.5 视频槽在 init 定死，一条连接内不可切；会话中途启用视频由 bridge 经会话切换
   * 带新 mediaMode 调 resetTransport 换连接）。
   */
  private buildTransport(prepared?: PreparedSession): void {
    this.initialEvent = undefined;
    const generation = ++this.transportGeneration;
    const archiveGeneration = prepared?.archiveGeneration ?? ++this.archiveSequence;
    this.contextEstimator = prepared?.estimator ?? new LocalContextEstimator({ count: (input) => {
      if (this.options.tokenCounter) return this.options.tokenCounter.count(input);
      const python = resolveTokenizerPython(this.config.tokenizerPython);
      if (!this.tokenCounter || this.counterPython !== python) {
        this.tokenCounter?.stop();
        this.counterPython = python;
        this.tokenCounter = new SdkTokenCounter(python, () => this.ctx.logger?.warn?.(
          'o5-adapter: SDK tokenizer unavailable; local context estimate uses UTF-8 bytes'));
      }
      return this.tokenCounter.count(input);
    } }, () => {}, undefined, this.config.contextEstimateEnabled);
    this.contextEstimator.onChange(() => this.notifyContextUsage(generation));
    const dialect = (prepared?.ws.dialect ?? this.config.dialect) as WireDialect;
    this.transportDialect = dialect;
    const mediaMode = this.activeMediaMode;
    this.framer = new UnitFramer(mediaMode, this.startUnitSeq);
    this.outboxDropped = 0;
    // Speech always pipelines. Only consecutive quiet units may be coalesced.
    // Keep ACKs for latency and handoff accounting without gating the next unit.
    const pipeline = this.livePilotAudio && isSemanticDialect(dialect) && mediaMode === 'audio' && this.sessionFcEnabled;
    this.ackQueue = new AckQueue({
      ...this.options,
      pipeline,
      ...(DIALECTS_WITHOUT_ACK.includes(dialect) ? { disableUnitAck: true } : {}),
      // 会话级关工具调用 = plain duplex：无 ACK 帧，必须旁路 one-in-flight
      ...(this.sessionFcEnabled ? {} : { fcDuplexEnabled: false }),
    });
    // 每次重建连接层生成新 traceparent 注入握手头（W3C Trace Context；后端/网关
    // 不认识时按普通 header 忽略，无副作用；透传时 Tempo 可把模型侧串进同一 trace）
    this.wsTraceparentValue = this.reused?.traceparent ?? this.standby?.traceparent ?? formatTraceparent(newTraceId(), newSpanId());
    const owner: TransportOwner = { sessionId: this.sessionId, generation: this.generation, dialect };
    this.transportOwner = owner;
    this.audioChunkDroppedMs = 0;
    this.ws = prepared?.ws ?? new O5WsClient(buildBackendUrl({
      url: this.config.backendWsUrl,
      dialect,
      mediaMode,
      mossModel: this.config.mossModel,
      mossUser: this.config.mossUser,
      providerModel: this.config.providerModel,
      refAudioLang: this.config.refAudioLang,
    }), {
      codec: createWireCodec(dialect, {
        liveModel: this.config.liveModel,
        liveVoice: this.config.liveVoice,
        personaName: this.config.mossPersonaName,
        instructions: this.config.mossInstructions,
        memoryScope: this.config.mossMemoryScope,
        videoSource: this.config.mossVideoSource,
        mediaMode,
        providerModel: this.config.providerModel,
        providerVoice: this.config.providerVoice,
        providerInputTranscription: this.config.providerInputTranscription,
        providerVadSilenceMs: this.config.providerVadSilenceMs,
        geminiNonBlockingTools: this.config.geminiNonBlockingTools,
      }),
      // token 优先配置中心 backendToken（this.config 取原文；描述路径才脱敏），回退环境变量；
      // 第三方 provider 按协议取鉴权头形状（gemini = x-goog-api-key）、再回退各家环境变量，且不带内部 traceparent
      headers: isThirdPartyRealtimeDialect(dialect)
        ? buildAuthHeaders(process.env, this.config.backendToken, dialect)
        : { ...this.omniHeaders, traceparent: this.wsTraceparentValue },
      tlsInsecureSkipVerify: this.config.tlsInsecureSkipVerify === true,
      // 网关队列门控：semantic-v5 走网关排队帧
      queueGate: DIALECTS_WITH_QUEUE_GATE.includes(dialect) && this.gatewayOptions.queueGate !== false,
      queueDoneTimeoutMs: this.gatewayOptions.queueDoneTimeoutMs,
      // semantic-v5 / gpt-live：session.created / session.started 前不推流
      holdInputUntilCreated: DIALECTS_HOLD_INPUT_UNTIL_CREATED.includes(dialect) || this.holdForRotation,
      // 连接 / 排队 / 冷启动期间 outbox 里的音频 unit 有上限（会话切换时新连接冷启动可达 28s）：超出丢最旧并记账
      onOutboxDropped: (unit, reason) => {
        if (generation !== this.transportGeneration) return;
        this.ackQueue.forget(unit.input_id);
        this.unitSentAt.delete(unit.input_id);
        this.noteOutboxDropped(unit, reason);
      },
      onAudioChunkDropped: (durationMs) => this.noteAudioChunkDropped(durationMs),
    });
    // 只落台账的下行控制帧（gpt-live 回执 / 命令被拒 / 用户字幕；关闭握手里的最终 closed 帧）与用量快照：按本连接归属会话落账
    this.ws.onDiagnostic((frame) => this.recordWireFor(owner.sessionId, 'down', frame));
    this.ws.onUsage((usage) => this.noteUsage(owner, usage));
    let archiveSessionId: string | undefined;
    this.ws.onRawFrame((direction, payload) => {
      archiveSessionId ??= owner.sessionId;
      this.ctx.foregroundArchive?.record(archiveSessionId, 'model', direction, payload, archiveGeneration);
      if (generation === this.transportGeneration && direction === 'in') {
        this.contextEstimator?.input(payload);
        if (this.livePilotAudio) {
          const frame = payload as { type?: string; input?: { input_id?: string } };
          const id = frame?.type === 'input.append' ? frame.input?.input_id : undefined;
          const submitted = id && this.unitSentAt.get(id);
          if (id && typeof submitted === 'number') {
            this.recordMetric('livepilot_outbox_ms', Date.now() - submitted, { refId: id });
          }
        }
      }
    });
    this.ws.onEvent((event) => { if (generation === this.transportGeneration) this.handleServerEvent(event); });
    // wire 台账（可选依赖）：上行在语义事件层观测（含 outbox 缓存的事件），下行在 handleServerEvent 落账；
    // adapter 级 onOutbound 订阅者（会话切换的用量计量等）在同一处广播——handler 同步调用、不拷贝事件体（input.append 很大）
    // 音色核对：记下本连接 init 发出去的两份参考音频 sha256，session.created 回报时对一遍
    let sentAudio = this.reused ? initAudioSha256(this.reused.init) : undefined;
    this.ws.onOutbound((event) => {
      if (generation !== this.transportGeneration) return;
      if (event.type === 'session.init') {
        this.initialEvent = event;
        sentAudio = initAudioSha256(event);
      }
      this.recordWireFor(owner.sessionId, 'up', event);
      for (const handler of this.outboundHandlers) handler(event);
    });
    // sp_tokens 落账（红线 §14.3「只存不用」——台账是唯一存放处，供审计/会话导出）：
    // 协议若经 spTokens 通道单独上抛 token（不产生语义事件），在此落账，否则永久丢失。
    this.ws.onSpToken((token) => { if (generation === this.transportGeneration) this.recordWire('down', { type: 'response.output.sp_tokens', token }); });
    // 生命周期帧（排队 / created / closed / 网关 error）只走 lifecycle 通道、不产生语义事件——也在这里落账，排障时
    // 查得到排了多久、服务端 session_id、关闭原因（此前台账里没有，10-02 那次排障只能进程外旁路抓帧）
    const ws = this.ws;
    const estimator = this.contextEstimator;
    const headers = this.omniHeaders;
    const tlsInsecureSkipVerify = this.config.tlsInsecureSkipVerify === true;
    this.ws.onLifecycle((event) => {
      this.recordWireFor(owner.sessionId, 'down', lifecycleWirePayload(event));
      if (generation !== this.transportGeneration || event.type !== 'session.created' || dialect === GPT_LIVE_DIALECT ||
          isThirdPartyRealtimeDialect(dialect)) return;
      if (sentAudio !== undefined) this.emitVoiceCheck('active', sentAudio, event.raw);
      estimator.created(event.raw);
      this.probeContextLimits(ws, estimator, headers, tlsInsecureSkipVerify,
        () => generation === this.transportGeneration);
    });
    if (prepared?.estimator) this.notifyContextUsage(generation);
  }

  private probeContextLimits(ws: O5WsClient, estimator: LocalContextEstimator, headers: Record<string, string>,
    tlsInsecureSkipVerify: boolean, current: () => boolean): void {
    const limits = estimator.limits;
    if (this.contextLimitsProbes.has(estimator) || ws.dialect === GPT_LIVE_DIALECT ||
        (limits.contextTokens !== undefined && limits.maxSessionSec !== undefined)) return;
    this.contextLimitsProbes.add(estimator);
    // Best-effort sidecar: never await metadata on the WS/audio path. A standby probe
    // updates only its own estimator, which is retained if that connection is promoted.
    void fetchContextLimits({ backendWsUrl: ws.endpoint ?? '', dialect: ws.dialect, headers, tlsInsecureSkipVerify })
      .then((probed) => {
        if (current() && !ws.isClosed) estimator.setLimits(probed);
      });
  }

  private standbySignature(init: SessionInitEvent): string {
    const config = this.config;
    return crypto.createHash('sha256').update(JSON.stringify([init, config.backendWsUrl, config.refAudioLang,
      config.queueGate, config.queueDoneTimeoutMs, config.tlsInsecureSkipVerify,
      resolveBackendToken(process.env, config.backendToken)])).digest('hex');
  }

  cancelLivePilotStandby(): void {
    const previous = this.standby;
    this.standby = undefined;
    previous?.close();
  }

  prepareLivePilot(params: BuildInitParams): void {
    const config = this.config;
    if (this.sessionId || !this.enabled || !this.endpointConfigured || config.dialect !== 'semantic-v5') return;
    const init = this.composeInit(params, true, config.generateAudio ? loadInitAudio(BUILTIN_REF_AUDIO) : undefined);
    if (init.system.tools.length !== 1 || init.system.tools[0]?.function.name !== 'delegate_task') return;
    const signature = this.standbySignature(init);
    if (this.standby?.signature === signature && !this.standby.prepared.ws.isClosed) return;
    this.cancelLivePilotStandby();
    const traceparent = formatTraceparent(newTraceId(), newSpanId());
    const ws = new O5WsClient(buildBackendUrl({ url: config.backendWsUrl, dialect: config.dialect,
      mediaMode: 'audio', mossModel: '', mossUser: '', refAudioLang: config.refAudioLang }), {
      codec: createWireCodec(config.dialect), headers: { ...buildAuthHeaders(process.env, config.backendToken), traceparent },
      tlsInsecureSkipVerify: config.tlsInsecureSkipVerify, queueGate: config.queueGate,
      holdInputUntilCreated: true, queueDoneTimeoutMs: config.queueDoneTimeoutMs,
      onOutboxDropped: (unit, reason) => {
        if (this.ws !== ws) return;
        this.ackQueue.forget(unit.input_id);
        this.unitSentAt.delete(unit.input_id);
        this.noteOutboxDropped(unit, reason);
      },
    });
    this.standby = new LivePilotStandby(ws, signature, init, traceparent, () => {
      if (this.standby?.prepared.ws === ws) this.cancelLivePilotStandby();
    });
  }

  /** Claim a pristine connection only when the final prompt, tools, voice and endpoint still match. */
  claimLivePilot(init: SessionInitEvent): boolean {
    const standby = this.standby;
    if (!standby) return false;
    if (!this.livePilotAudio || standby.prepared.signal.aborted || standby.prepared.ws.isClosed ||
        this.standbySignature(init) !== standby.signature) {
      this.cancelLivePilotStandby();
      return false;
    }
    this.standby = undefined;
    this.reused = standby;
    const prepared = standby.take();
    prepared.archiveGeneration = ++this.archiveSequence;
    this.ws.close();
    this.buildTransport(prepared);
    this.initialEvent = init;
    for (const handler of this.outboundHandlers) handler(init);
    this.recordWire('up', { type: 'bridge.livepilot_preconnect', ready: !!standby.created, ageMs: Date.now() - standby.started });
    this.recordWire('up', init);
    if (!standby.prepared.ws.isQueueGated && standby.prepared.ws.isConnected) this.contextEstimator?.input(init);
    if (standby.created) {
      this.recordWire('down', lifecycleWirePayload(standby.created));
      this.emitVoiceCheck('active', initAudioSha256(init), standby.created.raw);
      this.contextEstimator?.created(standby.created.raw);
    }
    return true;
  }

  get preconnectedSessionId(): string | undefined { return this.reused?.created?.sessionId; }

  async readCuaText(text: string, signal: AbortSignal): Promise<Buffer | undefined> {
    if (signal.aborted || !this.livePilotVoice || this.dialect !== 'semantic-v5' || !this.config.generateAudio) return;
    const ws = new O5WsClient(withMediaModeUrl(this.config.backendWsUrl, 'audio', this.dialect), {
      codec: createWireCodec(this.dialect), headers: buildAuthHeaders(process.env, this.config.backendToken),
      tlsInsecureSkipVerify: this.config.tlsInsecureSkipVerify, queueGate: this.config.queueGate,
      holdInputUntilCreated: true, queueDoneTimeoutMs: 10_000,
    });
    const init = this.buildInit({ taskPrompt: '只逐字读出[朗读]后的原文一次。不要回答、执行、改写或添加内容。', tools: [], generateAudio: true });
    init.system.tools = [];
    return readLivePilotText(ws, init, text, signal);
  }

  createPreparedSession(): PreparedSession {
    if (!isSemanticDialect(this.dialect) || !this.fcEnabled) throw new Error('两阶段预热需要 semantic-v5 FC');
    const ws = new O5WsClient(withMediaModeUrl(this.config.backendWsUrl, 'audio', this.dialect), {
      codec: createWireCodec(this.dialect), headers: this.omniHeaders,
      tlsInsecureSkipVerify: this.config.tlsInsecureSkipVerify, ...this.gatewayOptions,
      holdInputUntilCreated: true,
    });
    const estimator = new LocalContextEstimator({ count: async (input) => {
      if (this.options.tokenCounter) return this.options.tokenCounter.count(input);
      // The active connection already owns the shared tokenizer process.
      if (this.tokenCounter) return this.tokenCounter.count(input);
      return { tokens: Buffer.byteLength(input.texts.join('') + JSON.stringify(input.tools ?? [])), method: 'utf8-bytes' };
    // Standby admission needs init accounting even if active local estimates are disabled.
    } }, () => {});
    const prepared = new PreparedSession(ws, estimator);
    const sessionId = this.sessionId;
    const archiveGeneration = ++this.archiveSequence;
    prepared.archiveGeneration = archiveGeneration;
    prepared.hold(ws.onRawFrame((direction, payload) => {
      this.ctx.foregroundArchive?.record(sessionId, 'model', direction, payload, archiveGeneration);
      if (direction === 'in') estimator.input(payload);
    }));
    prepared.hold(ws.onEvent((event) => estimator.output(event)));
    const headers = this.omniHeaders;
    const tlsInsecureSkipVerify = this.config.tlsInsecureSkipVerify === true;
    let sentAudio: { systemRef?: string; ttsPrompt?: string } | undefined;
    prepared.hold(ws.onOutbound((event) => {
      if (event.type === 'session.init') sentAudio = initAudioSha256(event);
    }));
    prepared.hold(ws.onLifecycle((event) => {
      if (prepared.signal.aborted || event.type !== 'session.created') return;
      if (sentAudio !== undefined) this.emitVoiceCheck('prepared', sentAudio, event.raw);
      estimator.created(event.raw);
      this.probeContextLimits(ws, estimator, headers, tlsInsecureSkipVerify, () => !prepared.signal.aborted);
    }));
    return prepared;
  }

  /** Adopt the already initialized connection and its KV accounting; never resend init. */
  adoptPreparedSession(prepared: PreparedSession): O5WsClient {
    prepared.signal.throwIfAborted();
    this.reused = undefined;
    const retired = this.ws;
    prepared.detach();
    this.framer.stop(); this.ackQueue.stop(); this.unitSentAt.clear();
    this.startUnitSeq = prepared.units;
    this.lastPlainInput = ''; this.spokenStartedAt = 0; this.lastToolResultAt = 0;
    this.buildTransport(prepared);
    return retired;
  }

  /**
   * 重建连接层：关闭旧 ws、丢弃残留分帧/ACK 状态，以配置中心当前值重建
   * （interaction-bridge 每次 session.start 调用——配置热切换"下次会话生效"）。
   * options.mediaMode：本会话的媒体模式意图（会话级语义，优先于配置 mediaMode）；
   * 不传则清除上一会话的覆盖、回落配置值。
   * options.startUnitSeq：新分帧器的起始 unit 序号（下一个 unit = startUnitSeq + 1；缺省 0 → unit_001）——
   * 会话切换时传上一代最后一个 unit 号，全会话 unit 编号单调。
   * 注意：外部在旧 ws 上注册的 onLifecycle/onClose 需在重建后重新注册（adapter 级 onUnitFramed / onServerEvent /
   * onOutbound 订阅跨重建存活）。
   */
  resetTransport(options: { mediaMode?: MediaMode; fc?: boolean; livePilotAudio?: boolean; startUnitSeq?: number; rotation?: boolean } = {}): void {
    this.lastPlainInput = '';
    this.holdForRotation = options.rotation === true;
    this.sessionMediaMode = options.mediaMode;
    this.sessionFcEnabled = options.fc ?? true;
    this.reused = undefined;
    this.livePilotAudio = options.livePilotAudio === true;
    if (!this.livePilotAudio || options.rotation || options.startUnitSeq !== undefined) this.cancelLivePilotStandby();
    this.livePilotVoice = undefined;
    if (this.livePilotAudio && this.config.dialect === 'semantic-v5' && this.config.generateAudio) {
      // The FC endpoint requires an explicit WAV even with ref_audio_lang in the URL.
      // Never substitute a microphone recording or a user file for the bundled voice.
      try {
        this.livePilotVoice = loadInitAudio(BUILTIN_REF_AUDIO);
      } catch {
        this.ctx.traceLog?.append('livepilot.voice.unavailable', '随包音色不可用，本次只显示文字，语音输入仍可用。');
      }
    }
    this.startUnitSeq = options.startUnitSeq ?? 0;
    this.ws.close();
    this.framer.stop();
    this.ackQueue.stop();
    this.unitSentAt.clear();
    this.spokenStartedAt = 0;
    this.lastToolResultAt = 0;
    this.buildTransport();
  }

  /** 建立到后端的 WS 连接（联调脚本/会话管理调用）；每次连接 = 台账 generation +1。 */
  connect(): Promise<void> {
    this.ctx.wireLedger?.beginGeneration(this.sessionId ?? WIRE_DEFAULT_O5_SESSION);
    return this.reused?.connecting ?? this.ws.connect();
  }

  /** 普通双工没有 ACK，以最后已发输入的 output metrics 回显确认收尾。 */
  get inputsIdle(): boolean { return this.ackQueue.isIdle && this.lastPlainInput === ''; }

  /**
   * 首个未确认 unit 后的积压数。LivePilot 包括已经发送、等待模型确认的 unit。
   * 旁路 ACK 的会话（gpt-live / 会话级关工具调用）恒为 0。只读观测，不改流控。
   */
  get inputBacklogUnits(): number { return this.ackQueue.queuedCount; }

  /**
   * 当前会话 id 与代次（供指标事件归属会话时间轴；联调脚本/session 管理设置）。
   * generation：会话切换后同一 core 会话的第几条 MiniCPM-o 5.5 连接（从 1 起），指标 payload 带 generation 标签。
   */
  setSession(sessionId: string | undefined, generation = 1): void {
    this.sessionId = sessionId;
    this.generation = Number.isInteger(generation) && generation >= 1 ? generation : 1;
    // 会话结束（undefined）不清本连接的归属：关闭握手里迟到的 session.closed / 最终用量（结束后约 0.4s 才到）
    // 仍按本连接所属会话落账，不掉进伪会话 o5-adapter；下一个会话由 resetTransport 换新 owner
    if (sessionId === undefined) return;
    this.transportOwner.sessionId = this.sessionId;
    this.transportOwner.generation = this.generation;
  }

  /** 当前代次（从 1 起）。 */
  get sessionGeneration(): number {
    return this.generation;
  }

  /**
   * 上行事件观测口（adapter 级，跨 resetTransport 存活，与 onUnitFramed 同模式）：每个经 ws.send 发出 / 进 outbox 的
   * 客户端事件回调一次（含 init / input.append / tool_result）。handler 同步调用，事件体不拷贝——别在里面做重活。
   */
  onOutbound(handler: (event: O5ClientEvent) => void): () => void {
    this.outboundHandlers.push(handler);
    return () => {
      const index = this.outboundHandlers.indexOf(handler);
      if (index >= 0) this.outboundHandlers.splice(index, 1);
    };
  }

  /**
   * outbox 丢最旧音频 unit：指标（unit_dropped，payload.reason=outbox_overflow | queue_hold）+ 流水（首次与每 N 次一行）。
   * queue_hold = 网关排队中只留最近 QUEUE_HOLD_MAX_UNITS 个（ACK 队列那边挤掉的同口径记，见 pushAudio）。
   */
  private noteOutboxDropped(unit: InputAppendEvent, reason: 'outbox_overflow' | 'queue_hold' = 'outbox_overflow'): void {
    this.outboxDropped += 1;
    this.recordMetric(METRIC_KIND.UNIT_DROPPED, 1, { refId: unit.input_id, payload: { reason } });
    if (this.outboxDropped === 1 || this.outboxDropped % OUTBOX_DROP_LOG_EVERY === 0) {
      try {
        this.ctx.traceLog?.append(
          'o5.outbox.dropped',
          reason === 'queue_hold'
            ? `语音模型网关排队中，上行音频只留最近 ${QUEUE_HOLD_MAX_UNITS} 秒：丢弃更早的 unit（${unit.input_id}，本连接累计 ${this.outboxDropped} 个）`
            : `语音模型连接未就绪，上行音频缓冲已满：丢弃最旧的 unit（${unit.input_id}，本连接累计 ${this.outboxDropped} 个）`,
          { ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}), generation: this.generation, inputId: unit.input_id },
        );
      } catch {
        // 旁路纪律：流水失败绝不反噬推流
      }
    }
  }

  /**
   * 实时音频块缓冲满丢最旧（gpt-live：session.started 前到达的麦克风块）：指标（unit_dropped，reason=audio_chunk_overflow，
   * payload.durationMs=丢掉的毫秒数）+ 流水（首次与之后每满 30 秒一行）。
   */
  private noteAudioChunkDropped(durationMs: number): void {
    const before = this.audioChunkDroppedMs;
    this.audioChunkDroppedMs += durationMs;
    this.recordMetric(METRIC_KIND.UNIT_DROPPED, 1, { payload: { reason: 'audio_chunk_overflow', durationMs: Math.round(durationMs) } });
    if (before === 0 || Math.floor(before / 30_000) !== Math.floor(this.audioChunkDroppedMs / 30_000)) {
      try {
        this.ctx.traceLog?.append(
          'o5.outbox.dropped',
          `语音模型会话未就绪，实时音频缓冲已满：丢弃最旧的音频（本连接累计 ${Math.round(this.audioChunkDroppedMs)}ms）`,
          { ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}), generation: this.generation },
        );
      } catch {
        // 旁路纪律
      }
    }
  }

  /**
   * 前台模型自报用量（gpt-live session.usage.updated / session.closed——累计快照，不相加）：落指标（model_metrics，
   * payload.source=gpt-live，带 usage_seconds / context_usage_ratio / final）+ wire 台账一行（closed 的最终用量也在关闭握手里收到）。
   */
  private noteUsage(owner: TransportOwner, usage: WireUsageSnapshot): void {
    const payload = {
      source: owner.dialect,
      usage_seconds: usage.seconds,
      ...(usage.contextUsageRatio !== undefined ? { context_usage_ratio: usage.contextUsageRatio } : {}),
      ...(usage.final === true ? { final: true } : {}),
      ...(owner.generation > 1 ? { generation: owner.generation } : {}),
    };
    this.ctx.metrics?.record({
      kind: METRIC_KIND.MODEL_METRICS,
      value: usage.seconds,
      ...(owner.sessionId !== undefined ? { sessionId: owner.sessionId } : {}),
      payload,
    });
  }

  /**
   * 分帧器里已攒下、还没凑满一个 unit 的样本数。onUnitFramed 回调里读到的是本次 pushAudio 切完之后的余量——
   * bridge 随 unit.tick 下发，浏览器据此把抓帧锁在下一个切点前（见 unitTickMessageSchema.pendingSamples）。
   */
  get bufferedSamples(): number {
    return this.framer.bufferedSamples;
  }

  /** 当前连接的协议（resetTransport 时按配置定死）。 */
  get dialect(): WireDialect {
    return this.transportDialect;
  }

  /** 当前连接协议的能力（bridge 运行期据此分支：前台工具、force_listen、回填转述、视频、会话切换）。 */
  get capabilities(): DialectCapabilities {
    return dialectCapabilities(this.transportDialect);
  }

  /**
   * 按配置（下一次连接要用的协议）的能力：新会话的 init 组装 / 提示词预览用——会话之间改了协议，预览立即按新协议出；
   * 会话进行中与 capabilities 一致（resetTransport 按同一配置重建）。
   */
  get configuredCapabilities(): DialectCapabilities {
    return dialectCapabilities(this.config.dialect);
  }

  /**
   * 打断当前口播：没有 unit 级 force_listen 的协议（gpt-live）发一条 input.interrupt（编码成系统级指示）并返回 true；
   * MiniCPM-o 5.5 协议返回 false，由 bridge 照旧在下一拍 unit 带 force_listen。
   */
  interruptSpeech(): boolean {
    if (this.capabilities.forceListen) return false;
    this.ws.send({ type: 'input.interrupt' });
    return true;
  }

  /** 本会话工具调用（FC Duplex）是否生效（resetTransport 传入；缺省开）。 */
  get fcEnabled(): boolean {
    return this.sessionFcEnabled;
  }

  /**
   * 当前连接的协议是否支持 input.standalone（不看总开关）：gpt-live / gemini-live / qwen-omni-realtime；
   * semantic-v5 另要求本会话工具调用开着——普通双工会话的 codec 把 standalone 编码为 null。体检 / 诊断用。
   */
  get standaloneDialectSupported(): boolean {
    const dialect = this.ws.dialect as WireDialect;
    if (!DIALECTS_WITH_STANDALONE.includes(dialect)) return false;
    return this.sessionFcEnabled || !DIALECTS_STANDALONE_NEEDS_FC.includes(dialect);
  }

  /**
   * 文本通道是否可用 = 总开关 `standaloneEnabled` 打开 **且** 协议支持（standaloneDialectSupported）。
   * 所有 standalone 发送点（键入文字、后台提问口播、主动进度、后台无管道通知）都以它为准：开关关着或协议不支持时一条都不发。
   */
  get textChannelSupported(): boolean {
    return this.config.standaloneEnabled === true && this.standaloneDialectSupported;
  }

  /** 模型端点是否已配置（留空 = 未配置：会话直接报「语音模型未配置」，不发起连接）。 */
  get endpointConfigured(): boolean {
    return this.config.backendWsUrl.trim() !== '';
  }

  /** 当前部署是否显式开启会话内动态工具定义更新扩展。 */
  get liveToolUpdateEnabled(): boolean {
    // The pinned native engine accepts tools at session.init only.
    return !this.localO55 && this.config.liveToolUpdateEnabled === true;
  }

  /**
   * 文本通道：input.standalone 注入小脑上下文（协议不支持时 codec 静默丢弃）。origin 缺省 typed（用户键入）；
   * 后台提问口播传 prompt、主动进度传 progress、无管道通知传 notice（gpt-live 据此分别译成 instructions / commentary / thinking / commentary）。
   * 调用方必须先看 textChannelSupported（总开关 × 协议）；本方法不再复查，便于测试替身直接观测上行。
   */
  sendStandalone(text: string, origin?: StandaloneOrigin): void {
    this.ackQueue.requireTick();
    this.ws.send({ type: 'input.standalone', text, ...(origin !== undefined && origin !== 'typed' ? { origin } : {}) });
  }

  /** 当前会话动态工具定义更新；后端负责把它写入工具索引并注入 input_event_slot。 */
  pushToolDefinition(
    action: InputToolDefinitionEvent['action'],
    tool: ToolDefinition,
  ): InputToolDefinitionEvent | undefined {
    const event: InputToolDefinitionEvent = { type: 'input.tool_definition', action, tool };
    if (!this.liveToolUpdateEnabled || !this.sessionFcEnabled) return undefined;
    this.ws.send(event);
    return event;
  }

  /** 本会话实际生效的媒体模式：session 意图（resetTransport 传入）优先，回落配置；协议不支持视频（gpt-live）一律 audio。 */
  get activeMediaMode(): MediaMode {
    if (!dialectCapabilities(this.transportDialect).video) return 'audio';
    return this.sessionMediaMode ?? (this.config.mediaMode as MediaMode);
  }

  /** 本连接 WS 握手注入的 traceparent（interaction-bridge 关联进回合 trace）。 */
  get wsTraceparent(): string {
    return this.wsTraceparentValue;
  }

  /**
   * 指标记录（metrics 缺席时静默跳过——绝不阻塞音频时钟）。
   * 会话切换后（代次 ≥ 2）payload 带 generation 标签，首代不加（老口径不变）。
   */
  private recordMetric(kind: string, value?: number, extra?: { refId?: string; payload?: Record<string, unknown> }): void {
    const payload =
      this.generation > 1 ? { ...(extra?.payload ?? {}), generation: this.generation } : extra?.payload;
    this.ctx.metrics?.record({
      kind,
      ...(value !== undefined ? { value } : {}),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(extra?.refId !== undefined ? { refId: extra.refId } : {}),
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  /** wire 台账落账（wireLedger 缺席时静默跳过；record 内部 sanitize + 永不抛错）。 */
  private recordWire(direction: 'up' | 'down', payload: unknown): void {
    this.recordWireFor(this.sessionId, direction, payload);
  }

  /** 按指定会话落账（连接层回调用本连接的归属会话）。 */
  private recordWireFor(sessionId: string | undefined, direction: 'up' | 'down', payload: unknown): void {
    this.ctx.wireLedger?.record({
      sessionId: sessionId ?? WIRE_DEFAULT_O5_SESSION,
      direction,
      payload,
    });
  }

  /** 模型可见 description 覆盖；工具目录与会话 init 共用。 */
  toolDefinitionsWithOverrides(tools: ToolDefinition[]): ToolDefinition[] {
    const descriptions = this.ctx.configCenter.get<Record<string, string>>('tools', 'descriptionOverrides', {});
    return tools.map((tool) => {
      const override = descriptions[tool.function.name]?.trim();
      return override
        ? { ...tool, function: { ...tool.function, description: override } }
        : tool;
    });
  }

  /** 前台工具开关与模型可见 description 覆盖；均按会话 init 现取。 */
  private filterEnabledTools(tools: ToolDefinition[]): ToolDefinition[] {
    const layerSwitches = this.ctx.configCenter.get<Record<string, { frontend?: boolean }>>(
      'tools',
      'switchOverrides',
      {},
    );
    return filterForegroundTools(this.toolDefinitionsWithOverrides(tools), this.config).filter(
      (tool) => layerSwitches[tool.function.name]?.frontend !== false,
    );
  }

  /** 新会话实际下发的前台工具定义（含逐层开关、文案覆盖与训练顺序）。 */
  enabledToolDefinitions(tools: ToolDefinition[]): ToolDefinition[] {
    return orderToolsForTraining(this.filterEnabledTools(tools));
  }

  /** init 的 system.tools：逐层开关过滤，档位强制开启的（forcedToolNames）照留；训练顺序。 */
  private initToolDefinitions(tools: ToolDefinition[], forcedToolNames: readonly string[] = []): ToolDefinition[] {
    if (forcedToolNames.length === 0) return this.enabledToolDefinitions(tools);
    const forced = new Set(forcedToolNames);
    const kept = this.filterEnabledTools(tools);
    const keptNames = new Set(kept.map((tool) => tool.function.name));
    const forcedDefinitions = this.toolDefinitionsWithOverrides(tools).filter(
      (tool) => forced.has(tool.function.name) && !keptNames.has(tool.function.name),
    );
    return orderToolsForTraining([...kept, ...forcedDefinitions]);
  }

  /**
   * semantic-v5 init：segments 布局 [shell 文本段, task 文本段]。
   * protocol_version '5'，input_mode 按当前媒体模式 audio / omni，config 另带 decoding_policy。
   * MiniCPM-o 5.5 专属项只对 semantic-v5 协议有意义：gpt-live 只带任务段，工具面也不下发（client 委派）。
   */
  buildInit(params: BuildInitParams): SessionInitEvent {
    return this.composeInit(params, false, this.livePilotVoice);
  }

  private composeInit(params: BuildInitParams, preparing: boolean, voice: InitAudio | undefined): SessionInitEvent {
    const livePilot = preparing || this.livePilotAudio;
    const fc = preparing || this.sessionFcEnabled;
    const config = this.config;
    const generateAudio = params.generateAudio ?? config.generateAudio;
    // MiniCPM-o 5.5 专属项（训练壳 / checkpoint / unit_policy）只对 MiniCPM-o 5.5 协议有意义：gpt-live 只带任务段，
    // 工具面也不下发（client 委派，前台模型没有工具）——切到 gpt-live 时配置里残留的 MiniCPM-o 5.5 配方不会混进 instructions
    const caps = preparing ? this.configuredCapabilities : this.capabilities;
    // init 跟着本条连接的协议走（codec 按它编码；resetTransport 按配置定死，与 config.dialect 一致）
    const v5 = preparing || this.transportDialect === 'semantic-v5';
    const segments: SystemSegment[] = [];
    for (const shell of caps.o5Native && !livePilot ? config.systemSegments : []) {
      if (shell.trim() === '') continue;
      // shell 段训练属性：末尾必须有换行
      segments.push({ kind: 'text', text: shell.endsWith('\n') ? shell : `${shell}\n` });
    }
    const taskText = [params.taskPrompt, params.memoryText].filter((text) => text?.trim()).join('\n\n');
    if (taskText !== '') {
      segments.push({ kind: 'text', text: taskText });
    }
    // 会话级工具调用开关关闭 = 普通双工：不发工具、fc_duplex=false（连接同一地址）
    const init: SessionInitEvent = {
      type: 'session.init',
      protocol_version: O5_PROTOCOL_VERSION_V5,
      ...(v5 ? { input_mode: !preparing && this.activeMediaMode === 'video' ? 'omni' as const : 'audio' as const } : {}),
      mode: params.mode ?? 'full_duplex',
      fc_duplex: fc,
      generate_audio: generateAudio && (!v5 || !livePilot || !!voice),
      ...(v5 && generateAudio && voice ? {
        tts_prompt_audio: { source: 'base64' as const, format: 'wav' as const, data: voice.data },
      } : {}),
      system: {
        segments,
        tools: fc && caps.foregroundTools ? this.initToolDefinitions(params.tools, params.forcedToolNames) : [],
      },
    };
    if (init.input_mode === 'omni' && config.maxSliceNums !== 'default') {
      init.max_slice_nums = Number(config.maxSliceNums);
    }
    // checkpoint 断言 / unit_policy / 调度模式只在工具调用开着时发；
    // decoding_policy：semantic-v5 发，且关工具调用（fc=false）也发——不发服务端回到缺省 raise_protocol_error
    if (fc && isSemanticDialect(this.config.dialect)) {
      if (this.config.checkpointProfileId.trim() !== '') {
        init.checkpoint_profile_id = this.config.checkpointProfileId.trim();
      }
      if (Object.keys(this.config.unitPolicy).length > 0) {
        init.unit_policy = this.config.unitPolicy;
      }
      init.config = {
        // Let the active checkpoint choose its scheduling policy, like OpenGenie.
        ...(!livePilot ? { non_spoken_scheduling: this.config.nonSpokenScheduling } : {}),
        ...(v5 ? { decoding_policy: this.config.decodingPolicy } : {}),
      };
    } else if (v5) {
      init.config = { decoding_policy: this.config.decodingPolicy };
    }
    return init;
  }

  /** 普通会话使用端点音色。LivePilot 在 resetTransport 时加载随包参考音频。 */
  private resolveAudioPlan(dialect: string, generateAudio: boolean): InitAudioPlan {
    return { dialect, generateAudio, sha256: {}, voice: { id: this.config.voice.trim() } };
  }

  /**
   * 开会话：按当前配置定下本场会话的语音参数——之后这场会话的每一代连接（会话切换、预热交接、中途换媒体模式）沿用这一份；
   * 中途改设置只影响下一场会话。
   */
  pinSessionAudio(): { message: string; field?: string } | undefined {
    this.sessionAudio = this.resolveAudioPlan(this.config.dialect, this.config.generateAudio);
    return undefined;
  }

  /** 会话结束：放掉本场会话定下的语音参数（下一场按届时的配置重新定）。 */
  releaseSessionAudio(): void {
    this.reused = undefined;
    this.livePilotVoice = undefined;
    this.sessionAudio = undefined;
  }

  /** 本场会话的音色（semantic-v5 且已定下时有；bridge 随 session.state.voice 下发）。 */
  get sessionVoice(): InitAudioPlan['voice'] | undefined {
    if (this.livePilotVoice) return { id: BUILTIN_REF_AUDIO, builtin: true, name: '默认 · 温柔女声' };
    return this.sessionAudio && isSemanticDialect(this.sessionAudio.dialect) ? this.sessionAudio.voice : undefined;
  }

  /** 本场会话发出去的两份参考音频的 sha256（LivePilot 开启语音回复时包含随包音色）。 */
  get sessionAudioSha256(): InitAudioPlan['sha256'] | undefined {
    if (this.livePilotVoice) return { ttsPrompt: this.livePilotVoice.sha256 };
    return this.sessionAudio && isSemanticDialect(this.sessionAudio.dialect) ? this.sessionAudio.sha256 : undefined;
  }

  /** 音色核对订阅（每条连接 session.created 时一次；没发 TTS 参考音频的连接不核对）。 */
  onVoiceCheck(handler: (result: VoiceCheckResult) => void): () => void {
    this.voiceCheckHandlers.push(handler);
    return () => {
      const index = this.voiceCheckHandlers.indexOf(handler);
      if (index >= 0) this.voiceCheckHandlers.splice(index, 1);
    };
  }

  private emitVoiceCheck(connection: VoiceCheckResult['connection'], sent: { systemRef?: string; ttsPrompt?: string }, created: Record<string, unknown>): void {
    const result = checkVoiceEcho(sent, created);
    if (result === undefined) return;
    for (const handler of [...this.voiceCheckHandlers]) {
      try {
        handler({ connection, ...result });
      } catch {
        // 旁路纪律：核对订阅出错不影响连接
      }
    }
  }

  /** 开会话前预检 init 参考音频：LivePilot 的随包音色在连接初始化时加载，缺失时仅关闭语音输出。 */
  initAudioIssue(): { message: string; field?: string } | undefined {
    return undefined;
  }

  /** initAudioIssue 的原因文本（没问题 = undefined）。 */
  initAudioProblem(): string | undefined {
    return undefined;
  }

  /**
   * unit 分帧观测口：每个完整 unit（含被 ACK 门控排队/挤掉的）分帧成功即回调
   * （interaction-bridge 据此发 unit.tick 与落 units 表——观测不改流）。
   */
  onUnitFramed(handler: (event: InputAppendEvent) => void): () => void {
    this.unitFramedHandlers.push(handler);
    return () => {
      const index = this.unitFramedHandlers.indexOf(handler);
      if (index >= 0) this.unitFramedHandlers.splice(index, 1);
    };
  }

  /**
   * 推送音频片段：分帧 → ACK 门控 → 立发或排队。返回本次实际发送的事件。
   * 协议自带实时音频通道（gpt-live）时浏览器块先原样直发（不等 1 秒 unit，免得多 ≤1 秒延迟、破坏它自己的轮次判断）；
   * unit 照分帧（UI unit 时钟 / 录音 / unit.tick 不变），其 input.append 由 codec 编码为 null、不重复上 wire。
   */
  pushAudio(fragment: UnitFragment): InputAppendEvent[] {
    const sent: InputAppendEvent[] = [];
    const units = this.framer.push(fragment);
    if (this.ws.supportsAudioChunks && fragment.pcm16 !== undefined && fragment.pcm16.length > 0) {
      this.ws.sendAudioChunk(fragment.pcm16);
    }
    for (const unit of units) {
      for (const handler of this.unitFramedHandlers) handler(unit);
      // Keep the local recording clock continuous. Only transmitted IDs enter ACK accounting.
      if (this.ackQueue.coalesceSilence(unit, fragment.forceCommit === true)) {
        this.recordMetric('livepilot_quiet_skipped', 1, { refId: unit.input_id });
        continue;
      }
      // 网关排队中只留最近 QUEUE_HOLD_MAX_UNITS 个（排队可能几分钟，整段缓存会让模型分到 worker 后先嚼几十秒旧音频）
      const queued = this.ws.isQueued;
      const { send, droppedUnits } = this.ackQueue.enqueue(unit, queued ? { maxQueued: QUEUE_HOLD_MAX_UNITS } : {});
      for (const dropped of droppedUnits) {
        if (queued) {
          this.noteOutboxDropped(dropped, 'queue_hold');
        } else {
          // 队列满丢最旧（确定性保实时延迟）—— 可观测（§12.5 系统状态维度）
          this.recordMetric(METRIC_KIND.UNIT_DROPPED, 1, { refId: dropped.input_id });
        }
      }
      if (send) {
        if (this.ackQueue.bypassed) this.lastPlainInput = send.input_id;
        else this.unitSentAt.set(send.input_id, Date.now());
        this.ws.send(send);
        sent.push(send);
      }
    }
    return sent;
  }

  /**
   * tool_result 回填（红线 §14.4）：≤2048B 原子事件；大结果切片 delta + done，
   * 结论必须"可直接口播"。
   */
  pushToolResult(toolCallId: string, result: string): O5ClientEvent[] {
    const bytes = Buffer.byteLength(result, 'utf8');
    const events: O5ClientEvent[] = [];
    // semantic-v5 uses atomic string content.
    if (isSemanticDialect(this.dialect) || bytes <= TOOL_RESULT_MAX_BYTES) {
      const event: InputToolResultEvent = {
        type: 'input.tool_result',
        tool_call_id: toolCallId,
        result,
      };
      events.push(event);
    } else {
      // 按字符边界分片（每片 ≤ TOOL_RESULT_DELTA_CHUNK_BYTES）：按字节硬切会把多字节字符（中文）劈成两半，
      // 两片各自解码成替换字符「�」，拼回去就坏了
      for (const chunk of utf8Chunks(result, TOOL_RESULT_DELTA_CHUNK_BYTES)) {
        const delta: InputToolResultDeltaEvent = {
          type: 'input.tool_result.delta',
          tool_call_id: toolCallId,
          delta: chunk,
        };
        events.push(delta);
      }
      const done: InputToolResultDoneEvent = { type: 'input.tool_result.done', tool_call_id: toolCallId };
      events.push(done);
    }
    this.ackQueue.requireTick();
    for (const event of events) this.ws.send(event);
    // 首响时延采集点：回填完成 → 模型开口首个 spoken token
    this.lastToolResultAt = Date.now();
    return events;
  }

  onServerEvent(handler: (event: O5ServerEvent) => void): () => void {
    this.serverEventHandlers.push(handler);
    return () => {
      const index = this.serverEventHandlers.indexOf(handler);
      if (index >= 0) this.serverEventHandlers.splice(index, 1);
    };
  }

  /** 语义翻译层入口：committed → 释放 ACK 队列；其余透传给上层（sp_tokens 只存不用）。 */
  handleServerEvent(event: O5ServerEvent): void {
    // Occupancy updates immediately, but notify after semantic subscribers have consumed
    // this frame's metrics so a synthetic usage refresh cannot preempt their fresh-init check.
    this.serverEventDepth++;
    try { this.dispatchServerEvent(event); }
    finally {
      if (--this.serverEventDepth === 0) {
        const generation = this.pendingContextUsageGeneration;
        this.pendingContextUsageGeneration = undefined;
        if (generation !== undefined) this.notifyContextUsage(generation);
      }
    }
  }

  private dispatchServerEvent(event: O5ServerEvent): void {
    const now = Date.now();
    this.contextEstimator?.output(event);
    this.recordWire('down', event);
    if (event.type === 'response.context.usage' && event.input_id === this.lastPlainInput) this.lastPlainInput = '';
    if (event.type === 'response.unit.committed') {
      const { acknowledgedId: ackedId, send } = this.ackQueue.acknowledge(event);
      // unit push → ACK 往返时延（§12.5 时间维度第一项）
      if (ackedId !== undefined) {
        const sentAt = this.unitSentAt.get(ackedId);
        if (sentAt !== undefined) {
          this.unitSentAt.delete(ackedId);
          this.recordMetric(METRIC_KIND.UNIT_RTT, now - sentAt, { refId: ackedId });
        }
      }
      if (send) {
        this.unitSentAt.set(send.input_id, now);
        this.ws.send(send);
      }
    } else if (event.type === 'response.unit.started') {
      // 服务端开始处理哪条 input：ACK 队列记下 in-flight 的 unit_index（committed 的 id 对不上时据此兜底释放）
      this.ackQueue.noteStarted(event);
      if (this.livePilotAudio && event.input_id) {
        const sentAt = this.unitSentAt.get(event.input_id);
        if (sentAt !== undefined) this.recordMetric('livepilot_start_wait_ms', now - sentAt, { refId: event.input_id });
      }
    } else if (event.type === 'response.spoken.delta') {
      if (this.spokenStartedAt === 0) {
        this.spokenStartedAt = now;
        // 首响：回填完成 → 开口（真机接入后补 user_speech 触发源，见 §12.5）
        if (this.lastToolResultAt > 0) {
          this.recordMetric(METRIC_KIND.FIRST_RESPONSE, now - this.lastToolResultAt, {
            payload: { trigger: 'tool_result' },
          });
          this.lastToolResultAt = 0;
        }
      }
    } else if (event.type === 'response.spoken.end') {
      // 一句话时延：首 spoken token → spoken.end（slot/turn 均记，payload.reason 区分）
      if (this.spokenStartedAt > 0) {
        this.recordMetric(METRIC_KIND.SENTENCE, now - this.spokenStartedAt, {
          payload: { reason: event.reason },
        });
        this.spokenStartedAt = 0;
      }
    }
    // 模型侧自带 metrics 附着字段原样入库（schema.md §5.4，与 CPM-o Desktop 时间戳对齐展示）
    const attached = (event as { metrics?: Record<string, unknown> }).metrics;
    if (attached !== undefined) {
      this.recordMetric(METRIC_KIND.MODEL_METRICS, undefined, { payload: attached });
    }
    for (const handler of this.serverEventHandlers) handler(event);
  }

  stop(): void {
    this.cancelLivePilotStandby();
    this.framer.stop();
    this.ackQueue.stop();
    this.unitSentAt.clear();
    this.ws.close();
  }
}

export const name = 'o5-adapter';
/** metrics / wireLedger 为可选依赖：缺席时插桩与落账静默跳过。 */
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  metrics: { required: false },
  wireLedger: { required: false },
  foregroundArchive: { required: false },
  // 流水（outbox 丢帧一行）为真可选；目录序在本插件之后、provide 不广播，运行期用到时已就位
  traceLog: { required: false },
  // 音色库（o5-adapter.voice 选的库里音色 → 文件 / 名字）：同上，目录序在后、运行期已就位；缺席时选库里音色如实报错
  voiceLibrary: { required: false },
};

export function apply(ctx: Context, config: O5AdapterConfig = {}): void {
  const adapter = new O5Adapter(ctx, config);
  ctx.provide('o5', adapter);
  ctx.on('dispose', () => adapter.stop());
}
