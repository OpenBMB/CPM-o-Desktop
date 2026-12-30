/**
 * 设置 › 模型与端点 › 一级「已配置列表」（components/settings/models/ModelListPane.tsx / SavedModelList.tsx / MoreModelsSection.tsx）：
 * - 分区模型纯函数 savedListModelOf：使用中条目 / 三种列表态 / 运行键摘要 / 配置文件提示；entrySummary / entryHelpMeta / agentsSummary；
 *   前台条目按服务商显示（MiniCPM-o 5.5 摘要「服务商 · WS 地址」、GPT-Live「服务商 · host」；解释面板「服务商」条目；协议固定的服务商不列协议条目
 *   （omni 的词表只剩 semantic-v5，GPT-Live 只有 gpt-live）、GPT-Live 条目没有配方条目、
 *   有模型名 / 音色条目，可以「使用」）；运行协议 gpt-live 时虚拟行记 GPT-Live、「高级设置（N）」按协议扣键；
 * - ModelListPaneView 静态渲染：两分区各一行标题 + 条目行（名称在前、控件在后）、「使用中」标记每分区只一条、非使用中才有「使用」、
 *   整行可点（role=button）、说明不渲染在行里；file 锁态无任何按钮；键不存在的降级文案 + 虚拟「当前配置」行；空列表文案；
 * - 「更多模型能力」四行：状态点 + 名称 + 状态词 + 「配置 ›」（二级弹窗）/ 子智能体行去能力页；
 * - 六语各渲染一次、非中文语言不串中文。
 * 本仓库前端测试不带 DOM 环境：静态渲染（renderToStaticMarkup）+ MemoryRouter + QueryClientProvider（配置面预先 setQueryData），zustand 用 seedStore 播种。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ModelListPane 依赖链上的 store（useVoiceLink → interactionSession → prompts）载入时会碰 window（dev 调试口）：载入前摆一个最小的 window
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

import { ModelListPaneView } from '../src/components/settings/models/ModelListPane';
import { MoreModelRowsView, agentsSummary, moreModelRows } from '../src/components/settings/models/MoreModelsSection';
import { SavedModelListView, entryHelpMeta, entrySummary, savedListModelOf, type SavedListModel } from '../src/components/settings/models/SavedModelList';
import type { SavedBrainModel, SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { AgentCliStatus, ConfigFieldDescriptor, ConfigNamespaceDescriptor, HealthPrecheckItem } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN');
/** 前台 omni 服务商的中文显示名。 */
const OMNI = 'MiniCPM-o（Omni / MiniCPM-o 5.5）';

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> & { label?: string; tier?: ConfigFieldDescriptor['uiHint']['tier'] } = {}): ConfigFieldDescriptor {
  const { label, tier, ...rest } = extra;
  return {
    key,
    kind: typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : Array.isArray(value) ? 'json' : 'string',
    defaultValue: Array.isArray(value) ? [] : value,
    value,
    uiHint: { label: label ?? key, tier: tier ?? 'common' },
    ...rest,
  };
}

