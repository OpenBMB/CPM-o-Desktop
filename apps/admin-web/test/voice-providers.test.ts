/**
 * 前台语音模型服务商预设（components/settings/models/voiceProviders.ts）：
 * 纯数据合法性（id 唯一、首项 omni 且是默认、omni 不预填地址 / 协议固定 semantic-v5 / 支持配方 / 无模型名音色；gpt-live / gemini-live / qwen-omni-realtime / moss-live 预设；gpt-live 官方 wss 地址、
 * 固定协议 gpt-live（不出协议行）、不支持配方、要 Token、模型名 gpt-live-1 / 音色 marin 起的十个常见值；不内置任何自建网关地址）、
 * 协议 → 服务商（isGptLiveDialect / voiceProviderOfDialect）、按 WS 地址反推服务商（/v1/live/sessions 结尾，容忍末尾斜杠 / 查询串 / 大小写 /
 * 非法 URL）、存的 provider 认识就用、不认识回落反推；六语都有每个预设的显示名与 GPT-Live 字段文案，且 en / fr / ru 无中文。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VOICE_PROVIDER_ID,
  GEMINI_LIVE_DEFAULT_ENDPOINT,
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_DEFAULT_VOICE,
  GEMINI_LIVE_DIALECT,
  GEMINI_LIVE_VOICES,
  GPT_LIVE_DEFAULT_MODEL,
  GPT_LIVE_DEFAULT_VOICE,
  GPT_LIVE_DIALECT,
  GPT_LIVE_SESSIONS_PATH,
  GPT_LIVE_VOICES,
  MOSS_LIVE_DIALECT,
  QWEN_OMNI_REALTIME_DEFAULT_ENDPOINT,
  QWEN_OMNI_REALTIME_DEFAULT_MODEL,
  QWEN_OMNI_REALTIME_DEFAULT_VOICE,
  QWEN_OMNI_REALTIME_DIALECT,
  QWEN_OMNI_REALTIME_VOICES,
  VOICE_PROVIDERS,
  defaultDialectOf,
  dialectSelectable,
  inferVoiceProvider,
  inferVoiceProviderFromUrl,
  isGeminiLiveDialect,
  isGptLiveDialect,
  isMossLiveDialect,
  isQwenOmniRealtimeDialect,
  isVoiceProviderId,
  voiceProviderById,
  voiceProviderOfDialect,
} from '../src/components/settings/models/voiceProviders';
import { VOICE_DIALECTS } from '../src/components/settings/models/savedModels';
import { getMessages } from '../src/i18n/messages';
import { LOCALES } from '../src/i18n/locale';

const CJK = /[぀-ヿ一-鿿]/;

describe('VOICE_PROVIDERS 纯数据', () => {
  it('id 唯一、首项 omni 且为默认；协议都在协议词表里', () => {
    const ids = VOICE_PROVIDERS.map((preset) => preset.id);
    expect(ids).toEqual(['omni', 'gpt-live', 'moss-live', 'gemini-live', 'qwen-omni-realtime']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEFAULT_VOICE_PROVIDER_ID).toBe('omni');
    for (const preset of VOICE_PROVIDERS) for (const dialect of preset.dialects) expect(VOICE_DIALECTS).toContain(dialect);
  });
  it('omni：不预填地址，只保留 semantic-v5，支持配方、不强制 Token、没有模型名 / 音色', () => {
    const omni = voiceProviderById('omni');
    expect(omni).toEqual({ id: 'omni', endpoint: '', dialects: ['semantic-v5'], supportsRecipe: true, needsToken: false, models: [], voices: [] });
    expect(defaultDialectOf(omni)).toBe('semantic-v5');
    expect(dialectSelectable(omni)).toBe(false);
  });
  it('gpt-live：官方 wss 地址（/v1/live/sessions）、固定协议 gpt-live（不可选）、不支持配方、要 Token、模型名 / 音色预设；不内置任何自建网关', () => {
    const live = voiceProviderById('gpt-live');
    expect(live.endpoint).toBe('wss://api.openai.com/v1/live/sessions');
    expect(new URL(live.endpoint).pathname).toBe(GPT_LIVE_SESSIONS_PATH);
    expect(live).toMatchObject({ dialects: ['gpt-live'], supportsRecipe: false, needsToken: true, models: ['gpt-live-1'] });
    expect(defaultDialectOf(live)).toBe(GPT_LIVE_DIALECT);
    expect(dialectSelectable(live)).toBe(false);
    expect(GPT_LIVE_DEFAULT_MODEL).toBe('gpt-live-1');
    expect(GPT_LIVE_DEFAULT_VOICE).toBe('marin');
    expect(live.voices).toEqual(['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse']);
    expect(live.voices).toBe(GPT_LIVE_VOICES);
    expect(new Set(live.voices).size).toBe(live.voices.length);
    // MiniCPM-o 5.5 / GPT-Live 不内置任何自建网关；MOSS Live 的官方地址本身就是一个自建网关，单独断言。
    for (const preset of VOICE_PROVIDERS) {
      if (preset.id === 'moss-live') continue;
      expect(preset.endpoint).not.toMatch(/modelbest|\.ea\.|10\.\d+\.\d+\.\d+/);
    }
  });
  it('moss-live：直连 ruiyu wss://ruiyumaas.com/v1/realtime、固定协议 moss-live（不可选）、不支持配方、要 Token、没有模型名 / 音色行', () => {
    const moss = voiceProviderById('moss-live');
    expect(moss.endpoint).toBe('wss://ruiyumaas.com/v1/realtime');
    expect(new URL(moss.endpoint).host).toBe('ruiyumaas.com');
    expect(new URL(moss.endpoint).pathname).toBe('/v1/realtime');
    expect(moss).toMatchObject({ dialects: ['moss-live'], supportsRecipe: false, needsToken: true, models: [], voices: [] });
    expect(defaultDialectOf(moss)).toBe('moss-live');
    expect(dialectSelectable(moss)).toBe(false);
  });
  it('gemini-live：官方 WebSocket 地址、固定协议 gemini-live（不可选）、不支持配方、要 Token、默认模型 / 音色预设', () => {
    const gemini = voiceProviderById('gemini-live');
    expect(gemini.endpoint).toBe('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
    expect(gemini.endpoint).toBe(GEMINI_LIVE_DEFAULT_ENDPOINT);
    expect(new URL(gemini.endpoint).host).toBe('generativelanguage.googleapis.com');
    expect(new URL(gemini.endpoint).pathname).toBe('/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
    expect(gemini).toMatchObject({ dialects: ['gemini-live'], supportsRecipe: false, needsToken: true, models: ['models/gemini-4-live'], voices: ['Zephyr'] });
    expect(defaultDialectOf(gemini)).toBe(GEMINI_LIVE_DIALECT);
    expect(dialectSelectable(gemini)).toBe(false);
    expect(GEMINI_LIVE_DEFAULT_MODEL).toBe('models/gemini-4-live');
    expect(GEMINI_LIVE_DEFAULT_VOICE).toBe('Zephyr');
    expect(gemini.voices).toEqual(['Zephyr']);
    expect(gemini.voices).toBe(GEMINI_LIVE_VOICES);
  });
  it('qwen-omni-realtime：官方 DashScope 地址、固定协议 qwen-omni-realtime（不可选）、不支持配方、要 Token、默认模型 / 音色预设', () => {
    const qwen = voiceProviderById('qwen-omni-realtime');
    expect(qwen.endpoint).toBe('wss://dashscope.aliyuncs.com/api-ws/v1/realtime');
    expect(qwen.endpoint).toBe(QWEN_OMNI_REALTIME_DEFAULT_ENDPOINT);
    expect(new URL(qwen.endpoint).host).toBe('dashscope.aliyuncs.com');
    expect(new URL(qwen.endpoint).pathname).toBe('/api-ws/v1/realtime');
    expect(qwen).toMatchObject({ dialects: ['qwen-omni-realtime'], supportsRecipe: false, needsToken: true, models: ['qwen3.8-omni-flash-realtime'], voices: ['Tina'] });
    expect(defaultDialectOf(qwen)).toBe(QWEN_OMNI_REALTIME_DIALECT);
    expect(dialectSelectable(qwen)).toBe(false);
    expect(QWEN_OMNI_REALTIME_DEFAULT_MODEL).toBe('qwen3.8-omni-flash-realtime');
    expect(QWEN_OMNI_REALTIME_DEFAULT_VOICE).toBe('Tina');
    expect(qwen.voices).toEqual(['Tina']);
    expect(qwen.voices).toBe(QWEN_OMNI_REALTIME_VOICES);
  });
  it('协议 → 服务商：gpt-live / moss-live / gemini-live / qwen-omni-realtime 各自归位（容忍首尾空白），其余（含空串 / undefined）都是 MiniCPM-o 5.5', () => {
    expect(isGptLiveDialect('gpt-live')).toBe(true);
    expect(isGptLiveDialect(' gpt-live ')).toBe(true);
    expect(isGptLiveDialect('semantic-v5')).toBe(false);
    expect(isGptLiveDialect('moss-live')).toBe(false);
    expect(isGptLiveDialect('')).toBe(false);
    expect(isGptLiveDialect(undefined)).toBe(false);
    expect(isMossLiveDialect(MOSS_LIVE_DIALECT)).toBe(true);
    expect(isGeminiLiveDialect('gemini-live')).toBe(true);
    expect(isGeminiLiveDialect(' gemini-live ')).toBe(true);
    expect(isGeminiLiveDialect('qwen-omni-realtime')).toBe(false);
    expect(isQwenOmniRealtimeDialect('qwen-omni-realtime')).toBe(true);
    expect(isQwenOmniRealtimeDialect(' qwen-omni-realtime ')).toBe(true);
    expect(isQwenOmniRealtimeDialect('gemini-live')).toBe(false);
    expect(voiceProviderOfDialect('gpt-live')).toBe('gpt-live');
    expect(voiceProviderOfDialect('moss-live')).toBe('moss-live');
    expect(voiceProviderOfDialect('gemini-live')).toBe('gemini-live');
    expect(voiceProviderOfDialect('qwen-omni-realtime')).toBe('qwen-omni-realtime');
    expect(voiceProviderOfDialect(' gemini-live ')).toBe('gemini-live');
    expect(voiceProviderOfDialect('semantic-v5')).toBe('omni');
    expect(voiceProviderOfDialect('future-x')).toBe('omni');
    expect(voiceProviderOfDialect('')).toBe('omni');
  });
  it('voiceProviderById / isVoiceProviderId：不认识 → omni / false', () => {
    expect(voiceProviderById(undefined).id).toBe('omni');
    expect(voiceProviderById('gpt-voice').id).toBe('omni');
    expect(isVoiceProviderId('gpt-live')).toBe(true);
    expect(isVoiceProviderId('custom')).toBe(false);
    expect(isVoiceProviderId(1)).toBe(false);
  });
});

describe('按 WS 地址反推服务商', () => {
  it('路径以 /v1/live/sessions 结尾 → gpt-live（官方 / 兼容网关、末尾斜杠、查询串、大小写）；其余 → omni', () => {
    expect(inferVoiceProviderFromUrl('wss://api.openai.com/v1/live/sessions')).toBe('gpt-live');
    expect(inferVoiceProviderFromUrl('wss://gw.example.com:8443/openai/v1/live/sessions/')).toBe('gpt-live');
    expect(inferVoiceProviderFromUrl(' wss://gw.example.com/v1/live/sessions?model=gpt-live-1 ')).toBe('gpt-live');
    expect(inferVoiceProviderFromUrl('WSS://GW.EXAMPLE.COM/V1/LIVE/SESSIONS')).toBe('gpt-live');
    expect(inferVoiceProviderFromUrl('wss://h:1/v1/realtime')).toBe('omni');
    expect(inferVoiceProviderFromUrl('wss://ruiyumaas.com/v1/realtime')).toBe('moss-live');
    expect(inferVoiceProviderFromUrl('wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0')).toBe('moss-live');
    // 旧上游域名仍可反推，避免已存配置识别错服务商。
    expect(inferVoiceProviderFromUrl('wss://api.mosi.cn/v1/realtime')).toBe('moss-live');
    expect(inferVoiceProviderFromUrl('wss://gw.example.com/v1/realtime')).toBe('omni');
    // Gemini Live：官方主机或 BidiGenerateContent 路径（大小写 / 末尾斜杠 / 查询串）
    expect(inferVoiceProviderFromUrl('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent')).toBe('gemini-live');
    expect(inferVoiceProviderFromUrl('WSS://GENERATIVELANGUAGE.GOOGLEAPIS.COM/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent/')).toBe('gemini-live');
    expect(inferVoiceProviderFromUrl('wss://gw.example.com/v1beta/BidiGenerateContent?x=1')).toBe('gemini-live');
    // Qwen-Omni Realtime：官方主机或 DashScope Realtime 路径（自建 / 兼容网关同路径）
    expect(inferVoiceProviderFromUrl('wss://dashscope.aliyuncs.com/api-ws/v1/realtime')).toBe('qwen-omni-realtime');
    expect(inferVoiceProviderFromUrl('wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')).toBe('qwen-omni-realtime');
    expect(inferVoiceProviderFromUrl('wss://gw.example.com/api-ws/v1/realtime/')).toBe('qwen-omni-realtime');
    expect(inferVoiceProviderFromUrl('ws://10.0.0.2:8080')).toBe('omni');
    expect(inferVoiceProviderFromUrl('wss://gw.example.com/v1/live/sessions/abc')).toBe('omni');
    expect(inferVoiceProviderFromUrl('')).toBe('omni');
  });
  it('非法 URL 按原文截路径；裸路径也认', () => {
    expect(inferVoiceProviderFromUrl('gw host/v1/live/sessions')).toBe('gpt-live');
    expect(inferVoiceProviderFromUrl('/v1/live/sessions#x')).toBe('gpt-live');
    expect(inferVoiceProviderFromUrl('not a url')).toBe('omni');
  });
  it('inferVoiceProvider：存的 provider 认识就用（即使地址像另一家）；缺失 / 不认识按地址反推；地址认不出时新 provider 按协议归位', () => {
    expect(inferVoiceProvider({ provider: 'omni', backendWsUrl: 'wss://gw/v1/live/sessions' })).toBe('omni');
    expect(inferVoiceProvider({ provider: 'gpt-live', backendWsUrl: 'wss://h:1/v1/realtime' })).toBe('gpt-live');
    expect(inferVoiceProvider({ backendWsUrl: 'wss://gw/v1/live/sessions' })).toBe('gpt-live');
    expect(inferVoiceProvider({ provider: 'gpt-voice', backendWsUrl: 'wss://h:1/v1/realtime' })).toBe('omni');
    // 有地址：官方端点直接认出
    expect(inferVoiceProvider({ backendWsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent' })).toBe('gemini-live');
    expect(inferVoiceProvider({ backendWsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime' })).toBe('qwen-omni-realtime');
    // 存量条目只存了协议、地址是兼容网关：按新 provider 的方言归位，不当成 omni；旧方言行为不变
    expect(inferVoiceProvider({ backendWsUrl: 'wss://gw.example.com/v1/realtime', dialect: 'gemini-live' })).toBe('gemini-live');
    expect(inferVoiceProvider({ backendWsUrl: 'wss://gw.example.com/v1/realtime', dialect: 'qwen-omni-realtime' })).toBe('qwen-omni-realtime');
    expect(inferVoiceProvider({ backendWsUrl: 'wss://gw.example.com/v1/realtime', dialect: 'gpt-live' })).toBe('omni');
  });
});

describe('六语显示名', () => {
  for (const locale of LOCALES) {
    it(`${locale}：每个预设都有非空显示名；GPT-Live 字段文案齐全、帮助里给官方地址与网关占位符；en / fr / ru 无中文`, () => {
      const t = getMessages(locale).settings.modelsPanel.voice;
      for (const preset of VOICE_PROVIDERS) {
        const name = t.providers[preset.id];
        expect(typeof name === 'string' && name !== '', `${locale}.${preset.id}`).toBe(true);
        expect(t.wsUrlHelp[preset.id]).not.toBe('');
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(name), `${locale}.${preset.id}`).toBe(false);
      }
      expect(t.providers.omni).toContain('MiniCPM-o');
      expect(t.providers['gpt-live']).toBe('OpenAI GPT-Live');
      expect(t.providers['gemini-live']).toBe('Gemini Live');
      expect(t.providers['qwen-omni-realtime']).toBe('Qwen-Omni Realtime');
      expect(t.wsUrlHelp['gpt-live']).toContain('wss://api.openai.com/v1/live/sessions');
      expect(t.wsUrlHelp['gemini-live']).toContain('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
      expect(t.wsUrlHelp['qwen-omni-realtime']).toContain('wss://dashscope.aliyuncs.com/api-ws/v1/realtime');
      for (const key of ['gpt-live', 'gemini-live', 'qwen-omni-realtime'] as const) {
        expect(t.wsUrlHelp[key], `${locale}.wsUrlHelp.${key}`).not.toMatch(/modelbest|\.ea\./i);
      }
      // 兼容网关只举占位符（各语言占位词不同），不写死任何具体网关主机
      expect(t.wsUrlHelp['gpt-live'], `${locale}.wsUrlHelp`).toMatch(/wss:\/\/<[^>]+>\/v1\/live\/sessions/);
      expect(t.wsUrlHelp['gpt-live'], `${locale}.wsUrlHelp`).not.toMatch(/modelbest/i);
      // MiniCPM-o 5.5 地址说明给部署形状；协议说明点到 semantic-v5
      expect(t.wsUrlHelp.omni).toContain('/e/');
      expect(t.wsUrlHelp.omni).toContain('semantic-v5');
      const dialectHelp = getMessages(locale).settings.modelsPanel.editor.fields.dialectHelp;
      for (const dialect of voiceProviderById('omni').dialects) expect(dialectHelp, `${locale}.dialectHelp`).toContain(dialect);
      expect(t).not.toHaveProperty('soon');
      expect(t).not.toHaveProperty('unavailable');
      for (const [key, value] of Object.entries(t.gptLive)) {
        expect(typeof value === 'string' && value.trim() !== '', `${locale}.gptLive.${key}`).toBe(true);
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(value), `${locale}.gptLive.${key}`).toBe(false);
      }
      expect(t.gptLive.modelHelp).toContain('gpt-live-1');
      expect(t.gptLive.voiceHelp).toContain('marin');
      for (const [key, value] of Object.entries(t.geminiLive)) {
        expect(typeof value === 'string' && value.trim() !== '', `${locale}.geminiLive.${key}`).toBe(true);
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(value), `${locale}.geminiLive.${key}`).toBe(false);
      }
      for (const [key, value] of Object.entries(t.qwenOmni)) {
        expect(typeof value === 'string' && value.trim() !== '', `${locale}.qwenOmni.${key}`).toBe(true);
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(value), `${locale}.qwenOmni.${key}`).toBe(false);
      }
      expect(t.geminiLive.modelHelp).toContain('models/gemini-4-live');
      expect(t.geminiLive.tokenHelp).toContain('x-goog-api-key');
      expect(t.qwenOmni.modelHelp).toContain('qwen3.8-omni-flash-realtime');
      expect(t.qwenOmni.tokenHelp).toContain('Bearer');
      // 展示名 / 帮助文案不写内部地址或内部服务名
      for (const text of [t.providers['gemini-live'], t.providers['qwen-omni-realtime'], t.providerHelp, ...Object.values(t.geminiLive), ...Object.values(t.qwenOmni)]) {
        expect(text, `${locale}`).not.toMatch(/modelbest|\.ea\./i);
      }
    });
  }
});
