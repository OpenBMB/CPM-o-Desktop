/**
 * 设置 › 模型与端点（components/settings/models/*）：
 * - 状态灯纯函数 deriveCardState：体检四态 / 测试连接 10s 覆盖与过期 / 会话链路覆盖；toneToStatus 映射到行状态点；
 * - 「更多模型能力」行模型 moreModelRows：ASR 状态词、Embedding 说明按 embeddingProvider 分 local / remote 口径与降级后缀、判定模型跟随 / 单独指定、子智能体行指向能力页；
 * - 就地二级编辑器 ModelEntryEditorView 的静态渲染：后台 / 前台字段行顺序、每行名称在前控件在后、说明不在行里、
 *   前台「服务商」下拉（与后台同构；没有「类型」行；两个服务商都可选，选中 GPT-Live 时参考音频语言 / 配方行隐藏、多出模型名 / 音色两行
 *   （AutoComplete，预设 gpt-live-1 / marin 等十个音色）、服务商行尾一句「按分钟计费 · 不支持视频」、「保存并使用」可用）、协议徽标按模型名、Ollama 免鉴权提示、已保存密钥的脱敏占位 + 清除、校验错误态（行 meta 红字 + 保存禁用）、
 *   新增 / 编辑的标题与删除按钮、测试连接结果行；editorTitle / withTypedSecret 纯函数；六语各渲染一次、非中文语言不串中文。
 * 本仓库前端测试不带 DOM 环境：静态渲染（renderToStaticMarkup）+ MemoryRouter + QueryClientProvider，zustand 用 seedStore 播种初始状态。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { ModelEntryEditorView, editorTitle, voiceProviderOptions, withTypedSecret, type ModelEntryEditorViewProps } from '../src/components/settings/models/ModelEntryEditor';
import { moreModelRows } from '../src/components/settings/models/MoreModelsSection';
import { CHECK_OVERRIDE_MS, deriveCardState, precheckTone, toneToStatus } from '../src/components/settings/models/modelStatus';
import { blankEntry, validateEntry, type SavedBrainModel, type SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { AsrStatus, HealthPrecheckItem } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN').settings.modelsPanel;
/** React 静态渲染会转义文本里的 & " ' < >：文案含这些字符时按转义后比对。 */
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const item = (key: string, status: HealthPrecheckItem['status'], extra: Partial<HealthPrecheckItem> = {}): HealthPrecheckItem => ({ key, label: key, status, detail: `${key} detail`, ...extra });

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const noop = (): void => undefined;
const BRAIN: SavedBrainModel = { id: 'bm_a', label: 'DeepSeek', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', createdAt: 1, updatedAt: 1 };
const VOICE: SavedVoiceEndpoint = { id: 've_a', label: 'F9T3', backendWsUrl: 'wss://h:1/v1/realtime', dialect: 'semantic-v5', checkpointProfileId: 'cp1', createdAt: 1, updatedAt: 1 };

function editorProps(overrides: Partial<ModelEntryEditorViewProps> = {}): ModelEntryEditorViewProps {
  return {
    role: 'brain',
    mode: 'new',
    title: zh.editor.newBrain,
    draft: BRAIN,
    errors: {},
    secretTyped: '',
    canSave: true,
    saving: false,
    checking: false,
    onPatch: noop,
    onProviderChange: noop,
    onVoiceProviderChange: noop,
    onSecretChange: noop,
    onClearSecret: noop,
    onBlur: noop,
    onBack: noop,
    onCheck: noop,
    onSave: noop,
    onSaveAndUse: noop,
    ...overrides,
  };
}

/** 字段行顺序（data-key 出现顺序）。 */
const keysOf = (html: string): string[] => [...html.matchAll(/class="cpm-row[^"]*" data-key="([^"]+)"/g)].map((match) => match[1]!);
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const next = html.slice(at).search(/class="cpm-row[" ]/);
  return next === -1 ? html.slice(start) : html.slice(start, at + next);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('deriveCardState / toneToStatus', () => {
  const t = zh.status;
  it('体检四态：fail 缺配置 / warn 待处理（带处置深链）/ ok 已就绪 / off 未开启；体检没到 → 检查中', () => {
    expect(deriveCardState({ precheck: item('brain', 'fail') }, t)).toMatchObject({ tone: 'fail', text: '缺配置', detail: 'brain detail', source: 'precheck' });
    const warn = deriveCardState({ precheck: item('o5-adapter', 'warn', { action: { label: '去补解码策略', href: '/settings?ns=o5-adapter&field=decodingPolicy' } }) }, t);
    expect(warn).toMatchObject({ tone: 'warn', text: '待处理', href: '/settings?ns=o5-adapter&field=decodingPolicy', actionLabel: '去补解码策略' });
    expect(deriveCardState({ precheck: item('brain', 'ok') }, t)).toMatchObject({ tone: 'ok', text: '已就绪' });
    expect(deriveCardState({ precheck: item('asr', 'ok', { off: true }) }, t)).toMatchObject({ tone: 'off', text: '未开启' });
    expect(deriveCardState({}, t)).toMatchObject({ tone: 'checking', text: '检查中', source: 'none' });
    expect(precheckTone({ status: 'fail', off: true })).toBe('off');
  });
  it('测试连接结果 10s 内覆盖体检：通 → 连通 · Nms；不通 → 连接失败 + detail；过期后回到体检口径', () => {
    const at = 1_000_000;
    const ok = { result: { ok: true, latencyMs: 120, detail: 'qwen3-32b @ http://x', checkedAt: at }, at };
    expect(deriveCardState({ precheck: item('brain', 'fail'), check: ok, now: at + 5_000 }, t)).toMatchObject({ tone: 'ok', text: '连通 · 120ms', source: 'check' });
    const bad = { result: { ok: false, latencyMs: 0, detail: '401 Unauthorized', checkedAt: at }, at };
    expect(deriveCardState({ precheck: item('brain', 'ok'), check: bad, now: at + 1 }, t)).toMatchObject({ tone: 'fail', text: '连接失败', detail: '401 Unauthorized', source: 'check' });
    expect(deriveCardState({ precheck: item('brain', 'ok'), check: bad, now: at + CHECK_OVERRIDE_MS }, t)).toMatchObject({ tone: 'ok', text: '已就绪', source: 'precheck' });
  });
  it('前台的会话链路：已连接 / 连接中 / 连不上（带原因）覆盖体检；ready / unconfigured 不覆盖；测试连接优先于链路', () => {
    expect(deriveCardState({ precheck: item('o5-adapter', 'ok'), link: { state: 'connected' } }, t)).toMatchObject({ tone: 'ok', text: '已连接', source: 'link' });
    expect(deriveCardState({ precheck: item('o5-adapter', 'ok'), link: { state: 'connecting' } }, t)).toMatchObject({ tone: 'checking', text: '连接中' });
    expect(deriveCardState({ precheck: item('o5-adapter', 'ok'), link: { state: 'failed', reason: 'ECONNREFUSED' } }, t)).toMatchObject({ tone: 'fail', text: '连不上', detail: 'ECONNREFUSED' });
    expect(deriveCardState({ precheck: item('o5-adapter', 'fail'), link: { state: 'unconfigured' } }, t)).toMatchObject({ tone: 'fail', text: '缺配置', source: 'precheck' });
    expect(deriveCardState({ precheck: item('o5-adapter', 'ok'), link: { state: 'ready' } }, t)).toMatchObject({ source: 'precheck' });
    const at = 50;
    expect(deriveCardState({ link: { state: 'connected' }, check: { result: { ok: false, latencyMs: 0, detail: 'x', checkedAt: at }, at }, now: at }, t).source).toBe('check');
  });
  it('toneToStatus：checking 归 neutral，其余原样', () => {
    expect(toneToStatus('checking')).toBe('neutral');
    for (const tone of ['ok', 'warn', 'fail', 'off'] as const) expect(toneToStatus(tone)).toBe(tone);
  });
});

describe('moreModelRows', () => {
  const m = getMessages('zh-CN');
  const asr = { enabled: false } as AsrStatus;
  it('四行：ASR 状态词走 asr 卡口径、Embedding（remote）缺 Key 带降级后缀、判定模型跟随 / 单独指定、子智能体行指向能力页；都没到 → 检查中', () => {
    const rows = moreModelRows({ precheck: [item('asr', 'ok', { off: true }), item('embedding', 'fail'), item('executor', 'ok')], asr, router: { model: '', baseUrl: '' }, embeddingProvider: 'remote' }, m);
    expect(rows.map((row) => row.key)).toEqual(['asr', 'embedding', 'router', 'agents']);
    expect(rows[0]).toMatchObject({ tone: 'off', status: '已关闭', namespace: 'asr', actionLabel: '配置' });
    expect(rows[0]).not.toHaveProperty('href');
    expect(rows[1]).toMatchObject({ tone: 'fail', status: '缺配置', namespace: 'search' });
    expect(rows[1]!.why).toContain('FTS-only');
    expect(rows[2]).toMatchObject({ tone: 'off', status: '跟随任务模型（默认）', namespace: 'brain-router' });
    expect(rows[3]).toMatchObject({ tone: 'ok', status: '已就绪', href: '/capabilities?tab=agents', actionLabel: '管理' });
    expect(rows[3]).not.toHaveProperty('namespace');
    const custom = moreModelRows({ precheck: [item('asr', 'ok'), item('embedding', 'ok'), item('executor', 'ok')], asr: undefined, router: { model: 'glm-5.2', baseUrl: '' }, embeddingProvider: 'remote' }, m);
    expect(custom[0]).toMatchObject({ tone: 'ok', status: '已就绪' });
    expect(custom[1]!.why).not.toContain('FTS-only');
    expect(custom[2]).toMatchObject({ tone: 'ok', status: '已单独指定：glm-5.2' });
    const pending = moreModelRows({ precheck: undefined, asr: undefined, router: undefined, embeddingProvider: undefined }, m);
    expect(pending.every((row) => row.tone === 'checking')).toBe(true);
  });
  it('Embedding 说明按 embeddingProvider 分口径：local（含空串 / 配置没到）本机计算不用 Key、未就绪带「模型未下载」后缀；只有 remote 说 Key、带 FTS-only 降级后缀', () => {
    const t = m.settings.modelsPanel.more.embedding;
    const whyOf = (tone: HealthPrecheckItem['status'] | undefined, embeddingProvider: string | undefined): string => {
      const row = moreModelRows({ precheck: tone === undefined ? undefined : [item('embedding', tone)], asr: undefined, router: undefined, embeddingProvider }, m).find((entry) => entry.key === 'embedding');
      return row!.why;
    };
    expect(whyOf('warn', 'local')).toBe('记忆按语义召回、会话记录可搜；本机计算，不用 Key · 模型未下载时只走关键词全文匹配');
    expect(whyOf('ok', 'local')).toBe('记忆按语义召回、会话记录可搜；本机计算，不用 Key');
    for (const provider of ['local', '', undefined]) {
      for (const tone of ['warn', 'fail'] as const) expect(whyOf(tone, provider), `${String(provider)} ${tone}`).toBe(`${t.local.why} · ${t.local.degraded}`);
      expect(whyOf('ok', provider), String(provider)).toBe(t.local.why);
      expect(whyOf(undefined, provider), String(provider)).toBe(t.local.why);
      expect(whyOf('warn', provider)).not.toContain('一把 Key');
      expect(whyOf('warn', provider)).not.toContain('FTS-only');
    }
    expect(whyOf('warn', 'remote')).toBe('记忆按语义召回、会话记录可搜；只需一把 Key · 未填 Key 时按 FTS-only 降级');
    expect(whyOf('fail', 'remote')).toBe(`${t.remote.why} · ${t.remote.degraded}`);
    expect(whyOf('ok', 'remote')).toBe(t.remote.why);
    expect(whyOf(undefined, 'remote')).toBe(t.remote.why);
  });
  it('六语：Embedding 两种口径都有文案、local 与 remote 不同，非中文语言不串中文', () => {
    for (const locale of LOCALES) {
      const t = getMessages(locale).settings.modelsPanel.more.embedding;
      for (const copy of [t.local, t.remote]) {
        for (const text of [copy.why, copy.degraded]) {
          expect(text.trim(), locale).not.toBe('');
          if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(text), `${locale}: ${text}`).toBe(false);
        }
      }
      expect(t.local.why, locale).not.toBe(t.remote.why);
      expect(t.local.degraded, locale).not.toBe(t.remote.degraded);
    }
  });
});

