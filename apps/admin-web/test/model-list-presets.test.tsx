/**
 * 「模型与端点」一级列表的新入口（ModelListPaneView / SavedModelListView / VoicePresetEntry；端点级设置的设计说明 §3）：
 * - 一键配置：前台卡底栏「⚡ 一键添加 v4 模型」（12-01 降权：不在标题行、空列表引导里也不放）；后台卡 / 列表只读 / 不给回调都不出；
 *   列表里已有同地址的条目 → 按钮带 data-existing（点了是确认气泡「直接使用」，不再打开新增）；
 * - 解释面板：条目存了 TLS / standalone 才列出对应一格（三态文案）。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + MemoryRouter + QueryClientProvider。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { ModelListPaneView, type ModelListPaneViewProps } from '../src/components/settings/models/ModelListPane';
import { entryHelpMeta, type SavedListModel } from '../src/components/settings/models/SavedModelList';
import type { SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { FAKE_PRESET_URL, FAKE_PRESET_WORDS, useFakeVoicePreset, useNoVoicePresets } from './helpers/fakeVoicePreset';
import { seedStore } from './helpers/ssrStore';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN');
const t = zh.settings.modelsPanel;
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const noop = (): void => undefined;

const V3: SavedVoiceEndpoint = { id: 've_3', label: 'F9T3', provider: 'omni', backendWsUrl: 'wss://a:1/v1', dialect: 'semantic-v5', createdAt: 1, updatedAt: 1 };
const V4_SAME: SavedVoiceEndpoint = { id: 've_4', label: '我的 v4', provider: 'omni', backendWsUrl: 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime', dialect: 'semantic-v5', createdAt: 2, updatedAt: 2 };
// 与预设同地址的已存条目：仅 data-existing 那条用它；配方推荐测试仍用 V4_SAME 的部署地址样本。
const V4_GATEWAY: SavedVoiceEndpoint = { ...V4_SAME, provider: 'moss-live', backendWsUrl: FAKE_PRESET_URL };

function voiceModel(entries: SavedVoiceEndpoint[], extra: Partial<SavedListModel> = {}): SavedListModel {
  return { role: 'voice', state: 'editable', entries, activeState: { tone: 'ok', text: '已就绪', source: 'precheck' }, runtimeSummary: '', runtimeConfigured: true, dialect: 'semantic-v5', ...extra };
}
const brain: SavedListModel = { role: 'brain', state: 'editable', entries: [], activeState: { tone: 'ok', text: '已就绪', source: 'precheck' }, runtimeSummary: '', runtimeConfigured: true };

function render(props: Partial<ModelListPaneViewProps>, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ModelListPaneView brain={brain} onAdd={noop} onEdit={noop} onUse={noop} onEditRuntime={noop} {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 某个分区（data-role）的 HTML。 */
function sectionOf(html: string, role: 'voice' | 'brain'): string {
  const start = html.indexOf(`data-role="${role}"`);
  expect(start, role).toBeGreaterThan(-1);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
}

// 入口用注册表第一条预设。用例一律用测试自带的假预设（本发行带不带、带哪条都不影响这组断言）。
let restorePresets = (): void => undefined;
beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  restorePresets = useFakeVoicePreset();
});
afterEach(() => {
  restorePresets();
});

