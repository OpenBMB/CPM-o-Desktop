/**
 * 用户交互端 ⇄ session bridge 的 WS 消息类型（architecture.md §11.5）。
 *
 * 链路：浏览器 ⇄（本文件定义的 JSON 帧）⇄ admin-server session bridge ⇄ core（fork → o5-adapter/brain）。
 * 只有真实链路：语音模型未配置或连不上时，session.state 带 error + errorKind 如实报错，不回落。
 */
import { z } from 'zod';
import { cuaEventSchema } from './cua';
import { sessionRotationMessageSchema } from './rotation';
import { OUTPUT_SAMPLE_RATE } from './constants';
import { brainTaskMessageKindSchema, brainTaskProgressSchema, brainTaskToolRefSchema, cancelReasonSchema } from './admin-write';
import { safeCardSchema } from './card';
import { contentBlockMessageSchema } from './content-block';
import { userPromptResponseSchema, userPromptSchema } from './user-prompt';
import { sessionVoiceStateSchema } from './voice';
import { photoInfoSchema } from './photo';

/** 交互端 WS 挂载路径（admin-server 上与 /ws 管理推送并列的第二个端点）。 */
export const INTERACTION_WS_PATH = '/ws/interaction';

// ─────────────────────────────────────────────────────────────
// lane 状态（unit 时间轴色块语义，全站唯一：UI 规范 §6.7）
// ─────────────────────────────────────────────────────────────

/** 每秒一个 unit 的 lane 状态；muted=静音（静音≠停止，时钟照走——音频时钟红线）。 */
export const INTERACTION_LANES = ['listen', 'speak', 'tool_call', 'think', 'muted'] as const;
export const interactionLaneSchema = z.enum(INTERACTION_LANES);
export type InteractionLane = z.infer<typeof interactionLaneSchema>;

// ─────────────────────────────────────────────────────────────
// 客户端（浏览器） → 服务端（bridge）
// ─────────────────────────────────────────────────────────────

/** 上行音频块：浏览器 48kHz 采集经 AudioWorklet 降采样后的 16kHz mono PCM16。 */
export const audioChunkMessageSchema = z.object({
  type: z.literal('audio.chunk'),
  /** base64 PCM16 s16le，16kHz mono；静音期间仍发送全零帧（时钟不许停）。 */
  pcm16: z.string(),
  /** 单调递增序号（bridge 聚合成 unit 时对账/排序）。 */
  seq: z.number().int().nonnegative(),
});
export type AudioChunkMessage = z.infer<typeof audioChunkMessageSchema>;

/** 上行视频帧：摄像头 / 屏幕共享 / 屏幕+摄像头合成，每 unit 一帧 JPEG（抓帧时机锁在 unit 切点前，见 unit.tick.audioSeq）。 */
export const videoFrameMessageSchema = z.object({
  type: z.literal('video.frame'),
  /** base64 JPEG（不含 data: 前缀）。 */
  jpeg: z.string(),
  /**
   * 画面来源。screen_camera = 浏览器把屏幕共享与摄像头合成一帧（0.2.22 起屏幕在左完整保留、摄像头在右侧窄栏，图上标「屏幕」「摄像头」；
   * 0.2.21 是摄像头小窗盖在屏幕右下角）：O5 每 unit 只收一张图（固定 64 视觉 token），合成后协议形状不变（10-12 两轮真机 A/B）。
   */
  source: z.enum(['camera', 'screen', 'screen_camera']),
});
export type VideoFrameMessage = z.infer<typeof videoFrameMessageSchema>;
export type VideoSource = VideoFrameMessage['source'];

/** 静态图片上传上限；前端校验和协议校验共用，避免只靠浏览器限制。 */
export const INTERACTION_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const INTERACTION_IMAGE_MAX_BASE64_CHARS = Math.ceil(INTERACTION_IMAGE_MAX_BYTES / 3) * 4;

/** 上行静态图片：保留给前后台并行消费；当前文本后台只接收该轨道、不把图片送入模型。 */
export const imageInputMessageSchema = z.object({
  type: z.literal('image.input'),
  /** base64 图片数据（不含 data: 前缀）。 */
  data: z.string().min(1).max(INTERACTION_IMAGE_MAX_BASE64_CHARS),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  source: z.enum(['upload', 'camera', 'screen']).default('upload'),
});
export type ImageInputMessage = z.infer<typeof imageInputMessageSchema>;

/**
 * 控制动作：静音 / 取消静音 / 手动打断 / 摄像头开关 / 会话中途启用视频。
 * media.video.on：纯音频会话里用户要把画面送进模型。O5 的视频槽是会话级的（init 定 mode），同一条连接改不了，
 * 所以 bridge 经会话切换（session-rotation）换一代 mode=video 的连接：sessionId 不变、更早的对话整理成记忆带过去、
 * 后台任务不取消；进度与结果走 session.rotation 帧（trigger=media）。已是视频会话 / 正在切换中时被拒，也以该帧如实报出。
 */
export const CONTROL_ACTIONS = ['mute', 'unmute', 'interrupt', 'camera.on', 'camera.off', 'media.video.on'] as const;
export const controlMessageSchema = z.object({
  type: z.literal('control'),
  action: z.enum(CONTROL_ACTIONS),
});
export type ControlMessage = z.infer<typeof controlMessageSchema>;
export type ControlAction = ControlMessage['action'];

/** 会话来源界面（session.start.surface）：'cua' = 桌宠「只做电脑操作」模式的 o5 路线（O5 只留 delegate_task、不出声，委派由 cua 插件直接规划执行）。 */
export const SESSION_SURFACES = ['coding', 'desktop', 'cua'] as const;
export type SessionSurface = (typeof SESSION_SURFACES)[number];

