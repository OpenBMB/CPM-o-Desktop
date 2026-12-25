/**
 * O5 Semantic 事件模型（zod schema + TS 类型；semantic-v5 使用本事件模型）。
 *
 * 参考：Go 版 internal/o5runtime/adapter.go（prepare shape）
 *      docs/cpm模型定义文档（duplex tool-calling / special token 结构）。
 */
import { z } from 'zod';
import { SP_TOKEN_VALUES } from './sp-tokens';

// ─────────────────────────────────────────────────────────────
// system.segments / system.tools（v3 init 容器）
// ─────────────────────────────────────────────────────────────

/** 服务端可读的音频引用（v3 只接受 path，拒绝一切 base64 voice）。 */
export const audioPathRefSchema = z.object({
  source: z.literal('path'),
  file_path: z.string().min(1),
});
export type AudioPathRef = z.infer<typeof audioPathRefSchema>;

/** 音频引用（历史兼容类型）：WAV 文件整体（含 RIFF 头）base64。 */
export const audioBase64WavRefSchema = z.object({
  source: z.literal('base64'),
  format: z.literal('wav'),
  data: z.string().min(1),
});
export type AudioBase64WavRef = z.infer<typeof audioBase64WavRefSchema>;
/** Compatibility name used by the initial memory prewarming implementation. */
export const audioBase64RefSchema = audioBase64WavRefSchema;

/** init 里的音频引用（历史兼容类型）。 */
export const audioRefSchema = z.discriminatedUnion('source', [audioPathRefSchema, audioBase64WavRefSchema]);
export type AudioRef = z.infer<typeof audioRefSchema>;

export const systemTextSegmentSchema = z.object({
  kind: z.literal('text'),
  text: z.string(),
});

export const systemAudioSegmentSchema = z.object({
  kind: z.literal('audio'),
  audio: audioRefSchema,
});

/** segments 布局是 checkpoint 训练属性：sysalign=[shell, ref audio, task]，task_only=[task]。 */
export const systemSegmentSchema = z.discriminatedUnion('kind', [
  systemTextSegmentSchema,
  systemAudioSegmentSchema,
]);
export type SystemSegment = z.infer<typeof systemSegmentSchema>;

/** OpenAI function-calling 形状的工具定义（顺序按训练顺序重排后放入 system.tools）。 */
export const toolDefinitionSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    /** 训练侧 tool_description 里 delegate_task 写的是 `"strict": null`（原样透传），所以允许 null。 */
    strict: z.boolean().nullable().optional(),
    parameters: z.record(z.unknown()).optional(),
  }),
});
export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;

// ─────────────────────────────────────────────────────────────
// 客户端 → 服务端事件
// ─────────────────────────────────────────────────────────────

/**
 * semantic-v5 init：prompt/tools 进 system 容器。
 */
export const sessionInitEventSchema = z.object({
  type: z.literal('session.init'),
  protocol_version: z.literal('5'),
  input_mode: z.enum(['audio', 'omni']).optional(),
  max_slice_nums: z.number().int().min(1).max(4).optional(),
  checkpoint_profile_id: z.string().min(1).optional(),
  mode: z.string().default('full_duplex'),
  fc_duplex: z.boolean(),
  generate_audio: z.boolean(),
  system: z.object({
    segments: z.array(systemSegmentSchema),
    tools: z.array(toolDefinitionSchema),
  }),
  /** 历史可选字段（语义模型 v5 不上传参考音频）。 */
  tts_prompt_audio: audioRefSchema.optional(),
  /** 默认不发 config/unit_policy，仅显式配置时透传。 */
  config: z.record(z.unknown()).optional(),
  unit_policy: z.record(z.unknown()).optional(),
});
export type SessionInitEvent = z.infer<typeof sessionInitEventSchema>;

/** input.append 的 input 容器（FC runtime 只读 message.input，input_id 必须在容器内）。 */
export const inputPayloadSchema = z.object({
  /** base64 float32 LE，16kHz mono，恰好 1 秒（unit）。semantic-v5 wire 上改名 audio_base64 + sample_rate:16000（codec 负责）。 */
  audio: z.string(),
  input_id: z.string().min(1),
  force_listen: z.boolean().optional(),
  max_slice_nums: z.number().int().positive().optional(),
  /** video 模式：每 unit 只附最后一帧。 */
  video_frames: z.array(z.string()).optional(),
});
export type InputPayload = z.infer<typeof inputPayloadSchema>;

export const inputAppendEventSchema = z.object({
  type: z.literal('input.append'),
  input_id: z.string().min(1),
  input: inputPayloadSchema,
});
export type InputAppendEvent = z.infer<typeof inputAppendEventSchema>;

