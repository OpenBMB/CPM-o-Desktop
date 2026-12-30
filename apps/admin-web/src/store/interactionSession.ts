/**
 * 交互会话全局 store（app 级单例，§11.5）：WS 连接、麦克风采集、播放队列、
 * unit 环形缓冲、转写流全部承载在这里——生命周期跟随页面模块（module 单例），
 * 路由切换不断流、不断采集（修复「切菜单即杀会话」）。
 *
 * 职责边界：
 * - 上行：麦克风 16kHz PCM16 分块（静音期间发等长全零帧——静音≠停止，音频时钟红线）、
 *   视频 JPEG 帧、控制消息；麦克风可选设备，会话中换设备 / 设备拔掉时由 utils/micUplink 先接后断、间隙补零，不断会话也不断流；
 * - 音频设备：麦克风 / 输出设备的枚举与选择（与摄像头同一套：xxxDevices + xxxDeviceId + setXxxDevice），
 *   选择记在 localStorage（store/audioDevices.ts），devicechange 时按 planMicDeviceChange 回退系统默认 / 切回所选设备；
 * - 下行：unit.tick（时间轴）、audio.out（24kHz 播放队列；每段口播的开播垫量按设置 interaction.playbackPreroll*，connect 时读一次，见 store/playbackPreroll.ts）、transcript.delta、
 *   delegation.update、session.state、audio.inject.state（手动音频注入回执，转交 store/audioCollection）；
 * - 打断：先本地停播清队（毫秒级），再发 control:interrupt；打断后被打断回合（turn ≤ droppedTurn）的
 *   残留 audio.out / 助手转写一律丢弃、新回合照常，对应气泡标「已打断」（规则见 store/interruptGate.ts）；
 * - 断开只由两个来源触发：用户点「断开」/ 服务端关闭 WS——组件卸载不再断流。
 * - 跟随（非持有窗口，docs/desktop-pet.md §8）：别的窗口（桌宠 / 主面板）持有会话时，本窗口按管理 WS 广播的
 *   `interaction.frame` 实时更新同一份视图——与持有者走同一个 reducer（store/serverFrame.ts），seq 守卫丢重复 / 乱序旧帧；
 *   挂载 / 可见 / 重连时按 store/liveFollow.resyncPlan 决定增量补帧还是整体重放台账快照。
 * - 视频采集（摄像头 / 屏幕共享 / 屏幕+摄像头）同样承载在这里（自 VideoInputCard 提升）：
 *   流挂离屏 <video>，经 utils/videoCompositor 画到抓帧画布上行，路由切换不断视频；工作台与全局 Dock 都只是
 *   预览消费者（getVideoStream() + videoStreamNonce 重绑；屏幕 + 摄像头时是合成画布的流，所见即所发）。
 *   抓帧不靠定时器：跟着上行音频块走、锁在 unit 切点前（utils/frameClock，unit.tick 带锚点），后台也不掉帧。会话结束（teardown）
 *   默认连视频一起停——与麦克风对称，防止离开工作台后摄像头无界面残留采集；
 *   唯一例外是 reconnect（换会话选项重连需要带着流过桥）；中途启用视频不再重连，走 switchToVideo（服务端换一代连接）。
 *
 * WS/AudioContext/MediaStream 等非响应式句柄放模块闭包（不进 zustand state，避免无谓渲染）；
 * 视图状态（status/units/transcript/videoSource/...）进 store，页面与 Dock 都是薄消费者。
 * 会话 WS 不做自动重连——双工会话非幂等，断线让用户显式重连。
 */
import { message } from 'antd';
import { create } from 'zustand';
import type {
  ClientPhotoRequestMessage,
  ClientPhotoResultMessage,
  CuaAnswerMessage,
  CuaEvent,
  InteractionClientMessage,
  InteractionFrameMessage,
  InteractionLiveState,
  InteractionObserverFrame,
  InteractionServerMessage,
  SessionStartMessage,
  SessionStateMessage,
  SessionSurface,
  SystemAudioDevicesResult,
  VideoSource,
  WireEventRecord,
} from '@cpmo/protocol';
import {
  PLAYBACK_DEFAULT_SAMPLE_RATE,
  PcmPlayer,
  base64ToInt16,
  createMicCapture,
  int16ToBase64,
  sinkSelectionSupported,
} from '../utils/audio';
import { readPlaybackPrerollConfig, settlePlaybackPrerollSec } from './playbackPreroll';
import { FrameComposer } from '../utils/videoCompositor';
import { cameraErrorOf, cameraTroubleKeyOf, type CameraOpenErrorCode } from '../utils/cameraMedia';
import { micErrorOf, micTroubleKeyOf, type MicOpenErrorCode } from '../utils/micMedia';
import { PHOTO_UPLOAD_MAX_BYTES, PhotoCaptureError, capturePhoto } from '../utils/photoCapture';
import { runPhotoCountdown, usePhotoShutter } from './photoShutter';
import { PHOTOS_QUERY_KEY } from '../api/photos';
import { UnitFrameClock } from '../utils/frameClock';
import { MicUplink, type UplinkSwitchResult } from '../utils/micUplink';
import { EchoController } from '../utils/echoCanceller';
import { resolveEchoCancelActive, summarizeAudioDevices } from './audioEcho';
import {
  AUDIO_DEVICE_PREFS_KEY,
  isBlackHoleInput,
  listAudioDevices,
  loadAudioDevicePrefs,
  planMicDeviceChange,
  resolvePreferredDevice,
  saveAudioDevicePrefs,
  shouldFallBackToDefault,
  devicesAreLabelled,
  type AudioDeviceOption,
  type AudioDevicePref,
  type MicDeviceAction,
} from './audioDevices';
import { noteAudioDeviceChange, SYSTEM_AUDIO_DEVICES_QUERY_KEY } from '../api/system';
import { useLocaleStore } from '../i18n/locale';
import { getMessages } from '../i18n/messages';
import { fetchWireEvents, fetchWireEventsPaged, fetchWireSessions } from '../api/wire';
import { fetchDelegationTraces, fetchTasks } from '../api/admin';
import {
  geolocationGuardMs,
  geolocationTimeoutMessage,
  looksLikePlatformRefusal,
  screenShareUnsupportedHint,
} from '../desktop/compat';
import { isDesktop } from '../desktop/bridge';
import { openExternal } from '../api/app';
import {
  HYDRATE_FETCH_LIMIT,
  extractCoreSessionId,
  extractSessionTitle,
  pickLatestInteractionSession,
  rebuildDelegationEvents,
  rebuildContentBlocks,
  rebuildDelegationCards,
  rebuildDelegationMessages,
  rebuildDelegations,
  rebuildInteractiveCards,
  rebuildTranscript,
  rebuildUnits,
  type HydratedSessionInfo,
} from './hydrate';
import { reconcileDelegationsWithTasks, settleDelegations, taskStatusUpdateOf, type TaskStatusUpdate } from './delegationSync';
import { rebuildDelegationActions } from './delegationActions';
import { attachTrackData, micLevelToRmsDb, parseMediaBuckets, type WorkspaceUnit } from './unitTracks';
import { finalizeTurns } from './turns';
import { gateAudio, interruptLocally, markTurnInterrupted } from './interruptGate';
import { rebuildThinks, useThinkStream } from './thinking';
import { rebuildRotation, rotationIsMediaSwitch, rotationToastKind, rotationViewOf, type RotationView } from './rotation';
import {
  CONTENT_BLOCKS_MAX,
  DELEGATION_CARDS_MAX,
  INTERRUPTS_MAX,
  emptyFrameView,
  initialFrameContext,
  isObserverFrame,
  reduceServerFrame,
  type FrameEffects,
  type FrameReduceContext,
  type FrameReduceInput,
  type SessionFrameView,
  type TranscriptEntry,
} from './serverFrame';
import {
  FOLLOW_PENDING_MAX,
  FOLLOW_REPLAY_MAX_PAGES,
  frameFromWireRecord,
  isOwnSession,
  maxOrdinal,
  parseLiveState,
  replayWindowStart,
  resyncPlan,
  shouldApply,
  type FollowedLive,
  type FollowedSession,
} from './liveFollow';
import { DEFAULT_BLACK_FRAME_SIZE, getBlackFrameJpeg, shouldHoldVideoSlot } from './videoSlot';
import { apiGet } from '../api/http';
import { DEFAULT_SESSION_GROUP_ID } from '../api/sessions';
import { usePrompts } from './prompts';
import {
  applyTaskStatus as patchDelegationStatus,
  isLiveDelegation,
  markDelegationCancelling as markCancellingIn,
  reconcileDelegations,
} from './taskStop';
import { queryClient } from '../queryClient';
import { PROMPT_LANGUAGES_QUERY_KEY, sessionPromptLocale, type PromptLanguageInfo } from '../utils/promptLanguages';
import { useSessionPrefs } from './sessionPrefs';
import type { DelegationTaskView, SessionVoiceState, UtteranceItem, VoiceInfo } from '@cpmo/protocol';
import { VOICES_QUERY_KEY } from '../utils/voiceLibrary';
import { sessionVoiceNoticeText, takeSessionVoiceAlert } from './sessionVoice';
import { useAudioCollectionStore } from './audioCollection';

export type { HydratedSessionInfo } from './hydrate';
export type { WorkspaceUnit, UnitToolEvent, UnitVideoSource } from './unitTracks';
export type { RotationView } from './rotation';
export { UNITS_WINDOW, type TranscriptEntry } from './serverFrame';
export type { FollowedLive } from './liveFollow';

/** VU 电平采样节奏（10Hz，够看不费电）。 */
const MIC_LEVEL_POLL_MS = 100;
/** 交互端 WS 路径（与 @cpmo/protocol INTERACTION_WS_PATH 一致；此处写死避免运行时依赖）。 */
const INTERACTION_WS_PATH = '/ws/interaction';

export type InteractionStatus = 'idle' | 'connecting' | 'connected';

/** 连接选项（开始页勾选 → session.start.options）。 */
export interface ConnectOptions {
  muteOnConnect: boolean;
  /** 会话级视频意图（mode=video）。 */
  video: boolean;
  /** 接着某一通已结束的会话继续；服务端会把上一通原文带进新连接。 */
  continueCall?: { voiceSessionId: string };
  /** 工具调用开关（FC Duplex；缺省开）。 */
  fc?: boolean;
  /** 会话级记忆空间（缺省=共同记忆）。 */
  memoryNamespace?: string;
  /** 新会话归入的分组（开始页选的 / 侧栏分组上点「新会话」；缺省或默认分组 = 进默认分组，不带）。 */
  groupId?: string;
  /** 完整用户文字经 Fork 提供给后台；前台只接收服务端配置的截断文本。 */
  shareFullTextWithBackground?: boolean;
  /** 发起会话的界面（session.start.surface）；缺省不带（接续通话时按 desktop 带）。桌宠「只操作电脑」o5 路线带 'cua'。 */
  surface?: SessionSurface;
}

/** session.start 时现取的浏览器环境（时区 / 语言 / UTC 偏移）。 */
export interface SessionStartEnv {
  timezone: string;
  locale: string;
  utcOffsetMinutes: number;
}

/**
 * connect 选项 → session.start.options（纯函数）：可选项有值才带；分组是默认分组时不带（缺省即默认分组，与记忆空间同口径）。
 */
export function sessionStartOptions(options: ConnectOptions, env: SessionStartEnv): SessionStartMessage['options'] {
  return {
    muteOnConnect: options.muteOnConnect,
    video: options.video,
    ...(options.continueCall !== undefined ? { continueCall: options.continueCall } : {}),
    ...(options.fc !== undefined ? { fc: options.fc } : {}),
    ...(options.memoryNamespace !== undefined ? { memoryNamespace: options.memoryNamespace } : {}),
    ...(options.groupId !== undefined && options.groupId !== DEFAULT_SESSION_GROUP_ID ? { groupId: options.groupId } : {}),
    timezone: env.timezone,
    locale: env.locale,
    utcOffsetMinutes: env.utcOffsetMinutes,
    shareFullTextWithBackground: options.shareFullTextWithBackground ?? true,
    ...(options.surface !== undefined ? { surface: options.surface } : options.continueCall !== undefined ? { surface: 'desktop' as const } : {}),
  };
}

/**
 * reconnect 的连接选项（纯函数）：重连 = 断开后开一个新会话；调用方没带的项一律沿用上一次 connect 的
 * （链路条「重试」只带静音与视频意图，不能把会话甩回默认分组、共同记忆，也不能把关掉的工具调用 / 完整文字共享又打开）。
 * 调用方显式带了的项听调用方的。
 */
export function reconnectOptions(options: ConnectOptions, previous: ConnectOptions | undefined): ConnectOptions {
  if (previous === undefined) return options;
  const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as Partial<ConnectOptions>;
  return { ...previous, ...given };
}