/** 会话开始：连接建立后由浏览器主动发起（携带"连接后即静音"等选项）。 */
export const sessionStartMessageSchema = z.object({
  type: z.literal('session.start'),
  options: z.object({
    /** 连接后即静音（静音帧照发，音频时钟红线）。 */
    muteOnConnect: z.boolean(),
    /**
     * 会话级视频意图（O5 视频槽是连接级的：init 时定 mode，video 模式下每 unit
     * 必须带帧；纯音频连接里中途开摄像头的帧不进模型）。连接时摄像头/屏幕共享已开 → true。
     * 缺省（老客户端）由服务端按 o5-adapter.mediaMode 配置决定。会话中途要启用视频走 control media.video.on
     * （经会话切换换一代 video 连接），不是重新 session.start。
     */
    video: z.boolean().optional(),
    /** Optional canvas preference for this video session. Omit for first-frame locking. */
    visualProfile: z.enum(['balanced', 'detail']).optional(),
    /**
     * 工具调用开关（FC Duplex）：true/缺省=fc_duplex 协商 + 前台工具面（delegate_task/show_card）；
     * false=普通双工——不发工具、fc_duplex=false、one-in-flight ACK 旁路（红线 §14.2），
     * 「交给后台」不可用（同 Go 版控制台「FC Duplex（工具调用）」开关语义）。
     */
    fc: z.boolean().optional(),
    /**
     * 会话级记忆空间：本会话发起的全部委派按此域读写记忆（brain.delegate memoryNamespace）；
     * 缺省走 memory.namespace 配置（共同记忆）。
     */
    memoryNamespace: z.string().min(1).max(64).optional(),
    /**
     * 新会话归入的分组（开始页选的 / 侧栏分组上点「新会话」）；缺省或 'default' = 默认分组，
     * 分组不存在（刚被删）时服务端回落默认分组、不报错。
     */
    groupId: z.string().min(1).max(64).optional(),
    /** 浏览器 IANA 时区，用于前台提示词、时间工具和后台委派上下文。 */
    timezone: z.string().min(1).max(128).optional(),
    /** 浏览器语言区域，如 zh-CN。 */
    locale: z.string().min(1).max(64).optional(),
    /** Date.getTimezoneOffset() 的相反数：UTC+8 为 480。 */
    utcOffsetMinutes: z.number().int().min(-14 * 60).max(14 * 60).optional(),
    /** 完整文字是否仅通过 Fork 提供给后台；前台仍只接收配置上限内的截断文本。 */
    shareFullTextWithBackground: z.boolean().optional(),
    /**
     * 发起会话的界面：'coding' = coding 前台（apps/coding-web）——本会话的委派交给本机 coding agent、
     * 低中风险授权可口头批准；'desktop' = CPM-o Desktop 前台，委派照旧走任务模型（ReAct）、授权只认点选；缺省 = 老客户端。
     */
    surface: z.enum(SESSION_SURFACES).optional(),
    /**
     * 继续已结束的通话：voiceSessionId 指向选中的通话。Desktop 读取这一通；coding 前台也沿接续链读取更早的通话，
     * 并可用 codingSessionId 关联 coding 会话。服务端把转写和前台工具调用 / 结果按字数预算拼入新连接的任务段。
     */
    continueCall: z
      .object({
        voiceSessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
        codingSessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/).optional(),
      })
      .optional(),
  }),
});
export type SessionStartMessage = z.infer<typeof sessionStartMessageSchema>;

/**
 * 会话结束：用户显式结束会话时，浏览器断开前发出（随后即关闭连接）。
 * keepBackground=true 即结束弹窗选了「让后台做完」：本会话发起、仍在跑的后台任务不随会话取消，
 * 会话关闭后继续执行并正常落库（结果进「任务」「成果」），不再回填已关闭的语音连接。
 * 缺省 / false 与直接断连同义：未完成的后台任务随会话取消（不写垂死连接）。
 */
export const sessionEndMessageSchema = z.object({
  type: z.literal('session.end'),
  keepBackground: z.boolean().optional(),
});
export type SessionEndMessage = z.infer<typeof sessionEndMessageSchema>;

/**
 * 文本通道：用户打字发给语音模型（不经麦克风）。core 桥译为 MiniCPM-o 5.5 `input.standalone`
 * 注入小脑上下文——注意 历史方言 worker 不支持该帧型（方言层静默丢弃，
 * 文字仍进 Fork 供后台任务使用）；semantic-v5 在工具调用开着（fc_duplex=true）的会话里编码成
 * `input.standalone_event`（关工具调用的普通双工会话不发）；前端据 session.state.textChannel 判断是否展示输入框。
 */
export const textInputMessageSchema = z.object({
  type: z.literal('text.input'),
  text: z.string().min(1).max(65_536),
});
export type TextInputMessage = z.infer<typeof textInputMessageSchema>;

/** 用户对授权 / 提问的回应（也可走 REST POST /prompts/:id/respond）。 */
export const promptResponseMessageSchema = z.object({
  type: z.literal('prompt.response'),
  promptId: z.string().min(1),
  response: userPromptResponseSchema,
});
export type PromptResponseMessage = z.infer<typeof promptResponseMessageSchema>;

/** 浏览器定位结果：只响应一次显式 get_client_location 调用。 */
export const clientLocationResultMessageSchema = z.object({
  type: z.literal('client.location.result'),
  requestId: z.string().min(1),
  status: z.enum(['granted', 'denied', 'unavailable', 'timeout']),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracyMeters: z.number().nonnegative().optional(),
  message: z.string().max(500).optional(),
});
export type ClientLocationResultMessage = z.infer<typeof clientLocationResultMessageSchema>;

/**
 * 浏览器打开网址的结果：只响应一次显式 open_url 调用（桌面版交系统默认浏览器，浏览器端 window.open 新标签页）。
 * opened = 已经交给浏览器 / 系统；denied = 被拦截（弹窗拦截器等）；unavailable = 这个形态下打不开（非桌面且被拦、协议不支持）。
 */
export const clientOpenUrlResultMessageSchema = z.object({
  type: z.literal('client.open_url.result'),
  requestId: z.string().min(1),
  status: z.enum(['opened', 'denied', 'unavailable', 'timeout']),
  url: z.string().max(2_048).optional(),
  message: z.string().max(500).optional(),
});
export type ClientOpenUrlResultMessage = z.infer<typeof clientOpenUrlResultMessageSchema>;

/**
 * 拍照上限：4K JPEG（质量 0.92）一般 2–5 MB，留足余量；超了浏览器先降质量重编码再发。
 * 12 MB 的 base64 约 16 MB，桌面「保存」走 /app/save-download（JSON 体上限 20 MB）也装得下。
 * 照片只走持有窗口的交互 WS 一次，不进 O5、不进 Fork。
 */