/**
 * standalone 文字的来源（方言据此选 wire 帧；缺省 = typed）：
 * - typed：用户在文本框里键入的话（gpt-live → session.instructions.append「像用户说了这句一样回应」）；
 * - prompt：后台提问 / 授权提醒，要念给用户（gpt-live → session.commentary.append，delegation_id=null，会被转述）；
 * - progress：后台进度（gpt-live → session.thinking.append，只进上下文、不念）；
 * - notice：后台无管道通知（任务在没有前台管道时收尾 / 规则闸 speak 反射弧 / 新会话开场的后台回顾；
 *   gpt-live → session.commentary.append，会被转述念出）。
 * semantic-v5 统一编码成 input.standalone_event，来源只进 event_id 前缀（`<origin>-<seq>`，排障用；
 * 实测模型会把进度事件也念出来）。
 * 任何来源都只在 `o5-adapter.standaloneEnabled` 打开且方言支持时上 wire（o5-adapter.textChannelSupported）。
 */
export const STANDALONE_ORIGINS = ['typed', 'prompt', 'progress', 'notice'] as const;
export type StandaloneOrigin = (typeof STANDALONE_ORIGINS)[number];

/** 大脑/总线兜底消息注入小脑上下文（standalone event frame）。 */
export const inputStandaloneEventSchema = z.object({
  type: z.literal('input.standalone'),
  text: z.string().min(1),
  origin: z.enum(STANDALONE_ORIGINS).optional(),
  event_id: z.string().min(1).optional(),
});
export type InputStandaloneEvent = z.infer<typeof inputStandaloneEventSchema>;

/**
 * 打断当前口播（内部事件）：用户点了打断。O5 semantic-v5 的打断是下一拍 unit 带 force_listen，
 * 这条事件编码为 null 不上 wire；没有 unit 级 force_listen 的方言（gpt-live）编码成一条系统级指示让模型立刻停下。
 */
export const inputInterruptEventSchema = z.object({
  type: z.literal('input.interrupt'),
});
export type InputInterruptEvent = z.infer<typeof inputInterruptEventSchema>;

/**
 * 会话内动态工具定义更新。
 *
 * 这是输入事件，不是工具结果：后端收到后应原子更新当前 session 的工具定义索引，
 * 并把 registered/unregistered 事实注入下一拍 input_event_slot。这样模型无需重建
 * 浏览器会话即可直接调用新工具名。
 */
export const inputToolDefinitionEventSchema = z.object({
  type: z.literal('input.tool_definition'),
  action: z.enum(['upsert', 'remove']),
  tool: toolDefinitionSchema,
});
export type InputToolDefinitionEvent = z.infer<typeof inputToolDefinitionEventSchema>;

/** 小结果原子回填（≤ TOOL_RESULT_MAX_BYTES 的可口播结论）。 */
export const inputToolResultEventSchema = z.object({
  type: z.literal('input.tool_result'),
  tool_call_id: z.string().min(1),
  result: z.string(),
});
export type InputToolResultEvent = z.infer<typeof inputToolResultEventSchema>;

/** 大结果流式切片回填。 */
export const inputToolResultDeltaEventSchema = z.object({
  type: z.literal('input.tool_result.delta'),
  tool_call_id: z.string().min(1),
  delta: z.string(),
});
export type InputToolResultDeltaEvent = z.infer<typeof inputToolResultDeltaEventSchema>;

export const inputToolResultDoneEventSchema = z.object({
  type: z.literal('input.tool_result.done'),
  tool_call_id: z.string().min(1),
});
export type InputToolResultDoneEvent = z.infer<typeof inputToolResultDoneEventSchema>;

export const o5ClientEventSchema = z.discriminatedUnion('type', [
  sessionInitEventSchema,
  inputAppendEventSchema,
  inputStandaloneEventSchema,
  inputInterruptEventSchema,
  inputToolDefinitionEventSchema,
  inputToolResultEventSchema,
  inputToolResultDeltaEventSchema,
  inputToolResultDoneEventSchema,
]);
export type O5ClientEvent = z.infer<typeof o5ClientEventSchema>;

// ─────────────────────────────────────────────────────────────
// 服务端 → 客户端事件（语义翻译层）
// ─────────────────────────────────────────────────────────────

/** sp_tokens：只存不作为控制依据（协议红线）。 */
export const spTokenSchema = z.enum(
  SP_TOKEN_VALUES as [string, ...string[]],
);

