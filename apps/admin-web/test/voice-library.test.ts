/**
 * 音色库前端镜像与纯函数：
 * - utils/voiceLibrary 常量与 @cpmo/protocol voice.ts 逐个一致（前端运行时不 import protocol，镜像防漂移）；
 * - 预置键表 / 性别与 protocol 对照；协议不可用原因；名字本地化（预置音色按 preset.key 出当前语言，不显示服务端中文名；处处同一组函数）、
 *   按 id 找名字、会话音色名、导入 / 录制默认名、名字校验、配置读法；
 * - 接口路径：随包 id 带冒号，路径段 encodeURIComponent；
 * - 开始页下拉模型（跟随模型设置 + 预置 / 我的音色两组、补当前值、禁用原因）与摘要；
 * - 深链：?ns=o5-adapter&field=voice 落 pane、锚点 voices（其它 o5-adapter 字段仍落二级弹窗）。
 */
import * as protocol from '@cpmo/protocol';
import type { VoiceInfo } from '@cpmo/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkVoice, createVoice, deleteVoice, renameVoice, voiceAudioUrl } from '../src/api/voices';
import { flatVoiceOptions, startVoiceModel, startVoiceSummary } from '../src/components/start/startVoice';
import { fieldAnchorOf, fieldPlacementOf } from '../src/components/settings/settingsSections';
import { getMessages } from '../src/i18n/messages';
import * as local from '../src/utils/voiceLibrary';
import { DEFAULT_PRESET, PRESET_VOICES, userVoice } from './helpers/voiceFixtures';

const zh = getMessages('zh-CN').voices;
const en = getMessages('en').voices;

const MINE = userVoice({ id: 'v_0123456789abcdef', name: '小王', source: 'record', durationSec: 7.4 });
const LIBRARY: VoiceInfo[] = [...PRESET_VOICES, MINE];
const BRIGHT = PRESET_VOICES[1]!;

describe('与 @cpmo/protocol voice.ts 一致', () => {
  it('常量逐个相等', () => {
    expect(local.VOICE_CONFIG_NAMESPACE).toBe(protocol.VOICE_CONFIG_NAMESPACE);
    expect(local.VOICE_CONFIG_KEY).toBe(protocol.VOICE_CONFIG_KEY);
    expect(local.VOICE_FOLLOW_MODEL).toBe(protocol.VOICE_FOLLOW_MODEL);
    expect(local.VOICE_BUILTIN_PREFIX).toBe(protocol.VOICE_BUILTIN_PREFIX);
    expect(local.VOICE_DEFAULT_ID).toBe(protocol.VOICE_DEFAULT_ID);
    expect(local.VOICE_NAME_MAX).toBe(protocol.VOICE_NAME_MAX);
    expect(local.VOICE_UPLOAD_MAX_BYTES).toBe(protocol.VOICE_UPLOAD_MAX_BYTES);
    expect(local.VOICE_RECORD_SUGGESTED_SEC).toEqual(protocol.VOICE_RECORD_SUGGESTED_SEC);
    expect(local.VOICE_DIALECTS).toEqual(protocol.VOICE_DIALECTS);
    expect(local.VOICE_PRESET_KEYS).toEqual(protocol.VOICE_PRESET_KEYS);
    expect(local.VOICE_PRESET_GENDERS).toEqual(protocol.VOICE_PRESET_GENDERS);
    expect(local.VOICE_SAMPLE_RATE).toBe(protocol.INPUT_SAMPLE_RATE);
    // 录一段的格式提示：服务端按扩展名认 WAV
    expect(local.VOICE_RECORDING_FILENAME).toMatch(/\.wav$/);
  });
  it('前端不镜像时长 / 帧能量 / 修剪阈值（校验与修剪只在服务端）', () => {
    for (const key of ['VOICE_MIN_DURATION_SEC', 'VOICE_MAX_DURATION_SEC', 'VOICE_MIN_VOICED_SEC', 'VOICE_VOICED_THRESHOLD_DB', 'VOICE_FRAME_MS', 'VOICE_TRIM_MIN_SEC', 'VOICE_TRIM_PAD_SEC']) {
      expect(key in local, key).toBe(false);
    }
  });
  it('名字校验与 voiceNameSchema 一致', () => {
    for (const name of ['', '   ', 'a', ' 小王 ', 'x'.repeat(40), 'x'.repeat(41)]) expect(local.voiceNameValid(name), JSON.stringify(name)).toBe(protocol.voiceNameSchema.safeParse(name).success);
  });
});