export const INTERACTION_PHOTO_MAX_BYTES = 12 * 1024 * 1024;
export const INTERACTION_PHOTO_MAX_BASE64_CHARS = Math.ceil(INTERACTION_PHOTO_MAX_BYTES / 3) * 4;

/**
 * 拍照结果：只响应一次显式 take_photo 调用。持有窗口从摄像头的原始画面抓一帧（临时把摄像头调到它支持的最高分辨率，
 * 抓完复原），不是送给模型的那张压缩帧。
 * taken = 拍好了（带 data）；camera_off = 摄像头没开（只开了屏幕共享也算）；cancelled = 倒计时中会话结束 / 摄像头被关；
 * unavailable = 这个形态拍不了（画面暂停、编码失败等）。
 */
export const clientPhotoResultMessageSchema = z.object({
  type: z.literal('client.photo.result'),
  requestId: z.string().min(1),
  status: z.enum(['taken', 'camera_off', 'cancelled', 'unavailable', 'timeout']),
  /** base64 JPEG（不含 data: 前缀）；只有 taken 带。键名用 jpeg：wire 台账 / 前台存档按媒体键自动摘要，不落原始字节。 */
  jpeg: z.string().min(1).max(INTERACTION_PHOTO_MAX_BASE64_CHARS).optional(),
  mimeType: z.literal('image/jpeg').optional(),
  width: z.number().int().positive().max(16_384).optional(),
  height: z.number().int().positive().max(16_384).optional(),
  message: z.string().max(500).optional(),
});
export type ClientPhotoResultMessage = z.infer<typeof clientPhotoResultMessageSchema>;

/**
 * 交互卡片点选上行帧（浏览器 → bridge → brain，完全绕过 O5 worker）：
 * 用户点卡内可交互元素（choice 选项 / chart 数据点）时上报。
 * - cardId：卡片所在任务（delegationId；可缺省——无在跑任务时后台以"卡片会话级"处理）；
 * - eventId：卡片声明的交互组标识（choice/chart 卡的 eventId）；
 * - actionId：被点元素的操作标识（card.event 下行据此路由——后台处理点选、产新卡）。
 * 旧方言 真机 O5 不支持 input.standalone（v4 的 standalone_event 也只承载文字），故这条通道绝不进 worker（防杀会话红线）。
 */
export const cardEventMessageSchema = z.object({
  type: z.literal('card.event'),
  cardId: z.string().min(1).optional(),
  eventId: z.string().min(1).optional(),
  actionId: z.string().min(1),
  payload: z.unknown().optional(),
  ts: z.number().optional(),
});
export type CardEventMessage = z.infer<typeof cardEventMessageSchema>;

export const interactionClientMessageSchema = z.discriminatedUnion('type', [
  audioChunkMessageSchema,
  videoFrameMessageSchema,
  imageInputMessageSchema,
  controlMessageSchema,
  sessionStartMessageSchema,
  sessionEndMessageSchema,
  textInputMessageSchema,
  promptResponseMessageSchema,
  clientLocationResultMessageSchema,
  clientOpenUrlResultMessageSchema,
  clientPhotoResultMessageSchema,
  cardEventMessageSchema,
]);
export type InteractionClientMessage = z.infer<typeof interactionClientMessageSchema>;

// ─────────────────────────────────────────────────────────────
// 服务端（bridge） → 客户端（浏览器）
// ─────────────────────────────────────────────────────────────

/** 每秒一拍的 unit 心跳：交互端时间轴的唯一数据源。 */
export const unitTickMessageSchema = z.object({
  type: z.literal('unit.tick'),
  unitIndex: z.number().int().nonnegative(),
  lane: interactionLaneSchema,
  /** 本 unit 落在打断点上（时间轴打标记）。 */
  interrupted: z.boolean().optional(),
  /** 服务端时间戳（ms）。 */
  ts: z.number(),
  /**
   * 凑满本 unit 的那块上行音频（audio.chunk.seq）。与 pendingSamples 一起让浏览器算出「哪一块音频会凑满下一个 unit」，
   * 在发那块之前抓帧：模型拿到的画面在切点时只旧一次合成+编码的耗时（原先 1fps 定时器与切点不同步，平均旧约半秒）。
   * 缺省 = 本拍不是由上行音频块切出来的（会话收尾 force_commit 等）或老服务端。
   */
  audioSeq: z.number().int().nonnegative().optional(),
  /** 切完本 unit 后分帧器里已攒下的下一 unit 样本数（16kHz；下一个 unit 还差 16000 − pendingSamples 个样本）。 */
  pendingSamples: z.number().int().nonnegative().optional(),
});
export type UnitTickMessage = z.infer<typeof unitTickMessageSchema>;

/** 下行 TTS 音频块。 */
export const audioOutMessageSchema = z.object({
  type: z.literal('audio.out'),
  /** base64 PCM16 s16le mono。 */
  pcm: z.string(),
  /** 缺省按 OUTPUT_SAMPLE_RATE（24kHz）。 */
  sampleRate: z.number().int().positive().optional(),
  /**
   * 助手口播回合序号（会话内单调递增）。打断后浏览器丢弃回合号 ≤ session.state.interruptedTurn 的
   * 残留音频，直到下一个回合开始（服务端同样已停发该回合残留）。
   */
  turn: z.number().int().nonnegative().optional(),
});
export type AudioOutMessage = z.infer<typeof audioOutMessageSchema>;

/** 口播转写增量（spoken lane 文本）。 */
export const transcriptDeltaMessageSchema = z.object({
  type: z.literal('transcript.delta'),
  /** assistant=小脑口播；user=上行转写（ASR 回填 / 键入文字回显）。 */
  role: z.enum(['assistant', 'user']),
  text: z.string(),
  unitIndex: z.number().int().nonnegative().optional(),
  /** 助手口播回合序号（role=assistant 时携带，与 audio.out.turn 同一计数；气泡按回合切分/标「已打断」）。 */
  turn: z.number().int().nonnegative().optional(),
  /**
   * user 文本的来源：typed=键入文字回显 / asr=语音识别回填（assistant 缺省=小脑口播）。
   * 会话转写落库按它区分 source；老服务端不带此字段（前端按缺省处理即可）。
   */
  source: z.enum(['typed', 'asr']).optional(),
  /**
   * 语音识别回填（source=asr）对应的录音段 id（= utterances.id）：两遍式下界面据此把同一段的临时字（transcript.partial）
   * 原位替换成这条定稿，而不是另起一个气泡。老服务端不带（按旧规则并进尾条目）。
   */
  utteranceId: z.string().min(1).optional(),
});
export type TranscriptDeltaMessage = z.infer<typeof transcriptDeltaMessageSchema>;

