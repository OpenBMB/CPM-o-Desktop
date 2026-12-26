/**
 * 设置全局搜索（components/settings/search）：
 * - 索引：注册表 × 分组归属，每字段一条（分组名 / 分区名 / 字段名 / 说明 / 落点 / 深链）；visibleWhen 当前不显示的不收；
 *   模型组两个面的分区名 = 「前台语音模型 / 后台任务模型」；落点 = fieldPlacementOf（模型组 → 高级设置）/ 常用行（pane）/ 能力页（挪走的字段）；
 * - 匹配：中文（证书）、英文覆盖层（certificate）、键名（tls / o5-adapter.tlsInsecureSkipVerify 排第一）、多词 AND、大小写不敏感、空词 / 没命中；
 * - 跳转：结果 href 走现有深链契约，parseSettingsQuery → resolveSettingsTarget 落到「模型与端点」+ 字段，二级弹窗整面（tier=all）定位；
 * - 视图：结果行（role=option / aria-selected / 落点小字 / 路径 / 一句说明）、空结果一句话、超过上限的提示；输入框与左栏搜索槽；
 * - 纯函数：firstSentence / moveActive；六语文案。
 * - 分组条目（12-04，浏览器伴读）：搜「伴读 / 浏览器 / Chrome / 扩展 / reading」第一条是分组本身（落点 /settings?g=browser，标「分组」、不出键名路径）；
 *   伴读的字段也带分组关键词；插件没装上时不出分组条目。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsNav } from '../src/components/settings/modal/SettingsNav';
import { SettingsSearchInput, SettingsSearchResults } from '../src/components/settings/search/SettingsSearch';
import { buildSearchIndex, firstSentence, moveActive, searchSettings, settingsSearchHref } from '../src/components/settings/search/searchModel';
import { advancedTierOf, buildSettingsSections, fieldPlacementOf, parseSettingsQuery, resolveSettingsTarget } from '../src/components/settings/settingsSections';
import { localizeDescriptors } from '../src/i18n/config';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN');
const TLS_HELP = '自签/内网 CA 的 wss 端点打开（连通检测与会话连接同时生效）。仅限本地实验，公网勿开。';

function field(key: string, label: string, tier: ConfigFieldDescriptor['uiHint']['tier'], extra: Partial<ConfigFieldDescriptor['uiHint']> = {}, value: unknown = ''): ConfigFieldDescriptor {
  return { key, kind: typeof value === 'boolean' ? 'boolean' : 'string', defaultValue: value, value, uiHint: { label, tier, ...extra } };
}

const REGISTRY: ConfigNamespaceDescriptor[] = [
  {
    namespace: 'o5-adapter',
    label: '语音模型（MiniCPM-o 5.5）',
    version: 1,
    fields: [
      field('backendWsUrl', '模型端点', 'common', { help: 'MiniCPM-o 5.5 backend WebSocket 地址' }),
      field('delegateTaskEnabled', 'delegate_task 开关', 'common', {}, true),
      field('standaloneEnabled', '独立文本通道（standalone）', 'common', { help: '允许 harness 经 input.standalone 注入文字' }, false),
      field('tlsInsecureSkipVerify', '跳过 TLS 证书校验', 'advanced', { help: TLS_HELP }, false),
    ],
  },
  { namespace: 'brain', label: '任务模型', version: 1, fields: [field('maxRounds', '最大轮数', 'advanced', { help: '一次任务最多跑几轮' })] },
  { namespace: 'interaction', label: '会话接入', version: 1, fields: [field('voicePromptMode', '后台提问口播', 'common', { help: '后台 ask_user 的问题要不要读给用户听' })] },
  {
    namespace: 'search',
    label: 'Embedding',
    version: 1,
    fields: [field('embeddingProvider', 'Embedding 方式', 'common', {}, 'local'), field('embeddingModel', 'Embedding 模型', 'advanced', { visibleWhen: { key: 'embeddingProvider', equals: ['remote'] } })],
  },
];

const sections = buildSettingsSections(REGISTRY, zh.settings);
const index = buildSearchIndex(REGISTRY, sections, zh.settings);
const ids = (query: string): string[] => searchSettings(index, query).items.map((item) => `${item.namespace}.${item.key}`);

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('索引', () => {
  it('每字段一条，带分组 / 分区 / 落点 / 深链；visibleWhen 当前不显示的字段不收', () => {
    const tls = index.find((item) => item.key === 'tlsInsecureSkipVerify');
    expect(tls).toEqual({
      namespace: 'o5-adapter', key: 'tlsInsecureSkipVerify', label: '跳过 TLS 证书校验', help: TLS_HELP, sectionKey: 'models', sectionLabel: '模型与端点',
      paneLabel: '前台语音模型', tier: 'advanced', where: 'advanced', href: '/settings?ns=o5-adapter&field=tlsInsecureSkipVerify',
    });
    expect(index.find((item) => item.key === 'maxRounds')?.paneLabel).toBe('后台任务模型');
    expect(index.find((item) => item.key === 'voicePromptMode')).toMatchObject({ sectionKey: 'conversation', where: 'pane' });
    expect(index.find((item) => item.key === 'delegateTaskEnabled')?.where).toBe('capabilities');
    expect(index.some((item) => item.key === 'embeddingModel')).toBe(false);
    expect(settingsSearchHref('o5-adapter', 'tlsInsecureSkipVerify')).toBe('/settings?ns=o5-adapter&field=tlsInsecureSkipVerify');
  });
});

describe('匹配', () => {
  it('「TLS」「tls」「证书」都能搜到开关；键名整串排第一；多词 AND；空词 / 没命中 → 空', () => {
    expect(ids('TLS')[0]).toBe('o5-adapter.tlsInsecureSkipVerify');
    expect(ids('tls')).toEqual(['o5-adapter.tlsInsecureSkipVerify']);
    expect(ids('证书')).toEqual(['o5-adapter.tlsInsecureSkipVerify']);
    expect(ids('o5-adapter.tlsInsecureSkipVerify')).toEqual(['o5-adapter.tlsInsecureSkipVerify']);
    expect(ids('tls 证书')).toEqual(['o5-adapter.tlsInsecureSkipVerify']);
    expect(ids('tls 轮数')).toEqual([]);
    expect(ids('standalone')).toEqual(['o5-adapter.standaloneEnabled']);
    // 名称命中排在只命中说明的前面
    expect(ids('后台')[0]).toBe('interaction.voicePromptMode');
    expect(searchSettings(index, '   ')).toEqual({ items: [], total: 0 });
    expect(ids('没有这种设置')).toEqual([]);
    // 分区名也能搜：「后台任务模型」→ brain 的字段
    expect(ids('后台任务模型')).toContain('brain.maxRounds');
  });
  it('英文界面按覆盖层搜：certificate / Skip TLS 命中，键名照样可搜；limit 截断但 total 是全部', () => {
    const en = getMessages('en');
    const localized = localizeDescriptors(REGISTRY, 'en');
    const enIndex = buildSearchIndex(localized, buildSettingsSections(localized, en.settings), en.settings);
    const hits = searchSettings(enIndex, 'certificate').items;
    expect(hits[0]).toMatchObject({ key: 'tlsInsecureSkipVerify', label: 'Skip TLS certificate verification', sectionLabel: en.settings.sections.models.label, paneLabel: en.settings.modelsPanel.voice.title });
    expect(searchSettings(enIndex, 'skip tls').items[0]?.key).toBe('tlsInsecureSkipVerify');
    expect(searchSettings(enIndex, 'tlsInsecure').items[0]?.key).toBe('tlsInsecureSkipVerify');
    const limited = searchSettings(index, 'o5-adapter', 2);
    expect(limited.items).toHaveLength(2);
    expect(limited.total).toBeGreaterThan(2);
  });
});

describe('跳转走现有深链', () => {
  it('href → parseSettingsQuery → 落到「模型与端点」+ 字段；模型组的面 → 二级「高级设置」整面定位', () => {
    const item = searchSettings(index, 'tls').items[0]!;
    const query = parseSettingsQuery(item.href);
    expect(query).toEqual({ ns: 'o5-adapter', field: 'tlsInsecureSkipVerify' });
    const target = resolveSettingsTarget(query, sections);
    expect(target).toMatchObject({ namespace: 'o5-adapter', field: 'tlsInsecureSkipVerify' });
    expect(target?.section.key).toBe('models');
    const descriptor = REGISTRY.find((entry) => entry.namespace === 'o5-adapter');
    expect(fieldPlacementOf(descriptor, 'o5-adapter', 'tlsInsecureSkipVerify')).toBe('advanced');
    expect(advancedTierOf('o5-adapter', 'advanced')).toBe('all');
    const pane = searchSettings(index, '后台提问').items[0]!;
    expect(resolveSettingsTarget(parseSettingsQuery(pane.href), sections)?.section.key).toBe('conversation');
  });
});

describe('视图', () => {
  const results = searchSettings(index, 'tls');
  it('结果行：role=option、选中项 aria-selected、落点小字、分组 › 分区 · 键名、一句说明；悬停 / 按下由回调接管', () => {
    const html = renderToStaticMarkup(<SettingsSearchResults query="tls" items={results.items} total={results.total} activeIndex={0} onPick={() => undefined} onHover={() => undefined} />);
    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="option" aria-selected="true"');
    expect(html).toContain('data-field="tlsInsecureSkipVerify"');
    expect(html).toContain('data-where="advanced"');
    expect(html).toContain(zh.settings.search.where.advanced);
    expect(html).toContain('模型与端点 › 前台语音模型 · <code>o5-adapter.tlsInsecureSkipVerify</code>');
    expect(html).toContain('自签/内网 CA 的 wss 端点打开（连通检测与会话连接同时生效）。<');
    expect(html).not.toContain('仅限本地实验');
    expect(html).toContain(zh.settings.search.count(1));
    expect(html).toContain(zh.settings.search.keys);
  });
  it('空结果一句话（提示可以搜键名）；超过上限给「只列出前 N 项」', () => {
    const empty = renderToStaticMarkup(<SettingsSearchResults query="zzz" items={[]} total={0} activeIndex={0} onPick={() => undefined} onHover={() => undefined} />);
    expect(empty).toContain(zh.settings.search.empty);
    expect(empty).toContain('可以搜键名');
    const limited = searchSettings(index, 'o5-adapter', 2);
    const more = renderToStaticMarkup(<SettingsSearchResults query="o5-adapter" items={limited.items} total={limited.total} activeIndex={1} onPick={() => undefined} onHover={() => undefined} />);
    expect(more).toContain(zh.settings.search.more(2, limited.total));
  });
  it('输入框：占位 / 无障碍名 / aria-activedescendant；左栏搜索槽在标题下，搜索中分组都不标选中', () => {
    const input = renderToStaticMarkup(<SettingsSearchInput value="tls" activeIndex={0} onChange={() => undefined} onKeyDown={() => undefined} />);
    expect(input).toContain(`placeholder="${zh.settings.search.placeholder}"`);
    expect(input).toContain('role="combobox"');
    expect(input).toContain('aria-activedescendant="cpm-settings-search-results-0"');
    const nav = renderToStaticMarkup(<SettingsNav sections={sections} activeKey="models" onSelect={() => undefined} search={<span data-slot="search" />} searching />);
    expect(nav.indexOf('data-slot="search"')).toBeGreaterThan(nav.indexOf('cpm-settings-modal-nav-title'));
    expect(nav).not.toContain('aria-current');
    expect(renderToStaticMarkup(<SettingsNav sections={sections} activeKey="models" onSelect={() => undefined} />)).toContain('aria-current="page"');
  });
});

describe('纯函数', () => {
  it('firstSentence：到第一个句号 / 换行，超长截断；moveActive 到头不绕回', () => {
    expect(firstSentence(TLS_HELP)).toBe('自签/内网 CA 的 wss 端点打开（连通检测与会话连接同时生效）。');
    expect(firstSentence('Turn on for self-signed endpoints. Local only.')).toBe('Turn on for self-signed endpoints.');
    expect(firstSentence('第一行\n第二行')).toBe('第一行');
    expect(firstSentence(undefined)).toBe('');
    expect(firstSentence('x'.repeat(200), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(moveActive(0, -1, 3)).toBe(0);
    expect(moveActive(2, 1, 3)).toBe(2);
    expect(moveActive(1, 1, 3)).toBe(2);
    expect(moveActive(5, 1, 0)).toBe(0);
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：搜索文案齐全、标题带上搜索词，非中文语言不串中文`, () => {
      const t = getMessages(locale).settings.search;
      for (const text of [t.placeholder, t.label, t.empty, t.keys, t.where.advanced, t.where.capabilities, t.where.section, t.count(3), t.more(50, 80)]) {
        expect(text.trim(), locale).not.toBe('');
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(text), `${locale}: ${text}`).toBe(false);
      }
      expect(t.title('tls')).toContain('tls');
    });
  }
});

describe('分组条目：浏览器伴读（12-04 用户「没看到伴读插件在哪设置」）', () => {
  const RC_REGISTRY: ConfigNamespaceDescriptor[] = [
    ...REGISTRY,
    {
      namespace: 'reading-companion',
      label: '浏览器伴读',
      version: 1,
      fields: [
        field('enabled', '启用', 'common', { help: '开启后在 127.0.0.1 的伴读端口等 Chrome 扩展连入。' }, false),
        field('port', '端口', 'advanced', { help: '扩展连接的本机端口。' }),
      ],
    },
  ];
  const rcSections = buildSettingsSections(RC_REGISTRY, zh.settings);
  const rcIndex = buildSearchIndex(RC_REGISTRY, rcSections, zh.settings);

  it('索引最前面是分组条目：名字 = 分组名、说明 = 分组描述、where=section、落点 /settings?g=browser', () => {
    expect(rcIndex[0]).toMatchObject({ namespace: '', key: '', label: '浏览器伴读', sectionKey: 'browser', where: 'section', href: '/settings?g=browser', help: zh.settings.sections.browser.description });
    expect(rcIndex.filter((item) => item.where === 'section')).toHaveLength(1);
    // 伴读的字段归本组，也带分组关键词（搜「Chrome」「扩展」也命中字段）
    expect(rcIndex.find((item) => item.namespace === 'reading-companion' && item.key === 'port')).toMatchObject({ sectionKey: 'browser', where: 'advanced', keywords: zh.settings.sections.browser.keywords });
    expect(rcIndex.find((item) => item.namespace === 'reading-companion' && item.key === 'enabled')).toMatchObject({ sectionKey: 'browser', where: 'pane' });
  });

  it('搜「伴读 / 浏览器 / Chrome / chrome / 扩展 / 插件 / reading / reading companion」第一条都是分组本身', () => {
    for (const query of ['伴读', '浏览器', '浏览器伴读', 'Chrome', 'chrome', '扩展', '插件', 'reading', 'reading companion']) {
      expect(searchSettings(rcIndex, query).items[0], query).toMatchObject({ where: 'section', sectionKey: 'browser' });
    }
    // 分组条目只按名字与关键词匹配：搜别的不会被它带出来
    expect(searchSettings(rcIndex, 'tls').items.some((item) => item.where === 'section')).toBe(false);
    expect(searchSettings(rcIndex, 'enabled').items.some((item) => item.where === 'section')).toBe(false);
  });

  it('点分组条目：parseSettingsQuery → resolveSettingsTarget 落「浏览器伴读」分组；英文界面搜 reading companion / browser 同样第一条', () => {
    const hit = searchSettings(rcIndex, '伴读').items[0]!;
    expect(resolveSettingsTarget(parseSettingsQuery(hit.href), rcSections)).toEqual({ section: rcSections.find((section) => section.key === 'browser') });
    const en = getMessages('en');
    const localized = localizeDescriptors(RC_REGISTRY, 'en');
    const enIndex = buildSearchIndex(localized, buildSettingsSections(localized, en.settings), en.settings);
    for (const query of ['reading companion', 'browser', 'Chrome', 'extension']) {
      expect(searchSettings(enIndex, query).items[0], query).toMatchObject({ where: 'section', label: 'Browser reading companion' });
    }
  });

  it('注册表里没有伴读面（插件没装上 / 旧服务端）：不出分组条目', () => {
    expect(index.some((item) => item.where === 'section')).toBe(false);
    expect(searchSettings(index, '伴读').items).toEqual([]);
  });

  it('视图：分组条目标「分组」、不出「分组 › 分区 · 键名」那一行，data-search-section 带分组 key', () => {
    const results = searchSettings(rcIndex, '伴读');
    const html = renderToStaticMarkup(<SettingsSearchResults query="伴读" items={results.items} total={results.total} activeIndex={0} onPick={() => undefined} onHover={() => undefined} />);
    const first = /<div[^>]*role="option"[\s\S]*?(?=<div[^>]*role="option"|$)/.exec(html)?.[0] ?? '';
    expect(first).toContain('data-where="section"');
    expect(first).toContain('data-search-section="browser"');
    expect(first).toContain(zh.settings.search.where.section);
    expect(first).not.toContain('cpm-settings-search-item-path');
    expect(first).not.toContain('data-field');
  });
});
