/**
 * 设置弹窗与「页内家」的衔接（10-16 设置信息架构第二轮，评审 X2；契约 components/settings/pageHomes.ts）：
 * - pageHomeHrefOf：深链 / openSettings 落到页内家 namespace → 功能页「设置」抽屉地址（带字段）；能力页管的工具开关 → 能力页工具行；
 *   不是页内家 / 合法观测页优先 → undefined；
 * - pageHomeLabel：功能页名 = 侧栏入口名（六语）；
 * - 弹窗壳的跳转（redirectToPageHome）：开着且落点是页内家 → 关弹窗、清落点、navigate；其余落点什么都不做；
 * - 设置搜索：页内家字段单独收（分组名 = 功能页名，where='page'），能力页管的开关仍记 capabilities；不给侧栏入口名时不收；
 * - 「已移到某页」提示与搜索结果的六语文案。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// store/settingsModal 载入时在 DEV 下会往 window 挂调试口：载入前摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop, location: { search: '' } };
});

import { pageHomeRedirectOf, redirectToPageHome } from '../src/components/settings/modal/usePageHomeRedirect';
import { PAGE_SETTINGS_HOMES } from '../src/components/settings/pageHomes';
import { FEATURE_NAV_KEYS, pageHomeHrefOf, pageHomeLabel, pageHomeNavKey } from '../src/components/settings/pageHomeTarget';
import { buildSearchIndex, searchSettings } from '../src/components/settings/search/searchModel';
import { buildSettingsSections, parseSettingsQuery } from '../src/components/settings/settingsSections';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSettingsModal } from '../src/store/settingsModal';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

const zh = getMessages('zh-CN');
const CJK = /[぀-ヿ一-鿿]/;

function field(key: string, label: string, tier: ConfigFieldDescriptor['uiHint']['tier'] = 'common', value: unknown = ''): ConfigFieldDescriptor {
  return { key, kind: typeof value === 'boolean' ? 'boolean' : 'string', defaultValue: value, value, uiHint: { label, tier } };
}

const REGISTRY: ConfigNamespaceDescriptor[] = [
  { namespace: 'memory', label: '记忆中心', version: 1, fields: [field('l1TokenBudget', 'L1 注入预算'), field('namespace', '记忆命名空间', 'advanced')] },
  { namespace: 'perception', label: '唤醒与人脸检测', version: 1, fields: [field('kwsEnabled', '唤醒词检测', 'common', true)] },
  { namespace: 'brain-tools', label: '任务模型工具', version: 1, fields: [field('tavilyApiKey', 'Tavily API Key'), field('shellEnabled', 'shell 开关', 'common', true)] },
  { namespace: 'recording', label: '对话录音', version: 1, fields: [field('enabled', '启用', 'common', true)] },
];

beforeEach(() => {
  useSettingsModal.setState({ open: false, target: null });
});

describe('pageHomeHrefOf / pageHomeLabel', () => {
  it('页内家 → 功能页抽屉（带字段 / 带 tab）；能力页管的开关 → 能力页工具行；不是页内家 / 观测页 / 没给 ns → undefined', () => {
    expect(pageHomeHrefOf(parseSettingsQuery('?ns=memory&field=l1TokenBudget'))).toBe('/memory?settings=memory&settingsField=l1TokenBudget');
    expect(pageHomeHrefOf({ ns: 'foreground-memory' })).toBe('/memory?settings=foreground-memory');
    expect(pageHomeHrefOf({ ns: 'perception', field: 'kwsEnabled' })).toBe('/automation?tab=perception&settings=perception&settingsField=kwsEnabled');
    expect(pageHomeHrefOf({ ns: 'rule-gate' })).toBe('/automation?settings=rule-gate');
    expect(pageHomeHrefOf({ ns: 'agent-runner' })).toBe('/capabilities?tab=agents&settings=agent-runner');
    expect(pageHomeHrefOf({ ns: 'tool-registry' })).toBe('/capabilities?tab=dynamic&settings=tool-registry');
    expect(pageHomeHrefOf({ ns: 'canvas', field: '' })).toBe('/canvases?settings=canvas');
    expect(pageHomeHrefOf({ ns: 'brain-tools', field: 'tavilyApiKey' })).toBe('/capabilities?tab=background&settings=brain-tools&settingsField=tavilyApiKey');
    // brain-tools 的逐工具开关在能力页工具行（抽屉里不出），直接落那一行
    expect(pageHomeHrefOf({ ns: 'brain-tools', field: 'shellEnabled' })).toBe('/capabilities?tab=background#tool-shell');
    for (const ns of ['executor', 'speakerLock', 'brain-router', 'interaction', 'o5-adapter', 'nope']) expect(pageHomeHrefOf({ ns }), ns).toBeUndefined();
    expect(pageHomeHrefOf({ page: 'bus', ns: 'memory' })).toBeUndefined();
    expect(pageHomeHrefOf({ group: 'data' })).toBeUndefined();
    expect(pageHomeHrefOf({})).toBeUndefined();
  });

  it('功能页名 = 侧栏入口名（shell.nav）；每个页内家都有名字；不是页内家 → undefined', () => {
    expect(pageHomeLabel(zh, 'memory')).toBe('记忆');
    expect(pageHomeLabel(zh, 'perception')).toBe('自动化');
    expect(pageHomeLabel(zh, 'agent-runner')).toBe('能力');
    expect(pageHomeLabel(zh, 'canvas')).toBe('画布');
    expect(pageHomeLabel(getMessages('en'), 'rule-gate')).toBe('Automation');
    expect(pageHomeLabel(zh, 'executor')).toBeUndefined();
    expect(pageHomeNavKey('canvas')).toBe('canvases');
    for (const namespace of Object.keys(PAGE_SETTINGS_HOMES)) expect(pageHomeNavKey(namespace), namespace).toBe(FEATURE_NAV_KEYS[PAGE_SETTINGS_HOMES[namespace]!.feature]);
  });
});

describe('弹窗壳的跳转（usePageHomeRedirect 的执行体）', () => {
  it('开着且落点是页内家：关弹窗、清掉落点、跳功能页抽屉；落点不是页内家 / 弹窗没开：什么都不做', () => {
    const navigate = vi.fn();
    useSettingsModal.getState().openSettings('?ns=memory&field=l1TokenBudget');
    expect(pageHomeRedirectOf(useSettingsModal.getState())).toBe('/memory?settings=memory&settingsField=l1TokenBudget');
    expect(redirectToPageHome(navigate)).toBe('/memory?settings=memory&settingsField=l1TokenBudget');
    expect(navigate).toHaveBeenCalledWith('/memory?settings=memory&settingsField=l1TokenBudget');
    expect(useSettingsModal.getState()).toMatchObject({ open: false, target: null });

    navigate.mockClear();
    useSettingsModal.getState().openSettings('?ns=executor&field=allowPrefixes');
    expect(redirectToPageHome(navigate)).toBeUndefined();
    expect(navigate).not.toHaveBeenCalled();
    expect(useSettingsModal.getState()).toMatchObject({ open: true, target: { ns: 'executor', field: 'allowPrefixes' } });

    useSettingsModal.setState({ open: false, target: { ns: 'perception' } });
    expect(pageHomeRedirectOf(useSettingsModal.getState())).toBeUndefined();
    expect(redirectToPageHome(navigate)).toBeUndefined();
  });
});

describe('设置搜索里的页内家', () => {
  const sections = buildSettingsSections(REGISTRY, zh.settings);
  const index = buildSearchIndex(REGISTRY, sections, zh.settings, zh.shell.nav);

  it('页内家字段单独收：分组名 = 功能页名、不带分组 key、where=page；能力页管的开关记 capabilities；普通面照旧', () => {
    expect(index.find((item) => item.key === 'l1TokenBudget')).toEqual({
      namespace: 'memory', key: 'l1TokenBudget', label: 'L1 注入预算', help: '', sectionLabel: '记忆', paneLabel: '记忆中心', tier: 'common', where: 'page',
      href: '/settings?ns=memory&field=l1TokenBudget',
    });
    expect(index.find((item) => item.key === 'kwsEnabled')).toMatchObject({ sectionLabel: '自动化', where: 'page' });
    expect(index.find((item) => item.key === 'tavilyApiKey')).toMatchObject({ sectionLabel: '能力', where: 'page' });
    expect(index.find((item) => item.key === 'shellEnabled')).toMatchObject({ sectionLabel: '能力', where: 'capabilities' });
    expect(index.find((item) => item.namespace === 'recording')).toMatchObject({ sectionKey: 'data', where: 'pane' });
    // 页内家排在分组条目之后；搜得到，点下去的深链由弹窗壳改去功能页
    expect(index.findIndex((item) => item.namespace === 'recording')).toBeLessThan(index.findIndex((item) => item.namespace === 'memory'));
    const hit = searchSettings(index, '注入预算').items[0]!;
    expect(hit.where).toBe('page');
    expect(pageHomeHrefOf(parseSettingsQuery(hit.href))).toBe('/memory?settings=memory&settingsField=l1TokenBudget');
    // 按功能页名也能搜：「记忆」→ 记忆中心的字段
    expect(searchSettings(index, '记忆').items.map((item) => item.key)).toContain('l1TokenBudget');
  });

  it('不给侧栏入口名（旧调用方）时页内家不收，也不会混进任何分组', () => {
    const plain = buildSearchIndex(REGISTRY, sections, zh.settings);
    expect(plain.map((item) => item.namespace)).toEqual(['recording']);
  });
});

describe('六语：「已移到某页」提示与搜索落点小字', () => {
  for (const locale of LOCALES) {
    it(`${locale}：pageHome.moved / go、search.where.page 带上参数，非中日语言不串中日文字`, () => {
      const t = getMessages(locale).settings;
      const page = getMessages(locale).shell.nav.memory;
      const texts = [t.pageHome.moved('X', page), t.pageHome.go(page), t.search.where.page(page)];
      expect(texts[0]).toContain('X');
      for (const text of texts) {
        expect(text, locale).toContain(page);
        if (locale === 'en' || locale === 'fr' || locale === 'pt-BR' || locale === 'ru') expect(CJK.test(text), `${locale}: ${text}`).toBe(false);
      }
    });
  }
});
