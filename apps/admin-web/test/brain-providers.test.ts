/**
 * 后台任务模型服务商预设（components/settings/models/brainProviders.ts）：
 * 纯数据合法性（id 唯一、端点是 URL、协议枚举、needsKey、模型名非空、custom 不预填）、协议判定与 core 同口径、
 * 按端点 host 反推预设、预填草稿、高级项计数；六语都有每个预设的显示名且 en 无中文。
 */
import { describe, expect, it } from 'vitest';
import {
  BRAIN_PROVIDERS,
  DEFAULT_PROVIDER_ID,
  advancedCount,
  inferProvider,
  presetDraft,
  protocolOf,
  providerById,
  stringValue,
} from '../src/components/settings/models/brainProviders';
import { getMessages } from '../src/i18n/messages';
import { LOCALES } from '../src/i18n/locale';

const CJK = /[぀-ヿ一-鿿]/;

describe('BRAIN_PROVIDERS 纯数据', () => {
  it('id 唯一、首项是 custom、协议只有 openai / anthropic', () => {
    const ids = BRAIN_PROVIDERS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe('custom');
    expect(DEFAULT_PROVIDER_ID).toBe('custom');
    expect(ids).toEqual(['custom', 'anthropic', 'openai', 'dashscope', 'deepseek', 'zhipu', 'moonshot', 'ollama']);
    for (const preset of BRAIN_PROVIDERS) expect(['openai', 'anthropic']).toContain(preset.protocol);
  });

  it('除 custom 外端点都是合法 URL（http/https），模型名非空且不含空白；custom 端点为空、不预填', () => {
    for (const preset of BRAIN_PROVIDERS) {
      if (preset.id === 'custom') {
        expect(preset.endpoint).toBe('');
        expect(preset.models).toEqual([]);
        expect(presetDraft(preset)).toEqual({});
        continue;
      }
      const url = new URL(preset.endpoint);
      expect(['http:', 'https:']).toContain(url.protocol);
      expect(preset.endpoint.endsWith('/')).toBe(false);
      expect(preset.models.length).toBeGreaterThan(0);
      for (const model of preset.models) expect(model).toMatch(/^\S+$/);
      expect(presetDraft(preset)).toEqual({ endpoint: preset.endpoint, model: preset.models[0] });
    }
  });

  it('needsKey：只有本机 Ollama 为 false；Anthropic 预设的默认模型按协议口径是 claude-*', () => {
    expect(BRAIN_PROVIDERS.filter((preset) => !preset.needsKey).map((preset) => preset.id)).toEqual(['ollama']);
    const anthropic = providerById('anthropic');
    expect(anthropic.protocol).toBe('anthropic');
    expect(protocolOf(anthropic.models[0])).toBe('anthropic');
    for (const preset of BRAIN_PROVIDERS) {
      if (preset.id === 'custom') continue;
      expect(protocolOf(preset.models[0]), preset.id).toBe(preset.protocol);
    }
    // 不认识的 id 回落 custom
    expect(providerById('nope').id).toBe('custom');
    expect(providerById(undefined).id).toBe('custom');
  });
});

describe('protocolOf（与 core usesAnthropicMessages 同口径）', () => {
  it('claude 前缀 → anthropic，大小写不敏感、首尾空白忽略；其余 → openai', () => {
    expect(protocolOf('claude-sonnet-4-5')).toBe('anthropic');
    expect(protocolOf('  Claude-Opus-4-1 ')).toBe('anthropic');
    expect(protocolOf('CLAUDE')).toBe('anthropic');
    expect(protocolOf('qwen3-32b')).toBe('openai');
    expect(protocolOf('gpt-4.1')).toBe('openai');
    expect(protocolOf('anthropic/claude')).toBe('openai');
    expect(protocolOf('')).toBe('openai');
    expect(protocolOf(undefined)).toBe('openai');
  });
});

describe('inferProvider（按已保存端点反推）', () => {
  it('公开服务商按 host 命中；本机 11434 视作 Ollama；其余 / 空 / 非法 → custom', () => {
    expect(inferProvider('https://api.deepseek.com/v1')).toBe('deepseek');
    expect(inferProvider('https://API.DEEPSEEK.com/v1/')).toBe('deepseek');
    expect(inferProvider('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('dashscope');
    expect(inferProvider('https://api.anthropic.com')).toBe('anthropic');
    expect(inferProvider('https://api.openai.com/v1')).toBe('openai');
    expect(inferProvider('https://open.bigmodel.cn/api/paas/v4')).toBe('zhipu');
    expect(inferProvider('https://api.moonshot.cn/v1')).toBe('moonshot');
    expect(inferProvider('http://localhost:11434/v1')).toBe('ollama');
    expect(inferProvider('http://127.0.0.1:11434/v1')).toBe('ollama');
    expect(inferProvider('http://localhost:8000/v1')).toBe('custom');
    expect(inferProvider('https://llm.example.internal/v1')).toBe('custom');
    expect(inferProvider('')).toBe('custom');
    expect(inferProvider('not a url')).toBe('custom');
  });
});

describe('advancedCount / stringValue', () => {
  const fields = ['endpoint', 'model', 'apiKey', 'maxRounds', 'timeoutMs'].map((key) => ({ key, value: key === 'model' ? 'qwen3-32b' : 7 }));
  it('高级项数 = 全部字段 − 卡上露出的；露出列表里不存在的键不影响', () => {
    expect(advancedCount(fields, ['endpoint', 'model', 'apiKey'])).toBe(2);
    expect(advancedCount(fields, ['endpoint', 'nope'])).toBe(4);
    expect(advancedCount([], ['endpoint'])).toBe(0);
  });
  it('stringValue 只认字符串，其余回空串', () => {
    expect(stringValue(fields, 'model')).toBe('qwen3-32b');
    expect(stringValue(fields, 'maxRounds')).toBe('');
    expect(stringValue(fields, 'nope')).toBe('');
    expect(stringValue(undefined, 'model')).toBe('');
  });
});

describe('预设显示名六语齐全', () => {
  for (const locale of LOCALES) {
    it(`${locale}：每个预设都有名字；非中文语言不串中文`, () => {
      const names = getMessages(locale).settings.modelsPanel.brain.providers;
      for (const preset of BRAIN_PROVIDERS) {
        const name = names[preset.id];
        expect(typeof name === 'string' && name !== '', preset.id).toBe(true);
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(name), `${locale} ${preset.id}`).toBe(false);
      }
    });
  }
});