const VOICE_A: SavedVoiceEndpoint = { id: 've_a', label: 'V3 本机', backendWsUrl: 'wss://h:1/v1/realtime', dialect: 'semantic-v5', checkpointProfileId: 'cp_demo3', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 };
const VOICE_B: SavedVoiceEndpoint = { id: 've_b', label: '850187 测试', backendWsUrl: 'ws://10.0.0.2:8080', backendToken: 'tok-0123456789', note: '临时', createdAt: 1_700_000_100_000, updatedAt: 1_700_000_200_000 };
const VOICE_LIVE: SavedVoiceEndpoint = { id: 've_live', label: 'GPT-Live', provider: 'gpt-live', backendWsUrl: 'wss://api.openai.com/v1/live/sessions', backendToken: 'sk-live0123456789', createdAt: 3, updatedAt: 3 };
const LIVE_URL = 'wss://gw.example.com/v1/live/sessions';
const VOICE_ORG_LIVE: SavedVoiceEndpoint = { id: 've_org', label: '组织网关', provider: 'gpt-live', backendWsUrl: LIVE_URL, dialect: 'gpt-live', model: 'gpt-live-1', voice: 'cedar', createdAt: 4, updatedAt: 4 };
const BRAIN_A: SavedBrainModel = { id: 'bm_a', label: 'DeepSeek', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-0123456789abc', createdAt: 1, updatedAt: 1 };
const BRAIN_B: SavedBrainModel = { id: 'bm_b', label: 'LLM Center', provider: 'custom', endpoint: 'https://llm.ea.example/v1', model: 'glm-5.2', createdAt: 2, updatedAt: 2 };

function voiceDescriptor(opts: { url?: string; list?: unknown; withList?: boolean; source?: ConfigFieldDescriptor['source']; dialect?: string; extra?: ConfigFieldDescriptor[] } = {}): ConfigNamespaceDescriptor {
  const { url = 'wss://h:1/v1/realtime', list = [VOICE_A, VOICE_B], withList = true, source, dialect = 'semantic-v5', extra = [] } = opts;
  return {
    namespace: 'o5-adapter',
    label: 'Voice model',
    checkable: true,
    version: 3,
    fields: [
      field('backendWsUrl', url),
      { ...field('backendToken', { set: false, masked: '' }), kind: 'secret' },
      field('dialect', dialect, { kind: 'enum', enumOptions: ['semantic-v5', 'gpt-live', 'moss-live', 'gemini-live', 'qwen-omni-realtime'] }),
      field('checkpointProfileId', 'cp_demo3', { tier: 'advanced' }),
      ...extra,
      ...(withList ? [field('savedEndpoints', list, { tier: 'advanced', ...(source !== undefined ? { source, sourceFile: '/Users/me/.cpm-harness/config.json' } : {}) })] : []),
    ],
  };
}

/** 运行协议是 gpt-live 的前台配置面（组织网关 · gpt-live-1 · cedar）。 */
function liveDescriptor(opts: { list?: unknown; withList?: boolean } = {}): ConfigNamespaceDescriptor {
  return voiceDescriptor({
    url: LIVE_URL,
    dialect: 'gpt-live',
    list: opts.list ?? [VOICE_A, VOICE_ORG_LIVE],
    ...(opts.withList !== undefined ? { withList: opts.withList } : {}),
    extra: [field('liveModel', 'gpt-live-1', { tier: 'advanced' }), field('liveVoice', 'cedar', { tier: 'advanced' })],
  });
}

function brainDescriptor(opts: { endpoint?: string; model?: string; list?: unknown; withList?: boolean; source?: ConfigFieldDescriptor['source'] } = {}): ConfigNamespaceDescriptor {
  const { endpoint = 'https://api.deepseek.com/v1', model = 'deepseek-chat', list = [BRAIN_A, BRAIN_B], withList = true, source } = opts;
  return {
    namespace: 'brain',
    label: 'Task model',
    checkable: true,
    version: 5,
    fields: [
      field('endpoint', endpoint, { defaultValue: 'http://localhost:8000/v1', source: 'db' }),
      field('model', model),
      { ...field('apiKey', { set: true, masked: 'sk-***abc' }), kind: 'secret' },
      field('maxRounds', 100, { tier: 'advanced' }),
      ...(withList ? [field('savedModels', list, { tier: 'advanced', ...(source !== undefined ? { source, sourceFile: '/Users/me/.cpm-harness/config.json' } : {}) })] : []),
    ],
  };
}

const item = (key: string, status: HealthPrecheckItem['status'], extra: Partial<HealthPrecheckItem> = {}): HealthPrecheckItem => ({ key, label: key, status, detail: `${key} detail`, ...extra });
const PRECHECK = [item('o5-adapter', 'ok'), item('brain', 'ok'), item('asr', 'ok', { off: true }), item('embedding', 'fail'), item('executor', 'ok')];

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
for (const namespace of ['asr', 'search', 'brain-router']) {
  client.setQueryData(['config', namespace], { namespace, label: namespace, version: 1, fields: [field('x', 'y')] } satisfies ConfigNamespaceDescriptor);
}

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const noop = (): void => undefined;
const handlers = { onAdd: noop, onEdit: noop, onUse: noop, onCheck: noop, onDelete: noop, onEditRuntime: noop };
const count = (html: string, needle: string): number => html.split(needle).length - 1;
/** 模型卡里某一条目行的 HTML 片段（行根 <div class="cpm-model-entry…"> 起到下一行开头）。 */
function entryOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-model-entry', at);
  const rest = html.slice(at);
  const next = rest.search(/<div class="cpm-model-entry[ "]|<button[^>]*cpm-model-more|<\/section>/);
  return next === -1 ? html.slice(start) : html.slice(start, at + next);
}
/** 某一行的 HTML 片段（data-key 起到下一个 cpm-row 开头）。 */
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const next = html.slice(at).search(/class="cpm-row[" ]/);
  return next === -1 ? html.slice(start) : html.slice(start, at + next);
}

