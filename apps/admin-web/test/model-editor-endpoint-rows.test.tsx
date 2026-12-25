/**
 * 就地编辑器（ModelEntryEditorView）里的端点级设置（端点级设置的设计说明 §2 / §3）：
 * - 「跳过 TLS 证书校验」行：MiniCPM-o 5.5 与 GPT-Live 都出，三态下拉（沿用当前 / 跳过 / 不跳过），值跟条目；
 * - 「参考音频语言」行：semantic-v5 出（omni 的协议词表只剩 v5，编辑器不出协议行），中文 / 英文，没存按中文；GPT-Live 不出；
 * - 「独立文本通道」行：semantic-v5 出，GPT-Live 不出；三态，切到支持的协议时定成开启（容器 withDialect，纯函数另测）；
 * - 没存协议或存着不在词表里的协议时，一律按 semantic-v5 呈现（entryWireDialect）；
 * - 证书失败一键：测试连接没连上且原因是证书问题、还没选「跳过」→ 结果旁「跳过 TLS 证书校验并重测」；不是证书问题 / 已跳过 → 不出；
 * - 新增前台条目：标题行「从预设填入」下拉（选过的显示预设名）；同地址已在列表里 → 字段下方「已存在，直接使用」；
 * - 配方行：条目使用中才出「记下当前配方」，存了配方才出「清除配方」；
 * - 六语渲染不出 undefined，非中文语言不串中文。
 * 本仓库前端测试不带 DOM：静态渲染（renderToStaticMarkup）+ MemoryRouter + QueryClientProvider，语言 store 用 seedStore 播种。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelEntryEditorView, certRetryable, entryHasRecipe, presetOptions, settleDraft, snapshotRecipeOf, type ModelEntryEditorViewProps } from '../src/components/settings/models/ModelEntryEditor';
import { presetDraft } from '../src/components/settings/models/voicePresets';
import { missingRecipeFields, type SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { FAKE_PRESET_WORDS, fakeVoicePreset, useFakeVoicePreset, useNoVoicePresets } from './helpers/fakeVoicePreset';
import { seedStore } from './helpers/ssrStore';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN').settings.modelsPanel;
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const noop = (): void => undefined;

const OMNI: SavedVoiceEndpoint = { id: 've_3', label: 'F9T3', provider: 'omni', backendWsUrl: 'wss://h:1/v1/realtime', dialect: 'semantic-v5', createdAt: 1, updatedAt: 1 };
const OMNI_B: SavedVoiceEndpoint = { ...OMNI, id: 've_4', label: 'GW-B', backendWsUrl: 'wss://h:2/e/x/v1/realtime' };
const LIVE: SavedVoiceEndpoint = { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live', createdAt: 1, updatedAt: 1 };
/** omni 条目的字段行（协议固定 → 没有 dialect 行；semantic-v5 → 有参考音频语言 + 独立文本通道）。 */
const OMNI_KEYS = ['label', 'provider', 'backendWsUrl', 'backendToken', 'tlsInsecureSkipVerify', 'refAudioLang', 'standaloneEnabled', 'recipe', 'note'];
const CERT_FAIL = { ok: false, latencyMs: 0, detail: '连接失败：self-signed certificate（这是自签证书：…）', checkedAt: 1 };

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function props(overrides: Partial<ModelEntryEditorViewProps> = {}): ModelEntryEditorViewProps {
  return {
    role: 'voice', mode: 'new', title: zh.editor.newVoice, draft: OMNI, errors: {}, secretTyped: '', canSave: true, saving: false, checking: false,
    onPatch: noop, onProviderChange: noop, onVoiceProviderChange: noop, onSecretChange: noop, onClearSecret: noop, onBlur: noop, onBack: noop, onCheck: noop, onSave: noop, onSaveAndUse: noop,
    ...overrides,
  };
}

/** 运行键描述符（「记下当前配方」读它快照）。 */
function descriptor(values: Record<string, unknown>): ConfigNamespaceDescriptor {
  return {
    namespace: 'o5-adapter',
    label: 'Voice',
    version: 1,
    fields: Object.entries(values).map(([key, value]): ConfigFieldDescriptor => ({ key, kind: 'string', defaultValue: value, value, uiHint: { label: key, tier: 'advanced' } })),
  };
}

