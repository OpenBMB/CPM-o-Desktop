/**
 * 设置 › 模型与端点 › 「已配置列表」的纯函数层（无 React；ModelListPane / SavedModelList / ModelEntryEditor 与单测共用）。
 *
 * 用户反馈 10-10：「模型与端点部分不要铺开几个选项，改为一级菜单显示设置好的可选列表，可以增加或修改，新增 / 修改是二级菜单」。
 * 数据落在两个 json 配置键（整数组覆盖写入；核心代码不读它们，「使用」时由前端把条目字段写进运行键）：
 * - o5-adapter.savedEndpoints：SavedVoiceEndpoint[]（名称 / 服务商预设 / WS 地址 / Token / 协议 / 配方快照；GPT-Live 条目另有模型名 / 音色）；
 * - brain.savedModels：SavedBrainModel[]（名称 / 服务商预设 / 端点 / 模型名 / API Key）。
 * 类型在此本地声明（与 @cpmo/protocol saved-models.ts 的 zod schema 同形）：协议包是 CJS，前端对它只做 type-only 导入（零运行时依赖），
 * 所以「能不能原样写回」的结构校验（storableSavedItem）这里有一份字面副本，单测与协议包逐项对照；
 * 「这条记录是不是账户提供方代管的选择」一律问 ext/account 的 isManagedActiveId（本模块不认识任何提供方自己的 id 形状）。
 *
 * 口径：
 * - 「使用中」（12-01 起）：先看 activeEntryId（o5-adapter / brain 的同名键，「使用」时与运行键同一次 PUT 写入）——记的是哪条就是哪条，唯一；
 *   记录是账户提供方代管的来源（见 ext/account 的 isManagedActiveId）→ 自定义列表里没有条目使用中；没记录 / 记录的条目已删 / 运行键被别处改得
 *   与它对不上 → 才按运行键回退比对（前台比 WS 地址（endpointKey 口径：忽略查询串与末尾斜杠）+ 协议归属（gpt-live / MiniCPM-o 5.5），GPT-Live 另比
 *   liveModel / liveVoice；后台比端点 + 模型名），多条命中时取最近使用 / 更新的那条（entryRecency），保证每个分区最多一条；
 * - 列表显示顺序（orderEntries）：使用中置顶，其余按最近使用 / 更新时间降序，同值保持存储顺序；存储顺序不动（新条目追加到末尾）；
 * - 「使用」只写条目里有定义且非空的键：条目没 Token / Key 时不写 backendToken / apiKey，保留运行键现值；
 *   例外一是 checkpointProfileId（MiniCPM-o 5.5）：条目没钉 profile 时写空串 = 跟随部署（session.init 不带 checkpoint_profile_id，部署按启动时注册的
 *   Checkpoint Profile 走）。沿用上一个端点的 profile 会被别的部署拒掉（10-10：o5-0930… 发给 family10 部署 → conflicts with Checkpoint Profile value）；
 *   例外二是 dialect：总是写（MiniCPM-o 5.5 条目写 semantic-v5，GPT-Live 写 gpt-live）——否则从 GPT-Live 切回 MiniCPM-o 5.5 会停在 gpt-live 协议；
 * - 端点级设置与配方快照（10-13；ENTRY_SETTING_FIELDS）：tlsInsecureSkipVerify（MiniCPM-o 5.5 / GPT-Live，端点属性）/
 *   standaloneEnabled / systemSegments / unitPolicy / decodingPolicy（只 MiniCPM-o 5.5），字段名 = 运行键名。存没存按「有没有这个键」判、不按非空判：
 *   `[]` = 无壳、`{}` = 跟随部署、`false` = 校验证书都是值，照存照写（覆盖上一个端点留下的壳 / unit 策略 / 跳过校验）；壳文本段原样不 trim
 *   （训练壳段尾的换行是壳的一部分）。parse / normalize / 运行键读取 / 「使用」都走 endpointSettingsOf 一条路。老条目没有这几项，「使用」照旧不动，
 *   编辑器里 TLS / standalone 是三态（沿用当前 = 不存 / 两个明确值）；新条目默认明确存（TLS 校验证书，semantic-v5 时 standalone 开）；
 * - 条目使用中时编辑器能「记下当前配方」（runtimeRecipeOf），把当前运行的壳 / unit 策略 / 解码策略快照进条目；
 * - 首次迁移：列表为空且运行键已配置（前台 backendWsUrl 非空；后台端点非占位且模型名非空）→ 自动生成一条「当前配置」，
 *   token / key 留空（describe 返回的是脱敏形态，拿不到明文），checkpoint profile 不快照（跟随部署）、配方（两个音频 / 壳 / unit 策略，v4 另有解码策略
 *   与 standalone）与 TLS 快照现值；运行协议是 gpt-live 时导成 GPT-Live 条目（带 liveModel / liveVoice / TLS）；描述符里没有该键（旧核心）→ 不迁移；
 * - 配置文件锁：该键 source === 'file' → 列表只读；
 * - 写列表一律走 savedListWrite.ts（先取最新配置面、按 id 合并、同一命名空间串行）：parseSavedList 认不出的条目原样保留，不会因为一次写入而消失。
 */
import type { Messages } from '../../../i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../../../types/api';
// 这里只取纯函数判定，所以直接引 registry（ext/account 的 index 会把自带提供方整棵 UI 一起拉进来，
// 而本模块被一堆纯数据单测直接引用，不该因此拖进 React / window 依赖）。提供方的注册由 index 在应用启动时完成。
import { isManagedActiveId } from '../../../ext/account/registry';
import { RELEASE_PROFILE } from '../../../release-profile';
import { BRAIN_PROVIDERS, inferProvider, presetDraft, providerById, type BrainProviderId } from './brainProviders';
import {
  DEFAULT_VOICE_PROVIDER_ID,
  GPT_LIVE_DEFAULT_MODEL,
  GPT_LIVE_DEFAULT_VOICE,
  VOICE_PROVIDERS,
  defaultDialectOf,
  inferVoiceProvider,
  voiceProviderById,
  voiceProviderOfDialect,
  type VoiceProviderId,
} from './voiceProviders';

export type ModelRole = 'voice' | 'brain';

/**
 * o5-adapter.dialect 的词表（与 core WIRE_DIALECTS、protocol SAVED_VOICE_ENDPOINT_DIALECTS 同词表）。
 * semantic-v5 = MiniCPM-o 5.5 实时协议（`/e/<端点>/v1/realtime` 部署；通过 ref_audio_lang 选择音色）。
 */
export type VoiceDialect =
  | 'semantic-v5'
  | 'gpt-live'
  | 'moss-live'
  | 'gemini-live'
  | 'qwen-omni-realtime';
export const VOICE_DIALECTS: readonly VoiceDialect[] = [
  'semantic-v5',
  'gpt-live',
  'moss-live',
  'gemini-live',
  'qwen-omni-realtime',
];

/** o5-adapter.decodingPolicy 的词表（与 core O5_DECODING_POLICIES、protocol SAVED_VOICE_DECODING_POLICIES 同词表；semantic-v5 读）。 */
export type DecodingPolicy = 'constrained_decoding' | 'raise_protocol_error';
export const DECODING_POLICIES: readonly DecodingPolicy[] = ['constrained_decoding', 'raise_protocol_error'];

/**
 * 条目里「存没存按有没有这个键判」的五项（字段名 = o5-adapter 运行键名；`[]` / `{}` / `false` 都是值）：
 * TLS 是端点属性（MiniCPM-o 5.5 / GPT-Live 都读这个开关，配方不写它）；其余四项只对 MiniCPM-o 5.5（GPT-Live 条目不存、「使用」不写）。
 */
export const ENTRY_SETTING_FIELDS = ['tlsInsecureSkipVerify', 'standaloneEnabled', 'systemSegments', 'unitPolicy', 'decodingPolicy'] as const;
export type EntrySettingField = (typeof ENTRY_SETTING_FIELDS)[number];

/**
 * 条目能自带、「使用」时存了才写的 MiniCPM-o 5.5 配方项（键名 = o5-adapter 运行键）：壳文本段 / unit 策略 / 解码策略。
 * 没存的那几项「使用」后沿用上一个端点的值。checkpointProfileId 不算（没钉 = 跟随部署，每次都写）；TLS / standalone 不算（端点属性，各有编辑行）。
 */
export const ENTRY_RECIPE_FIELDS = ['systemSegments', 'unitPolicy', 'decodingPolicy'] as const;
export type EntryRecipeField = (typeof ENTRY_RECIPE_FIELDS)[number];
export type EntryRecipe = Partial<Pick<SavedVoiceEndpoint, EntryRecipeField>>;

/** 新条目（semantic-v5）standalone 的初值：v5 默认开启。 */
export const STANDALONE_DEFAULT = true;

