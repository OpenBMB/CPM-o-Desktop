/**
 * 「已配置列表」纯函数层（components/settings/models/savedModels.ts）：
 * - parseSavedList：非数组 / 非对象项 / 缺必填字段过滤，可选字段只收非空，协议只认词表；
 * - 列表键状态 savedListState（旧核心没键 / 配置文件锁 / 可编辑）；
 * - activeEntryOf / isActiveEntry：前台比 WS 地址 + 协议归属（gpt-live / MiniCPM-o 5.5），GPT-Live 再比 liveModel / liveVoice；后台比端点 + 模型名（去首尾空白）；
 * - activationPayload：无 Token / Key 不写对应键；前台 dialect 总写（MiniCPM-o 5.5 没存 = semantic-v5，GPT-Live = gpt-live；切回 MiniCPM-o 5.5 必须写回）、
 *   MiniCPM-o 5.5 checkpointProfileId 总写（没钉 = 空串 = 跟随部署，不沿用上一个端点的）；GPT-Live 写 liveModel / liveVoice（没填用默认）、不写配方类键；
 * - importRuntimeEntry：空列表 + 已配置 → 生成（不快照 checkpoint profile；运行协议 gpt-live → GPT-Live 条目带模型名 / 音色）；
 *   占位端点 / 未配置 / 列表非空 / 键不存在 / 文件锁 → undefined；
 * - advancedExcludeOf：「高级设置」按运行协议扣键（gpt-live 扣 MiniCPM-o 5.5 专用键，MiniCPM-o 5.5 扣 liveModel / liveVoice）；
 * - validateEntry / normalizeEntry / upsertEntry / removeEntry / applyProviderPreset / newEntryId 前缀 / maskSecret / endpointHost / formatStamp；
 * - 前台服务商：parseSavedList / normalizeEntry / blankEntry / importRuntimeEntry 都带 provider（缺省按 WS 地址反推、当前配置记 omni）；
 *   applyVoiceProviderPreset（WS 地址只在空 / 等于上一预设值时换、协议与配方按新服务商清理、GPT-Live 预填模型名 / 音色）。
 */
import { describe, expect, it } from 'vitest';
import {
  BRAIN_PLACEHOLDER_ENDPOINT,
  BRAIN_RUNTIME_FIELDS,
  LEGACY_BRAIN_PLACEHOLDER_ENDPOINTS,
  ENTRY_ID_PREFIX,
  GPT_LIVE_ONLY_VOICE_FIELDS,
  MOSS_ONLY_VOICE_FIELDS,
  O5_ONLY_VOICE_FIELDS,
  ROLE_ENTRY_MANAGED_FIELDS,
  ROLE_NAMESPACE,
  SAVED_LIST_KEY,
  VOICE_RUNTIME_FIELDS,
  activationPayload,
  activeEntryOf,
  advancedExcludeOf,
  applyProviderPreset,
  applyVoiceProviderPreset,
  blankEntry,
  brainEndpointIsPlaceholder,
  endpointHost,
  entryHasSecret,
  entryLiveModel,
  entryLiveVoice,
  entryModelOf,
  entryVoiceOf,
  entryProfileId,
  entryValid,
  formatStamp,
  importRuntimeEntry,
  isActiveEntry,
  maskSecret,
  newEntryId,
  normalizeEntry,
  parseSavedList,
  providerOfEntry,
  removeEntry,
  runtimeConfigured,
  savedEntriesOf,
  savedListState,
  upsertEntry,
  validateEntry,
  voiceProviderOfEntry,
  type SavedBrainModel,
  type SavedVoiceEndpoint,
} from '../src/components/settings/models/savedModels';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> = {}): ConfigFieldDescriptor {
  return { key, kind: typeof value === 'object' ? 'json' : 'string', defaultValue: value, value, uiHint: { label: key, tier: 'common' }, ...extra };
}

const secret = (set: boolean): unknown => ({ set, masked: set ? 'sk-***abc' : '' });

function voiceDescriptor(
  overrides: { url?: string; list?: unknown; listSource?: ConfigFieldDescriptor['source']; withList?: boolean; dialect?: string; checkpoint?: string; liveModel?: string; liveVoice?: string; providerModel?: string; providerVoice?: string } = {},
): ConfigNamespaceDescriptor {
  const { url = '', list = [], listSource, withList = true, dialect = 'semantic-v5', checkpoint = '', liveModel, liveVoice, providerModel, providerVoice } = overrides;
  return {
    namespace: 'o5-adapter',
    label: 'Voice',
    version: 1,
    fields: [
      field('backendWsUrl', url),
      field('backendToken', secret(false), { kind: 'secret' }),
      field('dialect', dialect, { kind: 'enum', enumOptions: ['semantic-v5', 'gpt-live', 'moss-live', 'gemini-live', 'qwen-omni-realtime'] }),
      field('checkpointProfileId', checkpoint),
      // liveModel / liveVoice：旧核心没有（不给 = 不出这两个字段）
      ...(liveModel !== undefined ? [field('liveModel', liveModel)] : []),
      ...(liveVoice !== undefined ? [field('liveVoice', liveVoice)] : []),
      ...(providerModel !== undefined ? [field('providerModel', providerModel)] : []),
      ...(providerVoice !== undefined ? [field('providerVoice', providerVoice)] : []),
      ...(withList ? [field('savedEndpoints', list, { kind: 'json', defaultValue: [], ...(listSource !== undefined ? { source: listSource, sourceFile: '/x/config.json' } : {}) })] : []),
    ],
  };
}

function brainDescriptor(overrides: { endpoint?: string; model?: string; source?: ConfigFieldDescriptor['source']; list?: unknown; withList?: boolean; keySet?: boolean } = {}): ConfigNamespaceDescriptor {
  // 缺省就是「从没配过」的形态：端点 = 本发行的开箱默认（BRAIN_PLACEHOLDER_ENDPOINT，各发行版取值不同，所以不写字面量）
  const { endpoint = BRAIN_PLACEHOLDER_ENDPOINT, model = 'demo-model-v1', source, list = [], withList = true, keySet = false } = overrides;
  return {
    namespace: 'brain',
    label: 'Brain',
    version: 2,
    fields: [
      field('endpoint', endpoint, { defaultValue: BRAIN_PLACEHOLDER_ENDPOINT, ...(source !== undefined ? { source } : {}) }),
      field('model', model, { defaultValue: 'demo-model-v1' }),
      field('apiKey', secret(keySet), { kind: 'secret' }),
      ...(withList ? [field('savedModels', list, { kind: 'json', defaultValue: [] })] : []),
    ],
  };
}