function models(voice = voiceDescriptor(), brain = brainDescriptor()): { voice: SavedListModel; brain: SavedListModel } {
  return {
    voice: savedListModelOf({ role: 'voice', descriptor: voice, precheck: PRECHECK, link: { state: 'ready' } }, zh),
    brain: savedListModelOf({ role: 'brain', descriptor: brain, precheck: PRECHECK }, zh),
  };
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('savedListModelOf / entrySummary / entryHelpMeta', () => {
  it('使用中条目按运行键比对；状态灯走体检 / 链路；运行键摘要；三种列表态', () => {
    const { voice, brain } = models();
    expect(voice).toMatchObject({ role: 'voice', state: 'editable', activeId: 've_a', runtimeConfigured: true });
    expect(voice.activeState).toMatchObject({ tone: 'ok', source: 'precheck' });
    expect(zh.settings.modelsPanel.voice.providers.omni).toBe(OMNI);
    expect(voice.runtimeSummary).toBe(`${OMNI} · wss://h:1/v1/realtime · semantic-v5`);
    expect(brain).toMatchObject({ activeId: 'bm_a', runtimeSummary: 'deepseek-chat · api.deepseek.com' });
    const connected = savedListModelOf({ role: 'voice', descriptor: voiceDescriptor(), precheck: PRECHECK, link: { state: 'connected' } }, zh);
    expect(connected.activeState).toMatchObject({ tone: 'ok', text: '已连接', source: 'link' });
    const locked = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ source: 'file' }) }, zh);
    expect(locked.state).toBe('locked');
    expect(locked.fileHint).toContain('/Users/me/.cpm-harness/config.json');
    const unsupported = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ withList: false, endpoint: '', model: '' }) }, zh);
    expect(unsupported).toMatchObject({ state: 'unsupported', entries: [], runtimeConfigured: false, runtimeSummary: '' });
    expect(unsupported).not.toHaveProperty('activeId');
    expect(unsupported.activeState.tone).toBe('checking');
  });
  it('摘要与解释面板条目：前台「服务商 · 地址」、后台「模型 · host」；凭据已保存 / 未保存；使用中带状态', () => {
    expect(entrySummary(VOICE_B, zh)).toBe(`${OMNI} · ws://10.0.0.2:8080`);
    // GPT-Live 路径恒为 /v1/live/sessions：摘要只给 host
    expect(entrySummary(VOICE_LIVE, zh)).toBe('OpenAI GPT-Live · api.openai.com');
    expect(entrySummary(VOICE_ORG_LIVE, zh)).toBe('OpenAI GPT-Live · gw.example.com');
    const VOICE_GEMINI: SavedVoiceEndpoint = { id: 've_g', label: 'Gemini', provider: 'gemini-live', backendWsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', createdAt: 5, updatedAt: 5 };
    expect(entrySummary(VOICE_GEMINI, zh)).toBe('Gemini Live · generativelanguage.googleapis.com');
    const geminiMeta = entryHelpMeta({ ...VOICE_GEMINI, createdAt: 0, updatedAt: 0 }, zh);
    expect(geminiMeta.map((entry) => `${entry.label}=${entry.value}`)).toEqual([
      '服务商=Gemini Live',
      '端点=wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
      '模型名=models/gemini-4-live',
      '音色=Zephyr',
      '凭据=未保存（使用时沿用运行键现值）',
    ]);
    expect(entrySummary(BRAIN_B, zh)).toBe('glm-5.2 · llm.ea.example');
    const voiceMeta = entryHelpMeta(VOICE_A, zh, { tone: 'ok', text: '已就绪', detail: 'fine', source: 'precheck' });
    // 协议只对能选协议的服务商列出：omni 的词表只剩 semantic-v5（固定），所以 O5 条目也不再列「协议」
    expect(voiceMeta.map((entry) => entry.label)).toEqual(['服务商', '端点', '配方', '凭据', '创建', '状态']);
    expect(voiceMeta[0]?.value).toBe(OMNI);
    // 一项配方都没存：摘要末尾说明「配方未记录（使用时沿用当前值）」
    expect(voiceMeta.find((entry) => entry.label === '配方')?.value).toBe('Profile 固定为 cp_demo3 · 配方未记录（使用时沿用当前值）');
    // 没钉 profile 的端点：解释面板说「跟随部署」
    expect(entryHelpMeta({ ...VOICE_A, checkpointProfileId: undefined }, zh).find((entry) => entry.label === '配方')?.value).toBe('Profile 跟随部署 · 配方未记录（使用时沿用当前值）');
    expect(voiceMeta.find((entry) => entry.label === '凭据')?.value).toBe('未保存（使用时沿用运行键现值）');
    expect(voiceMeta.find((entry) => entry.label === '状态')?.value).toBe('已就绪 · fine');
    const brainMeta = entryHelpMeta({ ...BRAIN_A, createdAt: 0, updatedAt: 0 }, zh);
    expect(brainMeta.map((entry) => `${entry.label}=${entry.value}`)).toEqual(['服务商=DeepSeek', '端点=https://api.deepseek.com/v1', '模型名=deepseek-chat', '凭据=已保存']);
    const withNote = entryHelpMeta(VOICE_B, zh);
    expect(withNote.map((entry) => entry.label)).toEqual(['服务商', '端点', '配方', '凭据', '备注', '创建', '更新']);
    expect(withNote.find((entry) => entry.label === '配方')?.value).toBe('Profile 跟随部署 · 配方未记录（使用时沿用当前值）');
    // GPT-Live 不支持配方、协议固定：解释面板没有配方 / 协议条目，有模型名 / 音色（没填按默认）
    const liveMeta = entryHelpMeta({ ...VOICE_LIVE, createdAt: 0, updatedAt: 0 }, zh);
    expect(liveMeta.map((entry) => `${entry.label}=${entry.value}`)).toEqual(['服务商=OpenAI GPT-Live', '端点=wss://api.openai.com/v1/live/sessions', '模型名=gpt-live-1', '音色=marin', '凭据=已保存']);
    const orgMeta = entryHelpMeta({ ...VOICE_ORG_LIVE, createdAt: 0, updatedAt: 0 }, zh);
    expect(orgMeta.map((entry) => `${entry.label}=${entry.value}`)).toEqual(['服务商=OpenAI GPT-Live', `端点=${LIVE_URL}`, '模型名=gpt-live-1', '音色=cedar', '凭据=未保存（使用时沿用运行键现值）']);
  });
  it('agentsSummary：可用 / 未启用分组列名，只剩未安装时才列未安装；没数据 undefined', () => {
    const t = zh.settings.modelsPanel.more.agents;
    const agent = (label: string, found: boolean, enabled: boolean): AgentCliStatus => ({ name: label.toLowerCase(), label, found, enabled }) as AgentCliStatus;
    expect(agentsSummary(undefined, t)).toBeUndefined();
    expect(agentsSummary([], t)).toBeUndefined();
    expect(agentsSummary([agent('Claude Code', true, true), agent('Codex', true, true), agent('Gemini', true, false), agent('Grok', false, true)], t)).toBe('Claude Code · Codex 可用 · Gemini 未启用');
    expect(agentsSummary([agent('Grok', false, true), agent('Dsh', false, false)], t)).toBe('Grok · Dsh 未安装');
  });
});