describe('一键配置入口', () => {
  const presetHandlers = { onAddPreset: noop, onUseExisting: noop };
  it('卡片底栏（12-01 降权：有账户卡的部署走账户卡，预设是开发者入口）：「一键添加（预设）」在底栏、不在标题行；后台卡没有', () => {
    const html = render({ voice: voiceModel([V3]), ...presetHandlers });
    const voice = sectionOf(html, 'voice');
    expect(voice).toContain('cpm-model-preset-add');
    expect(voice).toContain('data-preset="example-live"');
    expect(voice).toContain('data-existing=""');
    expect(voice).toContain(FAKE_PRESET_WORDS.action);
    expect(voice.indexOf('cpm-model-preset-add')).toBeGreaterThan(voice.indexOf('cpm-model-card-foot'));
    expect(voice.indexOf('cpm-model-add')).toBeLessThan(voice.indexOf('cpm-model-preset-add'));
    expect(sectionOf(html, 'brain')).not.toContain('cpm-model-preset-add');
  });
  it('空列表：空态里只有「添加模型」，预设入口只在底栏（一个）', () => {
    const voice = sectionOf(render({ voice: voiceModel([]), ...presetHandlers }), 'voice');
    const note = voice.slice(voice.indexOf('data-note="empty"'), voice.indexOf('cpm-model-card-foot'));
    expect(note).toContain(t.list.empty);
    expect(note).toContain(t.list.emptyHint.voice);
    expect(note).not.toContain('cpm-model-preset-add');
    expect((voice.match(/cpm-model-preset-add/g) ?? []).length).toBe(1);
  });
  it('已有同地址的条目：按钮带 data-existing=那条（点了是「直接使用」确认，不打开新增）', () => {
    const voice = sectionOf(render({ voice: voiceModel([V3, V4_GATEWAY]), ...presetHandlers }), 'voice');
    expect(voice).toContain('data-existing="ve_4"');
  });
  it('本发行没带预设（公开发行形态）：入口整个不渲染，空态与底栏都干净', () => {
    const back = useNoVoicePresets();
    try {
      const html = render({ voice: voiceModel([V3]), ...presetHandlers });
      expect(html).not.toContain('cpm-model-preset-add');
      expect(html).not.toContain(FAKE_PRESET_WORDS.action);
      // 「新增」手填那条路还在（它本来就是一等公民，不是降级形态）
      expect(sectionOf(html, 'voice')).toContain('cpm-model-add');
      expect(render({ voice: voiceModel([]), ...presetHandlers })).not.toContain('cpm-model-preset-add');
    } finally {
      back();
    }
  });
  it('不给回调 / 列表只读 / 旧核心：都不出入口', () => {
    expect(render({ voice: voiceModel([V3]) })).not.toContain('cpm-model-preset-add');
    expect(render({ voice: voiceModel([V3], { state: 'locked' }), ...presetHandlers })).not.toContain('cpm-model-preset-add');
    expect(render({ voice: voiceModel([], { state: 'unsupported' }), ...presetHandlers })).not.toContain('cpm-model-preset-add');
  });
});

describe('解释面板', () => {
  it('存了 TLS / standalone 才列出（standalone 只对 O5 条目）；文案用编辑器三态', () => {
    const labels = (entry: SavedVoiceEndpoint): string[] => entryHelpMeta(entry, zh).map((item) => `${item.label}=${item.value}`);
    expect(labels(V3).some((item) => item.startsWith(t.list.meta.tls))).toBe(false);
    expect(labels({ ...V4_SAME, tlsInsecureSkipVerify: true, standaloneEnabled: true })).toEqual(expect.arrayContaining([`${t.list.meta.tls}=${t.editor.tlsOptions.skip}`, `${t.list.meta.standalone}=${t.editor.standaloneOptions.on}`]));
    expect(labels({ ...V3, tlsInsecureSkipVerify: false, standaloneEnabled: true })).toEqual(expect.arrayContaining([`${t.list.meta.tls}=${t.editor.tlsOptions.verify}`]));
    // omni 条目的 wire 协议一律是 semantic-v5（存着旧协议的也是）：standalone 行照出，存了就列
    expect(labels({ ...V3, standaloneEnabled: true })).toEqual(expect.arrayContaining([`${t.list.meta.standalone}=${t.editor.standaloneOptions.on}`]));
    // GPT-Live 不归条目管：存了也不列
    expect(labels({ ...V3, provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live', standaloneEnabled: true }).some((item) => item.startsWith(t.list.meta.standalone))).toBe(false);
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：入口 / 提示渲染不出 undefined，非中文语言不串中文`, () => {
      const m = getMessages(locale);
      const html = render({ voice: voiceModel([{ ...V4_SAME, label: 'Beta' }], { activeId: 've_4' }), onAddPreset: noop, onUseExisting: noop }, locale);
      expect(html.replace(/undefined_list/g, '')).not.toContain('undefined');
      expect(html).toContain(esc(FAKE_PRESET_WORDS.action));
      expect(html).toContain(esc(m.settings.modelsPanel.voice.title));
      if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(html), locale).toBe(false);
    });
  }
});