describe('协议与名字', () => {
  it('只有 semantic-v5 可用；配置没到 = loading；其余按协议给原因', () => {
    expect(local.voiceUnavailableOf('semantic-v5')).toBeUndefined();
    expect(local.voiceUnavailableOf(' semantic-v5 ')).toBeUndefined();
    expect(local.voiceUnavailableOf('')).toBe('loading');
    expect(local.voiceUnavailableOf('gpt-live')).toBe('gpt-live');
    expect(local.voiceUnavailableOf('future-x')).toBe('other');
  });
  it('预置音色按 preset.key 出当前语言（六语都有 7 个名字），不显示服务端名字；用户音色用库里的名字', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const presets = getMessages(locale).voices.names.presets;
      expect(Object.keys(presets).sort(), locale).toEqual([...protocol.VOICE_PRESET_KEYS].sort());
      expect(new Set(Object.values(presets)).size, locale).toBe(protocol.VOICE_PRESET_KEYS.length);
    }
    expect(local.voiceDisplayName(DEFAULT_PRESET, zh.names)).toBe('默认 · 温柔女声');
    expect(local.voiceDisplayName(DEFAULT_PRESET, en.names)).toBe('Default · Gentle female');
    expect(local.voiceDisplayName(BRIGHT, en.names)).toBe('Bright female');
    expect(PRESET_VOICES.map((item) => local.voiceDisplayName(item, en.names))).toEqual(['Default · Gentle female', 'Bright female', 'Calm female', 'Young male', 'Deep male', 'British female', 'British male']);
    expect(local.voiceDisplayName(MINE, en.names)).toBe('小王');
    // 老服务端没带 preset：默认音色 id 照样本地化；认不出的随包音色用服务端名字
    expect(local.voiceDisplayName({ id: local.VOICE_DEFAULT_ID, name: '默认音色' }, en.names)).toBe('Default · Gentle female');
    expect(local.voiceDisplayName({ id: 'builtin:future.wav', name: '未来音色' }, en.names)).toBe('未来音色');
    expect(local.isVoicePresetKey('zh-male-deep')).toBe(true);
    expect(local.isVoicePresetKey('zh-male-tenor')).toBe(false);
  });
  it('按配置取值找名字：空 = 跟随模型设置；库里没有的用户音色 = 找不到；随包 id 列表没到也认得', () => {
    expect(local.voiceNameOfId('', LIBRARY, zh.names)).toBe('跟随模型设置');
    expect(local.voiceNameOfId(MINE.id, LIBRARY, zh.names)).toBe('小王');
    expect(local.voiceNameOfId('v_ffffffffffffffff', LIBRARY, zh.names)).toBe(zh.names.missing);
    expect(local.voiceNameOfId(local.VOICE_DEFAULT_ID, undefined, en.names)).toBe('Default · Gentle female');
    expect(local.voiceNameOfId(BRIGHT.id, LIBRARY, zh.names)).toBe('清亮女声');
    expect(local.voiceNameOfId(BRIGHT.id, undefined, zh.names)).toBe(zh.names.missing);
  });
  it('本场会话音色名：按 id 在列表里找（预置按 preset.key 本地化、改过名用新名）；找不到用服务端名字；都没有 = 跟随模型设置的说法', () => {
    expect(local.sessionVoiceName({ id: '' }, LIBRARY, zh.names)).toBe('跟随模型设置');
    expect(local.sessionVoiceName({ id: local.VOICE_DEFAULT_ID, name: '默认 · 温柔女声' }, LIBRARY, en.names)).toBe('Default · Gentle female');
    expect(local.sessionVoiceName({ id: BRIGHT.id, name: '清亮女声' }, LIBRARY, en.names)).toBe('Bright female');
    // 列表没到：预置音色只能用服务端名字（默认音色 id 例外）
    expect(local.sessionVoiceName({ id: BRIGHT.id, name: '清亮女声' }, undefined, en.names)).toBe('清亮女声');
    expect(local.sessionVoiceName({ id: local.VOICE_DEFAULT_ID, name: '默认 · 温柔女声' }, undefined, en.names)).toBe('Default · Gentle female');
    expect(local.sessionVoiceName({ id: MINE.id, name: '旧名字' }, LIBRARY, zh.names)).toBe('小王');
    expect(local.sessionVoiceName({ id: 'v_1111111111111111', name: '老王' }, LIBRARY, zh.names)).toBe('老王');
    expect(local.sessionVoiceName({ id: 'v_1111111111111111' }, undefined, zh.names)).toBe('跟随模型设置');
  });
  it('导入默认名：去扩展名、去空白、截 40 字；录制默认名取不重复的最小序号', () => {
    expect(local.voiceNameFromFile('  我的录音.m4a')).toBe('我的录音');
    expect(local.voiceNameFromFile('a.b.wav')).toBe('a.b');
    expect(local.voiceNameFromFile('noext')).toBe('noext');
    expect(Array.from(local.voiceNameFromFile(`${'声'.repeat(50)}.mp3`)).length).toBe(40);
    expect(local.nextRecordName('我的声音', [])).toBe('我的声音 1');
    expect(local.nextRecordName('我的声音', ['我的声音 1', '我的声音 2', '小王'])).toBe('我的声音 3');
  });
  it('配置读法：值 / 配置文件锁定 / 老核心没有这个键 / 配置没到', () => {
    expect(local.voiceSettingOf(undefined)).toEqual({ value: undefined, locked: false, missing: false });
    expect(local.voiceSettingOf([{ key: 'dialect', value: 'semantic-v5' }])).toEqual({ value: undefined, locked: false, missing: true });
    expect(local.voiceSettingOf([{ key: 'voice', value: ' v_0123456789abcdef ', source: 'db' }])).toEqual({ value: 'v_0123456789abcdef', locked: false, missing: false });
    expect(local.voiceSettingOf([{ key: 'voice', value: '', source: 'file', sourceFile: '/x/config.json' }])).toEqual({ value: '', locked: true, missing: false, file: '/x/config.json' });
  });
});