describe('ModelListPaneView 静态渲染', () => {
  const { voice, brain } = models();
  const html = render(<ModelListPaneView voice={voice} brain={brain} {...handlers} />);
  it('两张卡各有标题 + 一句说明 + 「添加模型」；条目行：服务商标记 → 名称 / 服务商短名 → 右侧按钮，说明不在行里', () => {
    expect(html).toContain('data-role="voice"');
    expect(html).toContain('data-role="brain"');
    expect(html).toContain(zh.settings.modelsPanel.voice.title);
    expect(html).toContain(zh.settings.modelsPanel.brain.title);
    expect(html).toContain(zh.settings.modelsPanel.voice.description);
    expect(html).toContain(zh.settings.modelsPanel.brain.description);
    expect(count(html, 'cpm-model-add')).toBe(2);
    const row = entryOf(html, 've_b');
    expect(row.indexOf('cpm-model-mark')).toBeLessThan(row.indexOf('cpm-model-entry-name'));
    expect(row.indexOf('cpm-model-entry-name')).toBeLessThan(row.indexOf('cpm-model-entry-actions'));
    expect(row).toContain('850187 测试');
    // 服务商短名在第一行，第二行放地址 + 「使用」时会写的协议（O5 固定 semantic-v5，条目没存也带）
    expect(row).toContain('>MiniCPM-o<');
    expect(row).toContain('>ws://10.0.0.2:8080 · semantic-v5<');
    expect(row).toContain('role="button"');
    expect(html).not.toContain(zh.settings.modelsPanel.list.helpInactive);
    expect(html).not.toContain(zh.settings.modelsPanel.list.helpActive);
  });
  it('「使用中」每卡只一条、置顶、带体检状态；非使用中才有「使用」；每条都有编辑 / 测试连通性 / 删除，顺序固定', () => {
    expect(count(html, 'cpm-model-entry-inuse')).toBe(2);
    expect(count(html, 'cpm-model-use"')).toBe(2);
    expect(count(html, 'cpm-model-edit"')).toBe(4);
    expect(count(html, 'cpm-model-check"')).toBe(4);
    expect(count(html, 'cpm-model-delete"')).toBe(4);
    const active = entryOf(html, 've_a');
    expect(active).toContain('cpm-model-entry-active');
    expect(active).toContain('aria-current="true"');
    expect(active).toContain('data-status="ok"');
    expect(active).toContain(zh.settings.modelsPanel.list.inUse);
    expect(active).not.toContain('cpm-model-use"');
    expect(active).not.toContain('role="button"');
    // 状态正常时徽标后不跟状态词
    expect(active).not.toContain('cpm-model-entry-state');
    const idle = entryOf(html, 'bm_b');
    expect(idle).toContain('data-status="neutral"');
    expect(idle).toContain('cpm-model-use"');
    expect(idle).toContain('glm-5.2 · llm.ea.example');
    expect(idle.indexOf('cpm-model-edit')).toBeLessThan(idle.indexOf('cpm-model-check'));
    expect(idle.indexOf('cpm-model-check')).toBeLessThan(idle.indexOf('cpm-model-delete'));
    // 使用中的置顶（列表里 ve_a 本来就在前；brain 列表 bm_a 在前）
    const voiceSection = html.slice(html.indexOf('data-role="voice"'));
    expect(voiceSection.indexOf('data-key="ve_a"')).toBeLessThan(voiceSection.indexOf('data-key="ve_b"'));
  });
  it('配置文件锁：锁提示、无添加 / 使用 / 编辑 / 删除，只留测试连通性；整行不可点', () => {
    const locked = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ source: 'file' }), precheck: PRECHECK }, zh);
    const out = render(<SavedModelListView model={locked} title="t" {...handlers} />);
    expect(out).toContain('data-state="locked"');
    expect(out).toContain('data-note="locked"');
    expect(out).toContain(zh.settings.modelsPanel.list.fileLocked);
    expect(out).not.toContain('cpm-model-add');
    expect(out).not.toContain('cpm-model-use"');
    expect(out).not.toContain('cpm-model-edit"');
    expect(out).not.toContain('cpm-model-delete"');
    expect(count(out, 'cpm-model-check"')).toBe(2);
    expect(out).not.toContain('role="button"');
    expect(count(out, 'cpm-model-entry-inuse')).toBe(1);
  });
  it('旧核心没有列表键：降级文案 + 一条虚拟「当前配置」行（只读、只有编辑）；运行键没配时显示未配置', () => {
    const unsupported = savedListModelOf({ role: 'voice', descriptor: voiceDescriptor({ withList: false }), precheck: PRECHECK, link: { state: 'ready' } }, zh);
    const out = render(<SavedModelListView model={unsupported} title="t" {...handlers} />);
    expect(out).toContain('data-state="unsupported"');
    expect(out).toContain(zh.settings.modelsPanel.list.unsupported);
    expect(out).toContain('data-key="runtime"');
    expect(out).toContain(zh.settings.modelsPanel.list.currentConfig);
    expect(out).toContain(`${OMNI} · wss://h:1/v1/realtime · semantic-v5`);
    expect(entryOf(out, 'runtime')).toContain('data-status="ok"');
    expect(count(out, 'cpm-model-edit"')).toBe(1);
    expect(out).not.toContain('cpm-model-add');
    expect(out).not.toContain('cpm-model-use"');
    expect(out).not.toContain('cpm-model-delete"');
    const blank = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ withList: false, endpoint: 'http://localhost:8000/v1', model: '' }) }, zh);
    const empty = render(<SavedModelListView model={blank} title="t" {...handlers} />);
    expect(empty).toContain(zh.settings.modelsPanel.list.notConfigured);
  });
  it('GPT-Live 条目：服务商短名「OpenAI GPT-Live」、第二行「host · 模型名 · 音色」，非使用中时有「使用」和「编辑」', () => {
    const live = savedListModelOf({ role: 'voice', descriptor: voiceDescriptor({ list: [VOICE_A, VOICE_LIVE] }), precheck: PRECHECK, link: { state: 'ready' } }, zh);
    const out = render(<SavedModelListView model={live} title="t" {...handlers} />);
    const row = entryOf(out, 've_live');
    expect(row).toContain('>OpenAI GPT-Live<');
    expect(row).toContain('api.openai.com · gpt-live-1 · marin');
    expect(row).toContain('data-provider="gpt-live"');
    expect(row).toContain('cpm-model-edit"');
    expect(row).toContain('cpm-model-use"');
    expect(count(out, 'cpm-model-use"')).toBe(1);
  });
  it('运行协议 gpt-live：GPT-Live 条目「使用中」、MiniCPM-o 5.5 条目可「使用」；虚拟行记 GPT-Live', () => {
    const live = savedListModelOf({ role: 'voice', descriptor: liveDescriptor(), precheck: PRECHECK, link: { state: 'ready' } }, zh);
    expect(live).toMatchObject({ activeId: 've_org', dialect: 'gpt-live' });
    const out = render(<ModelListPaneView voice={live} brain={brain} {...handlers} />);
    expect(entryOf(out, 've_org')).toContain('cpm-model-entry-inuse');
    expect(entryOf(out, 've_a')).toContain('cpm-model-use"');
    const legacy = savedListModelOf({ role: 'voice', descriptor: liveDescriptor({ withList: false }), precheck: PRECHECK, link: { state: 'ready' } }, zh);
    expect(legacy.runtimeSummary).toBe(`OpenAI GPT-Live · ${LIVE_URL} · gpt-live`);
  });
  it('空列表（可编辑）：空态标题 + 按分区的引导 + 「添加模型」（只在空态里一个，标题行不重复；不用主按钮）', () => {
    const emptyModel = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ list: [] }), precheck: PRECHECK }, zh);
    const out = render(<SavedModelListView model={emptyModel} title="t" {...handlers} />);
    expect(out).toContain('data-note="empty"');
    expect(out).toContain(zh.settings.modelsPanel.list.empty);
    expect(out).toContain(zh.settings.modelsPanel.list.emptyHint.brain);
    expect(count(out, 'cpm-model-add')).toBe(1);
    expect(out.indexOf('cpm-model-add')).toBeGreaterThan(out.indexOf('data-note="empty"'));
    expect(out).not.toContain('ant-btn-primary');
    expect(out).not.toContain('data-key="bm_');
  });
  it('某一面加载失败（props 缺省）时只渲染另一分区', () => {
    const out = render(<ModelListPaneView brain={brain} {...handlers} />);
    expect(out).not.toContain('data-role="voice"');
    expect(out).toContain('data-role="brain"');
  });
});