export interface InteractionSessionState extends SessionFrameView {
  status: InteractionStatus;
  /** 连接失败/被拒的原因（指路文案由页面拼）。 */
  error: string | null;
  /**
   * 会话结束后才经任务表落终态的委派（delegationId → true）：结论没走实时帧、也没有口播，
   * 任务卡 / 活动流据此换文案。会话结束后的推送 / 对账（settleAfterEnd）与刷新回灌写入，connect 清空。
   */
  settledAfterEnd: Record<string, true>;
  /**
   * 会话切换与记忆延续的最近一帧（session.rotation；null = 本会话还没收到过 / 功能未开）：
   * 会话舱据 phase 出「正在整理记忆」轻提示与用量条，对话页据 blocking 出局部遮罩、据 generation 出「第 N 段」。
   * 一代 = 一条语音连接，sessionId 全程不变；switched / failed 帧到达时在这里弹 toast（store/rotation.ts）。
   * 不进旁观帧视图（SessionFrameView）：跟随窗口不显示切换进度，只有持有者窗口出遮罩与提示。
   */
  rotation: RotationView | null;
  /**
   * 正在跟随别的窗口持有的会话（非 null = 视图是它的实时镜像：转写 / 时间轴 / 委派随 interaction.frame 推送更新，
   * 本窗口不能说话也不能结束它）。connect 清空；会话结束（归属 inactive）时最后回灌一次终态并清空。
   * 只在换会话 / 补到 core 会话号 / 快照落地时换对象；帧序号游标不在这里（每帧都变，见 followCursor()）。
   * 组件请用下面导出的窄 selector（selectFollowing / selectFollowingElsewhere / selectFollowedSessionId），别整体订阅。
   */
  followed: FollowedSession | null;
  muted: boolean;
  /** 麦克风电平 0..1（VU 表）。 */
  micLevel: number;
  /** 播放电平 0..1（PcmPlayer.outputLevel，随 VU 同一 100ms 轮询；逐帧口型请直接读 getPlaybackLevel()）。 */
  playbackLevel: number;
  /** 正在出声（PcmPlayer.isPlaying，同一 100ms 轮询；桌宠「说话中」状态的事实源）。 */
  speaking: boolean;
  /** 本地视频源（camera / screen / screen_camera 屏幕+摄像头；null=未采集）。流本体走 getVideoStream()（非响应式）。 */
  videoSource: VideoSource | null;
  /** 视频流版本号（流附着/解除时 +1——预览 <video> 据此重绑 srcObject）。 */
  videoStreamNonce: number;
  /** 摄像头设备枚举（首次授权后才有 label）与当前选中设备。 */
  cameraDevices: MediaDeviceInfo[];
  cameraDeviceId: string | undefined;
  /**
   * 摄像头打不开（null = 没问题）：只存机器码，文案与「下一步」由 components/camera/CameraTroubleNotice 按码渲染
   * （权限被拒时给「打开摄像头权限设置」按钮）。seq = 第几次失败，同一种失败再来一次也会重新提示。
   * 打开成功即清空。
   */
  cameraTrouble: { code: CameraOpenErrorCode; seq: number } | null;
  /**
   * 麦克风打不开（null = 没问题）：只存机器码，文案与「下一步」由 components/microphone/MicTroubleNotice 按码渲染
   * （权限被拒时给「打开麦克风权限设置」按钮）。seq = 第几次失败，同一种失败再来一次也会重新提示。
   * 打开成功即清空。
   */
  micTrouble: { code: MicOpenErrorCode; seq: number } | null;
  /** 麦克风设备枚举（去掉伪设备；首次授权后才有名字）与选择（undefined = 跟随系统默认；记在 localStorage）。 */
  micDevices: AudioDeviceOption[];
  micDeviceId: string | undefined;
  /** 选择时的设备名（设备没连时提示用；id 轮换后按名字认回）。 */
  micDeviceLabel: string | undefined;
  /** 会话中实际在采集的设备（没有会话 / 设备丢了正在补零 = null）；chosen = 用的是指定设备（false = 系统默认）。 */
  micActive: { label: string; deviceId: string | undefined; chosen: boolean } | null;
  /** 会话中选中的麦克风没连上、正用系统默认（选中设备的名字；null = 没有回退）。 */
  micFallbackLabel: string | null;
  /** 输出设备枚举与选择（浏览器不支持指定输出时只记不生效，播放跟随系统）。 */
  speakerDevices: AudioDeviceOption[];
  speakerDeviceId: string | undefined;
  speakerDeviceLabel: string | undefined;
  /** 浏览器能否给播放指定输出设备（AudioContext.setSinkId）。 */
  sinkSupported: boolean;
  /** 音频设备变化计数（devicechange +1；系统设备查询据此重取）。 */
  audioDeviceEpoch: number;
  /** 软件回声消除此刻是否生效（偏好 + 外放回声风险实时决定；仅会话中有意义，面板显示状态用）。 */
  echoCancelActive: boolean;
  /** 刷新回灌来源（非 null=当前展示的是上一会话（已结束）的重建视图）。 */
  hydrated: HydratedSessionInfo | null;
  /**
   * 视图是等回灌来填的空白：取数前刚清掉不是最近会话的旧视图，或刷新后还没有任何会话视图。
   * 对话页据此不说「还没有会话活动 / 后台任务」（马上就有）。同一会话照常回灌时不置位：那时空就是真的空。
   */
  awaitingHydrate: boolean;
  connect(options: ConnectOptions): Promise<void>;
  /**
   * 用户显式结束会话：先发 session.end 告诉服务端结束方式，再拆连接。
   * keepBackground=true =「让后台做完」（服务端不取消本会话仍在跑的委派）；
   * 缺省 / false 与直接断连同义（未完成的后台任务随会话取消）。
   */
  disconnect(options?: { keepBackground?: boolean }): void;
  /**
   * 文本通道：打字发给语音模型（text.input → core 译 input.standalone；semantic-v5 编成 input.standalone_event）。
   * 协议不支持时服务端静默丢弃——输入框是否可用看 session.textChannel（后端按协议 + 本会话工具调用开关给出），这里不判协议。
   */
  sendText(text: string): boolean;
  /** 静态图片输入：进入统一 Fork；当前后台仅保留轨道能力，不送给文本模型。 */
  sendImage(image: { data: string; mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; source?: 'upload' | 'camera' | 'screen' }): boolean;
  /**
   * 手动音频注入：把一段 16 kHz 单声道 PCM16（base64）排进本会话的注入队列——服务端在会话音频时钟上
   * 用注入片段逐块替换上行麦克风，播完自动恢复。仅在已连接时发送；进度 / 停止回执经 audio.inject.state
   * 转交音频合集 store（store/audioCollection）。
   */
  injectAudio(audio: { id: string; name?: string; pcm16: string; sampleRate?: number }): boolean;
  /** 停止注入：带 id 只停该条（当前或排队中），不带清空全部并立刻恢复麦克风。 */
  stopAudioInject(id?: string): boolean;
  /** 可交互卡片点选：元素带 actionId 时点选上报（card.event；绕过 MiniCPM-o 5.5 worker）。 */
  sendCardEvent(event: { cardId?: string; eventId?: string; actionId: string; payload?: unknown }): void;
  setMuted(muted: boolean): void;
  interrupt(): void;
  /** 打开摄像头（省略 deviceId 用当前选中/默认设备；三种来源互斥，先停旧的）。 */
  openCamera(deviceId?: string): Promise<void>;
  /** 打开屏幕共享（三种来源互斥；用户取消选择窗口属正常路径，不报错）。 */
  openScreen(): Promise<void>;
  /**
   * 屏幕 + 摄像头：两路合成一帧送模型（屏幕在左完整保留、摄像头在右侧窄栏，图上标「屏幕」「摄像头」）。先弹屏幕选择（WebKit 要求在用户手势里直接调，
   * 先等摄像头授权会把手势耗掉），再开摄像头；摄像头打不开就先只共享屏幕并提示。之后任意一路结束（浏览器「停止共享」/
   * 拔掉摄像头）都退化成剩下那一路，视频槽不断。
   */
  openScreenWithCamera(): Promise<void>;
  /** 关闭本地视频源（含摄像头时同步发 camera.off）。 */
  closeVideo(): void;
  /** 切换摄像头设备（摄像头采集中则立即换流重开；屏幕+摄像头时只换摄像头那一路）。 */
  setCameraDevice(deviceId: string): void;
  /** 用户读过摄像头打不开的指路（关掉通知）：清掉 cameraTrouble，不影响采集。 */
  dismissCameraTrouble(): void;
  /** 用户读过麦克风打不开的指路（关掉通知）：清掉 micTrouble，不影响采集。 */
  dismissMicTrouble(): void;
  /** 选麦克风（undefined = 跟随系统默认）：记住选择；会话中立即换采集管线（不断会话、上行不断流），打不开就留在原设备。 */
  setMicDevice(deviceId: string | undefined): Promise<void>;
  /** 选输出设备（undefined = 跟随系统默认）：记住选择；浏览器支持时播放立即换过去。 */
  setSpeakerDevice(deviceId: string | undefined): void;
  /** 重新枚举音频设备（面板打开 / 授权后 / devicechange）；会话中按需回退系统默认或切回所选设备。 */
  refreshAudioDevices(): Promise<void>;
  /** 断开并立即重连（本地视频采集保留过桥）；mode 热切换与启用视频共用。 */
  reconnect(options: ConnectOptions): Promise<void>;
  /**
   * 纯音频会话中途启用视频：不再结束重开，而是请服务端经会话切换换一代带画面的连接（control media.video.on）——
   * sessionId 不变、之前的对话整理成记忆带过去、后台任务不取消；进度与结果看 rotation（session.rotation 帧，trigger=media）。
   * 只在已连接且当前是纯音频会话时发送；本地采集保持不动。
   */
  switchToVideo(): void;
  /**
   * 刷新回灌：无活跃会话时取最近一个交互会话，从只读 API 重建时间轴/转写/委派。
   * 连接新会话即清空转实时；取数失败静默（保持空白初始态）。
   * discardCurrent：视图里留着的不是最近一个会话（调用方按会话列表判定，见 hydrate.shouldDiscardIdleView），
   * 取数前先同步清空——对话页在 layout effect 里调，浏览器绘制前就换成空白载入态，上一会话的内容一帧都不出。
   */
  hydrateFromServer(options?: { discardCurrent?: boolean }): Promise<void>;
  /**
   * 任务状态回写（管理 WS delegation.event 推送 / GET /tasks 对账）：
   * - 会话进行中：只改已存在的同 id 委派项的状态 / cancelReason / frontDetached——实时帧是事实源，
   *   不追加 delegationEvents（活动流不重复出芯片 / 返回标记）；
   * - 会话已结束（交互 WS 已断）：按 store/delegationSync 的规则落定——进终态换终态帧、补一条进全历史
   *   （活动流「后台已返回」标记，记进 settledAfterEnd：结论没口播）。
   */
  applyTaskStatus(event: TaskStatusUpdate): void;
  /** 停止接口回 200 后乐观置「正在停止…」（仅 queued/running 项；真实状态已先到则不动）。 */
  markDelegationCancelling(delegationId: string): void;
  /** 拉一次 GET /tasks/:id，把该委派项回写成服务端真实状态（停止回 404 时用；失败静默）。 */
  syncDelegationStatus(delegationId: string): Promise<void>;
  /**
   * 对账（推送的兜底，不轮询）：仍在 queued/running/cancelling 的委派项按 GET /tasks 回写真实状态——
   * 会话结束时、管理 WS（重）连上时、刷新回灌落定后各一次，断线 / 回灌取数期间漏掉的 delegation.event 由此补齐；失败静默。
   */
  reconcileDelegationStatus(): Promise<void>;
  /**
   * 跟随别的窗口持有的会话（本窗口 idle 时才生效）：按 store/liveFollow.resyncPlan——没在跟 / 换了会话 / 落后太多 →
   * 重放台账快照（down 帧按 ordinal 过同一个 reducer）；落后一页内 → GET /wire/events?sinceOrdinal 增量补帧；没落后 → 不动。
   * 快照取数期间到的推送帧先缓冲，落地后按 seq 排空。失败静默（followed.synced=false，下次 resync 重做）。
   */
  followLive(live: InteractionLiveState): Promise<void>;
  /** 停止跟随（视图留着，不清）。 */
  unfollow(): void;
  /**
   * 管理 WS 推送的 interaction.frame：跟随中且 seq 比本地新才应用（同一个 reducer）；快照取数中先缓冲。
   * 只推进游标、视图没变的帧不 set（订阅方零重渲染）。
   */
  applyObservedFrame(data: InteractionFrameMessage): void;
  /** 跟随游标快照（followed + 本地已应用到的 seq；没在跟随 = null）。非响应式，组件别拿它当 selector。 */
  followCursor(): FollowedLive | null;
  /**
   * 按服务端宣告的会话归属同步跟随态（挂载 / 可见 / 重连拉到的值，或 interaction.state 推送）：
   * 有会话在别的窗口进行 → followLive；没有了而本窗口还在跟 → 结束跟随——onEnd='hydrate'（缺省）最后回灌一次终态视图
   * （对话页出「上一会话（已结束）」），'keep' 只清跟随态、视图留着（桌宠：气泡按原节奏收起）。
   */
  syncLive(live: InteractionLiveState, options?: { onEnd?: 'hydrate' | 'keep' }): Promise<void>;
  /** GET /interaction/live 再 syncLive（服务端权威；失败按没有会话处理）。 */
  resyncLive(options?: { onEnd?: 'hydrate' | 'keep' }): Promise<void>;
}

// ─── 非响应式句柄（模块闭包，不进 state） ─────────────────────