describe('接口路径', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('随包 id 的冒号编码进路径段；试听地址直接给 <audio src>', async () => {
    expect(voiceAudioUrl(local.VOICE_DEFAULT_ID)).toBe('/api/v1/voices/builtin%3Aref_minicpm_signature_fix.wav/audio');
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', ...(typeof init.body === 'string' ? { body: init.body } : {}) });
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }));
    });
    await renameVoice(local.VOICE_DEFAULT_ID, '新名字');
    await deleteVoice(MINE.id);
    await createVoice({ name: '小王', source: 'record', audio: 'UklGRg==', filename: 'recording.wav' });
    await checkVoice({ audio: 'SUQz', filename: '采访.m4a' });
    expect(calls).toEqual([
      { url: '/api/v1/voices/builtin%3Aref_minicpm_signature_fix.wav', method: 'PATCH', body: JSON.stringify({ name: '新名字' }) },
      { url: `/api/v1/voices/${MINE.id}`, method: 'DELETE' },
      { url: '/api/v1/voices', method: 'POST', body: JSON.stringify({ name: '小王', source: 'record', audio: 'UklGRg==', filename: 'recording.wav' }) },
      { url: '/api/v1/voices/check', method: 'POST', body: JSON.stringify({ audio: 'SUQz', filename: '采访.m4a' }) },
    ]);
  });
});