const keysOf = (html: string): string[] => [...html.matchAll(/class="cpm-row[^"]*" data-key="([^"]+)"/g)].map((match) => match[1]!);
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const next = html.slice(at).search(/class="cpm-row[" ]/);
  return next === -1 ? html.slice(start) : html.slice(start, at + next);
}

// 预设一律用测试自带的假预设（helpers/fakeVoicePreset）：本发行带不带、带哪条都不影响这份文件的断言。
// 放文件级而不是某个 describe 里 —— 「六语」那组也要渲染「从预设填入」那一行，注册表空着时那一行整个不渲染。
const preset = fakeVoicePreset();
let restorePresets = (): void => undefined;
beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  restorePresets = useFakeVoicePreset(preset);
});
afterEach(() => {
  restorePresets();
});

describe('TLS / 参考音频语言 / standalone 行', () => {
  it('omni：TLS 行在 Token 之后，参考音频语言与独立文本通道各一行；没有协议行；没存 = 「沿用当前设置」/ 中文', () => {
    const html = render(<ModelEntryEditorView {...props()} />);
    expect(keysOf(html)).toEqual(OMNI_KEYS);
    // omni 的协议词表只剩 semantic-v5（dialectSelectable 为假）→ 不出协议行，协议由「使用」时固定写 v5
    expect(html).not.toContain('data-key="dialect"');
    expect(rowOf(html, 'tlsInsecureSkipVerify')).toContain(zh.editor.fields.tls);
    expect(rowOf(html, 'tlsInsecureSkipVerify')).toContain(zh.editor.tlsOptions.inherit);
    expect(rowOf(html, 'standaloneEnabled')).toContain(zh.editor.standaloneOptions.inherit);
    expect(rowOf(html, 'refAudioLang')).toContain(zh.editor.fields.refAudioLang);
    // 没存参考音频语言 = 中文（「使用」时写 ref_audio_lang=zh）
    expect(rowOf(html, 'refAudioLang')).toContain(zh.editor.fields.refAudioLangOptions.zh);
    // 说明进解释面板，不在行里
    expect(html).not.toContain(zh.editor.fields.tlsHelp);
    expect(html).not.toContain(zh.editor.fields.refAudioLangHelp);
  });
  it('存了的值显示对应三态（跳过 / 开启 / 关闭）；参考音频语言显示存的那个', () => {
    const html = render(<ModelEntryEditorView {...props({ draft: { ...OMNI_B, tlsInsecureSkipVerify: true, standaloneEnabled: true, refAudioLang: 'en' } })} />);
    expect(rowOf(html, 'tlsInsecureSkipVerify')).toContain(zh.editor.tlsOptions.skip);
    expect(rowOf(html, 'standaloneEnabled')).toContain(zh.editor.standaloneOptions.on);
    expect(rowOf(html, 'refAudioLang')).toContain(zh.editor.fields.refAudioLangOptions.en);
    const off = render(<ModelEntryEditorView {...props({ draft: { ...OMNI_B, tlsInsecureSkipVerify: false, standaloneEnabled: false } })} />);
    expect(rowOf(off, 'tlsInsecureSkipVerify')).toContain(zh.editor.tlsOptions.verify);
    expect(rowOf(off, 'standaloneEnabled')).toContain(zh.editor.standaloneOptions.off);
  });
  it('没存协议或存着词表外协议一律按 semantic-v5 呈现（行集不变）；GPT-Live 有 TLS 行、没有参考音频语言 / standalone / 协议 / 配方行', () => {
    expect(keysOf(render(<ModelEntryEditorView {...props({ draft: { ...OMNI, dialect: undefined } })} />))).toEqual(OMNI_KEYS);
    expect(keysOf(render(<ModelEntryEditorView {...props({ draft: { ...OMNI, dialect: 'bogus' as SavedVoiceEndpoint['dialect'] } })} />))).toEqual(OMNI_KEYS);
    const live = render(<ModelEntryEditorView {...props({ draft: { ...LIVE, tlsInsecureSkipVerify: true } })} />);
    expect(keysOf(live)).toEqual(['label', 'provider', 'backendWsUrl', 'backendToken', 'tlsInsecureSkipVerify', 'model', 'voice', 'note']);
    expect(rowOf(live, 'tlsInsecureSkipVerify')).toContain(zh.editor.tlsOptions.skip);
  });
  it('settleDraft：omni 条目照存 standalone（semantic-v5 也支持独立文本通道）；GPT-Live 去掉 MiniCPM-o 5.5 四项', () => {
    expect(settleDraft({ ...OMNI, standaloneEnabled: true })).toEqual({ ...OMNI, standaloneEnabled: true });
    expect(settleDraft({ ...LIVE, systemSegments: [], tlsInsecureSkipVerify: true })).toEqual({ ...LIVE, tlsInsecureSkipVerify: true });
  });
});

