/**
 * 界面语言：系统语言探测、偏好解析、URL 预置、localStorage 持久化。node 环境用内存 localStorage 顶替 window。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function installFakeWindow(languages: string[]): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
    },
    location: { search: '' },
  };
  Object.defineProperty(globalThis, 'navigator', { value: { languages, language: languages[0] ?? 'en-US' }, configurable: true, writable: true });
  return store;
}

describe('locale detection', () => {
  it('按优先级取第一个受支持的语言；zh-* 一律简体中文；pt-* 一律巴西葡语；都不支持回落英文', async () => {
    const { detectLocale, matchLocale } = await import('../src/i18n/locale');
    expect(detectLocale(['zh-Hans-CN', 'en-US'])).toBe('zh-CN');
    expect(detectLocale(['zh-TW'])).toBe('zh-CN');
    expect(detectLocale(['de-DE', 'fr-FR'])).toBe('fr');
    expect(detectLocale(['pt-BR', 'en-US'])).toBe('pt-BR');
    expect(detectLocale(['pt-PT'])).toBe('pt-BR');
    expect(detectLocale(['ru'])).toBe('ru');
    expect(detectLocale(['ja-JP'])).toBe('ja');
    expect(detectLocale(['ko-KR'])).toBe('ko');
    expect(detectLocale(['de-DE', 'it'])).toBe('en');
    expect(detectLocale([])).toBe('en');
    expect(matchLocale('EN_gb')).toBe('en');
    expect(matchLocale('it-IT')).toBeUndefined();
  });

  it('resolveLocale：auto 跟系统，指定语言原样', async () => {
    const { resolveLocale } = await import('../src/i18n/locale');
    expect(resolveLocale('auto', ['fr-CA'])).toBe('fr');
    expect(resolveLocale('ja', ['fr-CA'])).toBe('ja');
  });
});

describe('locale store', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = installFakeWindow(['ko-KR', 'en-US']);
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    Reflect.deleteProperty(globalThis, 'navigator');
  });

  it('默认跟随系统；设定后写 cpm-admin.locale；改回 auto 删键', async () => {
    const { useLocaleStore, LOCALE_STORAGE_KEY, readLocalePreference } = await import('../src/i18n/locale');
    useLocaleStore.getState().setPreference('auto');
    expect(useLocaleStore.getState().locale).toBe('ko');
    useLocaleStore.getState().setPreference('fr');
    expect(store.get(LOCALE_STORAGE_KEY)).toBe('fr');
    expect(useLocaleStore.getState().locale).toBe('fr');
    expect(readLocalePreference()).toBe('fr');
    useLocaleStore.getState().setPreference('auto');
    expect(store.has(LOCALE_STORAGE_KEY)).toBe(false);
    expect(useLocaleStore.getState().locale).toBe('ko');
  });

  it('预置：外部写入非法值按 auto 处理；URL ?lang= 认语言码与 auto，其它值忽略', async () => {
    const { applyLocaleUrlPreset, useLocaleStore, LOCALE_STORAGE_KEY, readLocalePreference } = await import('../src/i18n/locale');
    store.set(LOCALE_STORAGE_KEY, 'klingon');
    expect(readLocalePreference()).toBe('auto');
    expect(applyLocaleUrlPreset('?foo=1')).toBe(false);
    expect(applyLocaleUrlPreset('?lang=xx')).toBe(false);
    expect(applyLocaleUrlPreset('?lang=ja-JP&g=setup')).toBe(true);
    expect(useLocaleStore.getState().locale).toBe('ja');
    expect(store.get(LOCALE_STORAGE_KEY)).toBe('ja');
    expect(applyLocaleUrlPreset('?lang=auto')).toBe(true);
    expect(useLocaleStore.getState().preference).toBe('auto');
  });
});