let ws: WebSocket | null = null;
/** 上行麦克风管线（可热切换设备；间隙补零维持音频时钟）。 */
let uplink: MicUplink | null = null;
let player: PcmPlayer | null = null;
/** 软件回声消除控制器（会话级；active 由偏好 + 外放回声风险实时决定，见 reevaluateEchoCancel）。 */
let echo: EchoController | null = null;
/** 已套到播放上的输出设备（'' = 系统默认；避免每次枚举都重设）。 */
let appliedSinkId = '';
/** devicechange 监听只装一次。 */
let deviceChangeInstalled = false;
/** 设备变化后的换设备串行进行：进行中又来一次，就在结束后再对一遍。 */
let micPlanRunning = false;
let micPlanAgain = false;
/** 采集回调 8Hz 读静音位——refs 避免每帧走 store getter 的语义歧义。 */
let mutedFlag = false;
let inputPaused = false;
let seq = 0;
let levelTimer: number | undefined;
/** 本地视频源在采集（refs：黑帧维持每拍读，避免走 store getter）。 */
let videoLiveFlag = false;
/** 回灌并发令牌（连接抢先/重复触发时丢弃过期回灌结果）。 */
let hydrateToken = 0;
/**
 * 帧 reducer 的跨帧上下文（打断闸门 / 转写 id 计数 / 五轨工具事件缓冲 / 委派状态迁移表；store/serverFrame.ts）：
 * connect 与跟随快照时复位；回灌后转写 id 抬到已有条目之上。
 */
let frameCtx: FrameReduceContext = initialFrameContext();
/** 跟随快照取数期间到达的推送帧（落地后按 seq 排空；有界）。 */
let pendingObserved: InteractionFrameMessage[] = [];
/** 正在重放快照的台账会话号（归属推送与 onopen 的 GET 几乎同时到：同一会话只重放一次）。 */
let snapshotInFlight: string | null = null;
/**
 * 跟随游标：本地已应用到的帧序号（store.followed 非空时有意义）。每帧都变，不进响应式状态——
 * 放进 followed 会让每一帧（哪怕视图没变）都换一个新对象、订阅方整页重渲染（桌宠会话时主面板卡顿）。
 */
let followSeq = 0;
/** 预览流（非响应式句柄；预览组件经 getVideoStream() 读）：单路 = 原流，屏幕+摄像头 = 合成画布的流。 */
let videoStream: MediaStream | null = null;
/** 正在采集的原始流：main 铺满画面（摄像头或屏幕），pip = 屏幕+摄像头时右侧栏里的摄像头（停采集时逐一 stop）。 */
let mainStream: MediaStream | null = null;
let pipStream: MediaStream | null = null;
/** 离屏 <video>：合成 / 抓帧的绘制源（不依赖任何页面组件挂载——路由切换不断视频）。 */
let mainVideoEl: HTMLVideoElement | null = null;
let pipVideoEl: HTMLVideoElement | null = null;
/** 抓帧画布（单路缩到长边 1280；屏幕+摄像头合成两路）。 */
let composer: FrameComposer | null = null;
/** 抓帧锁相：跟着上行音频块走，帧抓在 unit 切点前（connect 复位；unit.tick 校正）。 */
const frameClock = new UnitFrameClock();
/** 正在进行的拍照（倒计时 / 抓拍中）：新请求或会话结束时中止它的倒计时。 */
let photoAbort: AbortController | null = null;
/** 正在抓拍（倒计时之后：换档 + 编码）的那一张：下一张等它结束再拍。 */
let photoCapturing: Promise<void> = Promise.resolve();
/** 重连启用视频期间保留本地采集（teardown 默认连视频一起停，与麦克风对称）。 */
let preserveVideoOnTeardown = false;
/**
 * 本通电话锁定的帧尺寸（第一帧发出时定下，connect 时清空）：之后的帧等比缩进它、补黑边，黑帧也用它。
 * MiniCPM-o 5.5 服务端要求同一会话帧尺寸不变——拍照换档 / 换摄像头 / 换屏幕都会改画面尺寸（见 utils/videoCompositor「尺寸锁」）。
 */
let frameGeometry: { width: number; height: number } | null = null;
/** 上一次 connect 的选项（reconnect 开新会话时沿用调用方没带的项，见 reconnectOptions）。 */
let lastConnectOptions: ConnectOptions | undefined;

/** cua.event 订阅者（桌宠「只操作电脑」o5 路线：委派的规划 / 逐步执行进度随本窗口持有的交互 WS 下发；不进 store 视图）。 */
const cuaEventListeners = new Set<(event: CuaEvent) => void>();

/** 订阅本窗口交互会话下行的 cua.event（返回退订函数）。 */
export function subscribeCuaEvents(listener: (event: CuaEvent) => void): () => void {
  cuaEventListeners.add(listener);
  return () => {
    cuaEventListeners.delete(listener);
  };
}

/** 当前本地视频流（预览 <video> 绑定用；配合 state.videoStreamNonce 变化时重绑）。 */
export function getVideoStream(): MediaStream | null {
  return videoStream;
}

/** 当前播放电平 0..1（直接读播放器，不走 React / store——桌宠舞台逐帧口型用；没有会话 = 0）。 */
export function getPlaybackLevel(): number {
  return player?.outputLevel() ?? 0;
}

/** 非 React 代码取当前语言的「音频设备」提示文案。 */
function audioWords() {
  return getMessages(useLocaleStore.getState().locale).audio.toast;
}

/** 非 React 代码取当前语言的视频来源提示（屏幕+摄像头退化 / 摄像头打不开）。 */
function videoWords() {
  return getMessages(useLocaleStore.getState().locale).chat.videoToast;
}

/**
 * 摄像头打不开的一句短原因（嵌进「打不开摄像头：<原因>；先只共享屏幕」）：按机器码取，
 * 不再把英文 DOMException 原文甩给用户；完整的「下一步怎么办」在 CameraTroubleNotice。
 */
function cameraTroubleReason(code: CameraOpenErrorCode): string {
  return getMessages(useLocaleStore.getState().locale).chat.cameraTrouble.reason[cameraTroubleKeyOf(code)];
}

/** 非 React 代码取当前语言的「记忆延续」toast 文案。 */
function rotationWords() {
  return getMessages(useLocaleStore.getState().locale).rotation.toast;
}

/** 非 React 代码取当前语言的照片文案（拍好提示）。 */
function photoWords() {
  return getMessages(useLocaleStore.getState().locale).photos;
}

/** handleServerMessage 的参数名 message 遮住了 antd 的 message：切换 toast 经这两个薄包装调。 */
function toastSuccess(content: string): void {
  void message.success(content);
}
function toastError(content: string): void {
  void message.error(content);
}

/** 音色核对 toast 的停留秒数。 */
const SESSION_VOICE_TOAST_SECONDS = 8;
/** 已弹过的音色核对提示（`<会话>:<结果>`）：同一场会话同一种结果只弹一次。 */
const sessionVoiceAlertsSeen = new Set<string>();

/** 模型服务没用选的音色（replaced）/ 没确认（unreported）：持有窗口 toast 一次（对话页另有可关的提示，跟随窗口也看得到）。 */
function toastSessionVoice(voice: SessionVoiceState | undefined): void {
  const text = sessionVoiceNoticeText(voice, queryClient.getQueryData<VoiceInfo[]>(VOICES_QUERY_KEY), getMessages(useLocaleStore.getState().locale).voices);
  if (text !== undefined) void message.warning(text, SESSION_VOICE_TOAST_SECONDS);
}

/** 选择 → 持久化（id + 名字）。 */
function persistAudioChoice(state: Pick<InteractionSessionState, 'micDeviceId' | 'micDeviceLabel' | 'speakerDeviceId' | 'speakerDeviceLabel'>): void {
  saveAudioDevicePrefs({
    ...(state.micDeviceId !== undefined ? { input: { deviceId: state.micDeviceId, label: state.micDeviceLabel ?? '' } } : {}),
    ...(state.speakerDeviceId !== undefined ? { output: { deviceId: state.speakerDeviceId, label: state.speakerDeviceLabel ?? '' } } : {}),
  });
}

function prefOf(deviceId: string | undefined, label: string | undefined): AudioDevicePref | undefined {
  return deviceId !== undefined ? { deviceId, label: label ?? '' } : undefined;
}

const initialAudioPrefs = loadAudioDevicePrefs();

/** Sample the existing input analyser for the pet. Never include output audio or open another stream. */
export function readSessionMicLevel(): number {
  return mutedFlag || inputPaused ? 0 : uplink?.readLevel() ?? 0;
}

export function sendCuaAnswer(questionId: string, reply: CuaAnswerMessage['reply']): boolean {
  return !inputPaused && send({ type: 'cua.answer', questionId, reply });
}

function send(message: InteractionClientMessage): boolean {
  if (inputPaused && ['audio.chunk', 'video.frame', 'image.input', 'text.input'].includes(message.type)) return false;
  if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(message));
  return true;
}

/** 会话激活期间的刷新拦截（beforeunload：刷新将结束当前会话）。 */
function beforeUnloadGuard(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // 现代浏览器展示自家文案，returnValue 仅作触发开关
  event.returnValue = '刷新将结束当前会话';
}

/**
 * 会话视图清空（connect 换新会话 / 回灌前丢弃不是最近会话的旧视图共用）。
 * 会话身份（session / hydrated）一并清：对话页标题、语音段回放、画布、会话舱都按它取数，只清内容不清身份，
 * 下一个会话的身份到达前就会先露一下上一会话（connect 曾漏清 session：连接中闪出上一会话的语音段气泡）。
 */
function emptyView() {
  return {
    ...emptyFrameView(),
    hydrated: null,
    settledAfterEnd: {},
    rotation: null,
    followed: null,
  } satisfies Partial<InteractionSessionState>;
}

/** GET /api/v1/interaction/live（失败 / 404 / 旧服务端 = 没有会话）。 */
async function fetchInteractionLive(): Promise<InteractionLiveState> {
  try {
    return parseLiveState(await apiGet<unknown>('/interaction/live'));
  } catch {
    return { active: false };
  }
}

/** settledAfterEnd 追加若干委派（没有新增就原引用返回，不触发重渲染）。 */
function withSettled(record: Record<string, true>, ids: readonly string[]): Record<string, true> {
  if (ids.length === 0) return record;
  const next = { ...record };
  for (const id of ids) next[id] = true;
  return next;
}