describe('证书失败一键重测', () => {
  it('certRetryable：没连上且原因是证书 + 还没选跳过 → 是；请求失败的错误原文同样认；不是证书 / 已跳过 / 连上了 / 后台条目 → 否', () => {
    expect(certRetryable(OMNI_B, CERT_FAIL)).toBe(true);
    expect(certRetryable({ ...OMNI_B, tlsInsecureSkipVerify: false }, CERT_FAIL)).toBe(true);
    expect(certRetryable(LIVE, { error: 'unable to verify the first certificate' })).toBe(true);
    expect(certRetryable({ ...OMNI_B, tlsInsecureSkipVerify: true }, CERT_FAIL)).toBe(false);
    expect(certRetryable(OMNI_B, { ...CERT_FAIL, detail: '连接失败：ECONNREFUSED' })).toBe(false);
    expect(certRetryable(OMNI_B, { ...CERT_FAIL, ok: true })).toBe(false);
    expect(certRetryable(OMNI_B, undefined)).toBe(false);
    expect(certRetryable({ id: 'bm', label: 'b', provider: 'custom', endpoint: 'https://x', model: 'm', createdAt: 1, updatedAt: 1 }, CERT_FAIL)).toBe(false);
  });
  it('结果行旁出按钮（文案 = 跳过 TLS 证书校验并重测）；非证书失败不出；不给回调不出', () => {
    const html = render(<ModelEntryEditorView {...props({ draft: OMNI_B, checkResult: CERT_FAIL, onRecheckWithTls: noop })} />);
    expect(html).toContain('cpm-model-tls-recheck');
    expect(html).toContain(zh.editor.tlsRecheck);
    expect(render(<ModelEntryEditorView {...props({ draft: OMNI_B, checkResult: { ...CERT_FAIL, detail: '503' }, onRecheckWithTls: noop })} />)).not.toContain('cpm-model-tls-recheck');
    expect(render(<ModelEntryEditorView {...props({ draft: OMNI_B, checkResult: CERT_FAIL })} />)).not.toContain('cpm-model-tls-recheck');
  });
});

