/**
 * 设置 › 模型卡（SavedModelListView，12-01 按 WorkBuddy「设置 › 模型」重做）的行内交互与提示，静态渲染：
 * - 行内测试连通性：进行中按钮转圈 + 「测试中…」；通 → 绿色「连通 · 120ms」；不通 → 红色「不通：原因」（原因进 title）；请求失败同不通口径；
 * - 使用中但体检 / 链路有问题：徽标后跟一句状态（缺配置 / 连不上），平时不跟；
 * - 删除：确认气泡（静态渲染只出按钮）；正在删的那条按钮转圈；
 * - 条目多：默认列 ENTRY_COLLAPSE_AT 条 +「显示全部 N 条」；只多一条时不折叠；
 * - 代管来源在用：卡片里一句由账户提供方给的说明，没有条目使用中；认不出的条目在底部计数；
 * - providerShortName / ProviderMark：括号补充说明去掉；没有缩写的服务商走通用图标；omni 缩写为 cpm-o（不带版本号），方块允许折两行、不出框；
 * - 六语：新文案都在、非中文不串中文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import { ProviderMark, providerMonogram, providerShortName } from '../src/components/settings/models/ProviderMark';
import { ENTRY_COLLAPSE_AT, SavedModelListView, entryWhere, savedListModelOf, type EntryCheckState, type SavedListModel } from '../src/components/settings/models/SavedModelList';
import type { SavedBrainModel, SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';
import { FAKE_ACCOUNT_WORDS, FAKE_MANAGED_ID, useFakeAccount } from './helpers/fakeAccount';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN');
const t = zh.settings.modelsPanel.list;
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const noop = (): void => undefined;
const handlers = { onAdd: noop, onEdit: noop, onUse: noop, onCheck: noop, onDelete: noop, onEditRuntime: noop };
const count = (html: string, needle: string): number => html.split(needle).length - 1;
/** 条目行数（行根 class 以 cpm-model-entry 开头、后面是空格或引号；行内 cpm-model-entry-body 之类不算）。 */
const rows = (html: string): number => (html.match(/class="cpm-model-entry[ "]/g) ?? []).length;

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function entryOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-model-entry', at);
  const next = html.slice(at).search(/<div class="cpm-model-entry[ "]|<button[^>]*cpm-model-more|<\/section>/);
  return next === -1 ? html.slice(start) : html.slice(start, at + next);
}

const brain = (index: number, extra: Partial<SavedBrainModel> = {}): SavedBrainModel => ({
  id: `bm_${index}`,
  label: `Model ${index}`,
  provider: 'deepseek',
  endpoint: 'https://api.deepseek.com/v1',
  model: `m-${index}`,
  createdAt: index,
  updatedAt: index,
  ...extra,
});