/**
 * 用户说话期间的临时转写（两遍式第一遍，本机方式 asr.streaming 开着时）：流式小模型边听边出字，text 是这一段到目前为止的
 * **全文（替换语义，不是增量）**，约每 0.25–0.65 秒、只在文字变了时下发一次。收段后离线模型的定稿经
 * transcript.delta（source=asr、同一个 utteranceId）原位替换；这一段没有定稿（离线识别判无语音 / 失败）时下发 discard=true，
 * 界面撤掉临时字。不进 O5、不进会话转写库；回灌（刷新后）只认定稿。
 */
export const transcriptPartialMessageSchema = z.object({
  type: z.literal('transcript.partial'),
  role: z.literal('user'),
  /** 录音段 id（VAD 开段时生成，= 收段后落库的 utterances.id）。 */
  utteranceId: z.string().min(1),
  text: z.string(),
  /** 这一段不会有定稿：撤掉临时字。 */
  discard: z.boolean().optional(),
});
export type TranscriptPartialMessage = z.infer<typeof transcriptPartialMessageSchema>;

/**
 * 模型思考流（O5 response.think.begin/delta/end 转发；与 transcript.delta 同信封）。
 * begin/end 的 text 为空串；delta 的 text 按到达顺序拼接。持久化按 type 字符串落库，回放界面负责渲染。
 */
export const TRANSCRIPT_THINK_PHASES = ['begin', 'delta', 'end'] as const;
export const transcriptThinkMessageSchema = z.object({
  type: z.literal('transcript.think'),
  phase: z.enum(TRANSCRIPT_THINK_PHASES),
  text: z.string(),
  unitIndex: z.number().int().nonnegative().optional(),
});
export type TranscriptThinkMessage = z.infer<typeof transcriptThinkMessageSchema>;

/**
 * 委派任务进度（交互端右侧气泡）：cancelling=已决定停止、等后台推理与进程退出（界面显示「正在停止…」并禁用按钮）；
 * cancelled=已停止（前端徽章同步）。
 */
export const DELEGATION_UPDATE_STATUSES = ['queued', 'running', 'cancelling', 'done', 'failed', 'cancelled'] as const;
export const delegationUpdateMessageSchema = z.object({
  type: z.literal('delegation.update'),
  delegationId: z.string().min(1),
  status: z.enum(DELEGATION_UPDATE_STATUSES),
  /** 给用户看的进度文案（气泡内容，从用户侧命名）。 */
  summary: z.string(),
  /** 停止原因（cancelling/cancelled 及超时收口的 failed 携带；界面副文案据此区分）。 */
  cancelReason: cancelReasonSchema.optional(),
  /** true=前台已不再等待此结果（委派调用被模型放弃，结果只进界面）。 */
  frontDetached: z.boolean().optional(),
  /** true=前台 delegate_task 查询形态（不带 message，只查进度），false/缺省=带 message 的发起/追加任务。 */
  isQuery: z.boolean().optional(),
  ts: z.number(),
});
export type DelegationUpdateMessage = z.infer<typeof delegationUpdateMessageSchema>;
export type DelegationUpdateStatus = DelegationUpdateMessage['status'];

/**
 * 委派任务中间消息（v2 观察通道）：结构化进度快照（progress，含轮次/阶段/工具/耗时）、
 * 工具结果摘要（tool_result）、已消费的追加指令（control）、工具调用（tool_call）、
 * 本轮模型文本（assistant）、推理内容（thinking）等——kind 与 BrainTaskMessage 同一枚举。
 * 旁路事件——绝不伪装成最终 tool_result；delegate_task 保持打开直到最终答案回填。
 * seq 为任务内单调游标（断连后可经管理接口或 query_task_progress 的 after=N 补拉；全量落库可回放）。
 */
export const delegationMessageSchema = z.object({
  type: z.literal('delegation.message'),
  delegationId: z.string().min(1),
  seq: z.number().int().positive(),
  role: z.enum(['assistant', 'user', 'tool']),
  kind: brainTaskMessageKindSchema,
  content: z.string(),
  /** 展示卡片（后台搜索命中结构化结果时随中间消息附带；无则不携带）。 */
  card: safeCardSchema.optional(),
  /** kind=progress 时的结构化进度体（前端优先读它渲染"第 N/M 轮·阶段"）。 */
  progress: brainTaskProgressSchema.optional(),
  /** kind=tool_call / tool_result 的工具标识；kind=subagent 时带 runId（这条进度属于哪次子智能体运行）。 */
  tool: brainTaskToolRefSchema.optional(),
  iteration: z.number().int().nonnegative(),
  ts: z.number(),
});
export type DelegationMessageMessage = z.infer<typeof delegationMessageSchema>;

/**
 * 前台委派动作的处置（delegation.action.action）：每次前台 delegate_task 调用落定后，这次调用被怎么处置了——
 * - new：新建了后台任务；append：补充进已有任务（改参数 / 追问 / 补充要求，含并行已满时并进最新任务）；
 * - answer：当作后台提问的口头回答转过去；cancel：取消任务（单个 / 全部 / 停掉后按新要求另开）；
 * - query：查进度（只读：查询形态只带 task_id，或这句话被判成在问进度）；
 * - rejected：没有转入后台（委派内容为空 / 委派未开放 / 本会话不接后台 / 目标任务刚被停下 / 提问已关闭）。
 * 另有一种不对应调用：unqueried = 用户问了进度、前台没去查（进度提问兜底窗口到期；toolCallId 缺省）。
 */
export const DELEGATION_ACTION_KINDS = ['new', 'append', 'answer', 'cancel', 'query', 'rejected', 'unqueried'] as const;
export type DelegationActionKind = (typeof DELEGATION_ACTION_KINDS)[number];