/** o5-adapter.savedEndpoints 的一条。 */
export interface SavedVoiceEndpoint {
  id: string;
  label: string;
  /** voiceProviders 预设 id（omni / gpt-live / moss-live / gemini-live / qwen-omni-realtime）；旧条目没有，读取时按协议 / WS 地址反推（inferVoiceProvider）。 */
  provider?: string;
  backendWsUrl: string;
  /** 明文（本地单机库；导出脱敏）。 */
  backendToken?: string;
  dialect?: VoiceDialect;
  /** semantic-v5 的 URL 查询参数 ref_audio_lang。 */
  refAudioLang?: 'zh' | 'en';
  checkpointProfileId?: string;
  /** 跳过 TLS 证书校验（自签证书部署；「使用」写 tlsInsecureSkipVerify，false 也算存了）；MiniCPM-o 5.5 / GPT-Live 都有，老条目没有 = 沿用当前。 */
  tlsInsecureSkipVerify?: boolean;
  /** 独立文本通道（「使用」写 standaloneEnabled）；semantic-v5 条目存（编辑器出这一行），老条目没有 = 沿用当前。 */
  standaloneEnabled?: boolean;
  /** 壳文本段快照（「使用」写 systemSegments；`[]` = 无壳，也照写；段文本原样不 trim）。 */
  systemSegments?: string[];
  /** FC unit policy 快照（「使用」写 unitPolicy；`{}` = 跟随部署，也照写）。 */
  unitPolicy?: Record<string, unknown>;
  /** 解码策略快照（「使用」写 decodingPolicy；semantic-v5 读）。 */
  decodingPolicy?: DecodingPolicy;
  /** 前台第三方服务商的模型名（GPT-Live「使用」写 liveModel；gemini-live / qwen-omni-realtime 写 providerModel；没填用各自默认）；MiniCPM-o 5.5 条目没有。 */
  model?: string;
  /** 前台第三方服务商的音色（GPT-Live「使用」写 liveVoice；gemini-live / qwen-omni-realtime 写 providerVoice；没填用各自默认）；MiniCPM-o 5.5 条目没有。 */
  voice?: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
  /** 最近一次「使用」的时间（列表排序用；老条目没有）。 */
  lastUsedAt?: number;
}

/** brain.savedModels 的一条。 */
export interface SavedBrainModel {
  id: string;
  label: string;
  /** brainProviders 预设 id（custom / anthropic / openai / dashscope / deepseek / zhipu / moonshot / ollama）。 */
  provider: string;
  endpoint: string;
  model: string;
  /** 明文（本地单机库；导出脱敏）。 */
  apiKey?: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
  /** 最近一次「使用」的时间（列表排序用；老条目没有）。 */
  lastUsedAt?: number;
}

export type SavedEntry = SavedVoiceEndpoint | SavedBrainModel;

export const VOICE_NAMESPACE = 'o5-adapter';
export const BRAIN_NAMESPACE = 'brain';
/** 角色 → 配置面。 */
export const ROLE_NAMESPACE: Readonly<Record<ModelRole, string>> = { voice: VOICE_NAMESPACE, brain: BRAIN_NAMESPACE };
/** 角色 → 保存列表所在的 json 键。 */
export const SAVED_LIST_KEY: Readonly<Record<ModelRole, string>> = { voice: 'savedEndpoints', brain: 'savedModels' };
/** 「当前用的是哪一条」所在的键（两个配置面同名；值是某条自定义条目的 id，或账户提供方写的代管 id）。 */
export const ACTIVE_ENTRY_KEY = 'activeEntryId';

/** 角色 → 就绪体检项 key（与配置面同名）。 */
export const ROLE_PRECHECK_KEY: Readonly<Record<ModelRole, string>> = { voice: 'o5-adapter', brain: 'brain' };
/** 条目 id 前缀。 */
export const ENTRY_ID_PREFIX: Readonly<Record<ModelRole, string>> = { voice: 've_', brain: 'bm_' };
export const ENTRY_ID_RANDOM_LENGTH = 8;

/** 「使用」会写进的运行键（= 旧卡片上露出的字段；TasksPane / settingsSections.MODEL_CARDS 与之同口径）。 */
export const VOICE_RUNTIME_FIELDS: readonly string[] = ['backendWsUrl', 'backendToken'];
export const BRAIN_RUNTIME_FIELDS: readonly string[] = ['endpoint', 'model', 'apiKey'];

/**
 * 分区标题行「高级设置（N）›」打开的整面二级弹窗里不出的键：条目列表本身 + 「使用」写进的运行键 + 条目编辑器管的协议
 * 与 semantic-v5 的参考音频语言——这些都走条目改，直接在整面里改会和已保存条目各说各话；配置面的其余字段（会话预热、
 * 轮数 / 超时、音色、参考音频……）0.2.13 设置弹窗上线后只剩深链能到，这个入口补回来（10-10）。
 * refAudioLang 同时在 O5_ONLY_VOICE_FIELDS 里（它也只对 MiniCPM-o 5.5 生效），两处都列是有意的。
 */
export const ROLE_ENTRY_MANAGED_FIELDS: Readonly<Record<ModelRole, readonly string[]>> = {
  voice: [...VOICE_RUNTIME_FIELDS, 'dialect', 'refAudioLang', 'savedEndpoints'],
  brain: [...BRAIN_RUNTIME_FIELDS, 'savedModels'],
};

/**
 * 只对 MiniCPM-o 5.5（semantic-v5）生效的 o5-adapter 键（以 core o5ConfigSpec 为准）：当前协议是第三方前台模型时「高级设置」里不出——
 * Token2Wav 音色、System segments、Checkpoint Profile / unit 策略 / non-spoken 调度、约束解码策略、
 * 网关排队门控、媒体模式 / 生成音频、会话内动态工具更新；
 */
export const O5_ONLY_VOICE_FIELDS: readonly string[] = [
  'voice',
  'refAudioLang',
  'systemSegments',
  'liveToolUpdateEnabled',
  'queueGate',
  'queueDoneTimeoutMs',
  'mediaMode',
  'maxSliceNums',
  'generateAudio',
  'checkpointProfileId',
  'unitPolicy',
  'nonSpokenScheduling',
  'decodingPolicy',
];
/** 只对 GPT-Live 生效的 o5-adapter 键：当前协议是 MiniCPM-o 5.5 时「高级设置」里不出。 */
export const GPT_LIVE_ONLY_VOICE_FIELDS: readonly string[] = ['liveModel', 'liveVoice'];
/** 只对 MOSS Live 生效的 o5-adapter 键。当前协议不是 moss-live 时「高级设置」里不出。 */
export const MOSS_ONLY_VOICE_FIELDS: readonly string[] = [
  'mossModel',
  'mossUser',
  'mossMemoryScope',
  'mossPersonaName',
  'mossInstructions',
  'mossVideoSource',
];

/** 分区「高级设置（N）」要扣掉的键：条目管的键 + 按当前运行协议不生效的那一组（N 与弹窗同口径，跟着协议变）。 */
export function advancedExcludeOf(role: ModelRole, descriptor: ConfigNamespaceDescriptor | undefined): readonly string[] {
  if (role === 'brain') return ROLE_ENTRY_MANAGED_FIELDS.brain;
  const dialect = fieldText(descriptor, 'dialect');
  const provider = voiceProviderOfDialect(dialect);
  const dialectOnly =
    provider === 'gpt-live'
      ? [...O5_ONLY_VOICE_FIELDS, ...MOSS_ONLY_VOICE_FIELDS]
      : provider === 'moss-live'
        ? [...O5_ONLY_VOICE_FIELDS, ...GPT_LIVE_ONLY_VOICE_FIELDS]
        : provider === 'gemini-live'
          ? [...O5_ONLY_VOICE_FIELDS, ...GPT_LIVE_ONLY_VOICE_FIELDS, ...MOSS_ONLY_VOICE_FIELDS]
          : provider === 'qwen-omni-realtime'
            ? [...O5_ONLY_VOICE_FIELDS, ...GPT_LIVE_ONLY_VOICE_FIELDS, ...MOSS_ONLY_VOICE_FIELDS, 'geminiNonBlockingTools']
            : [...GPT_LIVE_ONLY_VOICE_FIELDS, ...MOSS_ONLY_VOICE_FIELDS];
  return [...ROLE_ENTRY_MANAGED_FIELDS.voice, ...dialectOnly];
}

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** 新条目 id：前缀 + 8 位 [a-z0-9]（random 可注入，单测用）。 */
export function newEntryId(role: ModelRole, random: () => number = Math.random): string {
  let tail = '';
  for (let index = 0; index < ENTRY_ID_RANDOM_LENGTH; index += 1) {
    const slot = Math.min(ID_ALPHABET.length - 1, Math.max(0, Math.floor(random() * ID_ALPHABET.length)));
    tail += ID_ALPHABET[slot];
  }
  return `${ENTRY_ID_PREFIX[role]}${tail}`;
}