function model(entries: SavedBrainModel[], extra: Partial<SavedListModel> = {}): SavedListModel {
  return { role: 'brain', state: 'editable', entries, activeState: { tone: 'ok', text: '已就绪', source: 'precheck' }, runtimeSummary: '', runtimeConfigured: true, ...extra };
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('行内测试连通性', () => {
  const entries = [brain(1), brain(2), brain(3), brain(4)];
  const checks: Record<string, EntryCheckState> = {
    bm_1: { status: 'pending' },
    bm_2: { status: 'done', result: { ok: true, latencyMs: 120, detail: 'deepseek-chat · ok', checkedAt: 1 } },
    bm_3: { status: 'done', result: { ok: false, latencyMs: 0, detail: 'HTTP 401 Key 无效', checkedAt: 1 } },
    bm_4: { status: 'error', message: 'Network down' },
  };
  const html = render(<SavedModelListView model={model(entries)} title="t" checks={checks} {...handlers} />);
  it('进行中：按钮转圈 + 「测试中…」', () => {
    const row = entryOf(html, 'bm_1');
    expect(row).toContain('data-check="pending"');
    expect(row).toContain(t.checking);
    expect(row.slice(row.indexOf('cpm-model-check') - 200, row.indexOf('cpm-model-check') + 20)).toContain('ant-btn-loading');
  });
  it('通：绿色时延；不通 / 请求失败：红色原因，原因进 title', () => {
    expect(entryOf(html, 'bm_2')).toContain('data-check="ok"');
    expect(entryOf(html, 'bm_2')).toContain(t.checkOk(120));
    const bad = entryOf(html, 'bm_3');
    expect(bad).toContain('data-check="fail"');
    expect(bad).toContain(t.checkFailed('HTTP 401 Key 无效'));
    expect(bad).toContain('title="HTTP 401 Key 无效"');
    expect(entryOf(html, 'bm_4')).toContain(t.checkFailed('Network down'));
  });
  it('不给 onCheck：不出测试按钮', () => {
    const { onCheck: _onCheck, ...rest } = handlers;
    expect(render(<SavedModelListView model={model(entries)} title="t" {...rest} />)).not.toContain('cpm-model-check');
  });
});

describe('使用中的状态与删除', () => {
  it('体检有问题：徽标后跟一句状态（data-tone），正常时不跟', () => {
    const failing = model([brain(1), brain(2)], { activeId: 'bm_1', activeState: { tone: 'fail', text: '连不上', detail: 'ECONNREFUSED', source: 'link' } });
    const row = entryOf(render(<SavedModelListView model={failing} title="t" {...handlers} />), 'bm_1');
    expect(row).toContain('cpm-model-entry-state');
    expect(row).toContain('data-tone="fail"');
    expect(row).toContain('连不上');
    expect(row).toContain('title="ECONNREFUSED"');
    expect(row).toContain('data-status="fail"');
  });
  it('删除按钮在每条可编辑条目上；正在删的那条转圈；没有 onDelete 不出', () => {
    const html = render(<SavedModelListView model={model([brain(1), brain(2)])} title="t" deletingId="bm_2" {...handlers} />);
    expect(count(html, 'cpm-model-delete"')).toBe(2);
    const deleting = entryOf(html, 'bm_2');
    expect(deleting.slice(deleting.indexOf('cpm-model-delete') - 200)).toContain('ant-btn-loading');
    const { onDelete: _onDelete, ...rest } = handlers;
    expect(render(<SavedModelListView model={model([brain(1)])} title="t" {...rest} />)).not.toContain('cpm-model-delete');
  });
  it('正在「使用」的条目：「使用」按钮转圈且常驻', () => {
    const row = entryOf(render(<SavedModelListView model={model([brain(1), brain(2)], { activeId: 'bm_1' })} title="t" busyId="bm_2" {...handlers} />), 'bm_2');
    expect(row).toContain('aria-busy="true"');
    expect(row.slice(row.indexOf('cpm-model-use') - 200)).toContain('ant-btn-loading');
  });
});

describe('条目多时折叠', () => {
  it(`超过 ${ENTRY_COLLAPSE_AT + 1} 条：只列前 ${ENTRY_COLLAPSE_AT} 条 +「显示全部 N 条」`, () => {
    const entries = Array.from({ length: 15 }, (_, index) => brain(index + 1));
    const html = render(<SavedModelListView model={model(entries)} title="t" {...handlers} />);
    expect(rows(html)).toBe(ENTRY_COLLAPSE_AT);
    expect(html).toContain('cpm-model-more');
    expect(html).toContain(t.showAll(15));
    expect(html).toContain('aria-expanded="false"');
  });
  it(`正好多一条（${ENTRY_COLLAPSE_AT + 1} 条）：不折叠，全列`, () => {
    const entries = Array.from({ length: ENTRY_COLLAPSE_AT + 1 }, (_, index) => brain(index + 1));
    const html = render(<SavedModelListView model={model(entries)} title="t" {...handlers} />);
    expect(rows(html)).toBe(ENTRY_COLLAPSE_AT + 1);
    expect(html).not.toContain('cpm-model-more');
  });
});

describe('账户来源 / 认不出的条目', () => {
  const field = (key: string, value: unknown): ConfigFieldDescriptor => ({ key, kind: Array.isArray(value) ? 'json' : 'string', defaultValue: value, value, uiHint: { label: key, tier: 'common' } });
  const descriptor = (active: string, list: unknown[]): ConfigNamespaceDescriptor => ({
    namespace: 'brain',
    label: 'brain',
    version: 1,
    fields: [field('endpoint', 'https://api.deepseek.com/v1'), field('model', 'm-1'), field('savedModels', list), field('activeEntryId', active)],
  });
  it('activeEntryId 是账户代管的来源：没有条目使用中，卡片里一句说明（文案由提供方给）', () => {
    const restore = useFakeAccount();
    try {
      const cardModel = savedListModelOf({ role: 'brain', descriptor: descriptor(FAKE_MANAGED_ID, [brain(1), brain(2)]) }, zh);
      expect(cardModel.activeId).toBeUndefined();
      expect(cardModel.managedActiveId).toBe(FAKE_MANAGED_ID);
      const html = render(<SavedModelListView model={cardModel} title="t" {...handlers} />);
      expect(html).toContain('data-note="managed"');
      expect(html).toContain(FAKE_ACCOUNT_WORDS.note);
      expect(html).not.toContain('cpm-model-entry-inuse');
      // 空列表时不出（没有「下面」可点），空态自己引导
      const emptyModel = savedListModelOf({ role: 'brain', descriptor: descriptor(FAKE_MANAGED_ID, []) }, zh);
      const empty = render(<SavedModelListView model={emptyModel} title="t" {...handlers} />);
      expect(empty).not.toContain('data-note="managed"');
      expect(empty).toContain('data-note="empty"');
    } finally {
      restore();
    }
  });
  it('认不出的条目：卡片底部计数，条目本身不显示', () => {
    const cardModel = savedListModelOf({ role: 'brain', descriptor: descriptor('', [brain(1), { id: 'bm_x', label: '', endpoint: 'e', model: 'm' }, 'junk']) }, zh);
    expect(cardModel.unreadable).toBe(2);
    expect(cardModel.entries.map((entry) => entry.id)).toEqual(['bm_1']);
    const html = render(<SavedModelListView model={cardModel} title="t" {...handlers} />);
    expect(html).toContain('data-note="unreadable"');
    expect(html).toContain(t.unreadable(2));
  });
});

describe('服务商标记与地址摘要', () => {
  it('providerShortName 去掉括号补充说明；ProviderMark 有缩写出缩写、没有出通用图标', () => {
    expect(providerShortName('MiniCPM-o（Omni / MiniCPM-o 5.5）')).toBe('MiniCPM-o');
    expect(providerShortName('MiniCPM-o (Omni / MiniCPM-o 5.5)')).toBe('MiniCPM-o');
    expect(providerShortName('OpenAI GPT-Live')).toBe('OpenAI GPT-Live');
    expect(providerMonogram('omni')).toBe('cpm-o');
    expect(providerMonogram('gemini-live')).toBe('Ge');
    expect(providerMonogram('qwen-omni-realtime')).toBe('Qw');
    expect(render(<ProviderMark role="voice" provider="omni" />)).toContain('>cpm-o<');
    expect(render(<ProviderMark role="brain" provider="deepseek" />)).toContain('>D<');
    expect(render(<ProviderMark role="voice" provider="unknown" />)).toContain('anticon-audio');
    expect(render(<ProviderMark role="brain" provider="runtime" />)).toContain('anticon-cloud-server');
  });
  it('服务商标记允许在 30px 方块内折成两行（不再 nowrap 出框），omni 用略小字号放 cpm-o', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../src/components/settings/models/models.css'), 'utf8');
    const mark = /(^|\n)\.cpm-model-mark\s*\{([^}]*)\}/.exec(css)?.[2] ?? '';
    expect(mark).toMatch(/white-space:\s*normal/);
    expect(mark).not.toMatch(/white-space:\s*nowrap/);
    expect(mark).toMatch(/overflow:\s*hidden/);
    expect(mark).toMatch(/text-align:\s*center/);
    const omni = /(^|\n)\.cpm-model-mark\[data-provider='omni'\]\s*\{([^}]*)\}/.exec(css)?.[2] ?? '';
    expect(omni).toMatch(/font-size:\s*10px/);
  });
  it('entryWhere：MiniCPM-o 5.5「地址 · 协议」（协议固定 semantic-v5，没存 / 存着历史协议都按它）、GPT-Live「host · 模型 · 音色」、MOSS「host」、后台「模型 · host」', () => {
    const o5: SavedVoiceEndpoint = { id: 've', label: 'x', provider: 'omni', backendWsUrl: 'wss://h:1/v1/realtime', dialect: 'semantic-v5', createdAt: 1, updatedAt: 1 };
    expect(entryWhere(o5)).toBe('wss://h:1/v1/realtime · semantic-v5');
    // 条目没存协议、或存着不在 omni 词表里的历史协议：摘要一律给「使用」时真正会写的那个（entryWireDialect）
    expect(entryWhere({ ...o5, dialect: undefined })).toBe('wss://h:1/v1/realtime · semantic-v5');
    expect(entryWhere({ ...o5, dialect: 'bogus' as SavedVoiceEndpoint['dialect'] })).toBe('wss://h:1/v1/realtime · semantic-v5');
    expect(entryWhere({ ...o5, provider: 'gpt-live', backendWsUrl: 'wss://gw.example/v1/live/sessions', voice: 'cedar' })).toBe('gw.example · gpt-live-1 · cedar');
    expect(entryWhere({ ...o5, provider: 'moss-live', backendWsUrl: 'wss://ruiyumaas.com/v1/realtime' })).toBe('ruiyumaas.com');
    expect(entryWhere({ ...o5, provider: 'gemini-live', backendWsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', model: 'models/gemini-4-live', voice: 'Zephyr' })).toBe('generativelanguage.googleapis.com · models/gemini-4-live · Zephyr');
    expect(entryWhere({ ...o5, provider: 'qwen-omni-realtime', backendWsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime' })).toBe('dashscope.aliyuncs.com · qwen3.8-omni-flash-realtime · Tina');
    expect(entryWhere(brain(1))).toBe('m-1 · api.deepseek.com');
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：新文案都渲染、无 undefined；非中文不串中文`, () => {
      const m = getMessages(locale);
      const tl = m.settings.modelsPanel.list;
      const checks: Record<string, EntryCheckState> = { bm_2: { status: 'done', result: { ok: true, latencyMs: 9, detail: 'ok', checkedAt: 1 } } };
      const entries = Array.from({ length: 9 }, (_, index) => brain(index + 1));
      const html = render(<SavedModelListView model={model(entries, { activeId: 'bm_1', managedActiveId: undefined, unreadable: 1 })} title="T" description={m.settings.modelsPanel.brain.description} checks={checks} {...handlers} />, locale);
      const empty = render(<SavedModelListView model={model([])} title="T" {...handlers} />, locale);
      expect(html.replace(/undefined_list/g, '')).not.toContain('undefined');
      for (const text of [tl.add, tl.inUse, tl.use, tl.showAll(9), tl.unreadable(1), tl.checkOk(9), m.settings.modelsPanel.brain.description]) expect(html, text).toContain(esc(text));
      for (const text of [tl.empty, tl.emptyHint.brain]) expect(empty, text).toContain(esc(text));
      if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') {
        expect(CJK.test(html), locale).toBe(false);
        expect(CJK.test(empty), locale).toBe(false);
        for (const text of [tl.check, tl.delete, tl.deleteDetail, tl.deleteActiveDetail, tl.dropped(2), tl.deleteTitle('x'), tl.deleted('x'), tl.checking, tl.showLess]) expect(CJK.test(text), `${locale}: ${text}`).toBe(false);
      }
    });
  }
});