describe('editorTitle / withTypedSecret', () => {
  it('新增按角色取名；编辑用「编辑 · 名称」；密钥输入非空覆盖草稿里已保存的明文，为空沿用', () => {
    expect(editorTitle('voice', 'new', '', zh.editor)).toBe('新增前台语音模型');
    expect(editorTitle('brain', 'new', '', zh.editor)).toBe('新增后台任务模型');
    expect(editorTitle('brain', 'edit', 'DeepSeek', zh.editor)).toBe('编辑 · DeepSeek');
    expect(withTypedSecret(BRAIN, '')).toBe(BRAIN);
    expect(withTypedSecret(BRAIN, 'sk-new')).toMatchObject({ apiKey: 'sk-new' });
    expect(withTypedSecret({ ...VOICE, backendToken: 'old' }, 'new')).toMatchObject({ backendToken: 'new' });
    expect(withTypedSecret({ ...VOICE, backendToken: 'old' }, '')).toMatchObject({ backendToken: 'old' });
  });
});

describe('ModelEntryEditorView · 后台任务模型', () => {
  const html = render(<ModelEntryEditorView {...editorProps()} />);
  it('字段行顺序：名称 / 服务商 / 端点 / 模型名 / API Key / 协议 / 备注；每行名称在前、控件在后；说明不在行里；头部返回链接与标题', () => {
    expect(keysOf(html)).toEqual(['label', 'provider', 'endpoint', 'model', 'apiKey', 'protocol', 'note']);
    for (const key of keysOf(html)) {
      const row = rowOf(html, key);
      expect(row.indexOf('cpm-row-label'), key).toBeLessThan(row.indexOf('cpm-row-ctl'));
    }
    expect(html).toContain('data-role="brain"');
    expect(html).toContain('data-mode="new"');
    expect(html).toContain(zh.editor.back);
    expect(html).toContain(zh.editor.newBrain);
    expect(html).not.toContain(zh.editor.fields.endpointHelp);
    expect(rowOf(html, 'endpoint')).toContain('value="https://api.deepseek.com/v1"');
    expect(rowOf(html, 'model')).toContain('value="deepseek-chat"');
    expect(rowOf(html, 'apiKey')).toContain(`placeholder="${zh.editor.secretUnset}"`);
    expect(rowOf(html, 'apiKey')).not.toContain('cpm-model-clear-secret');
    expect(html).toContain('cpm-model-check');
    expect(html).toContain('cpm-model-save"');
    expect(html).toContain('cpm-model-save-use');
    expect(html).not.toContain('cpm-model-delete');
  });
  it('协议徽标按模型名：deepseek-chat → OpenAI 兼容；claude-* → Anthropic Messages；Ollama 预设给免鉴权提示', () => {
    expect(rowOf(html, 'protocol')).toContain('data-protocol="openai"');
    expect(rowOf(html, 'protocol')).toContain(zh.brain.protocol.openai);
    const claude = render(<ModelEntryEditorView {...editorProps({ draft: { ...BRAIN, provider: 'anthropic', endpoint: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' } })} />);
    expect(rowOf(claude, 'protocol')).toContain('data-protocol="anthropic"');
    expect(claude).toContain(zh.brain.protocol.anthropic);
    const ollama = render(<ModelEntryEditorView {...editorProps({ draft: { ...BRAIN, provider: 'ollama', endpoint: 'http://localhost:11434/v1', model: 'qwen3:8b' } })} />);
    expect(rowOf(ollama, 'apiKey')).toContain(zh.brain.noKeyHint);
  });
  it('已保存密钥：脱敏占位 + 行尾「清除」；编辑态标题「编辑 · 名称」+ 删除按钮；测试连接结果行', () => {
    const saved = render(<ModelEntryEditorView {...editorProps({ mode: 'edit', title: zh.editor.editTitle('DeepSeek'), draft: { ...BRAIN, apiKey: 'sk-0123456789abc' }, onDelete: noop, checkResult: { ok: true, latencyMs: 88, detail: 'deepseek-chat @ api', checkedAt: 1 } })} />);
    expect(rowOf(saved, 'apiKey')).toContain(zh.editor.secretSaved('sk-***abc'));
    expect(rowOf(saved, 'apiKey')).toContain('cpm-model-clear-secret');
    expect(saved).toContain('data-mode="edit"');
    expect(saved).toContain('编辑 · DeepSeek');
    expect(saved).toContain('cpm-model-delete');
    expect(saved).toContain('data-ok="1"');
    expect(saved).toContain('连通（88ms） · deepseek-chat @ api');
    const failed = render(<ModelEntryEditorView {...editorProps({ checkResult: { ok: false, latencyMs: 0, detail: '401', checkedAt: 1 } })} />);
    expect(failed).toContain('data-ok="0"');
    expect(failed).toContain('不通：401');
    const errored = render(<ModelEntryEditorView {...editorProps({ checkResult: { error: 'boom' } })} />);
    expect(errored).toContain('检测请求失败：boom');
  });
  it('校验错误态：行 meta 红字 + 保存 / 保存并使用 / 测试连接禁用', () => {
    const blank = blankEntry('brain', 'bm_n', 1);
    const errors = validateEntry('brain', blank);
    const out = render(<ModelEntryEditorView {...editorProps({ draft: blank, errors, canSave: false })} />);
    expect(rowOf(out, 'label')).toContain('role="alert"');
    expect(rowOf(out, 'label')).toContain(zh.editor.error.required);
    expect(rowOf(out, 'endpoint')).toContain(zh.editor.error.required);
    expect(rowOf(out, 'model')).toContain(zh.editor.error.required);
    expect(rowOf(out, 'apiKey')).not.toContain('role="alert"');
    const foot = out.slice(out.indexOf('cpm-model-editor-foot'));
    expect(foot).toMatch(/cpm-model-save"[^>]*disabled=""|disabled=""[^>]*cpm-model-save"/);
    expect((foot.match(/disabled=""/g) ?? []).length).toBe(3);
    // 没错时按钮都可点
    expect((html.slice(html.indexOf('cpm-model-editor-foot')).match(/disabled=""/g) ?? []).length).toBe(0);
  });
});

describe('ModelEntryEditorView · 前台语音模型', () => {
  const html = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: VOICE })} />);
  it('字段行顺序：名称 / 服务商 / WS 地址 / Token / 跳过 TLS 证书校验 / 参考音频语言 / 独立文本通道 / 配方 / 备注；没有「类型」行；名称在前控件在后；服务商下拉显示 MiniCPM-o；配方只读快照', () => {
    expect(keysOf(html)).toEqual(['label', 'provider', 'backendWsUrl', 'backendToken', 'tlsInsecureSkipVerify', 'refAudioLang', 'standaloneEnabled', 'recipe', 'note']);
    expect(html).not.toContain('data-key="type"');
    expect(html).not.toContain('ant-segmented');
    for (const key of keysOf(html)) {
      const row = rowOf(html, key);
      expect(row.indexOf('cpm-row-label'), key).toBeLessThan(row.indexOf('cpm-row-ctl'));
    }
    expect(html).toContain('data-role="voice"');
    expect(html).toContain(zh.editor.newVoice);
    const provider = rowOf(html, 'provider');
    expect(provider).toContain(zh.editor.fields.provider);
    expect(provider).toContain('ant-select');
    expect(provider).toContain('data-option="omni"');
    expect(provider).toContain(zh.voice.providers.omni);
    expect(provider).not.toContain('cpm-model-provider-note');
    expect(html).not.toContain('data-key="model"');
    expect(html).not.toContain('data-key="voice"');
    expect(html).not.toContain(zh.voice.providerHelp);
    expect(rowOf(html, 'backendWsUrl')).toContain('value="wss://h:1/v1/realtime"');
    expect(rowOf(html, 'backendWsUrl')).toContain(`placeholder="${zh.editor.placeholder.wsUrl}"`);
    expect(html).not.toContain(zh.voice.wsUrlHelp.omni);
    expect(rowOf(html, 'recipe')).toContain('data-checkpoint="cp1"');
    // 三项配方（壳 / unit 策略 / 解码策略）都没存
    expect(rowOf(html, 'recipe')).toContain('Profile 固定为 cp1 · 配方未记录（使用时沿用当前值）');
    // omni 的协议词表只剩 semantic-v5 → 没有协议行，取而代之的是参考音频语言
    expect(html).not.toContain('data-key="dialect"');
    expect(rowOf(html, 'refAudioLang')).toContain(zh.editor.fields.refAudioLangOptions.zh);
    expect(html).not.toContain('cpm-model-delete');
    expect((html.slice(html.indexOf('cpm-model-editor-foot')).match(/disabled=""/g) ?? []).length).toBe(0);
  });
  it('服务商选项：MiniCPM-o / OpenAI GPT-Live / MOSS Live / Gemini Live / Qwen-Omni Realtime 都可选，没有「即将支持」Tag', () => {
    const options = voiceProviderOptions(zh);
    expect(options.map((option) => option.value)).toEqual(['omni', 'gpt-live', 'moss-live', 'gemini-live', 'qwen-omni-realtime']);
    for (const option of options) expect(option).not.toHaveProperty('disabled');
    const omni = render(<>{options[0]!.label}</>);
    expect(omni).toContain('data-option="omni"');
    const live = render(<>{options[1]!.label}</>);
    expect(live).toContain('data-option="gpt-live"');
    expect(live).toContain('OpenAI GPT-Live');
    expect(live).not.toContain('ant-tag');
    const moss = render(<>{options[2]!.label}</>);
    expect(moss).toContain('data-option="moss-live"');
    expect(moss).toContain(zh.voice.providers['moss-live']);
    const gemini = render(<>{options[3]!.label}</>);
    expect(gemini).toContain('data-option="gemini-live"');
    expect(gemini).toContain('Gemini Live');
    const qwen = render(<>{options[4]!.label}</>);
    expect(qwen).toContain('data-option="qwen-omni-realtime"');
    expect(qwen).toContain('Qwen-Omni Realtime');
  });
  it('选中 Gemini Live / Qwen-Omni Realtime：预填官方地址占位 / 模型 / 音色，无配方 / 参考音频语言 / 独立文本通道行；模型音色说明按服务商', () => {
    const gemini: SavedVoiceEndpoint = { id: 've_g', label: 'Gemini', provider: 'gemini-live', backendWsUrl: '', createdAt: 1, updatedAt: 1 };
    const g = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: gemini })} />);
    expect(keysOf(g)).toEqual(['label', 'provider', 'backendWsUrl', 'backendToken', 'tlsInsecureSkipVerify', 'model', 'voice', 'note']);
    expect(rowOf(g, 'provider')).toContain('data-option="gemini-live"');
    expect(rowOf(g, 'backendWsUrl')).toContain('placeholder="wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"');
    expect(rowOf(g, 'model')).toContain('ant-select-selection-placeholder">models/gemini-4-live<');
    expect(rowOf(g, 'voice')).toContain('ant-select-selection-placeholder">Zephyr<');
    expect(g).not.toContain(zh.voice.geminiLive.voiceHelp);
    const qwen: SavedVoiceEndpoint = { id: 've_q', label: 'Qwen', provider: 'qwen-omni-realtime', backendWsUrl: '', createdAt: 1, updatedAt: 1 };
    const q = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: qwen })} />);
    expect(rowOf(q, 'provider')).toContain('data-option="qwen-omni-realtime"');
    expect(rowOf(q, 'backendWsUrl')).toContain('placeholder="wss://dashscope.aliyuncs.com/api-ws/v1/realtime"');
    expect(rowOf(q, 'model')).toContain('ant-select-selection-placeholder">qwen3.8-omni-flash-realtime<');
    expect(rowOf(q, 'voice')).toContain('ant-select-selection-placeholder">Tina<');
    expect(q).not.toContain(zh.voice.qwenOmni.voiceHelp);
    // 按地址反推的 Gemini（没存 provider）：同样显示 Gemini 的字段行与默认占位
    const inferred = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: { ...VOICE, provider: undefined, backendWsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent' } })} />);
    expect(rowOf(inferred, 'provider')).toContain('data-option="gemini-live"');
    expect(inferred).not.toContain('data-key="recipe"');
    expect(inferred).not.toContain('data-key="refAudioLang"');
  });
  it('选中 GPT-Live：名称 / 服务商 / WS 地址 / Token / 跳过 TLS 证书校验 / 模型名 / 音色 / 备注；无参考音频语言 / 独立文本通道 / 配方行；行尾「按分钟计费 · 不支持视频」；「保存并使用」可用；空地址占位为官方地址', () => {
    const live: SavedVoiceEndpoint = { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: '', createdAt: 1, updatedAt: 1 };
    const out = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: live })} />);
    expect(keysOf(out)).toEqual(['label', 'provider', 'backendWsUrl', 'backendToken', 'tlsInsecureSkipVerify', 'model', 'voice', 'note']);
    const provider = rowOf(out, 'provider');
    expect(provider).toContain('data-option="gpt-live"');
    expect(provider).toContain('cpm-model-provider-note');
    expect(provider).toContain(zh.voice.gptLive.providerNote);
    expect(rowOf(out, 'backendWsUrl')).toContain('placeholder="wss://api.openai.com/v1/live/sessions"');
    // 没填模型名 / 音色：占位给默认值（「使用」时也写默认）
    expect(rowOf(out, 'model')).toContain('ant-select-auto-complete');
    expect(rowOf(out, 'model')).toContain('ant-select-selection-placeholder">gpt-live-1<');
    expect(rowOf(out, 'voice')).toContain(zh.voice.gptLive.voice);
    expect(rowOf(out, 'voice')).toContain('ant-select-auto-complete');
    expect(rowOf(out, 'voice')).toContain('ant-select-selection-placeholder">marin<');
    // 帮助文案进解释面板，不在行里
    expect(out).not.toContain(zh.voice.gptLive.voiceHelp);
    const foot = out.slice(out.indexOf('cpm-model-editor-foot'));
    expect((foot.match(/disabled=""/g) ?? []).length).toBe(0);
    // 填了的模型名 / 音色原样显示
    const filled = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: { ...live, backendWsUrl: 'wss://gw.example.com/v1/live/sessions', model: 'gpt-live-1', voice: 'cedar' } })} />);
    expect(rowOf(filled, 'model')).toContain('value="gpt-live-1"');
    expect(rowOf(filled, 'voice')).toContain('value="cedar"');
    // 按地址反推的 GPT-Live（没存 provider，条目里还留着 O5 的配方快照）同样没有参考音频语言 / 配方行
    const inferred = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: { ...VOICE, backendWsUrl: 'wss://gw.example/v1/live/sessions' } })} />);
    expect(rowOf(inferred, 'provider')).toContain('data-option="gpt-live"');
    expect(inferred).not.toContain('data-key="dialect"');
    expect(inferred).not.toContain('data-key="refAudioLang"');
    expect(inferred).not.toContain('data-key="standaloneEnabled"');
    expect(inferred).not.toContain('data-key="recipe"');
  });
  it('WS 地址协议错误 → 行 meta 红字；没钉 profile → 跟随部署、无「改为跟随部署」按钮', () => {
    const bad: SavedVoiceEndpoint = { ...VOICE, backendWsUrl: 'https://h', checkpointProfileId: undefined };
    const out = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.newVoice, draft: bad, errors: validateEntry('voice', bad), canSave: false })} />);
    expect(rowOf(out, 'backendWsUrl')).toContain(zh.editor.error.wsScheme);
    expect(rowOf(out, 'recipe')).toContain(zh.editor.profileFollow);
    expect(rowOf(out, 'recipe')).toContain('data-checkpoint=""');
    expect(rowOf(out, 'recipe')).not.toContain('data-action="unpin-profile"');
  });
  it('钉了 profile → 显示固定值，行尾「改为跟随部署」', () => {
    const out = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: zh.editor.editTitle(VOICE.label), draft: VOICE })} />);
    const row = rowOf(out, 'recipe');
    expect(row).toContain(zh.editor.profilePinned('cp1'));
    expect(row).toContain(zh.editor.recipeNotSaved);
    expect(row).toContain('data-checkpoint="cp1"');
    expect(row).toContain('data-action="unpin-profile"');
    expect(row).toContain(zh.editor.unpinProfile);
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：前后台编辑器都渲染，无 undefined；非中文语言不串中文`, () => {
      const t = getMessages(locale).settings.modelsPanel;
      const brain = render(<ModelEntryEditorView {...editorProps({ title: t.editor.newBrain })} />, locale);
      const voice = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: t.editor.newVoice, draft: { ...VOICE, backendToken: 'tok-0123456789' } })} />, locale);
      for (const html of [brain, voice]) {
        expect(html.replace(/undefined_list/g, '')).not.toContain('undefined');
        expect(html).toContain(esc(t.editor.back));
        expect(html).toContain(esc(t.editor.saveAndUse));
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(html), locale).toBe(false);
      }
      expect(voice).toContain(esc(t.voice.providers.omni));
      expect(voice).toContain(esc(t.editor.fields.provider));
      expect(brain).toContain(t.brain.providers.deepseek);
      const live = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: t.editor.newVoice, draft: { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: '', createdAt: 1, updatedAt: 1 } })} />, locale);
      expect(live.replace(/undefined_list/g, '')).not.toContain('undefined');
      expect(live).toContain(esc(t.voice.providers['gpt-live']));
      expect(live).toContain(esc(t.voice.gptLive.providerNote));
      expect(live).toContain(esc(t.voice.gptLive.voice));
      if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(live), locale).toBe(false);
      const gemini = render(<ModelEntryEditorView {...editorProps({ role: 'voice', title: t.editor.newVoice, draft: { id: 've_g', label: 'Gemini', provider: 'gemini-live', backendWsUrl: '', createdAt: 1, updatedAt: 1 } })} />, locale);
      expect(gemini.replace(/undefined_list/g, '')).not.toContain('undefined');
      expect(gemini).toContain(esc(t.voice.providers['gemini-live']));
      expect(gemini).toContain(esc(t.voice.gptLive.voice));
      if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(gemini), locale).toBe(false);
    });
  }
});