/**
 * 处置细节（delegation.action.detail，缺省 = 普通情形）：
 * over_cap=并行任务已满、并进了最新任务（append）；target_finished=要补充的任务已在收尾 / 已结束，另开了新任务（new）；
 * target_stopped=要补充 / 回答的任务刚被用户停下，这句没有转过去（rejected）；prompt_closed=子任务的提问已关闭（rejected）；
 * all=取消全部；follow_up=停掉后按新要求另开任务；already_stopping=目标已在停止中；already_ended=目标已结束、无可取消（cancel）；
 * empty / disabled / backend_off=委派内容为空 / 委派工具未向本会话开放 / 本回路不接后台（rejected）；
 * reported=前台没去查、系统已把真实进度补报给前台（unqueried）。
 */
export const DELEGATION_ACTION_DETAILS = [
  'over_cap',
  'target_finished',
  'target_stopped',
  'prompt_closed',
  'all',
  'follow_up',
  'already_stopping',
  'already_ended',
  'empty',
  'disabled',
  'backend_off',
  'reported',
] as const;
export type DelegationActionDetail = (typeof DELEGATION_ACTION_DETAILS)[number];

/**
 * 前台委派动作（2026-10-15）：对话流在动作发生的时刻出一行小标记（「已补充到任务「X」：…」「查询了任务「X」的进度」
 * 「已取消任务「X」」…），刷新回灌 / 回放按 wire 台账里的这一型重建。只描述动作，不承载任务状态（状态仍走 delegation.update）；
 * 文案由前端按界面语言拼，这里只给结构 + 截断后的原话。一次调用一条（同 toolCallId 重复到达时后到者覆盖）。
 * 老服务端不发（前端按已有帧尽力重建）；老前端不认识的帧型直接忽略。
 */
export const delegationActionMessageSchema = z.object({
  type: z.literal('delegation.action'),
  /** 前台这次调用的 id（unqueried 没有调用，缺省）。 */
  toolCallId: z.string().min(1).optional(),
  action: z.enum(DELEGATION_ACTION_KINDS),
  detail: z.enum(DELEGATION_ACTION_DETAILS).optional(),
  /** 这次动作说的是哪个任务（单目标：补充 / 回答 / 取消 / 查一个任务的进度 / 新建）。 */
  delegationId: z.string().min(1).optional(),
  /** 涉及的全部任务（查进度说到的多个任务、取消全部停掉的任务、停掉后另开的新任务）。 */
  delegationIds: z.array(z.string().min(1)).max(20).optional(),
  /** 目标任务的原话（截断）——标记里点名用，任务已不在视图里也能写出名字。 */
  title: z.string().optional(),
  /** 这次调用交给后台的原话（截断；查询形态 / 兜底没有）。 */
  text: z.string().optional(),
  /** 回给前台的那句（查进度的进度句、兜底补报的进度句；截断）。 */
  reply: z.string().optional(),
  /** 涉及的任务数（取消全部停掉几个 / 查进度说到几个）。 */
  count: z.number().int().nonnegative().optional(),
  ts: z.number(),
});
export type DelegationActionMessage = z.infer<typeof delegationActionMessageSchema>;

/**
 * 会话链路错误类别（session.state.errorKind）：
 * - unconfigured：语音模型未配置（o5-adapter.backendWsUrl 为空）——前端给「去设置」；
 * - unreachable：连不上语音模型（握手失败 / 网络 / 鉴权），error 带真实原因；
 * - closed：会话中途被后端关闭或连接断开，error 带 close 原因；
 * - busy：单 O5 通道已被另一个会话占用；
 * - disabled：会话接入被停用（interaction.enabled=false）；
 * - unavailable：服务端依赖未就绪（core 插件缺席 / 交互桥未接入）。
 */
export const SESSION_ERROR_KINDS = ['unconfigured', 'unreachable', 'closed', 'busy', 'disabled', 'unavailable'] as const;
export type SessionErrorKind = (typeof SESSION_ERROR_KINDS)[number];

/**
 * 语音模型侧会话的准备阶段（session.state.backendPhase；active 语义不变——WS 连上即 active，阶段另报）：
 * - queued：网关排队中（session.queued / queue_update，网关约每 3 秒一条）；排队信息 queuePosition / queueLength /
 *   queueEstimatedWaitSeconds / queueTicketId 都是网关给了才带，客户端不猜；
 * - preparing：WS 已连上 / 已分配 worker，等 session.created（init 处理中，实测 4–25 秒）；
 * - ready：语音模型会话已建立（session.created，或已收到模型下行事件）。
 * 缺省 = 未知（老服务端 / 会话未建立或已结束），前端按 active 展示。
 */
export const SESSION_BACKEND_PHASES = ['queued', 'preparing', 'ready'] as const;
export type SessionBackendPhase = (typeof SESSION_BACKEND_PHASES)[number];