export function isVoiceEntry(entry: SavedEntry): entry is SavedVoiceEndpoint {
  return typeof (entry as SavedVoiceEndpoint).backendWsUrl === 'string';
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const nonEmpty = (value: unknown): string | undefined => {
  const candidate = text(value);
  return candidate !== undefined && candidate.trim() !== '' ? candidate : undefined;
};
const stamp = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function isVoiceDialect(value: unknown): value is VoiceDialect {
  return typeof value === 'string' && (VOICE_DIALECTS as readonly string[]).includes(value);
}

export function isDecodingPolicy(value: unknown): value is DecodingPolicy {
  return typeof value === 'string' && (DECODING_POLICIES as readonly string[]).includes(value);
}

/**
 * 「存没存按有没有这个键判」的五项的唯一读写口（parse / normalize / 运行键读取 / 「使用」共用）：只收类型对的——布尔 / 字符串数组 /
 * 普通对象 / 解码策略词表，`[]` `{}` `false` 照收；类型不对当没存。数组 / 对象复制一份（条目之间、条目与运行键之间不共享引用），
 * 壳文本段原样不 trim。
 */
export function endpointSettingsOf(record: Readonly<Record<string, unknown>>): Partial<Pick<SavedVoiceEndpoint, EntrySettingField>> {
  const out: Partial<Pick<SavedVoiceEndpoint, EntrySettingField>> = {};
  if (typeof record.tlsInsecureSkipVerify === 'boolean') out.tlsInsecureSkipVerify = record.tlsInsecureSkipVerify;
  if (typeof record.standaloneEnabled === 'boolean') out.standaloneEnabled = record.standaloneEnabled;
  const segments = record.systemSegments;
  if (Array.isArray(segments) && segments.every((segment) => typeof segment === 'string')) out.systemSegments = [...(segments as string[])];
  const policy = record.unitPolicy;
  if (typeof policy === 'object' && policy !== null && !Array.isArray(policy)) out.unitPolicy = { ...(policy as Record<string, unknown>) };
  if (isDecodingPolicy(record.decodingPolicy)) out.decodingPolicy = record.decodingPolicy;
  return out;
}

/**
 * 原始 json 值 → 能显示 / 能「使用」的条目（非数组回空；缺必填字段 / 类型不对的项不在返回值里；可选字段只收非空字符串）。
 * 只管「读」：写回时认不出的项由 savedListWrite.mergeSavedList 原样保留（unreadableCount 给界面数一下）。
 */
export function parseSavedList(role: ModelRole, raw: unknown): SavedEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const id = nonEmpty(record.id);
    const label = nonEmpty(record.label);
    if (id === undefined || label === undefined) continue;
    const lastUsedAt = stamp(record.lastUsedAt);
    const base = { id, label, createdAt: stamp(record.createdAt), updatedAt: stamp(record.updatedAt), ...(lastUsedAt > 0 ? { lastUsedAt } : {}) };
    const note = nonEmpty(record.note);
    if (role === 'voice') {
      const backendWsUrl = nonEmpty(record.backendWsUrl);
      if (backendWsUrl === undefined) continue;
      const backendToken = nonEmpty(record.backendToken);
      const refAudioLang = record.refAudioLang === 'zh' || record.refAudioLang === 'en' ? record.refAudioLang : undefined;
      const checkpointProfileId = nonEmpty(record.checkpointProfileId);
      const model = nonEmpty(record.model);
      const voice = nonEmpty(record.voice);
      const dialect = isVoiceDialect(record.dialect) ? record.dialect : undefined;
      out.push({
        ...base,
        provider: nonEmpty(record.provider) ?? inferVoiceProvider({ backendWsUrl, ...(dialect !== undefined ? { dialect } : {}) }),
        backendWsUrl,
        ...(backendToken !== undefined ? { backendToken } : {}),
        ...(dialect !== undefined ? { dialect } : {}),
        ...(refAudioLang !== undefined ? { refAudioLang } : {}),
        ...(checkpointProfileId !== undefined ? { checkpointProfileId } : {}),
        ...endpointSettingsOf(record),
        ...(model !== undefined ? { model } : {}),
        ...(voice !== undefined ? { voice } : {}),
        ...(note !== undefined ? { note } : {}),
      });
      continue;
    }
    const endpoint = nonEmpty(record.endpoint);
    const model = nonEmpty(record.model);
    if (endpoint === undefined || model === undefined) continue;
    const apiKey = nonEmpty(record.apiKey);
    out.push({
      ...base,
      provider: nonEmpty(record.provider) ?? inferProvider(endpoint),
      endpoint,
      model,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }
  return out;
}

/** 描述符里保存列表的字段（旧核心没有 → undefined）。 */
export function savedListField(descriptor: ConfigNamespaceDescriptor | undefined, role: ModelRole): ConfigFieldDescriptor | undefined {
  return descriptor?.fields.find((field) => field.key === SAVED_LIST_KEY[role]);
}

/** unsupported = 旧核心没有该键；locked = 由配置文件提供（只读）；editable = 可增删改。 */
export type SavedListState = 'unsupported' | 'locked' | 'editable';

export function savedListState(descriptor: ConfigNamespaceDescriptor | undefined, role: ModelRole): SavedListState {
  const field = savedListField(descriptor, role);
  if (field === undefined) return 'unsupported';
  return field.source === 'file' ? 'locked' : 'editable';
}

/** 描述符里的保存列表（没有 / 非法 → 空数组）。 */
export function savedEntriesOf(descriptor: ConfigNamespaceDescriptor | undefined, role: ModelRole): SavedEntry[] {
  return parseSavedList(role, savedListField(descriptor, role)?.value);
}

/** 配置面里保存列表的原始数组（没有 / 非数组 → 空数组；写回合并的起点）。 */
export function savedListRaw(descriptor: ConfigNamespaceDescriptor | undefined, role: ModelRole): unknown[] {
  const value = savedListField(descriptor, role)?.value;
  return Array.isArray(value) ? value : [];
}

/** 原始列表里 parseSavedList 认不出的项数（界面提示「N 条无法识别，已原样保留」）。 */
export function unreadableCount(role: ModelRole, raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  return raw.length - parseSavedList(role, raw).length;
}

type FieldRule = (value: unknown) => boolean;
const isStr = (min = 0, max = Number.POSITIVE_INFINITY): FieldRule => (value) => typeof value === 'string' && value.length >= min && value.length <= max;
const isNum: FieldRule = (value) => typeof value === 'number' && !Number.isNaN(value);
const isBool: FieldRule = (value) => typeof value === 'boolean';
const oneOf = (options: readonly string[]): FieldRule => (value) => typeof value === 'string' && options.includes(value);
const isPlainObject: FieldRule = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 协议 schema（@cpmo/protocol saved-models.ts）的结构副本：[必填规则, 可选规则]。核心按 zod 校验整个数组，有一项不过整次 PUT 被拒；
 * 没声明的键 zod 会剥掉、不算错。改协议 schema 时同步这里（单测拿协议包的 zod 逐项对照）。
 */
const SAVED_ITEM_RULES: Readonly<Record<ModelRole, { required: Readonly<Record<string, FieldRule>>; optional: Readonly<Record<string, FieldRule>> }>> = {
  voice: {
    required: { id: isStr(1, 64), label: isStr(1, 80), backendWsUrl: isStr(1), createdAt: isNum, updatedAt: isNum },
    optional: {
      provider: isStr(1, 32),
      backendToken: isStr(),
      dialect: oneOf(VOICE_DIALECTS),
      refAudioLang: oneOf(['zh', 'en']),
      checkpointProfileId: isStr(),
      tlsInsecureSkipVerify: isBool,
      standaloneEnabled: isBool,
      systemSegments: (value) => Array.isArray(value) && value.every((segment) => typeof segment === 'string'),
      unitPolicy: isPlainObject,
      decodingPolicy: oneOf(DECODING_POLICIES),
      model: isStr(0, 80),
      voice: isStr(0, 80),
      note: isStr(0, 200),
      lastUsedAt: isNum,
    },
  },
  brain: {
    required: { id: isStr(1, 64), label: isStr(1, 80), provider: isStr(1, 32), endpoint: isStr(1), model: isStr(1), createdAt: isNum, updatedAt: isNum },
    optional: { apiKey: isStr(), note: isStr(0, 200), lastUsedAt: isNum },
  },
};

/** 一项能不能原样写回（过协议 schema 的结构副本）。 */
export function storableSavedItem(role: ModelRole, item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  const record = item as Record<string, unknown>;
  const rules = SAVED_ITEM_RULES[role];
  for (const [key, rule] of Object.entries(rules.required)) if (!rule(record[key])) return false;
  for (const [key, rule] of Object.entries(rules.optional)) if (record[key] !== undefined && !rule(record[key])) return false;
  return true;
}

/** 配置面里某字段的原始值（没有该字段 → undefined）。 */
export function fieldValue(descriptor: ConfigNamespaceDescriptor | undefined, key: string): unknown {
  return descriptor?.fields.find((field) => field.key === key)?.value;
}

/** 配置面里某字段的当前字符串值（没有 / 非字符串 → 空串）。 */
export function fieldText(descriptor: ConfigNamespaceDescriptor | undefined, key: string): string {
  const value = fieldValue(descriptor, key);
  return typeof value === 'string' ? value : '';
}

/** secret 字段是否已设置（describe 给的是 {set, masked} 脱敏形态）。 */
export function fieldSecretSet(descriptor: ConfigNamespaceDescriptor | undefined, key: string): boolean {
  const value = descriptor?.fields.find((field) => field.key === key)?.value;
  return typeof value === 'object' && value !== null && (value as { set?: unknown }).set === true;
}

export interface VoiceRuntime {
  backendWsUrl: string;
  dialect: string;
  refAudioLang: 'zh' | 'en' | undefined;
  checkpointProfileId: string;
  /** o5-adapter.liveModel / liveVoice（旧核心没有这两个键 → 空串）。 */
  liveModel: string;
  liveVoice: string;
  /** o5-adapter.providerModel / providerVoice（第三方前台模型 gemini / qwen；旧核心没有这两个键 → 空串）。 */
  providerModel: string;
  providerVoice: string;
  tokenSet: boolean;
  /** 五项「有没有这个键」的运行键现值（描述符里没有该键或类型不对 → 不带；「记下当前配方」/ 首次迁移就不快照它）。 */
  tlsInsecureSkipVerify?: boolean;
  standaloneEnabled?: boolean;
  systemSegments?: string[];
  unitPolicy?: Record<string, unknown>;
  decodingPolicy?: DecodingPolicy;
}

export interface BrainRuntime {
  endpoint: string;
  model: string;
  keySet: boolean;
  /** 端点还是代码默认的占位（从没改过）。 */
  endpointPlaceholder: boolean;
}

/**
 * brain.endpoint 的代码默认值（core brainConfigSpec 默认；从没配过的后台模型就是它）。
 *
 * 取自本棵树的发行口径——各发行版的开箱默认端点不同，这里必须与 core 侧 DEFAULT_BRAIN_ENDPOINT 同源同值，
 * 否则「从没配过」判不出来（界面会把开箱默认当成用户配过的）。
 */
export const BRAIN_PLACEHOLDER_ENDPOINT: string = RELEASE_PROFILE.brain.endpoint;

/**
 * 历代代码默认后台端点（本仓发过的 brainConfigSpec endpoint 默认值，由新到旧），与 admin-server 的
 * `LEGACY_BRAIN_ENDPOINT_DEFAULTS` 同口径同内容。
 *
 * 为什么要留这张表：core 的 seedDefaults 只补缺失键、从不覆盖已有行，所以**老库里按旧默认种下的那一行不会跟着新默认走**。
 * 只按「等于当前默认值」判占位的话，默认端点一换（本轮就换了：从本机占位换成各发行版的开箱默认），
 * 老库里那行旧种子立刻变成「用户自己配的端点」——列表会把一个没人监听的地址自动导成一条「当前配置」，
 * 而用户从没配过它。这是行为回归，所以旧默认也要算占位。
 *
 * 这是**匹配载荷**不是调用端点（见解耦规范 §5「判断一个常量能不能置空，要看它是端点还是载荷」），所以它不进发行口径、也不随发行版变；
 * 默认值再换时把上一版补到表头。不要把用户可能自己填的常见地址塞进来：这里只收本仓曾经发过的代码默认值。
 */
export const LEGACY_BRAIN_PLACEHOLDER_ENDPOINTS: readonly string[] = ['http://localhost:8000/v1'];

/**
 * 后台端点是否仍是占位：留空、等于当前代码默认（BRAIN_PLACEHOLDER_ENDPOINT）、等于历代旧默认，或等于描述符给的 defaultValue。
 * 不看 source（12-01）：core 启动会把默认值写进库，从没改过的 endpoint 的 source 也是 db，按 source 判会把占位当成「配置过」
 * （admin-server 账户路由同口径）。代价：用户真把后台模型指向某个默认值本身时也算占位——那种情况编辑器里照样能存条目、
 * 「使用」照样写，但不会被自动导成「当前配置」。各发行版的开箱默认就是常见的真实可用地址（见 release-profile.ts），
 * 所以这条代价比默认值还是本机占位的年代大，口径是否要改由产品侧拍板。
 */
export function brainEndpointIsPlaceholder(field: Pick<ConfigFieldDescriptor, 'value' | 'defaultValue' | 'source'> | undefined): boolean {
  if (field === undefined) return true;
  const value = typeof field.value === 'string' ? field.value.trim() : '';
  if (value === '' || value === BRAIN_PLACEHOLDER_ENDPOINT || LEGACY_BRAIN_PLACEHOLDER_ENDPOINTS.includes(value)) return true;
  const fallback = typeof field.defaultValue === 'string' ? field.defaultValue.trim() : '';
  return value === fallback;
}

export function voiceRuntimeOf(descriptor: ConfigNamespaceDescriptor | undefined): VoiceRuntime {
  const refAudioLang = fieldText(descriptor, 'refAudioLang').trim();
  return {
    backendWsUrl: fieldText(descriptor, 'backendWsUrl').trim(),
    dialect: fieldText(descriptor, 'dialect').trim(),
    refAudioLang: refAudioLang === 'zh' || refAudioLang === 'en' ? refAudioLang : undefined,
    checkpointProfileId: fieldText(descriptor, 'checkpointProfileId').trim(),
    liveModel: fieldText(descriptor, 'liveModel').trim(),
    liveVoice: fieldText(descriptor, 'liveVoice').trim(),
    providerModel: fieldText(descriptor, 'providerModel').trim(),
    providerVoice: fieldText(descriptor, 'providerVoice').trim(),
    tokenSet: fieldSecretSet(descriptor, 'backendToken'),
    ...endpointSettingsOf(Object.fromEntries(ENTRY_SETTING_FIELDS.map((key) => [key, fieldValue(descriptor, key)]))),
  };
}

export function brainRuntimeOf(descriptor: ConfigNamespaceDescriptor | undefined): BrainRuntime {
  return {
    endpoint: fieldText(descriptor, 'endpoint').trim(),
    model: fieldText(descriptor, 'model').trim(),
    keySet: fieldSecretSet(descriptor, 'apiKey'),
    endpointPlaceholder: brainEndpointIsPlaceholder(descriptor?.fields.find((field) => field.key === 'endpoint')),
  };
}

/** 运行键是否已配置：前台 backendWsUrl 非空；后台端点非占位且模型名非空。 */
export function runtimeConfigured(role: ModelRole, descriptor: ConfigNamespaceDescriptor | undefined): boolean {
  if (role === 'voice') return voiceRuntimeOf(descriptor).backendWsUrl !== '';
  const runtime = brainRuntimeOf(descriptor);
  return !runtime.endpointPlaceholder && runtime.model !== '';
}

/**
 * WS / HTTP 地址的比较形态：协议 + 主机（含端口，小写）+ 路径（去末尾斜杠）；忽略查询串 / 片段（o5 网关池子地址带的 ?mode=audio
 * 有没有都算同一个端点）。解析失败按原文去空白、去查询串。「使用中」回退比对、一键预设的同地址判定、编辑器的重复提示都用这一个口径。
 */
export function endpointKey(url: string): string {
  const raw = url.trim();
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return (raw.split(/[?#]/)[0] ?? '').replace(/\/+$/, '').toLowerCase();
  }
}

export function sameEndpointUrl(left: string, right: string): boolean {
  const a = endpointKey(left);
  return a !== '' && a === endpointKey(right);
}

/** 配置面里记的「当前用的是哪一条」（没有该键 / 非字符串 → 空串 = 未记录）。 */
export function activeEntryIdOf(descriptor: ConfigNamespaceDescriptor | undefined): string {
  return fieldText(descriptor, ACTIVE_ENTRY_KEY).trim();
}

/** 记录指向账户提供方代管的来源：自定义列表里没有条目使用中。 */
export function managedActiveIdOf(descriptor: ConfigNamespaceDescriptor | undefined): string | undefined {
  const recorded = activeEntryIdOf(descriptor);
  return recorded !== '' && isManagedActiveId(recorded) ? recorded : undefined;
}

/** activeEntryId 能不能写：配置面里有这个键（旧核心没有，写了整次 PUT 被拒）且不是配置文件提供的。 */
export function activeEntryWritable(descriptor: ConfigNamespaceDescriptor | undefined): boolean {
  const field = descriptor?.fields.find((candidate) => candidate.key === ACTIVE_ENTRY_KEY);
  return field !== undefined && field.source !== 'file';
}

/** 条目的「新近度」：最近使用与最近修改取大（排序与回退比对的平局裁决用）。 */
export function entryRecency(entry: Pick<SavedEntry, 'updatedAt' | 'lastUsedAt'>): number {
  return Math.max(stamp(entry.lastUsedAt), stamp(entry.updatedAt));
}

/**
 * 条目与运行键是否一致（回退比对用）。前台：WS 地址同一端点（endpointKey 口径），且协议归属一致（GPT-Live 条目只认 dialect=gpt-live，
 * MiniCPM-o 5.5 条目只认非 gpt-live——同一个地址既存了 MiniCPM-o 5.5 又存了 GPT-Live 时不会两条都中）；strict 时 GPT-Live 条目再比模型名 / 音色（运行键没有这两个键
 * （旧核心）就不比）。后台：端点同一地址 + 模型名相同（去首尾空白）。
 */
export function matchesRuntime(role: ModelRole, entry: SavedEntry, descriptor: ConfigNamespaceDescriptor | undefined, options: { strict?: boolean } = {}): boolean {
  const strict = options.strict ?? true;
  if (role === 'voice') {
    if (!isVoiceEntry(entry)) return false;
    const runtime = voiceRuntimeOf(descriptor);
    if (runtime.backendWsUrl === '' || !sameEndpointUrl(entry.backendWsUrl, runtime.backendWsUrl)) return false;
    const provider = voiceProviderOfEntry(entry);
    if (provider !== voiceProviderOfDialect(runtime.dialect)) return false;
    const preset = voiceProviderById(provider);
    if (!strict || (preset.models.length === 0 && preset.voices.length === 0)) return true;
    const runtimeModel = provider === 'gpt-live' ? runtime.liveModel : runtime.providerModel;
    const runtimeVoice = provider === 'gpt-live' ? runtime.liveVoice : runtime.providerVoice;
    const sameModel = runtimeModel === '' || entryModelOf(entry) === runtimeModel;
    const sameVoice = runtimeVoice === '' || entryVoiceOf(entry) === runtimeVoice;
    return sameModel && sameVoice;
  }
  if (isVoiceEntry(entry)) return false;
  const runtime = brainRuntimeOf(descriptor);
  return runtime.endpoint !== '' && runtime.model !== '' && sameEndpointUrl(entry.endpoint, runtime.endpoint) && entry.model.trim() === runtime.model;
}

/**
 * 「使用中」的条目（没有 → undefined；每个分区最多一条）：
 * 1. activeEntryId 记的是账户提供方代管的来源 → 没有；
 * 2. 记的是列表里某条、且运行键与它大体一致（matchesRuntime 宽口径：不比 GPT-Live 的模型名 / 音色）→ 就是它（同地址存了多条时靠它区分）；
 * 3. 没记录、记录的条目已删、或运行键被别处改得对不上 → 按运行键回退：严格比对命中的条目里取 entryRecency 最大的（同值取列表里靠前的）。
 */
export function activeEntryOf(role: ModelRole, entries: readonly SavedEntry[], descriptor: ConfigNamespaceDescriptor | undefined): SavedEntry | undefined {
  const recorded = activeEntryIdOf(descriptor);
  if (recorded !== '') {
    if (isManagedActiveId(recorded)) return undefined;
    const hit = entries.find((entry) => entry.id === recorded);
    if (hit !== undefined && matchesRuntime(role, hit, descriptor, { strict: false })) return hit;
  }
  let best: SavedEntry | undefined;
  for (const entry of entries) {
    if (!matchesRuntime(role, entry, descriptor)) continue;
    if (best === undefined || entryRecency(entry) > entryRecency(best)) best = entry;
  }
  return best;
}

/**
 * 条目是否使用中（与 activeEntryOf 同口径，所以同一分区最多一条为 true）。entries 缺省取配置面里的列表；条目不在其中时并进去一起判
 * （编辑器草稿 / 单测里的孤条目）。
 */
export function isActiveEntry(role: ModelRole, entry: SavedEntry, descriptor: ConfigNamespaceDescriptor | undefined, entries?: readonly SavedEntry[]): boolean {
  const list = entries ?? savedEntriesOf(descriptor, role);
  const pool = list.some((candidate) => candidate.id === entry.id) ? list : [...list, entry];
  return activeEntryOf(role, pool, descriptor)?.id === entry.id;
}

/**
 * 列表显示顺序：使用中的置顶，其余按 entryRecency 降序；同值保持传入顺序（稳定排序）。不改存储顺序。
 */
export function orderEntries<E extends SavedEntry>(entries: readonly E[], activeId?: string): E[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftActive = activeId !== undefined && left.entry.id === activeId ? 1 : 0;
      const rightActive = activeId !== undefined && right.entry.id === activeId ? 1 : 0;
      if (leftActive !== rightActive) return rightActive - leftActive;
      const byRecency = entryRecency(right.entry) - entryRecency(left.entry);
      return byRecency !== 0 ? byRecency : left.index - right.index;
    })
    .map((item) => item.entry);
}

/** 条目钉住的 checkpoint profile（去首尾空白；没钉 / 空白 → undefined = 跟随部署）。 */
export function entryProfileId(entry: SavedVoiceEndpoint): string | undefined {
  return nonEmpty(entry.checkpointProfileId)?.trim();
}

/** 条目要算的配方项（壳文本段 / unit 策略 / 解码策略）。 */
export function entryRecipeFieldsOf(_entry: SavedVoiceEndpoint): EntryRecipeField[] {
  return [...ENTRY_RECIPE_FIELDS];
}

/** 条目是否存了这一项配方：看有没有这个键（[] / {} 也算存了）。 */
export function entryHasRecipeField(entry: SavedVoiceEndpoint, key: EntryRecipeField): boolean {
  return entry[key] !== undefined;
}

/** 条目没存的配方项（entryRecipeFieldsOf 顺序；「使用」不写它们，沿用运行键现值）。 */
export function missingRecipeFields(entry: SavedVoiceEndpoint): EntryRecipeField[] {
  return entryRecipeFieldsOf(entry).filter((key) => !entryHasRecipeField(entry, key));
}

/** 去掉条目里的配方项（编辑器「清除配方」：回到「使用时沿用当前值」；profile / TLS / standalone 不动）。 */
export function withoutRecipe(entry: SavedVoiceEndpoint): SavedVoiceEndpoint {
  const { systemSegments: _segments, unitPolicy: _unitPolicy, decodingPolicy: _decoding, ...rest } = entry;
  return rest;
}

/**
 * 运行键当前的配方（编辑器「记下当前配方」，条目使用中时才给按钮——运行键此刻就是这条的配方；首次迁移也用它）：
 * 壳 / unit 策略原样（[] / {} 也记），解码策略照记；描述符里没有该键或类型不对 → 不记。
 */
export function runtimeRecipeOf(descriptor: ConfigNamespaceDescriptor | undefined): EntryRecipe {
  const runtime = voiceRuntimeOf(descriptor);
  return {
    ...(runtime.systemSegments !== undefined ? { systemSegments: [...runtime.systemSegments] } : {}),
    ...(runtime.unitPolicy !== undefined ? { unitPolicy: { ...runtime.unitPolicy } } : {}),
    ...(runtime.decodingPolicy !== undefined ? { decodingPolicy: runtime.decodingPolicy } : {}),
  };
}

/** 编辑器 TLS 行的三态：沿用当前（条目不存、「使用」不写；老条目）/ 校验证书（存 false；新条目默认）/ 跳过校验（存 true，自签证书的部署）。 */
export type TlsChoice = 'inherit' | 'verify' | 'skip';
export const TLS_CHOICES: readonly TlsChoice[] = ['inherit', 'skip', 'verify'];

export function tlsChoiceOf(entry: Pick<SavedVoiceEndpoint, 'tlsInsecureSkipVerify'>): TlsChoice {
  if (entry.tlsInsecureSkipVerify === undefined) return 'inherit';
  return entry.tlsInsecureSkipVerify ? 'skip' : 'verify';
}

/** 三态 → 条目里存的值（沿用 → undefined = 不存）。 */
export function tlsSettingOf(choice: TlsChoice): boolean | undefined {
  return choice === 'inherit' ? undefined : choice === 'skip';
}

/** 编辑器 standalone 行的三态：沿用当前（不存）/ 开启 / 关闭。 */
export type StandaloneChoice = 'inherit' | 'on' | 'off';
export const STANDALONE_CHOICES: readonly StandaloneChoice[] = ['inherit', 'on', 'off'];

export function standaloneChoiceOf(entry: Pick<SavedVoiceEndpoint, 'standaloneEnabled'>): StandaloneChoice {
  if (entry.standaloneEnabled === undefined) return 'inherit';
  return entry.standaloneEnabled ? 'on' : 'off';
}

export function standaloneSettingOf(choice: StandaloneChoice): boolean | undefined {
  return choice === 'inherit' ? undefined : choice === 'on';
}

/**
 * 配方行摘要：「Profile 跟随部署」或「Profile 固定为 X」[ · 无壳 / 壳文本 N 段][ · unit 策略跟随部署 / N 项][ · 解码 constrained_decoding]；
 * 要算的配方项一项都没存时末尾加「配方未记录（使用时沿用当前值）」（解释面板的配方条目同口径）。
 */
export function recipeSummary(entry: SavedVoiceEndpoint, te: Messages['settings']['modelsPanel']['editor']): string {
  const profile = entryProfileId(entry);
  const segments = entry.systemSegments === undefined ? '' : entry.systemSegments.length === 0 ? te.segmentsNone : te.segments(entry.systemSegments.length);
  const policyKeys = entry.unitPolicy !== undefined ? Object.keys(entry.unitPolicy).length : -1;
  const unitPolicy = policyKeys < 0 ? '' : policyKeys === 0 ? te.unitPolicyFollow : te.unitPolicyCustom(policyKeys);
  const decoding = entry.decodingPolicy !== undefined ? te.decoding(entry.decodingPolicy) : '';
  const unsaved = missingRecipeFields(entry).length === entryRecipeFieldsOf(entry).length ? te.recipeNotSaved : '';
  return [profile !== undefined ? te.profilePinned(profile) : te.profileFollow, segments, unitPolicy, decoding, unsaved].filter((part) => part !== '').join(' · ');
}

/** 条目是不是 MiniCPM-o 5.5（服务商支持配方：omni）：standalone / 壳 / unit 策略 / 解码策略只对它；GPT-Live 条目不带、「使用」也不写。 */
export function isO5Entry(entry: SavedVoiceEndpoint): boolean {
  return voiceProviderById(voiceProviderOfEntry(entry)).supportsRecipe;
}

/**
 * standalone 行对 MiniCPM-o 5.5（semantic-v5）条目出（GPT-Live 不归条目管）。
 */
export function showsStandaloneRow(entry: SavedVoiceEndpoint): boolean {
  return isO5Entry(entry);
}

/**
 * 编辑器里换协议：换到 MiniCPM-o 5.5 且 standalone 还没定 → 定成开（默认开启；已定的不动）。
 */
export function withDialect(entry: SavedVoiceEndpoint, dialect: VoiceDialect): SavedVoiceEndpoint {
  const next: SavedVoiceEndpoint = { ...entry, dialect };
  if (isO5Entry(next) && next.standaloneEnabled === undefined) next.standaloneEnabled = STANDALONE_DEFAULT;
  if (dialect === 'semantic-v5' && next.refAudioLang === undefined) next.refAudioLang = 'zh';
  return next;
}

/**
 * 编辑器保存 / 测试连接前的收尾（存进条目的 = 编辑器里看得见的）：MiniCPM-o 5.5 以外的服务商不存 standalone；
 * GPT-Live 不存 MiniCPM-o 5.5 专属四项（服务商切换时 applyVoiceProviderPreset 已清，这里兜底）；TLS 原样（三态里「沿用当前」= 不存）。
 */
export function settleEntrySettings(entry: SavedVoiceEndpoint): SavedVoiceEndpoint {
  if (!isO5Entry(entry)) {
    const { standaloneEnabled: _standalone, systemSegments: _segments, unitPolicy: _unitPolicy, decodingPolicy: _decoding, ...rest } = entry;
    return rest;
  }
  if (showsStandaloneRow(entry)) return { ...entry };
  const { standaloneEnabled: _standalone, ...rest } = entry;
  return rest;
}

/** 条目所属服务商的默认模型名（预设 models[0]；该服务商没有模型预设 → undefined）。 */
export function providerDefaultModelOf(entry: Pick<SavedVoiceEndpoint, 'provider' | 'backendWsUrl' | 'dialect'>): string | undefined {
  return voiceProviderById(inferVoiceProvider(entry)).models[0];
}

/** 条目所属服务商的默认音色（预设 voices[0]；该服务商没有音色预设 → undefined）。 */
export function providerDefaultVoiceOf(entry: Pick<SavedVoiceEndpoint, 'provider' | 'backendWsUrl' | 'dialect'>): string | undefined {
  return voiceProviderById(inferVoiceProvider(entry)).voices[0];
}

/** 条目的模型名（去首尾空白；没填 → 所属服务商默认；该服务商没有模型预设 → 空串）。 */
export function entryModelOf(entry: SavedVoiceEndpoint): string {
  return nonEmpty(entry.model)?.trim() ?? providerDefaultModelOf(entry) ?? '';
}

/** 条目的音色（去首尾空白；没填 → 所属服务商默认；该服务商没有音色预设 → 空串）。 */
export function entryVoiceOf(entry: SavedVoiceEndpoint): string {
  return nonEmpty(entry.voice)?.trim() ?? providerDefaultVoiceOf(entry) ?? '';
}

/** GPT-Live 条目的模型名（去首尾空白；没填 → gpt-live-1）。 */
export function entryLiveModel(entry: SavedVoiceEndpoint): string {
  return nonEmpty(entry.model)?.trim() ?? GPT_LIVE_DEFAULT_MODEL;
}

/** GPT-Live 条目的音色（去首尾空白；没填 → marin）。 */
export function entryLiveVoice(entry: SavedVoiceEndpoint): string {
  return nonEmpty(entry.voice)?.trim() ?? GPT_LIVE_DEFAULT_VOICE;
}

/** 条目「使用」时写进运行键的协议：存的协议在该服务商词表里就用它，否则用服务商默认（MiniCPM-o 5.5 → semantic-v5，GPT-Live → gpt-live）。 */
export function entryWireDialect(entry: SavedVoiceEndpoint): VoiceDialect {
  const preset = voiceProviderById(voiceProviderOfEntry(entry));
  if (entry.dialect !== undefined && preset.dialects.includes(entry.dialect)) return entry.dialect;
  return defaultDialectOf(preset) ?? 'semantic-v5';
}

/**
 * 「使用」要写进运行键的值：只带条目里有定义且非空的键（无 Token / Key 不写，保留运行键现值）。前台两个例外总是写：
 * - dialect：MiniCPM-o 5.5 条目写存的协议（没存或旧协议 = semantic-v5），GPT-Live 写 gpt-live——从 GPT-Live 切回 MiniCPM-o 5.5 时必须写回，否则停在 gpt-live；
 * - checkpointProfileId（只 MiniCPM-o 5.5）：没钉 = 空串 = 跟随部署。
 * ENTRY_SETTING_FIELDS 五项存了才写，`[]` / `{}` / `false` 也照写（覆盖上一个端点留下的壳 / unit 策略 / 跳过校验）；没存保留现值。
 * GPT-Live 只写 backendWsUrl / backendToken / dialect / TLS / liveModel / liveVoice（配方类键对它不生效，保留现值，切回 MiniCPM-o 5.5 时由 MiniCPM-o 5.5 条目重写）。
 * 写之前还要过一遍 writableActivation（旧核心没有的键 / 配置文件提供的键不写）。
 */
export function activationPayload(role: ModelRole, entry: SavedEntry): Record<string, unknown> {
  if (role === 'voice' && isVoiceEntry(entry)) {
    const payload: Record<string, unknown> = { backendWsUrl: entry.backendWsUrl.trim() };
    if (nonEmpty(entry.backendToken) !== undefined) payload.backendToken = entry.backendToken;
    payload.dialect = entryWireDialect(entry);
    // TLS 是端点属性（两种服务商的 WS 客户端都读）：存了才写，false 也写
    if (typeof entry.tlsInsecureSkipVerify === 'boolean') payload.tlsInsecureSkipVerify = entry.tlsInsecureSkipVerify;
    const provider = voiceProviderOfEntry(entry);
    if (provider === 'gpt-live') {
      payload.liveModel = entryLiveModel(entry);
      payload.liveVoice = entryLiveVoice(entry);
      return payload;
    }
    if (provider === 'gemini-live' || provider === 'qwen-omni-realtime') {
      // 第三方前台模型：模型名 / 音色分别写 providerModel / providerVoice（留空按服务商默认值写）
      payload.providerModel = entryModelOf(entry);
      payload.providerVoice = entryVoiceOf(entry);
      return payload;
    }
    if (provider === 'moss-live') return payload;
    // profile 每次都写：没钉 = 空串 = 跟随部署，不能沿用上一个端点的（部署注册了别的 profile 会直接拒掉 init）
    payload.checkpointProfileId = entryProfileId(entry) ?? '';
    payload.refAudioLang = entry.refAudioLang === 'en' ? 'en' : 'zh';
    // 其余项只 MiniCPM-o 5.5：存了才写（`[]` 无壳 / `{}` 跟随部署照写）
    return { ...payload, ...endpointSettingsOf(entry as unknown as Record<string, unknown>) };
  }
  if (role === 'brain' && !isVoiceEntry(entry)) {
    const payload: Record<string, unknown> = { endpoint: entry.endpoint.trim(), model: entry.model.trim() };
    if (nonEmpty(entry.apiKey) !== undefined) payload.apiKey = entry.apiKey;
    return payload;
  }
  return {};
}

/**
 * 「使用」载荷的可写过滤（只管 ENTRY_SETTING_FIELDS 五项）：运行配置面里没有该键（旧核心：写了整次 PUT 被拒 unknown config key）
 * 或该键由配置文件提供（文件优先：写了也不生效，整次 PUT 还会被拒）→ 去掉，其余键原样；descriptor 没到 → 原样。
 * 端点 / Token / 协议这些主键照旧原样写：它们被文件锁住时如实报错，不悄悄不切。
 */
export function writableActivation(values: Readonly<Record<string, unknown>>, descriptor: ConfigNamespaceDescriptor | undefined): Record<string, unknown> {
  if (descriptor === undefined) return { ...values };
  const managed: readonly string[] = ENTRY_SETTING_FIELDS;
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => {
      if (!managed.includes(key)) return true;
      const field = descriptor.fields.find((candidate) => candidate.key === key);
      return field !== undefined && field.source !== 'file';
    }),
  );
}