export const useInteractionSessionStore = create<InteractionSessionState>()((set, get) => {
  /** 旁路效果（思考流 store / 查询失效）：持有者与跟随者同一套。 */
  const runFrameEffects = (effects: FrameEffects): void => {
    if (effects.think !== undefined) useThinkStream.getState().apply(effects.think);
    if (effects.thinkInterrupt === true) useThinkStream.getState().interrupt(); // 被打断回合的思考也丢（残留帧到下一个 begin 为止）
    // 任务列表 / 会话列表实时：委派状态变了、会话建立 / 起标题 / 结束 → 让缓存失效（侧栏角标 / 任务页无需等轮询）
    if (effects.invalidateTasks === true) void queryClient.invalidateQueries({ queryKey: ['tasks'] });
    if (effects.invalidateSessions === true) void queryClient.invalidateQueries({ queryKey: ['sessions'] });
  };

  /** 一帧白名单消息过 reducer：更新跨帧上下文、执行旁路效果，返回要合并进 store 的补丁（调用方自己 set，便于合并别的字段）。 */
  const reduceFrame = (message: InteractionObserverFrame, input: FrameReduceInput): Partial<SessionFrameView> | null => {
    const result = reduceServerFrame(get(), message, frameCtx, input);
    frameCtx = result.ctx;
    runFrameEffects(result.effects);
    return result.view;
  };

  /** 持有者的 unit.tick 附加轨：视频源 = 本地采集态；rmsDb = VU 电平换算（静音时上行是全零帧 → -120 与 wire 口径一致）。 */
  const holderUnitExtras = (): Pick<WorkspaceUnit, 'videoSource' | 'rmsDb'> => {
    const source = get().videoSource;
    return {
      ...(videoLiveFlag && source !== null ? { videoSource: source } : {}),
      rmsDb: mutedFlag ? -120 : micLevelToRmsDb(uplink?.readLevel() ?? 0),
    };
  };

  /** 持有者（本窗口的交互 WS）收到的下行帧。 */
  const handleServerMessage = (message: InteractionServerMessage): void => {
    switch (message.type) {
      case 'audio.out': {
        // 打断后被打断回合（turn ≤ droppedTurn）的残留音频丢弃，不入播放队列；新回合照常
        const verdict = gateAudio(frameCtx.gate, message.turn);
        frameCtx = { ...frameCtx, gate: verdict.gate };
        if (verdict.play) player?.enqueue(base64ToInt16(message.pcm), message.sampleRate ?? PLAYBACK_DEFAULT_SAMPLE_RATE, message.turn);
        return;
      }
      case 'client.location.request': {
        // 只回一次：WKWebView（桌面壳）里 geolocation 可能永不回调，兜底定时器到点按超时回报（走既有降级话术）
        let responded = false;
        const respond = (payload: Omit<Extract<InteractionClientMessage, { type: 'client.location.result' }>, 'type' | 'requestId'>) => {
          if (responded) return;
          responded = true;
          window.clearTimeout(guard);
          send({ type: 'client.location.result', requestId: message.requestId, ...payload });
        };
        const guard = window.setTimeout(
          () => respond({ status: 'timeout', message: geolocationTimeoutMessage() }),
          geolocationGuardMs(message.timeoutMs),
        );
        if (navigator.geolocation === undefined) {
          respond({ status: 'unavailable', message: '当前浏览器不支持定位。' });
          return;
        }
        navigator.geolocation.getCurrentPosition(
          (position) =>
            respond({
              status: 'granted',
              latitude: position.coords.latitude,
              longitude: position.coords.longitude,
              accuracyMeters: position.coords.accuracy,
            }),
          (error) =>
            respond({
              status: error.code === error.PERMISSION_DENIED ? 'denied' : error.code === error.TIMEOUT ? 'timeout' : 'unavailable',
              message: error.message,
            }),
          { enableHighAccuracy: false, timeout: message.timeoutMs, maximumAge: 60_000 },
        );
        return;
      }
      case 'client.open_url.request': {
        // 前台 open_url：桌面版交系统默认浏览器（/app/open-external），浏览器端开新标签页（被弹窗拦截器挡住就如实回 denied）。
        // 只回一次；协议已在服务端限成 http/https。
        const target = message.url;
        const reply = (
          payload: Omit<Extract<InteractionClientMessage, { type: 'client.open_url.result' }>, 'type' | 'requestId'>,
        ) => send({ type: 'client.open_url.result', requestId: message.requestId, url: target, ...payload });
        if (isDesktop()) {
          openExternal(target)
            .then(() => reply({ status: 'opened' }))
            .catch((error: unknown) => reply({ status: 'unavailable', message: String(error).slice(0, 200) }));
          return;
        }
        try {
          // 桌面桥没装时才走这条；非用户手势下可能被拦截（返回 null）
          const handle = window.open(target, '_blank', 'noopener');
          reply(handle === null ? { status: 'denied', message: '浏览器拦截了新标签页，请手动点开链接。' } : { status: 'opened' });
        } catch (error) {
          reply({ status: 'unavailable', message: String(error).slice(0, 200) });
        }
        return;
      }
      case 'client.photo.request':
        // 前台 take_photo：倒计时 → 从摄像头原始画面抓高清一帧 → 回 client.photo.result（只回一次，见 takePhotoForRequest）
        void takePhotoForRequest(message);
        return;
      case 'photo.taken':
        // 服务端存好了：刷新照片查询（对话流内联 / 成果页同一前缀），提示一句去哪儿找
        void queryClient.invalidateQueries({ queryKey: PHOTOS_QUERY_KEY });
        toastSuccess(photoWords().takenToast);
        return;
      case 'audio.inject.state':
        // 手动注入回执（排队 / 播放进度 / 播完 / 停止 / 失败）：转交音频合集 store（单向依赖，不回引 UI）
        useAudioCollectionStore.getState().applyInjectState(message);
        return;
      case 'prompt.request':
        usePrompts.getState().enqueue(message.prompt);
        return;
      case 'cua.event':
        // 桌宠「只操作电脑」进度：只转给订阅者（桌宠页），不进转写 / 时间轴
        for (const listener of cuaEventListeners) listener(message);
        return;
      case 'prompt.closed':
        usePrompts.getState().remove(message.promptId);
        return;
      case 'session.rotation': {
        // 会话切换与记忆延续：整帧替换为最新态（阶段变化必发；idle 期间占用率变化也发，供用量条）。
        // switched = 新连接已就绪、记忆带过去了，toast 一句；failed = 新连接没起来（记忆保留待重连），如实报错不装成功
        const view = rotationViewOf(message);
        set({ rotation: view });
        const toast = rotationToastKind(view);
        // 中途启用视频（trigger=media）：说「切换到视频会话」；失败不说「请重新连接」——连接本身可能还好好的（请求被拒）
        const media = rotationIsMediaSwitch(view);
        if (toast === 'switched') toastSuccess(media ? rotationWords().mediaSwitched(view.generation) : rotationWords().switched(view.generation));
        else if (toast === 'failed') toastError(media ? rotationWords().mediaFailed(view.error ?? '') : rotationWords().failed(view.error ?? ''));
        break;
      }
      default:
        break;
    }
    if (!isObserverFrame(message)) return;
    // 音色核对：check 变成 replaced / unreported → 每场会话每种结果 toast 一次（store/sessionVoice）
    if (message.type === 'session.state' && takeSessionVoiceAlert(sessionVoiceAlertsSeen, message) !== undefined) toastSessionVoice(message.voice);
    // 抓帧锁相：tick 带回凑满该 unit 的上行块与余量（老服务端不带 → 时钟继续按外推 / 计数走）
    if (message.type === 'unit.tick') frameClock.onTick(message.audioSeq, message.pendingSamples);
    // 打断（用户点打断 / 模型被插话让位）：先清播放队列（毫秒级），是否还在出声决定要不要给早已说完的回合标「已打断」
    const wasPlaying = message.type === 'session.state' && message.interrupted === true ? (player?.clear() ?? false) : false;
    const patch = reduceFrame(message, { now: Date.now(), unitExtras: holderUnitExtras(), wasPlaying });
    if (message.type === 'session.state') setInputPaused(message.switching === true || !message.active, message.audioInputPaused);
    if (patch !== null) set(patch);
  };

  /**
   * 跟随者：推送帧（或增量补帧）过同一个 reducer，推进本地游标（闭包，非响应式）；core 会话号变了才换 followed。
   * 视图没变（reducer 回 null、会话号也没变）就不 set——订阅方零重渲染，与持有者 `if (patch !== null) set(patch)` 同口径。
   */
  const applyFollowedFrame = (data: InteractionFrameMessage, followed: FollowedSession): void => {
    followSeq = data.seq;
    const patch = reduceFrame(data.frame, { now: Date.now() });
    const sessionChanged = data.sessionId !== undefined && data.sessionId !== followed.sessionId;
    if (patch === null && !sessionChanged) return;
    set({ ...(patch ?? {}), ...(sessionChanged ? { followed: { ...followed, sessionId: data.sessionId } } : {}) });
  };

  /** 跟随游标（followed + 闭包 seq；没在跟随 = null）。 */
  const currentFollowCursor = (): FollowedLive | null => {
    const followed = get().followed;
    return followed === null ? null : { ...followed, seq: followSeq };
  };

  /**
   * 跟随快照：台账 down 帧按 ordinal 重放过 reducer（与持有者同一套规则 → 同一份视图）。
   * 窗口太长时只取最近 FOLLOW_REPLAY_ORDINALS 行，更早的用最后一条 session.state 当身份种子（去掉 interrupted）。
   */
  const replayFollowSnapshot = async (live: InteractionLiveState & { wireSessionId: string }, token: number): Promise<void> => {
    const since = replayWindowStart(live.seq);
    const [seedRows, rows] = await Promise.all([
      since > 0 ? fetchWireEvents({ sessionId: live.wireSessionId, eventType: 'session.state', limit: HYDRATE_FETCH_LIMIT }) : Promise.resolve([] as WireEventRecord[]),
      fetchWireEventsPaged({ sessionId: live.wireSessionId, direction: 'down', ...(since > 0 ? { sinceOrdinal: since } : {}) }, FOLLOW_REPLAY_MAX_PAGES),
    ]);
    // 期间有新连接 / 新回灌 / 新跟随发起：本次结果作废
    if (token !== hydrateToken || ws !== null || get().status !== 'idle') return;
    let view: SessionFrameView = emptyFrameView();
    let ctx = initialFrameContext();
    const thinkRows: WireEventRecord[] = [];
    const replay: Array<{ frame: InteractionObserverFrame; createdAt: number }> = [];
    const seed = seedRows.filter((row) => row.ordinal <= since).at(-1);
    const seedFrame = seed !== undefined ? frameFromWireRecord(seed) : undefined;
    if (seed !== undefined && seedFrame !== undefined && seedFrame.type === 'session.state') {
      replay.push({ frame: { ...seedFrame, interrupted: false }, createdAt: seed.createdAt });
    }
    for (const row of rows) {
      if (row.eventType === 'transcript.think') thinkRows.push(row);
      const frame = frameFromWireRecord(row);
      if (frame !== undefined) replay.push({ frame, createdAt: row.createdAt });
    }
    for (const item of replay) {
      const result = reduceServerFrame(view, item.frame, ctx, { now: item.createdAt });
      ctx = result.ctx;
      if (result.view !== null) view = { ...view, ...result.view };
    }
    frameCtx = ctx;
    // 思考流按台账行重建（带落账时刻；实时帧用 apply 是到达时刻，重放不能用）
    useThinkStream.getState().replace(rebuildThinks(thinkRows));
    const followed: FollowedSession = {
      wireSessionId: live.wireSessionId,
      ...(view.session?.sessionId !== undefined ? { sessionId: view.session.sessionId } : live.sessionId !== undefined ? { sessionId: live.sessionId } : {}),
      synced: true,
    };
    followSeq = maxOrdinal(rows, since);
    set({ ...view, hydrated: null, settledAfterEnd: {}, followed, awaitingHydrate: false });
    // 排空取数期间到的推送帧（只吃比快照新的）
    const pending = pendingObserved;
    pendingObserved = [];
    for (const data of pending) {
      const current = get().followed;
      if (current === null || current.wireSessionId !== data.wireSessionId || !shouldApply(data.seq, followSeq)) continue;
      applyFollowedFrame(data, current);
    }
  };

  /** 增量补帧：GET /wire/events?sinceOrdinal=本地 seq（一页内），逐行按 ordinal 当推送帧应用。 */
  const catchUpFollow = async (cursor: FollowedLive): Promise<void> => {
    const rows = await fetchWireEvents({ sessionId: cursor.wireSessionId, direction: 'down', sinceOrdinal: cursor.seq, limit: HYDRATE_FETCH_LIMIT });
    for (const row of rows) {
      const current = get().followed;
      if (current === null || current.wireSessionId !== cursor.wireSessionId || !current.synced) return;
      if (!shouldApply(row.ordinal, followSeq)) continue;
      const frame = frameFromWireRecord(row);
      if (frame === undefined) {
        followSeq = row.ordinal; // 非白名单行（媒体秒桶等）：只推进游标（不 set，不触发渲染）
        continue;
      }
      applyFollowedFrame({ wireSessionId: cursor.wireSessionId, seq: row.ordinal, frame }, current);
    }
  };

  // ─── 视频采集（自 VideoInputCard 提升；工作台与 Dock 共用） ──

  /** 摄像头这一路（拍照用）：单摄像头 = main；屏幕+摄像头 = 右侧栏那一路（不是合成画面）；只共享屏幕 / 没开 = undefined。 */
  const cameraCapture = (): { track: MediaStreamTrack; video: HTMLVideoElement } | undefined => {
    const source = get().videoSource;
    const stream = source === 'camera' ? mainStream : source === 'screen_camera' ? pipStream : null;
    const video = source === 'camera' ? mainVideoEl : source === 'screen_camera' ? pipVideoEl : null;
    const track = stream?.getVideoTracks()[0];
    return track !== undefined && video !== null ? { track, video } : undefined;
  };

  /**
   * 前台 take_photo（client.photo.request）：同一时刻只拍一张（新请求打断上一张的倒计时）。
   * 结果只回给发请求的那条连接；message 只放机器码（paused / not_ready / encode_failed / too_large / countdown_aborted / camera_closed），
   * 给模型的话由服务端按状态组织。
   */
  const takePhotoForRequest = async (request: ClientPhotoRequestMessage): Promise<void> => {
    const socket = ws;
    let replied = false;
    const reply = (payload: Omit<ClientPhotoResultMessage, 'type' | 'requestId'>): void => {
      if (replied || ws !== socket) return;
      replied = true;
      send({ type: 'client.photo.result', requestId: request.requestId, ...payload });
    };
    if (cameraCapture() === undefined) {
      reply({ status: 'camera_off' });
      return;
    }
    photoAbort?.abort();
    const controller = new AbortController();
    photoAbort = controller;
    try {
      try {
        await runPhotoCountdown(request.delaySeconds, controller.signal);
      } catch {
        reply({ status: 'cancelled', message: 'countdown_aborted' });
        return;
      }
      // 抓拍串行：上一张已过倒计时、正在换档 / 编码时，等它拍完再拍这张（两次 applyConstraints 交错会互相复原掉）
      const previous = photoCapturing;
      let release!: () => void;
      photoCapturing = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await previous;
        // 倒计时期间摄像头可能被关掉 / 换成只共享屏幕：拍之前再认一次
        const camera = cameraCapture();
        if (camera === undefined) {
          reply({ status: 'camera_off', message: 'camera_closed' });
          return;
        }
        const photo = await capturePhoto(camera.track, camera.video, {
          maxBytes: PHOTO_UPLOAD_MAX_BYTES,
          onShutter: () => usePhotoShutter.getState().flash(),
        });
        reply({ status: 'taken', jpeg: photo.data, mimeType: 'image/jpeg', width: photo.width, height: photo.height });
      } finally {
        release();
      }
    } catch (error) {
      reply({ status: 'unavailable', message: error instanceof PhotoCaptureError ? error.code : 'encode_failed' });
    } finally {
      if (photoAbort === controller) photoAbort = null;
    }
  };

  const syncVideoTrackState = (): void => {
    for (const stream of new Set([mainStream, pipStream, videoStream])) {
      for (const track of stream?.getTracks() ?? []) track.enabled = !inputPaused;
    }
  };

  const setInputPaused = (paused: boolean, audioPaused = false): void => {
    uplink?.setPaused(paused || audioPaused);
    if (inputPaused === paused) return;
    inputPaused = paused;
    syncVideoTrackState();
    if (paused) set({ micLevel: 0 });
    else frameClock.reset();
  };

  /** 离屏 <video> 绑流并起播（复用同一个元素）。 */
  const bindOffscreenVideo = (existing: HTMLVideoElement | null, stream: MediaStream): HTMLVideoElement => {
    const el = existing ?? document.createElement('video');
    el.muted = true;
    el.playsInline = true;
    el.srcObject = stream;
    void el.play().catch(() => undefined);
    return el;
  };

  /** 停采集（不动 state——由 attach/detach 统一收口）；keep 里的流不停（屏幕+摄像头退化成单路时留着剩下那一路）。 */
  const stopVideoCapture = (keep: ReadonlyArray<MediaStream | undefined> = []): void => {
    composer?.stop();
    composer = null;
    for (const stream of [mainStream, pipStream]) {
      if (stream === null || keep.includes(stream)) continue;
      for (const track of stream.getTracks()) track.stop();
    }
    mainStream = null;
    pipStream = null;
    videoStream = null;
    if (mainVideoEl !== null) mainVideoEl.srcObject = null;
    if (pipVideoEl !== null) pipVideoEl.srcObject = null;
  };

  /**
   * 附着视频源：main 铺满画面，pip（可选）= 右侧栏里的摄像头。抓帧不起定时器——跟着上行音频块走（sendUnitAlignedFrame），
   * 未连接时不发；来源一变就在下一块之前补一帧。
   */
  const attachVideoSources = (sources: { main: MediaStream; pip?: MediaStream }, source: VideoSource): void => {
    stopVideoCapture([sources.main, sources.pip]);
    mainStream = sources.main;
    pipStream = sources.pip ?? null;
    mainVideoEl = bindOffscreenVideo(mainVideoEl, sources.main);
    if (sources.pip !== undefined) pipVideoEl = bindOffscreenVideo(pipVideoEl, sources.pip);
    const next = new FrameComposer(mainVideoEl, sources.pip !== undefined ? (pipVideoEl ?? undefined) : undefined);
    composer = next;
    // 屏幕+摄像头的预览 = 合成画布的流（浏览器不支持 captureStream 时退回屏幕原流，抓帧照样合成）
    videoStream = sources.pip !== undefined ? (next.startPreview() ?? sources.main) : sources.main;
    videoLiveFlag = true;
    frameClock.requestFrame();
    syncVideoTrackState();
    set((state) => ({ videoSource: source, videoStreamNonce: state.videoStreamNonce + 1 }));
  };

  const detachVideoStream = (): void => {
    stopVideoCapture();
    videoLiveFlag = false;
    frameClock.requestFrame(); // video 模式会话：下一块就换上黑帧，模型不再看到关掉之前的最后一帧
    set((state) => ({ videoSource: null, videoStreamNonce: state.videoStreamNonce + 1 }));
  };

  /**
   * 每个 unit 一帧（上行音频块发出之前调）：frameClock 判定这一块会凑满下一个 unit 时，先把画面发出去——
   * 帧在切点时只旧一次合成+编码的耗时。本地没有画面而会话是 video 模式时，同一节奏发黑帧占住视频槽。
   */
  const sendUnitAlignedFrame = (chunkSeq: number, samples: number): void => {
    if (inputPaused) return;
    // 桌宠「指令操作」O5 路线（surface=cua）：屏幕画面由 core 的 cua 视频帧泵经 cua-helper 截屏供给（每秒一帧、随 unit 附给 O5）。
    // 本页没有本地视频源，若照常走「video 模式发黑帧占位」，黑帧会赶在每个 unit 切点前发出、把 core 刚截到的真画面顶掉，
    // 模型看到的就全是黑屏——所以 cua surface 浏览器侧一帧视频都不发（session.state 到之前先按 connect 选项判）。
    if (get().session?.surface === 'cua' || lastConnectOptions?.surface === 'cua') return;
    if (!frameClock.beforeChunk(chunkSeq, samples)) return;
    const state = get();
    if (state.status !== 'connected') return;
    const source = state.videoSource;
    if (videoLiveFlag && composer !== null && source !== null) {
      const frame = composer.grab(frameGeometry ?? undefined);
      if (frame === undefined) return; // 画面还没出帧：保持到期，下一块再试
      frameGeometry ??= frame.size;
      send({ type: 'video.frame', jpeg: frame.jpeg, source });
      frameClock.markCaptured();
      return;
    }
    if (!shouldHoldVideoSlot(state.status, state.session?.mediaMode, videoLiveFlag)) return;
    const jpeg = getBlackFrameJpeg(frameGeometry ?? undefined);
    if (jpeg === undefined) return;
    frameGeometry ??= { ...DEFAULT_BLACK_FRAME_SIZE };
    send({ type: 'video.frame', jpeg, source: 'camera' });
    frameClock.markCaptured();
  };

  /** 授权后才能拿到设备 label：刷新摄像头枚举并记下当前设备。 */
  const refreshCameraDevices = async (id: string | undefined): Promise<void> => {
    const all = await navigator.mediaDevices.enumerateDevices();
    set({ cameraDevices: all.filter((device) => device.kind === 'videoinput'), cameraDeviceId: id });
  };

  /** 弹屏幕选择（null = 不支持 / 用户取消 / 平台拒绝；取消属正常路径不报错，已开的画面保持不动）。 */
  const pickScreen = async (): Promise<MediaStream | null> => {
    // 桌面壳 WebView 没有应用内屏幕共享（macOS 15 以下 WKWebView / Linux WebKitGTK）或被系统秒拒（WebView2）→ 按系统指路「在浏览器中打开」
    if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
      void message.warning(screenShareUnsupportedHint(), 8);
      return null;
    }
    const startedAt = Date.now();
    try {
      return await navigator.mediaDevices.getDisplayMedia({ video: true });
    } catch (cause) {
      if (looksLikePlatformRefusal(cause, Date.now() - startedAt)) void message.warning(screenShareUnsupportedHint(), 8);
      return null;
    }
  };

  /** 屏幕+摄像头里的摄像头只占画面宽度的 1/4：要 640×480 就够，省采集与缩放。 */
  const pipCameraConstraints = (id: string | undefined): MediaTrackConstraints => ({
    ...(id !== undefined ? { deviceId: { exact: id } } : {}),
    width: { ideal: 640 },
    height: { ideal: 480 },
  });

  /** 屏幕共享被浏览器原生 UI 停掉：屏幕+摄像头退化成只剩摄像头，单路就关画面（仍是当前流才动手）。 */
  const watchScreenEnd = (screen: MediaStream): void => {
    const track = screen.getVideoTracks()[0];
    if (track === undefined) return;
    track.onended = () => {
      if (mainStream !== screen) return;
      const camera = pipStream;
      if (camera === null) {
        detachVideoStream();
        return;
      }
      attachVideoSources({ main: camera }, 'camera');
      void message.info(videoWords().screenEndedCameraOnly, 5);
    };
  };

  /** 摄像头被拔掉 / 被系统收回：屏幕+摄像头退化成只剩屏幕，单路就关画面（仍是当前流才动手）。 */
  const watchCameraEnd = (camera: MediaStream): void => {
    const track = camera.getVideoTracks()[0];
    if (track === undefined) return;
    track.onended = () => {
      if (pipStream === camera && mainStream !== null) {
        attachVideoSources({ main: mainStream }, 'screen');
        void message.warning(videoWords().cameraEndedScreenOnly, 5);
      } else if (mainStream === camera) {
        detachVideoStream();
      } else {
        return;
      }
      send({ type: 'control', action: 'camera.off' });
    };
  };

  /**
   * 摄像头打不开：归类成机器码存进 state（界面据此常驻指路，权限被拒时给「打开摄像头权限设置」按钮）。
   * seq 单调递增——同一种失败连着来也要重新提示，否则用户点一次按钮却什么都不发生。
   */
  const noteCameraTrouble = (cause: unknown): CameraOpenErrorCode => {
    const code = cameraErrorOf(cause);
    set((state) => ({ cameraTrouble: { code, seq: (state.cameraTrouble?.seq ?? 0) + 1 } }));
    return code;
  };

  /** 摄像头开起来了：撤掉之前的指路。 */
  const clearCameraTrouble = (): void => {
    if (get().cameraTrouble !== null) set({ cameraTrouble: null });
  };

  /**
   * 麦克风打不开：归类成机器码存进 state（界面据此常驻指路，权限被拒时给「打开麦克风权限设置」按钮）。
   * seq 单调递增——同一种失败连着来也要重新提示。
   */
  const noteMicTrouble = (cause: unknown): MicOpenErrorCode => {
    const code = micErrorOf(cause);
    set((state) => ({ micTrouble: { code, seq: (state.micTrouble?.seq ?? 0) + 1 } }));
    return code;
  };

  /** 麦克风开起来了：撤掉之前的指路。 */
  const clearMicTrouble = (): void => {
    if (get().micTrouble !== null) set({ micTrouble: null });
  };

  /** 屏幕+摄像头时换摄像头设备：只换摄像头那一路（屏幕不重选、预览流不变）；新设备打不开就留在原设备。 */
  const replacePipCamera = async (deviceId: string): Promise<void> => {
    let next: MediaStream;
    try {
      next = await navigator.mediaDevices.getUserMedia({ video: pipCameraConstraints(deviceId) });
    } catch (cause) {
      noteCameraTrouble(cause);
      return;
    }
    clearCameraTrouble();
    if (get().videoSource !== 'screen_camera' || pipStream === null || pipVideoEl === null) {
      for (const track of next.getTracks()) track.stop(); // 换设备期间屏幕+摄像头已经停了
      return;
    }
    const previous = pipStream;
    pipStream = next;
    syncVideoTrackState();
    pipVideoEl.srcObject = next;
    void pipVideoEl.play().catch(() => undefined);
    watchCameraEnd(next);
    for (const track of previous.getTracks()) {
      track.onended = null;
      track.stop();
    }
    frameClock.requestFrame();
  };

  /**
   * 会话结束对账：会话断开后交互 WS 不再推 delegation.update，仍在 queued/running/cancelling 的
   * 委派项拉一次 GET /tasks 回写真实状态（之后的迁移由管理 WS delegation.event 接力）；失败静默。
   */
  const reconcileLiveDelegations = async (): Promise<void> => {
    if (!get().delegations.some((item) => isLiveDelegation(item.status))) return;
    try {
      const tasks = await fetchTasks();
      // 会话已结束：与推送同一套落定规则（终态帧 / 全历史补一条 / settledAfterEnd）；跟随中的会话还在进行，只回写状态
      if (ws === null && get().status === 'idle' && get().followed === null) {
        settleAfterEnd(tasks.map(taskStatusUpdateOf));
        return;
      }
      set((state) => {
        const delegations = reconcileDelegations(state.delegations, tasks);
        return delegations === state.delegations ? state : { delegations };
      });
    } catch {
      // 对账失败静默：管理 WS 事件 / 下次回灌仍会纠正
    }
  };

  /**
   * 会话结束后的委派落定（推送 delegation.event 与 GET /tasks 对账共用，规则见 store/delegationSync.ts）。
   * 全历史不截尾：每个委派至多补一条终态帧（有界），回灌来的全历史本来就比实时环长，截了会丢早先的芯片。
   */
  const settleAfterEnd = (updates: readonly TaskStatusUpdate[]): void => {
    const state = get();
    const synced = settleDelegations({ delegations: state.delegations, delegationEvents: state.delegationEvents }, updates);
    if (synced === undefined) return;
    set({
      delegations: synced.delegations,
      delegationEvents: synced.delegationEvents,
      settledAfterEnd: withSettled(state.settledAfterEnd, synced.settled),
    });
    // 落了终态：轨迹缓存失效，任务卡的耗时 / 分段条随之换成终态（窗口在后台时轨迹查询不轮询，不失效就停在旧值）
    if (synced.settled.length > 0) void queryClient.invalidateQueries({ queryKey: ['metrics', 'delegations'] });
  };

  // ─── 音频设备（麦克风热切换 / 输出设备；与摄像头同一套动作风格） ──

  /** 会话中实际在采集的设备写回 state（面板「当前输入」以它为准）。 */
  const noteMicActive = (current: MicUplink, chosen: boolean): void => {
    set({ micActive: current.capturing ? { label: current.label, deviceId: current.deviceId, chosen } : null });
  };

  /** 选择 → 这次要开的设备 id：列表有名字时按 id / 名字认（认不到 = 没连，回 missing）；还没授权拿不到列表时直接试选中的 id。 */
  const chosenMicTarget = (): { target: string | undefined; missing: boolean } => {
    const { micDeviceId, micDeviceLabel, micDevices } = get();
    if (micDeviceId === undefined) return { target: undefined, missing: false };
    if (!devicesAreLabelled(micDevices)) return { target: micDeviceId, missing: false };
    const resolved = resolvePreferredDevice(micDevices, prefOf(micDeviceId, micDeviceLabel));
    return { target: resolved.device?.deviceId, missing: resolved.missing };
  };

  const createUplink = (): MicUplink =>
    new MicUplink({
      // 软件回声消除夹在采集块与上行之间：active 时从麦克风里减掉 AI 播放回声（保留近端=可随时打断）；
      // 旁路 / 未建时原样透传。补零块走 emit 不经这里，不参与消除。
      open: (deviceId, handlers) =>
        createMicCapture((pcm16) => handlers.onChunk(echo !== null ? echo.processMic(pcm16) : pcm16), {
          ...(deviceId !== undefined ? { deviceId } : {}),
          raw: isBlackHoleInput(deviceId, get()),
          onEnded: handlers.onEnded,
        }),
      emit: (pcm16) => {
        if (inputPaused) return;
        // 静音≠停止：静音期间发等长全零帧，时钟不许停（换设备 / 设备拔掉的间隙由 MicUplink 补零块）
        const payload = mutedFlag ? new Int16Array(pcm16.length) : pcm16;
        // 画面锁在 unit 切点前：这一块会凑满下一个 unit 就先发帧（帧先于块上行，core 按序消费）
        sendUnitAlignedFrame(seq, payload.length);
        send({ type: 'audio.chunk', pcm16: int16ToBase64(payload), seq });
        seq += 1;
      },
      // 正在用的麦克风没了（拔掉 / 系统收回）：MicUplink 已在补零；先把「实际在用」清掉（面板显示没有输入、正发静音帧），
      // 再重新对一遍设备（回退系统默认或换回所选）
      onDeviceLost: () => {
        set({ micActive: null });
        void get().refreshAudioDevices();
      },
    });

  /** 会话开始时开麦克风：选中的设备不在 / 打不开（不是权限问题）就退回系统默认并提示；权限被拒照原样抛。 */
  const startUplink = async (next: MicUplink): Promise<void> => {
    const { target, missing } = chosenMicTarget();
    const chosenLabel = get().micDeviceLabel ?? '';
    if (target !== undefined) {
      try {
        await next.start(target);
        noteMicActive(next, true);
        set({ micFallbackLabel: null });
        return;
      } catch (cause) {
        if (!shouldFallBackToDefault(cause)) throw cause;
      }
    }
    await next.start(undefined);
    noteMicActive(next, false);
    const fellBack = get().micDeviceId !== undefined && (missing || target !== undefined);
    set({ micFallbackLabel: fellBack ? chosenLabel : null });
    if (fellBack) void message.warning(audioWords().chosenMissing(chosenLabel), 6);
  };

  /** 按计划换一路采集（指定设备打不开时退回系统默认）；结果写回 state 并提示。 */
  const applyMicPlan = async (current: MicUplink, plan: Extract<MicDeviceAction, { kind: 'switch' }>): Promise<void> => {
    const previousLabel = get().micActive?.label;
    let target = plan.target;
    let result: UplinkSwitchResult = await current.switchTo(target);
    if (!result.ok && target !== undefined && shouldFallBackToDefault(result.error)) {
      target = undefined;
      result = await current.switchTo(undefined);
    }
    if (uplink !== current) return;
    const words = audioWords();
    if (!result.ok) {
      // 系统默认也打不开（比如一个麦克风都没有了）：上行继续补零维持时钟，等下一次设备变化再试
      if (!current.capturing) void message.error(words.noMicrophone, 8);
      return;
    }
    const { micDeviceId, micDeviceLabel } = get();
    const fellBack = micDeviceId !== undefined && target === undefined;
    noteMicActive(current, target !== undefined);
    set({ micFallbackLabel: fellBack ? (micDeviceLabel ?? '') : null });
    if (fellBack) void message.warning(words.lostFallback(micDeviceLabel ?? '', result.label), 6);
    else if (plan.reason === 'restored') void message.success(words.restored(result.label));
    // 跟随系统时默认设备换了（插上耳机等）/ 丢了之后重新开上：实际设备变了才提示一句
    else if (result.label !== '' && result.label !== previousLabel) void message.info(words.switched(result.label));
  };

  /** 设备列表变了：会话里该换就换（串行；进行中又变了就结束后再对一遍）。 */
  const runMicPlan = async (previousInputs: readonly AudioDeviceOption[]): Promise<void> => {
    if (micPlanRunning) {
      micPlanAgain = true;
      return;
    }
    micPlanRunning = true;
    try {
      let previous = previousInputs;
      do {
        micPlanAgain = false;
        const current = uplink;
        if (current === null) return;
        const { micDevices, micDeviceId, micDeviceLabel } = get();
        const plan = planMicDeviceChange({
          inputs: micDevices,
          previousInputs: previous,
          chosen: prefOf(micDeviceId, micDeviceLabel),
          requested: current.requestedDeviceId,
          capturing: current.capturing,
        });
        previous = micDevices;
        if (plan.kind === 'switch') await applyMicPlan(current, plan);
      } while (micPlanAgain);
    } finally {
      micPlanRunning = false;
    }
  };

  /** 输出设备：所选设备在就套上，不在 / 没选就回系统默认（只在变化时重设）。 */
  const syncSpeakerSink = (): void => {
    const { speakerDeviceId, speakerDeviceLabel, speakerDevices } = get();
    const resolved = devicesAreLabelled(speakerDevices) ? resolvePreferredDevice(speakerDevices, prefOf(speakerDeviceId, speakerDeviceLabel)).device?.deviceId : speakerDeviceId;
    const sink = resolved ?? '';
    if (player === null || sink === appliedSinkId) return;
    appliedSinkId = sink;
    void player.setSinkId(sink);
  };

  /**
   * 重新判定软件 AEC 是否生效：偏好（sessionPrefs.echoCancel）+ 外放回声风险（系统设备查询 + 当前设备选择）→
   * resolveEchoCancelActive。连接时、设备变化（refreshAudioDevices）、偏好变化、系统设备查询更新各调一次。
   * 仅在有会话（echo 非空）时作用于控制器；系统信息拿不到（非本机 / 非 macOS）时 echoRisk=false，auto 不启用。
   */
  const reevaluateEchoCancel = (): void => {
    if (echo === null) return;
    const s = get();
    const system = queryClient.getQueryData<SystemAudioDevicesResult>(SYSTEM_AUDIO_DEVICES_QUERY_KEY);
    const summary = summarizeAudioDevices(
      {
        micDevices: s.micDevices,
        micDeviceId: s.micDeviceId,
        micDeviceLabel: s.micDeviceLabel,
        micActive: s.micActive,
        micFallbackLabel: s.micFallbackLabel,
        speakerDevices: s.speakerDevices,
        speakerDeviceId: s.speakerDeviceId,
        speakerDeviceLabel: s.speakerDeviceLabel,
        sinkSupported: s.sinkSupported,
      },
      system,
    );
    const active = resolveEchoCancelActive(useSessionPrefs.getState().echoCancel, summary.echoRisk);
    echo.setActive(active);
    if (s.echoCancelActive !== active) set({ echoCancelActive: active });
  };

  const installDeviceChangeListener = (): void => {
    if (deviceChangeInstalled) return;
    const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (media === undefined || typeof media.addEventListener !== 'function') return;
    deviceChangeInstalled = true;
    media.addEventListener('devicechange', () => {
      noteAudioDeviceChange();
      set((state) => ({ audioDeviceEpoch: state.audioDeviceEpoch + 1 }));
      void get().refreshAudioDevices();
    });
  };

  // 主面板和桌宠分属两个 WebView。另一窗口改了选择，只更新待机偏好，不抢正在采集的麦克风。
  let pendingPrefs = false;
  const syncDevicePrefs = () => {
    if (get().status !== 'idle') {
      pendingPrefs = true;
      return;
    }
    pendingPrefs = false;
    const prefs = loadAudioDevicePrefs();
    set({ micDeviceId: prefs.input?.deviceId, micDeviceLabel: prefs.input?.label,
      speakerDeviceId: prefs.output?.deviceId, speakerDeviceLabel: prefs.output?.label });
  };
  if (typeof window !== 'undefined') window.addEventListener?.('storage', event => {
    if (event.key === AUDIO_DEVICE_PREFS_KEY || event.key === null) syncDevicePrefs();
  });

  const teardown = (): void => {
    window.removeEventListener('beforeunload', beforeUnloadGuard);
    // 倒计时中的拍照随会话收口（服务端那边按会话结束回 unavailable）
    photoAbort?.abort();
    photoAbort = null;
    // 会话结束默认停掉本地视频采集（与麦克风对称；防离开工作台后摄像头无界面残留）。
    // 例外：reconnect 断开重连期间保留（带流过桥）。
    if (!preserveVideoOnTeardown && get().videoSource !== null) get().closeVideo();
    if (levelTimer !== undefined) {
      window.clearInterval(levelTimer);
      levelTimer = undefined;
    }
    uplink?.close();
    uplink = null;
    player?.close();
    player = null;
    echo?.setActive(false);
    echo = null;
    appliedSinkId = '';
    const socket = ws;
    ws = null;
    setInputPaused(false);
    if (socket !== null && socket.readyState !== WebSocket.CLOSED) socket.close();
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    useThinkStream.getState().finalize(); // 思考流兜底收口（折叠块不再显示「思考中…」）
    useAudioCollectionStore.getState().resetInjectState(); // 注入回执随会话收口，不留「正在注入」残影
    set((state) => ({
      status: 'idle',
      micLevel: 0,
      playbackLevel: 0,
      speaking: false,
      micActive: null,
      micFallbackLabel: null,
      echoCancelActive: false,
      session: state.session !== null ? { ...state.session, active: false } : state.session,
      // 会话结束兜底收口：进行中的 turn 一律落 closed（气泡打字光标停止）
      transcript: finalizeTurns(state.transcript),
      // 切换遮罩兜底收口：连接已断，不可能还在「正在延续记忆」（cutting 期间掉线也不能把遮罩留在页上）
      rotation: state.rotation !== null && state.rotation.blocking ? { ...state.rotation, blocking: false } : state.rotation,
    }));
    if (pendingPrefs) syncDevicePrefs();
    void reconcileLiveDelegations();
  };

  // 偏好改 echoCancel（开始页 / 音频面板切 auto/on/off）→ 立即重判；系统默认输入输出变了（插拔耳机等，查询刷新）→ 重判。
  useSessionPrefs.subscribe((state, prev) => {
    if (state.echoCancel !== prev.echoCancel) reevaluateEchoCancel();
  });
  queryClient.getQueryCache().subscribe((event) => {
    const key = (event as { query?: { queryKey?: unknown } } | undefined)?.query?.queryKey;
    if (Array.isArray(key) && key[0] === SYSTEM_AUDIO_DEVICES_QUERY_KEY[0] && key[1] === SYSTEM_AUDIO_DEVICES_QUERY_KEY[1]) reevaluateEchoCancel();
  });

  return {
    status: 'idle',
    error: null,
    session: null,
    units: [],
    transcript: [],
    delegations: [],
    delegationEvents: [],
    settledAfterEnd: {},
    delegationMessages: {},
    delegationCards: [],
    delegationActions: [],
    contentBlocks: [],
    interactiveCards: {},
    interrupts: [],
    rotation: null,
    followed: null,
    muted: false,
    micLevel: 0,
    playbackLevel: 0,
    speaking: false,
    videoSource: null,
    videoStreamNonce: 0,
    cameraDevices: [],
    cameraDeviceId: undefined,
    cameraTrouble: null,
    micTrouble: null,
    micDevices: [],
    micDeviceId: initialAudioPrefs.input?.deviceId,
    micDeviceLabel: initialAudioPrefs.input?.label,
    micActive: null,
    micFallbackLabel: null,
    speakerDevices: [],
    speakerDeviceId: initialAudioPrefs.output?.deviceId,
    speakerDeviceLabel: initialAudioPrefs.output?.label,
    sinkSupported: sinkSelectionSupported(),
    audioDeviceEpoch: 0,
    echoCancelActive: false,
    hydrated: null,
    awaitingHydrate: false,

    async connect(options) {
      if (ws !== null) return;
      lastConnectOptions = options;
      seq = 0;
      frameClock.reset();
      frameGeometry = null;
      mutedFlag = options.muteOnConnect;
      hydrateToken += 1; // 使进行中的回灌 / 跟随快照失效（连接优先，结果丢弃）
      frameCtx = initialFrameContext();
      pendingObserved = [];
      set({
        error: null,
        status: 'connecting',
        ...emptyView(), // 连接新会话即清空上一会话（含回灌视图、跟随态），转实时；新会话的身份等它的 session.state
        muted: options.muteOnConnect,
        awaitingHydrate: false,
      });
      useThinkStream.getState().reset();
      // 会话激活期间拦截刷新（连接中即算激活；teardown 移除）
      window.addEventListener('beforeunload', beforeUnloadGuard);

      // 开播垫量配置（设置 › 对话 › 会话接入「播放前先缓冲」；本次会话定死，改设置下次开始会话生效）：与拿麦克风并行读，
      // 建播放器前最多再等几百毫秒，读不到按缺省 500ms——绝不挡开会话（store/playbackPreroll.ts）
      const prerollRead = readPlaybackPrerollConfig();
      // 软件回声消除控制器先建好：采集块的 onChunk 包装与播放的参考抽头都指向它（active 稍后按偏好 + 风险判定）
      echo = new EchoController();
      try {
        // 先拿麦克风（授权失败就不建 WS，错误一次说清）；选了设备就用它，不在 / 打不开时退回系统默认并提示
        const capture = createUplink();
        uplink = capture;
        // 先取得设备权限，等首个 active 状态允许输入再启动音频时钟，建连期间不攒块、不补零。
        capture.setPaused(true);
        await startUplink(capture);
        clearMicTrouble();
        const prerollSec = await settlePlaybackPrerollSec(prerollRead);
        player = new PcmPlayer(
          undefined,
          () => {
            appliedSinkId = '';
            void message.warning(audioWords().speakerFailed, 6);
          },
          {
            prerollSec,
            // 播放参考 / 打断截断喂给 AEC（墙钟对齐 + 清掉未出声的排程参考）
            onReference: (pcm16, sampleRate, emitStartMs) => echo?.onReference(pcm16, sampleRate, emitStartMs),
            onReferenceClear: (atMs) => echo?.onReferenceClear(atMs),
          },
        );
        syncSpeakerSink();
        // 按当前偏好 + 外放回声风险定 AEC 是否生效（系统设备查询到数后 / 偏好改动 / 设备变化会再判）
        reevaluateEchoCancel();
        // 授权后设备才有名字：刷新一次列表（面板的下拉 / 「当前输入」）
        void get().refreshAudioDevices();

        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const socket = new WebSocket(`${protocol}://${window.location.host}${INTERACTION_WS_PATH}`);
        ws = socket;
        socket.onopen = () => {
          set({ status: 'connected' });
          // 会话级视频意图：连接时摄像头/屏幕共享已开 → video（一条连接内定死；中途启用视频走 switchToVideo，经会话切换换一代连接）
          send({
            type: 'session.start',
            options: sessionStartOptions(options, {
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              // 提示词语种：开始页偏好（localStorage）现取；跟随界面语言 = 界面语言的 Intl 标签；存的自定义语种已被删 → 同跟随
              locale: sessionPromptLocale(
                useSessionPrefs.getState().promptLanguage,
                useLocaleStore.getState().locale,
                queryClient.getQueryData<PromptLanguageInfo[]>(PROMPT_LANGUAGES_QUERY_KEY),
              ),
              utcOffsetMinutes: -new Date().getTimezoneOffset(),
            }),
          });
          // VU 电平轮询（仅连接期间；随 teardown 清除）：麦克风电平 + 播放电平 / 是否在出声（桌宠口型与「说话中」）
          levelTimer = window.setInterval(() => {
            set({ micLevel: readSessionMicLevel(), playbackLevel: player?.outputLevel() ?? 0, speaking: player?.isPlaying() ?? false });
          }, MIC_LEVEL_POLL_MS);
          // 黑帧维持（video 模式会话里本地视频源关闭时占住视频槽）与抓帧同一节奏：跟着上行音频块走，见 sendUnitAlignedFrame
        };
        socket.onmessage = (event) => {
          if (ws !== socket) return;
          try {
            // transcript.think 已进协议联合（打断线），在 handleServerMessage 里分流到思考流 store
            handleServerMessage(JSON.parse(String(event.data)) as InteractionServerMessage);
          } catch {
            // 非 JSON 帧忽略
          }
        };
        socket.onclose = () => {
          // 服务端关闭（或本地 teardown 的回声）——仅当仍是当前连接时清场
          if (ws === socket) teardown();
        };
        socket.onerror = () => {
          set({ error: '会话接入连接失败——确认 admin-server 已启动（默认端口 46300）后重试' });
        };
      } catch (cause) {
        // 会话没建起来（多为麦克风授权失败）——保留本地视频采集，重试不用重开摄像头
        preserveVideoOnTeardown = true;
        try {
          teardown();
        } finally {
          preserveVideoOnTeardown = false;
        }
        // 页面内的 error 行照旧留一句（桌宠状态等读它），同时按机器码记 micTrouble 弹常驻指路（权限被拒给按钮）
        const micWords = getMessages(useLocaleStore.getState().locale).chat.micTrouble;
        const code = noteMicTrouble(cause);
        set({ error: micWords.connectFailed(micWords.reason[micTroubleKeyOf(code)]) });
      }
    },

    disconnect(options) {
      // 用户显式断开（与服务端关闭并列的仅有两个断流来源）。
      // 先告诉服务端结束方式（send 只在 OPEN 时发），再拆连接：浏览器 WebSocket
      // 先 send 后 close，数据帧先于 close 帧送达，服务端收尾前一定已读到 session.end。
      send({ type: 'session.end', keepBackground: options?.keepBackground === true });
      teardown();
    },

    sendText(text) {
      const trimmed = text.trim();
      if (trimmed === '' || get().status !== 'connected') return false;
      return send({ type: 'text.input', text: trimmed });
    },

    sendImage(image) {
      if (get().status !== 'connected') return false;
      return send({
        type: 'image.input',
        data: image.data,
        mimeType: image.mimeType,
        source: image.source ?? 'upload',
      });
    },

    injectAudio(audio) {
      if (get().status !== 'connected') return false;
      return send({
        type: 'audio.inject',
        id: audio.id,
        ...(audio.name !== undefined ? { name: audio.name } : {}),
        pcm16: audio.pcm16,
        ...(audio.sampleRate !== undefined ? { sampleRate: audio.sampleRate } : {}),
      });
    },

    stopAudioInject(id) {
      if (get().status !== 'connected') return false;
      return send({ type: 'audio.inject.stop', ...(id !== undefined ? { id } : {}) });
    },

    /**
     * 可交互卡片点选：卡片上的元素带 actionId 时，点选经 card.event 上行到 brain 处理，
     * 回应是后续下发的 card.update（新卡）——这里不留任何本地状态，只发送事件。
     * 绕过 MiniCPM-o 5.5 模型（semantic-v5/第三方 provider 的文本通道另说，点选仍直达后台），点选不进模型上下文。
     */
    sendCardEvent({ cardId, eventId, actionId, payload }) {
      if (get().status !== 'connected') return;
      send({
        type: 'card.event',
        ...(cardId !== undefined ? { cardId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
        actionId,
        ...(payload !== undefined ? { payload } : {}),
        ts: Date.now(),
      });
    },

    setMuted(next) {
      mutedFlag = next;
      set({ muted: next });
      send({ type: 'control', action: next ? 'mute' : 'unmute' });
    },

    interrupt() {
      // 先本地停播清队（毫秒级响应），丢弃最近回合的残留并给它的气泡标「已打断」，再通知服务端
      const wasPlaying = player?.clear() ?? false;
      frameCtx = { ...frameCtx, gate: interruptLocally(frameCtx.gate) };
      useThinkStream.getState().interrupt(); // 被打断回合的思考也丢（残留帧到下一个 begin 为止）
      const turn = frameCtx.gate.lastTurn;
      set((state) => {
        const transcript = markTurnInterrupted(state.transcript, turn, wasPlaying);
        return transcript === state.transcript ? state : { transcript };
      });
      send({ type: 'control', action: 'interrupt' });
    },

    async openCamera(deviceId) {
      const id = deviceId ?? get().cameraDeviceId;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          // 首帧尺寸也会限制后续屏幕共享。优先请求 720p，允许设备回退。
          video: {
            ...(id !== undefined ? { deviceId: { exact: id } } : {}),
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        });
        clearCameraTrouble();
        attachVideoSources({ main: stream }, 'camera');
        watchCameraEnd(stream);
        send({ type: 'control', action: 'camera.on' });
        await refreshCameraDevices(id);
      } catch (cause) {
        // 只记机器码：怎么说、给不给「打开系统设置」按钮，由 CameraTroubleNotice 决定
        noteCameraTrouble(cause);
      }
    },

    async openScreen() {
      const screen = await pickScreen();
      if (screen === null) return;
      attachVideoSources({ main: screen }, 'screen');
      watchScreenEnd(screen);
    },

    async openScreenWithCamera() {
      // 先弹屏幕选择（WebKit 要求在用户手势里直接调；先 await 摄像头授权会把手势耗掉）
      const screen = await pickScreen();
      if (screen === null) return;
      const id = get().cameraDeviceId;
      let camera: MediaStream | undefined;
      try {
        camera = await navigator.mediaDevices.getUserMedia({ video: pipCameraConstraints(id) });
        clearCameraTrouble();
      } catch (cause) {
        // 这一条说的是「退化成只共享屏幕」（屏幕那路还好着）；怎么把摄像头弄回来由 CameraTroubleNotice 指路
        void message.warning(videoWords().cameraFailedScreenOnly(cameraTroubleReason(noteCameraTrouble(cause))), 6);
      }
      attachVideoSources(camera !== undefined ? { main: screen, pip: camera } : { main: screen }, camera !== undefined ? 'screen_camera' : 'screen');
      watchScreenEnd(screen);
      if (camera === undefined) return;
      watchCameraEnd(camera);
      send({ type: 'control', action: 'camera.on' });
      await refreshCameraDevices(id);
    },

    closeVideo() {
      const source = get().videoSource;
      detachVideoStream();
      if (source === 'camera' || source === 'screen_camera') send({ type: 'control', action: 'camera.off' });
    },

    setCameraDevice(deviceId) {
      set({ cameraDeviceId: deviceId });
      const source = get().videoSource;
      if (source === 'camera') void get().openCamera(deviceId);
      else if (source === 'screen_camera') void replacePipCamera(deviceId);
    },

    dismissCameraTrouble() {
      clearCameraTrouble();
    },

    dismissMicTrouble() {
      clearMicTrouble();
    },

    async setMicDevice(deviceId) {
      const before = { micDeviceId: get().micDeviceId, micDeviceLabel: get().micDeviceLabel };
      const device = deviceId !== undefined ? get().micDevices.find((item) => item.deviceId === deviceId) : undefined;
      set({ micDeviceId: deviceId, micDeviceLabel: deviceId !== undefined ? (device?.label ?? before.micDeviceLabel) : undefined });
      persistAudioChoice(get());
      const current = uplink;
      if (current === null) return; // 没有会话：下次开始时生效
      const result = await current.switchTo(deviceId);
      if (uplink !== current) return; // 换设备期间会话结束了
      if (result.ok) {
        noteMicActive(current, deviceId !== undefined);
        set({ micFallbackLabel: null });
        clearMicTrouble();
        return;
      }
      // 新设备打不开：旧管线照常在跑（设备已丢失时继续补零），选择退回原样
      set(before);
      persistAudioChoice(get());
      void message.error(audioWords().switchFailed(device?.label ?? '', result.error instanceof Error ? result.error.message : String(result.error)), 6);
    },

    setSpeakerDevice(deviceId) {
      const device = deviceId !== undefined ? get().speakerDevices.find((item) => item.deviceId === deviceId) : undefined;
      set({ speakerDeviceId: deviceId, speakerDeviceLabel: deviceId !== undefined ? (device?.label ?? get().speakerDeviceLabel) : undefined });
      persistAudioChoice(get());
      syncSpeakerSink();
    },

    async refreshAudioDevices() {
      installDeviceChangeListener();
      const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
      if (media === undefined || typeof media.enumerateDevices !== 'function') return;
      let all: MediaDeviceInfo[];
      try {
        all = await media.enumerateDevices();
      } catch {
        return;
      }
      const previousInputs = get().micDevices;
      const micDevices = listAudioDevices(all, 'audioinput');
      const speakerDevices = listAudioDevices(all, 'audiooutput');
      set({ micDevices, speakerDevices, sinkSupported: sinkSelectionSupported() });
      // 设备 id 轮换（浏览器清过站点数据等）后按名字认回：选择改记新 id，免得下次又认一遍
      const { micDeviceId, micDeviceLabel, speakerDeviceId, speakerDeviceLabel } = get();
      const mic = resolvePreferredDevice(micDevices, prefOf(micDeviceId, micDeviceLabel)).device;
      const speaker = resolvePreferredDevice(speakerDevices, prefOf(speakerDeviceId, speakerDeviceLabel)).device;
      if ((mic !== undefined && (mic.deviceId !== micDeviceId || (mic.label !== '' && mic.label !== micDeviceLabel))) || (speaker !== undefined && (speaker.deviceId !== speakerDeviceId || (speaker.label !== '' && speaker.label !== speakerDeviceLabel)))) {
        set({
          ...(mic !== undefined ? { micDeviceId: mic.deviceId, micDeviceLabel: mic.label !== '' ? mic.label : micDeviceLabel } : {}),
          ...(speaker !== undefined ? { speakerDeviceId: speaker.deviceId, speakerDeviceLabel: speaker.label !== '' ? speaker.label : speakerDeviceLabel } : {}),
        });
        persistAudioChoice(get());
      }
      syncSpeakerSink();
      // 设备选择变化可能改变外放回声风险（插拔耳机 / 换输出）：重判 AEC 是否生效
      reevaluateEchoCancel();
      await runMicPlan(previousInputs);
    },

    async reconnect(options) {
      // 断开重连期间保留本地采集（teardown 默认连视频一起停，这里带流过桥）
      preserveVideoOnTeardown = true;
      try {
        get().disconnect();
      } finally {
        preserveVideoOnTeardown = false;
      }
      await get().connect(reconnectOptions(options, lastConnectOptions));
    },

    switchToVideo() {
      // MiniCPM-o 5.5 视频槽在一条连接的 init 定死：中途启用视频不是重开会话，而是请服务端经会话切换换一代 video 连接
      // （同 sessionId、记忆带过去、后台任务照跑）。进度 / 结果随 session.rotation 帧（trigger=media）回来，这里不留本地状态
      const state = get();
      if (state.status !== 'connected' || state.session?.mediaMode !== 'audio') return;
      send({ type: 'control', action: 'media.video.on' });
    },

    async hydrateFromServer(options) {
      // 只在无活跃会话时回灌；重复触发靠 token 去重（最后一次生效）
      if (ws !== null || get().status !== 'idle') return;
      hydrateToken += 1;
      const token = hydrateToken;
      const discard = options?.discardCurrent === true;
      // 视图要等回灌来填：刚清掉旧视图，或本来就没有会话视图（刷新后）；同一会话的视图留着，空就是真的空
      const placeholder = discard || (get().session === null && get().hydrated === null);
      set({ ...(discard ? emptyView() : {}), awaitingHydrate: placeholder });
      // 思考流在独立 store（store/thinking）：丢弃旧视图时一并清空，否则上一会话的思考折叠块会先露一下
      if (discard) useThinkStream.getState().reset();
      try {
        // 先问服务端此刻有没有会话在别的窗口进行（服务端权威）：有就跟随它（按 seq 决定快照 / 增量 / 不动），
        // 没有才回灌上一会话——否则桌宠正说着话，对话页却把它当「上一会话（已结束）」的快照摆出来
        const live = await fetchInteractionLive();
        if (token !== hydrateToken || ws !== null || get().status !== 'idle') return;
        if (live.active && live.wireSessionId !== undefined && !isOwnSession(live, get().session?.sessionId, get().followed)) {
          await get().followLive(live);
          return;
        }
        if (get().followed !== null) set({ followed: null }); // 跟随的会话已结束：下面回灌它的终态
        const sessions = await fetchWireSessions(20);
        const target = pickLatestInteractionSession(sessions);
        if (target === undefined) return;
        const [
          unitEvents,
          transcriptEvents,
          stateEvents,
          mediaEvents,
          delegationUpdateEvents,
          delegationMessageEvents,
          delegationCardEvents,
          cardUpdateEvents,
          contentBlockEvents,
          thinkEvents,
          rotationEvents,
          actionEvents,
        ] =
          await Promise.all([
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'unit.tick', limit: HYDRATE_FETCH_LIMIT }),
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'transcript.delta', limit: HYDRATE_FETCH_LIMIT }),
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'session.state', limit: HYDRATE_FETCH_LIMIT }),
            // 五轨回灌：media.summary 秒桶（上行音频 rmsDb / 上行视频有帧）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'media.summary', limit: HYDRATE_FETCH_LIMIT }),
            // 活动流回灌：delegation.update 全历史（芯片/返回标记）+ 中间消息
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'delegation.update', limit: HYDRATE_FETCH_LIMIT }),
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'delegation.message', limit: HYDRATE_FETCH_LIMIT }),
            // show_card 转发的独立卡片（搜索自带的卡片挂在 delegation.message 上，不走这条）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'delegation.card', limit: HYDRATE_FETCH_LIMIT }),
            // 交互卡片更新（点选 → brain 处理 → card.update 回新卡；回灌重建最新态）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'card.update', limit: HYDRATE_FETCH_LIMIT }),
            // 大段内容卡片（前台调 show_card + tool_call_id 承接；独立帧回灌重建）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'content.block', limit: HYDRATE_FETCH_LIMIT }),
            // 模型思考（transcript.think；老台账没有这一型 → 空）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'transcript.think', limit: HYDRATE_FETCH_LIMIT }),
            // 会话切换与记忆延续（session.rotation：最后一帧给「第 N 段」标签；功能未开 / 老台账 → 空）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'session.rotation', limit: HYDRATE_FETCH_LIMIT }),
            // 前台委派动作（delegation.action：补充 / 回答 / 取消 / 查进度…；老台账没有 → 空，活动流按已有帧重建）
            fetchWireEvents({ sessionId: target.sessionId, eventType: 'delegation.action', limit: HYDRATE_FETCH_LIMIT }),
          ]);
        // 委派：metrics 委派拆分 + tasks 真表（仅 core 会话有 sessionId 可对齐）；
        // 录音段：turn 切分的权威边界（utterance 区间；查询失败按空列表降级=静默切分兜底）
        const coreSessionId = extractCoreSessionId(stateEvents);
        const title = extractSessionTitle(stateEvents);
        const [traces, tasks, utterances] =
          coreSessionId !== undefined
            ? await Promise.all([
                fetchDelegationTraces(50),
                fetchTasks(),
                apiGet<UtteranceItem[]>(`/sessions/${encodeURIComponent(coreSessionId)}/utterances`).catch(
                  (): UtteranceItem[] => [],
                ),
              ])
            : [[], [], []];
        // 期间有新连接/新回灌发起：本次结果作废
        if (token !== hydrateToken || ws !== null || get().status !== 'idle') return;
        const transcript = rebuildTranscript(transcriptEvents, utterances);
        frameCtx = { ...frameCtx, transcriptId: Math.max(frameCtx.transcriptId, ...transcript.map((entry) => entry.id), 0) };
        const delegationEvents = rebuildDelegationEvents(delegationUpdateEvents);
        useThinkStream.getState().replace(rebuildThinks(thinkEvents));
        // 五轨重建：unit.tick 骨架 + media.summary 秒桶 + 委派状态迁移落点
        const units = attachTrackData(rebuildUnits(unitEvents), parseMediaBuckets(mediaEvents), delegationEvents);
        const delegations = rebuildDelegations(traces, tasks, coreSessionId);
        // 会话结束后才落终态的委派（让后台做完 / 随会话取消）在台账里没有终态帧：按任务表补进全历史。
        // 只给活动流用，不进上面的五轨——五轨是会话期间的时间轴，补的帧会全挤到最后一拍
        const synced = reconcileDelegationsWithTasks({ delegations, delegationEvents }, tasks);
        // 回灌的是另一个会话（别的窗口 / 客户端后开的）：上一个实时会话的身份不能留着——头部标题、画布归属、
        // 回放语音段、侧栏都按它取，会把两个会话混在一起。清掉后与刷新页面直接回灌同一形态；
        // 回灌的就是刚结束的那个会话时照旧保留
        const keepSession = get().session?.sessionId === coreSessionId;
        set({
          ...(keepSession ? {} : { session: null }),
          units,
          transcript,
          delegations: synced?.delegations ?? delegations,
          delegationEvents: synced?.delegationEvents ?? delegationEvents,
          settledAfterEnd: withSettled({}, synced?.settled ?? []),
          delegationMessages: rebuildDelegationMessages(delegationMessageEvents),
          delegationCards: rebuildDelegationCards(delegationCardEvents).slice(-DELEGATION_CARDS_MAX),
          delegationActions: rebuildDelegationActions(actionEvents),
          contentBlocks: rebuildContentBlocks(contentBlockEvents).slice(-CONTENT_BLOCKS_MAX),
          interactiveCards: rebuildInteractiveCards(cardUpdateEvents),
          interrupts: units
            .filter((unit) => unit.interrupted === true)
            .map((unit) => ({ unitIndex: unit.unitIndex, ts: unit.ts }))
            .slice(-INTERRUPTS_MAX),
          rotation: rebuildRotation(rotationEvents),
          hydrated: {
            wireSessionId: target.sessionId,
            ...(coreSessionId !== undefined ? { coreSessionId } : {}),
            ...(title !== undefined ? { title } : {}),
            firstAt: target.firstAt,
            lastAt: target.lastAt,
          },
        });
        // 上面的任务表快照取在 set 之前：取数期间到的推送（delegation.event）落在旧视图 / 空白视图上，被这次 set
        // 覆盖掉。回灌出的委派里还有进行中的，就按任务表再对账一次（推送为主、对账兜底；都已落定则不取数）
        void reconcileLiveDelegations();
      } catch {
        // 回灌失败静默：工作台保持空白初始态，不打扰（实时链路不受影响）
      } finally {
        // 被新连接 / 新回灌顶掉的这次不碰标记（connect 已复位，新回灌自己收尾）
        if (token === hydrateToken) set({ awaitingHydrate: false });
      }
    },

    applyTaskStatus(event) {
      // 会话已结束：推送是唯一的实时来源——与对账同一套规则落定（终态帧 / 全历史补一条 / settledAfterEnd）。
      // 跟随中的会话还在进行（终态帧会随 interaction.frame 来）：与持有者同口径只改状态
      if (ws === null && get().status === 'idle' && get().followed === null) {
        settleAfterEnd([event]);
        return;
      }
      // 会话进行中：不动 delegationStatusById（五轨 input_event 的迁移脉冲只认交互 WS 帧，旁路先到会吞掉回填脉冲）
      set((state) => {
        const delegations = patchDelegationStatus(state.delegations, event);
        return delegations === state.delegations ? state : { delegations };
      });
    },

    markDelegationCancelling(delegationId) {
      set((state) => {
        const delegations = markCancellingIn(state.delegations, delegationId);
        return delegations === state.delegations ? state : { delegations };
      });
    },

    reconcileDelegationStatus: reconcileLiveDelegations,

    async followLive(live) {
      // 持有者不跟随；没有会话 / 老服务端不带台账会话号也没法跟
      if (ws !== null || get().status !== 'idle' || !live.active || live.wireSessionId === undefined) return;
      const plan = resyncPlan({ live, local: currentFollowCursor(), holding: false });
      if (plan === 'none') {
        // 同一会话、没落后：只补 core 会话号（session.state 落账晚于首帧时 live 先带来）
        const current = get().followed;
        if (current !== null && current.sessionId === undefined && live.sessionId !== undefined) set({ followed: { ...current, sessionId: live.sessionId } });
        return;
      }
      if (plan === 'incremental') {
        const cursor = currentFollowCursor();
        if (cursor === null) return;
        try {
          await catchUpFollow(cursor);
        } catch {
          // 补帧失败静默：推送帧继续吃，下次 resync 再补
        }
        return;
      }
      // 快照：清视图、标「取数中」（期间到的推送帧缓冲），重放台账；同一会话已在重放就不重复
      if (snapshotInFlight === live.wireSessionId) return;
      snapshotInFlight = live.wireSessionId;
      hydrateToken += 1;
      const token = hydrateToken;
      pendingObserved = [];
      followSeq = 0;
      set({
        ...emptyView(),
        awaitingHydrate: true,
        followed: { wireSessionId: live.wireSessionId, ...(live.sessionId !== undefined ? { sessionId: live.sessionId } : {}), synced: false },
      });
      useThinkStream.getState().reset();
      try {
        await replayFollowSnapshot({ ...live, wireSessionId: live.wireSessionId }, token);
      } catch {
        // 取数失败：留着 synced=false 的跟随态（下次 resync 重做快照），缓冲丢掉
        pendingObserved = [];
      } finally {
        if (snapshotInFlight === live.wireSessionId) snapshotInFlight = null;
        if (token === hydrateToken) set({ awaitingHydrate: false });
      }
    },

    unfollow() {
      pendingObserved = [];
      if (get().followed !== null) set({ followed: null });
    },

    applyObservedFrame(data) {
      const followed = get().followed;
      if (followed === null || followed.wireSessionId !== data.wireSessionId) return;
      if (!followed.synced) {
        // 快照取数中：先攒着，落地后按 seq 排空（有界：满了丢最旧，下次 resync 按 seq 补）
        pendingObserved = [...pendingObserved, data].slice(-FOLLOW_PENDING_MAX);
        return;
      }
      if (!shouldApply(data.seq, followSeq)) return;
      applyFollowedFrame(data, followed);
    },

    followCursor: currentFollowCursor,

    async syncLive(live, options) {
      if (ws !== null || get().status !== 'idle') return; // 本窗口持有：归属是自己，不跟随
      if (live.active && live.wireSessionId !== undefined) {
        if (isOwnSession(live, get().session?.sessionId, get().followed)) return; // 自己刚结束的会话，服务端还没收掉归属
        await get().followLive(live);
        return;
      }
      if (get().followed === null) return;
      // 跟随的会话结束了：缺省最后回灌一次终态（对话页换成「上一会话（已结束）」）；桌宠只清跟随态
      get().unfollow();
      if (options?.onEnd !== 'keep') await get().hydrateFromServer();
    },

    async resyncLive(options) {
      await get().syncLive(await fetchInteractionLive(), options);
    },

    async syncDelegationStatus(delegationId) {
      try {
        const task = await apiGet<DelegationTaskView>(`/tasks/${encodeURIComponent(delegationId)}`);
        get().applyTaskStatus(taskStatusUpdateOf(task));
      } catch {
        // 台账里也没有（服务重启前的旧任务等）：保持原样，不打扰
      }
    },
  };
});

/** 会话是否活跃（Dock 显隐判据：connecting/connected 都算在场）。 */
export function selectSessionActive(state: InteractionSessionState): boolean {
  return state.status !== 'idle';
}

// 跟随态的窄 selector（都回原始值）：组件别 `(state) => state.followed` 整体订阅，按需取这几个
/** 本窗口在跟随别处持有的会话（followed 非空；不看本窗口状态）。 */
export function selectFollowing(state: InteractionSessionState): boolean {
  return state.followed !== null;
}

/** 本窗口空闲且在跟随（对话页横幅 / 「新会话」禁用 / 侧栏「会话进行中（桌宠）」/ 链路状态按「已连接」显示的判据）。 */
export function selectFollowingElsewhere(state: InteractionSessionState): boolean {
  return state.status === 'idle' && state.followed !== null;
}

/** 跟随中的会话的 core 会话号（没在跟随 / 还没拿到 = undefined）。 */
export function selectFollowedSessionId(state: InteractionSessionState): string | undefined {
  return state.followed?.sessionId;
}

// dev 调试口：不建会话也能注入视图状态演练 Dock/工作台各形态
// （仅 dev 构建暴露；生产 bundle 不含）。
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__cpmInteractionStore = useInteractionSessionStore;
}