/** 会话状态快照（连接/静音/打断等状态变化时推送）。 */
export const sessionStateMessageSchema = z.object({
  type: z.literal('session.state'),
  active: z.boolean(),
  muted: z.boolean(),
  /** 刚发生打断（交互端据此清空本地播放队列 + 时间轴打标）。用户点打断与模型被插话让位都会发。 */
  interrupted: z.boolean().optional(),
  /** 被打断的助手回合序号（interrupted=true 时携带；浏览器丢弃该回合及更早回合的残留 audio.out）。 */
  interruptedTurn: z.number().int().nonnegative().optional(),
  startedAt: z.number().optional(),
  /** 链路不可用的说明（真实原因原样透出：未配置 / 连接失败 / 后端关闭…；优雅报错，不崩、不断连）。 */
  error: z.string().optional(),
  /** error 的类别（前端据此给「去设置 / 重试 / 看详情」动作；缺省=按 error 文案展示）。 */
  errorKind: z.enum(SESSION_ERROR_KINDS).optional(),
  /**
   * 出错的配置键（`<命名空间>.<键>`，如 `o5-adapter.decodingPolicy`）：errorKind=unconfigured 且原因落在某个具体字段上时携带
   * （v4 参考音频读不出来等），前端「去设置」据此深链到该字段、并把 error 原文作说明；缺省 = 未配置模型端点（backendWsUrl）。
   */
  errorField: z.string().min(1).optional(),
  /** 语音模型侧准备阶段（active=true 时携带，见 SESSION_BACKEND_PHASES；缺省=未知，按 active 展示）。 */
  backendPhase: z.enum(SESSION_BACKEND_PHASES).optional(),
  /**
   * 冷启动追帧（active=true 且有积压时携带；缺省 = 没有积压 / 老服务端）：session.created 到了、但等 created 期间的上行
   * 还压在 ACK 冷启动缓冲里（semantic-v5 实测 created 要 24–26 秒，created 后按每拍约 0.3 秒追 12–16 秒）。
   * - 追帧中：backendPhase 仍报 preparing（不对外宣布就绪），units = 还没送进模型的 unit 数（1 unit = 1 秒音频，
   *   ≈ 模型比实时晚几秒），etaSeconds = 按追帧速度估的剩余秒数（估不出不带）；追到 ≤1 拍即报 ready、不再带本字段；
   *   两个数服务端每秒算一次并平滑：只降不升（连续 3 秒估计都更大才回升，每秒最多 +1），其余状态帧原样带上次的值；
   * - 保底：就绪后最多等 20 秒（台账最慢一次追帧 16.3 秒），到点仍没追上也报 ready，同时带 lagging=true（后端比实时慢），
   *   之后 units 变化 ≥2 才改、追上了再清掉。只有会话开头那次就绪会追帧；会话切换（switching）不走这条。
   */
  catchUp: z
    .object({
      units: z.number().int().nonnegative(),
      etaSeconds: z.number().int().nonnegative().optional(),
      lagging: z.boolean().optional(),
    })
    .optional(),
  /** 单轮 init 切换期间暂停接收用户输入；客户端暂停采集和发送，不缓存回放。 */
  switching: z.boolean().optional(),
  modelGeneration: z.number().int().positive().optional(),
  contextUsage: z.object({
    tokens: z.number().int().nonnegative(),
    source: z.enum(['server', 'local-estimate']),
    textCounting: z.enum(['sdk', 'utf8-bytes']),
    initialTokens: z.number().int().nonnegative(),
  }).optional(),
  /** 网关排队位置（backendPhase=queued 且网关给了 position 时携带，从 1 数）。 */
  queuePosition: z.number().int().nonnegative().optional(),
  /** 网关队列里一共排着几个会话（含本会话；backendPhase=queued 且网关给了 queue_length 时携带）。 */
  queueLength: z.number().int().nonnegative().optional(),
  /**
   * 网关估计还要等多久（秒；backendPhase=queued 且网关给了 estimated_wait_s 时携带）。网关按在跑会话的平均时长估算、
   * 约 10 秒重算一次，只作参考；0 = 网关估不出（没有可参照的在跑会话），界面不显示。
   */
  queueEstimatedWaitSeconds: z.number().nonnegative().optional(),
  /** 网关排队编号（session.queued 的 ticket_id，如 q_befaa6ff4f44；排障 / 对照网关管理页的队列用）。 */
  queueTicketId: z.string().min(1).optional(),
  /** 会话在 core 侧的 task-session id（SessionsPage 详情联动）。 */
  sessionId: z.string().optional(),
  /**
   * 本代 O5 连接的 W3C trace id（握手 traceparent 的中间 32 hex；监控页 / Grafana 用同一 id）。
   * 没有握手 traceparent（mock 回路 / 老服务端）时不带。换代（媒体切换 / 记忆延续）后是新连接的 id。
   */
  traceId: z.string().regex(/^$|^[0-9a-f]{32}$/).optional(),
  /**
   * 本会话当前这代连接的媒体模式（一条 O5 连接内 init 定死）：video=每 unit 必须带帧；
   * audio=上行的视频帧不进模型（前端据此给「切换到视频会话」——control media.video.on 经会话切换换一代 video 连接，
   * 切换完成后的 session.state 带新值）。会话未建立（如报错拒绝）时不携带（undefined=未知，前端不做提示）。
   */
  mediaMode: z.enum(['audio', 'video']).optional(),
  /** Fixed outbound geometry accepted by Core. Absent for automatic sizing. */
  visualPlan: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  /** 本会话工具调用（FC Duplex）是否生效（session.start.fc 回显；缺省=开）。 */
  fcEnabled: z.boolean().optional(),
  /** 本会话记忆空间（session.start.memoryNamespace 回显；缺省=共同记忆）。 */
  memoryNamespace: z.string().optional(),
  /** 文本通道是否可用（方言支持 input.standalone 才 true：gpt-live；semantic-v5 另要求本会话工具调用开着）。 */
  textChannel: z.boolean().optional(),
  /** 本会话是否把用户完整文字经 Fork 提供给后台。 */
  fullTextShared: z.boolean().optional(),
  /** 会话标题（自动起名 / 用户改名后随 session.state 下发）。 */
  title: z.string().optional(),
  /**
   * 本回路的 Agent 运行模式（评测 / 运行档位，core eval-profiles）：full=全量；frontend-only=只靠前台模型、后台硬拒；
   * duplex-only=纯双工（fc=false、无工具面）。浏览器日常会话恒为 full；老服务端不带。
   */
  agentMode: z.enum(['full', 'frontend-only', 'duplex-only']).optional(),
  /**
   * 本场会话的音色（只有 semantic-v5 会话带；会话开始时定下，之后每一代连接沿用）：id（'' = 跟随模型设置）/ 名字 /
   * 模型服务回报的核对结果 check（ok / replaced / unreported，见 voice.ts sessionVoiceStateSchema）。老服务端不带。
   */
  voice: sessionVoiceStateSchema.optional(),
  /**
   * 发起会话的界面（session.start.options.surface 原样回报）：'coding' = coding 前台（apps/coding-web）；'desktop' = CPM-o Desktop 的继续对话入口；普通管理界面 / 桌宠缺省。
   * wire 台账据此给会话列表标界面（GET /wire/sessions 的 surface）。老服务端不带。
   */
  surface: z.enum(SESSION_SURFACES).optional(),
});
export type SessionStateMessage = z.infer<typeof sessionStateMessageSchema>;