/** spoken lane 增量文本（TTS 轨）。 */
export const responseSpokenDeltaEventSchema = z.object({
  type: z.literal('response.spoken.delta'),
  text: z.string(),
  unit_index: z.number().int().nonnegative().optional(),
  /** 审计用途，只存不用。 */
  sp_tokens: z.array(spTokenSchema).optional(),
  audio: z.string().optional(),
  /** 模型侧自带 metrics 附着字段（schema.md §5.4），原样入库，不作控制依据。 */
  metrics: z.record(z.unknown()).optional(),
});
export type ResponseSpokenDeltaEvent = z.infer<typeof responseSpokenDeltaEventSchema>;

/** 只有 reason==='turn_eos' 才结束回合；slot_eos 仅为 unit 内 slice 结束。
 * 真机（MiniCPM-o-Demo@cjp/o5-fc-dev py_backend/fc_duplex_runtime.py `_emit_spoken()`）
 * 每 unit 必发一条 spoken.end，reason 还包括 listen（本 unit 在听）/
 * tts_pad / slot_end（unit 内 slice 收束，speak 延续）。 */
export const spokenEndReasonSchema = z.enum(['turn_eos', 'slot_eos', 'listen', 'tts_pad', 'slot_end']);
export type SpokenEndReason = z.infer<typeof spokenEndReasonSchema>;

export const responseSpokenEndEventSchema = z.object({
  type: z.literal('response.spoken.end'),
  reason: spokenEndReasonSchema,
  unit_index: z.number().int().nonnegative().optional(),
  /** 模型侧 metrics 附着字段（schema.md §5.4）。 */
  metrics: z.record(z.unknown()).optional(),
});
export type ResponseSpokenEndEvent = z.infer<typeof responseSpokenEndEventSchema>;

/** non-spoken lane：tool_call 三段式 begin/delta/done → args.begin/delta/raw。 */
export const responseToolCallBeginEventSchema = z.object({
  type: z.literal('response.tool_call.begin'),
  tool_call_id: z.string().min(1),
  name: z.string().min(1),
});
export type ResponseToolCallBeginEvent = z.infer<typeof responseToolCallBeginEventSchema>;

export const responseToolCallDeltaEventSchema = z.object({
  type: z.literal('response.tool_call.delta'),
  tool_call_id: z.string().min(1),
  args_delta: z.string(),
});
export type ResponseToolCallDeltaEvent = z.infer<typeof responseToolCallDeltaEventSchema>;

export const responseToolCallDoneEventSchema = z.object({
  type: z.literal('response.tool_call.done'),
  tool_call_id: z.string().min(1),
  name: z.string().min(1),
  /** 完整原始参数串（tool serializer payload）。 */
  args_raw: z.string(),
  /** 模型侧 metrics 附着字段（schema.md §5.4）。 */
  metrics: z.record(z.unknown()).optional(),
});
export type ResponseToolCallDoneEvent = z.infer<typeof responseToolCallDoneEventSchema>;

/**
 * 工具调用被放弃（内部归一事件，非 wire 帧型）。wire 有两种形态都译成它：
 * - `response.tool_call.abort {tool_call_id}`（duplex-tool-calling.md §4.4）；
 * - 真机 `response.tool_call.done` 错误帧（`_emit_close_for_span()`：带 error 无 call——
 *   error='aborted' 是模型放弃，其余是参数流解析失败，如 incomplete_bpe_at_stream_end）。
 * stage：args=参数流未闭合就放弃（MUST NOT 执行、不要求回填）；
 *        executing=完整调用已检出（可能已在执行）之后的取消请求，能否取消由工具决定。
 */
export const TOOL_CALL_ABORT_STAGES = ['args', 'executing'] as const;
export type ToolCallAbortStage = (typeof TOOL_CALL_ABORT_STAGES)[number];

export const responseToolCallAbortedEventSchema = z.object({
  type: z.literal('response.tool_call.aborted'),
  tool_call_id: z.string().min(1),
  stage: z.enum(TOOL_CALL_ABORT_STAGES),
  /** wire 原因原文：'aborted'（模型放弃）或解析失败原因。 */
  reason: z.string(),
  /** 来源帧型：abort=response.tool_call.abort；done_error=response.tool_call.done 错误帧。 */
  source: z.enum(['abort', 'done_error']),
  /** 从已收到的参数流尽力解析出的工具名（真机 begin 不带名字；解析不到不携带）。 */
  name: z.string().optional(),
  unit_index: z.number().int().nonnegative().optional(),
});
export type ResponseToolCallAbortedEvent = z.infer<typeof responseToolCallAbortedEventSchema>;

/**
 * non-spoken lane 思考流（duplex-tool-calling.md §4.2）：begin/delta/end 无 id，
 * 同一 session 同一时刻至多一个 active think；delta 按接收顺序拼接。
 */
