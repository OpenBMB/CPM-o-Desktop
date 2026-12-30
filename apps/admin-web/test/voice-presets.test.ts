/**
 * 前台语音模型的一键配置（components/settings/models/voicePresets.ts + ext/voice-presets 扩展点，
 * 端点级设置的设计说明 §3）：
 * - 扩展点语义：注册表为空 = 本发行没带预设（公开发行的缺省形态），voicePresetById / isVoicePresetId 一律落空；
 *   注册一条就全都认得（同 id 重复注册以最后一次为准）；
 * - 填入：presetDraft（新增草稿）/ applyVoicePreset（编辑器「从预设填入」：全部字段换成预设，名称只在空或还是预设名时换，Token / 备注保留，
 *   GPT-Live 的模型名 / 音色清掉）；数组 / 对象不与预设共享引用；
 * - 同地址判定 sameEndpointUrl（忽略查询串 / 末尾斜杠 / 大小写）、duplicateVoiceEntry（排除自己、按 MiniCPM-o 5.5 / GPT-Live 大类）、entryForPreset；
 * - 「已存在，直接使用」：completeFromPreset 只补没存的项、existingEntryActivation 有变化才连列表一起写，载荷带上补齐后的端点设置；
 * - 六语：与具体预设无关的那几句文案都在、非中文语言不串中文。
 *
 * 内容断言一律钉在测试自带的假预设上（helpers/fakeVoicePreset），**不依赖本发行自带的那条**：
 * 自带预设的取值与六语文案由 voice-presets-moss-live.test.ts 守（那份只在带它的发行里存在）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activationPayload, blankEntry, type SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import {
  applyVoicePreset,
  completeFromPreset,
  duplicateVoiceEntry,
  endpointKey,
  entryForPreset,
  existingEntryActivation,
  isVoicePresetId,
  presetDraft,
  presetFields,
  sameEndpointUrl,
  voicePresetById,
  voicePresets,
} from '../src/components/settings/models/voicePresets';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { FAKE_PRESET_URL, FAKE_PRESET_WORDS, fakeVoicePreset, useFakeVoicePreset, useNoVoicePresets } from './helpers/fakeVoicePreset';

const CJK = /[぀-ヿ一-鿿]/;
const PRESET_URL = FAKE_PRESET_URL;
// 纯函数样例地址（sameEndpointUrl / endpointKey 用）：与预设无关的任意样本（文档用 IP 段 + 示例端点名）。
const V4_URL = 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio';
const preset = fakeVoicePreset();
const zh = getMessages('zh-CN').settings.modelsPanel.presets;

// 列表里用户已存的、与预设同地址的一条：entryForPreset / duplicateVoiceEntry 据此找到它。
const OLD_SAME: SavedVoiceEndpoint = { id: 've_old', label: '我的语音端点', provider: 'moss-live', backendWsUrl: PRESET_URL, dialect: 'moss-live', createdAt: 5, updatedAt: 5 };

let restore = (): void => undefined;
beforeEach(() => {
  restore = useFakeVoicePreset(preset);
});
afterEach(() => {
  restore();
});

describe('扩展点语义', () => {
  it('本发行没带预设（公开发行形态）：列表为空，按 id 查一律落空——入口据此整个隐藏', () => {
    const back = useNoVoicePresets();
    try {
      expect(voicePresets()).toEqual([]);
      expect(voicePresetById('example-live')).toBeUndefined();
      expect(isVoicePresetId('example-live')).toBe(false);
    } finally {
      back();
    }
  });
  it('注册一条：列表里有它、按 id 查得到；同 id 重复注册以最后一次为准（不会变成两条）', () => {
    expect(voicePresets().map((item) => item.id)).toEqual(['example-live']);
    expect(voicePresetById('example-live')).toBe(preset);
    expect(isVoicePresetId('example-live')).toBe(true);
    expect(isVoicePresetId('nope')).toBe(false);
    expect(voicePresetById(undefined)).toBeUndefined();
    const again = fakeVoicePreset({ backendWsUrl: 'wss://other.example.com/v1/realtime' });
    useFakeVoicePreset(again);
    expect(voicePresets()).toHaveLength(1);
    expect(voicePresetById('example-live')?.backendWsUrl).toBe('wss://other.example.com/v1/realtime');
  });
  it('预设自带六语文案（不进通用文案包）；通用文案包里只剩与具体预设无关的几句', () => {
    for (const locale of LOCALES) {
      const words = preset.words(locale);
      for (const value of [words.label, words.action, words.help]) expect(value.trim(), locale).not.toBe('');
    }
    expect(zh).not.toHaveProperty('items');
  });
  it('presetFields 复制数组 / 对象（改条目不会改到预设表），也不把 words 带进条目', () => {
    const fields = presetFields(preset);
    fields.systemSegments!.push('x');
    (fields.unitPolicy as Record<string, unknown>).k = 1;
    expect(preset.systemSegments).toEqual([]);
    expect(preset.unitPolicy).toEqual({});
    expect(fields).not.toHaveProperty('words');
  });
});

describe('填入编辑器', () => {
  it('presetDraft：空白草稿 + 预设全部字段，名称 = 预设名；选预设只预填，不碰运行键（纯函数，无写入）', () => {
    const draft = presetDraft(preset, 've_new', 9, FAKE_PRESET_WORDS.label);
    expect(draft).toMatchObject({
      id: 've_new',
      label: FAKE_PRESET_WORDS.label,
      provider: 'moss-live',
      backendWsUrl: PRESET_URL,
      dialect: 'moss-live',
      tlsInsecureSkipVerify: false,
      createdAt: 9,
    });
    expect(draft).not.toHaveProperty('words');
    // 「保存并使用」时写进运行键的只有该服务商读的几项（配方类键对非 MiniCPM-o 5.5 服务商不生效，不写、保留现值）
    expect(activationPayload('voice', draft)).toEqual({
      backendWsUrl: PRESET_URL,
      dialect: 'moss-live',
      tlsInsecureSkipVerify: false,
    });
  });
  it('applyVoicePreset：手填的名称保留、空名 / 还是预设名时换；Token / 备注保留；GPT-Live 模型名 / 音色清掉；地址 / 协议 / 配方全换', () => {
    const typed: SavedVoiceEndpoint = { ...(blankEntry('voice', 've_t', 1) as SavedVoiceEndpoint), label: '我自己起的', backendToken: 'tok-0123456789', note: '备注', backendWsUrl: 'ws://x:1', dialect: 'semantic-v5', checkpointProfileId: 'cp_old' };
    const filled = applyVoicePreset(typed, preset, { label: '预设名', presetLabels: ['预设名'] });
    expect(filled).toMatchObject({ label: '我自己起的', backendToken: 'tok-0123456789', note: '备注', backendWsUrl: PRESET_URL, dialect: 'moss-live', checkpointProfileId: '', tlsInsecureSkipVerify: false });
    expect(applyVoicePreset({ ...typed, label: '  ' }, preset, { label: '预设名' }).label).toBe('预设名');
    expect(applyVoicePreset({ ...typed, label: '预设名' }, preset, { label: '新预设名', presetLabels: ['预设名'] }).label).toBe('新预设名');
    const live: SavedVoiceEndpoint = { id: 've_l', label: '', provider: 'gpt-live', backendWsUrl: 'wss://api.openai.com/v1/live/sessions', dialect: 'gpt-live', model: 'gpt-live-1', voice: 'cedar', createdAt: 1, updatedAt: 1 };
    const fromLive = applyVoicePreset(live, preset, { label: '预设名' });
    expect(fromLive.provider).toBe('moss-live');
    expect(fromLive).not.toHaveProperty('model');
    expect(fromLive).not.toHaveProperty('voice');
  });
});

describe('同地址 / 重复提示', () => {
  it('sameEndpointUrl：协议 + 主机 + 路径相同即同一端点（?mode=audio、末尾斜杠、大小写不算区别）；解析不了按原文', () => {
    expect(sameEndpointUrl(V4_URL, 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime')).toBe(true);
    expect(sameEndpointUrl(V4_URL, 'WSS://203.0.113.10:7029/e/demo-128k-300step/v1/realtime/')).toBe(true);
    expect(sameEndpointUrl(V4_URL, 'wss://203.0.113.10:7030/e/demo-128k-300step/v1/realtime')).toBe(false);
    expect(sameEndpointUrl(V4_URL, 'wss://203.0.113.10:7029/e/other/v1/realtime')).toBe(false);
    expect(sameEndpointUrl('', '')).toBe(false);
    expect(endpointKey('not a url/?q=1')).toBe('not a url');
  });
  it('duplicateVoiceEntry：排除自己；同地址的 MiniCPM-o 5.5 与 GPT-Live 不算重复；空地址不提示', () => {
    const live: SavedVoiceEndpoint = { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', createdAt: 1, updatedAt: 1 };
    const entries = [OLD_SAME, live];
    const draft = presetDraft(preset, 've_new', 1, 'x');
    expect(duplicateVoiceEntry(entries, draft)?.id).toBe('ve_old');
    expect(duplicateVoiceEntry(entries, { ...OLD_SAME })).toBeUndefined();
    expect(duplicateVoiceEntry(entries, { ...draft, backendWsUrl: 'wss://gw/v1/live/sessions', provider: 'omni' })).toBeUndefined();
    expect(duplicateVoiceEntry(entries, { ...draft, backendWsUrl: '  ' })).toBeUndefined();
    expect(entryForPreset(entries, preset)?.id).toBe('ve_old');
    expect(entryForPreset([live], preset)).toBeUndefined();
  });
});

describe('已存在，直接使用', () => {
  it('completeFromPreset：只补没存的项，存过的一项不改（含 false / [] / {}）；profile 与预设里本就是空串的项不补', () => {
    const completed = completeFromPreset(OLD_SAME, preset);
    expect(completed).toMatchObject({ tlsInsecureSkipVerify: false, standaloneEnabled: false, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding' });
    expect(completed).not.toHaveProperty('checkpointProfileId');
    const customized: SavedVoiceEndpoint = { ...OLD_SAME, tlsInsecureSkipVerify: true, standaloneEnabled: true, systemSegments: ['壳\n'], unitPolicy: { a: 1 } };
    expect(completeFromPreset(customized, preset)).toMatchObject({ tlsInsecureSkipVerify: true, standaloneEnabled: true, systemSegments: ['壳\n'], unitPolicy: { a: 1 } });
  });
  it('existingEntryActivation：有空缺 → 补齐后的条目连同列表写回 + 它的「使用」载荷；已经齐了 → 只有「使用」载荷', () => {
    const plan = existingEntryActivation([OLD_SAME], OLD_SAME, preset, 100);
    expect(plan.entry.updatedAt).toBe(100);
    expect(plan.values.savedEndpoints).toEqual([plan.entry]);
    expect(plan.values).toMatchObject({ backendWsUrl: OLD_SAME.backendWsUrl, dialect: 'moss-live', tlsInsecureSkipVerify: false });
    const again = existingEntryActivation([plan.entry], plan.entry, preset, 200);
    expect(again.entry).toBe(plan.entry);
    expect(again.values).not.toHaveProperty('savedEndpoints');
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：与具体预设无关的那几句都在；提示文案带上条目名；非中文语言不串中文`, () => {
      const t = getMessages(locale).settings.modelsPanel.presets;
      expect(t.exists('X')).toContain('X');
      for (const value of [t.fill, t.existsDetail, t.useExisting, t.or]) {
        expect(value.trim()).not.toBe('');
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(value), `${locale}: ${value}`).toBe(false);
      }
    });
  }
});