describe('开始页「音色」下拉', () => {
  const v5 = { setting: { value: MINE.id, locked: false, missing: false }, voices: LIBRARY, unavailable: undefined, dialect: 'semantic-v5', refAudioLang: 'zh' as const };
  it('semantic-v5：直接给中文 / 英文语言入口，隐藏跟随 / 我的音色；可选时不禁用', () => {
    const model = startVoiceModel(v5, zh);
    expect(model.options).toEqual([
      {
        key: 'presets',
        label: '预置音色',
        options: [
          { value: local.VOICE_DEFAULT_ID, label: '中文' },
          { value: 'builtin:en-female.wav', label: '英文' },
        ],
      },
    ]);
    expect(model.value).toBe(local.VOICE_DEFAULT_ID);
    expect(model.disabledReason).toBeUndefined();
    expect(flatVoiceOptions(model.options).map((option) => option.label)).toEqual(['中文', '英文']);
    // 英文界面
    const english = startVoiceModel(v5, en);
    expect(flatVoiceOptions(english.options).map((option) => option.label)).toEqual(['Chinese', 'English']);
  });
  it('semantic-v5：refAudioLang 选择对应的语言音色；列表没到时给默认音色', () => {
    expect(startVoiceModel({ ...v5, refAudioLang: 'en' }, zh).value).toBe('builtin:en-female.wav');
    expect(startVoiceModel({ ...v5, voices: undefined, setting: { value: undefined, locked: false, missing: false } }, zh).options).toEqual([
      { key: 'presets', label: '预置音色', options: [{ value: local.VOICE_DEFAULT_ID, label: '默认 · 温柔女声' }] },
    ]);
  });
  it('非 semantic-v5：保留跟随 / 预置 / 我的音色分组', () => {
    const legacy = { ...v5, dialect: 'gpt-live', unavailable: 'gpt-live' as const, refAudioLang: undefined };
    const model = startVoiceModel(legacy, zh);
    expect(model.options[0]).toEqual({ value: '', label: '跟随模型设置' });
    expect(model.options[1]).toEqual({ key: 'presets', label: '预置音色', options: PRESET_VOICES.map((item) => ({ value: item.id, label: zh.names.presets[item.preset!.key] })) });
    expect(model.options[2]).toEqual({ key: 'mine', label: '我的音色', options: [{ value: MINE.id, label: '小王' }] });
    expect(model.disabledReason).toBe('GPT-Live 用自己的音色名，在模型条目里设置。');
  });
  it('禁用原因：GPT-Live / 其它协议 / 配置文件锁定 / 老核心', () => {
    expect(startVoiceModel({ ...v5, unavailable: 'gpt-live', dialect: 'gpt-live' }, zh).disabledReason).toBe('GPT-Live 用自己的音色名，在模型条目里设置。');
    expect(startVoiceModel({ ...v5, unavailable: 'other', dialect: 'future-x' }, zh).disabledReason).toBe(zh.unavailable.other('future-x'));
    expect(startVoiceModel({ ...v5, setting: { value: '', locked: true, missing: false, file: '/c.json' } }, zh).disabledReason).toBe(zh.section.locked('/c.json'));
    expect(startVoiceModel({ ...v5, setting: { value: undefined, locked: false, missing: true } }, zh).disabledReason).toBe(zh.section.coreMissing);
  });
  it('摘要：选了具体音色且协议可用才出名字（预置按当前语言）', () => {
    expect(startVoiceSummary(v5, zh)).toBe('小王');
    expect(startVoiceSummary({ ...v5, setting: { value: local.VOICE_DEFAULT_ID, locked: false, missing: false } }, en)).toBe('Default · Gentle female');
    expect(startVoiceSummary({ ...v5, setting: { value: PRESET_VOICES[6]!.id, locked: false, missing: false } }, en)).toBe('British male');
    expect(startVoiceSummary({ ...v5, setting: { value: '', locked: false, missing: false } }, zh)).toBeUndefined();
    expect(startVoiceSummary({ ...v5, unavailable: 'gpt-live' }, zh)).toBeUndefined();
    expect(startVoiceSummary({ ...v5, setting: { value: undefined, locked: false, missing: false } }, zh)).toBeUndefined();
  });
});

describe('深链：音色分组', () => {
  const descriptor = { fields: [{ key: 'voice', uiHint: { tier: 'advanced' as const } }, { key: 'backendWsUrl', uiHint: { tier: 'common' as const } }] };
  it('设置入口打开「音色」分组；字段深链落 pane、锚点 voices（音色分组）；其它 o5-adapter 字段仍落二级弹窗', () => {
    expect(local.VOICE_SETTINGS_PATH).toBe('/settings?g=voice');
    expect(local.VOICE_FIELD_SETTINGS_PATH).toBe('/settings?ns=o5-adapter&field=voice');
    expect(fieldPlacementOf(descriptor, 'o5-adapter', 'voice')).toBe('pane');
    expect(fieldAnchorOf('o5-adapter', 'voice')).toBe('voices');
    expect(fieldPlacementOf(descriptor, 'o5-adapter', 'backendWsUrl')).toBe('advanced');
    expect(fieldAnchorOf('o5-adapter', 'backendWsUrl')).toBeUndefined();
    expect(fieldAnchorOf('o5-adapter', undefined)).toBeUndefined();
  });
});