/**
 * 「使用」一条已保存条目要 PUT 的运行键值（开始页与设置页共用）：writableActivation(activationPayload(...)) + activeEntryId = 条目 id
 * （配置面有这个键且不是配置文件提供的才带——旧核心没有该键，带了整次 PUT 被拒）。descriptor 最好是刚取的最新配置面；
 * 要连带记「最近使用」时间请用 savedListWrite.activationPlan / useSavedEntryActivation（同一次 PUT 合并写回列表）。
 */
export function activationWithActiveId(role: ModelRole, entry: SavedEntry, descriptor: ConfigNamespaceDescriptor | undefined): Record<string, unknown> {
  const values = writableActivation(activationPayload(role, entry), descriptor);
  return activeEntryWritable(descriptor) ? { ...values, [ACTIVE_ENTRY_KEY]: entry.id } : values;
}


/** 一般提示 toast 的停留秒数（默认 3 秒读不完）。 */
export const NOTICE_SECONDS = 10;

export interface ImportOptions {
  /** 生成条目的名字（调用方传当前语言的「当前配置」）。 */
  label: string;
  now: number;
  /** 缺省 newEntryId(role)。 */
  id?: string;
}

/**
 * 首次迁移：键存在、可写、列表为空、运行键已配置、activeEntryId 不是代管来源 → 一条「当前配置」（token / key 留空：describe 只给脱敏形态）；
 * 否则 undefined。
 */