describe('分区标题行「高级设置（N）›」（10-10：0.2.13 弹窗后会话预热 / 轮数超时 / 音色等只剩深链能到）', () => {
  /** 某分区（data-role）的 HTML 片段。 */
  const sectionOf = (html: string, role: string): string => {
    const at = html.indexOf(`data-role="${role}"`);
    expect(at, role).toBeGreaterThan(-1);
    return html.slice(at, html.indexOf('</section>', at));
  };
  const linkOf = (section: string): string | undefined => /<button[^>]*cpm-cfg-advanced-link[^>]*>/.exec(section)?.[0];
  // 整面二级弹窗的计数：扣掉条目自己管的键（列表 + 「使用」写的运行键 + 协议 + 参考音频语言）与归能力页的工具开关（showCardEnabled）
  const voice = voiceDescriptor();
  client.setQueryData(['config', 'o5-adapter'], { ...voice, fields: [...voice.fields, field('showCardEnabled', true), field('voice', 'default_zh'), field('refAudioLang', 'zh', { tier: 'advanced' })] });
  client.setQueryData(['config', 'brain'], brainDescriptor());

  it('两个分区都有整面入口（tier=all），N 只数条目管不到的字段', () => {
    const { voice: voiceModel, brain: brainModel } = models();
    const html = render(<ModelListPaneView voice={voiceModel} brain={brainModel} {...handlers} />);
    const voiceLink = linkOf(sectionOf(html, 'voice'));
    expect(voiceLink).toContain('data-namespace="o5-adapter"');
    expect(voiceLink).toContain('data-tier="all"');
    // checkpointProfileId；backendWsUrl / backendToken / dialect / refAudioLang / savedEndpoints / showCardEnabled 不算
    //（refAudioLang 归条目编辑器的「参考音频语言」行管，和协议同一档），voice 归「音色」分组（fieldHomes，10-18）也不算
    expect(voiceLink).toContain('data-count="1"');
    const brainLink = linkOf(sectionOf(html, 'brain'));
    expect(brainLink).toContain('data-namespace="brain"');
    expect(brainLink).toContain('data-tier="all"');
    // 只剩 maxRounds；endpoint / model / apiKey / savedModels 走条目
    expect(brainLink).toContain('data-count="1"');
    expect(sectionOf(html, 'brain')).toContain(zh.settings.compact.advanced(1));
    // 入口在标题行里、「新增」之前
    const head = sectionOf(html, 'brain');
    expect(head.indexOf('cpm-cfg-advanced-link')).toBeLessThan(head.indexOf('cpm-model-add'));
  });

  it('前台 N 跟着运行协议变：gpt-live 扣 MiniCPM-o 5.5 专用键（profile / Token2Wav 音色），MiniCPM-o 5.5 扣 liveModel / liveVoice', () => {
    const extra = [field('showCardEnabled', true), field('voice', 'default_zh'), field('refAudioLang', 'zh', { tier: 'advanced' }), field('tlsInsecureSkipVerify', false, { tier: 'advanced' }), field('liveModel', 'gpt-live-1', { tier: 'advanced' }), field('liveVoice', 'cedar', { tier: 'advanced' })];
    const o5 = voiceDescriptor({ extra });
    const live = voiceDescriptor({ url: LIVE_URL, dialect: 'gpt-live', list: [VOICE_A, VOICE_ORG_LIVE], extra });
    const previous = client.getQueryData(['config', 'o5-adapter']);
    try {
      client.setQueryData(['config', 'o5-adapter'], o5);
      const o5Model = savedListModelOf({ role: 'voice', descriptor: o5, precheck: PRECHECK }, zh);
      expect(o5Model.advancedExclude).toContain('liveModel');
      // checkpointProfileId / tlsInsecureSkipVerify（voice 归「音色」分组、refAudioLang 归条目，都不在这里）
      expect(linkOf(render(<SavedModelListView model={o5Model} title="t" {...handlers} />))).toContain('data-count="2"');
      client.setQueryData(['config', 'o5-adapter'], live);
      const liveModel = savedListModelOf({ role: 'voice', descriptor: live, precheck: PRECHECK }, zh);
      expect(liveModel.advancedExclude).toContain('checkpointProfileId');
      // liveModel / liveVoice / tlsInsecureSkipVerify
      expect(linkOf(render(<SavedModelListView model={liveModel} title="t" {...handlers} />))).toContain('data-count="3"');
    } finally {
      client.setQueryData(['config', 'o5-adapter'], previous);
    }
  });

  it('配置文件锁住列表时照样有入口（字段各自按来源只读）；旧核心没有列表键时不出（虚拟行的「编辑」已开整面）', () => {
    const locked = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ source: 'file' }), precheck: PRECHECK }, zh);
    expect(locked.state).toBe('locked');
    expect(linkOf(render(<SavedModelListView model={locked} title="t" {...handlers} />))).toBeDefined();
    const legacy = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ withList: false }), precheck: PRECHECK }, zh);
    expect(legacy.state).toBe('unsupported');
    expect(linkOf(render(<SavedModelListView model={legacy} title="t" {...handlers} />))).toBeUndefined();
  });
});