/**
 * 会话归属（docs/desktop-pet.md §8）：admin-server session bridge 按 /ws/interaction 各连接的下行 session.state 汇总——
 * 任一连接 active 即 active，sessionId / title / startedAt 取最近一次进入 active 的那条连接（startedAt 帧里没带时取该连接建立的时刻）；
 * 连接关闭（或上行 session.end）即视为该连接已结束。active=false 时不带其余字段。
 * 推送：管理 WS `/ws` 帧 `{ type: WS_MSG_INTERACTION_STATE, data }`（汇总值变化才推）；当前值：GET /api/v1/interaction/live。
 * 桌宠页据此在「会话由主面板持有」时不抢着开第二个会话（单 O5 通道红线）。
 */
export const interactionLiveStateSchema = z.object({
  active: z.boolean(),
  sessionId: z.string().optional(),
  title: z.string().optional(),
  startedAt: z.number().optional(),
  /**
   * 持有连接的 wire 台账会话号（`interaction-<ts>-<n>`）：非持有窗口「跟随」会话时按它回灌 / 增量补帧
   * （GET /wire/events?sessionId&sinceOrdinal）。老服务端 / 没接 bridge 时缺省。
   */
  wireSessionId: z.string().optional(),
  /**
   * 该会话最近一帧的序号（= 台账 ordinal；台账关闭时退化为连接内自增）：跟随方据此判断本地视图落后多少
   * （seq 变化不触发 interaction.state 推送，只随快照 / 推送时的当前值带出）。
   */
  seq: z.number().int().nonnegative().optional(),
  /** 持有连接的会话是哪个界面发起的（session.state.surface；原管理界面 / 桌宠 / 老服务端缺省）。 */
  surface: z.enum(SESSION_SURFACES).optional(),
});
export type InteractionLiveState = z.infer<typeof interactionLiveStateSchema>;

/** 后台需要用户回应（授权 / 提问）：会话舱上方弹卡；同一 prompt 只推一次。 */
export const promptRequestMessageSchema = z.object({
  type: z.literal('prompt.request'),
  prompt: userPromptSchema,
});
export type PromptRequestMessage = z.infer<typeof promptRequestMessageSchema>;

/** 该请求已关闭（回应 / 超时 / 任务取消）：前端出队。 */
export const promptClosedMessageSchema = z.object({
  type: z.literal('prompt.closed'),
  promptId: z.string().min(1),
  reason: z.enum(['answered', 'expired', 'cancelled']),
});
export type PromptClosedMessage = z.infer<typeof promptClosedMessageSchema>;

/** 服务端按需请求浏览器定位；浏览器权限弹窗只会由该帧触发。 */
export const clientLocationRequestMessageSchema = z.object({
  type: z.literal('client.location.request'),
  requestId: z.string().min(1),
  timeoutMs: z.number().int().positive(),
});
export type ClientLocationRequestMessage = z.infer<typeof clientLocationRequestMessageSchema>;

/**
 * 服务端请求持有窗口打开一个网址（前台 open_url 工具）：桌面版走 /app/open-external 交系统默认浏览器，
 * 浏览器端开新标签页。只发给持有窗口（旁观窗口不开——见 INTERACTION_OBSERVER_FRAME_TYPES）。
 */
export const clientOpenUrlRequestMessageSchema = z.object({
  type: z.literal('client.open_url.request'),
  requestId: z.string().min(1),
  url: z.string().min(1).max(2_048),
  timeoutMs: z.number().int().positive(),
});
export type ClientOpenUrlRequestMessage = z.infer<typeof clientOpenUrlRequestMessageSchema>;

/**
 * 服务端请求持有窗口拍一张照片（前台 take_photo 工具）：delaySeconds > 0 时界面先倒计时再拍。
 * 只发给持有窗口（旁观窗口没有摄像头——见 INTERACTION_OBSERVER_FRAME_TYPES）。
 */
export const clientPhotoRequestMessageSchema = z.object({
  type: z.literal('client.photo.request'),
  requestId: z.string().min(1),
  delaySeconds: z.number().int().min(0).max(10),
  timeoutMs: z.number().int().positive(),
});
export type ClientPhotoRequestMessage = z.infer<typeof clientPhotoRequestMessageSchema>;

/**
 * 拍好了一张照片（服务端存好后发给持有窗口；不进旁观白名单——只有持有窗口有摄像头、会拍照）。
 * 界面据此刷新照片列表（对话流内联、成果页）并放一句提示；照片本体走 GET /photos/:id/image。
 */
export const photoTakenMessageSchema = z.object({
  type: z.literal('photo.taken'),
  photo: photoInfoSchema,
  ts: z.number(),
});
export type PhotoTakenMessage = z.infer<typeof photoTakenMessageSchema>;

/**
 * 展示卡片下行帧（前台 show_card 转发）：小脑挑时机把一张已备好的卡片推到界面上。
 * 与 delegation.message 上挂的 card 是两条路——那条是后台工具结果直出，这条由模型主动触发。
 * delegationId 可缺省：show_card 不一定挂在某个后台任务上（模型也可展示自有内容）。
 */
export const delegationCardMessageSchema = z.object({
  type: z.literal('delegation.card'),
  delegationId: z.string().min(1).optional(),
  /** 展示卡片（show_card 转发；渲染前再经 coerceCard 归一化防御）。 */
  card: safeCardSchema,
  /** 卡片产生/转发的 ReAct 轮次。 */
  iteration: z.number().int().nonnegative().optional(),
  ts: z.number(),
});
export type DelegationCardMessage = z.infer<typeof delegationCardMessageSchema>;

/**
 * 交互卡片更新下行帧（bridge → 浏览器）：后台处理 card.event 点选后下发的"新卡片"。
 * 卡片是后台动态生成的（下钻/筛选/详情、澄清反馈）——前端只负责替换容器内当前卡；
 * cardId/eventId 与上行对齐，浏览器据此识别是"哪张卡的哪个交互"的回应。不进 MiniCPM-o 5.5。
 */
export const cardUpdateMessageSchema = z.object({
  type: z.literal('card.update'),
  cardId: z.string().min(1).optional(),
  eventId: z.string().min(1).optional(),
  card: safeCardSchema,
  ts: z.number(),
});
export type CardUpdateMessage = z.infer<typeof cardUpdateMessageSchema>;