const VOICE_A: SavedVoiceEndpoint = { id: 've_a', label: 'F9T3', backendWsUrl: 'wss://a:1/v1', dialect: 'semantic-v5', createdAt: 1, updatedAt: 1 };
const VOICE_B: SavedVoiceEndpoint = { id: 've_b', label: '850187', backendWsUrl: 'ws://b:2', backendToken: 'tok-0123456789', checkpointProfileId: 'cp1', createdAt: 2, updatedAt: 2 };
const LIVE_A: SavedVoiceEndpoint = { id: 've_l', label: '兼容网关', provider: 'gpt-live', backendWsUrl: 'wss://gw.example.com/v1/live/sessions', backendToken: 'sk-live-0123456789', dialect: 'gpt-live', model: 'gpt-live-1', voice: 'cedar', createdAt: 3, updatedAt: 3 };
const BRAIN_A: SavedBrainModel = { id: 'bm_a', label: 'DeepSeek', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', createdAt: 1, updatedAt: 1 };
const BRAIN_B: SavedBrainModel = { id: 'bm_b', label: 'Center', provider: 'custom', endpoint: 'https://llm.example/v1', model: 'glm-5.2', apiKey: 'sk-0123456789abc', createdAt: 2, updatedAt: 2 };

describe('常量', () => {
  it('角色 → 配置面 / 列表键 / id 前缀；运行键与旧卡片字段同口径', () => {
    expect(ROLE_NAMESPACE).toEqual({ voice: 'o5-adapter', brain: 'brain' });
    expect(SAVED_LIST_KEY).toEqual({ voice: 'savedEndpoints', brain: 'savedModels' });
    expect(ENTRY_ID_PREFIX).toEqual({ voice: 've_', brain: 'bm_' });
    expect(VOICE_RUNTIME_FIELDS).toEqual(['backendWsUrl', 'backendToken']);
    expect(BRAIN_RUNTIME_FIELDS).toEqual(['endpoint', 'model', 'apiKey']);
  });
  it('newEntryId：前缀 + 8 位 [a-z0-9]；random 注入可复现', () => {
    expect(newEntryId('voice')).toMatch(/^ve_[a-z0-9]{8}$/);
    expect(newEntryId('brain')).toMatch(/^bm_[a-z0-9]{8}$/);
    expect(newEntryId('brain', () => 0)).toBe('bm_aaaaaaaa');
    expect(newEntryId('voice', () => 0.999999)).toBe('ve_99999999');
    expect(newEntryId('voice', () => 1)).toBe('ve_99999999');
  });
});

describe('parseSavedList', () => {
  it('非数组 → 空；非对象 / 缺 id / 缺 label / 缺必填字段的项丢弃；可选字段只收非空字符串；协议只认词表', () => {
    expect(parseSavedList('voice', undefined)).toEqual([]);
    expect(parseSavedList('voice', { id: 'x' })).toEqual([]);
    const voice = parseSavedList('voice', [
      null,
      'str',
      { id: '', label: 'no id', backendWsUrl: 'ws://x' },
      { id: 've_1', label: '', backendWsUrl: 'ws://x' },
      { id: 've_2', label: 'no url' },
      { id: 've_3', label: 'ok', backendWsUrl: 'wss://ok', backendToken: '', dialect: 'nope', checkpointProfileId: ' ', note: 'n', createdAt: 5, updatedAt: '7' },
      { id: 've_4', label: 'dialect', backendWsUrl: 'wss://d', dialect: 'semantic-v5' },
    ]);
    expect(voice.map((entry) => entry.id)).toEqual(['ve_3', 've_4']);
    expect(voice[0]).toEqual({ id: 've_3', label: 'ok', provider: 'omni', backendWsUrl: 'wss://ok', note: 'n', createdAt: 5, updatedAt: 0 });
    expect(voice[1]).toMatchObject({ provider: 'omni', dialect: 'semantic-v5' });
  });
  it('GPT-Live 条目：协议 gpt-live 在词表里；model / voice 只收非空字符串', () => {
    const [live, blank] = parseSavedList('voice', [
      { ...LIVE_A },
      { id: 've_m', label: 'blank', provider: 'gpt-live', backendWsUrl: 'wss://api.openai.com/v1/live/sessions', model: ' ', voice: 3 },
    ]) as SavedVoiceEndpoint[];
    expect(live).toEqual(LIVE_A);
    expect(blank).not.toHaveProperty('model');
    expect(blank).not.toHaveProperty('voice');
    expect(entryLiveModel(blank!)).toBe('gpt-live-1');
    expect(entryLiveVoice(blank!)).toBe('marin');
    expect(entryLiveVoice({ ...LIVE_A, voice: ' ash ' })).toBe('ash');
  });
  it('前台 provider：缺失 / 空串按 WS 地址反推（/v1/live/sessions → gpt-live）；存了就原样保留（含不认识的，显示时再反推）', () => {
    const voice = parseSavedList('voice', [
      { id: 've_1', label: 'legacy', backendWsUrl: 'wss://h:1/v1/realtime' },
      { id: 've_2', label: 'live', provider: '', backendWsUrl: 'wss://api.openai.com/v1/live/sessions' },
      { id: 've_3', label: 'kept', provider: 'omni', backendWsUrl: 'wss://gw.example/v1/live/sessions' },
      { id: 've_4', label: 'future', provider: 'future-vendor', backendWsUrl: 'wss://gw.example/v1/live/sessions/' },
    ]) as SavedVoiceEndpoint[];
    expect(voice.map((entry) => entry.provider)).toEqual(['omni', 'gpt-live', 'omni', 'future-vendor']);
    expect(voice.map((entry) => voiceProviderOfEntry(entry))).toEqual(['omni', 'gpt-live', 'omni', 'gpt-live']);
  });
  it('后台：缺端点 / 模型名丢弃；provider 缺失按端点反推；apiKey 只收非空', () => {
    const brain = parseSavedList('brain', [
      { id: 'bm_1', label: 'no model', endpoint: 'https://e' },
      { id: 'bm_2', label: 'no endpoint', model: 'm' },
      { id: 'bm_3', label: 'infer', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: '' },
      { id: 'bm_4', label: 'keep', provider: 'zhipu', endpoint: 'https://x', model: 'm', apiKey: 'sk-1' },
    ]);
    expect(brain.map((entry) => entry.id)).toEqual(['bm_3', 'bm_4']);
    expect(brain[0]).toEqual({ id: 'bm_3', label: 'infer', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', createdAt: 0, updatedAt: 0 });
    expect(brain[1]).toMatchObject({ provider: 'zhipu', apiKey: 'sk-1' });
  });
  it('savedEntriesOf / savedListState：键不存在 → unsupported + 空；source=file → locked；否则 editable', () => {
    expect(savedListState(undefined, 'voice')).toBe('unsupported');
    expect(savedListState(voiceDescriptor({ withList: false }), 'voice')).toBe('unsupported');
    expect(savedEntriesOf(voiceDescriptor({ withList: false }), 'voice')).toEqual([]);
    expect(savedListState(voiceDescriptor({ listSource: 'file' }), 'voice')).toBe('locked');
    expect(savedListState(voiceDescriptor({ listSource: 'db' }), 'voice')).toBe('editable');
    expect(savedListState(brainDescriptor(), 'brain')).toBe('editable');
    expect(savedEntriesOf(brainDescriptor({ list: [BRAIN_A, { bad: true }] }), 'brain')).toEqual([BRAIN_A]);
  });
});

describe('activeEntryOf / isActiveEntry', () => {
  it('前台：backendWsUrl 与运行键一致（去首尾空白）的那条；运行键为空没有使用中', () => {
    const descriptor = voiceDescriptor({ url: ' ws://b:2 ' });
    expect(activeEntryOf('voice', [VOICE_A, VOICE_B], descriptor)?.id).toBe('ve_b');
    expect(isActiveEntry('voice', VOICE_A, descriptor)).toBe(false);
    expect(activeEntryOf('voice', [VOICE_A, VOICE_B], voiceDescriptor({ url: '' }))).toBeUndefined();
    // 后台条目丢进前台判定不算
    expect(isActiveEntry('voice', BRAIN_A, descriptor)).toBe(false);
  });
  it('前台协议归属：同一地址存了 MiniCPM-o 5.5 与 GPT-Live 两条时，只亮与运行协议同一家的那条', () => {
    const url = LIVE_A.backendWsUrl;
    const o5Twin: SavedVoiceEndpoint = { ...VOICE_A, id: 've_twin', provider: 'omni', backendWsUrl: url };
    expect(activeEntryOf('voice', [o5Twin, LIVE_A], voiceDescriptor({ url, dialect: 'gpt-live', liveModel: 'gpt-live-1', liveVoice: 'cedar' }))?.id).toBe('ve_l');
    expect(activeEntryOf('voice', [LIVE_A, o5Twin], voiceDescriptor({ url, dialect: 'semantic-v5', liveModel: 'gpt-live-1', liveVoice: 'marin' }))?.id).toBe('ve_twin');
  });
  it('GPT-Live：再比 liveModel / liveVoice（同一网关存了几种音色时只亮正在用的）；运行键没有这两个键（旧核心）就只比地址', () => {
    const url = LIVE_A.backendWsUrl;
    const marin: SavedVoiceEndpoint = { ...LIVE_A, id: 've_marin', voice: undefined };
    const descriptor = voiceDescriptor({ url, dialect: 'gpt-live', liveModel: 'gpt-live-1', liveVoice: 'marin' });
    expect(activeEntryOf('voice', [LIVE_A, marin], descriptor)?.id).toBe('ve_marin');
    expect(isActiveEntry('voice', LIVE_A, descriptor)).toBe(false);
    expect(isActiveEntry('voice', { ...LIVE_A, model: 'gpt-live-2' }, voiceDescriptor({ url, dialect: 'gpt-live', liveModel: 'gpt-live-1', liveVoice: 'cedar' }))).toBe(false);
    expect(isActiveEntry('voice', LIVE_A, voiceDescriptor({ url, dialect: 'gpt-live' }))).toBe(true);
  });
  it('后台：端点 + 模型名都一致才算；只有端点一致不算', () => {
    const descriptor = brainDescriptor({ endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
    expect(activeEntryOf('brain', [BRAIN_B, BRAIN_A], descriptor)?.id).toBe('bm_a');
    expect(isActiveEntry('brain', { ...BRAIN_A, model: 'deepseek-reasoner' }, descriptor)).toBe(false);
    expect(isActiveEntry('brain', VOICE_A, descriptor)).toBe(false);
    expect(activeEntryOf('brain', [BRAIN_A], brainDescriptor({ model: '' }))).toBeUndefined();
  });
});

describe('activationPayload', () => {
  it('前台：只写条目里有且非空的键；无 Token 不写 backendToken', () => {
    expect(activationPayload('voice', VOICE_A)).toEqual({ backendWsUrl: 'wss://a:1/v1', dialect: 'semantic-v5', refAudioLang: 'zh', checkpointProfileId: '' });
    // 没存协议的旧 MiniCPM-o 5.5 条目也迁移到 semantic-v5
    expect(activationPayload('voice', VOICE_B)).toEqual({ backendWsUrl: 'ws://b:2', backendToken: 'tok-0123456789', dialect: 'semantic-v5', refAudioLang: 'zh', checkpointProfileId: 'cp1' });
    expect(activationPayload('voice', { ...VOICE_A, backendToken: '   ' })).not.toHaveProperty('backendToken');
  });
  it('GPT-Live：写 backendWsUrl / backendToken（有才写）/ dialect=gpt-live / liveModel / liveVoice；不写配方类键', () => {
    expect(activationPayload('voice', LIVE_A)).toEqual({
      backendWsUrl: 'wss://gw.example.com/v1/live/sessions',
      backendToken: 'sk-live-0123456789',
      dialect: 'gpt-live',
      liveModel: 'gpt-live-1',
      liveVoice: 'cedar',
    });
    // 没填模型名 / 音色 → 默认；没 Token 不写；存了别的协议（脏数据）也按服务商写 gpt-live；钉的 profile 不写
    const bare: SavedVoiceEndpoint = { id: 've_x', label: 'x', provider: 'gpt-live', backendWsUrl: ' wss://api.openai.com/v1/live/sessions ', dialect: 'semantic-v5', checkpointProfileId: 'cp1', createdAt: 1, updatedAt: 1 };
    expect(activationPayload('voice', bare)).toEqual({ backendWsUrl: 'wss://api.openai.com/v1/live/sessions', dialect: 'gpt-live', liveModel: 'gpt-live-1', liveVoice: 'marin' });
    // 按地址反推的 GPT-Live 旧条目（没存 provider）同样
    expect(activationPayload('voice', { ...bare, provider: undefined })).toMatchObject({ dialect: 'gpt-live', liveModel: 'gpt-live-1' });
  });
  it('从 GPT-Live 切回 MiniCPM-o 5.5：MiniCPM-o 5.5 条目的 payload 带回 semantic-v5（存了 gpt-live 的脏 MiniCPM-o 5.5 条目也改写），并清掉 profile', () => {
    const live = activationPayload('voice', LIVE_A);
    const back = activationPayload('voice', VOICE_A);
    expect(live.dialect).toBe('gpt-live');
    expect(back.dialect).toBe('semantic-v5');
    expect(back.checkpointProfileId).toBe('');
    expect(back).not.toHaveProperty('liveModel');
    expect(activationPayload('voice', { ...VOICE_A, dialect: 'gpt-live' }).dialect).toBe('semantic-v5');
  });
  it('前台 profile：没钉 / 空白 → 写空串跟随部署（清掉上一个端点留下的）；钉了写去空白后的值', () => {
    // 10-10 实测：从钉了 o5-0930… 的端点切到没钉的 family10 部署，旧实现不写这个键，init 带着 o5-0930… 被部署拒掉
    expect(activationPayload('voice', { ...VOICE_B, checkpointProfileId: undefined }).checkpointProfileId).toBe('');
    expect(activationPayload('voice', { ...VOICE_B, checkpointProfileId: '   ' }).checkpointProfileId).toBe('');
    expect(activationPayload('voice', { ...VOICE_B, checkpointProfileId: ' cp2 ' }).checkpointProfileId).toBe('cp2');
    expect(entryProfileId(VOICE_A)).toBeUndefined();
    expect(entryProfileId(VOICE_B)).toBe('cp1');
  });
  it('后台：endpoint + model；无 Key 不写 apiKey；角色与条目形状不配 → 空对象', () => {
    expect(activationPayload('brain', BRAIN_A)).toEqual({ endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
    expect(activationPayload('brain', BRAIN_B)).toEqual({ endpoint: 'https://llm.example/v1', model: 'glm-5.2', apiKey: 'sk-0123456789abc' });
    expect(activationPayload('brain', VOICE_A)).toEqual({});
    expect(activationPayload('voice', BRAIN_A)).toEqual({});
  });
});

describe('runtimeConfigured / importRuntimeEntry', () => {
  it('占位判定（12-01 起不看 source：core 启动把默认值写进库，source=db 也可能是没改过）：留空 / 等于默认 → 占位；其余不算', () => {
    expect(brainEndpointIsPlaceholder(undefined)).toBe(true);
    expect(brainEndpointIsPlaceholder({ value: '', defaultValue: 'http://x' })).toBe(true);
    // 代码默认（BRAIN_PLACEHOLDER_ENDPOINT = 本发行的开箱默认端点）：三个 source 档都算占位
    expect(brainEndpointIsPlaceholder({ value: BRAIN_PLACEHOLDER_ENDPOINT, defaultValue: BRAIN_PLACEHOLDER_ENDPOINT, source: 'default' })).toBe(true);
    expect(brainEndpointIsPlaceholder({ value: BRAIN_PLACEHOLDER_ENDPOINT, defaultValue: BRAIN_PLACEHOLDER_ENDPOINT, source: 'db' })).toBe(true);
    expect(brainEndpointIsPlaceholder({ value: ` ${BRAIN_PLACEHOLDER_ENDPOINT} `, source: 'db' })).toBe(true);
    expect(brainEndpointIsPlaceholder({ value: BRAIN_PLACEHOLDER_ENDPOINT, defaultValue: BRAIN_PLACEHOLDER_ENDPOINT })).toBe(true);
    // 等于描述符自己给的 defaultValue（核心换过默认值、与前端这份对不上时）：照样算占位
    expect(brainEndpointIsPlaceholder({ value: 'https://llm.example.com/v1', defaultValue: 'https://llm.example.com/v1', source: 'db' })).toBe(true);
    // 历代旧默认（seedDefaults 不覆盖已有行，老库里就是这个值）：没有 defaultValue 可比也要算占位，
    // 否则默认端点一换，老库那行旧种子就变成「用户自己配的端点」，被自动导成一条指向死地址的「当前配置」。
    // 与 admin-server 的 LEGACY_BRAIN_ENDPOINT_DEFAULTS 同口径同内容。
    expect(LEGACY_BRAIN_PLACEHOLDER_ENDPOINTS).toContain('http://localhost:8000/v1');
    for (const legacy of LEGACY_BRAIN_PLACEHOLDER_ENDPOINTS) {
      expect(brainEndpointIsPlaceholder({ value: legacy, source: 'db' })).toBe(true);
      expect(brainEndpointIsPlaceholder({ value: ` ${legacy} `, defaultValue: BRAIN_PLACEHOLDER_ENDPOINT, source: 'db' })).toBe(true);
    }
    // 用户真改过：既不是代码默认也不是描述符默认 → 不算占位。
    // 样例端点刻意用 example.com：发行口径换了谁都不会撞上它（写 api.deepseek.com 的话国内发行版那棵树里这条会翻成 true）
    expect(brainEndpointIsPlaceholder({ value: 'https://llm.example.com/v1', defaultValue: BRAIN_PLACEHOLDER_ENDPOINT })).toBe(false);
    expect(runtimeConfigured('voice', voiceDescriptor({ url: '' }))).toBe(false);
    expect(runtimeConfigured('voice', voiceDescriptor({ url: 'wss://a' }))).toBe(true);
    expect(runtimeConfigured('brain', brainDescriptor())).toBe(false);
    expect(runtimeConfigured('brain', brainDescriptor({ endpoint: 'https://e', model: '' }))).toBe(false);
    expect(runtimeConfigured('brain', brainDescriptor({ endpoint: 'https://e' }))).toBe(true);
  });
  it('空列表 + 已配置 → 一条「当前配置」（前台带协议 / 配方快照，后台带反推的服务商），token / key 留空', () => {
    const voice = importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://h:1/v1', dialect: 'semantic-v5', checkpoint: 'cp9' }), { label: '当前配置', now: 100, id: 've_fixed' });
    // profile 不快照：导入的「当前配置」也跟随部署（部署换了 checkpoint 不会因旧 profile 被拒）
    expect(voice).toEqual({ id: 've_fixed', label: '当前配置', provider: 'omni', backendWsUrl: 'wss://h:1/v1', dialect: 'semantic-v5', refAudioLang: 'zh', createdAt: 100, updatedAt: 100 });
    // 运行键是 o5-adapter（MiniCPM-o 5.5 协议）：地址长得像 GPT-Live 也记 omni
    const lookalike = importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://gw/v1/live/sessions' }), { label: 'x', now: 1, id: 've_x' });
    expect(lookalike).toMatchObject({ provider: 'omni' });
    // 运行协议是 gpt-live：导成 GPT-Live 条目（带运行键里的模型名 / 音色；旧核心没有这两个键就用默认）
    const live = importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://gw.example.com/v1/live/sessions', dialect: 'gpt-live', liveModel: 'gpt-live-1', liveVoice: 'cedar' }), { label: '当前配置', now: 5, id: 've_live' });
    expect(live).toEqual({ id: 've_live', label: '当前配置', provider: 'gpt-live', backendWsUrl: 'wss://gw.example.com/v1/live/sessions', dialect: 'gpt-live', model: 'gpt-live-1', voice: 'cedar', createdAt: 5, updatedAt: 5 });
    expect(importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://gw/v1/live/sessions', dialect: 'gpt-live' }), { label: 'x', now: 1, id: 've_y' })).toMatchObject({ model: 'gpt-live-1', voice: 'marin' });
    const brain = importRuntimeEntry('brain', brainDescriptor({ endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keySet: true }), { label: 'Current', now: 7 });
    expect(brain).toMatchObject({ label: 'Current', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', createdAt: 7, updatedAt: 7 });
    expect(brain?.id).toMatch(/^bm_[a-z0-9]{8}$/);
    expect(brain).not.toHaveProperty('apiKey');
  });
  it('占位端点 / 未配置 / 列表非空 / 键不存在 / 文件锁 → undefined', () => {
    const options = { label: 'x', now: 1 };
    expect(importRuntimeEntry('brain', brainDescriptor(), options)).toBeUndefined();
    expect(importRuntimeEntry('voice', voiceDescriptor({ url: '' }), options)).toBeUndefined();
    expect(importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://a', list: [VOICE_A] }), options)).toBeUndefined();
    expect(importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://a', withList: false }), options)).toBeUndefined();
    expect(importRuntimeEntry('voice', voiceDescriptor({ url: 'wss://a', listSource: 'file' }), options)).toBeUndefined();
    expect(importRuntimeEntry('voice', undefined, options)).toBeUndefined();
  });
});

describe('validateEntry / normalizeEntry', () => {
  it('名称必填；前台 WS 地址必填且 ws:// / wss:// 开头；后台端点 / 模型名必填', () => {
    expect(validateEntry('voice', blankEntry('voice', 've_n', 1))).toEqual({ label: 'required', backendWsUrl: 'required' });
    expect(validateEntry('voice', { ...VOICE_A, backendWsUrl: 'https://a' })).toEqual({ backendWsUrl: 'wsScheme' });
    expect(validateEntry('voice', { ...VOICE_A, backendWsUrl: ' WSS://A ' })).toEqual({});
    expect(validateEntry('brain', blankEntry('brain', 'bm_n', 1))).toEqual({ label: 'required', endpoint: 'required', model: 'required' });
    expect(validateEntry('brain', { ...BRAIN_A, model: '  ' })).toEqual({ model: 'required' });
    expect(entryValid(validateEntry('brain', BRAIN_A))).toBe(true);
    expect(entryValid({ label: 'required' })).toBe(false);
    // 新条目的 TLS 明确存「不跳过」（false）：从自签端点切过来不会把「跳过校验」留在运行键里
    expect(blankEntry('voice', 've_n', 1)).toEqual({ id: 've_n', label: '', provider: 'omni', backendWsUrl: '', dialect: 'semantic-v5', refAudioLang: 'zh', tlsInsecureSkipVerify: false, createdAt: 1, updatedAt: 1 });
    expect(blankEntry('brain', 'bm_n', 1)).toMatchObject({ provider: 'custom', endpoint: '', model: '' });
  });
  it('normalizeEntry：去空白、空可选项删掉、createdAt 为 0 时补 now、updatedAt 盖成 now', () => {
    const voice = normalizeEntry({ ...VOICE_B, label: ' 名 ', backendWsUrl: ' ws://b:2 ', backendToken: '', note: ' ', checkpointProfileId: ' cp ', createdAt: 0 }, 50);
    expect(voice).toEqual({ id: 've_b', label: '名', provider: 'omni', backendWsUrl: 'ws://b:2', refAudioLang: 'zh', checkpointProfileId: 'cp', createdAt: 50, updatedAt: 50 });
    // 前台 provider：缺失按地址反推补上；存了的原样保留（去首尾空白）
    expect(normalizeEntry({ ...VOICE_A, backendWsUrl: 'wss://api.openai.com/v1/live/sessions' }, 1)).toMatchObject({ provider: 'gpt-live' });
    expect(normalizeEntry({ ...VOICE_A, provider: ' omni ' }, 1)).toMatchObject({ provider: 'omni' });
    // GPT-Live 模型名 / 音色去空白，空白删掉
    expect(normalizeEntry({ ...LIVE_A, model: ' gpt-live-1 ', voice: ' sage ' }, 9)).toMatchObject({ model: 'gpt-live-1', voice: 'sage' });
    const cleared = normalizeEntry({ ...LIVE_A, model: '', voice: '  ' }, 9);
    expect(cleared).not.toHaveProperty('model');
    expect(cleared).not.toHaveProperty('voice');
    const brain = normalizeEntry({ ...BRAIN_B, endpoint: ' https://llm.example/v1 ', model: ' glm ', apiKey: ' ', note: 'ok' }, 60);
    expect(brain).toEqual({ id: 'bm_b', label: 'Center', provider: 'custom', endpoint: 'https://llm.example/v1', model: 'glm', note: 'ok', createdAt: 2, updatedAt: 60 });
  });
});

describe('upsertEntry / removeEntry / applyProviderPreset / 其它', () => {
  it('upsert 按 id 原位替换，没有则追加；remove 按 id', () => {
    const replaced = upsertEntry([BRAIN_A, BRAIN_B], { ...BRAIN_A, label: 'DS2' });
    expect(replaced.map((entry) => entry.label)).toEqual(['DS2', 'Center']);
    const appended = upsertEntry([BRAIN_A], BRAIN_B);
    expect(appended.map((entry) => entry.id)).toEqual(['bm_a', 'bm_b']);
    expect(removeEntry([BRAIN_A, BRAIN_B], 'bm_a')).toEqual([BRAIN_B]);
    expect(removeEntry([BRAIN_A], 'nope')).toEqual([BRAIN_A]);
  });
  it('applyProviderPreset：空字段 / 上一个预设填的值跟着换，手改过的不覆盖；换到自定义只记 provider', () => {
    const blank = blankEntry('brain', 'bm_n', 1) as SavedBrainModel;
    const deepseek = applyProviderPreset(blank, 'deepseek');
    expect(deepseek).toMatchObject({ provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
    const zhipu = applyProviderPreset(deepseek, 'zhipu');
    expect(zhipu).toMatchObject({ provider: 'zhipu', endpoint: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5' });
    const typed = applyProviderPreset({ ...deepseek, model: 'my-finetune' }, 'zhipu');
    expect(typed).toMatchObject({ endpoint: 'https://open.bigmodel.cn/api/paas/v4', model: 'my-finetune' });
    const custom = applyProviderPreset(zhipu, 'custom');
    expect(custom).toMatchObject({ provider: 'custom', endpoint: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5' });
    expect(providerOfEntry({ ...BRAIN_A, provider: 'unknown-vendor' })).toBe('deepseek');
    expect(providerOfEntry(BRAIN_B)).toBe('custom');
  });
  it('applyVoiceProviderPreset：WS 地址空 / 等于上一预设值才换，手改过的不覆盖；协议 / 配方按新服务商清理或补默认', () => {
    const blank = blankEntry('voice', 've_n', 1) as SavedVoiceEndpoint;
    const live = applyVoiceProviderPreset({ ...blank, checkpointProfileId: 'cp1' }, 'gpt-live');
    // 协议换成 gpt-live（固定），配方清掉，模型名 / 音色预填默认；TLS 是端点属性，留着
    expect(live).toEqual({ id: 've_n', label: '', provider: 'gpt-live', backendWsUrl: 'wss://api.openai.com/v1/live/sessions', dialect: 'gpt-live', tlsInsecureSkipVerify: false, model: 'gpt-live-1', voice: 'marin', createdAt: 1, updatedAt: 1 });
    // 官方地址是上一预设填的 → 回 omni 时清空（omni 不预填地址），协议补默认 semantic-v5，模型名 / 音色清掉
    const back = applyVoiceProviderPreset({ ...live, voice: 'cedar' }, 'omni');
    expect(back).toMatchObject({ provider: 'omni', backendWsUrl: '', dialect: 'semantic-v5' });
    expect(back).not.toHaveProperty('model');
    expect(back).not.toHaveProperty('voice');
    // 同为 GPT-Live：手填的模型名 / 音色保留
    expect(applyVoiceProviderPreset({ ...live, model: 'gpt-live-2', voice: 'ash' }, 'gpt-live')).toMatchObject({ model: 'gpt-live-2', voice: 'ash' });
    // 手改过的地址（兼容网关）不覆盖
    const gateway = applyVoiceProviderPreset({ ...live, backendWsUrl: 'wss://gw.example/v1/live/sessions' }, 'omni');
    expect(gateway.backendWsUrl).toBe('wss://gw.example/v1/live/sessions');
    // omni 已填的部署地址换到 gpt-live 也不覆盖；协议改 gpt-live、配方清掉，Token 保留
    const typed = applyVoiceProviderPreset(VOICE_B, 'gpt-live');
    expect(typed).toMatchObject({ provider: 'gpt-live', backendWsUrl: 'ws://b:2', backendToken: 'tok-0123456789', dialect: 'gpt-live' });
    expect(typed).not.toHaveProperty('checkpointProfileId');
    // 同服务商：历史协议不在新词表 → 改为 semantic-v5
    expect(applyVoiceProviderPreset(VOICE_B, 'omni')).toMatchObject({ provider: 'omni', backendWsUrl: 'ws://b:2', dialect: 'semantic-v5', checkpointProfileId: 'cp1' });
    expect(applyVoiceProviderPreset({ ...VOICE_A, dialect: 'bogus' as SavedVoiceEndpoint['dialect'] }, 'omni').dialect).toBe('semantic-v5');
  });
  it('advancedExcludeOf：前台 = 条目管的键 + 按运行协议不生效的一组；后台只扣条目管的键', () => {
    const o5 = advancedExcludeOf('voice', voiceDescriptor({ dialect: 'semantic-v5' }));
    expect(o5).toEqual([...ROLE_ENTRY_MANAGED_FIELDS.voice, ...GPT_LIVE_ONLY_VOICE_FIELDS, ...MOSS_ONLY_VOICE_FIELDS]);
    expect(o5).toContain('liveModel');
    expect(o5).toContain('mossModel');
    expect(o5).not.toContain('checkpointProfileId');
    expect(o5).not.toContain('maxSliceNums');
    const live = advancedExcludeOf('voice', voiceDescriptor({ dialect: 'gpt-live' }));
    expect(live).toEqual([...ROLE_ENTRY_MANAGED_FIELDS.voice, ...O5_ONLY_VOICE_FIELDS, ...MOSS_ONLY_VOICE_FIELDS]);
    expect(live).not.toContain('liveVoice');
    expect(live).toContain('mossVideoSource');
    const moss = advancedExcludeOf('voice', voiceDescriptor({ dialect: 'moss-live' }));
    expect(moss).toEqual([...ROLE_ENTRY_MANAGED_FIELDS.voice, ...O5_ONLY_VOICE_FIELDS, ...GPT_LIVE_ONLY_VOICE_FIELDS]);
    expect(moss).not.toContain('mossModel');
    expect(moss).toContain('liveModel');
    for (const key of ['systemSegments', 'checkpointProfileId', 'unitPolicy', 'nonSpokenScheduling', 'mediaMode', 'maxSliceNums', 'queueGate', 'queueDoneTimeoutMs', 'generateAudio']) {
      expect(live, key).toContain(key);
    }
    // 两组互不相交；与条目管的键只许在 refAudioLang 上重合——它既只对 MiniCPM-o 5.5 生效（协议组），又归条目的
    // 「参考音频语言」行管（整面里不出），两处都列是有意的，别的键再重合就是归属表写错了
    for (const key of O5_ONLY_VOICE_FIELDS) expect(GPT_LIVE_ONLY_VOICE_FIELDS).not.toContain(key);
    expect([...O5_ONLY_VOICE_FIELDS, ...GPT_LIVE_ONLY_VOICE_FIELDS].filter((key) => ROLE_ENTRY_MANAGED_FIELDS.voice.includes(key))).toEqual(['refAudioLang']);
    // 配置面没到 / 协议空 = 按 MiniCPM-o 5.5
    expect(advancedExcludeOf('voice', undefined)).toEqual(o5);
    expect(advancedExcludeOf('brain', brainDescriptor())).toEqual(ROLE_ENTRY_MANAGED_FIELDS.brain);
  });
  it('entryHasSecret / maskSecret / endpointHost / formatStamp', () => {
    expect(entryHasSecret(VOICE_A)).toBe(false);
    expect(entryHasSecret(VOICE_B)).toBe(true);
    expect(entryHasSecret(BRAIN_B)).toBe(true);
    expect(maskSecret('sk-0123456789abc')).toBe('sk-***abc');
    expect(maskSecret('short')).toBe('***');
    expect(endpointHost('https://api.deepseek.com/v1')).toBe('api.deepseek.com');
    expect(endpointHost('ws://10.0.0.1:8080/v1/realtime')).toBe('10.0.0.1:8080');
    expect(endpointHost('not a url/path')).toBe('not a url');
    expect(endpointHost('')).toBe('');
    expect(formatStamp(0)).toBe('');
    expect(formatStamp(Number.NaN)).toBe('');
    expect(formatStamp(new Date(2026, 9, 10, 9, 5).getTime())).toBe('2026-10-10 09:05');
  });
});

// 10-12：预填的 OpenAI 官方地址配自建网关的 Key → 测试连接 401；GPT-Live 默认改按后台模型的网关推
import { applyVoiceProviderPreset as applyVoicePresetGw, blankEntry as blankEntryGw, gptLiveEndpointFromBrainEndpoint } from '../src/components/settings/models/savedModels';
import type { SavedVoiceEndpoint as SavedVoiceEndpointGw } from '../src/components/settings/models/savedModels';

describe('GPT-Live 网关地址推断', () => {
  it('后台模型端点 → 同网关 /v1/live/sessions；官方 / 本机 / 非法 → undefined', () => {
    expect(gptLiveEndpointFromBrainEndpoint('https://gw.example.com/v1')).toBe('wss://gw.example.com/v1/live/sessions');
    expect(gptLiveEndpointFromBrainEndpoint('http://10.0.0.5:3000/v1/')).toBe('ws://10.0.0.5:3000/v1/live/sessions');
    expect(gptLiveEndpointFromBrainEndpoint('https://api.openai.com/v1')).toBeUndefined();
    expect(gptLiveEndpointFromBrainEndpoint('http://localhost:11434/v1')).toBeUndefined();
    expect(gptLiveEndpointFromBrainEndpoint('')).toBeUndefined();
    expect(gptLiveEndpointFromBrainEndpoint('not a url')).toBeUndefined();
  });
  it('切到 GPT-Live 时有网关就预填网关地址，切回 omni 时清掉（是预填值）', () => {
    const gw = 'wss://gw.example.com/v1/live/sessions';
    const blank = blankEntryGw('voice', 've_test0001', 1) as SavedVoiceEndpointGw;
    const live = applyVoicePresetGw(blank, 'gpt-live', { gptLiveEndpoint: gw });
    expect(live.backendWsUrl).toBe(gw);
    expect(applyVoicePresetGw(live, 'omni', { gptLiveEndpoint: gw }).backendWsUrl).toBe('');
    // 没网关照旧官方地址
    expect(applyVoicePresetGw(blank, 'gpt-live').backendWsUrl).toBe('wss://api.openai.com/v1/live/sessions');
  });
});

// 方言词表对照：本地声明与协议包一致
import { SAVED_VOICE_ENDPOINT_DIALECTS } from '@cpmo/protocol';
import { VOICE_DIALECTS, entryWireDialect, isVoiceDialect } from '../src/components/settings/models/savedModels';

describe('协议词表', () => {
  it('VOICE_DIALECTS 与协议包一致，只含 semantic-v5 与第三方协议', () => {
    expect([...VOICE_DIALECTS]).toEqual([...SAVED_VOICE_ENDPOINT_DIALECTS]);
    expect(VOICE_DIALECTS).toEqual(['semantic-v5', 'gpt-live', 'moss-live', 'gemini-live', 'qwen-omni-realtime']);
    expect(isVoiceDialect('semantic-v5')).toBe(true);
    expect(isVoiceDialect('semantic-v5')).toBe(true);
    expect(isVoiceDialect('bogus')).toBe(false);
    expect(entryWireDialect(LIVE_A)).toBe('gpt-live');
    expect(entryWireDialect({ ...VOICE_A, dialect: undefined })).toBe('semantic-v5');
    expect(blankEntry('voice', 've_n', 1)).toMatchObject({ dialect: 'semantic-v5' });
  });
});

import { savedVoiceEndpointSchema } from '@cpmo/protocol';

// 第三方前台模型（Gemini Live / Qwen-Omni Realtime）：预设、字段映射、预填与清理
describe('第三方前台模型 gemini-live / qwen-omni-realtime', () => {
  const GEMINI_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  const QWEN_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
  const GEMINI: SavedVoiceEndpoint = { id: 've_g', label: 'Gemini', provider: 'gemini-live', backendWsUrl: GEMINI_URL, dialect: 'gemini-live', createdAt: 1, updatedAt: 1 };
  const QWEN: SavedVoiceEndpoint = { id: 've_q', label: 'Qwen', provider: 'qwen-omni-realtime', backendWsUrl: QWEN_URL, dialect: 'qwen-omni-realtime', createdAt: 1, updatedAt: 1 };

  it('parseSavedList / normalizeEntry：provider 缺失时 dialect=gemini-live / qwen-omni-realtime 归到新服务商（不当成 omni）；显式 provider 原样保留', () => {
    const parsed = parseSavedList('voice', [
      { id: 've_1', label: 'gemini gateway', backendWsUrl: 'wss://gw.example/v1/realtime', dialect: 'gemini-live' },
      { id: 've_2', label: 'qwen gateway', backendWsUrl: 'wss://gw.example/v1/realtime', dialect: 'qwen-omni-realtime' },
      { id: 've_3', label: 'explicit', provider: 'omni', backendWsUrl: QWEN_URL, dialect: 'qwen-omni-realtime' },
    ]) as SavedVoiceEndpoint[];
    expect(parsed.map((entry) => entry.provider)).toEqual(['gemini-live', 'qwen-omni-realtime', 'omni']);
    expect(parsed.map((entry) => voiceProviderOfEntry(entry))).toEqual(['gemini-live', 'qwen-omni-realtime', 'omni']);
    expect(normalizeEntry({ id: 've_n', label: ' g ', backendWsUrl: ` ${QWEN_URL} `, dialect: 'qwen-omni-realtime', createdAt: 1, updatedAt: 1 }, 9)).toMatchObject({ provider: 'qwen-omni-realtime', backendWsUrl: QWEN_URL });
  });

  it('activationPayload：dialect 写固定方言，模型 / 音色写 providerModel / providerVoice（没填用默认），不写 MiniCPM-o 5.5 配方键', () => {
    expect(activationPayload('voice', GEMINI)).toEqual({
      backendWsUrl: GEMINI_URL,
      dialect: 'gemini-live',
      providerModel: 'models/gemini-4-live',
      providerVoice: 'Zephyr',
    });
    expect(activationPayload('voice', QWEN)).toEqual({
      backendWsUrl: QWEN_URL,
      dialect: 'qwen-omni-realtime',
      providerModel: 'qwen3.8-omni-flash-realtime',
      providerVoice: 'Tina',
    });
    const custom = activationPayload('voice', { ...QWEN, backendToken: 'sk-qwen-0123456789', dialect: 'semantic-v5', model: 'qwen-custom', voice: 'Ethan', tlsInsecureSkipVerify: true, checkpointProfileId: 'cp1', refAudioLang: 'en', systemSegments: ['壳'], unitPolicy: { a: 1 } });
    expect(custom).toEqual({
      backendWsUrl: QWEN_URL,
      backendToken: 'sk-qwen-0123456789',
      dialect: 'qwen-omni-realtime',
      tlsInsecureSkipVerify: true,
      providerModel: 'qwen-custom',
      providerVoice: 'Ethan',
    });
    // 没存协议 / 存了别家协议（脏数据）也按服务商写固定方言
    expect(entryWireDialect({ ...GEMINI, dialect: undefined })).toBe('gemini-live');
    expect(entryWireDialect({ ...GEMINI, dialect: undefined })).toBe('gemini-live');
    expect(entryModelOf({ ...GEMINI, model: undefined })).toBe('models/gemini-4-live');
    expect(entryVoiceOf({ ...QWEN, voice: undefined })).toBe('Tina');
  });

  it('使用中判定：同地址的 gemini / qwen 条目按服务商与模型 / 音色区分，不互相点亮', () => {
    const geminiRuntime = voiceDescriptor({ url: GEMINI_URL, dialect: 'gemini-live', providerModel: 'models/gemini-4-live', providerVoice: 'Zephyr' });
    expect(activeEntryOf('voice', [GEMINI, QWEN], geminiRuntime)?.id).toBe('ve_g');
    expect(isActiveEntry('voice', GEMINI, geminiRuntime)).toBe(true);
    expect(isActiveEntry('voice', QWEN, geminiRuntime)).toBe(false);
    // 运行键的模型 / 音色与条目不同 → 不算使用中
    expect(isActiveEntry('voice', { ...GEMINI, model: 'models/other' }, geminiRuntime)).toBe(false);
    expect(isActiveEntry('voice', { ...GEMINI, voice: 'Puck' }, geminiRuntime)).toBe(false);
    // 旧核心没有 providerModel / providerVoice（空串）→ 不比模型 / 音色
    expect(isActiveEntry('voice', GEMINI, voiceDescriptor({ url: GEMINI_URL, dialect: 'gemini-live' }))).toBe(true);
    const qwenRuntime = voiceDescriptor({ url: QWEN_URL, dialect: 'qwen-omni-realtime', providerModel: 'qwen3.8-omni-flash-realtime', providerVoice: 'Tina' });
    expect(activeEntryOf('voice', [GEMINI, QWEN], qwenRuntime)?.id).toBe('ve_q');
  });

  it('首次迁移：运行协议 gemini-live / qwen-omni-realtime → 对应服务商条目带运行键里的模型 / 音色（缺省用默认），不快照配方', () => {
    const imported = importRuntimeEntry('voice', voiceDescriptor({ url: GEMINI_URL, dialect: 'gemini-live', providerModel: 'models/gemini-4-live', providerVoice: 'Zephyr' }), { label: '当前配置', now: 5, id: 've_gim' });
    expect(imported).toEqual({ id: 've_gim', label: '当前配置', provider: 'gemini-live', backendWsUrl: GEMINI_URL, dialect: 'gemini-live', model: 'models/gemini-4-live', voice: 'Zephyr', createdAt: 5, updatedAt: 5 });
    const qwen = importRuntimeEntry('voice', voiceDescriptor({ url: QWEN_URL, dialect: 'qwen-omni-realtime', checkpoint: 'cp1' }), { label: '当前配置', now: 5, id: 've_qwen' });
    expect(qwen).toEqual({ id: 've_qwen', label: '当前配置', provider: 'qwen-omni-realtime', backendWsUrl: QWEN_URL, dialect: 'qwen-omni-realtime', model: 'qwen3.8-omni-flash-realtime', voice: 'Tina', createdAt: 5, updatedAt: 5 });
  });

  it('换服务商：omni → gemini → qwen 预填官方地址 / 协议 / 默认模型 / 默认音色；手改过的保留；不支持配方时清掉配方与 omni 专属字段', () => {
    const blank = blankEntry('voice', 've_n', 1) as SavedVoiceEndpoint;
    const gemini = applyVoiceProviderPreset({ ...blank, checkpointProfileId: 'cp1', systemSegments: ['x'], unitPolicy: { a: 1 } }, 'gemini-live');
    expect(gemini).toEqual({ id: 've_n', label: '', provider: 'gemini-live', backendWsUrl: GEMINI_URL, dialect: 'gemini-live', tlsInsecureSkipVerify: false, model: 'models/gemini-4-live', voice: 'Zephyr', createdAt: 1, updatedAt: 1 });
    // 上一家的官方地址 / 默认模型 / 默认音色跟着换成新服务商的
    const qwen = applyVoiceProviderPreset(gemini, 'qwen-omni-realtime');
    expect(qwen).toMatchObject({ provider: 'qwen-omni-realtime', backendWsUrl: QWEN_URL, dialect: 'qwen-omni-realtime', model: 'qwen3.8-omni-flash-realtime', voice: 'Tina' });
    // 手改过的地址 / 模型名 / 音色不覆盖
    const custom = applyVoiceProviderPreset({ ...gemini, backendWsUrl: 'wss://gw.example/v1/realtime', model: 'my-model', voice: 'my-voice' }, 'qwen-omni-realtime');
    expect(custom).toMatchObject({ backendWsUrl: 'wss://gw.example/v1/realtime', model: 'my-model', voice: 'my-voice', dialect: 'qwen-omni-realtime' });
    // 换回 omni：官方地址是上一预设填的 → 清空；模型 / 音色清掉；协议 semantic-v5 + 参考音频语言
    const back = applyVoiceProviderPreset(qwen, 'omni');
    expect(back).toMatchObject({ provider: 'omni', backendWsUrl: '', dialect: 'semantic-v5', refAudioLang: 'zh' });
    expect(back).not.toHaveProperty('model');
    expect(back).not.toHaveProperty('voice');
    // 同服务商重复选：手填的模型 / 音色保留
    expect(applyVoiceProviderPreset({ ...gemini, model: 'my-model', voice: 'my-voice' }, 'gemini-live')).toMatchObject({ model: 'my-model', voice: 'my-voice' });
  });

  it('advancedExcludeOf：gemini / qwen 扣掉 MiniCPM-o 5.5 与其它第三方专用键；qwen 另扣 geminiNonBlockingTools', () => {
    const gemini = advancedExcludeOf('voice', voiceDescriptor({ dialect: 'gemini-live' }));
    expect(gemini).toContain('decodingPolicy');
    expect(gemini).toContain('liveModel');
    expect(gemini).toContain('mossModel');
    expect(gemini).not.toContain('providerModel');
    expect(gemini).not.toContain('providerVoice');
    expect(gemini).not.toContain('geminiNonBlockingTools');
    const qwen = advancedExcludeOf('voice', voiceDescriptor({ dialect: 'qwen-omni-realtime' }));
    expect(qwen).toContain('decodingPolicy');
    expect(qwen).toContain('liveModel');
    expect(qwen).toContain('mossModel');
    expect(qwen).toContain('geminiNonBlockingTools');
    expect(qwen).not.toContain('providerModel');
  });

  it('换服务商：第三方条目不带 MiniCPM-o 5.5 配方项', () => {
    expect(activationPayload('voice', { ...GEMINI, systemSegments: ['壳'], unitPolicy: { a: 1 } })).not.toHaveProperty('systemSegments');
    expect(activationPayload('voice', { ...QWEN, systemSegments: ['壳'], unitPolicy: { a: 1 } })).not.toHaveProperty('unitPolicy');
  });
});