export function importRuntimeEntry(role: ModelRole, descriptor: ConfigNamespaceDescriptor | undefined, options: ImportOptions): SavedEntry | undefined {
  if (descriptor === undefined || savedListState(descriptor, role) !== 'editable') return undefined;
  // 运行键是账户提供方写的（代管的模型）：那不是用户自己的配置，不迁成自定义条目
  if (managedActiveIdOf(descriptor) !== undefined) return undefined;
  if (savedEntriesOf(descriptor, role).length > 0) return undefined;
  if (!runtimeConfigured(role, descriptor)) return undefined;
  const id = options.id ?? newEntryId(role);
  const base = { id, label: options.label, createdAt: options.now, updatedAt: options.now };
  if (role === 'voice') {
    const runtime = voiceRuntimeOf(descriptor);
    // TLS 是端点属性：各种条目都快照现值（描述符没有该键 → 不带）
    const tls = runtime.tlsInsecureSkipVerify !== undefined ? { tlsInsecureSkipVerify: runtime.tlsInsecureSkipVerify } : {};
    const dialect = isVoiceDialect(runtime.dialect) ? runtime.dialect : undefined;
    const provider = voiceProviderOfDialect(runtime.dialect);
    if (provider !== 'omni') {
      // 运行协议是第三方前台模型（gpt-live / gemini-live / qwen-omni-realtime / moss-live）：导成对应服务商条目；
      // 模型名 / 音色取运行键（gpt-live 读 liveModel / liveVoice，gemini / qwen 读 providerModel / providerVoice），旧核心没有就用默认
      const preset = voiceProviderById(provider);
      const model = provider === 'gpt-live' ? runtime.liveModel : runtime.providerModel;
      const voice = provider === 'gpt-live' ? runtime.liveVoice : runtime.providerVoice;
      return {
        ...base,
        provider,
        backendWsUrl: runtime.backendWsUrl,
        ...(dialect !== undefined ? { dialect } : {}),
        ...tls,
        ...(preset.models.length > 0 ? { model: model !== '' ? model : preset.models[0]! } : {}),
        ...(preset.voices.length > 0 ? { voice: voice !== '' ? voice : preset.voices[0]! } : {}),
      };
    }
    return {
      ...base,
      // 其余协议都是 MiniCPM-o 5.5 协议：当前配置记 omni；配方快照现值（以后切回这条时整套恢复）
      provider: DEFAULT_VOICE_PROVIDER_ID,
      backendWsUrl: runtime.backendWsUrl,
      ...(dialect !== undefined ? { dialect } : {}),
      refAudioLang: runtime.refAudioLang === 'en' ? 'en' : 'zh',
      ...tls,
      ...(runtime.standaloneEnabled !== undefined ? { standaloneEnabled: runtime.standaloneEnabled } : {}),
      ...runtimeRecipeOf(descriptor),
    };
  }
  const runtime = brainRuntimeOf(descriptor);
  return { ...base, provider: inferProvider(runtime.endpoint), endpoint: runtime.endpoint, model: runtime.model };
}