/**
 * 前台工具调用（O5 自己调的 web_search / calculate / get_current_time …，不含 delegate_task——委派走 delegation.*）。
 * 只在 coding 前台会话（session.start.surface='coding'）下发：开始一帧 running，收尾一帧终态；同一 toolCallId 后到的覆盖先到的。
 * recovered = 模型写坏了调用格式被语音模型服务端作废，CPM-o 照样执行并经 standalone 通知把结果补给它（只对无参数工具）。
 */
export const FOREGROUND_TOOL_STATUSES = ['running', 'done', 'failed', 'aborted', 'recovered'] as const;
export type ForegroundToolStatus = (typeof FOREGROUND_TOOL_STATUSES)[number];
export const foregroundToolMessageSchema = z.object({
  type: z.literal('foreground.tool'),
  toolCallId: z.string().min(1),
  name: z.string(),
  status: z.enum(FOREGROUND_TOOL_STATUSES),
  /** 参数摘要（JSON 原文截断，≤200 字）。 */
  args: z.string().optional(),
  /** 结果摘要（≤200 字）。 */
  result: z.string().optional(),
  /** 失败 / 作废原因（≤200 字）。 */
  reason: z.string().optional(),
  ts: z.number(),
});
export type ForegroundToolMessage = z.infer<typeof foregroundToolMessageSchema>;

export const interactionServerMessageSchema = z.discriminatedUnion('type', [
  unitTickMessageSchema,
  audioOutMessageSchema,
  transcriptDeltaMessageSchema,
  transcriptPartialMessageSchema,
  transcriptThinkMessageSchema,
  delegationUpdateMessageSchema,
  delegationMessageSchema,
  delegationCardMessageSchema,
  // 前台委派动作（对话流小标记；只描述动作，状态仍走 delegation.update）
  delegationActionMessageSchema,
  sessionStateMessageSchema,
  promptRequestMessageSchema,
  promptClosedMessageSchema,
  clientLocationRequestMessageSchema,
  clientOpenUrlRequestMessageSchema,
  clientPhotoRequestMessageSchema,
  photoTakenMessageSchema,
  cardUpdateMessageSchema,
  // 大段内容卡片（大段代码/文件编辑/长文）：与 card.update 并列的独立帧，
  // 不改 delegation.card 的既有语义——两条通路并存（飞书需求 2026-09-14）。
  contentBlockMessageSchema,
  // 会话切换状态（记忆压缩 / 换代进度）：独立帧，不塞 session.state（见 protocol/rotation.ts）。
  sessionRotationMessageSchema,
  // 前台工具调用（只在 coding 前台会话下发）
  foregroundToolMessageSchema,
  // 桌宠 CUA 模式 o5 路线：委派的规划 / 逐步执行进度（与 /ws/cua 下行同一形状，见 protocol/cua.ts）
  cuaEventSchema,
]);
export type InteractionServerMessage = z.infer<typeof interactionServerMessageSchema>;

/** 下行音频缺省采样率（audio.out 未携带 sampleRate 时使用）。 */
export const INTERACTION_AUDIO_OUT_SAMPLE_RATE = OUTPUT_SAMPLE_RATE;

// ─────────────────────────────────────────────────────────────
// 非持有窗口跟随（docs/desktop-pet.md §8）：管理 WS `/ws` 广播的交互帧
// ─────────────────────────────────────────────────────────────

/**
 * 会广播给旁观窗口的下行帧白名单（桌宠 ⇄ 对话页信息同步的设计口径 §4.1）：
 * 只带「看得见的状态」——时间轴 / 转写 / 思考 / 会话状态 / 委派（含前台委派动作）/ 卡片 / 内容块。
 * **排除** audio.out（音频只给持有者播放）、prompt.*（授权 / 提问另有管理 WS prompt.event 通道）、
 * client.location.request / client.open_url.request / client.photo.request（定位、打开网址与拍照都只能由持有窗口回应）。与 interactionObserverFrameSchema 必须同步。
 */
export const INTERACTION_OBSERVER_FRAME_TYPES = [
  'unit.tick',
  'transcript.delta',
  'transcript.partial',
  'transcript.think',
  'session.state',
  'delegation.update',
  'delegation.message',
  'delegation.card',
  'delegation.action',
  'content.block',
  'card.update',
] as const;
export type InteractionObserverFrameType = (typeof INTERACTION_OBSERVER_FRAME_TYPES)[number];

/** 白名单帧的 schema（interactionServerMessageSchema 的子集）。 */
export const interactionObserverFrameSchema = z.discriminatedUnion('type', [
  unitTickMessageSchema,
  transcriptDeltaMessageSchema,
  transcriptPartialMessageSchema,
  transcriptThinkMessageSchema,
  sessionStateMessageSchema,
  delegationUpdateMessageSchema,
  delegationMessageSchema,
  delegationCardMessageSchema,
  delegationActionMessageSchema,
  contentBlockMessageSchema,
  cardUpdateMessageSchema,
]);
export type InteractionObserverFrame = z.infer<typeof interactionObserverFrameSchema>;

/** 一帧下行消息是否在旁观白名单内（session bridge 据此决定要不要经管理 WS 广播）。 */
export function isObserverFrame(message: InteractionServerMessage): message is InteractionObserverFrame {
  return (INTERACTION_OBSERVER_FRAME_TYPES as readonly string[]).includes(message.type);
}

/**
 * 管理 WS `/ws` 帧 `{ type: WS_MSG_INTERACTION_FRAME, data: InteractionFrameMessage }`：
 * 持有连接每下发一帧白名单消息，session bridge 就把它连同台账会话号与序号广播给全部管理 WS 客户端。
 * - wireSessionId：持有连接的台账会话号（与 InteractionLiveState.wireSessionId 同一个）；
 * - sessionId：core 会话号（持有连接的 session.state 带了才有）；
 * - seq：会话内单调递增（= 台账 ordinal，可直接做 GET /wire/events?sinceOrdinal 的游标；台账关闭时连接内自增）。
 * 跟随方只吃 seq 大于本地的帧，重复 / 乱序旧帧丢弃；落后太多就按 seq 增量补帧或整体重放快照。
 */
export const interactionFrameMessageSchema = z.object({
  wireSessionId: z.string().min(1),
  sessionId: z.string().optional(),
  seq: z.number().int().nonnegative(),
  frame: interactionObserverFrameSchema,
});
export type InteractionFrameMessage = z.infer<typeof interactionFrameMessageSchema>;