describe('预设 / 重复地址 / 配方动作', () => {
  it('新增时标题行「从预设填入」：没选显示占位，选过显示预设名；不给回调（编辑态）不出', () => {
    expect(presetOptions('zh-CN')).toEqual([{ value: 'example-live', label: FAKE_PRESET_WORDS.label }]);
    const fresh = render(<ModelEntryEditorView {...props({ onApplyPreset: noop })} />);
    expect(fresh).toContain('cpm-model-preset-fill');
    expect(fresh).toContain(zh.presets.fill);
    const filled = render(<ModelEntryEditorView {...props({ draft: presetDraft(preset, 've_n', 1, '名'), onApplyPreset: noop, presetId: 'example-live' })} />);
    expect(filled).toContain(FAKE_PRESET_WORDS.label);
    expect(render(<ModelEntryEditorView {...props({ mode: 'edit' })} />)).not.toContain('cpm-model-preset-fill');
  });
  it('本发行没带预设（公开发行形态）：「从预设填入」下拉整个不渲染，就算给了回调也不出', () => {
    const back = useNoVoicePresets();
    try {
      expect(presetOptions('zh-CN')).toEqual([]);
      expect(render(<ModelEntryEditorView {...props({ onApplyPreset: noop })} />)).not.toContain('cpm-model-preset-fill');
    } finally {
      back();
    }
  });
  it('同地址已存在：字段下方提示 + 「直接使用」；不给回调只提示', () => {
    const html = render(<ModelEntryEditorView {...props({ duplicate: OMNI_B, onUseDuplicate: noop })} />);
    expect(html).toContain('data-duplicate="ve_4"');
    expect(html).toContain(esc(zh.presets.exists('GW-B')));
    expect(html).toContain('cpm-model-use-duplicate');
    expect(html.indexOf('cpm-model-duplicate')).toBeGreaterThan(html.indexOf('cpm-model-editor-fields'));
    expect(render(<ModelEntryEditorView {...props({ duplicate: OMNI_B })} />)).not.toContain('cpm-model-use-duplicate');
  });
  it('配方行：使用中才出「记下当前配方」；存了配方项才出「清除配方」', () => {
    expect(rowOf(render(<ModelEntryEditorView {...props({ canSnapshotRecipe: true, onSnapshotRecipe: noop })} />), 'recipe')).toContain('data-action="snapshot-recipe"');
    expect(rowOf(render(<ModelEntryEditorView {...props()} />), 'recipe')).not.toContain('data-action="snapshot-recipe"');
    expect(rowOf(render(<ModelEntryEditorView {...props()} />), 'recipe')).not.toContain('data-action="clear-recipe"');
    const withRecipe = render(<ModelEntryEditorView {...props({ draft: { ...OMNI, systemSegments: [] } })} />);
    expect(rowOf(withRecipe, 'recipe')).toContain('data-action="clear-recipe"');
    expect(rowOf(withRecipe, 'recipe')).toContain(zh.editor.segmentsNone);
    expect(entryHasRecipe(OMNI)).toBe(false);
    expect(entryHasRecipe({ ...OMNI_B, decodingPolicy: 'constrained_decoding' })).toBe(true);
  });
  it('「记下当前配方」按「使用」时真写出去的协议记：条目存着历史协议 / 根本没存协议时，entryRecipeFieldsOf 要算的项一项不漏（解码策略也记）', () => {
    // 写入侧（snapshotRecipeOf）与读出侧（entryRecipeFieldsOf / 配方摘要）必须用同一个协议事实源 = entryWireDialect：
    // omni 词表只剩 semantic-v5，没存协议 / 词表外协议的旧条目「使用」时写出去的也是 v5 → 解码策略算配方项，就得记得上。
    // 只看条目存着的那个 dialect 字段的话，这些条目点完「记下当前配方」解码策略仍是缺项，摘要一直说没记全，再点也消不掉。
    const runtime = descriptor({ systemSegments: ['壳'], unitPolicy: { a: 1 }, decodingPolicy: 'raise_protocol_error' });
    const { dialect: _dialect, ...NO_DIALECT } = OMNI;
    for (const draft of [OMNI, { ...OMNI, dialect: 'bogus' as SavedVoiceEndpoint['dialect'] }, NO_DIALECT]) {
      const snapped = snapshotRecipeOf(draft, runtime);
      expect(missingRecipeFields(snapped), draft.dialect ?? '没存协议').toEqual([]);
      expect(snapped.decodingPolicy, draft.dialect ?? '没存协议').toBe('raise_protocol_error');
      expect(entryHasRecipe(snapped), draft.dialect ?? '没存协议').toBe(true);
    }
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：omni 编辑器（TLS / 参考音频语言 / standalone / 证书按钮 / 预设 / 重复提示）渲染不出 undefined，非中文语言不串中文`, () => {
      const t = getMessages(locale).settings.modelsPanel;
      const html = render(
        <ModelEntryEditorView
          {...props({ title: t.editor.newVoice, draft: { ...OMNI_B, tlsInsecureSkipVerify: false, standaloneEnabled: true, systemSegments: [], unitPolicy: {} }, checkResult: { ...CERT_FAIL, detail: 'self-signed certificate' }, onRecheckWithTls: noop, onApplyPreset: noop, duplicate: OMNI, onUseDuplicate: noop, canSnapshotRecipe: true, onSnapshotRecipe: noop })}
        />,
        locale,
      );
      expect(html.replace(/undefined_list/g, '')).not.toContain('undefined');
      for (const text of [t.editor.fields.tls, t.editor.fields.refAudioLang, t.editor.fields.refAudioLangOptions.zh, t.editor.fields.standalone, t.editor.tlsOptions.verify, t.editor.standaloneOptions.on, t.editor.tlsRecheck, t.presets.fill, t.presets.useExisting, t.editor.snapshotRecipe, t.editor.clearRecipe]) {
        expect(html, `${locale}: ${text}`).toContain(esc(text));
      }
      if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(html.replace(/F9T3|GW-B/g, '')), locale).toBe(false);
    });
  }
});