/** 新建时的空白草稿（前台默认 omni 预设 + 它的默认协议 semantic-v5 + 参考音频语言中文 + TLS 校验证书；后台默认 custom 预设）。 */
export function blankEntry(role: ModelRole, id: string, now: number): SavedEntry {
  if (role === 'voice') {
    const preset = voiceProviderById(DEFAULT_VOICE_PROVIDER_ID);
    const dialect = defaultDialectOf(preset);
    // 新条目的 TLS 明确存「校验证书」（false）：从自签端点切过来时不会把「跳过校验」留在运行键里
    return { id, label: '', provider: preset.id, backendWsUrl: preset.endpoint, ...(dialect !== undefined ? { dialect } : {}), refAudioLang: 'zh', tlsInsecureSkipVerify: false, createdAt: now, updatedAt: now };
  }
  return { id, label: '', provider: 'custom', endpoint: '', model: '', createdAt: now, updatedAt: now };
}

export type EntryErrorCode = 'required' | 'wsScheme';
/** 字段 → 错误码（没错的字段不出现）。 */
export type EntryErrors = Readonly<Partial<Record<string, EntryErrorCode>>>;

export function isWsUrl(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return lower.startsWith('ws://') || lower.startsWith('wss://');
}

/** 校验：名称必填；前台 WS 地址必填且 ws:// / wss:// 开头；后台端点 / 模型名必填。 */
export function validateEntry(role: ModelRole, entry: SavedEntry): EntryErrors {
  const errors: Partial<Record<string, EntryErrorCode>> = {};
  if (entry.label.trim() === '') errors.label = 'required';
  if (role === 'voice') {
    const url = isVoiceEntry(entry) ? entry.backendWsUrl : '';
    if (url.trim() === '') errors.backendWsUrl = 'required';
    else if (!isWsUrl(url)) errors.backendWsUrl = 'wsScheme';
    return errors;
  }
  const brain = isVoiceEntry(entry) ? undefined : entry;
  if ((brain?.endpoint ?? '').trim() === '') errors.endpoint = 'required';
  if ((brain?.model ?? '').trim() === '') errors.model = 'required';
  return errors;
}