describe('更多模型能力四行', () => {
  const rows = moreModelRows({ precheck: PRECHECK, asr: undefined, router: { model: '', baseUrl: '' }, embeddingProvider: 'local' }, zh);
  const html = render(<MoreModelRowsView rows={rows} metas={{ agents: 'Claude Code 可用' }} extras={{ asr: <span data-testid="asr-quick" /> }} />);
  it('四行：状态点 + 名称 + 状态词；三行「配置 ›」开二级弹窗（tier=all），子智能体行去能力页；行内动作在控件区；说明不在行里', () => {
    expect(rows.map((row) => row.key)).toEqual(['asr', 'embedding', 'router', 'agents']);
    expect(html).toContain('data-role="more"');
    expect(html).toContain(zh.settings.modelsPanel.more.title(4));
    for (const key of ['asr', 'embedding', 'router', 'agents']) expect(html).toContain(`data-key="${key}"`);
    expect(rowOf(html, 'asr')).toContain('data-status="off"');
    expect(rowOf(html, 'asr')).toContain('data-testid="asr-quick"');
    expect(rowOf(html, 'asr')).toContain('data-namespace="asr"');
    expect(rowOf(html, 'embedding')).toContain('data-status="fail"');
    expect(rowOf(html, 'embedding')).toContain('data-namespace="search"');
    expect(rowOf(html, 'router')).toContain('data-namespace="brain-router"');
    expect(rowOf(html, 'router')).toContain(zh.settings.modelsPanel.more.router.follow);
    expect(count(html, 'data-tier="all"')).toBe(3);
    const agents = rowOf(html, 'agents');
    expect(agents).toContain('href="/capabilities?tab=agents"');
    expect(agents).toContain('Claude Code 可用');
    expect(agents).toContain(zh.settings.modelsPanel.more.manage);
    expect(html).not.toContain(zh.settings.modelsPanel.more.asr.why);
    expect(html).not.toContain(zh.settings.modelsPanel.more.embedding.local.why);
    expect(html).not.toContain(zh.settings.modelsPanel.more.embedding.local.degraded);
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：列表 + 更多模型能力各渲染一次，无 undefined；非中文语言不串中文`, () => {
      const m = getMessages(locale);
      const voice = savedListModelOf({ role: 'voice', descriptor: voiceDescriptor(), precheck: PRECHECK, link: { state: 'ready' } }, m);
      const brain = savedListModelOf({ role: 'brain', descriptor: brainDescriptor({ list: [BRAIN_A, { ...BRAIN_B, label: 'Center' }] }), precheck: PRECHECK }, m);
      const rows = moreModelRows({ precheck: PRECHECK, asr: undefined, router: { model: '', baseUrl: '' }, embeddingProvider: 'local' }, m);
      const html = render(<ModelListPaneView voice={voice} brain={{ ...brain, entries: brain.entries.map((entry) => ({ ...entry, label: entry.label.replace(/[^\x20-\x7e]/g, 'x') })) }} more={<MoreModelRowsView rows={rows} />} {...handlers} />, locale);
      expect(html.replace(/undefined_list/g, '')).not.toContain('undefined');
      expect(html).toContain(m.settings.modelsPanel.list.inUse);
      expect(html).toContain(m.settings.modelsPanel.list.add);
      expect(html).toContain(m.settings.modelsPanel.more.title(4));
      if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') {
        // 条目名是用户数据（测试里的 V3 本机 / 850187 测试 是中文），只看文案：去掉条目名再查
        const stripped = html.replace(/V3 本机|850187 测试|临时/g, '');
        expect(CJK.test(stripped), locale).toBe(false);
      }
    });
  }
});