export const responseThinkBeginEventSchema = z.object({
  type: z.literal('response.think.begin'),
  unit_index: z.number().int().nonnegative().optional(),
});
export type ResponseThinkBeginEvent = z.infer<typeof responseThinkBeginEventSchema>;

export const responseThinkDeltaEventSchema = z.object({
  type: z.literal('response.think.delta'),
  delta: z.string(),
  unit_index: z.number().int().nonnegative().optional(),
});
export type ResponseThinkDeltaEvent = z.infer<typeof responseThinkDeltaEventSchema>;

export const responseThinkEndEventSchema = z.object({
  type: z.literal('response.think.end'),
  unit_index: z.number().int().nonnegative().optional(),
});
export type ResponseThinkEndEvent = z.infer<typeof responseThinkEndEventSchema>;

/** Optional O5 telemetry on existing created/committed frames. */
export const o5ContextUsageSchema = z.object({
  /** Actual KV position, including the created-session base. */
  llm_position: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  /** Actual allocated cache width, not a model-name-derived limit. */
  llm_cache_len: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).refine(({ llm_position, llm_cache_len }) => llm_position === undefined || llm_cache_len === undefined || llm_position <= llm_cache_len,
  { message: 'llm_position exceeds llm_cache_len', path: ['llm_position'] });
export type O5ContextUsage = z.infer<typeof o5ContextUsageSchema>;

/** v3 流控 ACK：优先匹配 input_id，缺失回退 unit_index 重建。 */
export const responseUnitCommittedEventSchema = z.object({
  type: z.literal('response.unit.committed'),
  input_id: z.string().optional(),
  unit_index: z.number().int().nonnegative().optional(),
  /** 模型侧 metrics 附着字段（schema.md §5.4）。 */
  metrics: z.record(z.unknown()).optional(),
  /** Optional sidecar also carried by session.created on the existing lifecycle channel. */
  context_usage: o5ContextUsageSchema.optional(),
});
export type ResponseUnitCommittedEvent = z.infer<typeof responseUnitCommittedEventSchema>;

/** unit 处理起点（真机 fc_duplex_runtime.py `_emit_unit_input_events()`）：
 * tool_events 是本 unit prefill 实际消化的工具事件归属台账
 * （type='tool_result' 表示回填已进上下文；'tool_started'/'started' 为
 * 工具启动握手标记——上层据此确认回填/启动被模型消费）。 */
export const responseUnitStartedEventSchema = z.object({
  type: z.literal('response.unit.started'),
  input_id: z.string().nullable().optional(),
  unit_index: z.number().int().nonnegative(),
  tool_events: z.array(
    z.object({ type: z.string(), tool_call_id: z.string() }),
  ),
  /**
   * semantic-v5：本 unit prefill 消化掉的 input.standalone_event 回执（`[{event_id}]`，实测在发出后的下一 unit 出现）。
   * 预热交接用 event_id 关联消费确认，再等待同 unit committed；v3 下行没有这个字段。
   */
  standalone_events: z.array(z.object({ event_id: z.string() })).optional(),
});
export type ResponseUnitStartedEvent = z.infer<typeof responseUnitStartedEventSchema>;

/** non-spoken lane 终止（真机 `_emit_non_spoken_end()`：每 unit 唯一一条）。 */
export const responseNonSpokenEndEventSchema = z.object({
  type: z.literal('response.non_spoken.end'),
  unit_index: z.number().int().nonnegative(),
  reason: z.enum(['eos', 'no_action', 'budget_reached']),
});
export type ResponseNonSpokenEndEvent = z.infer<typeof responseNonSpokenEndEventSchema>;

// Occupancy normalized by CPM-o Desktop from plain output frames; this event is NOT an ACK.
export const responseContextUsageEventSchema = z.object({
  type: z.literal('response.context.usage'),
  input_id: z.string().optional(),
  metrics: z.record(z.unknown()),
  boundary: z.boolean(),
});

export const o5ServerEventSchema = z.discriminatedUnion('type', [
  responseContextUsageEventSchema,
  responseSpokenDeltaEventSchema,
  responseSpokenEndEventSchema,
  responseToolCallBeginEventSchema,
  responseToolCallDeltaEventSchema,
  responseToolCallDoneEventSchema,
  responseToolCallAbortedEventSchema,
  responseThinkBeginEventSchema,
  responseThinkDeltaEventSchema,
  responseThinkEndEventSchema,
  responseUnitCommittedEventSchema,
  responseUnitStartedEventSchema,
  responseNonSpokenEndEventSchema,
]);
export type O5ServerEvent = z.infer<typeof o5ServerEventSchema>;

export type O5Event = O5ClientEvent | O5ServerEvent;