export function entryValid(errors: EntryErrors): boolean {
  return Object.keys(errors).length === 0;
}

/** 保存前规整：去首尾空白、空可选项删掉、updatedAt 盖成 now（壳文本段原样不 trim；[] / {} / false 保留）。 */
export function normalizeEntry(entry: SavedEntry, now: number): SavedEntry {
  const note = nonEmpty(entry.note)?.trim();
  if (isVoiceEntry(entry)) {
    const backendToken = nonEmpty(entry.backendToken);
    const refAudioLang = entry.refAudioLang === 'zh' || entry.refAudioLang === 'en' ? entry.refAudioLang : undefined;
    const checkpointProfileId = nonEmpty(entry.checkpointProfileId)?.trim();
    const model = nonEmpty(entry.model)?.trim();
    const voice = nonEmpty(entry.voice)?.trim();
    const provider = nonEmpty(entry.provider)?.trim() ?? inferVoiceProvider(entry);
    return {
      id: entry.id,
      label: entry.label.trim(),
      provider,
      backendWsUrl: entry.backendWsUrl.trim(),
      ...(backendToken !== undefined ? { backendToken } : {}),
      ...(entry.dialect !== undefined ? { dialect: entry.dialect } : {}),
      ...(provider === 'omni' ? { refAudioLang: refAudioLang ?? 'zh' } : {}),
      ...(checkpointProfileId !== undefined ? { checkpointProfileId } : {}),
      // 五项按「有没有这个键」原样带上（`[]` / `{}` / `false` 是值；壳文本段不 trim——段尾换行是训练壳的一部分）
      ...endpointSettingsOf(entry as unknown as Record<string, unknown>),
      ...(model !== undefined ? { model } : {}),
      ...(voice !== undefined ? { voice } : {}),
      ...(note !== undefined ? { note } : {}),
      createdAt: entry.createdAt > 0 ? entry.createdAt : now,
      updatedAt: now,
      ...(stamp(entry.lastUsedAt) > 0 ? { lastUsedAt: entry.lastUsedAt } : {}),
    };
  }
  const apiKey = nonEmpty(entry.apiKey);
  return {
    id: entry.id,
    label: entry.label.trim(),
    provider: entry.provider,
    endpoint: entry.endpoint.trim(),
    model: entry.model.trim(),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(note !== undefined ? { note } : {}),
    createdAt: entry.createdAt > 0 ? entry.createdAt : now,
    updatedAt: now,
    ...(stamp(entry.lastUsedAt) > 0 ? { lastUsedAt: entry.lastUsedAt } : {}),
  };
}

