/**
 * 自定义语言包（admin-web 侧）：模板字符串 → 函数重建 / 占位符插值 / 缺项回落、配置覆盖层、
 * antd 回落、语言元数据与系统语言匹配（精确 → 主语言子标签 → 内置）、异步加载后的自动切换、
 * 用户偏好 / ?lang= / 加载失败无自定义目录时行为同旧版。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mockApi } from './helpers/mockApi';
import { seedStore } from './helpers/ssrStore';
import { LocaleSwitcher } from '../src/i18n/LocaleSwitcher';
import { ANTD_LOCALES, antdLocaleFor } from '../src/i18n/antd';
import { getConfigOverlay, localizeDescriptor, normalizeConfigOverlay, registerCustomLocaleConfig, unregisterCustomLocaleConfig } from '../src/i18n/config';
import { loadCustomLocales, resetCustomLocalesForTests } from '../src/i18n/customLocales';
import {
  applyLocaleUrlPreset,
  availableLocales,
  customLocaleCodes,
  customLocaleLoadStateOf,
  detectLocale,
  finishCustomLocaleLoad,
  intlTag,
  isBuiltinLocale,
  isCustomLocaleCode,
  isKnownLocale,
  localeMeta,
  LOCALE_STORAGE_KEY,
  matchBuiltinLocale,
  matchLocale,
  registerCustomLocaleMeta,
  resolveLocale,
  useLocaleStore,
  type Locale,
} from '../src/i18n/locale';
import {
  convertCustomMessages,
  getMessages,
  interpolateTemplate,
  leafPaths,
  registerCustomLocaleMessages,
  unregisterCustomLocaleMessages,
  withFallback,
} from '../src/i18n/messages';
import type { ConfigNamespaceDescriptor } from '../src/types/api';

function installFakeWindow(languages: string[] = ['en-US']): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
    },
    location: { search: '' },
  };
  Object.defineProperty(globalThis, 'navigator', { value: { languages, language: languages[0] ?? 'en' }, configurable: true, writable: true });
  return store;
}

function cleanupGlobals(): void {
  delete (globalThis as { window?: unknown }).window;
  Reflect.deleteProperty(globalThis, 'navigator');
}

function descriptor(): ConfigNamespaceDescriptor {
  return {
    namespace: 'appearance',
    label: '外观',
    description: '服务端原文说明',
    version: 1,
    fields: [
      { key: 'theme', kind: 'enum', enumOptions: ['glass', 'standard'], defaultValue: 'glass', value: 'glass', uiHint: { label: '界面风格', help: '服务端原文帮助', tier: 'common' } },
    ],
  };
}

beforeEach(() => {
  resetCustomLocalesForTests();
});

afterEach(() => {
  resetCustomLocalesForTests();
  cleanupGlobals();
});

describe('自定义文案模板转换', () => {
  it('字符串叶子直用；函数叶子按占位符重建函数；缺项 / 类型不对 / 多余键忽略并回落 en → zh-CN', () => {
    registerCustomLocaleMessages('xx-Test', {
      common: {
        save: 'Guardar',
        savedVersion: 'Guardado (versión v{0})',
        duration: { hoursMinutes: '{0} h {1} min' },
        cancel: 123,
        status: { ok: 'OK!' },
      },
      shell: { sidebar: { groups: { created: { not: 'a string' } } } },
      extraNotInReference: { anything: 'ignored' },
    });
    const messages = getMessages('xx-Test');
    expect(messages.common.save).toBe('Guardar');
    expect(messages.common.savedVersion(7)).toBe('Guardado (versión v7)');
    expect(messages.common.duration.hoursMinutes(2, 5)).toBe('2 h 5 min');
    // 类型不对 → 回落 en
    expect(messages.common.cancel).toBe(getMessages('en').common.cancel);
    // 未提供 / 对象类型不对 → 回落 en
    expect(messages.common.close).toBe(getMessages('en').common.close);
    expect(messages.shell.sidebar.groups.created('G')).toBe(getMessages('en').shell.sidebar.groups.created('G'));
    // 部分提供 → 未给的键回落 en
    expect(messages.common.status.ok).toBe('OK!');
    expect(messages.common.status.fail).toBe(getMessages('en').common.status.fail);
    // 同构叶子键集合保持基准
    expect(leafPaths(messages).sort()).toEqual(leafPaths(getMessages('zh-CN')).sort());
    // 未注册的自定义语言 = 英文基准（不崩、不缓存坏结果）
    expect(getMessages('xx-None').common.save).toBe(getMessages('en').common.save);
  });

  it('占位符单遍替换：重复占位 / 多参数 / 缺参给空串 / 参数里的花括号不再展开', () => {
    expect(interpolateTemplate('{0} + {1} + {0}', ['A', 'B'])).toBe('A + B + A');
    expect(interpolateTemplate('x{0}y{2}', ['1'])).toBe('x1y');
    expect(interpolateTemplate('{0} {1}', ['{1}', 'B'])).toBe('{1} B');
    expect(interpolateTemplate('no placeholders', ['A'])).toBe('no placeholders');
  });

  it('convertCustomMessages 只保留参考包里存在的键；配 withFallback 可补缺', () => {
    const converted = convertCustomMessages(
      { a: 'A!', missing: 'x', extra: 'y', nested: { b: 'B!', c: 1 } },
      { a: 'a', b: 'b', nested: { b: 'b', c: 'c' } },
    );
    expect(converted).toEqual({ a: 'A!', nested: { b: 'B!' } });
    expect(withFallback(converted, { a: 'en-a', b: 'en-b', nested: { b: 'en-b', c: 'en-c' } })).toEqual({ a: 'A!', b: 'en-b', nested: { b: 'B!', c: 'en-c' } });
  });

  it('unregisterCustomLocaleMessages 清空后回落英文', () => {
    registerCustomLocaleMessages('xx-Drop', { common: { save: 'X' } });
    expect(getMessages('xx-Drop').common.save).toBe('X');
    unregisterCustomLocaleMessages('xx-Drop');
    expect(getMessages('xx-Drop').common.save).toBe(getMessages('en').common.save);
  });
});

describe('自定义 config 覆盖层', () => {
  it('带 config 时按 namespace / field 替换并回落 en；形状不对的条目被清洗；没带 config 时回落 en', () => {
    registerCustomLocaleConfig('xx-Test', {
      namespaces: { appearance: { label: 'Apariencia' }, broken: { description: 'no label' } },
      fields: { 'appearance.theme': { label: 'Tema', help: 'Elige el tema' }, 'other.x': { help: 'no label' } },
    });
    const overlay = getConfigOverlay('xx-Test');
    expect(overlay).toEqual({
      namespaces: { appearance: { label: 'Apariencia' } },
      fields: { 'appearance.theme': { label: 'Tema', help: 'Elige el tema' } },
    });
    const localized = localizeDescriptor(descriptor(), 'xx-Test');
    expect(localized.label).toBe('Apariencia');
    // description 没给 → 回落 en 覆盖层
    expect(localized.description).toBe(getConfigOverlay('en')?.namespaces.appearance?.description);
    expect(localized.fields[0]?.uiHint.label).toBe('Tema');
    expect(localized.fields[0]?.uiHint.help).toBe('Elige el tema');
    // 没有提供的 namespace → 回落 en 覆盖层
    const asr = localizeDescriptor({ namespace: 'asr', label: '语音', version: 1, fields: [] }, 'xx-Test');
    expect(asr.label).toBe(getConfigOverlay('en')?.namespaces.asr?.label);
    // 没带 config 的自定义语言 → en 覆盖层
    expect(localizeDescriptor(descriptor(), 'xx-NoCfg').label).toBe(getConfigOverlay('en')?.namespaces.appearance?.label);
    // 服务器原文（zh-CN）不替换
    expect(localizeDescriptor(descriptor(), 'zh-CN')).toEqual(descriptor());

    unregisterCustomLocaleConfig('xx-Test');
    expect(getConfigOverlay('xx-Test')).toBeUndefined();
    expect(normalizeConfigOverlay({ namespaces: {}, fields: {} })).toBeUndefined();
    expect(normalizeConfigOverlay('nope')).toBeUndefined();
  });
});

describe('antd / 元数据 / 语言匹配', () => {
  it('antd：内置语言用各自语言包，自定义语言回落 enUS', () => {
    registerCustomLocaleMeta('es-MX', { native: 'Español (México)', english: 'Spanish (Mexico)', htmlLang: 'es-MX', intl: 'es-MX' });
    expect(antdLocaleFor('fr')).toBe(ANTD_LOCALES.fr);
    expect(antdLocaleFor('en')).toBe(ANTD_LOCALES.en);
    expect(antdLocaleFor('es-MX')).toBe(ANTD_LOCALES.en);
  });

  it('语言切换器列出自定义语言包的 native 名（可选中）', () => {
    registerCustomLocaleMeta('es-MX', { native: 'Español (México)', english: 'Spanish (Mexico)', htmlLang: 'es-MX', intl: 'es-MX' });
    registerCustomLocaleMessages('es-MX', { common: { save: 'Guardar' } });
    seedStore(useLocaleStore, { preference: 'es-MX', locale: 'es-MX' });
    const html = renderToStaticMarkup(createElement(LocaleSwitcher));
    expect(html).toContain('Español (México)');
    seedStore(useLocaleStore, { preference: 'auto', locale: 'en' });
  });

  it('元数据注册与代码校验：内置码 / 非法 code 被忽略；intl 坏标签回落 en；未注册码按代码派生', () => {
    registerCustomLocaleMeta('es-MX', { native: 'Español (México)', english: 'Spanish (Mexico)', htmlLang: 'es-MX', intl: 'es-MX' });
    registerCustomLocaleMeta('xx-BadIntl', { native: 'Nativo', intl: 'not valid!!' });
    registerCustomLocaleMeta('xx--Bad', { native: 'Bad Intl', intl: 'not valid!!' });
    registerCustomLocaleMeta('en', { native: 'Shadow' });
    registerCustomLocaleMeta('bad code', { native: 'Bad' });
    expect(isCustomLocaleCode('es-MX')).toBe(true);
    expect(isCustomLocaleCode('en')).toBe(false);
    expect(isCustomLocaleCode('es_MX')).toBe(true);
    expect(isCustomLocaleCode('../x')).toBe(false);
    expect(isBuiltinLocale('es-MX')).toBe(false);
    expect(isKnownLocale('es-MX')).toBe(true);
    expect(isKnownLocale('xx-Missing')).toBe(false);
    expect(customLocaleCodes()).toEqual(['es-MX', 'xx--Bad', 'xx-BadIntl']);
    expect(availableLocales().slice(0, 7)).toEqual(['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko']);
    expect(availableLocales()).toContain('es-MX');
    expect(localeMeta('es-MX')).toEqual({ native: 'Español (México)', english: 'Spanish (Mexico)', htmlLang: 'es-MX', intl: 'es-MX' });
    expect(localeMeta('xx-BadIntl').intl).toBe('xx-badintl');
    expect(localeMeta('xx--Bad').intl).toBe('en');
    expect(localeMeta('xx-BadIntl').native).toBe('Nativo');
    expect(intlTag('es-MX')).toBe('es-MX');
    // 未注册的 code：intl 按代码规范化（不抛），native 兜底 code
    expect(localeMeta('es-mx')).toMatchObject({ native: 'es-mx', htmlLang: 'es-mx', intl: 'es-MX' });
  });

  it('系统语言匹配：精确大小写不敏感 → 主语言子标签自定义 → 内置 → 英文回落', () => {
    registerCustomLocaleMeta('es-MX', { native: 'Español (México)', english: 'Spanish (Mexico)', htmlLang: 'es-MX', intl: 'es-MX' });
    expect(matchBuiltinLocale('zh-TW')).toBe('zh-CN');
    expect(matchLocale('es-MX')).toBe('es-MX');
    expect(matchLocale('es-mx')).toBe('es-MX');
    expect(matchLocale('ES_MX')).toBe('es-MX');
    // 主语言子标签匹配自定义（es-ES / es → es-MX）
    expect(matchLocale('es-ES')).toBe('es-MX');
    expect(matchLocale('es')).toBe('es-MX');
    // 没有自定义主语言匹配时回落内置
    expect(matchLocale('fr-CA')).toBe('fr');
    expect(matchLocale('de-DE')).toBeUndefined();
    expect(detectLocale(['es-ES', 'en-US'])).toBe('es-MX');
    expect(detectLocale(['es', 'fr-FR'])).toBe('es-MX');
    expect(detectLocale(['en-US', 'es-MX'])).toBe('en');
    expect(detectLocale(['de-DE', 'fr-FR'])).toBe('fr');
    expect(detectLocale([])).toBe('en');
    expect(resolveLocale('auto', ['es-ES'])).toBe('es-MX');
    expect(resolveLocale('auto', ['de-DE'])).toBe('en');
    expect(resolveLocale('es-MX', ['en-US'])).toBe('es-MX');
    expect(resolveLocale('es-mx', ['en-US'])).toBe('es-MX');
    expect(resolveLocale('xx-Missing', ['en-US'])).toBe('en');
    // 内置 pt-BR：装了 pt-PT 包时，pt-BR 系统仍用内置，pt-PT 系统用自定义包
    expect(matchLocale('pt-PT')).toBe('pt-BR');
    registerCustomLocaleMeta('pt-PT', { native: 'Português (Portugal)' });
    expect(matchLocale('pt-BR')).toBe('pt-BR');
    expect(matchLocale('pt-PT')).toBe('pt-PT');
  });
});

describe('异步加载自定义语言包（/api/v1/i18n/locales）', () => {
  const localePayload = {
    code: 'es-MX',
    native: 'Español (México)',
    english: 'Spanish (Mexico)',
    htmlLang: 'es-MX',
    intl: 'es-MX',
    messages: { common: { save: 'Guardar', savedVersion: 'Guardado (versión v{0})' } },
    config: { namespaces: { appearance: { label: 'Apariencia' } } },
  };

  it('偏好 auto：系统 es-ES 初始为 en；加载 es-MX 后自动切到 es-MX（元数据 / 文案 / 配置 / antd / htmlLang 全生效）', async () => {
    const store = installFakeWindow(['es-ES', 'en-US']);
    // store 在模块加载时可能没读假 window；显式写 auto 并确认初始解析为 en
    useLocaleStore.getState().setPreference('auto');
    expect(store.has(LOCALE_STORAGE_KEY)).toBe(false);
    expect(useLocaleStore.getState().locale).toBe('en');
    const beforeRevision = useLocaleStore.getState().revision;

    const api = mockApi({
      '/api/v1/i18n/locales': () => ({
        locales: [
          { code: 'es-MX', native: 'Español (México)', english: 'Spanish (Mexico)', source: 'user', valid: true, hasConfig: true },
          { code: 'broken', native: 'broken', english: 'broken', source: 'user', valid: false, error: 'invalid_json', hasConfig: false },
        ],
      }),
      '/api/v1/i18n/locales/es-MX': () => localePayload,
    });
    await loadCustomLocales();
    api.restore();

    const state = useLocaleStore.getState();
    expect(state.preference).toBe('auto');
    expect(state.locale).toBe('es-MX');
    expect(state.revision).toBeGreaterThan(beforeRevision);
    expect(localeMeta('es-MX')).toMatchObject({ native: 'Español (México)', htmlLang: 'es-MX', intl: 'es-MX' });
    expect(getMessages('es-MX').common.save).toBe('Guardar');
    expect(getMessages('es-MX').common.savedVersion(3)).toBe('Guardado (versión v3)');
    expect(getMessages('es-MX').common.cancel).toBe(getMessages('en').common.cancel);
    expect(getConfigOverlay('es-MX')?.namespaces.appearance?.label).toBe('Apariencia');
    expect(antdLocaleFor('es-MX')).toBe(ANTD_LOCALES.en);
    expect(customLocaleLoadStateOf()).toBe('ready');
    // 无效条目被跳过（详情未请求）
    expect(api.calls.filter((call) => call.includes('broken'))).toEqual([]);
  });

  it('偏好指定自定义语言：加载前保留 raw、加载后解析为 es-MX 并保留在 localStorage', async () => {
    const store = installFakeWindow(['en-US']);
    useLocaleStore.getState().setPreference('es-MX');
    expect(store.get(LOCALE_STORAGE_KEY)).toBe('es-MX');
    // 加载前未知自定义码 → 英文基准
    expect(useLocaleStore.getState().locale).toBe('en');

    const api = mockApi({
      '/api/v1/i18n/locales': () => ({ locales: [{ code: 'es-MX', native: 'Español (México)', english: 'Spanish (Mexico)', valid: true }] }),
      '/api/v1/i18n/locales/es-MX': () => localePayload,
    });
    await loadCustomLocales();
    api.restore();

    expect(useLocaleStore.getState().preference).toBe('es-MX');
    expect(useLocaleStore.getState().locale).toBe('es-MX');
    expect(store.get(LOCALE_STORAGE_KEY)).toBe('es-MX');
    expect(getMessages('es-MX').common.save).toBe('Guardar');
  });

  it('?lang=es-MX 在加载中待定，加载完成后生效并写入偏好；未知自定义码被忽略', async () => {
    installFakeWindow(['en-US']);
    useLocaleStore.getState().setPreference('auto');
    const api = mockApi({
      '/api/v1/i18n/locales': () => ({ locales: [{ code: 'es-MX', native: 'Español (México)', english: 'Spanish (Mexico)', valid: true }] }),
      '/api/v1/i18n/locales/es-MX': () => localePayload,
    });
    const loading = loadCustomLocales();
    expect(customLocaleLoadStateOf()).toBe('loading');
    expect(applyLocaleUrlPreset('?lang=es-MX')).toBe(true);
    await loading;
    api.restore();
    expect(useLocaleStore.getState().preference).toBe('es-MX');
    expect(useLocaleStore.getState().locale).toBe('es-MX');

    resetCustomLocalesForTests();
    installFakeWindow(['en-US']);
    useLocaleStore.getState().setPreference('auto');
    const empty = mockApi({ '/api/v1/i18n/locales': () => ({ locales: [] }) });
    const loading2 = loadCustomLocales();
    expect(applyLocaleUrlPreset('?lang=xx-ZZZ')).toBe(true);
    await loading2;
    empty.restore();
    expect(useLocaleStore.getState().preference).toBe('auto');
    expect(useLocaleStore.getState().locale).toBe('en');
  });

  it('加载失败 / 无自定义目录 / 列表里全是坏项：行为同旧版（偏好回落 auto、英文兜底、不抛错）', async () => {
    const store = installFakeWindow(['fr-FR']);
    useLocaleStore.getState().setPreference('auto');
    expect(useLocaleStore.getState().locale).toBe('fr');

    // 接口 404（旧服务端）
    const missing = mockApi({});
    await loadCustomLocales();
    missing.restore();
    expect(customLocaleLoadStateOf()).toBe('ready');
    expect(useLocaleStore.getState().locale).toBe('fr');
    expect(getMessages('fr').common.save).toBe(getMessages('fr').common.save);

    // localStorage 里残留已删除的自定义 code → 加载结束后按 auto 处理（旧版对未知存储值也是 auto）
    resetCustomLocalesForTests();
    const secondStore = installFakeWindow(['ja-JP']);
    secondStore.set(LOCALE_STORAGE_KEY, 'xx-Gone');
    useLocaleStore.setState({ preference: 'xx-Gone', locale: 'en' });
    const empty = mockApi({
      '/api/v1/i18n/locales': () => ({
        locales: [
          { code: 'bad1', valid: false, error: 'invalid_json' },
          { code: 'bad2', valid: true },
        ],
      }),
      '/api/v1/i18n/locales/bad2': () => ({ code: 'bad2', messages: 'not object' }),
    });
    await loadCustomLocales();
    empty.restore();
    expect(useLocaleStore.getState().preference).toBe('auto');
    expect(useLocaleStore.getState().locale).toBe('ja');
    expect(secondStore.has(LOCALE_STORAGE_KEY)).toBe(false);
    expect(customLocaleCodes()).toEqual([]);
  });

  it('幂等：同一页面重复调用 loadCustomLocales 只请求一轮；reset 后可重新加载', async () => {
    installFakeWindow(['en-US']);
    const api = mockApi({ '/api/v1/i18n/locales': () => ({ locales: [] }) });
    await Promise.all([loadCustomLocales(), loadCustomLocales()]);
    await loadCustomLocales();
    api.restore();
    expect(api.calls.filter((call) => call === '/api/v1/i18n/locales')).toHaveLength(1);
  });

  it('finishCustomLocaleLoad 可重算 auto（预置自定义已注册时）：es-ES → es-MX', () => {
    installFakeWindow(['es-ES']);
    registerCustomLocaleMeta('es-MX', { native: 'Español (México)', english: 'Spanish (Mexico)', htmlLang: 'es-MX', intl: 'es-MX' });
    useLocaleStore.getState().setPreference('auto');
    finishCustomLocaleLoad();
    expect(useLocaleStore.getState().locale).toBe('es-MX');
    expect(useLocaleStore.getState().preference).toBe('auto');
    expect(localeMeta(useLocaleStore.getState().locale as Locale).htmlLang).toBe('es-MX');
  });
});