/** 按 id 替换（保持原位置），没有则追加到末尾。 */
export function upsertEntry<E extends SavedEntry>(list: readonly E[], entry: E): E[] {
  const index = list.findIndex((candidate) => candidate.id === entry.id);
  if (index === -1) return [...list, entry];
  return list.map((candidate, position) => (position === index ? entry : candidate));
}

export function removeEntry<E extends SavedEntry>(list: readonly E[], id: string): E[] {
  return list.filter((candidate) => candidate.id !== id);
}

/** 条目当前对应的服务商预设 id（存的 provider 不认识时按端点反推）。 */
export function providerOfEntry(entry: SavedBrainModel): BrainProviderId {
  const known = BRAIN_PROVIDERS.find((preset) => preset.id === entry.provider);
  return known !== undefined ? known.id : inferProvider(entry.endpoint);
}

/**
 * 编辑器里换服务商预设：端点 / 模型名只在「没填」或「还是上一个预设填的值」时跟着换（用户手改过的不覆盖，与 ConfigForm.mergeInitialValues 同思路）；
 * 换到自定义只记 provider、不动字段。
 */
export function applyProviderPreset(entry: SavedBrainModel, next: BrainProviderId): SavedBrainModel {
  const previous = presetDraft(providerById(providerOfEntry(entry)));
  const preset = providerById(next);
  const out: SavedBrainModel = { ...entry, provider: next };
  if (preset.id === 'custom') return out;
  if (entry.endpoint.trim() === '' || entry.endpoint === previous.endpoint) out.endpoint = preset.endpoint;
  const model = preset.models[0];
  if (model !== undefined && (entry.model.trim() === '' || entry.model === previous.model)) out.model = model;
  return out;
}

/** 前台条目当前对应的服务商预设 id（存的 provider 不认识 / 缺失时按 WS 地址反推）。 */
export function voiceProviderOfEntry(entry: SavedVoiceEndpoint): VoiceProviderId {
  return inferVoiceProvider(entry);
}

/**
 * 编辑器里换前台服务商（与 applyProviderPreset 同思路）：WS 地址只在「没填」或「还是上一个预设填的值」时换成新预设的地址
 * （新预设没有地址时清空——上一个预设的官方地址对新服务商没意义；手改过的不覆盖）；协议在新服务商不支持时清掉、
 * 不在其词表里时改成它的默认协议；新服务商不支持配方时清掉配方快照与 MiniCPM-o 5.5 专属项（profile / standalone / 壳 / unit 策略 / 解码策略），
 * TLS 是端点属性、两边都读，保留；
 * 模型名 / 音色只对有预设候选的服务商（GPT-Live / Gemini Live / Qwen-Omni Realtime）保留：没填或还是某个预设的默认候选值时
 * 预填新服务商默认，手改过的其它值保留；换到没有模型 / 音色候选的服务商（MiniCPM-o 5.5 / MOSS Live）时清掉。
 */
/** 本机 / 回环地址：不拿来推 GPT-Live 网关。 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

/**
 * 后台任务模型端点 → 同一网关上的 GPT-Live WS 地址（OpenAI 兼容网关通常同时开着 /v1/live/sessions，如自建网关
 * `https://gw.example.com/v1` → `wss://gw.example.com/v1/live/sessions`）。官方 api.openai.com、本机地址、
 * 非 http(s)、解析不了 → undefined（照旧用官方预填值）。只从用户自己的配置推，不内置任何组内地址。
 */
export function gptLiveEndpointFromBrainEndpoint(endpoint: string | undefined): string | undefined {
  const text = (endpoint ?? '').trim();
  if (text === '') return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const host = url.host.toLowerCase();
  if (host === 'api.openai.com' || LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return undefined;
  return `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}/v1/live/sessions`;
}

export interface VoicePresetOptions {
  /** 从后台模型推出的 GPT-Live 网关地址（gptLiveEndpointFromBrainEndpoint）：有就用它代替官方预填值。 */
  gptLiveEndpoint?: string;
}

export function applyVoiceProviderPreset(entry: SavedVoiceEndpoint, next: VoiceProviderId, options: VoicePresetOptions = {}): SavedVoiceEndpoint {
  const previous = voiceProviderById(voiceProviderOfEntry(entry));
  const preset = voiceProviderById(next);
  const presetEndpoint = (id: VoiceProviderId, fallback: string): string => (id === 'gpt-live' && options.gptLiveEndpoint !== undefined ? options.gptLiveEndpoint : fallback);
  // rest 里留着 TLS（端点属性，MiniCPM-o 5.5 / GPT-Live 都读）
  const { dialect, refAudioLang, checkpointProfileId, model, voice, standaloneEnabled, systemSegments, unitPolicy, decodingPolicy, ...rest } = entry;
  const out: SavedVoiceEndpoint = { ...rest, provider: preset.id };
  const url = entry.backendWsUrl.trim();
  // 手改过的地址不覆盖：只在空 / 仍是上一个服务商预填值（官方地址或推出来的网关地址）时换
  const previousValues = [previous.endpoint, presetEndpoint(previous.id, previous.endpoint)].filter((value) => value !== '');
  out.backendWsUrl = url === '' || previousValues.includes(url) ? presetEndpoint(preset.id, preset.endpoint) : entry.backendWsUrl;
  const fallback = defaultDialectOf(preset);
  const nextDialect = dialect !== undefined && preset.dialects.includes(dialect) ? dialect : fallback;
  if (nextDialect !== undefined) out.dialect = nextDialect;
  if (nextDialect === 'semantic-v5') out.refAudioLang = refAudioLang === 'en' ? 'en' : 'zh';
  if (preset.supportsRecipe) {
    if (checkpointProfileId !== undefined) out.checkpointProfileId = checkpointProfileId;
    // standalone / 壳 / unit 策略 / 解码策略只对 MiniCPM-o 5.5：换到 GPT-Live 清掉，留在 MiniCPM-o 5.5 原样保留
    Object.assign(out, endpointSettingsOf({ standaloneEnabled, systemSegments, unitPolicy, decodingPolicy }));
  }
  const sameProvider = previous.id === preset.id;
  const presetDefault = (value: string | undefined, key: 'models' | 'voices'): boolean => {
    const trimmed = value?.trim() ?? '';
    return trimmed === '' || (!sameProvider && VOICE_PROVIDERS.some((candidate) => candidate[key].includes(trimmed)));
  };
  const defaultModel = preset.models[0];
  if (defaultModel !== undefined) out.model = model !== undefined && !presetDefault(model, 'models') ? model : defaultModel;
  const defaultVoice = preset.voices[0];
  if (defaultVoice !== undefined) out.voice = voice !== undefined && !presetDefault(voice, 'voices') ? voice : defaultVoice;
  return out;
}

/** 条目里是否带了凭据（Token / API Key）。 */
export function entryHasSecret(entry: SavedEntry): boolean {
  return nonEmpty(isVoiceEntry(entry) ? entry.backendToken : entry.apiKey) !== undefined;
}

/** 明文凭据的脱敏显示：前 3 + *** + 后 3（短于 10 位只给 ***）。 */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 10) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

/** URL 的 host（含端口）；解析失败回原文去掉协议头。 */
export function endpointHost(url: string): string {
  const trimmed = url.trim();
  if (trimmed === '') return '';
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed.replace(/^[a-z]+:\/\//i, '').split('/')[0] ?? trimmed;
  }
}

/** 时间戳 → `YYYY-MM-DD HH:mm`（0 / 非法 → 空串；与语言无关，单测稳定）。 */
export function formatStamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
